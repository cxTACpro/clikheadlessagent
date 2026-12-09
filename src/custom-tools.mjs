// custom-tools.mjs — skill-user extensibility without touching agent source.
//
// Config file (first found wins):
//   <cwd>/clik-agent.tools.json          project-local
//   ~/.clik-agent/tools.json             user-global
//
// Shape:
// {
//   "mcpServers": [
//     { "name": "fs", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\"], "env": {} }
//   ],
//   "shellTools": [
//     {
//       "name": "git_log",
//       "description": "Show recent git log",
//       "command": "git log --oneline -{{count}}",
//       "params": { "count": { "type": "string", "description": "commit count", "default": "10" } },
//       "timeout_ms": 15000
//     }
//   ]
// }
//
// MCP tools surface as mcp_<server>_<tool>. Shell tools run inside the workspace
// through the same guardrails as the builtin bash tool.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { connectMcpServers } from './mcp.mjs';

export function loadToolsConfig(cwd) {
  const candidates = [
    join(cwd || process.cwd(), 'clik-agent.tools.json'),
    join(homedir(), '.clik-agent', 'tools.json'),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const cfg = JSON.parse(readFileSync(p, 'utf8'));
      cfg.__path = p;
      return cfg;
    } catch (e) {
      return { __path: p, __error: e.message, mcpServers: [], shellTools: [] };
    }
  }
  return { mcpServers: [], shellTools: [] };
}

function validateShellTool(spec) {
  if (!spec || typeof spec !== 'object') return 'not an object';
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(spec.name || '')) return `bad name '${spec.name}' (lowercase snake, 2-40 chars)`;
  if (!spec.command || typeof spec.command !== 'string') return 'missing command';
  if (!spec.description) return 'missing description';
  return null;
}

function makeShellHandler(spec, cwd) {
  return async (args = {}) => {
    let cmd = spec.command;
    const params = spec.params || {};
    for (const [key, pspec] of Object.entries(params)) {
      const val = args[key] !== undefined ? String(args[key]) : (pspec.default !== undefined ? String(pspec.default) : '');
      // single-quote shell-safe substitution: strip characters that break out of quoting
      const safe = val.replace(/["'`$\\;|&<>]/g, '');
      cmd = cmd.split('{{' + key + '}}').join(safe);
    }
    const timeoutMs = Math.min(Math.max(Number(spec.timeout_ms) || 30000, 100), 300000);
    return await new Promise((resolve) => {
      const child = spawn(cmd, {
        cwd,
        shell: true,
        windowsHide: true,
        timeout: timeoutMs,
      });
      let out = '';
      child.stdout?.on('data', (c) => { if (out.length < 16384) out += c; });
      child.stderr?.on('data', (c) => { if (out.length < 16384) out += c; });
      child.on('error', (e) => resolve(`error: ${e.message}`));
      child.on('close', (code) => resolve(out.trim() + (code ? `\n[exit ${code}]` : '') || `[exit ${code ?? 0}]`));
    });
  };
}

export function buildShellTools(config, cwd) {
  const definitions = [];
  const handlers = {};
  const errors = [];
  for (const spec of config.shellTools || []) {
    const bad = validateShellTool(spec);
    if (bad) { errors.push(`${spec?.name || '?'}: ${bad}`); continue; }
    const properties = {};
    const required = [];
    for (const [key, pspec] of Object.entries(spec.params || {})) {
      properties[key] = { type: 'string', description: pspec.description || key };
      if (pspec.default !== undefined) properties[key].default = String(pspec.default);
      if (pspec.required) required.push(key);
    }
    definitions.push({
      type: 'function',
      function: {
        name: spec.name,
        description: spec.description + ' [custom shell tool]',
        parameters: { type: 'object', properties, required },
      },
    });
    handlers[spec.name] = makeShellHandler(spec, cwd);
  }
  return { definitions, handlers, errors };
}

export async function buildMcpTools(config, { cwd, timeoutMs = 15000 } = {}) {
  const definitions = [];
  const handlers = {};
  const clients = [];
  const errors = [];
  const { clients: connected, errors: connErrors } = await connectMcpServers(config.mcpServers || [], { cwd, timeoutMs });
  errors.push(...connErrors);
  for (const { client, server, tools } of connected) {
    clients.push(client);
    for (const tool of tools) {
      // prefix avoids collisions; sanitize non-schema chars
      const exposed = `mcp_${server.name}_${tool.name}`.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 64);
      definitions.push({
        type: 'function',
        function: {
          name: exposed,
          description: (tool.description || tool.name) + ` [mcp:${server.name}]`,
          parameters: tool.inputSchema && typeof tool.inputSchema === 'object'
            ? tool.inputSchema
            : { type: 'object', properties: {} },
        },
      });
      handlers[exposed] = (args) => client.callTool(tool.name, args);
    }
  }
  return { definitions, handlers, clients, errors };
}
