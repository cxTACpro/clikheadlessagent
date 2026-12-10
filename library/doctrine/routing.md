# doctrine: model routing + catalog

2026-12-09/10.

## catalog laws

1. visible catalog = clearly-good models only. small/easy models hidden but
   STILL ROUTABLE when explicitly named. `?all=1` exposes everything.
2. hidden != dead: routing validates against the FULL catalog always.
3. meta-routers banned inbound (403 doctrine_blocked):
   `openrouter/free`, `openrouter/auto`, any `*auto*` except `power-auto`.
   reason: hidden substitution — caller cannot know what answered.
   evidence: openrouter/free resolved randomly to nemotron-3-nano-omni
   (2026-12-10 probe).
4. vendor `*auto*` spam purged from catalog except first-class `power-auto`.
5. discovery auto-imports new lane models; the purge regexes apply at
   assembly time so cache contents cannot leak them.

## power-auto ladder

- candidates ordered by quality, but latency-tiered: measured-fast (<8s
  best rung) outrank measured-slow. live msEma per model reshuffles tiers
  in minutes; daily ping measurements are the floor.
- vision ladder = ONLY evidence-verified vision models. text models in a
  vision cascade are dead weight (they burned 14-36s upstream quota per
  attempt before failing).
- reasoning models: max_tokens floor 300 enforced at serve entries — small
  budgets get eaten by reasoning_content and return empty content disguised
  as success (verified: lightning max_tokens=20 -> void, floored -> "56").
