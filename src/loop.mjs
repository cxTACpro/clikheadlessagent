import { estimateMessagesTokens } from './provider.mjs';
import { estimateCostUsd } from './config.mjs';
import { shouldCompact, compactContext } from './compaction.mjs';
import { normalizeToolName } from './permissions.mjs';

export const EXIT_CODES = {
  COMPLETED: 0,
  ERROR: 1,
  USAGE: 2,
  MAX_TURNS: 3,
  TIME_BUDGET: 6,
  MAX_BUDGET: 4,
  LOOP_DETECTED: 5,
  INTERRUPTED: 130,
};

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return (
    '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}'
  );
}

function callSignature(name, args) {
  return `${normalizeToolName(name)}:${canonicalJson(args)}`;
}

function combineSignals(signals) {
  const valid = signals.filter(Boolean);
  if (valid.length === 0) return undefined;
  if (valid.length === 1) return valid[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(valid);
  const controller = new AbortController();
  for (const sig of valid) {
    if (sig.aborted) {
      controller.abort();
      break;
    }
    sig.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}

function clipText(value, max = 240) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function summarizeEvidencePayload(payload) {
  if (typeof payload === 'string') return clipText(payload, 260);
  if (!payload || typeof payload !== 'object') return clipText(payload, 160);

  const parts = [];
  if (payload.path) parts.push(String(payload.path));
  if (payload.pattern) parts.push(`pattern=${JSON.stringify(String(payload.pattern))}`);
  if (payload.total_lines != null) parts.push(`${payload.total_lines} lines`);
  if (payload.matches != null) parts.push(`${payload.matches} matches`);
  if (payload.files_searched != null) parts.push(`${payload.files_searched} files searched`);
  if (payload.count != null) parts.push(`${payload.count} matches`);
  if (payload.exit_code != null) parts.push(`exit=${payload.exit_code}`);

  let excerpt = '';
  for (const key of ['output', 'text', 'stdout', 'listing', 'error', 'stderr']) {
    if (typeof payload[key] === 'string' && payload[key].trim()) {
      excerpt = payload[key];
      break;
    }
  }
  const prefix = parts.length ? parts.join(', ') : 'tool output';
  return excerpt ? `${prefix} — ${clipText(excerpt, 260)}` : clipText(prefix, 260);
}

function buildEvidenceFallback(session, reason, detail = '', draft = '') {
  const label = {
    time_budget: 'time budget',
    max_turns: 'max-turns budget',
    loop_detected: 'duplicate-call loop guard',
    error: 'provider/tool error',
  }[reason] ?? reason;

  const callMeta = new Map();
  for (const m of session.messages ?? []) {
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      callMeta.set(tc.id, {
        name: normalizeToolName(tc.function?.name),
        args: tc.function?.arguments ?? '',
      });
    }
  }

  const evidence = [];
  for (const m of session.messages ?? []) {
    if (m.role !== 'user' || typeof m.content !== 'string') continue;
    const marker = '## Stable deterministic prefetch evidence';
    const idx = m.content.indexOf(marker);
    if (idx !== -1) {
      evidence.push(`- stable_prefetch: ${clipText(m.content.slice(idx + marker.length), 1000)}`);
    }
  }
  for (const m of session.messages ?? []) {
    if (m.role !== 'tool') continue;
    const meta = callMeta.get(m.tool_call_id) ?? {};
    let payload = m.content;
    try {
      payload = JSON.parse(m.content);
    } catch {
      /* keep as text */
    }
    const argText = clipText(meta.args ?? '', 90);
    evidence.push(
      `- ${meta.name ?? 'tool'}${argText ? ` ${argText}` : ''}: ${summarizeEvidencePayload(payload)}`
    );
  }

  const lines = [
    `PARTIAL evidence report — final synthesis was interrupted by ${label}.`,
  ];
  if (detail) lines.push(`Stop condition: ${detail}`);
  if (draft && String(draft).trim()) {
    lines.push('', '## Draft already in progress', clipText(draft, 1200));
  }
  lines.push('', '## Evidence actually gathered');
  if (evidence.length) {
    lines.push(...evidence.slice(-8));
  } else {
    lines.push('- No tool evidence was gathered before the stop condition.');
  }
  lines.push(
    '',
    '## Gaps',
    'The model did not produce a normal final synthesis. This is a deterministic transcript digest, not a complete audit; use it as partial evidence and re-run with a narrower target or larger budget if needed.'
  );
  return lines.join('\n');
}

function withStableCacheNote(payload) {
  const note = 'stable loop guard: repeated identical call; reused the earlier result instead of executing again';
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    return { ...payload, stable_note: note };
  }
  return { ok: true, output: payload, stable_note: note };
}

