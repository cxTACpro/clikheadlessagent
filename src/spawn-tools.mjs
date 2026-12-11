// spawn-tools.mjs — parallel subagent spawning with task delegation + time management.
//
// spawn_agents: delegate an array of subtasks to child clik-agent processes,
// running in parallel (capped concurrency — free lanes have quota). Each task
// gets its own timeout; the batch has a wall-clock deadline. Children inherit
// depth+1; spawning is blocked at MAX_DEPTH so recursive delegation terminates.
//
// Time management model:
//   - per-task timeout_s: child killed, partial error result returned
//   - batch deadline_s: overall cap; unfinished tasks report 'deadline'
//   - every result carries elapsed_ms so the parent agent can reason about cost

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { parseSessionText } from './session.mjs';

function extractTranscriptTail(cwd, sessionId, maxChars = 1500) {
  // honest salvage: pull what the child actually did/said from its session file
  try {
    const f = join(cwd, '.clik-agent', 'sessions', sessionId + '.json');
    if (!existsSync(f)) return null;
    const sess = parseSessionText(readFileSync(f, 'utf8'));
    const parts = [];
    for (const m of (sess.messages || []).slice(-30)) {
      if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
        parts.push('ASSISTANT: ' + m.content.trim().slice(0, 600));
      } else if (m.role === 'tool' || m.role === 'function') {
        const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        parts.push('TOOL_OUT: ' + c.slice(0, 300));
      } else if (m.role === 'assistant' && m.tool_calls) {
        for (const tc of m.tool_calls) {
          parts.push('TOOL_CALL: ' + (tc.function?.name || '?') + ' ' + String(tc.function?.arguments || '').slice(0, 200));
        }
      }
    }
    const tail = parts.slice(-8).join('\n');
    return tail ? tail.slice(0, maxChars) : null;
  } catch {
    return null;
  }
}

function listSessionFiles(cwd) {
  // map of sessionId -> mtime for diffing across a child run
  const dir = join(cwd, '.clik-agent', 'sessions');
  const out = new Map();
  try {
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.json')) {
        try { out.set(f.slice(0, -5), statSync(join(dir, f)).mtimeMs); } catch {}
      }
    }
  } catch {}
  return out;
}

const AGENT_BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'clik-agent.mjs');
const MAX_DEPTH = 2;
const MAX_PARALLEL = 4;
const DEFAULT_TASK_TIMEOUT_S = 300;
const HARD_TASK_CAP_S = 1800;

export const SPAWN_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'spawn_agents',
      description:
        'Delegate multiple independent subtasks to parallel child agents. Use when a task decomposes into independent pieces (e.g. research A+B+C, implement in module X and module Y). Each child is a full clik-agent with all tools. Results aggregate when all finish or the deadline hits. Do NOT use for sequential dependent work. Depth-limited: children cannot spawn further below depth 2.',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: 'Independent subtasks to run in parallel',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'short label' },
                prompt: { type: 'string', description: 'fully self-contained subtask instructions — children see no parent context' },
                cwd: { type: 'string', description: 'workspace dir (default: parent cwd)' },
                model: { type: 'string', description: 'model override (default: power-auto)' },
                permission_mode: { type: 'string', description: 'plan|auto-edit|full-auto (default: parent mode or full-auto)' },
                timeout_s: { type: 'integer', description: `per-task timeout seconds (default ${DEFAULT_TASK_TIMEOUT_S})` },
                max_turns: { type: 'integer', description: 'child agent turn cap (default 6 in stable delegation)' },
                system_prompt: { type: 'string', description: 'role-specialist system prompt for this child (e.g. reverse-engineering expert, test writer). Overrides default — use for task-specific specialists.' },
                tools: { type: 'array', items: { type: 'string' }, description: 'least-privilege tool allowlist for this child, e.g. ["Bash(git diff:*)","Read"]. Omit = full tool set. Grant the smallest set the task needs.' },
              },
              required: ['prompt'],
            },
          },
          deadline_s: { type: 'integer', description: 'overall batch wall-clock cap in seconds (default: no cap beyond per-task timeouts)' },
        },
        required: ['tasks'],
      },
    },
  },
];

