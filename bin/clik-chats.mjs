#!/usr/bin/env node
// clik-chats — clean chat subview for encrypted session transcripts.
// scans session dirs, decrypts transparently, renders single-file HTML.
// usage: node bin/clik-chats.mjs [sessionDir ...] [--out file] [--open]
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { parseSessionText } from '../src/session.mjs';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outFile = outIdx !== -1 ? args[outIdx + 1] : path.join(process.cwd(), 'clik-chats.html');
const doOpen = args.includes('--open');
const dirs = args.filter((a, i) => !a.startsWith('--') && (outIdx === -1 || i !== outIdx + 1));
if (!dirs.length) dirs.push(path.join(process.cwd(), '.clik-agent', 'sessions'));

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const sessions = [];
for (const dir of dirs) {
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.json'))) {
    try {
      const s = parseSessionText(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (s && s.messages) sessions.push({ ...s, _file: f, _dir: dir });
    } catch { /* skip undecryptable/corrupt */ }
  }
}
sessions.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));

function renderMsg(m) {
  const role = m.role;
  if (role === 'system') return '';
  let body = '';
  if (typeof m.content === 'string') body = m.content;
  else if (Array.isArray(m.content)) body = m.content.map(c => c.text || '').join('\n');
  if (role === 'tool') {
    const short = body.length > 600 ? body.slice(0, 600) + '\n…[truncated]' : body;
    return `<div class="msg tool"><div class="role">tool</div><pre>${esc(short)}</pre></div>`;
  }
  if (m.tool_calls?.length) {
    const calls = m.tool_calls.map(tc => {
      const fn = tc.function || {};
      return `<div class="tcall">⚙ ${esc(fn.name)} <span class="targs">${esc(String(fn.arguments || '').slice(0, 200))}</span></div>`;
    }).join('');
    body = (body ? esc(body) : '') + calls;
  } else {
    body = esc(body);
  }
  if (!body.trim()) return '';
  const safeRole = ['user', 'assistant', 'tool'].includes(role) ? role : 'other';
  return `<div class="msg ${safeRole}"><div class="role">${esc(safeRole)}</div><div class="body">${body}</div></div>`;
}

const sections = sessions.map((s, i) => {
  const msgs = s.messages.map(renderMsg).filter(Boolean).join('\n');
  const first = (s.messages.find(m => m.role === 'user')?.content || '(no prompt)');
  const firstText = typeof first === 'string' ? first.slice(0, 110) : '(complex)';
  const dt = String(s.updated_at || '').slice(0, 16).replace('T', ' ');
  return `<details class="sess" id="s${i}">
  <summary><span class="dt">${esc(dt)}</span> <span class="model">${esc(s.model || '?')}</span> <span class="prompt">${esc(firstText)}</span> <span class="meta">${s.turns ?? s.messages.length} turns · $${(s.cost_usd ?? 0).toFixed(4)}</span></summary>
  <div class="chat">${msgs || '<i>empty</i>'}</div>
</details>`;
}).join('\n');

const html = `<!doctype html><html><head><meta charset="utf-8"><title>clik chats</title><style>
body{background:#0d1117;color:#c9d1d9;font:13px/1.5 ui-monospace,Consolas,monospace;margin:0;padding:16px}
h1{font-size:15px;color:#58a6ff;margin:0 0 12px}
.sess{border:1px solid #21262d;border-radius:6px;margin-bottom:8px;background:#161b22}
summary{padding:8px 12px;cursor:pointer;list:none;display:flex;gap:10px;align-items:baseline}
summary:hover{background:#1c2129}
summary::-webkit-details-marker{display:none}
.dt{color:#8b949e;flex:none}
.model{color:#d2a8ff;flex:none;font-size:11px}
.prompt{color:#c9d1d9;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.meta{color:#6e7681;font-size:11px;flex:none}
.chat{padding:8px 12px;border-top:1px solid #21262d;max-height:70vh;overflow-y:auto}
.msg{margin-bottom:10px}
.role{font-size:10px;text-transform:uppercase;letter-spacing:1px;color:#6e7681;margin-bottom:2px}
.msg.user .role{color:#58a6ff}.msg.assistant .role{color:#3fb950}.msg.tool .role{color:#d29922}
.body{white-space:pre-wrap;word-break:break-word}
.msg pre{background:#0d1117;border:1px solid #21262d;border-radius:4px;padding:6px;overflow-x:auto;font-size:12px;margin:2px 0;white-space:pre-wrap}
.tcall{background:#1c2129;border-left:2px solid #d29922;padding:4px 8px;margin:3px 0;font-size:12px}
.targs{color:#8b949e;font-size:11px}
#search{width:100%;background:#0d1117;border:1px solid #30363d;color:#c9d1d9;padding:6px 10px;border-radius:6px;margin-bottom:12px;box-sizing:border-box}
</style></head><body>
<h1>clik chats — ${sessions.length} sessions</h1>
<input id="search" placeholder="filter…" oninput="for(const d of document.querySelectorAll('.sess'))d.style.display=d.textContent.toLowerCase().includes(this.value.toLowerCase())?'':'none'">
${sections}
</body></html>`;

fs.writeFileSync(outFile, html);
console.log(`rendered ${sessions.length} sessions -> ${outFile}`);
// execFile not exec: a crafted --out filename containing quotes/& would
// shell-inject. args array keeps the path a single token.
if (doOpen) execFile('cmd.exe', ['/c', 'start', '""', outFile.replace(/\//g, '\\')], () => {});