function stableTerminalFor(reason, detail = '') {
  if (reason === 'time_budget') {
    return {
      exitReason: 'time_budget',
      exitCode: EXIT_CODES.TIME_BUDGET,
      error: detail || 'Time budget reached; partial report synthesized',
    };
  }
  if (reason === 'loop_detected') {
    return {
      exitReason: 'loop_detected',
      exitCode: EXIT_CODES.LOOP_DETECTED,
      error: detail || 'Duplicate tool-call loop detected; partial report synthesized',
    };
  }
  return {
    exitReason: 'max_turns',
    exitCode: EXIT_CODES.MAX_TURNS,
    error: detail || 'Max turns reached; partial report synthesized',
  };
}

function finalizationInstruction(reason, detail = '') {
  return `STABLE MODE FINALIZATION (${reason}${detail ? `: ${detail}` : ''})

Stop using tools now. Produce the best concise report possible using only evidence already present in this transcript. Requirements:
- no further tool calls
- terse bullets, concrete file:line/evidence citations where available
- label the report PARTIAL if any requested item is unsupported by evidence
- include a short Gaps section rather than speculating`;
}


// protocol tolerance (2026-12-10): weak upstream backends emit tool calls as
// TEXT content — {"tool": "read_file", "path": ...} or with nested
// "arguments" object — instead of real tool_calls. measured live: deepseek
// class hallucinates, power-auto rotation sometimes lands such backends.
// rather than false-completing, parse the hallucinated call and execute it
// for real. converts incapability into capability. bounded: ONE call per
// response, known tools only, never fires when real tool_calls exist.
const TOLERANT_TOOLS = new Set(['read_file', 'bash', 'grep_search', 'glob', 'write_file', 'list_dir', 'web_fetch', 'web_search']);
function parseHallucinatedToolCall(content) {
  if (typeof content !== 'string') return null;
  const m = content.match(/\{\s*"tool"\s*:\s*"([a-z_]+)"[\s\S]*?\}/);
  if (!m) return null;
  const name = m[1];
  if (!TOLERANT_TOOLS.has(name)) return null;
  let obj;
  try {
    obj = JSON.parse(m[0]);
  } catch {
    // greedy regex may clip nested braces — try extending to balanced close
    const start = content.indexOf(m[0]);
    let depth = 0, end = -1;
    for (let i = start; i < content.length; i++) {
      if (content[i] === '{') depth++;
      else if (content[i] === '}') { depth--; if (!depth) { end = i; break; } }
    }
    if (end === -1) return null;
    try { obj = JSON.parse(content.slice(start, end + 1)); } catch { return null; }
  }
  const args = obj.arguments && typeof obj.arguments === 'object'
    ? obj.arguments
    : Object.fromEntries(Object.entries(obj).filter(([k]) => k !== 'tool' && k !== 'arguments'));
  return {
    id: 'halluc-' + Math.random().toString(36).slice(2, 10),
    function: { name, arguments: JSON.stringify(args) },
  };
}

