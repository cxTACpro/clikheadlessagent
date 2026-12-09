// activity.mjs — agent activity feed for clik-dash + completion notifications.
// Events appended to ~/clik/agent-activity.jsonl (one JSON object per line).
// Dashboard reads the tail; users watch agent fleet state live.
// Notifications: native Windows toast via powershell on run completion/failure.

import { appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';

const ACTIVITY_DIR = join(homedir(), 'clik');
const ACTIVITY_FILE = join(ACTIVITY_DIR, 'agent-activity.jsonl');

function ensureDir() {
  try { if (!existsSync(ACTIVITY_DIR)) mkdirSync(ACTIVITY_DIR, { recursive: true }); } catch {}
}

export function activityEvent(type, data = {}) {
  ensureDir();
  const evt = {
    ts: new Date().toISOString(),
    type,
    ...data,
  };
  try { appendFileSync(ACTIVITY_FILE, JSON.stringify(evt) + '\n'); } catch {}
}

export function activityRunStart({ sessionId, model, prompt, cwd, permissionMode }) {
  activityEvent('run_start', {
    session_id: sessionId,
    model,
    prompt: String(prompt || '').slice(0, 140),
    cwd,
    permission_mode: permissionMode,
    pid: process.pid,
  });
}

export function activityRunEnd({ sessionId, model, exitReason, exitCode, turns, tokenUsage, summary }) {
  activityEvent('run_end', {
    session_id: sessionId,
    model,
    exit_reason: exitReason,
    exit_code: exitCode,
    turns,
    tokens: tokenUsage?.total_tokens,
    summary: String(summary || '').slice(0, 200),
  });
}

// Native toast. Fire-and-forget: never blocks the agent, never throws.
export function notifyWindows(title, message) {
  if (process.platform !== 'win32') return;
  const t = String(title).replace(/'/g, "''").slice(0, 80);
  const m = String(message).replace(/'/g, "''").slice(0, 160);
  const ps = `
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null;
$xml = @"
<toast><visual><binding template='ToastGeneric'><text>${t}</text><text>${m}</text></binding></visual></toast>
"@;
try {
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument;
  $doc.LoadXml($xml);
  $toast = New-Object Windows.UI.Notifications.ToastNotification $doc;
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('clik-agent').Show($toast);
} catch {}
`;
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {}
}

export function notifyRunComplete({ exitReason, exitCode, model, summary }) {
  const ok = exitCode === 0;
  notifyWindows(
    ok ? 'clik-agent done' : 'clik-agent failed',
    `${model} — ${exitReason}${summary ? ': ' + String(summary).slice(0, 100) : ''}`,
  );
}

export const ACTIVITY_FILE_PATH = ACTIVITY_FILE;
