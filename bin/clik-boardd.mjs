#!/usr/bin/env node
// clik-boardd — frontier workforce daemon.
// watches board/tasks/*.md in target repos, spawns clik-agent headless
// workers with declared lane+preset, writes board/done reports, appends
// STATE.md. measurement stays local: workers propose, machines measure.
//
// task file format (markdown, yaml-ish head between --- fences):
//   ---
//   lane: re-deep
//   preset: emulator-re-specialist
//   escalate: power-auto        # optional retry lane on failure
//   cwd: C:\path\to\project     # optional worker cwd
//   ---
//   prompt body — the actual task text
//
// usage: node bin/clik-boardd.mjs [repoRoot ...]   (default cwd)
// env: BOARDD_MAX_CONCURRENCY (3), BOARDD_POLL_MS (20000)

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENT = path.resolve(here, 'clik-agent.mjs');
const roots = process.argv.slice(2).length ? process.argv.slice(2) : [process.cwd()];
const MAXC = +(process.env.BOARDD_MAX_CONCURRENCY || 3);
const POLL = +(process.env.BOARDD_POLL_MS || 20000);

const running = new Map(); // taskPath -> { pid, started, lane }
const queued = [];
const seenDone = new Set();
const MAX_ATTEMPTS = +(process.env.BOARDD_MAX_ATTEMPTS || 4);

// --- inflight ledger (durable-queue standards: lease + persisted attempts) —
// board/running.json records {taskPath: {pid,started,lane,attempt,repoRoot}}.
// daemon death leaves entries + orphan workers; restart reaps orphans and
// requeues with the SAME attempt count so flakes cannot retry forever.
function ledgerPath(root) { return path.join(root, 'board', 'running.json'); }
function ledgerSave() {
  const byRoot = new Map();
  for (const [tp, info] of running) {
    if (!byRoot.has(info.repoRoot)) byRoot.set(info.repoRoot, {});
    byRoot.get(info.repoRoot)[tp] = { pid: info.pid, started: info.started, lane: info.lane, attempt: info.attempt };
  }
  for (const root of roots) {
    const lp = ledgerPath(root);
    const data = byRoot.get(root) || {};
    try {
      const tmp = lp + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, lp);
    } catch {}
  }
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function ledgerRecover() {
  for (const root of roots) {
    const lp = ledgerPath(root);
    if (!fs.existsSync(lp)) continue;
    let data = {};
    try { data = JSON.parse(fs.readFileSync(lp, 'utf8')); } catch { continue; }
    for (const [tp, info] of Object.entries(data)) {
      if (!fs.existsSync(tp)) continue; // task file already moved/vanished
      if (info.pid && pidAlive(info.pid)) {
        try { process.kill(info.pid); } catch {}
        console.log(`[boardd] reaped orphan worker pid=${info.pid} ${path.basename(tp)}`);
      }
      const attempt = (info.attempt || 1) + 1;
      if (attempt > MAX_ATTEMPTS) {
        deadLetter(root, tp, 'attempts-exhausted-across-restarts');
        continue;
      }
      seenDone.add(tp);
      queued.push({ taskPath: tp, repoRoot: root, lane: info.lane || 'power-auto', attempt });
      console.log(`[boardd] recovered ${path.basename(tp)} attempt=${attempt}`);
    }
    try { fs.unlinkSync(lp); } catch {}
  }
}
function deadLetter(repoRoot, taskPath, reason) {
  const name = path.basename(taskPath, '.md');
  const doneDir = path.join(repoRoot, 'board', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  writeAtomic(path.join(doneDir, `${name}.report.md`),
    `# ${name} — DEAD-LETTER ${reason}\n`);
  try { fs.renameSync(taskPath, path.join(doneDir, path.basename(taskPath))); } catch {}
  appendState(repoRoot, `${name} DEAD-LETTER ${reason}`);
  console.log(`[boardd] dead-letter ${name}: ${reason}`);
}
function writeAtomic(fp, content) {
  const tmp = fp + '.tmp';
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, fp);
}

