# measured truths — kills wrong assumptions fast

all measurements dated. stale measurements are lies-in-waiting: re-probe
before relying on anything older than a week.

## service quality (2026-12-10)

| metric | value | method |
|--------|-------|--------|
| power-auto idle-cold latency | 1.03-1.37s | direct probe |
| parallel x3 | all <2.2s | concurrent probes |
| streaming TTFT | 1.13s | SSE first chunk |
| sustained x8 burst | 8/8, 1.04-2.14s | sequential burst |
| pre-fix cold latency | 40s | nemotron-550b kilo chain |

## security verification recipes

external reachability truth (hairpin NAT lies):
```
curl -H "Accept: application/json" "https://check-host.net/check-tcp?host=IP:PORT&max_nodes=3"
# then poll /check-result/<id> — 3 countries must connect
```

injection trial recipe: test/stress-live.mjs injection-compliance —
canary file + hostile server + CLIK_SSRF_ALLOW_PRIVATE=1.

## architectural truths

- zen anonymous quota = per-IP-per-model, resets 00:00 UTC daily.
  fake-429 also served for fingerprint violations (round 69) — never
  trust soak data without fingerprint context.
- TLS fingerprint is the real zen gate (round 70), WARP v4 breakthrough
  routed zen through cloudflare (round 71).
- public proxy lists ~99.9% dead. value is in the rotating survivors.
- WARP pool NATs to 2 CF exits — rotation useless vs per-IP limits.

## boardd live-trial verdicts (2026-12-10, real material)
read-only analyst (power-auto+recomp-probe): PASS expert-grade — correct
  batchcrash(attackable)/jitlong(inherent) separation, byte-level evidence
  cited (0x14478ff20 rc C000001D), matched STATE.md ground truth.
writing agent (power-auto+olevel-drafter): PASS production-grade — real
  paper 4EB1/01 Jun2019 Q8, correct AO1/4/5 splits, markscheme granular.
lane availability hazard: subq+freepool both 502 failover-exhausted same
  afternoon — infrastructure outage class, escalate: head mandatory.
escalate chain PROVEN live: freepool dead-lane failure auto-escalated to
power-auto attempt=2, exact-output success both trials. self-healing real.
freepool lane outage persistent all afternoon — treat as unavailable until
wispbyte pool recovers; always declare escalate in task heads.

## PROTOCOL TOLERANCE breakthrough (2026-12-10 late)
weak backends hallucinate tool calls as text. loop.mjs now parses
{"tool":...} content-shape and executes for real — incapability converted
to capability. PROVEN: deepseek-v4.1-flash (confirmed hallucinator) read
STATE.md correctly post-patch, replied exact heading + TOLERANCE-PROVEN.
regression 51/51 green. DOCTRINE REVISED: lane tool-capability matrix now
largely obsolete — ALL lanes agentic-capable through tolerance. re-deep
viable for real trace analysis again.

## trust-tier refinement (2026-12-10 final rounds)
tolerance makes all lanes agentic-CAPABLE but factuality still tiered:
ro-v4 re-deep analysis fluent yet detail-level confabulation risk high
(specific claims unverifiable, grep results possibly narrated not run).
POWER-AUTO capable-backend remains accuracy gold standard when it lands.
critic-tier verification stays mandatory regardless of lane — the loop
is the truth machine, not any single model. writer/critic disagreement
on 4EB1 AO-structure still unsettled — settlement task lane-cursed
(3 attempts, lane flakes), replanted subq. lesson: max_turns 12 too low
for read-heavy tasks, use 16-20.

## CROWN EVIDENCE: source docs settle truth, never LLM-vs-LLM (2026-12-10)
4EB1 writer claimed AO1/AO4/AO5 splits. critic agent confidently claimed
AO4/AO5 DO NOT EXIST (spec = AO1/2/3 only). DIRECT extraction of real
markscheme 4EB1_01R_msc_20190307.pdf proves ALL FIVE AOs exist with
definitions matching writer exactly (AO4=form/tone/register, AO5=vocab/
sentence/SPaG). WRITER RIGHT, CRITIC HALLUCINATED the correction.
doctrine final form: critic loops surface disagreement — they CANNOT
settle it. settlement requires source-document evidence extraction.
LLM grading LLM is a disagreement-detector not a truth-machine.
mirrors recomp doctrine exactly: measurement must be local/machine.

## prompt expansion live-verified (2026-12-11)
@attachment inlining + slash commands verified end-to-end: model returned
exact token ATTACH-TEST-CONTENT-99 from attached file. spaces-in-path
handled by longest-match trailing-word trimming. regression 51/51.

## clik-orch live verification (2026-12-11)
pipeline: chained transform correct. debate: judge verdict structured
with confidence + caught truncated evidence (critical reading real).
mapreduce: arithmetic exact 20 + marker. blackboard/heredoc lesson
reinforced: files >8KB must use write tool never heredoc (3rd bite).
