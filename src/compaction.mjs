import { estimateMessagesTokens, estimateTokens } from './provider.mjs';

export const COMPACTION_THRESHOLD = 0.8;

export function shouldCompact({ estimatedTokens, contextWindow, threshold = COMPACTION_THRESHOLD }) {
  return estimatedTokens >= contextWindow * threshold;
}

function messageTokens(m) {
  return estimateMessagesTokens([m]);
}

function extractTaskState(messages) {
  let firstPrompt = '';
  let latestPrompt = '';
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const content = String(m.content ?? '');
    if (content.startsWith('[COMPACTED')) {
      const orig = /Original request: (.*)/.exec(content);
      const latest = /Latest user message: (.*)/.exec(content);
      if (orig && !firstPrompt) firstPrompt = orig[1];
      if (latest && latest[1]) latestPrompt = latest[1];
      continue;
    }
    if (!firstPrompt) firstPrompt = content;
    latestPrompt = content;
  }
  return { firstPrompt, latestPrompt };
}

function deterministicSummary(evicted) {
  const lines = [];
  for (const m of evicted) {
    if (m.role === 'assistant') {
      if (m.content) {
        const snippet = String(m.content).slice(0, 400);
        lines.push(`Assistant: ${snippet}`);
      }
      if (m.tool_calls) {
        for (const tc of m.tool_calls) {
          const args = String(tc.function?.arguments ?? '').slice(0, 200);
          lines.push(`Tool call: ${tc.function?.name}(${args})`);
        }
      }
    } else if (m.role === 'tool') {
      const snippet = String(m.content ?? '').slice(0, 300);
      lines.push(`Tool result: ${snippet}`);
    } else if (m.role === 'user' && !String(m.content ?? '').startsWith('[COMPACTED')) {
      lines.push(`User: ${String(m.content ?? '').slice(0, 400)}`);
    }
  }
  const text = lines.join('\n');
  return text.length > 4000 ? text.slice(0, 4000) + '\n...[summary truncated]' : text;
}

function selectTail(messages, contextWindow) {
  const tailBudget = contextWindow * 0.3;
  let used = 0;
  let tailStart = messages.length;
  for (let i = messages.length - 1; i >= 1; i--) {
    const m = messages[i];
    const t = messageTokens(m);
    if (used + t > tailBudget && tailStart < messages.length) break;
    tailStart = i;
    used += t;
  }
  // never start kept on a 'tool' message: if the parent assistant fits, include
  // it; otherwise drop the whole tool group into evicted
  while (tailStart < messages.length && messages[tailStart].role === 'tool') {
    let parent = tailStart - 1;
    while (parent >= 1 && messages[parent].role === 'tool') parent--;
    if (parent >= 1 && messages[parent].role === 'assistant' && messages[parent].tool_calls) {
      const parentCost = messageTokens(messages[parent]);
      if (used + parentCost <= tailBudget) {
        tailStart = parent;
        used += parentCost;
        break;
      }
    }
    tailStart++;
  }
  return {
    kept: messages.slice(tailStart),
    evictedEndIndex: Math.max(1, tailStart),
  };
}

export async function compactContext({
  messages,
  recentDiffs = [],
  contextWindow,
  provider,
  targetRatio = 0.45,
  useLlmSummary = false,
}) {
  const beforeTokens = estimateMessagesTokens(messages);
  const system = messages[0];
  const rest = messages.slice(1);
  const task = extractTaskState(messages);

  const { kept, evictedEndIndex } = selectTail(messages, contextWindow);
  const keptTail = kept.filter((m) => m !== system);
  const evicted = rest.slice(0, Math.max(0, evictedEndIndex - 1));

  // observation masking (arXiv 2508.21433): tool outputs are ~84% of turn
  // tokens. mask all but the last 2 tool outputs inside the kept tail —
  // cheaper and empirically >= LLM summarization on solve rate; keeps the
  // tail structure (ids/roles) intact for tool-call pairing.
  const toolIdx = keptTail.reduce((a, m, i) => (m.role === 'tool' ? [...a, i] : a), []);
  const keepFresh = new Set(toolIdx.slice(-2));
  for (const i of toolIdx) {
    if (keepFresh.has(i)) continue;
    const m = keptTail[i];
    const body = String(m.content ?? '');
    if (body.length > 400) {
      m.content = `[tool output masked — ${body.length} chars]`;
    }
  }

  let summaryBody;
  if (useLlmSummary && provider) {
    try {
      const res = await provider.streamChat({
        messages: [
          { role: 'system', content: 'Summarize this agent conversation history concisely: key actions, findings, file changes.' },
          { role: 'user', content: deterministicSummary(evicted) },
        ],
        tools: [],
      });
      summaryBody = res.content || deterministicSummary(evicted);
    } catch {
      summaryBody = deterministicSummary(evicted);
    }
  } else {
    summaryBody = deterministicSummary(evicted);
  }

  const diffsText = recentDiffs.length
    ? recentDiffs.join('\n\n')
    : '(none)';

  const summaryText = [
    '[COMPACTED CONTEXT SUMMARY]',
    '',
    '## Active Task Objective',
    `Original request: ${String(task.firstPrompt).slice(0, 800)}`,
    `Latest user message: ${String(task.latestPrompt).slice(0, 800)}`,
    '',
    '## Key Actions & Findings',
    summaryBody || '(no evicted content)',
    '',
    '## Recent File Diffs',
    diffsText,
  ].join('\n');

  const summaryMessage = { role: 'user', content: summaryText };
  let compacted = [system, summaryMessage, ...keptTail];

  // If still over target, trim oldest kept tail (never splitting tool groups)
  let afterTokens = estimateMessagesTokens(compacted);
  const target = contextWindow * targetRatio;
  while (afterTokens > target && compacted.length > 2) {
    const idx = 2;
    const removed = compacted[idx];
    compacted.splice(idx, 1);
    // remove orphaned tool results following a removed assistant tool_calls
    if (removed.role === 'assistant' && removed.tool_calls) {
      while (compacted[idx]?.role === 'tool') compacted.splice(idx, 1);
    }
    afterTokens = estimateMessagesTokens(compacted);
  }

  return {
    messages: compacted,
    beforeTokens,
    afterTokens,
    droppedCount: evicted.length,
    summary: summaryText,
  };
}
