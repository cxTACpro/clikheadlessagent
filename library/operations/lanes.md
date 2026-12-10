# lanes — inventory truths

2026-12-10 state. lanes die and rot — verify before trusting.

## active lane set

`occli, o2a, o2a-b, o2a-c, o2a-vm, kilo, wispbyte` (boot log order).

## measured truths

- **kilo = openrouter backend.** free tier = openrouter shared quota,
  per-ip. heavy fleet use burns the same pool as vision. (evidence: 429
  bodies exposed openrouter structure 2026-12-10)
- **zen vision = dead upstream.** 422/400/502 across all lanes for image
  payloads regardless of format. not fixable at router layer. vision lives
  on kilo only.
- **zen text = alive**, per-model rotating quota windows. race catches
  openings automatically.
- **wispbyte often beats direct zen** (oracle fresh buckets vs home
  pre-burned) — measured round 82.
- **cold path**: power-auto first-hit ~1-1.4s warm-fleet, up to 40s if
  flagship-first static rank (fixed: latency-tiered candidates).
- blockrun capacity-limited: 503s mean full, not broken.

## quota burn hazards

- vision attempts that fail cost 14-36s upstream quota EACH before honest
  error. spamming image requests through a dead ladder = torching quota.
- client disconnects destroy in-flight upstream requests (round 35) —
  but see round 39: req "close" != disconnect, use socket-level.
