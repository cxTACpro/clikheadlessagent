# doctrine: honesty (non-negotiable)

2026-12-09/10 — carved from fleet failures.

## the laws

1. **never pretend success.** empty payload, nonzero exit, loop death, kill —
   all surface as failure with explicit error. a smoothed-over failure is
   worse than no result: it poisons the orchestrator's decisions.
2. **no hidden substitution.** unknown model names fail fast (404). only
   `power-auto` may route automatically — its ladder is visible, measured,
   documented. meta-routers (`openrouter/free`, vendor `*auto*`) are BANNED
   even when upstreams happily serve them: they hide which model answered.
3. **partial work is salvaged, never invented.** a child that dies mid-task
   yields its transcript + exact resume command. a child that dies before
   starting is declared dead — nothing is fabricated in its place.
4. **errors carry truth upstream.** 401/403/407/429/402/5xx fall through
   lanes; they are never repackaged as success or generic failure.
5. **measure or say unmeasured.** latency, correctness, cost claims come
   from probes with dates. opinion is labeled opinion.

## enforcement points

- fleet.mjs: honest aggregation, `recovered` provenance, original_error kept
- spawn-tools: salvage transcripts, dir-diff for hard kills
- failover/index.mjs: doctrine_blocked 403, fast-404 unknown models
