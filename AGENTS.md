# clik-agent — agent entry point

BEFORE ANY WORK: read `library/INDEX.md` — the curated knowledge base.
doctrine, threat model, defenses, deployment mechanics, debugging traps,
measured truths. everything there is scar tissue; ignoring it means
re-bleeding.

## fast facts

- tests: `npm test` (node --test). 51/51 green as of 2026-12-10.
- entry point bin/clik-agent.mjs — src/cli.mjs is a library, spawning it
  directly exits 0 doing nothing.
- fleet runner: `node fleet.mjs tasks.json` -> fleet-report.json
- stress battery: `node test/stress-live.mjs`
- never patch regexes through bash heredocs — write .py files instead
  (see library/operations/debugging.md)

## when you change anything

- security-relevant change -> update library/security/ same commit
- new measured fact -> library/evidence/
- new trap discovered -> library/operations/debugging.md
- doctrine violation you had to enforce -> library/doctrine/
unupdated library = forgotten library = repeat the failure.
