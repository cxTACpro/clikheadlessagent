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
      ...extra,
    };
    emitter.finalResult(payload);
    return payload;
  };

  let consecutiveSig = null;
  let consecutiveCount = 0;
  const windowSigs = [];
  let turnsThisRun = 0;

  const runT0 = Date.now();

  while (true) {
    if (maxTimeS != null && Date.now() - runT0 > maxTimeS * 1000) {
      save();
      return finish('time_budget', EXIT_CODES.TIME_BUDGET, lastAssistantText(session), {
        error: `Time budget (${maxTimeS}s) exceeded`,
      });
    }
    if (signal?.aborted) {
      save();
      return finish('interrupted', EXIT_CODES.INTERRUPTED, null, { error: 'Interrupted' });
    }
    if (turnsThisRun >= maxTurns) {
      save();
      return finish('max_turns', EXIT_CODES.MAX_TURNS, lastAssistantText(session), {
        error: `Max turns (${maxTurns}) reached`,
      });
    }
    if (maxBudgetUsd != null && session.cost_usd >= maxBudgetUsd) {
      save();
      return finish('max_budget', EXIT_CODES.MAX_BUDGET, lastAssistantText(session), {
        error: `Budget exceeded: $${session.cost_usd.toFixed(6)} >= $${maxBudgetUsd}`,
      });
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
    try {
      response = await provider.streamChat({
        messages: session.messages,
        tools: toolExecutor.tools,
        signal,
        onDelta: (delta) =>
          emitter.assistantDelta({ turn: session.turns + 1, delta }),
        onThought: (chunk) =>
          emitter.thought({ turn: session.turns + 1, content: chunk }),
      });
    } catch (err) {
      save();
      return finish('error', EXIT_CODES.ERROR, null, {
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
      save();
      return finish('completed', EXIT_CODES.COMPLETED, response.content);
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
      const window = windowSigs.slice(-(loopThreshold * 2));
      const freqInWindow = window.filter((s) => s === sig).length;
      if (
        consecutiveCount >= loopThreshold ||
        freqInWindow >= loopThreshold + 1
      ) {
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

      const startedAt = Date.now();

      if (parseError) {
        const output = { ok: false, error: parseError };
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

      const result = await toolExecutor.execute(name, args, {
        turn: session.turns,
      });
      const duration = Date.now() - startedAt;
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
      session.messages.push(toolMessage(tc.id, result.ok ? result.output : { ok: false, error: result.error }));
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
