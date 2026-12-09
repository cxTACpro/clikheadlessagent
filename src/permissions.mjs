import { resolve, sep, isAbsolute } from 'node:path';

export const PERMISSION_MODES = [
  'suggest',
  'auto-edit',
  'full-auto',
  'bypassPermissions',
  'plan',
];

export const READ_ONLY_TOOLS = new Set([
  'read_file',
  'list_dir',
  'glob',
  'grep_search',
  // web research is read-only by nature — no local mutation possible
  'web_search',
  'web_fetch',
]);

export const MUTATING_FILE_TOOLS = new Set(['write_file', 'edit_file']);

const FILE_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'glob',
  'grep_search',
]);

const TOOL_ALIASES = {
  read: 'read_file',
  read_file: 'read_file',
  write: 'write_file',
  write_file: 'write_file',
  edit: 'edit_file',
  edit_file: 'edit_file',
  list: 'list_dir',
  list_dir: 'list_dir',
  ls: 'list_dir',
  glob: 'glob',
  grep: 'grep_search',
  grep_search: 'grep_search',
  bash: 'bash',
  shell: 'bash',
};

export function normalizeToolName(name) {
  if (!name) return name;
  const key = String(name).trim().toLowerCase();
  return TOOL_ALIASES[key] || key;
}

function globToRegex(glob) {
  let out = '';
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i += 2;
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (c === '?') {
      out += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      out += '\\' + c;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return new RegExp('^' + out + '$', 'i');
}

export function parseToolRule(raw) {
  const text = String(raw).trim();
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\((.*)\))?$/.exec(text);
  if (!m) return { tool: normalizeToolName(text), pattern: null, raw: text };
  const tool = normalizeToolName(m[1]);
  let pattern = m[2] != null ? m[2].trim() : null;
  let bashPrefix = null;
  if (tool === 'bash' && pattern != null && pattern.endsWith(':*')) {
    bashPrefix = pattern.slice(0, -2).trim().toLowerCase();
  }
  const regex = pattern != null ? globToRegex(pattern.replace(/\\/g, '/')) : null;
  return { tool, pattern, raw: text, bashPrefix, regex };
}

function matchBashPattern(rule, command) {
  const cmd = command.trim();
  if (rule.bashPrefix != null) {
    const lower = cmd.toLowerCase();
    return lower === rule.bashPrefix || lower.startsWith(rule.bashPrefix + ' ');
  }
  if (rule.pattern != null) {
    return rule.regex.test(cmd.replace(/\\/g, '/'));
  }
  return true;
}

export function splitShellSegments(command) {
  const segments = [];
  let cur = '';
  let quote = null;
  let depth = 0;
  const s = String(command);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '`') {
      let j = i + 1;
      let inner = '';
      while (j < s.length && s[j] !== '`') inner += s[j++];
      if (inner.trim()) segments.push(inner.trim());
      cur += ' ';
      i = j;
      continue;
    }
    if (c === '$' && s[i + 1] === '(') {
      let j = i + 2;
      let d = 1;
      let inner = '';
      while (j < s.length && d > 0) {
        if (s[j] === '(') d++;
        else if (s[j] === ')') {
          d--;
          if (d === 0) break;
        }
        inner += s[j++];
      }
      if (inner.trim()) segments.push(inner.trim());
      cur += ' ';
      i = j;
      continue;
    }
    if (c === '(' ) depth++;
    if (c === ')' && depth > 0) depth--;
    if (depth === 0) {
      const isDoubleAmp = c === '&' && s[i + 1] === '&';
      const isDoublePipe = c === '|' && s[i + 1] === '|';
      const isSinglePipe = c === '|' && s[i + 1] !== '|';
      const isSingleAmp =
        c === '&' && s[i + 1] !== '&' && s[i - 1] !== '>' && s[i + 1] !== '>';
      if (c === '\n' || c === ';' || isDoubleAmp || isDoublePipe || isSinglePipe || isSingleAmp) {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        if (isDoubleAmp || isDoublePipe) i++;
        continue;
      }
    }
    cur += c;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

