import { createServer } from 'node:http';

export function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

export function contentDelta(content, model = 'test-model') {
  return sseChunk({
    id: 'chatcmpl-1',
    model,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  });
}

export function reasoningDelta(content) {
  return sseChunk({
    id: 'chatcmpl-1',
    choices: [{ index: 0, delta: { reasoning_content: content }, finish_reason: null }],
  });
}

export function toolCallsDelta(toolCalls) {
  return sseChunk({
    id: 'chatcmpl-1',
    choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }],
  });
}

export function finishChunk(reason = 'stop') {
  return sseChunk({
    id: 'chatcmpl-1',
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  });
}

export function usageChunk(prompt = 10, completion = 5) {
  return sseChunk({
    id: 'chatcmpl-1',
    choices: [],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    },
  });
}

export function doneChunk() {
  return 'data: [DONE]\n\n';
}

export function sseResponse(chunks) {
  return { type: 'sse', chunks: [...chunks, doneChunk()] };
}

export function jsonResponse({ content = '', toolCalls = null, usage = null }) {
  const message = { role: 'assistant', content };
  if (toolCalls) message.tool_calls = toolCalls;
  return {
    type: 'json',
    body: {
      id: 'chatcmpl-1',
      choices: [{ index: 0, message, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
      usage: usage ?? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  };
}

export function textTurn(text, { reasoning } = {}) {
  const chunks = [];
  if (reasoning) chunks.push(reasoningDelta(reasoning));
  chunks.push(contentDelta(text), finishChunk('stop'), usageChunk());
  return sseResponse(chunks);
}

export function toolTurn(name, args, { id = 'call_1', content = '' } = {}) {
  return sseResponse([
    ...(content ? [contentDelta(content)] : []),
    toolCallsDelta([
      {
        index: 0,
        id,
        function: { name, arguments: JSON.stringify(args) },
      },
    ]),
    finishChunk('tool_calls'),
    usageChunk(),
  ]);
}

export function createMockServer(script = []) {
  const requests = [];
  let callIndex = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        /* ignore */
      }
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: parsed,
      });
      const step = script[Math.min(callIndex, script.length - 1)] ?? textTurn('done');
      callIndex++;
      const respond = () => {
        if (step.type === 'sse') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(step.chunks.join(''));
        } else if (step.type === 'json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(step.body));
        } else if (step.type === 'error') {
          res.writeHead(step.status ?? 500, { 'content-type': 'text/plain' });
          res.end(step.body ?? 'error');
        }
      };
      if (step.delayMs) setTimeout(respond, step.delayMs);
      else respond();
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      resolvePromise({
        server,
        requests,
        url: `http://127.0.0.1:${server.address().port}/v1`,
        port: server.address().port,
        close: () => new Promise((r) => server.close(r)),
        getCallCount: () => callIndex,
      });
    });
  });
}