function spawnOne({ task, cwd, permissionMode, depth }) {
  const timeoutS = Math.min(Math.max(Number(task.timeout_s) || DEFAULT_TASK_TIMEOUT_S, 10), HARD_TASK_CAP_S);
  // Give the child an internal time budget slightly smaller than the hard
  // process kill. Stable mode then reserves a no-tools synthesis turn and emits
  // a non-empty partial JSON report instead of dying silently.
  const childTimeBudgetS = Math.max(1, timeoutS - 3);
  const args = [
    AGENT_BIN,
    '-p', '--bare', '--stable',
    '--permission-mode', task.permission_mode || permissionMode || 'full-auto',
    '--model', task.model || 'power-auto',
    '--output-format', 'json',
    '--max-turns', String(task.max_turns || 6),
    '--time-budget-s', String(childTimeBudgetS),
    ...(task.system_prompt ? ['--system-prompt', task.system_prompt] : []),
    ...(Array.isArray(task.tools) && task.tools.length ? ['--allowedTools', task.tools.join(',')] : []),
    '--cwd', task.cwd || cwd,
    task.prompt +
      '\n\n[delegation contract: your FINAL message is the only thing the parent agent sees. Put the complete result — findings, file paths, evidence, verdicts — in it. Intermediate tool work stays invisible to the parent.]',
  ];
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sessionsBefore = listSessionFiles(task.cwd || cwd);
    const child = spawn(process.execPath, args, {
      windowsHide: true,
      env: { ...process.env, CLIK_AGENT_DEPTH: String(depth + 1) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let errTail = '';
    child.stdout.on('data', (c) => { if (out.length < 65536) out += c; });
    child.stderr.on('data', (c) => { if (errTail.length < 2048) errTail += c; });
    const killer = setTimeout(() => {
      try { child.kill(); } catch {}
    }, timeoutS * 1000);
    child.on('error', (e) => {
      clearTimeout(killer);
      resolve({ id: task.id || '?', ok: false, error: e.message, elapsed_ms: Date.now() - t0 });
    });
    child.on('close', (code) => {
      clearTimeout(killer);
      const elapsed_ms = Date.now() - t0;
      // stdout tail should be the final json object in json output format
      let parsed = null;
      const trimmed = out.trim();
      const start = trimmed.lastIndexOf('{"result"');
      if (start !== -1) {
        try { parsed = JSON.parse(trimmed.slice(start)); } catch {}
      }
      if (!parsed) {
        try { parsed = JSON.parse(trimmed); } catch {}
      }
      if (parsed) {
        const empty = !parsed.result || !String(parsed.result).trim();
        const failed = parsed.exit_code !== 0 || empty;
        const report = {
          id: task.id || '?',
          ok: !failed,
          exit_reason: parsed.exit_reason,
          result: typeof parsed.result === 'string' ? parsed.result.slice(0, 4000) : null,
          partial: parsed.partial === true,
          stabilization: parsed.stabilization,
          turns: parsed.turns,
          tokens: parsed.token_usage?.total_tokens,
          child_session: parsed.session_id,
          elapsed_ms,
        };
        if (failed) {
          // HONEST FAILURE: surface truth, salvage real partial work from transcript
          report.error = empty && parsed.exit_code === 0
            ? 'empty final payload — child produced no report'
            : `child failed: ${parsed.exit_reason || 'exit ' + parsed.exit_code}${parsed.error ? ' — ' + parsed.error : ''}`;
          report.empty_payload = empty;
          const tail = parsed.session_id
            ? extractTranscriptTail(task.cwd || cwd, parsed.session_id)
            : null;
          if (tail) {
            report.salvaged_transcript = tail;
            report.resume_hint = `clik-agent -p --bare --stable --resume ${parsed.session_id} "finalize: report findings so far"`;
          }
        }
        resolve(report);
      } else {
        // hard death (timeout kill / crash): no final json. salvage by diffing
        // the sessions dir — child writes its session file every turn.
        const report = {
          id: task.id || '?',
          ok: false,
          error: `child died without report (exit ${code}${code === null ? ', killed' : ''})${errTail ? ': ' + errTail.slice(-200) : ''}`,
          elapsed_ms,
        };
        try {
          const after = listSessionFiles(task.cwd || cwd);
          let newId = null;
          for (const [id2, mt] of after) {
            if (!sessionsBefore.has(id2) && mt >= t0 - 2000) { newId = id2; break; }
          }
          if (newId) {
            const tail = extractTranscriptTail(task.cwd || cwd, newId);
            if (tail) {
              report.child_session = newId;
              report.salvaged_transcript = tail;
              report.resume_hint = `clik-agent -p --bare --stable --resume ${newId} "finalize: report findings so far"`;
            }
          }
        } catch {}
        resolve(report);
      }
    });
  });
}

async function spawnBatch(args, { cwd, permissionMode, depth }) {
  const tasks = Array.isArray(args.tasks) ? args.tasks.slice(0, 8) : [];
  if (!tasks.length) return 'error: tasks array empty';
  const deadlineMs = args.deadline_s ? Number(args.deadline_s) * 1000 : null;
  const t0 = Date.now();

  const results = new Map();
  const queue = [...tasks];
  const running = new Set();

  async function worker() {
    while (queue.length) {
      if (deadlineMs && Date.now() - t0 > deadlineMs) return;
      const task = queue.shift();
      if (!task) return;
      const p = spawnOne({ task, cwd, permissionMode, depth });
      running.add(p);
      const r = await p;
      running.delete(p);
      results.set(task, r);
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(MAX_PARALLEL, tasks.length); i++) workers.push(worker());
  const allDone = Promise.all(workers);

  if (deadlineMs) {
    await Promise.race([allDone, new Promise((r) => setTimeout(r, deadlineMs + 5000))]);
  } else {
    await allDone;
  }

  const report = [];
  for (const task of tasks) {
    const r = results.get(task);
    if (!r) {
      report.push({ id: task.id || '?', ok: false, error: 'deadline: batch cap hit before completion', elapsed_ms: Date.now() - t0 });
    } else {
      report.push(r);
    }
  }
  const okCount = report.filter((x) => x.ok).length;
  const failCount = report.length - okCount;
  return JSON.stringify({
    summary: `${okCount}/${report.length} subtasks ok in ${Date.now() - t0}ms` + (failCount ? ` — ${failCount} FAILED honestly (see error fields, salvaged_transcript where available). Do NOT treat failed subtasks as completed analysis.` : ''),
    results: report,
  }, null, 1);
}

export function createSpawnTools({ cwd, permissionMode }) {
  const depth = Number(process.env.CLIK_AGENT_DEPTH || 0);
  if (depth >= MAX_DEPTH) {
    // depth cap: expose nothing — children at cap cannot spawn further
    return { definitions: [], handlers: {} };
  }
  return {
    definitions: SPAWN_TOOL_DEFINITIONS,
    handlers: {
      spawn_agents: (args) => spawnBatch(args, { cwd, permissionMode, depth }),
    },
  };
}
