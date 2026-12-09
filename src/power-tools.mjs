// power-tools.mjs — Devin-class autonomy tools: web_search + web_fetch.
// Zero-dep, keyless. Search backend: DuckDuckGo html endpoint (no key needed).
// Fetch: direct GET with html->text extraction good enough for docs/research.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) clik-agent/1.1';

export const POWER_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        'Search the web. Returns titles, urls, and snippets. Use for current documentation, library versions, error messages, prices, anything that may have changed since training.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query, keep it focused.' },
          max_results: { type: 'integer', default: 8 },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description:
        'Fetch a web page and return its text content (html stripped, truncated). Use after web_search to read the actual page.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          max_chars: { type: 'integer', default: 12000 },
        },
        required: ['url'],
      },
    },
  },
];

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&#x2F;/g, '/')
    .replace(/&nbsp;/g, ' ');
}

export function htmlToText(html, maxChars = 12000) {
  let t = String(html);
  t = t.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  t = t.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  t = t.replace(/<nav[\s\S]*?<\/nav>/gi, ' ');
  t = t.replace(/<footer[\s\S]*?<\/footer>/gi, ' ');
  t = t.replace(/<!--[\s\S]*?-->/g, ' ');
  t = t.replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/tr)>/gi, '\n');
  t = t.replace(/<[^>]+>/g, ' ');
  t = decodeEntities(t);
  t = t.replace(/[ \t]+/g, ' ');
  t = t.replace(/\n\s+/g, '\n');
  t = t.replace(/\n{3,}/g, '\n\n');
  t = t.trim();
  return t.length > maxChars ? t.slice(0, maxChars) + `\n[truncated at ${maxChars} chars]` : t;
}

async function webSearch({ query, max_results = 8 }) {
  const url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
  const ctrl = AbortSignal.timeout(15000);
  const r = await fetch(url, { headers: { 'user-agent': UA }, signal: ctrl });
  if (!r.ok) throw new Error(`search backend http ${r.status}`);
  const html = await r.text();
  const results = [];
  // ddg html: <a class="result__a" href="//duckduckgo.com/l/?uddg=ENCODED">title</a>
  // snippet in <a class="result__snippet">
  const blocks = html.split('result__body').slice(1);
  for (const b of blocks) {
    if (results.length >= max_results) break;
    const linkM = b.match(/result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    const snipM = b.match(/result__snippet"[^>]*>([\s\S]*?)<\/a>/);
    if (!linkM) continue;
    let href = decodeEntities(linkM[1]);
    const uddg = href.match(/uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1]);
    const title = decodeEntities(linkM[2].replace(/<[^>]+>/g, '').trim());
    const snippet = snipM ? decodeEntities(snipM[1].replace(/<[^>]+>/g, '').trim()) : '';
    if (title && href.startsWith('http')) results.push({ title, url: href, snippet });
  }
  if (!results.length) return 'no results found';
  return results.map((r2, i) => `${i + 1}. ${r2.title}\n   ${r2.url}\n   ${r2.snippet}`).join('\n\n');
}

async function webFetch({ url, max_chars = 12000 }) {
  const ctrl = AbortSignal.timeout(20000);
  const r = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain,*/*' },
    redirect: 'follow',
    signal: ctrl,
  });
  if (!r.ok) throw new Error(`http ${r.status} for ${url}`);
  const ctype = String(r.headers.get('content-type') || '');
  const body = await r.text();
  if (ctype.includes('text/plain') || ctype.includes('application/json') || url.endsWith('.md') || url.endsWith('.txt')) {
    return body.length > max_chars ? body.slice(0, max_chars) + `\n[truncated]` : body;
  }
  return htmlToText(body, max_chars);
}

export function createPowerTools() {
  return {
    definitions: POWER_TOOL_DEFINITIONS,
    handlers: {
      web_search: webSearch,
      web_fetch: webFetch,
    },
  };
}
