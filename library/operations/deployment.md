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