export async function runAgentLoop({
  session,
  prompt,
  provider,
  toolExecutor,
  permissions,
  emitter,
  sessionStore,
  options = {},
}) {
  const {
    maxTurns = 20,
    maxBudgetUsd = null,
    maxTimeS = null,
    contextWindow = 128000,
    loopThreshold = 3,
    signal,
    model,
    customPricing,
    emitInit = true,
    stable = false,
  } = options;

  if (prompt != null && prompt !== '') {
    session.messages.push({ role: 'user', content: prompt });
  }

  if (emitInit) {
    emitter.init({
      session_id: session.id,
      model: model ?? provider.model,
      permission_mode: session.permission_mode,
      cwd: session.cwd,
      bare: !!session.bare,
      stable,
      tools: toolExecutor.tools.map((t) => t.function.name),
      resumed: session.turns > 0,
    });
  }

  const save = () => sessionStore.saveSession(session);
  const finish = (exitReason, exitCode, result, extra = {}) => {
    const payload = {
      result: result ?? '',
      session_id: session.id,
      token_usage: session.token_usage,
      cost: session.cost_usd,
      exit_reason: exitReason,
      exit_code: exitCode,
      turns: session.turns,
      model: model ?? provider.model,
      permission_mode: session.permission_mode,
      compactions: session.compactions,
      stable,
      ...extra,
    };
    emitter.finalResult(payload);
    return payload;
  };

  let consecutiveSig = null;
  let consecutiveCount = 0;
  const windowSigs = [];
  const signatureCounts = new Map();
  const toolOutputCache = new Map();
  let turnsThisRun = 0;
  let finalizeRequested = false;
  let finalizeReason = null;
  let finalizeDetail = '';

  const runT0 = Date.now();
  const hardDeadlineAt = maxTimeS != null ? runT0 + maxTimeS * 1000 : null;
  const budgetMs = maxTimeS != null ? Math.max(0, maxTimeS * 1000) : 0;
  // Stable mode reserves the tail of a time budget for a no-tools synthesis
  // turn. The hard deadline below still applies to the provider call itself.
  const finalizeReserveMs = stable && budgetMs
    ? Math.min(8000, Math.max(500, budgetMs * 0.2))
    : 0;
  const softDeadlineAt = hardDeadlineAt != null ? hardDeadlineAt - finalizeReserveMs : null;
  // A no-tools finalization call gets a smaller timeout than the hard budget.
  // If the model/provider hangs, we still have time to emit the deterministic
  // evidence digest *before* the caller-visible wall-clock deadline.
  const finalizeCallCapMs = stable && budgetMs
    ? Math.min(7000, Math.max(1500, budgetMs * 0.12))
    : null;
  let lastProviderCallCapMs = null;

  const timeboxedSignal = () => {
    if (hardDeadlineAt == null) return signal;
    const remaining = Math.max(1, Math.floor(hardDeadlineAt - Date.now()));
    let timeoutMs = remaining;
    if (finalizeRequested && finalizeCallCapMs != null) {
      timeoutMs = Math.min(timeoutMs, Math.floor(finalizeCallCapMs));
    }
    lastProviderCallCapMs = timeoutMs;
    return combineSignals([signal, AbortSignal.timeout(timeoutMs)]);
  };

  const requestFinalization = (reason, detail = '') => {
    if (!stable || finalizeRequested) return false;
    finalizeRequested = true;
    finalizeReason = reason;
    finalizeDetail = detail;
    session.messages.push({ role: 'user', content: finalizationInstruction(reason, detail) });
    save();
    return true;
  };

  const fallbackFor = (reason, detail = '', draft = '') =>
    buildEvidenceFallback(session, reason, detail, draft);

  while (true) {
    if (hardDeadlineAt != null && Date.now() >= hardDeadlineAt) {
      save();
      const detail = `Time budget (${maxTimeS}s) exceeded`;
      return finish(
        'time_budget',
        EXIT_CODES.TIME_BUDGET,
        stable ? fallbackFor('time_budget', detail) : lastAssistantText(session),
        stable
          ? { error: detail, partial: true, stabilization: { reason: 'time_budget', detail } }
          : { error: detail }
      );
    }
    if (signal?.aborted) {
      save();
      return finish('interrupted', EXIT_CODES.INTERRUPTED, null, { error: 'Interrupted' });
    }
    if (turnsThisRun >= maxTurns) {
      save();
      const detail = `Max turns (${maxTurns}) reached`;
      return finish(
        'max_turns',
        EXIT_CODES.MAX_TURNS,
        stable ? fallbackFor('max_turns', detail) : lastAssistantText(session),
        stable
          ? { error: detail, partial: true, stabilization: { reason: 'max_turns', detail } }
          : { error: detail }
      );
    }
    if (maxBudgetUsd != null && session.cost_usd >= maxBudgetUsd) {
      save();
      return finish('max_budget', EXIT_CODES.MAX_BUDGET, lastAssistantText(session), {
        error: `Budget exceeded: $${session.cost_usd.toFixed(6)} >= $${maxBudgetUsd}`,
      });
    }

    // Reserve the last stable turn for synthesis. This is the crucial difference
    // between a useful bounded audit and a bare nonzero exit with no payload.
    if (stable && !finalizeRequested) {
      if (softDeadlineAt != null && Date.now() >= softDeadlineAt) {
        requestFinalization('time_budget', `approaching hard time budget (${maxTimeS}s)`);
      } else if (maxTurns > 1 && turnsThisRun >= maxTurns - 1) {
        requestFinalization('max_turns', `reserving final turn of max-turns budget (${maxTurns})`);
      }
    }

    const estimatedTokens = estimateMessagesTokens(session.messages);
    if (shouldCompact({ estimatedTokens, contextWindow })) {
      const result = await compactContext({
        messages: session.messages,
        recentDiffs: session.recent_diffs,
        contextWindow,
      });
      session.messages = result.messages;
      session.compactions += 1;
      emitter.compaction({
        turn: session.turns,
        before_tokens: result.beforeTokens,
        after_tokens: result.afterTokens,
        dropped_messages: result.droppedCount,
      });
      save();
    }

    let response;
    let streamedDraft = '';
    const providerCallStartedAt = Date.now();
    const RETRYABLE = /timeout|timed? ?out|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|socket|network|429|rate.?limit|5\d\d|502|503|504|overloaded|temporarily|hang up/i;
    let providerErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const providerCallSignal = timeboxedSignal();
      try {
        response = await provider.streamChat({
          messages: session.messages,
          tools: finalizeRequested ? [] : toolExecutor.tools,
          signal: providerCallSignal,
          onDelta: (delta) => {
            streamedDraft += delta;
            emitter.assistantDelta({ turn: session.turns + 1, delta });
          },
          onThought: (chunk) =>
            emitter.thought({ turn: session.turns + 1, content: chunk }),
        });
        providerErr = null;
        break;
      } catch (err) {
        providerErr = err;
        const retryable = RETRYABLE.test(err?.message ?? String(err));
        const budgetLeft = hardDeadlineAt == null ? Infinity : hardDeadlineAt - Date.now();
        if (!retryable || attempt === 3 || signal?.aborted || budgetLeft < 2000) break;
        const backoff = Math.min(10000, 2000 * Math.pow(2, attempt - 1)) + Math.random() * 500;
        emitter.event?.({ type: 'provider_retry', attempt, backoff_ms: Math.round(backoff), error: String(err?.message ?? err).slice(0, 160) });
        await new Promise(r => setTimeout(r, backoff));
      }
    }
    if (providerErr) {
      const err = providerErr;
      save();
      save();
      if (signal?.aborted) {
        return finish('interrupted', EXIT_CODES.INTERRUPTED, streamedDraft || null, {
          error: 'Interrupted',
        });
      }
      const hitTimeBudget = hardDeadlineAt != null && Date.now() >= hardDeadlineAt - 25;
      const hitFinalizationCap =
        stable &&
        finalizeRequested &&
        hardDeadlineAt != null &&
        lastProviderCallCapMs != null &&
        Date.now() < hardDeadlineAt &&
        Date.now() - providerCallStartedAt >= lastProviderCallCapMs - 40;
      if (hitTimeBudget || hitFinalizationCap) {
        const detail = hitFinalizationCap
          ? `Finalization exceeded reserved time inside time budget (${maxTimeS}s)`
          : `Time budget (${maxTimeS}s) exceeded during provider call`;
        return finish(
          'time_budget',
          EXIT_CODES.TIME_BUDGET,
          stable
            ? fallbackFor('time_budget', detail, streamedDraft)
            : streamedDraft || lastAssistantText(session),
          stable
            ? { error: detail, partial: true, stabilization: { reason: 'time_budget', detail } }
            : { error: detail }
        );
      }
      return finish('error', EXIT_CODES.ERROR, streamedDraft || null, {
        error: err?.message ?? String(err),
      });
    }

    const usage = response.usage ?? {};
    session.token_usage.input_tokens += usage.prompt_tokens ?? 0;
    session.token_usage.output_tokens += usage.completion_tokens ?? 0;
    session.token_usage.total_tokens +=
      usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
    session.cost_usd += estimateCostUsd(
      model ?? provider.model,
      usage.prompt_tokens ?? 0,
      usage.completion_tokens ?? 0,
      customPricing
    );
    session.turns += 1;
    turnsThisRun += 1;

    if (maxBudgetUsd != null && session.cost_usd > maxBudgetUsd) {
      const msg = assistantMessage(response);
      session.messages.push(msg);
      if (msg.tool_calls?.length) {
        for (const tc of msg.tool_calls) {
          session.messages.push(
            toolMessage(tc.id, { ok: false, error: 'Aborted: max_budget exceeded' })
          );
        }
      }
      save();
      return finish('max_budget', EXIT_CODES.MAX_BUDGET, response.content, {
        error: `Budget exceeded: $${session.cost_usd.toFixed(6)} > $${maxBudgetUsd}`,
      });
    }

    const assistant = assistantMessage(response);
    session.messages.push(assistant);

    if (!response.toolCalls?.length) {
      const halluc = parseHallucinatedToolCall(response.content);
      if (halluc) {
        // convert text-hallucination into real execution — the model meant
        // to call a tool, honor the intent instead of false-completing
        response.toolCalls = [halluc];
        response.content = '';
      }
    }

    if (!response.toolCalls?.length) {
      save();
      if (finalizeRequested) {
        const terminal = stableTerminalFor(finalizeReason, finalizeDetail);
        if (response.content?.trim()) {
          // The forced no-tools synthesis is part of stable mode's control loop,
          // not a budget violation: it completed inside the hard turn/time cap.
          // Preserve the trigger as metadata instead of hiding it, but let callers
          // use the report as a normal successful delegation result.
          const finalText = response.content;
          return finish('completed', EXIT_CODES.COMPLETED, finalText, {
            recovered: true,
            partial: /\bPARTIAL\b/i.test(finalText) || undefined,
            stabilization: { reason: finalizeReason, detail: finalizeDetail },
          });
        }
        const finalText = fallbackFor(finalizeReason, finalizeDetail, streamedDraft);
        return finish(terminal.exitReason, terminal.exitCode, finalText, {
          error: terminal.error,
          partial: true,
          stabilization: { reason: finalizeReason, detail: finalizeDetail },
        });
      }
      return finish('completed', EXIT_CODES.COMPLETED, response.content);
    }

    if (finalizeRequested) {
      // A backend/model that emits calls even with tools omitted must not be
      // allowed to burn the budget. Close the calls honestly and finish partial.
      for (const tc of response.toolCalls) {
        session.messages.push(
          toolMessage(tc.id, {
            ok: false,
            error: 'Ignored: stable finalization forbids further tool calls',
            loop_guard: true,
          })
        );
      }
      save();
      const terminal = stableTerminalFor(finalizeReason, finalizeDetail);
      const finalText = response.content?.trim()
        ? response.content
        : fallbackFor(finalizeReason, finalizeDetail, streamedDraft);
      return finish(terminal.exitReason, terminal.exitCode, finalText, {
        error: `${terminal.error}; model attempted further tools during finalization`,
        partial: true,
        stabilization: { reason: finalizeReason, detail: finalizeDetail },
      });
    }

    for (let tcIdx = 0; tcIdx < response.toolCalls.length; tcIdx++) {
      const tc = response.toolCalls[tcIdx];
      let args = {};
      let parseError = null;
      try {
        args = JSON.parse(tc.function?.arguments ?? '{}');
      } catch (err) {
        parseError = `Invalid tool arguments JSON: ${err.message}`;
      }

      const name = normalizeToolName(tc.function?.name);

      const sig = callSignature(name, args);
      if (sig === consecutiveSig) {
        consecutiveCount += 1;
      } else {
        consecutiveSig = sig;
        consecutiveCount = 1;
      }
      windowSigs.push(sig);
      const signatureCount = (signatureCounts.get(sig) ?? 0) + 1;
      signatureCounts.set(sig, signatureCount);
      const window = windowSigs.slice(-(loopThreshold * 2));
      const freqInWindow = window.filter((s) => s === sig).length;
      const duplicateLimitHit =
        consecutiveCount >= loopThreshold ||
        freqInWindow >= loopThreshold + 1;

      if (duplicateLimitHit && !stable) {
        for (let j = tcIdx; j < response.toolCalls.length; j++) {
          session.messages.push(
            toolMessage(response.toolCalls[j].id, {
              ok: false,
              error: 'Aborted: duplicate tool call loop detected',
            })
          );
        }
        save();
        return finish('loop_detected', EXIT_CODES.LOOP_DETECTED, lastAssistantText(session), {
          error: `Repeated identical tool call detected: ${sig.slice(0, 200)}`,
        });
      }

      if (duplicateLimitHit && stable) {
        const detail = `Repeated identical tool call detected: ${sig.slice(0, 200)}`;
        for (let j = tcIdx; j < response.toolCalls.length; j++) {
          const skipped = response.toolCalls[j];
          const skippedName = normalizeToolName(skipped.function?.name);
          let skippedArgs = {};
          try {
            skippedArgs = JSON.parse(skipped.function?.arguments ?? '{}');
          } catch {
            skippedArgs = {};
          }
          let payload;
          if (j === tcIdx && toolOutputCache.has(sig)) {
            payload = withStableCacheNote(toolOutputCache.get(sig));
          } else {
            payload = {
              ok: false,
              error: 'Stable loop guard: skipped after duplicate tool-call pattern',
              loop_guard: true,
            };
          }
          emitter.toolCall({
            turn: session.turns,
            id: skipped.id,
            name: skippedName,
            arguments: skippedArgs,
            permission: 'loop_guard',
          });
          emitter.toolResult({
            turn: session.turns,
            id: skipped.id,
            name: skippedName,
            ok: payload.ok !== false && !payload.error,
            output: payload.ok !== false && !payload.error ? payload : undefined,
            error: payload.error,
            duration_ms: 0,
            truncated: false,
          });
          session.tool_history.push({
            turn: session.turns,
            name: skippedName,
            args: skippedArgs,
            ok: payload.ok !== false && !payload.error,
            loop_guard: true,
          });
          session.messages.push(toolMessage(skipped.id, payload));
        }
        requestFinalization('loop_detected', detail);
        break;
      }

      if (stable && signatureCount > 1 && toolOutputCache.has(sig)) {
        const payload = withStableCacheNote(toolOutputCache.get(sig));
        emitter.toolCall({
          turn: session.turns,
          id: tc.id,
          name,
          arguments: args,
          permission: 'cache_hit',
        });
        emitter.toolResult({
          turn: session.turns,
          id: tc.id,
          name,
          ok: payload.ok !== false && !payload.error,
          output: payload.ok !== false && !payload.error ? payload : undefined,
          error: payload.error,
          duration_ms: 0,
          truncated: false,
        });
        session.tool_history.push({
          turn: session.turns,
          name,
          args,
          ok: payload.ok !== false && !payload.error,
          cache_hit: true,
        });
        session.messages.push(toolMessage(tc.id, payload));
        continue;
      }

      const startedAt = Date.now();

      if (parseError) {
        const output = { ok: false, error: parseError };
        if (stable) toolOutputCache.set(sig, output);
        emitter.toolCall({
          turn: session.turns,
          id: tc.id,
          name,
          arguments: tc.function?.arguments,
          permission: 'error',
        });
        emitter.toolResult({
          turn: session.turns,
          id: tc.id,
          name,
          ok: false,
          error: parseError,
          duration_ms: Date.now() - startedAt,
          truncated: false,
        });
        session.messages.push(toolMessage(tc.id, output));
        continue;
      }

      if (toolExecutor.hasTool && !toolExecutor.hasTool(name)) {
        const advertised = toolExecutor.tools.map((t) => t.function?.name).filter(Boolean).join(', ');
        const output = {
          ok: false,
          error: `Unknown tool: ${name}. Use only advertised tools: ${advertised}`,
          unknown_tool: true,
        };
        if (stable) toolOutputCache.set(sig, output);
        emitter.toolCall({
          turn: session.turns,
          id: tc.id,
          name,
          arguments: args,
          permission: 'unavailable',
        });
        emitter.toolResult({
          turn: session.turns,
          id: tc.id,
          name,
          ok: false,
          error: output.error,
          duration_ms: Date.now() - startedAt,
          truncated: false,
        });
        session.tool_history.push({
          turn: session.turns,
          name,
          args,
          ok: false,
          unknown_tool: true,
        });
        session.messages.push(toolMessage(tc.id, output));
        continue;
      }

      const perm = await permissions.check(name, args);
      emitter.toolCall({
        turn: session.turns,
        id: tc.id,
        name,
        arguments: args,
        permission: perm.decision,
      });

      if (perm.decision === 'deny') {
        const output = { ok: false, error: perm.reason, permission_denied: true };
        if (stable) toolOutputCache.set(sig, output);
        emitter.toolResult({
          turn: session.turns,
          id: tc.id,
          name,
          ok: false,
          error: perm.reason,
          duration_ms: Date.now() - startedAt,
          truncated: false,
        });
        session.tool_history.push({
          turn: session.turns,
          name,
          args,
          ok: false,
          permission_denied: true,
        });
        session.messages.push(toolMessage(tc.id, output));
        continue;
      }

      const execArgs = { ...args };
      if (stable && name === 'bash' && hardDeadlineAt != null) {
        const remainingMs = Math.max(100, Math.floor(hardDeadlineAt - Date.now()));
        execArgs.timeout_ms = Math.min(execArgs.timeout_ms ?? 30000, remainingMs);
      }
      const result = await toolExecutor.execute(name, execArgs, {
        turn: session.turns,
      });
      const duration = Date.now() - startedAt;
      const outputPayload = result.ok ? result.output : { ok: false, error: result.error };
      if (stable) toolOutputCache.set(sig, outputPayload);
      emitter.toolResult({
        turn: session.turns,
        id: tc.id,
        name,
        ok: result.ok,
        output: result.ok ? result.output : undefined,
        error: result.ok ? undefined : result.error,
        duration_ms: duration,
        truncated: !!result.output?.truncated,
      });
      session.tool_history.push({
        turn: session.turns,
        name,
        args,
        ok: result.ok,
        duration_ms: duration,
      });
      session.messages.push(toolMessage(tc.id, outputPayload));
    }

    save();
  }
}

function assistantMessage(response) {
  const msg = { role: 'assistant', content: response.content ?? '' };
  if (response.reasoning) msg.reasoning_content = response.reasoning;
  if (response.toolCalls?.length) msg.tool_calls = response.toolCalls;
  return msg;
}

function toolMessage(toolCallId, payload) {
  return {
    role: 'tool',
    tool_call_id: toolCallId,
    content: typeof payload === 'string' ? payload : JSON.stringify(payload),
  };
}

function lastAssistantText(session) {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m.role === 'assistant' && m.content) return m.content;
  }
  return '';
}
