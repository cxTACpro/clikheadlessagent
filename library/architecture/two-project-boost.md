# two-project boost architecture (2026-12-10)
targets: (1) victory/recomp emulator RE  (2) olevel tutor commercial app

## core insight
both projects bottleneck on the SAME resource: ordered expert attention.
victory needs: trace analysis -> hypothesis -> patch -> measure -> repeat.
olevel needs: content generation -> review -> integration -> verify -> repeat.
both loops parallelize across INDEPENDENT units (traces/questions) and
serialize at INTEGRATION. clik backend already owns every primitive needed:
fleet spawn matrix + honesty contracts + lanes + salvage. what is missing
is the ROUTING-OF-ATTENTION layer: a permanent board daemon that turns
lanes+presets into a standing workforce.

## architecture: 3 standing layers

### L0 — lane-tier mapping (exists, use deliberately)
  re-deep      trace/disasm long-context analysis     (deepseek 1M ctx)
  power-auto   patches, integration, heavy lifting
  subq/qwen3.6 content drafting, code sketches        (fast measured)
  companion    soak/banter — keeps lanes warm, not work
  freepool     bulk low-stakes generation (markscheme drafts)
RULE: every task type has a declared lane. no task runs power-auto when
subq suffices — quota is the scarce resource, not time.

### L1 — fleet roles per project

recomp pipeline — FRONTIER EXPLORATION not linear loop (correction 2026-12-10):
  project state: correctness campaign at measurement ceiling, zero-diff
  milestone hit, next = production splice harness. many ways to proceed
  SIMULTANEOUSLY: splice harness / batchcrash class / jitlong noise /
  opcode coverage tail (1.2%) / mem-helper paths / hook fidelity.
  => architecture must be frontier-parallel, not single-file pipeline.

  frontier ledger: board/frontier.md — one line per open branch with
    {branch, evidence-state, blocking-measurement, last-probe-result}
  probe workers    each chews ONE divergence class or failing candidate
                   batch — scanverify output + trace bytes in prompt   re-deep
  lifter patchers  opcode-family fixes — INDEPENDENT by construction,
                   massively parallel (vex families, cvt, maskmov...)  power-auto
  splice builder   the serial milestone: progressive substitution
                   harness + verified_match.txt registry               power-auto
  measurer         LOCAL python — never LLM. scanverify/svdet already
                   exist; workers propose, machine measures, ledger
                   records. LLM never claims — only proposes/hypothesizes.
  invariant: every frontier branch must end in MEASURED evidence or be
  killed. measurement is cheap+local; attention is expensive — spend it
  only where measurement cannot decide.

olevel pipeline (content-factory machine):
  miner     extract qp/ms structure per paper unit                     subq
  drafter   tutor explanations + practice per question                 freepool
  critic    factual/exam-style review                                  qwen3.6
  integrator validate_bundle + merge                                   power-auto
  loop invariant: parallel per-subject/per-paper; serialize only at merge.

### L2 — board daemon (the missing piece)
one tiny node daemon (clik-boardd.mjs):
  watches board/tasks/*.md in each project repo
  task file format: { role, lane, preset, input-paths, output-contract }
  daemon spawns clik-agent headless with declared preset+lane
  writes board/done/<task>.report.md + appends STATE.md line
  MAX 3 concurrent workers (600MB cap respected), queue depth unlimited
  retries once on lane failure with escalated lane (subq -> power-auto)

## why this boosts progress greatly
  1. attention routing: right model for right task = 3-5x effective
     throughput on free quota vs power-auto-everything
  2. loop never idles: boardd works tasks while user sleeps/codes
  3. evidence contracts kill rework: critic stage blocks the #1 time
     sink (speculative patches / wrong-content integration)
  4. salvage+encryption already built: crashed workers leave recoverable
     transcripts — no lost analysis

## what does NOT exist yet (build order)
  1. boardd daemon (~150 lines, biggest single win)
  2. victory tracer preset specialization (emulator-re-specialist exists,
     needs trace-format knowledge injected per-task)
  3. olevel presets: miner/drafter/critic/integrator
  4. STATE.md append contract in agent prompts
