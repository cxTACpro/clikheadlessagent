import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

after(() => {
  for (const f of readdirSync(tmpdir())) {
    if (!/^clik-e2e-/.test(f)) continue;
    try { rmSync(join(tmpdir(), f), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
  }
});
import { spawn } from 'node:child_process';
import {
  createMockServer,
  toolTurn,
  textTurn,
  reasoningDelta,
  toolCallsDelta,
  finishChunk,
  usageChunk,
  sseResponse,
} from './mock-server.mjs';

const BIN = join(import.meta.dirname, '..', 'bin', 'clik-agent.mjs');

function tmp() {
  return mkdtempSync(join(tmpdir(), 'clik-e2e-'));
}

function runCli(args, { cwd, input } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn('node', [BIN, ...args], { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    if (input != null) child.stdin.write(input);
    child.stdin.end();
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

test('stream-json E2E: piped stdin, full event sequence', async () => {
  const dir = tmp();
  const mock2 = await createMockServer([
    sseResponse([
      reasoningDelta('let me read'),
      toolCallsDelta([
        { index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"pa' } },
      ]),
      toolCallsDelta([
        { index: 0, function: { arguments: 'th":"f.txt"}' } },
      ]),
      finishChunk('tool_calls'),
      usageChunk(20, 10),
    ]),
    textTurn('The file says hello.'),
  ]);
  writeFileSync(join(dir, 'f.txt'), 'hello');
  try {
    const { code, stdout, stderr } = await runCli(
      [
        '-p',
        '--output-format',
        'stream-json',
        '--bare',
        '--base-url',
        mock2.url,
      ],
      { cwd: dir, input: 'Summarize hello\n' }
    );
    assert.equal(code, 0, `stderr: ${stderr}`);
    const events = stdout.trim().split('\n').map((l) => JSON.parse(l));
    for (const e of events) {
      assert.ok(e.timestamp);
      assert.ok(e.session_id);
    }
    const types = events.map((e) => e.type);
    assert.equal(types[0], 'init');
    assert.ok(types.includes('thought'));
    assert.ok(types.includes('tool_call'));
    assert.ok(types.includes('tool_result'));
    assert.ok(types.includes('assistant_delta'));
    assert.equal(types[types.length - 1], 'final_result');
    const tr = events.find((e) => e.type === 'tool_result');
    assert.equal(tr.name, 'read_file');
    assert.equal(tr.ok, true);
    const fin = events[events.length - 1];
    assert.equal(fin.exit_reason, 'completed');
    assert.equal(fin.exit_code, 0);
    assert.match(fin.result, /hello/);
    // verify request reached mock server with tools
    assert.equal(mock2.requests.length, 2);
    assert.ok(mock2.requests[0].body.tools.length >= 10);
    assert.equal(mock2.requests[0].body.stream, true);
  } finally {
    await mock2.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('--output-format json: single object', async () => {
  const dir = tmp();
  const mock = await createMockServer([textTurn('answer is 42')]);
  try {
    const { code, stdout } = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock.url, 'q'],
      { cwd: dir }
    );
    assert.equal(code, 0);
    const lines = stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    const obj = JSON.parse(lines[0]);
    assert.equal(obj.result, 'answer is 42');
    assert.ok(obj.session_id);
    assert.ok(obj.token_usage.total_tokens > 0);
    assert.equal(obj.exit_reason, 'completed');
    assert.equal(typeof obj.cost, 'number');
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('text format: clean stdout, verbose diagnostics on stderr', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'f.txt'), 'data');
  const mock = await createMockServer([
    toolTurn('read_file', { path: 'f.txt' }),
    textTurn('done reading'),
    toolTurn('read_file', { path: 'f.txt' }),
    textTurn('done reading'),
  ]);
  try {
    const quiet = await runCli(
      ['-p', '--output-format', 'text', '--bare', '--base-url', mock.url, 'q'],
      { cwd: dir }
    );
    assert.equal(quiet.code, 0);
    assert.equal(quiet.stdout.trim(), 'done reading');

    const verbose = await runCli(
      [
        '-p',
        '--output-format',
        'text',
        '--verbose',
        '--bare',
        '--base-url',
        mock.url,
        'q',
      ],
      { cwd: dir }
    );
    assert.equal(verbose.code, 0);
    assert.equal(verbose.stdout.trim(), 'done reading');
    assert.match(verbose.stderr, /\[tool_call\] read_file/);
    assert.match(verbose.stderr, /\[tool_result\] read_file ok=true/);
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('--bare omits AGENTS.md/memory/commands; non-bare loads them', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'AGENTS.md'), 'SENTINEL_PROJECT_RULE');
  writeFileSync(
    join(dir, '.clik-agent.json'),
    JSON.stringify({ model: 'custom-model-x' })
  );
  mkdirSync(join(dir, '.clik-agent', 'commands'), { recursive: true });
  writeFileSync(join(dir, '.clik-agent', 'memory.md'), 'SENTINEL_MEMORY');
  writeFileSync(join(dir, '.clik-agent', 'commands', 'foo.md'), 'do foo thing');

  const mock = await createMockServer([textTurn('ok'), textTurn('ok2')]);
  try {
    await runCli(
      ['-p', '--output-format', 'json', '--base-url', mock.url, 'hi'],
      { cwd: dir }
    );
    const sysMsg1 = mock.requests[0].body.messages[0].content;
    assert.match(sysMsg1, /SENTINEL_PROJECT_RULE/);
    assert.match(sysMsg1, /SENTINEL_MEMORY/);
    assert.equal(mock.requests[0].body.model, 'custom-model-x');

    await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock.url, 'hi'],
      { cwd: dir }
    );
    const sysMsg2 = mock.requests[1].body.messages[0].content;
    assert.doesNotMatch(sysMsg2, /SENTINEL_PROJECT_RULE/);
    assert.doesNotMatch(sysMsg2, /SENTINEL_MEMORY/);
    assert.equal(mock.requests[1].body.model, 'iceman-free');
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('invalid flags exit 2; provider failure exit 1', async () => {
  const dir = tmp();
  const bad1 = await runCli(['-p', '--permission-mode', 'bogus', 'q'], { cwd: dir });
  assert.equal(bad1.code, 2);
  assert.match(bad1.stderr, /Invalid --permission-mode/);

  const bad2 = await runCli(['-p', '--output-format', 'yaml', 'q'], { cwd: dir });
  assert.equal(bad2.code, 2);

  const bad3 = await runCli(['-p', '--max-turns', 'abc', 'q'], { cwd: dir });
  assert.equal(bad3.code, 2);

  const bad4 = await runCli(['-p', '--nonsense-flag', 'q'], { cwd: dir });
  assert.equal(bad4.code, 2);

  const mock = await createMockServer([
    { type: 'error', status: 500, body: 'boom' },
  ]);
  try {
    const fail = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock.url, 'q'],
      { cwd: dir }
    );
    assert.equal(fail.code, 1);
    const obj = JSON.parse(fail.stdout.trim());
    assert.equal(obj.exit_reason, 'error');
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('--cwd and --session-dir flags', async () => {
  const dir = tmp();
  const work = mkdtempSync(join(tmpdir(), 'clik-work-'));
  writeFileSync(join(work, 'f.txt'), 'cwd-test');
  const sessDir = mkdtempSync(join(tmpdir(), 'clik-sess-'));
  const mock = await createMockServer([
    toolTurn('read_file', { path: 'f.txt' }),
    textTurn('read it'),
  ]);
  try {
    const { code, stdout } = await runCli(
      [
        '-p',
        '--output-format',
        'stream-json',
        '--bare',
        '--base-url',
        mock.url,
        '--cwd',
        work,
        '--session-dir',
        sessDir,
        'q',
      ],
      { cwd: dir }
    );
    assert.equal(code, 0);
    const events = stdout.trim().split('\n').map((l) => JSON.parse(l));
    const init = events.find((e) => e.type === 'init');
    assert.equal(init.cwd, work);
    const tr = events.find((e) => e.type === 'tool_result');
    assert.match(JSON.stringify(tr.output), /cwd-test/);
    assert.ok(
      readdirSync(sessDir).some((f) => f.endsWith('.json')),
      'session written to --session-dir'
    );
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
    try { rmSync(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
    try { rmSync(sessDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('stdin + positional prompt combined', async () => {
  const dir = tmp();
  const mock = await createMockServer([textTurn('ok')]);
  try {
    const { code } = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock.url, 'do task'],
      { cwd: dir, input: 'stdin ctx\n' }
    );
    assert.equal(code, 0);
    const userMsg = mock.requests[0].body.messages.find((m) => m.role === 'user');
    assert.equal(userMsg.content, 'stdin ctx\n\ndo task');
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('empty stdin with -p exits 2', async () => {
  const dir = tmp();
  const { code, stderr } = await runCli(['-p', '--bare'], { cwd: dir, input: '' });
  assert.equal(code, 2);
  assert.match(stderr, /no prompt/);
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('init event includes bare, tools, resumed', async () => {
  const dir = tmp();
  const mock = await createMockServer([textTurn('first'), textTurn('second')]);
  try {
    const r1 = await runCli(
      ['-p', '--output-format', 'stream-json', '--bare', '--base-url', mock.url, 'one'],
      { cwd: dir }
    );
    const e1 = r1.stdout.trim().split('\n').map((l) => JSON.parse(l));
    const init1 = e1.find((e) => e.type === 'init');
    assert.equal(init1.bare, true);
    assert.ok(init1.tools.includes('read_file'));
    assert.equal(init1.tools.length, 10);
    assert.equal(init1.resumed, false);

    const sid = e1.find((e) => e.type === 'final_result').session_id;
    const r2 = await runCli(
      [
        '-p',
        '--output-format',
        'stream-json',
        '--bare',
        '--base-url',
        mock.url,
        '--resume',
        sid,
        'two',
      ],
      { cwd: dir }
    );
    const e2 = r2.stdout.trim().split('\n').map((l) => JSON.parse(l));
    const init2 = e2.find((e) => e.type === 'init');
    assert.equal(init2.resumed, true);
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('--system-prompt composes with stable mode and overrides without stable', async () => {
  const dir = tmp();
  const mock = await createMockServer([textTurn('ok'), textTurn('ok2')]);
  try {
    const stableRun = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--stable', '--system-prompt', 'ROLE_SENTINEL', '--base-url', mock.url, 'q'],
      { cwd: dir }
    );
    assert.equal(stableRun.code, 0);
    const stableSys = mock.requests[0].body.messages[0].content;
    assert.match(stableSys, /STABLE HEADLESS mode/);
    assert.match(stableSys, /ROLE_SENTINEL/);

    const plainRun = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--system-prompt', 'ROLE_SENTINEL', '--base-url', mock.url, 'q'],
      { cwd: dir }
    );
    assert.equal(plainRun.code, 0);
    const plainSys = mock.requests[1].body.messages[0].content;
    assert.equal(plainSys, 'ROLE_SENTINEL');
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('stable prefetch primes explicitly named small files and avoids exploration turns', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'audit.txt'), 'alpha\nTODO here\n');
  const mock = await createMockServer([textTurn('prefetched answer')]);
  try {
    const { code, stdout, stderr } = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--stable', '--permission-mode', 'plan', '--base-url', mock.url, 'Audit audit.txt only'],
      { cwd: dir }
    );
    assert.equal(code, 0, stderr);
    assert.equal(mock.requests.length, 1, 'prefetch should let a narrow audit finish in one model turn');
    const user = mock.requests[0].body.messages.find((m) => m.role === 'user');
    assert.match(user.content, /Stable deterministic prefetch evidence/);
    assert.match(user.content, /2 \| TODO here/);
    assert.match(user.content, /Do not re-read or glob/);
    const obj = JSON.parse(stdout.trim());
    assert.equal(obj.result, 'prefetched answer');
    assert.equal(obj.turns, 1);
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});
