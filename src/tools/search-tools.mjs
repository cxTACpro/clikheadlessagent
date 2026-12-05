import {
  readdirSync,
  statSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { resolveWorkspacePath } from './index.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules']);

export function globToRegex(glob) {
  const src = String(glob).replace(/\\/g, '/');
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '*') {
      if (src[i + 1] === '*') {
        const next = src[i + 2];
        if (next === '/') {
          out += '(?:[^/]+/)*';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (c === '?') {
      out += '[^/]';
      i += 1;
    } else if (c === '{') {
      let j = i + 1;
      let depth = 1;
      let inner = '';
      while (j < src.length && depth > 0) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}') {
          depth--;
          if (depth === 0) break;
        }
        inner += src[j++];
      }
      const alts = inner.split(',').map((a) =>
        a.replace(/[.*+?^${}()|[\]\\]/g, (ch) => '\\' + ch)
      );
      out += '(?:' + alts.join('|') + ')';
      i = j + 1;
    } else if ('\\^$.|+()[]'.includes(c)) {
      out += '\\' + c;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return new RegExp('^' + out + '$');
}

function walk(rootDir, { maxDepth = Infinity, includeHidden = false, skipDirs = SKIP_DIRS }) {
  const results = [];
  function rec(dir, depth) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!includeHidden && e.name.startsWith('.')) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue;
        results.push({ path: full, isDir: true, name: e.name });
        if (depth < maxDepth) rec(full, depth + 1);
      } else if (e.isFile()) {
        results.push({ path: full, isDir: false, name: e.name });
      }
    }
  }
  rec(rootDir, 0);
  return results;
}

function toPosix(p) {
  return p.split(sep).join('/');
}

export function createSearchTools({ cwd, allowOutsideWorkspace = false }) {
  function resolvePath(p) {
    return resolveWorkspacePath(cwd, p ?? '.', { allowOutside: allowOutsideWorkspace });
  }

  function list_dir({ path = '.', max_depth = 2, include_hidden = false }) {
    const resolved = resolvePath(path);
    if (!existsSync(resolved)) throw new Error(`Directory not found: ${path}`);
    const items = walk(resolved, { maxDepth: max_depth, includeHidden: include_hidden });
    items.sort((a, b) => toPosix(relative(resolved, a.path)).localeCompare(toPosix(relative(resolved, b.path))));
    const lines = items.map((item) => {
      const rel = toPosix(relative(resolved, item.path)) || '.';
      if (item.isDir) return `[dir] ${rel}`;
      let size = 0;
      try {
        size = statSync(item.path).size;
      } catch {
        /* ignore */
      }
      return `[file] ${rel} (${size} bytes)`;
    });
    return { path, entries: lines.length, listing: lines.join('\n') };
  }

  function glob({ pattern, path = '.', limit = 200 }) {
    const resolved = resolvePath(path);
    const re = globToRegex(pattern);
    const items = walk(resolved, { maxDepth: Infinity });
    const matches = [];
    for (const item of items) {
      if (item.isDir) continue;
      const rel = toPosix(relative(resolved, item.path));
      if (re.test(rel)) matches.push(rel);
      if (matches.length >= limit) break;
    }
    matches.sort();
    const sliced = matches.slice(0, limit);
    return {
      pattern,
      count: sliced.length,
      matches: sliced,
      truncated: matches.length >= limit,
    };
  }

  function isProbablyBinary(buf) {
    const limit = Math.min(buf.length, 4096);
    for (let i = 0; i < limit; i++) if (buf[i] === 0) return true;
    return false;
  }

  function grep_search({
    pattern,
    path = '.',
    glob: globFilter,
    case_insensitive = false,
    max_results = 100,
    context_lines = 0,
  }) {
    const resolved = resolvePath(path);
    let re;
    try {
      re = new RegExp(pattern, case_insensitive ? 'i' : '');
    } catch (err) {
      throw new Error(`Invalid regex: ${err.message}`);
    }
    const fileRe = globFilter ? globToRegex(globFilter) : null;
    let files = [];
    const stat = existsSync(resolved) ? statSync(resolved) : null;
    if (stat?.isFile()) {
      files = [{ path: resolved, isDir: false }];
    } else if (stat?.isDirectory()) {
      files = walk(resolved, { maxDepth: Infinity }).filter((f) => !f.isDir);
    }
    const results = [];
    let filesSearched = 0;
    for (const f of files) {
      if (results.length >= max_results) break;
      const rel = toPosix(relative(resolved, f.path));
      if (fileRe && !fileRe.test(rel) && !fileRe.test(f.path.split(sep).pop())) continue;
      let st;
      try {
        st = statSync(f.path);
      } catch {
        continue;
      }
      if (st.size > 2 * 1024 * 1024) continue;
      let buf;
      try {
        buf = readFileSync(f.path);
      } catch {
        continue;
      }
      if (isProbablyBinary(buf)) continue;
      filesSearched++;
      const lines = buf.toString('utf8').split('\n');
      for (let li = 0; li < lines.length; li++) {
        if (results.length >= max_results) break;
        if (!re.test(lines[li])) continue;
        results.push({ file: rel, line: li + 1, text: lines[li] });
        for (let c = 1; c <= context_lines; c++) {
          const before = lines[li - c];
          const after = lines[li + c];
          if (before !== undefined)
            results.push({ file: rel, line: li + 1 - c, text: before, context: true });
          if (after !== undefined)
            results.push({ file: rel, line: li + 1 + c, text: after, context: true });
        }
      }
    }
    const seen = new Set();
    const ordered = [];
    for (const r of results) {
      const key = `${r.file}:${r.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ordered.push(r);
    }
    ordered.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    const out = ordered
      .slice(0, Math.max(max_results, ordered.length))
      .map((r) => `${r.file}:${r.line}:${r.text}`)
      .join('\n');
    return {
      pattern,
      matches: Math.min(results.length, max_results),
      files_searched: filesSearched,
      output: out,
      truncated: results.length >= max_results,
    };
  }

  return { list_dir, glob, grep_search };
}
