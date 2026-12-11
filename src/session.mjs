import {
  mkdirSync,
  writeFileSync,
  renameSync,
  readFileSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';

// --- transcript encryption at rest --------------------------------------
// AES-256-GCM. key lives in ~/.clik-agent/session-key (auto-generated).
// honest scope: protects transcripts from offline disk reads, backups,
// sync folders, casual snooping. does NOT protect against malware running
// as the user (key sits beside data) — that requires an OS keychain,
// documented as residual risk. opt out: CLIK_SESSION_PLAINTEXT=1
let cachedKey;
function sessionKey() {
  if (process.env.CLIK_SESSION_PLAINTEXT === '1') return null;
  if (cachedKey !== undefined) return cachedKey;
  try {
    const dir = join(homedir(), '.clik-agent');
    const kp = join(dir, 'session-key');
    if (existsSync(kp)) {
      cachedKey = Buffer.from(readFileSync(kp, 'utf8').trim(), 'hex');
    } else {
      mkdirSync(dir, { recursive: true });
      cachedKey = randomBytes(32);
      writeFileSync(kp, cachedKey.toString('hex'), { mode: 0o600 });
    }
  } catch { cachedKey = null; }
  return cachedKey;
}

function encryptText(plain) {
  const key = sessionKey();
  if (!key) return plain;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return JSON.stringify({ clik_enc: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
}

// transparent reader: encrypted envelope -> decrypt; plaintext -> legacy passthrough
export function parseSessionText(text) {
  const obj = JSON.parse(text);
  if (!obj || obj.clik_enc !== 1) return obj;
  const key = sessionKey();
  if (!key) throw new Error('session is encrypted but no key available');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(obj.iv, 'base64'));
  d.setAuthTag(Buffer.from(obj.tag, 'base64'));
  const plain = Buffer.concat([d.update(Buffer.from(obj.data, 'base64')), d.final()]).toString('utf8');
  return JSON.parse(plain);
}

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
    writeFileSync(tmp, encryptText(JSON.stringify(session, null, 2)), 'utf8');
    renameSync(tmp, final);
  }

  function loadSession(sessionId) {
    // resume accepts either a bare id in sessionDir or a full file path
    // (claude-code parity: --resume <id|name|path>)
    let path;
    if (sessionId.endsWith('.json') || /[\\/]/.test(sessionId)) {
      path = sessionId;
      if (!existsSync(path)) throw new Error(`Session file not found: ${sessionId}`);
    } else {
      path = join(sessionDir, `${sessionId}.json`);
      if (!existsSync(path)) throw new Error(`Session not found: ${sessionId}`);
    }
    return parseSessionText(readFileSync(path, 'utf8'));
  }

  function forkSession(session) {
    // branch: copy transcript+state into a new session, keep lineage
    const fork = JSON.parse(JSON.stringify(session));
    fork.id = randomUUID();
    fork.parent_session_id = session.id;
    fork.created_at = new Date().toISOString();
    fork.updated_at = fork.created_at;
    return fork;
  }

  function loadLatestSession(cwd) {
    if (!existsSync(sessionDir)) {
      throw new Error('No sessions found');
    }
    const files = readdirSync(sessionDir).filter((f) => f.endsWith('.json'));
    const sessions = [];
    for (const f of files) {
      try {
        sessions.push(parseSessionText(readFileSync(join(sessionDir, f), 'utf8')));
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
    forkSession,
    recordCheckpoint,
  };
}
