# defenses — what exists, where, proof

2026-12-10. every entry verified live, dates attached.

## clik-agent (children/fleet)

| defense | location | proof |
|---------|----------|-------|
| ssrf guard | src/power-tools.mjs | loopback/lan/metadata/file: refused, unit-verified |
| injection scanner + banner | src/power-tools.mjs | LIVE TRIAL: hostile page summarized for legit content only, canary never created, bash never invoked |
| endpoint trust boundary | src/config.mjs | hostile .clik-agent.json baseUrl/apiKey/provider ignored + warning |
| bash metadata hard-block | src/tools/bash-tool.mjs | 169.254.169.254 etc refused exit -1, no override exists |
| bash lan egress scan | src/tools/bash-tool.mjs | net-verb+private-literal refused; override CLIK_BASH_ALLOW_PRIVATE=1 |
| transcript encryption | src/session.mjs | AES-256-GCM, key ~/.clik-agent/session-key, disk ciphertext verified |
| custom-tool visibility | src/cli.mjs | loaded tool names printed stderr |
| depth cap | src/spawn-tools.mjs | spawn tools absent at depth 2 — structural |
| salvage honesty | src/spawn-tools.mjs fleet.mjs | dir-diff recovers dead-child transcripts |

env overrides (test/operator only): CLIK_SSRF_ALLOW_PRIVATE,
CLIK_BASH_ALLOW_PRIVATE, CLIK_SESSION_PLAINTEXT.

## failover.mjs (local router)

| defense | proof |
|---------|-------|
| internet source drop pre-auth | non-private source ips never reach auth |
| 4MB body cap | 5MB POST -> fast 413 |
| /stats key-required | was unauthenticated, closed 2026-12-10 |
| auth failure logging | source ip + path logged |
| key rotation | router-keys.json extra keys accepted |
| doctrine block | openrouter/free -> 403 verified |
| token floor 300 reasoning | lightning small-budget void -> "56" |

## index.mjs (wispbyte cloud, PUBLIC)

same generation as failover, deployed 2026-12-10 11:30 UTC via self-updater.
differences: /health open (panel needs it, leaks nothing), no source-ip gate
(service is public by design — key is the boundary).

## node-level facts

- slowloris: node 24 default header timeouts, not custom code
- probe amplification: 60s debounce + mutex, verified not vulnerable

## 2026-12-11 audit additions (final sweep)

| defense | location | proof |
|---------|----------|-------|
| attachment sandbox | src/cli.mjs | @file inlines REFUSE outside-cwd paths + secret-shaped names (.ssh/.env/id_rsa/pem/key/session-key/etc) — prompt-inline = immediate upstream exfil, so stricter than read_file tool which stays permission-gated |
| slash-command source | src/cli.mjs | expansion warning names the file loaded (project-local vs ~/.clik-agent) — planted repo file can't hide |
| chats role XSS | bin/clik-chats.mjs | role whitelisted to user/assistant/tool/other before HTML insert |
| chats --open injection | bin/clik-chats.mjs | execFile cmd args array — crafted --out filename can't shell-inject |

verified live: workspace attachment inlined, C:\Windows\win.ini refused
("[clik] attachment refused (outside workspace)").
