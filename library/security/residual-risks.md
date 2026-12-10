# residual risks — accepted, eyes open

2026-12-10. these are conscious tradeoffs, not forgotten holes.

1. **static LAN key** — rotation path exists, not enforced. rotate via
   router-keys.json when convenient.
2. **bash egress heuristic** — catches direct literals only. obfuscated
   indirection (base64, variable assembly, python/node one-liners) bypasses.
   true fix = sandboxed egress (windows firewall per-process), not built.
3. **transcript encryption vs malware-as-user** — key sits beside data.
   defeats offline reads/backups/sync leaks, not live compromise.
4. **prompt injection residue** — scanner is heuristic; banner discipline is
   the real defense. a novel phrasing can pass. stable mode strips web tools
   from local tasks = structural mitigation.
5. **upstream privacy** — anything sent to free lanes is visible to upstream
   infrastructure (zen/kilo/openrouter/google/nvidia proxies). NO SECRETS
   IN PROMPTS, ever. vision: data-uri images leave local control entirely.
6. **self-update channel** — wispbyte pulls index.mjs over plain HTTP with
   static key. MITM could inject code. accepted for free tier; fix = sign
   builds or https tunnel, not built.
7. **full-auto children = user shell power** — no sandbox. blast radius is
   the user account. design decision, documented.
8. **remote lanes plain HTTP** — o2a-vm/wispbyte traffic interceptable,
   content low-value (llm noise).
