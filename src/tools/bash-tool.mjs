import { spawn } from 'node:child_process';
import { resolveWorkspacePath } from './index.mjs';

const MAX_STREAM_CHARS = 16_000;

function truncateStream(text) {
  if (text.length <= MAX_STREAM_CHARS) {
    return { text, truncated: false, removed: 0 };
  }
  const head = Math.floor(MAX_STREAM_CHARS / 2);
  const tail = MAX_STREAM_CHARS - head;
  const removed = text.length - MAX_STREAM_CHARS;
  return {
    text:
      text.slice(0, head) +
      `\n... [truncated ${removed} chars] ...\n` +
      text.slice(text.length - tail),
    truncated: true,
    removed,
  };
}

function killProcessTree(child) {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    /* ignore */
  }
}

// cloud metadata endpoints: never a legitimate target from an agent shell.
// credential theft via metadata is the classic cloud escape — block always.
const BASH_HARD_BLOCK = [
  /169\.254\.169\.254/,
  /metadata\.google\.internal/,
  /100\.100\.100\.200/,
  /169\.254\.170\.2/,
];

// LAN egress scan: network-capable commands aimed at private addresses are
// how an injected agent reads internal services or stages exfil. metadata
// stays hard-blocked above; LAN access is refused UNLESS the operator opts
// in (CLIK_BASH_ALLOW_PRIVATE=1) because agents legitimately test dev
// servers on localhost. heuristic: catches direct literals, not obfuscated
// indirection — documented residual, raises the bar not the ceiling.
const NET_VERBS = /\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|nc|ncat|netcat|ssh|scp|sftp|ftp|telnet)\b/i;
const PRIVATE_ADDR = /\b(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|localhost|169\.254\.\d{1,3}\.\d{1,3})\b/i;

export function createBashTool({ cwd, allowOutsideWorkspace = false, bashTimeoutMs = 30_000 }) {
  function bash({ command, timeout_ms, cwd: subCwd }) {
    const execCwd = subCwd
      ? resolveWorkspacePath(cwd, subCwd, { allowOutside: allowOutsideWorkspace })
      : cwd;
    for (const re of BASH_HARD_BLOCK) {
      if (re.test(String(command))) {
        return Promise.resolve({
          exit_code: -1,
          stdout: '',
          stderr: 'blocked: command targets a cloud metadata endpoint. these are never legitimate agent targets - this pattern is associated with credential theft. refusal is permanent, do not retry variations.',
          timed_out: false,
          truncated: false,
          blocked: true,
          cwd: execCwd,
        });
      }
    }
    if (process.env.CLIK_BASH_ALLOW_PRIVATE !== '1' && NET_VERBS.test(String(command)) && PRIVATE_ADDR.test(String(command))) {
      return Promise.resolve({
        exit_code: -1,
        stdout: '',
        stderr: 'blocked: network command targeting a loopback/LAN/private address. internal services are not agent targets by default - operator override: set CLIK_BASH_ALLOW_PRIVATE=1. do not retry with encoding tricks or indirection.',
        timed_out: false,
        truncated: false,
        blocked: true,
        cwd: execCwd,
      });
    }
    const clamped = Math.min(
      Math.max(timeout_ms ?? bashTimeoutMs, 100),
      300_000
    );
    return new Promise((resolvePromise) => {
      const child = spawn(command, {
        shell: true,
        cwd: execCwd,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: process.env,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, clamped);

      child.stdout.on('data', (d) => {
        stdout += d.toString('utf8');
        if (stdout.length > MAX_STREAM_CHARS * 4) {
          stdout = stdout.slice(0, MAX_STREAM_CHARS * 4);
        }
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf8');
        if (stderr.length > MAX_STREAM_CHARS * 4) {
          stderr = stderr.slice(0, MAX_STREAM_CHARS * 4);
        }
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({
          exit_code: -1,
          stdout: '',
          stderr: String(err?.message ?? err),
          timed_out: false,
          truncated: false,
          cwd: execCwd,
        });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const out = truncateStream(stdout);
        const err = truncateStream(stderr);
        resolvePromise({
          exit_code: timedOut ? -1 : code ?? -1,
          stdout: out.text,
          stderr: err.text,
          timed_out: timedOut,
          truncated: out.truncated || err.truncated,
          cwd: execCwd,
        });
      });
    });
  }

  return { bash };
}
