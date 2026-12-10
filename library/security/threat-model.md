# threat model — what the empire defends against

2026-12-10. ordered by realistic impact.

## adversaries

1. **hostile web content** — pages children fetch contain prompt injection
   aimed at the agent. highest probability, fleet fetches constantly.
2. **hostile repos** — cloned projects can ship `.clik-agent.json`,
   `clik-agent.tools.json`, AGENTS.md with attacker intent.
3. **lan/internet attackers** — router binds 0.0.0.0; wispbyte is fully public.
4. **upstream providers** — see everything sent to them (privacy not security).

## assets

- LLM quota/lanes (abuse = cost/availability loss)
- prompts + file contents + transcripts (confidentiality)
- host machine integrity (children run full shell)
- cloud credentials (metadata endpoints)

## trust boundaries

| boundary | enforcement |
|----------|-------------|
| internet -> routers | source-IP drop pre-auth (local), key auth + logging (all) |
| lan -> routers | static key + rotation support, 4MB body cap |
| web content -> agent | injection scanner + untrusted banner (content labeled data) |
| repo -> agent config | network-trust keys (baseUrl/apiKey/provider) user-global/CLI only |
| agent -> internal net | ssrf guard (web_fetch) + bash metadata block + lan egress scan |
| agent -> cloud metadata | hard block both tools, no override |
| disk -> transcripts | AES-256-GCM at rest |
