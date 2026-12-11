#!/usr/bin/env node
// ab-bench.mjs — A/B: clik-agent vs opencode-run on identical coding task
// usage: node bin/ab-bench.mjs <task-prompt-file> [--lane X] [--cwd DIR]
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const OCEXE = process.env.OPENCODE_EXE ||
  'C:/Users/Tahseen Rizzler/AppData/Roaming/npm/node_modules/@opencode/cli/bin/opencode.exe';
const args = process.argv.slice(2);
const taskFile = args[0];
const lane = (args[args.indexOf('--lane') + 1] || 'power-auto');
const cwd = args.includes('--cwd') ? args[args.indexOf('--cwd') + 1] : process.cwd();
if (!taskFile) { console.error('usage: ab-bench.mjs <taskfile> [--lane X] [--cwd DIR]'); process.exit(1); }
const prompt = readFileSync(taskFile, 'utf8').trim();

function run(cmd, argv, ms) {
  return new Promise(res => {
    const t0 = Date.now();
    const p = spawn(cmd, argv, { cwd, windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    const to = setTimeout(() => { p.kill('SIGKILL'); }, ms);
    p.on('exit', code => { clearTimeout(to); res({ code, ms: Date.now() - t0, out, err }); });
    p.on('error', e => { clearTimeout(to); res({ code: -1, ms: Date.now() - t0, out, err: String(e) }); });
  });
}

const TIMEOUT = 15 * 60 * 1000;
console.log(`[ab] lane=${lane} cwd=${cwd}`);
console.log(`[ab] task: ${prompt.slice(0, 120).replace(/\n/g, ' ')}`);

const [clik, oc] = await Promise.all([
  run('node', [join(HERE, 'clik-agent.mjs'), '-p', prompt, '--model', lane,
               '--permission-mode', 'bypassPermissions', '--max-turns', '15'], TIMEOUT),
  run(OCEXE, ['run', '--model', `freerouter/${lane}`, '--format', 'json', '--auto', prompt], TIMEOUT),
]);

const report = {
  task: taskFile, lane, at: new Date().toISOString(),
  clik: { code: clik.code, ms: clik.ms, outTail: clik.out.slice(-4000), errTail: clik.err.slice(-500) },
  oc:   { code: oc.code,   ms: oc.ms,   outTail: oc.out.slice(-4000),   errTail: oc.err.slice(-500) },
};
writeFileSync('ab-result.json', JSON.stringify(report, null, 2));
console.log(`[ab] clik-agent: exit=${clik.code} ${(clik.ms / 1000).toFixed(0)}s`);
console.log(`[ab] opencode  : exit=${oc.code} ${(oc.ms / 1000).toFixed(0)}s`);
console.log('[ab] -> ab-result.json');
