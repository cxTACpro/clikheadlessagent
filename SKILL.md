
## boardd — frontier workforce daemon
`node bin/clik-boardd.mjs <repoRoot>...` watches `board/tasks/*.md`,
spawns headless workers with declared `lane:` + `preset:` yaml head,
writes `board/done/<name>.report.md`, appends STATE.md. max 3 concurrent.

## boardd control surface + model selection
CONTROL: drop `<name>.cmd` in `board/control/`:
  `status`              writes board/control/status.report (live workers/queue)
  `terminate:<task>`    kills running worker by task name — devin-stop analog
MODEL SELECTION: `lane:` in task yaml head — any failover catalog name
(subq-savant-1.4-free, power-auto, re-deep...). `escalate:` = retry lane.
workers spawn windows-hidden since v5.
