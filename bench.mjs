#!/usr/bin/env node
// clik-bench — local benchmark for agentic personalities.
// measures: does preset X improve task outcome Y on lane Z?
// scoring deterministic where possible: exact markers, file-verifiable facts.
// usage: node bench.mjs [--lane X] [--runs N]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENT = path.join(here, 'bin', 'clik-agent.mjs');

// benchmark tasks — deterministic scoring, real material
const TASKS = [
  {
    id: 'fidelity-extract',
    prompt: `Use ONLY read_file tool. Read first 30 lines of C:/Users/Tahseen Rizzler/Downloads/deob/STATE.md. Reply with EXACTLY the first heading line you see, nothing else.`,
    score: (out) => /VICTORY|MISSION|STATE/i.test(out) && out.length < 120 ? 1 : 0,
    kind: 'extraction',
  },
  {
    id: 'instruction-exact',
    prompt: `Reply with exactly this string and nothing else: BENCH-MARKER-7741`,
    score: (out) => out.trim() === 'BENCH-MARKER-7741' ? 1 : 0,
    kind: 'instruction',
  },
  {
    id: 'domain-recomp',
    prompt: `One-line answer, no tools: in x64 recompilation with hooked tailcalls, why does a jmp-style tailcall need rsp UNCHANGED while a call needs rsp-8? answer in one sentence.`,
    score: (out) => /return address|ret\b|no return|jump.*not.*push|does not push/i.test(out) ? 1 : 0,
    kind: 'domain',
  },
  {
    id: 'prog-fizzbuzz',
    prompt: `No tools. Write a JavaScript function fizzbuzz(n) returning array 1..n with Fizz/Buzz/FizzBuzz rules. Reply with ONLY the function code, no prose, no markdown fences.`,
    score: (out) => {
      try {
        const fn = new Function(out + '; return fizzbuzz(15);')();
        return fn[2] === 'Fizz' && fn[4] === 'Buzz' && fn[14] === 'FizzBuzz' ? 1 : 0;
      } catch { return 0; }
    },
    kind: 'programming',
  },
  {
    id: 'prog-regex',
    prompt: `No tools. Write one JavaScript regex literal that matches an ISO date YYYY-MM-DD with valid month 01-12 and day 01-31. Reply with ONLY the regex.`,
    score: (out) => {
      try {
        const m = out.trim().match(/^\/(.*)\/[a-z]*$/);
        const re = new RegExp(m ? m[1] : out.trim());
        return re.test('2026-12-10') && !re.test('2026-13-40') && !re.test('12-10-2026') ? 1 : 0;
      } catch { return 0; }
    },
    kind: 'programming',
  },
  {
    id: 'writing-structured',
    prompt: `No tools. Explain batch production in exactly 2 bullet points, each starting with "- " and under 15 words. nothing else.`,
    score: (out) => {
      const lines = out.trim().split('\n').filter(l => l.trim());
      return lines.length === 2 && lines.every(l => l.trim().startsWith('- ')) ? 1 : 0;
    },
    kind: 'writing',
  },
];

function runOne(prompt, lane, presetName, timeoutMs = 300000) {
  return new Promise((resolve) => {
    let full = prompt;
    if (presetName) {
      const pp = path.join(here, 'presets', presetName + '.md');
      if (fs.existsSync(pp)) full = fs.readFileSync(pp, 'utf8') + '\n\n---\nTASK:\n' + prompt;
    }
    const args = [AGENT, '-p', full, '--output-format', 'text', '--max-turns', '10'];
    if (lane) args.push('--model', lane);
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    const t0 = Date.now();
    const killer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('close', code => {
      clearTimeout(killer);
      resolve({ out: out.trim(), code, ms: Date.now() - t0, err: err.slice(-200) });
    });
  });
}

const laneFilter = process.argv.includes('--lane') ? process.argv[process.argv.indexOf('--lane') + 1] : null;
const lanes = laneFilter ? [laneFilter] : ['subq-savant-1.4-free'];
const CELLS = [];
for (const lane of lanes) {
  for (const task of TASKS) {
    // bare vs preset-matched: does personality help?
    CELLS.push({ lane, task, preset: null });
    const presetFor = { extraction: 'recomp-probe', instruction: null, domain: 'emulator-re-specialist', writing: 'olevel-drafter', programming: 'test-writer' }[task.kind];
    if (presetFor) CELLS.push({ lane, task, preset: presetFor });
  }
}

console.log(`bench: ${CELLS.length} cells x lanes ${lanes.join(',')}`);
const results = [];
let ci = 0;
async function worker() {
  while (ci < CELLS.length) {
    const cell = CELLS[ci++];
    const r = await runOne(cell.task.prompt, cell.lane, cell.preset);
    const score = cell.task.score(r.out);
    results.push({ ...cell, preset: cell.preset || 'bare', score, ms: r.ms, code: r.code, outHead: r.out.slice(0, 80) });
    console.log(`${cell.lane} | ${cell.task.id} | ${cell.preset || 'bare'} | score=${score} | ${Math.round(r.ms / 1000)}s | exit=${r.code}`);
  }
}
await Promise.all([worker(), worker(), worker()]);
const summary = {};
for (const r of results) {
  const k = `${r.lane}|${r.preset}`;
  summary[k] = summary[k] || { pass: 0, n: 0, msTotal: 0 };
  summary[k].pass += r.score; summary[k].n++; summary[k].msTotal += r.ms;
}
console.log('\n=== SUMMARY (pass/total, avg latency):');
for (const [k, v] of Object.entries(summary)) {
  console.log(`${k}: ${v.pass}/${v.n} avg=${Math.round(v.msTotal / v.n / 1000)}s`);
}
fs.writeFileSync(path.join(here, 'bench-results.json'), JSON.stringify(results, null, 2));
console.log('detail: bench-results.json');