const MUTATING_BASH_PATTERNS = [
  />\s*[^&\s]/,
  />>/,
  />\|/,
  /&>/,
  /\btee\b/,
  /\bsed\s+(-[^\s]*\s+)*-[^\s]*i/,
  /\bperl\s+(-[^\s]*\s+)*-[^\s]*i/,
  /\brm\b/,
  /\brmdir\b/,
  /\bdel\b/,
  /\berase\b/,
  /\bmv\b/,
  /\bmove\b/,
  /\bcp\b/,
  /\bcopy\b/,
  /\bxcopy\b/,
  /\bmkdir\b/,
  /\bmd\b/,
  /\btouch\b/,
  /\bchmod\b/,
  /\bchown\b/,
  /\bdd\b/,
  /\bmkfs\b/,
  /\bformat\b/,
  /\btruncate\b/,
  /\bshred\b/,
  /\bgit\s+(commit|push|reset|checkout|clean|merge|rebase|apply|add|stash|branch\s+-[dD]|tag|init|clone|pull|fetch\s+.*--write)\b/,
  /\bfind\b[^|;]*\s-(delete|exec|execdir|ok|okdir)\b/,
  /\bnpm\s+(install|uninstall|update|publish|link|ci|i)\b/,
  /\byarn\s+(add|remove|install|publish)\b/,
  /\bpnpm\s+(add|remove|install|publish)\b/,
  /\bpip\s+(install|uninstall)\b/,
  /\bpip3\s+(install|uninstall)\b/,
  /\bcargo\s+(clean|install|publish|build|add|remove)\b/,
  /\bapt(-get)?\s+(install|remove|purge|update|upgrade)\b/,
  /\bbrew\s+(install|uninstall)\b/,
  /\bcurl\b[^|;]*\s-o\b/,
  /\bcurl\b[^|;]*--output\b/,
  /\bwget\b/,
  /\bRemove-Item\b/i,
  /\bSet-Content\b/i,
  /\bOut-File\b/i,
  /\bNew-Item\b/i,
  /\bAdd-Content\b/i,
  /\breg\s+(add|delete|import)\b/i,
  /\btaskkill\b/i,
  /\bkill\b/,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bsudo\b/,
  /\bnode\s+-e\b[^|;]*\bfs\.(writeFile|appendFile|rm|unlink|mkdir|rename|copyFile)/,
  /\bpython\w*\s+-c\b[^|;]*\b(write|remove|unlink|mkdir|rmtree)/,
];

export function isDestructiveOrMutatingBash(command) {
  const segments = splitShellSegments(command);
  for (const seg of segments) {
    for (const re of MUTATING_BASH_PATTERNS) {
      if (re.test(seg)) return true;
    }
  }
  return false;
}

const READ_ONLY_BASH_ALLOWLIST = [
  /^\s*git\s+(status|diff|log|show|blame|branch(\s|$)|rev-parse|ls-files|ls-tree|describe|shortlog|grep|tag\s*(-l|--list|$)|remote\s*(-v|show|$)|stash\s+list|config\s+--?(get|list|local|global)?)/,
  /^\s*(ls|dir|pwd|cd|echo|cat|head|tail|wc|find|which|where|type|stat|file|env|printenv|set|uname|whoami|hostname|date|du|df|tree|realpath|readlink)\b/,
  /^\s*(grep|rg|findstr|select-string|awk|sed(\s+[^-][^\s]*)*\s)/,
  /^\s*(node|python|python3|py|ruby|perl)\s+(--version|-v|--help)/,
  /^\s*(npm|yarn|pnpm|cargo|pip|pip3|go|rustc|java|javac|dotnet|tsc)\s+(list|ls|view|info|show|search|version|--version|-v|--help|why|outdated|tree)\b/,
  /^\s*(node|npm|python|python3|pip|cargo|git|go|java|dotnet)\s+--?version/,
  /^\s*curl\b(?!.*\s-o\b)(?!.*--output)(?!.*-X\s*(POST|PUT|DELETE|PATCH))/i,
  /^\s*test\s+-/,
  /^\s*grep_search\b/,
];