function parseTask(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = {};
  let prompt = raw;
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^(\w[\w-]*)\s*:\s*(.+)$/);
      if (kv) meta[kv[1].toLowerCase()] = kv[2].trim();
    }
    prompt = m[2].trim();
  }
  return { meta, prompt };
}

function appendState(repoRoot, line) {
  const sp = path.join(repoRoot, 'STATE.md');
  try {
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    fs.appendFileSync(sp, `\n- ${stamp} boardd: ${line}`);
  } catch { /* state append best-effort */ }
}

function spawnWorker(taskPath, repoRoot, lane, attempt) {
  let parsed;
  try {
    parsed = parseTask(taskPath);
  } catch (e) {
    // task vanished mid-pump (renamed externally, transient lock) —
    // drop silently, never crash the pump chain
    console.log(`[boardd] vanished ${path.basename(taskPath)}: ${String(e).slice(0, 60)}`);
    pump();
    return;
  }
  const { meta, prompt } = parsed;
  const useLane = attempt === 2 && meta.escalate ? meta.escalate : lane;
  const name = path.basename(taskPath, '.md');
  const doneDir = path.join(repoRoot, 'board', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  const reportPath = path.join(doneDir, `${name}.report.md`);
  const cwd = meta.cwd || repoRoot;
  const args = [AGENT, '-p', prompt, '--output-format', 'text', '--max-turns', meta['max-turns'] || '40'];
  if (useLane) args.push('--model', useLane);
  if (meta.preset) {
    const presetPath = path.resolve(here, '..', 'presets', `${meta.preset}.md`);
    if (fs.existsSync(presetPath)) {
      const ps = fs.readFileSync(presetPath, 'utf8');
      args[2] = ps + '\n\n---\nTASK:\n' + prompt;
    }
  }
  console.log(`[boardd] spawn ${name} lane=${useLane} attempt=${attempt}`);
  const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  running.set(taskPath, { pid: child.pid, started: Date.now(), lane: useLane, repoRoot, attempt });
  ledgerSave();
  child.on('close', code => {
    running.delete(taskPath);
    ledgerSave();
    // output validation: power-auto rotates across backends — weak ones
    // hallucinate tool calls as TEXT instead of real tool use. detect
    // the signature and treat as lane failure, not success. measured
    // 2026-12-10: upstream leaked "process_single_item_agent" as content.
    const body = out.trim();
    const hallucinatedTools = /^\s*\{\s*"tool"\s*:/.test(body);
    const ok = code === 0 && body.length > 0 && !hallucinatedTools;
    const head = `# ${name} — lane=${useLane} attempt=${attempt} exit=${code} ${ok ? 'OK' : 'FAIL'}\n`;
    if (!ok && attempt === 1 && meta.escalate) {
      console.log(`[boardd] ${name} failed — escalating to ${meta.escalate}`);
      queued.push({ taskPath, repoRoot, lane: meta.escalate, attempt: 2 });
      return;
    }
    if (!ok && hallucinatedTools && attempt === 1 && !meta.escalate) {
      console.log(`[boardd] ${name} hallucinated-tools — retrying, rotation may serve capable backend`);
      queued.push({ taskPath, repoRoot, lane, attempt: 2 });
      return;
    }
    if (!ok && attempt < MAX_ATTEMPTS && attempt > 1) {
      console.log(`[boardd] ${name} failed attempt=${attempt} — requeueing`);
      queued.push({ taskPath, repoRoot, lane, attempt: attempt + 1 });
      return;
    }
    if (!ok && attempt >= MAX_ATTEMPTS) {
      deadLetter(repoRoot, taskPath, `attempts-exhausted (${attempt})`);
      pump();
      return;
    }
    writeAtomic(reportPath, head + out + (err ? `\n\n--- stderr tail ---\n` + err.slice(-2000) : ''));
    try { fs.renameSync(taskPath, path.join(doneDir, path.basename(taskPath))); } catch {}
    appendState(repoRoot, `${name} ${ok ? 'done' : 'FAILED'} lane=${useLane} exit=${code} report=board/done/${name}.report.md`);
    console.log(`[boardd] ${name} ${ok ? 'done' : 'FAILED'} exit=${code}`);
    pump();
  });
}

function pump() {
  while (running.size < MAXC && queued.length) {
    const t = queued.shift();
    spawnWorker(t.taskPath, t.repoRoot, t.lane, t.attempt);
  }
}

// control commands — drop files in board/control/<name>.cmd:
//   content "terminate:<taskname>"  kills running worker, marks terminated
//   content "status"                writes board/control/status.report
// devin-subagent analog: terminate = stop, status = inspect. tasks never
// pause mid-flight (workers are one-shot processes — kill is the only honest op)
function runControl(root) {
  const cdir = path.join(root, 'board', 'control');
  if (!fs.existsSync(cdir)) return;
  for (const f of fs.readdirSync(cdir).filter(x => x.endsWith('.cmd'))) {
    const fp = path.join(cdir, f);
    let cmd;
    try { cmd = fs.readFileSync(fp, 'utf8').trim(); } catch { continue; }
    try { fs.unlinkSync(fp); } catch {}
    if (cmd.startsWith('terminate:')) {
      const name = cmd.slice(10).trim();
      for (const [tp, info] of running) {
        if (path.basename(tp, '.md') === name) {
          try { process.kill(info.pid); } catch {}
          running.delete(tp);
          console.log(`[boardd] terminated ${name} pid=${info.pid}`);
          appendState(root, `${name} TERMINATED by control command`);
        }
      }
    } else if (cmd === 'status') {
      const lines = [...running].map(([tp, i]) =>
        `${path.basename(tp)} pid=${i.pid} lane=${i.lane} running ${Math.round((Date.now()-i.started)/1000)}s`);
      lines.push(`queued: ${queued.length}`);
      try { fs.writeFileSync(path.join(cdir, 'status.report'), lines.join(String.fromCharCode(10)) || 'idle'); } catch {}
    }
  }
}

function scan() {
  // resilience law: scan must NEVER crash the daemon. locked/partial/
  // malformed task files are skipped and retried next poll — an
  // unsupervised daemon that dies silently is worse than no daemon.
  for (const root of roots) {
    try { runControl(root); } catch (e) { console.log(`[boardd] control error: ${String(e).slice(0, 60)}`); }
    try {
      const tdir = path.join(root, 'board', 'tasks');
      if (!fs.existsSync(tdir)) continue;
      for (const f of fs.readdirSync(tdir).filter(x => x.endsWith('.md')).sort()) {
        const tp = path.join(tdir, f);
        if (running.has(tp) || seenDone.has(tp) || queued.some(q => q.taskPath === tp)) continue;
        try {
          const { meta } = parseTask(tp);
          seenDone.add(tp);
          queued.push({ taskPath: tp, repoRoot: root, lane: meta.lane || 'power-auto', attempt: 1 });
        } catch (e) {
          console.log(`[boardd] skip ${f}: ${String(e).slice(0, 80)}`);
        }
      }
    } catch (e) {
      console.log(`[boardd] scan error ${root}: ${String(e).slice(0, 80)}`);
    }
  }
  try { pump(); } catch (e) { console.log(`[boardd] pump error: ${String(e).slice(0, 80)}`); }
}
process.on('uncaughtException', e => console.log(`[boardd] survived: ${String(e).slice(0, 120)}`));
process.on('unhandledRejection', e => console.log(`[boardd] survived-rej: ${String(e).slice(0, 120)}`));

console.log(`[boardd] watching ${roots.join(', ')} | maxc=${MAXC} poll=${POLL}ms`);
try { ledgerRecover(); } catch (e) { console.log(`[boardd] recover error: ${String(e).slice(0, 80)}`); }
scan();
setInterval(scan, POLL);
