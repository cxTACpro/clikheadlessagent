#!/usr/bin/env node
// oc-driver — OC'd clik: drive opencode v2 serve sessions headlessly.
// opencode supplies mature environment (MCPs/tools/permissions/skills);
// clik router supplies free lanes via opencode provider config (o2a :47615).
//
// usage: node bin/oc-driver.mjs <prompt> [--lane model] [--sys file]
//        [--port N] [--pw password] [--cwd dir]
// server lifecycle: reuses running serve if authed; else spawns the real
// opencode.exe directly (password arrives on stdout pipe), holds it for
// the session, kills it on exit unless --keep.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
function flag(name) { const i = argv.indexOf(name); return i !== -1 ? argv[i + 1] : undefined; }
const prompt = argv.find(a => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--lane' && argv[argv.indexOf(a) - 1] !== '--sys' && argv[argv.indexOf(a) - 1] !== '--port' && argv[argv.indexOf(a) - 1] !== '--pw' && argv[argv.indexOf(a) - 1] !== '--cwd');
const PORT = +(flag('--port') || 46099);
const HOST = `http://127.0.0.1:${PORT}`;
const LANE = flag('--lane');
const SYSF = flag('--sys');
const CWD = flag('--cwd') || process.cwd();
const KEEP = argv.includes('--keep');
let PW = flag('--pw') || process.env.OPENCODE_SERVER_PASSWORD || '';

function auth() {
  return { 'Authorization': 'Basic ' + Buffer.from(`opencode:${PW}`).toString('base64') };
}
async function j(method, p, body, timeoutMs = 240000) {
  const r = await fetch(HOST + p, {
    method,
    headers: { 'content-type': 'application/json', ...auth() },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const t = await r.text();
  try { return { code: r.status, data: JSON.parse(t) }; } catch { return { code: r.status, data: t }; }
}

function findOpencodeExe() {
  const base = `${process.env.APPDATA || ''}\\npm\\node_modules`;
  const candidates = [
    `${base}\\@opencode\\cli\\bin\\opencode.exe`,
  ];
  try {
    for (const d of fs.readdirSync(base)) {
      if (d.startsWith('.opencode-ai')) candidates.push(`${base}\\${d}\\node_modules\\opencode-windows-x64\\bin\\opencode.exe`);
    }
  } catch {}
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  return null;
}

let serverChild = null;
async function ensureServe() {
  // already-authed server?
  if (PW) {
    try {
      const r = await j('GET', '/api/session', undefined, 3000);
      if (r.code !== 401) return true;
    } catch {}
  }
  const exe = findOpencodeExe();
  if (!exe) { console.error('opencode.exe not found'); process.exit(1); }
  const pwPromise = new Promise(res => {
    serverChild = spawn(exe, ['serve', '--hostname', '127.0.0.1', '--port', String(PORT)], {
      cwd: CWD, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let buf = '';
    serverChild.stdout.on('data', d => {
      buf += d;
      const m = buf.match(/server password (\S+)/);
      if (m) { PW = m[1]; res(true); }
    });
    serverChild.stderr.on('data', () => {});
    setTimeout(() => res(false), 20000);
  });
  const got = await pwPromise;
  if (!got) { console.error('serve password never arrived'); process.exit(1); }
  // wait for api ready
  for (let i = 0; i < 20; i++) {
    try {
      const r = await j('GET', '/api/session', undefined, 2000);
      if (r.code !== 0) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  return true;
}

await ensureServe();
// session carries the model: providerID "opencode" (server-normalized name
// for configured providers) + modelID = lane name. verified live 2026-12-11:
// reply msg model.id reports back subq-savant-1.4-free through clik router.
const sessBody = { title: 'oc-driver' };
if (LANE) sessBody.model = { providerID: 'opencode', id: LANE, variant: 'default' };
const sess = await j('POST', '/api/session', sessBody);
const sessData = sess.data?.data || sess.data;
if (!sessData?.id) {
  console.error('session failed:', sess.code, JSON.stringify(sess.data).slice(0, 300));
  process.exit(1);
}
const sid = sessData.id;
const promptBody = { text: (SYSF ? fs.readFileSync(SYSF, 'utf8') + '\n\n' : '') + prompt };

// v2 api flow: POST prompt queues async -> poll message list for newest
// assistant id -> GET message detail -> content[] type=text. verified live.
const sent = await j('POST', `/api/session/${sid}/prompt`, promptBody);
if (sent.code >= 300) {
  console.error('prompt failed:', sent.code, JSON.stringify(sent.data).slice(0, 300));
  if (serverChild && !KEEP) { try { serverChild.kill(); } catch {} }
  process.exit(1);
}
let text = '';
const deadline = Date.now() + 420000;
while (Date.now() < deadline && !text) {
  await new Promise(r => setTimeout(r, 3000));
  const list = await j('GET', `/api/session/${sid}/message?limit=20`);
  const items = list.data?.data || list.data || [];
  const arr = Array.isArray(items) ? items : (items.items || []);
  const asst = arr.filter(m => ((m.info || m).type || (m.info || m).role) === 'assistant');
  if (!asst.length) continue;
  const mid = (asst[asst.length - 1].info || asst[asst.length - 1]).id;
  if (!mid) continue;
  const det = await j('GET', `/api/session/${sid}/message/${mid}`);
  const m = det.data?.data || det.data;
  const content = m?.content || m?.parts || [];
  text = content.filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
}
process.stdout.write((text || '(no reply captured)') + '\n');
if (serverChild && !KEEP) { try { serverChild.kill(); } catch {} }
process.exit(text ? 0 : 1);
