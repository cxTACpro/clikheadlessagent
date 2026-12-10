
## boardd — frontier workforce daemon
`node bin/clik-boardd.mjs <repoRoot>...` watches `board/tasks/*.md`,
spawns headless workers with declared `lane:` + `preset:` yaml head,
writes `board/done/<name>.report.md`, appends STATE.md. max 3 concurrent.
