#!/usr/bin/env node
// fleet.mjs — one-command specialist fleet orchestration.
// usage: node fleet.mjs tasks.json [--cwd dir] [--parallel n]
// tasks.json: [{ id, prompt, preset?, system_prompt?, model?, timeout_s?, max_turns?, cwd? }]
// preset names resolve to presets/<name>.md in this repo.
// output: fleet-report.json in cwd + stdout summary line. honest failures always.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { parseSessionText } from './src/session.mjs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, 'bin', 'clik-agent.mjs');

const args = process.argv.slice(2);
const tasksFile = args[0];
if (!tasksFile || !existsSync(tasksFile)) {
  console.error('usage: node fleet.mjs tasks.json [--cwd dir] [--parallel n]');
  process.exit(2);
}
const optVal = (name, dflt) => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : dflt;
};
const fleetCwd = resolve(optVal('--cwd', process.cwd()));
const MAXPAR = Math.min(Number(optVal('--parallel', 4)), 8);
const DEADLINE_S = Number(optVal('--deadline', 0)); // 0 = no fleet-wide cap
const fleetT0 = Date.now();

// lane warmup: cold power-auto path measures 8-17s. fire a 1-token ping the
// moment the fleet starts so the ladder is hot before children need it.
// fire-and-forget; failure harmless (children retry through cascade anyway).
(function warmup() {
  try {
    const base = process.env.CLIK_BASE_URL || 'http://127.0.0.1:47615/v1';
    const key = process.env.CLIK_API_KEY || 'clik-local-key-9f31ab';
    fetch(base.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: 'power-auto', messages: [{ role: 'user', content: 'say 0' }], max_tokens: 4 }),
    }).catch(() => {});
  } catch {}
})();

const tasks = JSON.parse(readFileSync(tasksFile, 'utf8'));
if (!Array.isArray(tasks) || !tasks.length) {
  console.error('tasks.json must be a non-empty array');
  process.exit(2);
}

function extractTranscript(cwd, sessionId) {
  try {
    const f = join(cwd, '.clik-agent', 'sessions', sessionId + '.json');
    if (!existsSync(f)) return null;
    const sess = parseSessionText(readFileSync(f, 'utf8'));
    const parts = [];
    for (const m of (sess.messages || []).slice(-30)) {
      if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
        parts.push('ASSISTANT: ' + m.content.trim().slice(0, 600));
      } else if (m.role === 'assistant' && m.tool_calls) {
        for (const tc of m.tool_calls) parts.push('TOOL_CALL: ' + tc.function?.name);
      }
    }
    return parts.slice(-8).join('\n').slice(0, 1500) || null;
  } catch { return null; }
}

function runOne(task) {
  const cwd = resolve(fleetCwd, task.cwd || '.');
  const timeoutS = Math.min(Number(task.timeout_s) || 600, 1800);
  const childTimeBudgetS = Math.max(1, timeoutS - 3);
  const cli = [BIN, '-p', '--bare', '--stable', '--permission-mode', task.permission_mode || 'full-auto',
    '--model', task.model || 'power-auto', '--output-format', 'stream-json',
    '--max-turns', String(task.max_turns || 8), '--time-budget-s', String(childTimeBudgetS),
    '--cwd', cwd];
  let sp = task.system_prompt || null;
  if (task.preset) {
    const pf = join(HERE, 'presets', task.preset.replace(/\.md$/, '') + '.md');
    if (existsSync(pf)) sp = readFileSync(pf, 'utf8');
  }
  if (sp) cli.push('--system-prompt', sp);
  cli.push(task.prompt);

  return new Promise((res) => {
    const t0 = Date.now();
    const before = new Set();
    try {
      for (const f of readdirSync(join(cwd, '.clik-agent', 'sessions'))) before.add(f);
    } catch {}
    let lastProgress = Date.now();
    const child = spawn(process.execPath, cli, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => {
      if (out.length < 262144) out += c;
      lastProgress = Date.now(); // live stream events = proof of life
      if (process.env.FLEET_DEBUG) process.stderr.write(`[dbg ${task.id}] stdout+${c.length}B
`);
    });
    // activity-aware timeout: kill on SILENCE, not on clock. progress =
    // stdout stream events OR pinned session mtime. hard cap at 4x timeout.
    // pin THIS child's session file: siblings share cwd — their progress must
    // not shield this child's silence. first new session file = ours.
    let pinnedSession = null;
    const progressTimer = setInterval(() => {
      try {
        const dir = join(cwd, '.clik-agent', 'sessions');
        if (!pinnedSession) {
          for (const f of readdirSync(dir)) {
            if (f.endsWith('.json') && !before.has(f)) { pinnedSession = f; break; }
          }
        }
        if (pinnedSession) {
          const mt = statSync(join(dir, pinnedSession)).mtimeMs;
          if (mt > lastProgress) lastProgress = mt;
        }
      } catch {}
      const silentMs = Date.now() - lastProgress;
      const totalMs = Date.now() - t0;
      if (process.env.FLEET_DEBUG) process.stderr.write(`[dbg ${task.id}] silent=${Math.round(silentMs/1000)}s total=${Math.round(totalMs/1000)}s
`);
      const silenceCap = Math.max(timeoutS, 45) * 1000; // free-lane first-token latency floor
      if (silentMs > silenceCap || totalMs > Math.max(timeoutS, 45) * 4000) {
        try { child.kill(); } catch {}
      }
    }, 2000);
    progressTimer.unref();
    child.on('error', (e) => {
      clearInterval(progressTimer);
      res({ id: task.id || '?', ok: false, error: 'spawn failed: ' + e.message, elapsed_ms: Date.now() - t0 });
    });
    child.on('close', (code) => {
      clearInterval(progressTimer);
      const elapsed_ms = Date.now() - t0;
      let parsed = null;
      for (const line of out.split('\n')) {
        if (line.includes('"type":"final_result"')) {
          try {
            const ev = JSON.parse(line);
            parsed = ev.payload && typeof ev.payload === 'object' ? { ...ev.payload, ...ev } : ev;
          } catch {}
        }
      }
      if (!parsed) {
        // fallback: bare json object (older format / truncation)
        const trimmed = out.trim();
        const start = trimmed.lastIndexOf('{"result"');
        if (start !== -1) { try { parsed = JSON.parse(trimmed.slice(start)); } catch {} }
      }
      const r = { id: task.id || '?', elapsed_ms };
      if (parsed) {
        const empty = !parsed.result || !String(parsed.result).trim();
        r.ok = parsed.exit_code === 0 && !empty;
        r.exit_reason = parsed.exit_reason;
        r.result = typeof parsed.result === 'string' ? parsed.result.slice(0, 6000) : null;
        r.partial = parsed.partial === true;
        r.stabilization = parsed.stabilization;
        r.turns = parsed.turns;
        r.tokens = parsed.token_usage?.total_tokens;
        r.child_session = parsed.session_id;
        if (!r.ok) {
          r.error = empty && parsed.exit_code === 0 ? 'empty final payload' : `exit ${parsed.exit_code}: ${parsed.exit_reason || ''}`;
        }
      } else {
        r.ok = false;
        r.error = `died without report (exit ${code}${code === null ? ', killed' : ''})`;
      }
      if (!r.ok && !r.salvaged_transcript) {
        // salvage: any new session file in child cwd
        try {
          const dir = join(cwd, '.clik-agent', 'sessions');
          for (const f of readdirSync(dir)) {
            if (f.endsWith('.json') && !before.has(f) && statSync(join(dir, f)).mtimeMs >= t0 - 2000) {
              const id2 = f.slice(0, -5);
              const tail = extractTranscript(cwd, id2);
              if (tail) {
                r.child_session = r.child_session || id2;
                r.salvaged_transcript = tail;
                r.resume_hint = `node bin/clik-agent.mjs -p --bare --stable --resume ${id2} --cwd "${cwd}" "finalize: report findings so far"`;
              }
              break;
            }
          }
        } catch {}
      }
      res(r);
    });
  });
}

