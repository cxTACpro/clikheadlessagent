import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// sweep every clik-ws-/clik-tools- dir this run leaked — 61 empty dirs
// accumulated in Temp before this guard existed
after(() => {
  const cutoff = Date.now() - 60 * 1000;
  for (const f of readdirSync(tmpdir())) {
    if (!/^clik-(ws|tools)-/.test(f)) continue;
    try {
      rmSync(join(tmpdir(), f), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {}
    void cutoff;
  }
});
import { createToolExecutor, resolveWorkspacePath } from '../src/tools/index.mjs';
import { createUnifiedDiff } from '../src/tools/fs-tools.mjs';

function setup() {
  const cwd = mkdtempSync(join(tmpdir(), 'clik-tools-'));
  const checkpoints = [];
  const exec = createToolExecutor({
    cwd,
    bashTimeoutMs: 5000,
    onCheckpoint: (cp) => checkpoints.push(cp),
  });
  return { cwd, exec, checkpoints };
}

test('resolveWorkspacePath blocks escape, allows inside', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'clik-ws-'));
  assert.equal(resolveWorkspacePath(cwd, 'a/b.txt'), join(cwd, 'a', 'b.txt'));
  assert.throws(() => resolveWorkspacePath(cwd, '../x.txt'), /escapes workspace/);
  assert.doesNotThrow(() =>
    resolveWorkspacePath(cwd, '../x.txt', { allowOutside: true })
  );
});

