// mcp.mjs — zero-dep MCP stdio client.
// Newline-delimited JSON-RPC over child stdio: initialize -> tools/list -> tools/call.
// Protocol reference: Model Context Protocol stdio transport (spectated from
// opencode's packages/core/src/mcp — same handshake shape, no SDK dependency).

import { spawn } from 'node:child_process';

const PROTOCOL_VERSION = '2024-11-05';
const MAX_FRAME = 16 * 1024 * 1024;

// MCP spec + python-sdk parity: child gets a MINIMAL env allowlist, never the
// parent environment — arbitrary servers must not inherit API keys/secrets.
// Server config `env` is merged on top explicitly.
const ENV_ALLOWLIST = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN',
  'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'PROGRAMDATA', 'HOME', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL',
  'NODE_OPTIONS', 'NODE_PATH',
];
function childEnv(extra = {}) {
  const base = {};
  for (const k of ENV_ALLOWLIST) if (process.env[k] !== undefined) base[k] = process.env[k];
  return { ...base, ...extra };
}

export class McpClient {
  constructor({ name, command, args = [], env = {}, cwd }) {
    this.name = name;
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> {resolve, timer}
    this.buffer = '';
    this.tools = [];
    this.dead = false;
  }

  async connect(timeoutMs = 15000) {
    this.proc = spawn(this.command, this.args, {
      cwd: this.cwd || process.cwd(),
      env: childEnv(this.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.command),
    });
    this.proc.on('error', () => this.#teardown());
    this.proc.on('exit', () => this.#teardown());
    this.proc.stderr.on('data', () => {}); // drain — server diagnostics, not protocol
    this.proc.stdout.on('data', (chunk) => this.#onData(chunk));

    const init = await this.#request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'clik-agent', version: '1.1.0' },
    }, timeoutMs);
    this.serverInfo = init?.serverInfo || null;
    this.#notify('notifications/initialized', {});

    const list = await this.#request('tools/list', {}, timeoutMs);
    this.tools = Array.isArray(list?.tools) ? list.tools : [];
    return this.tools;
  }

  async callTool(toolName, args, timeoutMs = 60000) {
    if (this.dead) throw new Error(`mcp server '${this.name}' is dead`);
    const result = await this.#request('tools/call', { name: toolName, arguments: args || {} }, timeoutMs);
    // MCP result: { content: [{type:"text",text}|{type:"image",...}], isError? }
    const parts = Array.isArray(result?.content) ? result.content : [];
    const text = parts
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
    if (result?.isError) throw new Error(text || `mcp tool '${toolName}' server-side error`);
    if (text) return text;
    return JSON.stringify(result?.structuredContent ?? result ?? null);
  }

  #onData(chunk) {
    this.buffer += chunk.toString('utf8');
    if (this.buffer.length > MAX_FRAME) this.buffer = this.buffer.slice(-MAX_FRAME);
    for (;;) {
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) return;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.resolve({ __rpcError: msg.error });
        else p.resolve(msg.result);
      }
    }
  }

  #request(method, params, timeoutMs) {
    if (this.dead || !this.proc) return Promise.reject(new Error(`mcp server '${this.name}' not connected`));
    const id = this.nextId++;
    const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mcp '${this.name}' ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        timer,
        resolve: (result) => {
          if (result && result.__rpcError) {
            reject(new Error(`mcp '${this.name}' ${method}: ${result.__rpcError.message || 'rpc error'}`));
          } else {
            resolve(result);
          }
        },
      });
      try {
        this.proc.stdin.write(frame);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  #notify(method, params) {
    if (this.dead || !this.proc) return;
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {}
  }

  #teardown() {
    this.dead = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ __rpcError: { message: 'server exited' } });
    }
    this.pending.clear();
  }

  kill() {
    // spec shutdown: close stdin first (server MAY exit cleanly), brief grace,
    // then hard kill. windows TerminateProcess has no SIGTERM equivalent.
    try { this.proc?.stdin?.end(); } catch {}
    const p = this.proc;
    setTimeout(() => { try { p?.kill(); } catch {} }, 2000).unref?.();
    this.#teardown();
  }
}

// Connect all configured servers; never let one failure kill the set.
export async function connectMcpServers(servers, { cwd, timeoutMs = 15000 } = {}) {
  const clients = [];
  const errors = [];
  for (const srv of servers || []) {
    if (!srv || !srv.command) continue;
    const client = new McpClient({ ...srv, cwd });
    try {
      const tools = await client.connect(timeoutMs);
      clients.push({ client, server: srv, tools });
    } catch (e) {
      errors.push(`${srv.name || srv.command}: ${e.message}`);
      try { client.kill(); } catch {}
    }
  }
  return { clients, errors };
}
