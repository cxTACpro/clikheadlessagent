// lane-probe.mjs — measure per-lane tok/s + context ceiling through the router.
// usage: node bin/lane-probe.mjs lane1 lane2 ...
// context probe: sends input near a size cap until upstream rejects — caps
// chosen to stay cheap (32k then 96k tokens; free lanes rarely exceed 128k).
const KEY = 'clik-local-key-9f31ab';
const BASE = 'http://127.0.0.1:47615/v1/chat/completions';

const SPEED_PROMPT = 'Count from 1 to 40 separated by spaces. Output only the numbers.';
const fillerTok = (n) => 'x '.repeat(n); // ~1 token each

async function probe(model, messages, maxTokens = 220, timeoutMs = 120000) {
  const t0 = Date.now();
  try {
    const r = await fetch(BASE, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens, stream: false }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Date.now() - t0;
    if (!r.ok) {
      const txt = (await r.text()).slice(0, 200);
      return { ok: false, ms, status: r.status, err: txt };
    }
    const j = await r.json();
    const content = j.choices?.[0]?.message?.content ?? '';
    const usage = j.usage ?? {};
    return { ok: true, ms, status: r.status, chars: content.length,
             outTok: usage.completion_tokens ?? Math.ceil(content.length / 4),
             inTok: usage.prompt_tokens ?? null, servedModel: j.model };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, status: 0, err: String(e).slice(0, 120) };
  }
}

for (const lane of process.argv.slice(2)) {
  const row = { lane };
  // 1) speed probe — real tokens measured
  const s = await probe(lane, [{ role: 'user', content: SPEED_PROMPT }]);
  if (s.ok) {
    row.tokPerSec = +(s.outTok / (s.ms / 1000)).toFixed(1);
    row.speedMs = s.ms;
    row.servedModel = s.servedModel;
  } else {
    row.speed = `FAIL ${s.status} ${s.err?.slice(0, 60)}`;
  }
  // 2) context probe — 32k then 96k input tokens (only if speed ok)
  if (s.ok) {
    for (const cap of [32000, 96000]) {
      const c = await probe(lane, [{ role: 'user', content: fillerTok(cap) + '\nReply OK' }], 8, 90000);
      row[`ctx_${cap / 1000}k`] = c.ok ? 'ok' : `FAIL ${c.status} ${(c.err || '').slice(0, 60)}`;
      if (!c.ok) break;
    }
  }
  console.log(JSON.stringify(row));
}
