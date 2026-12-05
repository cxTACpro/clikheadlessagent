import {
  mkdirSync,
  writeFileSync,
  renameSync,
  readFileSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function createSessionStore({ sessionDir, enabled = true }) {
  function createSession({ cwd, model, permissionMode, bare, systemPrompt }) {
    return {
      id: randomUUID(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      cwd,
      model,
      permission_mode: permissionMode,
      bare: !!bare,
      system_prompt: systemPrompt ?? null,
      messages: systemPrompt ? [{ role: 'system', content: systemPrompt }] : [],
      tool_history: [],
      checkpoints: [],
      recent_diffs: [],
      token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      cost_usd: 0,
      turns: 0,
      compactions: 0,
    };
  }

  function saveSession(session) {
    if (!enabled) return;
    mkdirSync(sessionDir, { recursive: true });
    session.updated_at = new Date().toISOString();
    const tmp = join(sessionDir, `${session.id}.json.tmp`);
    const final = join(sessionDir, `${session.id}.json`);
    writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8');
    renameSync(tmp, final);
  }

  function loadSession(sessionId) {
    const path = join(sessionDir, `${sessionId}.json`);
    if (!existsSync(path)) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    return JSON.parse(readFileSync(path, 'utf8'));
  }

  function loadLatestSession(cwd) {
    if (!existsSync(sessionDir)) {
      throw new Error('No sessions found');
    }
    const files = readdirSync(sessionDir).filter((f) => f.endsWith('.json'));
    const sessions = [];
    for (const f of files) {
      try {
        sessions.push(JSON.parse(readFileSync(join(sessionDir, f), 'utf8')));
      } catch {
        /* skip corrupt */
      }
    }
    if (sessions.length === 0) throw new Error('No sessions found');
    let pool = sessions;
    if (cwd) {
      const matching = sessions.filter((s) => s.cwd === cwd);
      if (matching.length) pool = matching;
    }
    pool.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return pool[0];
  }

  function recordCheckpoint(session, { turn, path, existed, contentBefore, diff }) {
    session.checkpoints.push({ turn, path, existed, diff });
    if (contentBefore != null) {
      session.checkpoints[session.checkpoints.length - 1].content_before = contentBefore;
    }
    if (diff) {
      session.recent_diffs.push(diff);
      if (session.recent_diffs.length > 10) {
        session.recent_diffs = session.recent_diffs.slice(-10);
      }
    }
  }

  return {
    sessionDir,
    enabled,
    createSession,
    saveSession,
    loadSession,
    loadLatestSession,
    recordCheckpoint,
  };
}
