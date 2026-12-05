import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  statSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { resolveWorkspacePath } from './index.mjs';

const MAX_OUTPUT_CHARS = 50_000;
const MAX_LINES = 500;

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function createUnifiedDiff(filePath, before, after) {
  const aFull = before == null ? [] : String(before).split('\n');
  const bFull = after == null ? [] : String(after).split('\n');
  const label = filePath;

  // trim common prefix/suffix so LCS only runs on the changed middle
  let prefixLen = 0;
  while (
    prefixLen < aFull.length &&
    prefixLen < bFull.length &&
    aFull[prefixLen] === bFull[prefixLen]
  ) {
    prefixLen++;
  }
  let suffixLen = 0;
  while (
    suffixLen < aFull.length - prefixLen &&
    suffixLen < bFull.length - prefixLen &&
    aFull[aFull.length - 1 - suffixLen] === bFull[bFull.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }
  const midA = aFull.slice(prefixLen, aFull.length - suffixLen);
  const midB = bFull.slice(prefixLen, bFull.length - suffixLen);

  if (midA.length === 0 && midB.length === 0) {
    return `--- a/${label}\n+++ b/${label}\n(no changes)`;
  }

  const CONTEXT = 3;
  const cap = (lines, marker) =>
    lines.length > 200
      ? [...lines.slice(0, 200), marker ?? `... [${lines.length - 200} more lines]`]
      : lines;

  if (midA.length * midB.length > 2_000_000) {
    const out = [
      `--- a/${label}`,
      `+++ b/${label}`,
      `@@ -${prefixLen + 1},${midA.length} +${prefixLen + 1},${midB.length} @@`,
    ];
    for (const l of cap(midA.map((l) => '-' + l), '-... [truncated]')) out.push(l);
    for (const l of cap(midB.map((l) => '+' + l), '+... [truncated]')) out.push(l);
    return out.join('\n');
  }

  const a = midA;
  const b = midB;
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ t: ' ', line: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ t: '-', line: a[i] });
      i++;
    } else {
      ops.push({ t: '+', line: b[j] });
      j++;
    }
  }
  while (i < m) ops.push({ t: '-', line: a[i++] });
  while (j < n) ops.push({ t: '+', line: b[j++] });

  const hunks = [];
  let k = 0;
  while (k < ops.length) {
    while (k < ops.length && ops[k].t === ' ') {
      const windowEnd = k + CONTEXT;
      const hasChange = ops
        .slice(k, k + 2 * CONTEXT + 1)
        .some((o) => o.t !== ' ');
      if (!hasChange) {
        k++;
        continue;
      }
      break;
    }
    if (k >= ops.length) break;
    const start = k;
    let lastChange = k;
    let p = k;
    while (p < ops.length) {
      if (ops[p].t !== ' ') {
        lastChange = p;
        p++;
        continue;
      }
      const runEnd = Math.min(ops.length, p + 2 * CONTEXT + 1);
      const nextChange = ops.slice(p + 1, runEnd + 1).findIndex((o) => o.t !== ' ');
      if (nextChange === -1) break;
      p++;
    }
    const end = Math.min(ops.length, lastChange + CONTEXT + 1);
    hunks.push(ops.slice(start, end));
    k = end;
  }

  if (hunks.length === 0) {
    return `--- a/${label}\n+++ b/${label}\n(no changes)`;
  }

  const out = [`--- a/${label}`, `+++ b/${label}`];
  for (let h = 0; h < hunks.length; h++) {
    const hunk = hunks[h];
    let aCount = 0;
    let bCount = 0;
    let aCursor = 0;
    let bCursor = 0;
    const idx = ops.indexOf(hunk[0]);
    for (let q = 0; q < idx; q++) {
      if (ops[q].t === ' ') {
        aCursor++;
        bCursor++;
      } else if (ops[q].t === '-') aCursor++;
      else bCursor++;
    }
    const lines = [];
    for (const op of hunk) {
      if (op.t === ' ') {
        aCount++;
        bCount++;
      } else if (op.t === '-') aCount++;
      else bCount++;
      lines.push(`${op.t}${op.line}`);
    }
    let aStart = prefixLen + aCursor + 1;
    let bStart = prefixLen + bCursor + 1;
    // restore context lines from the trimmed common prefix (first hunk)
    // and common suffix (last hunk)
    if (h === 0 && prefixLen > 0) {
      const ctx = Math.min(CONTEXT, prefixLen);
      const ctxLines = aFull.slice(prefixLen - ctx, prefixLen);
      lines.unshift(...ctxLines.map((l) => ' ' + l));
      aStart -= ctx;
      bStart -= ctx;
      aCount += ctx;
      bCount += ctx;
    }
    if (h === hunks.length - 1 && suffixLen > 0) {
      const ctx = Math.min(CONTEXT, suffixLen);
      const ctxLines = aFull.slice(aFull.length - suffixLen, aFull.length - suffixLen + ctx);
      lines.push(...ctxLines.map((l) => ' ' + l));
      aCount += ctx;
      bCount += ctx;
    }
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    out.push(...lines);
  }
  return out.join('\n');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) return count;
    count++;
    idx = found + needle.length;
  }
}

