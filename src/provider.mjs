export function estimateTokens(text) {
  if (text == null) return 0;
  return Math.ceil(String(text).length / 4);
}

export function estimateMessagesTokens(messages) {
  let total = 0;
  for (const m of messages ?? []) {
    total += 4;
    if (m.content != null) total += estimateTokens(m.content);
    if (m.tool_calls) {
      for (const tc of m.tool_calls) {
        total += estimateTokens(tc.function?.name ?? '');
        total += estimateTokens(tc.function?.arguments ?? '');
      }
    }
    if (m.reasoning_content) total += estimateTokens(m.reasoning_content);
  }
  return total;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function parseSSEStream(body, { onDelta, onThought }) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  const toolCallMap = new Map();
  let usage = null;
  let finishReason = null;

  function mergeToolCall(delta) {
    const idx = delta.index ?? 0;
    if (!toolCallMap.has(idx)) {
      toolCallMap.set(idx, { id: '', type: 'function', function: { name: '', arguments: '' } });
    }
    const acc = toolCallMap.get(idx);
    if (delta.id) acc.id += delta.id;
    if (delta.function?.name) acc.function.name += delta.function.name;
    if (delta.function?.arguments) acc.function.arguments += delta.function.arguments;
  }

  function handleData(json) {
    const choice = json.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const delta = choice?.delta;
    if (delta) {
      const rc = delta.reasoning_content ?? delta.reasoning;
      if (rc) {
        reasoning += rc;
        onThought?.(rc);
      }
      if (delta.content) {
        content += delta.content;
        onDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) mergeToolCall(tc);
      }
    }
    if (json.usage) {
      usage = {
        prompt_tokens: json.usage.prompt_tokens ?? 0,
        completion_tokens: json.usage.completion_tokens ?? 0,
        total_tokens: json.usage.total_tokens ?? 0,
      };
    }
  }

  let stopReading = false;
  while (!stopReading) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') {
        finishReason = finishReason ?? 'stop';
        stopReading = true;
        break;
      }
      try {
        handleData(JSON.parse(payload));
      } catch {
        /* skip malformed chunk */
      }
      // Some OpenAI-compatible proxies keep the SSE socket open after the
      // terminal chunks. finish_reason + usage is a complete response; waiting
      // for EOF in that state turns otherwise-successful two-turn audits into
      // time_budget failures.
      if (finishReason && usage) {
        stopReading = true;
        break;
      }
    }
  }
  if (stopReading) {
    try { await reader.cancel(); } catch { /* best effort */ }
  }
  const tail = buffer.trim();
  if (tail.startsWith('data:')) {
    const payload = tail.slice(5).trim();
    if (payload && payload !== '[DONE]') {
      try {
        handleData(JSON.parse(payload));
      } catch {
        /* skip malformed chunk */
      }
    }
  }

  const toolCalls = [...toolCallMap.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, v]) => v);
  return { content, reasoning, toolCalls, usage, finishReason };
}

function anthropicTranslateMessages(messages) {
  const out = [];
  let system = null;
  for (const m of messages) {
    if (m.role === 'system') {
      system = (system ? system + '\n' : '') + (m.content ?? '');
      continue;
    }
    if (m.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: m.tool_call_id ?? 'tool',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      };
      const prev = out[out.length - 1];
      if (prev?.role === 'user' && Array.isArray(prev.content) && prev.content[0]?.type === 'tool_result') {
        prev.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.tool_calls) {
        let input = {};
        try {
          input = JSON.parse(tc.function?.arguments ?? '{}');
        } catch {
          /* ignore */
        }
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function?.name,
          input,
        });
      }
      out.push({ role: 'assistant', content: blocks });
      continue;
    }
    out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content ?? '' });
  }
  return { system, messages: out };
}

function anthropicTranslateTools(tools) {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description ?? '',
    input_schema: t.function.parameters ?? { type: 'object' },
  }));
}

async function anthropicStream(response, { onDelta, onThought }) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  const blocks = new Map();
  let usage = null;
  let finishReason = null;
  let currentIndex = -1;
  let sawMessageStop = false;

  function handleLine(trimmed) {
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let json;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    {
      if (json.type === 'content_block_start') {
        currentIndex = json.index ?? currentIndex + 1;
        if (json.content_block?.type === 'tool_use') {
          blocks.set(currentIndex, {
            id: json.content_block.id ?? '',
            type: 'function',
            function: { name: json.content_block.name ?? '', arguments: '' },
          });
        }
      } else if (json.type === 'content_block_delta') {
        const d = json.delta ?? {};
        if (d.type === 'thinking_delta' && d.thinking) {
          reasoning += d.thinking;
          onThought?.(d.thinking);
        } else if (d.type === 'text_delta' && d.text) {
          content += d.text;
          onDelta?.(d.text);
        } else if (d.type === 'input_json_delta' && d.partial_json) {
          const blk = blocks.get(json.index ?? currentIndex);
          if (blk) blk.function.arguments += d.partial_json;
        }
      } else if (json.type === 'message_delta') {
        if (json.delta?.stop_reason) finishReason = json.delta.stop_reason;
        if (json.usage) {
          usage = {
            prompt_tokens: usage?.prompt_tokens ?? 0,
            completion_tokens: json.usage.output_tokens ?? 0,
            total_tokens:
              (usage?.prompt_tokens ?? 0) + (json.usage.output_tokens ?? 0),
          };
        }
      } else if (json.type === 'message_start' && json.message?.usage) {
        usage = {
          prompt_tokens: json.message.usage.input_tokens ?? 0,
          completion_tokens: 0,
          total_tokens: json.message.usage.input_tokens ?? 0,
        };
      } else if (json.type === 'message_stop') {
        sawMessageStop = true;
      }
    }
  }

  let stopReading = false;
  while (!stopReading) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      handleLine(line.trim());
      if (sawMessageStop || (finishReason && usage)) {
        stopReading = true;
        break;
      }
    }
  }
  if (stopReading) {
    try { await reader.cancel(); } catch { /* best effort */ }
  }
  if (buffer.trim() && !stopReading) handleLine(buffer.trim());

  const toolCalls = [...blocks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, v]) => v);
  return { content, reasoning, toolCalls, usage, finishReason };
}

