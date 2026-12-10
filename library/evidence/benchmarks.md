# model benchmarks — evidence not opinion

2026-12-10 fast-tier probe (math correctness + latency):

| model | correct | latency | note |
|-------|---------|---------|------|
| subq-savant-1.4-free | yes | ~2048ms | rank justified |
| deepseek-v4.1-flash-free | yes | ~3001ms | rank justified |
| tinsel-alpha-free | yes | ~11421ms | verbose, correctly lower |
| nemotron-3.5-lightning-free | n/a | — | reasoning eats budget; floor 300 fixed |

live msEma examples (2026-12-10): lightning 1226ms, deepseek 1845ms,
subq-savant 1264ms.

vision (2026-12-10):
- google/gemma-4-31b-it:free — real vision, kilo, quota-flaky
- nvidia/nemotron-3.5-super-vl:free — real vision, verified 200 through
  router 09:57 UTC
- ALL zen-named vision — dead upstream, do not re-add to vision ladders

meta-router evidence: openrouter/free resolved randomly to
nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free (2026-12-10 probe) —
the hidden-substitution crime doctrine exists to prevent.