function lineNumbersOf(haystack, needle) {
  const lines = [];
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) return lines;
    const line = haystack.slice(0, found).split('\n').length;
    lines.push(line);
    idx = found + 1;
  }
}

export function createFsTools({ cwd, allowOutsideWorkspace = false, onCheckpoint }) {
  function resolvePath(p) {
    return resolveWorkspacePath(cwd, p, { allowOutside: allowOutsideWorkspace });
  }

  function read_file({ path, start_line, end_line }) {
    const resolved = resolvePath(path);
    if (!existsSync(resolved)) {
      throw new Error(`File not found: ${path}`);
    }
    const stat = statSync(resolved);
    if (stat.isDirectory()) {
      throw new Error(`Path is a directory, not a file: ${path}`);
    }
    const buf = readFileSync(resolved);
    if (isBinaryBuffer(buf)) {
      return { path, binary: true, size: stat.size, text: `[Binary file: ${path} (${stat.size} bytes)]` };
    }
    const text = buf.toString('utf8');
    const allLines = text.split('\n');
    const totalLines = allLines.length;
    const start = Math.max(1, start_line ?? 1);
    const end = Math.min(totalLines, end_line ?? totalLines);
    if (start > totalLines) {
      return { path, total_lines: totalLines, text: '', truncated: false, note: 'start_line beyond end of file' };
    }
    const selected = allLines.slice(start - 1, end);
    const numbered = selected.map((l, i) => `${start + i} | ${l}`);
    let output = numbered.join('\n');
    let truncated = false;
    let note;
    if (numbered.length > MAX_LINES) {
      output = numbered.slice(0, MAX_LINES).join('\n');
      truncated = true;
      note = `Truncated to ${MAX_LINES} lines`;
    }
    if (output.length > MAX_OUTPUT_CHARS) {
      output = output.slice(0, MAX_OUTPUT_CHARS);
      truncated = true;
      note = (note ? note + '; ' : '') + `Truncated at ${MAX_OUTPUT_CHARS} chars`;
    }
    const returnedCount = truncated
      ? output.split('\n').length
      : selected.length;
    return {
      path,
      start_line: start,
      end_line: start + returnedCount - 1,
      total_lines: totalLines,
      text: output,
      truncated,
      ...(note ? { note } : {}),
    };
  }

  function write_file({ path, content }, context = {}) {
    const resolved = resolvePath(path);
    const existed = existsSync(resolved);
    const before = existed ? readFileSync(resolved, 'utf8') : null;
    mkdirSync(dirname(resolved), { recursive: true });
    writeFileSync(resolved, content ?? '', 'utf8');
    const diff = createUnifiedDiff(path, before ?? '', content ?? '');
    if (onCheckpoint) {
      onCheckpoint({
        turn: context.turn ?? 0,
        path,
        existed,
        contentBefore: before,
        diff,
      });
    }
    return {
      path,
      bytes: Buffer.byteLength(content ?? '', 'utf8'),
      lines: String(content ?? '').split('\n').length,
      created: !existed,
      diff,
    };
  }

  function edit_file({ path, old_string, new_string, replace_all = false }, context = {}) {
    const resolved = resolvePath(path);
    if (!existsSync(resolved)) {
      throw new Error(`File not found: ${path}`);
    }
    if (old_string === '' || old_string == null) {
      throw new Error('old_string must not be empty');
    }
    if (old_string === new_string) {
      throw new Error('old_string and new_string are identical');
    }
    const before = readFileSync(resolved, 'utf8');
    const usesCRLF = before.includes('\r\n');

    let haystack = before;
    let needle = old_string;
    let replacement = new_string ?? '';
    if (usesCRLF) {
      needle = needle.replace(/\r?\n/g, '\r\n');
      replacement = replacement.replace(/\r?\n/g, '\r\n');
    }

    const count = countOccurrences(haystack, needle);
    if (count === 0) {
      throw new Error(`old_string not found in ${path}`);
    }
    if (count > 1 && !replace_all) {
      const lines = lineNumbersOf(haystack, needle);
      throw new Error(
        `old_string matches ${count} locations (lines: ${lines.join(', ')}). Provide more context or set replace_all: true.`
      );
    }

    const after = replace_all
      ? haystack.split(needle).join(replacement)
      : haystack.replace(needle, replacement);

    const diff = createUnifiedDiff(path, before, after);
    if (onCheckpoint) {
      onCheckpoint({
        turn: context.turn ?? 0,
        path,
        existed: true,
        contentBefore: before,
        diff,
      });
    }
    writeFileSync(resolved, after, 'utf8');
    return { path, replacements: replace_all ? count : 1, diff };
  }

  return { read_file, write_file, edit_file };
}
