# deployment — how code reaches production

## wispbyte (cloud lane, 78.154.103.19)

self-updating reverse-pull design:
1. canonical file: `C:\Users\Tahseen Rizzler\wispbyte-deploy\index.mjs`
2. update-server.mjs (home :2222) serves it behind x-update-key
3. wispbyte self-updater pulls every 10min + 20s after boot, compares,
   writes + exits, container restarts
4. NO manual upload needed — edit canonical, commit, done within 10min

verification recipe:
```
curl http://78.154.103.19:13185/stats     # 401 = new gen, 200 = pre-hardening
tail ~/clik/update-server.log             # "pull from 78.154.103.19" lines
```

gotchas (2026-12-10):
- home public ip is dynamic-ish — UPDATE_URL baked as 27.147.201.32.
  if pulls stop, check `curl https://api.ipify.org` vs baked value.
- local test of public ip is HAIRPIN NAT — proves nothing. use
  check-host.net for truth (3-country verification recipe in evidence/).
- deployed build rewriting itself shows as "modified Nm ago" in panel —
  that is the updater, not an intruder.

## local failover stack

clikd (rust) supervises all lanes: port-check + respawn. failover.mjs edits
need manual process kill -> clikd respawns with new code ~15-20s.
syntax check BEFORE killing anything: `node --check failover.mjs`.
probes during respawn window fail-closed — correct, clients retry.

## clik-agent

repo: github.com/cxTACpro/clikheadlessagent branch newworld.
git identity per-commit: `-c user.name=cxTACpro -c user.email=cxTACpro@users.noreply.github.com`
(global config intentionally never set).

## wispbyte harness architecture (2026-12-10)

two-file split: index.mjs = thin harness (updater + loader, rarely changes),
core.dat = obfuscated brain (javascript-obfuscator + deflate + base64).

why: hosting panel/shared infrastructure can browse files — monolith exposed
vm keys, relay endpoints, routing intel in plaintext. harness shows nothing;
core.dat yields no keys/ips/endpoints to casual reading (spot-verified:
clik-vm-k3y, VM_KEY, 68.233.99.210, workers.dev all invisible in payload).

maintenance flow:
1. edit core.src.mjs (brain) or harness.template — NEVER the deployed copies
2. `node build.mjs` in wispbyte-deploy -> writes core.dat + index.mjs
3. update-server (home :2222) serves both; remote self-migrates within 10min

boot chain: harness inflates core.dat -> data-url import -> brain runs.
missing/corrupt core = 503 stub keeps port alive + retry loop.
ANY file change = write + exit, container restarts clean.

honest security note: obfuscation is deterrent-grade not encryption —
a determined reader with node knowledge can inflate+deobfuscate. it defeats
panel browsing, copy-paste theft, and casual inspection. that is the bar on
free shared hosting. real secrecy = keep keys in env only (future hardening).

## updater lineage trap (2026-12-10, cost: one failed migration)

every updater generation validates the incoming file with a MARKER check.
monolith-era required the literal string "x_cliklite". first harness build
lacked it — monolith pulled every 10min, marker check failed, silently
discarded. symptom: correct-url pulls in update-server log but zero change
on remote, no core.dat pulls ever.

laws:
1. EVERY future artifact must carry the lineage marker string "x_cliklite"
   in plaintext — even if meaningless to the new generation.
2. when designing N+1 updaters, the acceptance check of generation N is
   part of the deploy contract. changing it = breaking the chain.
3. diagnosis recipe: pulls in log + no remote change = marker/validation
   rejection on the remote side, not network failure.
