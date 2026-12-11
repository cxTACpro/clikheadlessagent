export function createEmitter({
  format = 'text',
  verbose = false,
  sessionId,
  stdout = process.stdout,
  stderr = process.stderr,
}) {
  function emit(type, payload) {
    if (format === 'stream-json') {
      // standard-compat fields (claude-code/amp conventions): consumers grep
      // is_error and subtype without knowing our internal field names
      const extra = {};
      if (type === 'tool_result') extra.is_error = !payload.ok;
      if (type === 'final_result') {
        extra.subtype =
          payload.exit_reason === 'completed' ? 'success' : 'error';
      }
      stdout.write(
        JSON.stringify({
          type,
          timestamp: new Date().toISOString(),
          session_id: sessionId,
          ...payload,
          ...extra,
        }) + '\n'
      );
      return;
    }
    if (format === 'json') {
      if (type === 'final_result') {
        stdout.write(JSON.stringify(payload) + '\n');
      }
      return;
    }
    if (verbose) {
      if (type === 'tool_call') {
        stderr.write(
          `[tool_call] ${payload.name}(${JSON.stringify(payload.arguments)}) permission=${payload.permission}\n`
        );
      } else if (type === 'tool_result') {
        stderr.write(
          `[tool_result] ${payload.name} ok=${payload.ok}${payload.error ? ` error=${payload.error}` : ''} (${payload.duration_ms}ms)\n`
        );
      } else if (type === 'compaction') {
        stderr.write(
          `[compaction] ${payload.before_tokens} -> ${payload.after_tokens} tokens, dropped ${payload.dropped_messages} messages\n`
        );
      }
    }
    if (type === 'final_result') {
      if (payload.result) {
        stdout.write(payload.result + '\n');
      } else if (payload.error || payload.exit_reason !== 'completed') {
        stderr.write(
          `[${payload.exit_reason}] ${payload.error ?? 'no result'}\n`
        );
      }
    }
  }

  return {
    init: (payload) => emit('init', payload),
    thought: (payload) => emit('thought', payload),
    toolCall: (payload) => emit('tool_call', payload),
    toolResult: (payload) => emit('tool_result', payload),
    assistantDelta: (payload) => emit('assistant_delta', payload),
    compaction: (payload) => emit('compaction', payload),
    finalResult: (payload) => emit('final_result', payload),
  };
}