test('read_file: line ranges, numbering', async () => {
  const { cwd, exec } = setup();
  writeFileSync(join(cwd, 'f.txt'), 'alpha\nbeta\ngamma\ndelta');
  const r = await exec.execute('read_file', { path: 'f.txt', start_line: 2, end_line: 3 });
  assert.ok(r.ok);
  assert.ok(r.output.text.includes('2 | beta'));
  assert.ok(r.output.text.includes('3 | gamma'));
  assert.ok(!r.output.text.includes('1 | alpha'));
  assert.equal(r.output.total_lines, 4);
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('read_file: binary detection', async () => {
  const { cwd, exec } = setup();
  writeFileSync(join(cwd, 'b.bin'), Buffer.from([0x41, 0x00, 0x42]));
  const r = await exec.execute('read_file', { path: 'b.bin' });
  assert.ok(r.ok);
  assert.equal(r.output.binary, true);
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('read_file: truncation at 500 lines', async () => {
  const { cwd, exec } = setup();
  writeFileSync(join(cwd, 'big.txt'), Array.from({ length: 600 }, (_, i) => `line${i}`).join('\n'));
  const r = await exec.execute('read_file', { path: 'big.txt' });
  assert.ok(r.ok);
  assert.equal(r.output.truncated, true);
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('write_file: creates nested dirs, diff, checkpoint', async () => {
  const { cwd, exec, checkpoints } = setup();
  const r = await exec.execute('write_file', {
    path: 'deep/nested/f.txt',
    content: 'hello\nworld',
  });
  assert.ok(r.ok);
  assert.ok(existsSync(join(cwd, 'deep', 'nested', 'f.txt')));
  assert.equal(r.output.created, true);
  assert.ok(r.output.diff.includes('+++ b/deep/nested/f.txt'));
  assert.ok(r.output.diff.includes('+hello'));
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].existed, false);
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('edit_file: single replacement + unified diff', async () => {
  const { cwd, exec, checkpoints } = setup();
  writeFileSync(join(cwd, 'f.txt'), 'aaa\nbbb\nccc');
  const r = await exec.execute('edit_file', {
    path: 'f.txt',
    old_string: 'bbb',
    new_string: 'BBB',
  });
  assert.ok(r.ok);
  assert.equal(readFileSync(join(cwd, 'f.txt'), 'utf8'), 'aaa\nBBB\nccc');
  assert.ok(r.output.diff.includes('-bbb'));
  assert.ok(r.output.diff.includes('+BBB'));
  assert.ok(r.output.diff.includes('@@'));
  assert.equal(checkpoints.length, 1);
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('edit_file: errors', async () => {
  const { cwd, exec } = setup();
  const missing = await exec.execute('edit_file', {
    path: 'nope.txt',
    old_string: 'x',
    new_string: 'y',
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not found/i);

  writeFileSync(join(cwd, 'dup.txt'), 'x\ny\nx\nz');
  const amb = await exec.execute('edit_file', {
    path: 'dup.txt',
    old_string: 'x',
    new_string: 'X',
  });
  assert.equal(amb.ok, false);
  assert.match(amb.error, /2 locations/);
  assert.match(amb.error, /lines: 1, 3/);

  const all = await exec.execute('edit_file', {
    path: 'dup.txt',
    old_string: 'x',
    new_string: 'X',
    replace_all: true,
  });
  assert.ok(all.ok);
  assert.equal(all.output.replacements, 2);
  assert.equal(readFileSync(join(cwd, 'dup.txt'), 'utf8'), 'X\ny\nX\nz');

  const notFound = await exec.execute('edit_file', {
    path: 'dup.txt',
    old_string: 'QQQ',
    new_string: 'w',
  });
  assert.match(notFound.error, /old_string not found/);

  const identical = await exec.execute('edit_file', {
    path: 'dup.txt',
    old_string: 'X',
    new_string: 'X',
  });
  assert.match(identical.error, /identical/);
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('edit_file: preserves CRLF endings', async () => {
  const { cwd, exec } = setup();
  writeFileSync(join(cwd, 'win.txt'), 'line1\r\nline2\r\nline3\r\n');
  const r = await exec.execute('edit_file', {
    path: 'win.txt',
    old_string: 'line1\nline2',
    new_string: 'L1\nL2',
  });
  assert.ok(r.ok);
  const after = readFileSync(join(cwd, 'win.txt'), 'utf8');
  assert.equal(after, 'L1\r\nL2\r\nline3\r\n');
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('createUnifiedDiff produces hunk headers', () => {
  const diff = createUnifiedDiff('f.txt', 'a\nb\nc', 'a\nB\nc');
  assert.match(diff, /--- a\/f\.txt/);
  assert.match(diff, /\+\+\+ b\/f\.txt/);
  assert.match(diff, /@@ -\d+,\d+ \+\d+,\d+ @@/);
  assert.ok(diff.includes('-b'));
  assert.ok(diff.includes('+B'));
});

test('list_dir sorted, skips node_modules/.git', async () => {
  const { cwd, exec } = setup();
  mkdirSync(join(cwd, 'node_modules'), { recursive: true });
  writeFileSync(join(cwd, 'node_modules', 'junk.js'), 'x');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'a.js'), 'x');
  writeFileSync(join(cwd, 'b.txt'), 'y');
  const r = await exec.execute('list_dir', {});
  assert.ok(r.ok);
  assert.ok(r.output.listing.includes('[dir] src'));
  assert.ok(r.output.listing.includes('[file] b.txt'));
  assert.ok(!r.output.listing.includes('node_modules'));
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('glob: **, *, {a,b}', async () => {
  const { cwd, exec } = setup();
  mkdirSync(join(cwd, 'src', 'deep'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'a.js'), '');
  writeFileSync(join(cwd, 'src', 'deep', 'b.js'), '');
  writeFileSync(join(cwd, 'src', 'c.ts'), '');
  const js = await exec.execute('glob', { pattern: '**/*.js' });
  assert.deepEqual(js.output.matches.sort(), ['src/a.js', 'src/deep/b.js']);
  const brace = await exec.execute('glob', { pattern: 'src/*.{js,ts}' });
  assert.deepEqual(brace.output.matches.sort(), ['src/a.js', 'src/c.ts']);
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('grep_search: regex, case-insensitive, glob filter, context', async () => {
  const { cwd, exec } = setup();
  writeFileSync(join(cwd, 'a.txt'), 'hello\nWORLD\nbye');
  writeFileSync(join(cwd, 'b.js'), 'world js');
  const r = await exec.execute('grep_search', { pattern: 'world', case_insensitive: true });
  assert.ok(r.ok);
  assert.ok(r.output.output.includes('a.txt:2:WORLD'));
  assert.ok(r.output.output.includes('b.js:1:world js'));
  const filtered = await exec.execute('grep_search', {
    pattern: 'world',
    glob: '*.txt',
    case_insensitive: true,
  });
  assert.ok(filtered.output.output.includes('a.txt'));
  assert.ok(!filtered.output.output.includes('b.js'));
  const ctx = await exec.execute('grep_search', {
    pattern: 'WORLD',
    context_lines: 1,
  });
  assert.ok(ctx.output.output.includes('a.txt:1:hello'));
  assert.ok(ctx.output.output.includes('a.txt:3:bye'));
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('bash: cwd lock, timeout, truncation', async () => {
  const { cwd, exec } = setup();
  const echo = await exec.execute('bash', { command: 'echo hello' });
  assert.ok(echo.ok);
  assert.equal(echo.output.exit_code, 0);
  assert.match(echo.output.stdout, /hello/);

  const escaped = await exec.execute('bash', { command: 'echo x', cwd: '..' });
  assert.equal(escaped.ok, false);
  assert.match(escaped.error, /escapes workspace/);

  const timeout = await exec.execute('bash', {
    command:
      process.platform === 'win32'
        ? 'ping -n 10 127.0.0.1 >nul'
        : 'sleep 10',
    timeout_ms: 300,
  });
  assert.ok(timeout.ok);
  assert.equal(timeout.output.timed_out, true);

  const big = await exec.execute('bash', {
    command: 'node -e "process.stdout.write(\'x\'.repeat(40000))"',
  });
  assert.ok(big.ok);
  assert.equal(big.output.truncated, true);
  assert.ok(big.output.stdout.length < 40000);
  assert.ok(big.output.stdout.includes('[truncated'));
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('edit_file on 3000-line file: fast, accurate @@ line numbers', async () => {
  const { cwd, exec } = setup();
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`);
  lines[1499] = 'OLD_LINE_1500';
  writeFileSync(join(cwd, 'huge.txt'), lines.join('\n'));
  const started = Date.now();
  const r = await exec.execute('edit_file', {
    path: 'huge.txt',
    old_string: 'OLD_LINE_1500',
    new_string: 'NEW_LINE_1500',
  });
  const elapsed = Date.now() - started;
  assert.ok(r.ok, r.error);
  assert.ok(elapsed < 5000, `took ${elapsed}ms`);
  assert.match(r.output.diff, /@@ -149[0-9],\d+ \+149[0-9],\d+ @@/);
  assert.ok(r.output.diff.includes('-OLD_LINE_1500'));
  assert.ok(r.output.diff.includes('+NEW_LINE_1500'));
  const content = readFileSync(join(cwd, 'huge.txt'), 'utf8').split('\n');
  assert.equal(content[1499], 'NEW_LINE_1500');
  assert.equal(content.length, 3000);
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});

test('read_file truncated at 500 lines reports end_line 500', async () => {
  const { cwd, exec } = setup();
  writeFileSync(
    join(cwd, 'big2.txt'),
    Array.from({ length: 800 }, (_, i) => `l${i}`).join('\n')
  );
  const r = await exec.execute('read_file', { path: 'big2.txt' });
  assert.ok(r.ok);
  assert.equal(r.output.truncated, true);
  assert.equal(r.output.end_line, 500);
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* windows handle race — cosmetic */ }
});
