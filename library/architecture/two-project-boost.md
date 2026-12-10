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

victory-RE pipeline (evidence-loop machine):
  tracer    reads newest trace/hooklog, extracts byte-level anomalies  re-deep
  analyst   root-cause hypotheses, ranked by evidence fit              re-deep
  patcher   implements ONE ranked hypothesis                           power-auto
  critic    adversarial review: reject speculation without byte proof  qwen3.6
  loop invariant: never patch without trace evidence; never theorize
  after measurement exists. (mirrors CONTROL.bat doctrine)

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
