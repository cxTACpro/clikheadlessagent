// stable-prefetch.mjs — deterministic evidence priming for narrow stable audits.
//
// Weak/free models often waste the first turn globbing for a file the user already
// named, then another turn reading it. For small explicitly-named files we can do
// that deterministic read ourselves before the first model call. The model still
// sees numbered evidence and may use tools for anything missing/truncated.

const EXTENSIONS = new Set([
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'json', 'jsonc', 'md', 'txt', 'log',
  'rs', 'py', 'java', 'c', 'cc', 'cpp', 'h', 'hh', 'hpp', 'cs', 'go', 'rb',
  'php', 'html', 'htm', 'css', 'scss', 'yml', 'yaml', 'toml', 'xml', 'ini',
  'cfg', 'conf', 'sh', 'bat', 'ps1', 'sql', 'vue', 'svelte', 'swift', 'kt',
]);

// Conservative path-like token matcher. It intentionally does not try to parse
// quoted paths with spaces; those remain available through normal tools.
const PATH_TOKEN_RE = /(?<![\w@./\\-])([./\\\w-]+\.[A-Za-z0-9]{1,10})(?![\w/-])/g;

export function extractStablePrefetchCandidates(prompt, { maxFiles = 3 } = {}) {
  const out = [];
  const seen = new Set();
  for (const match of String(prompt ?? '').matchAll(PATH_TOKEN_RE)) {
    let candidate = match[1].trim();
    candidate = candidate.replace(/[,.;:!?)\]]+$/g, '');
    candidate = candidate.replace(/^\.[\/\\]/, '');
    const ext = candidate.slice(candidate.lastIndexOf('.') + 1).toLowerCase();
    if (!EXTENSIONS.has(ext)) continue;
    const key = candidate.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
    if (out.length >= maxFiles) break;
  }
  return out;
}

function clipEvidence(text, maxChars) {
  if (text.length <= maxChars) return { text, clipped: false };
  return {
    text: text.slice(0, maxChars) + `\n… [stable prefetch clipped ${text.length - maxChars} chars]`,
    clipped: true,
  };
}

export async function buildStablePrefetch(prompt, toolExecutor, {
  maxFiles = 3,
  perFileChars = 12000,
  totalChars = 30000,
} = {}) {
  if (!toolExecutor?.execute) return '';
  const candidates = extractStablePrefetchCandidates(prompt, { maxFiles });
  if (!candidates.length) return '';

  const sections = [];
  let usedChars = 0;
  for (const candidate of candidates) {
    if (usedChars >= totalChars) break;
    let result;
    try {
      result = await toolExecutor.execute('read_file', { path: candidate }, { turn: 0 });
    } catch {
      continue;
    }
    if (!result.ok || result.output?.binary) continue;
    const out = result.output ?? {};
    if (typeof out.text !== 'string' || !out.text.length) continue;
    const budget = Math.max(1000, Math.min(perFileChars, totalChars - usedChars));
    const clipped = clipEvidence(out.text, budget);
    usedChars += clipped.text.length;
    sections.push(
      `### ${candidate} (${out.total_lines ?? '?'} lines${out.truncated || clipped.clipped ? ', truncated/clipped' : ''})\n` +
      '```text\n' + clipped.text + '\n```'
    );
  }

  if (!sections.length) return '';
  return [
    '## Stable deterministic prefetch evidence',
    'These explicitly named workspace files were read before the model call. Treat this as real read_file evidence with the same 1-based line numbers. Do not re-read or glob for these files unless this evidence is truncated or the user asked for additional files.',
    '',
    sections.join('\n\n'),
  ].join('\n');
}
