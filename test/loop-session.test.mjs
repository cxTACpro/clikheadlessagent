import { test, after } from 'node:test';
import { parseSessionText } from '../src/session.mjs';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  rmSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createMockServer, toolTurn, textTurn } from './mock-server.mjs';
import { estimateCostUsd } from '../src/config.mjs';

const BIN = join(import.meta.dirname, '..', 'bin', 'clik-agent.mjs');

function tmp() {
  return mkdtempSync(join(tmpdir(), 'clik-loop-'));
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

function sessionFiles(dir) {
  const sd = join(dir, '.clik-agent', 'sessions');
  if (!existsSync(sd)) return [];
  return readdirSync(sd).filter((f) => f.endsWith('.json'));
}

test('clik free aliases price at zero cost', () => {
  for (const model of ['power-auto', 'auto', 'big-pickle', 'kilo-auto/free', 'openrouter/free', 'subq-savant-1.4-free', 'tinsel-alpha-free']) {
    assert.equal(estimateCostUsd(model, 1000, 1000), 0, model);
  }
  assert.ok(estimateCostUsd('unknown-paid-model', 1000, 1000) > 0);
});

test('--max-turns 2 -> exit 3 max_turns', async () => {
  const dir = tmp();
  const mock = await createMockServer([
    toolTurn('read_file', { path: 'a.txt' }, { id: 'c1' }),
    toolTurn('read_file', { path: 'b.txt' }, { id: 'c2' }),
    toolTurn('read_file', { path: 'c.txt' }, { id: 'c3' }),
  ]);
  writeFileSync(join(dir, 'a.txt'), 'a');
  writeFileSync(join(dir, 'b.txt'), 'b');
  try {
    const { code, stdout } = await runCli(
      [
        '-p',
        '--output-format',
        'json',
        '--bare',
        '--base-url',
        mock.url,
        '--max-turns',
        '2',
        'q',
      ],
      { cwd: dir }
    );
    assert.equal(code, 3);
    const obj = JSON.parse(stdout.trim());
    assert.equal(obj.exit_reason, 'max_turns');
    assert.equal(obj.turns, 2);
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('--max-budget-usd circuit breaker -> exit 4', async () => {
  const dir = tmp();
  const mock = await createMockServer([
    toolTurn('read_file', { path: 'a.txt' }),
    textTurn('done'),
  ]);
  writeFileSync(join(dir, 'a.txt'), 'a');
  try {
    const { code, stdout } = await runCli(
      [
        '-p',
        '--output-format',
        'json',
        '--bare',
        '--base-url',
        mock.url,
        '--model',
        'gpt-4o',
        '--max-budget-usd',
        '0.0000001',
        'q',
      ],
      { cwd: dir }
    );
    assert.equal(code, 4);
    const obj = JSON.parse(stdout.trim());
    assert.equal(obj.exit_reason, 'max_budget');
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('loop detection: repeated identical tool call -> exit 5', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'f.txt'), 'same');
  const mock = await createMockServer(
    Array.from({ length: 5 }, (_, i) =>
      toolTurn('read_file', { path: 'f.txt' }, { id: `c${i}` })
    )
  );
  try {
    const { code, stdout } = await runCli(
      [
        '-p',
        '--output-format',
        'json',
        '--bare',
        '--base-url',
        mock.url,
        '--loop-threshold',
        '3',
        'q',
      ],
      { cwd: dir }
    );
    assert.equal(code, 5);
    const obj = JSON.parse(stdout.trim());
    assert.equal(obj.exit_reason, 'loop_detected');
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('context compaction at 80% threshold preserves system+diffs', async () => {
  const dir = tmp();
  // large file so the tool result pushes estimated tokens over 80% of 1200
  const bigContent = 'word '.repeat(800);
  writeFileSync(join(dir, 'big.txt'), bigContent);
  const mock = await createMockServer([
    toolTurn('write_file', { path: 'out.txt', content: 'EDITED_CONTENT_1' }),
    toolTurn('read_file', { path: 'big.txt' }),
    toolTurn('read_file', { path: 'big.txt' }),
    textTurn('final answer'),
  ]);
  try {
    const { code, stdout, stderr } = await runCli(
      [
        '-p',
        '--output-format',
        'stream-json',
        '--bare',
        '--base-url',
        mock.url,
        '--context-window',
        '1200',
        '--permission-mode',
        'full-auto',
        'do the task',
      ],
      { cwd: dir }
    );
    assert.equal(code, 0, `stderr: ${stderr}`);
    const events = stdout.trim().split('\n').map((l) => JSON.parse(l));
    const comp = events.find((e) => e.type === 'compaction');
    assert.ok(comp, 'expected compaction event');
    assert.ok(comp.after_tokens < comp.before_tokens);
    assert.ok(comp.after_tokens < 1200 * 0.8);
    // find the request sent after compaction: its messages must contain summary
    const postCompact = mock.requests[mock.requests.length - 1].body.messages;
    assert.equal(postCompact[0].role, 'system');
    const summary = postCompact.find((m) =>
      String(m.content).includes('[COMPACTED CONTEXT SUMMARY]')
    );
    assert.ok(summary, 'summary message present');
    assert.match(summary.content, /Active Task Objective/);
    assert.match(summary.content, /do the task/);
    assert.match(summary.content, /EDITED_CONTENT_1/);
    // tool_calls must not be orphaned: no assistant tool_calls followed by missing tool results is hard to check;
    // ensure no message sequence has assistant.tool_calls without following tool messages
    for (let i = 0; i < postCompact.length; i++) {
      const m = postCompact[i];
      if (m.role === 'assistant' && m.tool_calls?.length) {
        let j = i + 1;
        for (const tc of m.tool_calls) {
          assert.equal(postCompact[j]?.role, 'tool', 'tool result must follow');
          j++;
        }
      }
      assert.ok(
        !(m.role === 'tool' && !postCompact
          .slice(0, i)
          .some((x) => x.role === 'assistant' && x.tool_calls)),
        'tool message must have preceding assistant tool_calls'
      );
    }
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('session persistence: checkpoints, history, --resume, --continue', async () => {
  const dir = tmp();
  const mock1 = await createMockServer([
    toolTurn('write_file', { path: 'made.txt', content: 'persisted' }),
    textTurn('file created'),
  ]);
  try {
    const { code, stdout } = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock1.url, '--permission-mode', 'full-auto', 'make it'],
      { cwd: dir }
    );
    assert.equal(code, 0);
    const obj = JSON.parse(stdout.trim());
    const sid = obj.session_id;
    const files = sessionFiles(dir);
    assert.ok(files.includes(`${sid}.json`));
    const saved = parseSessionText(readFileSync(join(dir, '.clik-agent', 'sessions', `${sid}.json`), 'utf8'));
    assert.equal(saved.checkpoints.length, 1);
    assert.equal(saved.checkpoints[0].path, 'made.txt');
    assert.ok(saved.recent_diffs[0].includes('+persisted'));
    assert.ok(saved.tool_history.some((h) => h.name === 'write_file'));
    assert.ok(existsSync(join(dir, 'made.txt')));
  } finally {
    await mock1.close();
  }

  const mock2 = await createMockServer([textTurn('resumed answer')]);
  try {
    const { code, stdout } = await runCli(
      [
        '-p',
        '--output-format',
        'json',
        '--bare',
        '--base-url',
        mock2.url,
        '--resume',
        parseSessionText(
          readFileSync(
            join(dir, '.clik-agent', 'sessions', sessionFiles(dir)[0]),
            'utf8'
          )
        ).id,
        'follow up',
      ],
      { cwd: dir }
    );
    assert.equal(code, 0);
    const msgs = mock2.requests[0].body.messages;
    assert.ok(msgs.some((m) => m.role === 'user' && m.content === 'make it'));
    assert.ok(
      msgs.some(
        (m) => m.role === 'assistant' && m.tool_calls?.[0]?.function?.name === 'write_file'
      )
    );
    assert.ok(msgs.some((m) => m.role === 'tool'));
    const obj = JSON.parse(stdout.trim());
    assert.equal(obj.exit_reason, 'completed');
  } finally {
    await mock2.close();
  }

  const mock3 = await createMockServer([textTurn('continued')]);
  try {
    const { code } = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock3.url, '-c', 'again'],
      { cwd: dir }
    );
    assert.equal(code, 0);
    const msgs = mock3.requests[0].body.messages;
    assert.ok(msgs.some((m) => m.role === 'user' && m.content === 'make it'));
  } finally {
    await mock3.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('resume after --max-turns executes new turns', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'a.txt'), 'a');
  const mock = await createMockServer([
    toolTurn('read_file', { path: 'a.txt' }, { id: 'c1' }),
    toolTurn('read_file', { path: 'a.txt' }, { id: 'c2' }),
    textTurn('resumed and done'),
  ]);
  try {
    const r1 = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock.url, '--max-turns', '1', 'go'],
      { cwd: dir }
    );
    assert.equal(r1.code, 3);
    const sid = JSON.parse(r1.stdout.trim()).session_id;

    const r2 = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock.url, '--resume', sid, 'finish'],
      { cwd: dir }
    );
    assert.equal(r2.code, 0, r2.stderr);
    const obj = JSON.parse(r2.stdout.trim());
    assert.equal(obj.exit_reason, 'completed');
    assert.equal(obj.result, 'resumed and done');
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('resume after loop_detected sends valid history (no dangling tool_calls)', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'f.txt'), 'x');
  const mock = await createMockServer([
    toolTurn('read_file', { path: 'f.txt' }, { id: 'dup0' }),
    toolTurn('read_file', { path: 'f.txt' }, { id: 'dup1' }),
    textTurn('recovered'),
  ]);
  try {
    const r1 = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock.url, '--loop-threshold', '2', 'spin'],
      { cwd: dir }
    );
    assert.equal(r1.code, 5);
    const sid = JSON.parse(r1.stdout.trim()).session_id;

    const r2 = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--base-url', mock.url, '--resume', sid, 'continue'],
      { cwd: dir }
    );
    assert.equal(r2.code, 0, r2.stderr);
    const msgs = mock.requests[mock.requests.length - 1].body.messages;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.role === 'assistant' && m.tool_calls?.length) {
        for (const tc of m.tool_calls) {
          const found = msgs.some(
            (x, j) => j > i && x.role === 'tool' && x.tool_call_id === tc.id
          );
          assert.ok(found, `tool_call ${tc.id} missing tool result`);
        }
      }
      if (m.role === 'tool') {
        const hasParent = msgs
          .slice(0, i)
          .some((x) => x.role === 'assistant' && x.tool_calls?.some((tc) => tc.id === m.tool_call_id));
        assert.ok(hasParent, `tool message ${m.tool_call_id} has no parent tool_call`);
      }
    }
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('stable mode: duplicate loop is cached/suppressed and finalizes with non-empty partial', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'f.txt'), 'evidence-line');
  const mock = await createMockServer([
    toolTurn('read_file', { path: 'f.txt' }, { id: 'dup0' }),
    toolTurn('read_file', { path: 'f.txt' }, { id: 'dup1' }),
    textTurn('PARTIAL: f.txt contains evidence-line'),
  ]);
  try {
    const { code, stdout, stderr } = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--stable', '--base-url', mock.url, '--loop-threshold', '2', '--max-turns', '5', 'audit f.txt'],
      { cwd: dir }
    );
    assert.equal(code, 0, stderr);
    const obj = JSON.parse(stdout.trim());
    assert.equal(obj.exit_reason, 'completed');
    assert.equal(obj.recovered, true);
    assert.equal(obj.partial, true);
    assert.match(obj.result, /evidence-line/);
    assert.equal(obj.stabilization.reason, 'loop_detected');
    // Finalization is a no-tools turn: the provider request omits tool schemas entirely.
    assert.equal(mock.requests.length, 3);
    assert.equal(mock.requests[2].body.tools, undefined);
    const firstTools = mock.requests[0].body.tools.map((t) => t.function.name);
    assert.ok(!firstTools.includes('spawn_agents'), 'stable mode hides nested spawning');
    assert.ok(firstTools.includes('read_file'));
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('stable mode reserves final max-turn for synthesis instead of empty max_turns result', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'a.txt'), 'alpha evidence');
  const mock = await createMockServer([
    toolTurn('read_file', { path: 'a.txt' }, { id: 'c1' }),
    textTurn('PARTIAL synthesis: alpha evidence'),
  ]);
  try {
    const { code, stdout, stderr } = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--shstem', '--base-url', mock.url, '--max-turns', '2', 'audit a.txt'],
      { cwd: dir }
    );
    assert.equal(code, 0, stderr);
    const obj = JSON.parse(stdout.trim());
    assert.equal(obj.exit_reason, 'completed');
    assert.equal(obj.recovered, true);
    assert.equal(obj.turns, 2);
    assert.equal(obj.partial, true);
    assert.match(obj.result, /alpha evidence/);
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[1].body.tools, undefined);
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

test('stable mode hard-caps provider calls at time budget and returns transcript digest', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'slow.txt'), 'slow-file-evidence');
  const mock = await createMockServer([
    toolTurn('read_file', { path: 'slow.txt' }, { id: 'c1' }),
    { ...textTurn('too late'), delayMs: 1600 },
  ]);
  try {
    const started = Date.now();
    const { code, stdout, stderr } = await runCli(
      ['-p', '--output-format', 'json', '--bare', '--stable', '--base-url', mock.url, '--time-budget-s', '1', '--max-turns', '5', 'audit slow.txt'],
      { cwd: dir }
    );
    const elapsed = Date.now() - started;
    assert.equal(code, 6, stderr);
    assert.ok(elapsed < 5000, `took too long: ${elapsed}ms`);
    const obj = JSON.parse(stdout.trim());
    assert.equal(obj.exit_reason, 'time_budget');
    assert.equal(obj.partial, true);
    assert.match(obj.result, /PARTIAL evidence report/);
    assert.match(obj.result, /slow-file-evidence/);
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});

after(() => {
  for (const f of readdirSync(tmpdir())) {
    if (!/^clik-(loop|sess|work)-/.test(f)) continue;
    try { rmSync(join(tmpdir(), f), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
  }
});