export function isReadOnlyPlanCommand(command) {
  const segments = splitShellSegments(command);
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (/[>]|>>|>\||&>/.test(seg)) return false;
    if (isDestructiveOrMutatingBash(seg)) return false;
    let matched = false;
    for (const re of READ_ONLY_BASH_ALLOWLIST) {
      if (re.test(seg)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

const HOST_DESTRUCTIVE = [
  /\brm\s+(-[^\s]*\s+)*-[rfRF]*[rf][rfRF]*\s+(\/|~|\$HOME|\*)\s*$/,
  /\brm\s+(-[^\s]*\s+)*-[rfRF]*[rf][rfRF]*\s+(\/|~|\$HOME)\//,
  /\bmkfs\b/,
  /\bdd\s+.*of=\/dev\//,
  /\bformat\s+[a-zA-Z]:/,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\b:(){ :\|:& };:/,
  /\bchmod\s+(-[^\s]*\s+)*-R\s+.*\s\/\s*$/,
];

function isHostDestructive(command) {
  const segments = splitShellSegments(command);
  for (const seg of segments) {
    for (const re of HOST_DESTRUCTIVE) {
      if (re.test(seg)) return true;
    }
  }
  return false;
}

function isPathInside(cwd, target) {
  const resolved = resolve(cwd, target);
  const root = resolve(cwd);
  if (resolved === root) return true;
  if (process.platform === 'win32') {
    return resolved.toLowerCase().startsWith(root.toLowerCase() + sep);
  }
  return resolved.startsWith(root + sep);
}

function extractPathArg(tool, args) {
  if (!args || typeof args !== 'object') return null;
  return args.path ?? args.file_path ?? null;
}

export function createPermissionChecker({
  mode = 'suggest',
  allowedTools = [],
  disallowedTools = [],
  cwd,
  interactive = false,
  promptUser,
}) {
  const allowRules = allowedTools.map(parseToolRule);
  const denyRules = disallowedTools.map(parseToolRule);

  function rulesMatch(rules, tool, args, { allSegments = false } = {}) {
    const matched = [];
    const relevant = rules.filter((r) => r.tool === tool);
    if (relevant.length === 0) return { matched: false, rules: matched };
    if (tool === 'bash') {
      const segments = splitShellSegments(args?.command ?? '');
      if (segments.length === 0) segments.push('');
      if (allSegments) {
        let ok = segments.length > 0;
        for (const seg of segments) {
          let segMatch = false;
          for (const r of relevant) {
            if (r.pattern == null || matchBashPattern(r, seg)) {
              segMatch = true;
              matched.push(r);
              break;
            }
          }
          if (!segMatch) {
            ok = false;
            break;
          }
        }
        return { matched: ok, rules: matched };
      }
      for (const seg of segments) {
        for (const r of relevant) {
          if (r.pattern == null || matchBashPattern(r, seg)) {
            matched.push(r);
          }
        }
      }
      return { matched: matched.length > 0, rules: matched };
    }
    const target = String(extractPathArg(tool, args) ?? '');
    const norm = target.replace(/\\/g, '/');
    for (const r of relevant) {
      if (r.pattern == null) {
        matched.push(r);
      } else if (r.regex.test(norm) || r.regex.test(target)) {
        matched.push(r);
      }
    }
    return { matched: matched.length > 0, rules: matched };
  }

  function workspaceViolation(tool, args) {
    if (mode === 'bypassPermissions') return null;
    if (FILE_TOOLS.has(tool)) {
      const p = extractPathArg(tool, args);
      if (p != null && !isPathInside(cwd, p)) {
        return `Path escapes workspace root: ${p}`;
      }
    }
    if (tool === 'bash' && args?.cwd) {
      if (!isPathInside(cwd, args.cwd)) {
        return `bash.cwd escapes workspace root: ${args.cwd}`;
      }
    }
    return null;
  }

  async function check(toolName, args = {}) {
    const tool = normalizeToolName(toolName);
    const normalizedArgs = { ...args };

    const violation = workspaceViolation(tool, normalizedArgs);
    if (violation) {
      return { decision: 'deny', reason: violation };
    }

    const denied = rulesMatch(denyRules, tool, normalizedArgs);
    if (denied.matched) {
      return {
        decision: 'deny',
        reason: `Blocked by --disallowedTools rule: ${denied.rules[0].raw}`,
        matchedRule: denied.rules[0].raw,
      };
    }

    if (mode === 'plan') {
      if (MUTATING_FILE_TOOLS.has(tool)) {
        return {
          decision: 'deny',
          reason: 'Plan mode forbids file mutations (write_file/edit_file).',
        };
      }
      if (tool === 'bash') {
        if (!isReadOnlyPlanCommand(normalizedArgs.command ?? '')) {
          return {
            decision: 'deny',
            reason: 'Plan mode forbids mutating or destructive shell commands.',
          };
        }
        return { decision: 'allow', reason: 'Plan mode read-only command' };
      }
    }

    const allowed = rulesMatch(allowRules, tool, normalizedArgs, {
      allSegments: tool === 'bash',
    });
    if (allowed.matched) {
      return {
        decision: 'allow',
        reason: 'Approved by --allowedTools',
        matchedRule: allowed.rules[0]?.raw,
      };
    }

    if (READ_ONLY_TOOLS.has(tool)) {
      return { decision: 'allow', reason: 'Read-only tool' };
    }

    switch (mode) {
      case 'auto-edit': {
        if (MUTATING_FILE_TOOLS.has(tool)) {
          return { decision: 'allow', reason: 'auto-edit allows file mutations' };
        }
        if (interactive && promptUser) {
          return promptDecision(tool, normalizedArgs);
        }
        return {
          decision: 'deny',
          reason:
            'auto-edit mode denies bash in headless mode (use --permission-mode full-auto or --allowedTools)',
        };
      }
      case 'full-auto':
      case 'bypassPermissions': {
        if (tool === 'bash' && isHostDestructive(normalizedArgs.command ?? '')) {
          return {
            decision: 'deny',
            reason: 'Blocked host-destructive command',
          };
        }
        return { decision: 'allow', reason: `${mode} mode` };
      }
      case 'suggest':
      case 'plan':
      default: {
        if (interactive && promptUser) {
          return promptDecision(tool, normalizedArgs);
        }
        return {
          decision: 'deny',
          reason: `${mode} mode requires interactive approval`,
        };
      }
    }
  }

  async function promptDecision(tool, args) {
    const answer = await promptUser({ tool, args });
    if (answer) {
      return { decision: 'allow', reason: 'Approved by user' };
    }
    return { decision: 'deny', reason: 'Denied by user' };
  }

  return { check, mode };
}