async function attemptResume(r, task) {
  // honesty chain completion: failed child with a session gets ONE automatic
  // finalize attempt — partial work never wasted, failure never faked.
  if (!r.child_session) return r;
  const cwd = resolve(fleetCwd, task.cwd || '.');
  const finalizeTimeout = Math.min(Number(task.timeout_s) || 600, 300);
  const resumeBudgetS = Math.max(5, Math.min(finalizeTimeout, 120));
  const cli = [BIN, '-p', '--bare', '--stable', '--permission-mode', task.permission_mode || 'full-auto',
    '--model', task.model || 'power-auto', '--output-format', 'json', '--cwd', cwd,
    '--max-turns', '2', '--time-budget-s', String(resumeBudgetS),
    '--resume', r.child_session,
    'finalize now: report concrete findings/artifacts produced so far, terse. no new work.'];
  return new Promise((res) => {
    const child = spawn(process.execPath, cli, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { if (out.length < 65536) out += c; });
    const killer = setTimeout(() => { try { child.kill(); } catch {} }, finalizeTimeout * 1000);
    child.on('error', () => { clearTimeout(killer); res(r); });
    child.on('close', () => {
      clearTimeout(killer);
      const trimmed = out.trim();
      const start = trimmed.lastIndexOf('{"result"');
      let parsed = null;
      for (const candidate of [start !== -1 ? trimmed.slice(start) : null, trimmed]) {
        if (!candidate) continue;
        try { parsed = JSON.parse(candidate); break; } catch {}
      }
      if (parsed && parsed.result && String(parsed.result).trim()) {
        res({
          ...r,
          ok: true,
          recovered: true,
          result: String(parsed.result).slice(0, 6000),
          exit_reason: 'recovered_finalize',
          original_error: r.error,
          error: undefined,
        });
      } else {
        res({ ...r, recovery_attempted: true });
      }
    });
  });
}

const t0 = Date.now();
const results = new Map();
const queue = [...tasks];
async function worker() {
  while (queue.length) {
    if (DEADLINE_S && Date.now() - fleetT0 > DEADLINE_S * 1000) return;
    const t = queue.shift();
    if (!t) return;
    let r = await runOne(t);
    if (!r.ok && r.child_session) {
      process.stderr.write(`[fleet] recovering: ${t.id || '?'} via resume
`);
      r = await attemptResume(r, t);
    }
    results.set(t, r);
    process.stderr.write(`[fleet] done: ${t.id || '?'} (${results.size}/${tasks.length})${r.recovered ? ' RECOVERED' : ''}
`);
  }
}
await Promise.all(Array.from({ length: Math.min(MAXPAR, tasks.length) }, worker));

const report = tasks.map((t) => results.get(t));
const okCount = report.filter((r) => r.ok).length;
const out = {
  summary: `${okCount}/${report.length} ok in ${Date.now() - t0}ms`,
  honest_failures: report.length - okCount,
  results: report,
};
const reportPath = join(fleetCwd, 'fleet-report.json');
writeFileSync(reportPath, JSON.stringify(out, null, 1));
console.log(JSON.stringify({ summary: out.summary, report: reportPath }));
process.exit(report.every((r) => !r.ok) ? 1 : 0);