export function createProviderClient({ provider = 'openai', baseUrl, apiKey, model, retries = 2 }) {
  const base = String(baseUrl).replace(/\/+$/, '');

  async function streamChat({ messages, tools, signal, onDelta, onThought }) {
    const isAnthropic = provider === 'anthropic';
    let url;
    let body;
    if (isAnthropic) {
      const { system, messages: translated } = anthropicTranslateMessages(messages);
      url = base.endsWith('/messages') ? base : `${base}/messages`;
      body = {
        model,
        max_tokens: 8192,
        stream: true,
        messages: translated,
      };
      if (system) body.system = system;
      const t = anthropicTranslateTools(tools);
      if (t) body.tools = t;
    } else {
      url = `${base}/chat/completions`;
      body = { model, messages, stream: true, stream_options: { include_usage: true } };
      if (tools?.length) body.tools = tools;
    }

    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    };
    if (isAnthropic) {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    }

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });
        if ([429, 502, 503, 504].includes(response.status) && attempt < retries) {
          await response.body?.cancel().catch(() => {});
          await sleep(2 ** attempt * 500);
          continue;
        }
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new Error(`Provider HTTP ${response.status}: ${text.slice(0, 500)}`);
        }
        const ct = response.headers.get('content-type') ?? '';
        let result;
        if (ct.includes('text/event-stream')) {
          result = isAnthropic
            ? await anthropicStream(response, { onDelta, onThought })
            : await parseSSEStream(response.body, { onDelta, onThought });
        } else {
          const json = await response.json();
          if (isAnthropic) {
            result = anthropicFromJson(json, { onDelta, onThought });
          } else {
            result = openaiFromJson(json, { onDelta, onThought });
          }
        }
        if (!result.usage) {
          result.usage = {
            prompt_tokens: estimateMessagesTokens(messages),
            completion_tokens: estimateTokens(
              result.content + result.reasoning + JSON.stringify(result.toolCalls)
            ),
          };
          result.usage.total_tokens =
            result.usage.prompt_tokens + result.usage.completion_tokens;
        }
        return result;
      } catch (err) {
        // Abort/timeout signals are terminal control-flow, not transient
        // provider failures. Retrying them would burn the very wall-clock
        // budget the signal was created to enforce.
        if (err?.name === 'AbortError' || err?.name === 'TimeoutError' || signal?.aborted) throw err;
        lastError = err;
        if (attempt < retries) {
          await sleep(2 ** attempt * 500);
          continue;
        }
      }
    }
    throw lastError;
  }

  function openaiFromJson(json, { onDelta, onThought }) {
    const choice = json.choices?.[0] ?? {};
    const msg = choice.message ?? {};
    const reasoning = msg.reasoning_content ?? msg.reasoning ?? '';
    const content = msg.content ?? '';
    if (reasoning) onThought?.(reasoning);
    if (content) onDelta?.(content);
    const toolCalls = (msg.tool_calls ?? []).map((tc, i) => ({
      id: tc.id ?? `call_${i}`,
      type: 'function',
      function: {
        name: tc.function?.name ?? '',
        arguments:
          typeof tc.function?.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc.function?.arguments ?? {}),
      },
    }));
    const usage = json.usage
      ? {
          prompt_tokens: json.usage.prompt_tokens ?? 0,
          completion_tokens: json.usage.completion_tokens ?? 0,
          total_tokens: json.usage.total_tokens ?? 0,
        }
      : null;
    return {
      content,
      reasoning,
      toolCalls,
      usage,
      finishReason: choice.finish_reason ?? 'stop',
    };
  }

  function anthropicFromJson(json, { onDelta, onThought }) {
    let content = '';
    let reasoning = '';
    const toolCalls = [];
    for (const block of json.content ?? []) {
      if (block.type === 'thinking') reasoning += block.thinking ?? '';
      else if (block.type === 'text') content += block.text ?? '';
      else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id ?? `call_${toolCalls.length}`,
          type: 'function',
          function: {
            name: block.name ?? '',
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }
    if (reasoning) onThought?.(reasoning);
    if (content) onDelta?.(content);
    const usage = json.usage
      ? {
          prompt_tokens: json.usage.input_tokens ?? 0,
          completion_tokens: json.usage.output_tokens ?? 0,
          total_tokens:
            (json.usage.input_tokens ?? 0) + (json.usage.output_tokens ?? 0),
        }
      : null;
    return { content, reasoning, toolCalls, usage, finishReason: json.stop_reason ?? 'end_turn' };
  }

  return { streamChat, model, provider };
}
