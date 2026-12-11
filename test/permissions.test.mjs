import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

after(() => {
  for (const f of readdirSync(tmpdir())) {
    if (!/^clik-perm-/.test(f)) continue;
    try { rmSync(join(tmpdir(), f), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
  }
});
import { spawn } from 'node:child_process';
import {
  createPermissionChecker,
  parseToolRule,
  splitShellSegments,
  isDestructiveOrMutatingBash,
  isReadOnlyPlanCommand,
  normalizeToolName,
} from '../src/permissions.mjs';
import { createMockServer, toolTurn, textTurn } from './mock-server.mjs';

const BIN = join(import.meta.dirname, '..', 'bin', 'clik-agent.mjs');

function tmp() {
  return mkdtempSync(join(tmpdir(), 'clik-perm-'));
}

function checker(opts) {
  return createPermissionChecker({ cwd: tmp(), interactive: false, ...opts });
}

test('tool alias normalization', () => {
  assert.equal(normalizeToolName('read'), 'read_file');
  assert.equal(normalizeToolName('Write'), 'write_file');
  assert.equal(normalizeToolName('EDIT'), 'edit_file');
  assert.equal(normalizeToolName('ls'), 'list_dir');
  assert.equal(normalizeToolName('shell'), 'bash');
  assert.equal(normalizeToolName('grep'), 'grep_search');
});

test('parseToolRule parses Tool(pattern) syntax', () => {
  const r1 = parseToolRule('Bash(git diff:*)');
  assert.equal(r1.tool, 'bash');
  assert.equal(r1.bashPrefix, 'git diff');
  const r2 = parseToolRule('Edit(src/**)');
  assert.equal(r2.tool, 'edit_file');
  assert.equal(r2.pattern, 'src/**');
  const r3 = parseToolRule('write_file');
  assert.equal(r3.tool, 'write_file');
  assert.equal(r3.pattern, null);
});

test('splitShellSegments splits compound commands respecting quotes', () => {
  assert.deepEqual(splitShellSegments('git diff && rm -rf .'), ['git diff', 'rm -rf .']);
  assert.deepEqual(splitShellSegments('echo "a && b"; cat c'), ['echo "a && b"', 'cat c']);
  assert.deepEqual(splitShellSegments("echo 'x | y' | grep z"), ["echo 'x | y'", 'grep z']);
  assert.deepEqual(splitShellSegments('a || b\nc'), ['a', 'b', 'c']);
  const subs = splitShellSegments('echo $(rm -rf /) && ls');
  assert.ok(subs.some((s) => s.includes('rm -rf /')));
});

test('plan mode denies mutations, allows read-only', async () => {
  const c = checker({ mode: 'plan' });
  assert.equal((await c.check('write_file', { path: 'a.txt', content: 'x' })).decision, 'deny');
  assert.equal((await c.check('edit_file', { path: 'a', old_string: 'x', new_string: 'y' })).decision, 'deny');
  assert.equal(
    (await c.check('write_file', { path: 'a' })).reason,
    'Plan mode forbids file mutations (write_file/edit_file).'
  );
  assert.equal((await c.check('bash', { command: 'rm -rf foo' })).decision, 'deny');
  assert.equal((await c.check('bash', { command: 'echo x > out.txt' })).decision, 'deny');
  assert.equal((await c.check('bash', { command: 'git commit -m x' })).decision, 'deny');
  assert.equal((await c.check('bash', { command: 'sed -i s/a/b/ f' })).decision, 'deny');
  assert.equal((await c.check('read_file', { path: 'a.txt' })).decision, 'allow');
  assert.equal((await c.check('list_dir', {})).decision, 'allow');
  assert.equal((await c.check('glob', { pattern: '**' })).decision, 'allow');
  assert.equal((await c.check('grep_search', { pattern: 'x' })).decision, 'allow');
  assert.equal((await c.check('bash', { command: 'git status' })).decision, 'allow');
  assert.equal((await c.check('bash', { command: 'git diff --stat' })).decision, 'allow');
});

test('single-pipe without spaces splits correctly (no segment bypass)', async () => {
  assert.deepEqual(splitShellSegments('echo hi|rm -rf .'), ['echo hi', 'rm -rf .']);
  assert.deepEqual(splitShellSegments('git diff & rm -rf .'), ['git diff', 'rm -rf .']);
  assert.deepEqual(splitShellSegments('echo x 2>&1 | grep y'), ['echo x 2>&1', 'grep y']);
  const c = checker({ mode: 'suggest', disallowedTools: ['Bash(rm:*)'] });
  assert.equal((await c.check('bash', { command: 'echo hi|rm -rf .' })).decision, 'deny');
  assert.equal((await c.check('bash', { command: 'git diff & rm -rf .' })).decision, 'deny');
  assert.equal((await c.check('bash', { command: 'echo x 2>&1 | grep y' })).decision, 'deny'); // suggest headless denies bash anyway
  const plan = checker({ mode: 'plan' });
  assert.equal((await plan.check('bash', { command: 'git status | grep branch' })).decision, 'allow');
});

test('plan mode blocks interpreter exec and find -delete', async () => {
  const plan = checker({ mode: 'plan' });
  assert.equal(
    (await plan.check('bash', { command: 'node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"' })).decision,
    'deny'
  );
  assert.equal((await plan.check('bash', { command: 'python -c "open(\'x\',\'w\')"' })).decision, 'deny');
  assert.equal((await plan.check('bash', { command: 'find . -delete' })).decision, 'deny');
  assert.equal((await plan.check('bash', { command: 'find . -exec rm {} \\;' })).decision, 'deny');
  assert.equal((await plan.check('bash', { command: 'find . -name "*.js"' })).decision, 'allow');
  assert.equal((await plan.check('bash', { command: 'node --version' })).decision, 'allow');
  assert.equal((await plan.check('bash', { command: 'npm test' })).decision, 'deny');
  assert.equal((await plan.check('bash', { command: 'npm list' })).decision, 'allow');
});

test('isDestructiveOrMutatingBash detects mutations', () => {
  assert.ok(isDestructiveOrMutatingBash('rm -rf x'));
  assert.ok(isDestructiveOrMutatingBash('echo hi > f.txt'));
  assert.ok(isDestructiveOrMutatingBash('git status && npm install'));
  assert.ok(isDestructiveOrMutatingBash('curl http://x -o f'));
  assert.ok(isDestructiveOrMutatingBash('sed -i s/a/b/ f'));
  assert.ok(!isDestructiveOrMutatingBash('git status'));
  assert.ok(!isDestructiveOrMutatingBash('cat file.txt'));
});

test('isReadOnlyPlanCommand allowlist', () => {
  assert.ok(isReadOnlyPlanCommand('git status'));
  assert.ok(isReadOnlyPlanCommand('git diff && ls -la'));
  assert.ok(!isReadOnlyPlanCommand('git status && rm x'));
  assert.ok(!isReadOnlyPlanCommand('echo hi > f'));
  assert.ok(!isReadOnlyPlanCommand('random-binary --x'));
});

test('suggest headless denies mutating; auto-edit allows writes but not bash', async () => {
  const suggest = checker({ mode: 'suggest' });
  assert.equal((await suggest.check('write_file', { path: 'a' })).decision, 'deny');
  assert.equal((await suggest.check('bash', { command: 'ls' })).decision, 'deny');
  assert.equal((await suggest.check('read_file', { path: 'a' })).decision, 'allow');

  const autoEdit = checker({ mode: 'auto-edit' });
  assert.equal((await autoEdit.check('write_file', { path: 'a' })).decision, 'allow');
  assert.equal((await autoEdit.check('edit_file', { path: 'a', old_string: 'x', new_string: 'y' })).decision, 'allow');
  assert.equal((await autoEdit.check('bash', { command: 'ls' })).decision, 'deny');

  const full = checker({ mode: 'full-auto' });
  assert.equal((await full.check('bash', { command: 'ls -la' })).decision, 'allow');
  assert.equal((await full.check('bash', { command: 'rm -rf /' })).decision, 'deny');

  const bypass = checker({ mode: 'bypassPermissions' });
  assert.equal((await bypass.check('write_file', { path: 'a' })).decision, 'allow');
});

test('interactive promptUser in suggest mode', async () => {
  const c = createPermissionChecker({
    mode: 'suggest',
    cwd: tmp(),
    interactive: true,
    promptUser: async () => true,
  });
  assert.equal((await c.check('write_file', { path: 'a' })).decision, 'allow');
  const c2 = createPermissionChecker({
    mode: 'suggest',
    cwd: tmp(),
    interactive: true,
    promptUser: async () => false,
  });
  assert.equal((await c2.check('write_file', { path: 'a' })).decision, 'deny');
});

test('workspace traversal blocked, bypassPermissions escapes', async () => {
  const c = checker({ mode: 'full-auto' });
  assert.equal((await c.check('write_file', { path: '../escape.txt' })).decision, 'deny');
  assert.equal((await c.check('read_file', { path: '../secret' })).decision, 'deny');
  assert.equal(
    (await c.check('bash', { command: 'ls', cwd: '..' })).decision,
    'deny'
  );
  const bypass = checker({ mode: 'bypassPermissions' });
  assert.equal((await bypass.check('read_file', { path: '../secret' })).decision, 'allow');
});

test('allowedTools/disallowedTools rules', async () => {
  const c = checker({
    mode: 'suggest',
    allowedTools: ['Bash(git diff:*)'],
    disallowedTools: ['Bash(rm:*)'],
  });
  assert.equal((await c.check('bash', { command: 'git diff --stat' })).decision, 'allow');
  assert.equal((await c.check('bash', { command: 'rm -rf tmp' })).decision, 'deny');
  assert.equal((await c.check('bash', { command: 'git diff && rm -rf tmp' })).decision, 'deny');
  // allowedTools requires ALL segments match
  assert.equal((await c.check('bash', { command: 'git diff && echo hi' })).decision, 'deny');
  assert.equal((await c.check('bash', { command: 'git diff --stat && git diff HEAD~1' })).decision, 'allow');
});

test('disallowedTools overrides full-auto and bypassPermissions', async () => {
  for (const mode of ['full-auto', 'bypassPermissions']) {
    const c = checker({ mode, disallowedTools: ['Bash(rm:*)', 'write_file'] });
    assert.equal((await c.check('bash', { command: 'rm x' })).decision, 'deny');
    assert.equal((await c.check('write_file', { path: 'a' })).decision, 'deny');
    assert.equal((await c.check('bash', { command: 'ls' })).decision, 'allow');
  }
});

function runCli(args, { cwd, input } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn('node', [BIN, ...args], { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    if (input != null) {
      child.stdin.write(input);
    }
    child.stdin.end();
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

test('E2E: plan mode blocks write_file, file not created, exits 0', async () => {
  const dir = tmp();
  const mock = await createMockServer([
    toolTurn('write_file', { path: 'evil.txt', content: 'nope' }),
    textTurn('Here is the plan: ...'),
  ]);
  try {
    const { code, stdout } = await runCli(
      [
        '-p',
        '--output-format',
        'stream-json',
        '--permission-mode',
        'plan',
        '--bare',
        '--base-url',
        mock.url,
        'make a file',
      ],
      { cwd: dir }
    );
    assert.equal(code, 0);
    const advertised = mock.requests[0].body.tools.map((t) => t.function.name);
    assert.ok(!advertised.includes('write_file'), 'plan mode must not advertise write_file');
    assert.ok(!advertised.includes('edit_file'), 'plan mode must not advertise edit_file');
    assert.ok(!existsSync(join(dir, 'evil.txt')), 'file must not be created');
    const events = stdout.trim().split('\n').map((l) => JSON.parse(l));
    const denied = events.find(
      (e) => e.type === 'tool_result' && e.error?.includes('Plan mode')
    );
    assert.ok(denied, 'expected a plan-mode denial tool_result');
    assert.ok(!denied.ok);
  } finally {
    await mock.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
  }
});
