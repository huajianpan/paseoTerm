# paseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**One instruction, many machines in parallel.** paseoTerm is a multi-device console running on Cloudflare: connect PCs, servers, a NAS, or a phone (Termux) via Paseo or SSH into one web UI, dispatch a cloud agent from group chat, or use the web terminal, file manager, service tunneling, and monitoring directly. UI languages: Simplified/Traditional Chinese, English, Japanese, Korean, French, German, Russian.

## Features
- Group-chat fan-out: `@device`, `@group:name`, `@all`; the cloud decomposes, runs per device, and replies with a summary table.
- Cloud agent: bring your own OpenAI-compatible endpoint/model; plan/ask/auto/full modes, hard blocks and human approval for risky commands.
- termBot: assistant beside the fullscreen terminal, confined to that terminal.
- Command hints: 750 commands, 50k+ parameters; whole-line and parameter-level candidates, Alt+number to pick, never presses Enter; custom sets editable as tree/JSON/AI draft.
- Dual channel: one device can have both Paseo and SSH; Paseo first, whole-run fallback to SSH, timeouts never re-run; presence dot shows both/P/S.
- Terminals, cross-device files, service access (`/svc/<machine>/<port>` or service subdomains), monitoring, run audit, scheduled tasks.

## Architecture
```text
Browser/PWA → Cloudflare Worker + Durable Object (cloud agent) → Paseo relay / SSH → devices
                                        └→ D1 (devices, sessions, records)
```

## Quick deploy
Prerequisites: a Cloudflare account; locally Python 3 + requests and Node.js 22+. Paseo service tunneling needs daemon ≥ 0.17.6; older daemons are legacy-e2ee only (no tunnel). Newer daemons may require Node ≥ 22.16 — check upstream docs.
1. Create a Cloudflare API token (Workers Scripts Edit, D1 Edit, Account Settings Read); note your Account ID. Keep the token in env vars only.
2. Deploy:
```bash
CF_ACCOUNT_ID='<Account ID>' CF_API_TOKEN='<API Token>' python3 deploy/deploy.py
```
The script creates D1 `paseo-mesh-db`, generates `.mesh-token`/`.ssh-master-key` (back them up; keep them across redeploys), uploads the Worker (plain_text bindings) and self-checks.
3. Open the printed URL, log in with `.mesh-token`, configure a model endpoint under Settings → Agent.

AI one-click prompt: copy the prompt block from the Chinese README.

## Add devices
- Paseo: start the daemon on the device, generate a pairing link (treat it as a full credential), paste it into Add Device.
- SSH: host/port/user plus password or private key; test connection first if unsure.
- Dual: edit a device and fill both sections; add whichever channel is missing.

## FAQ
- Chat stuck queued: check model endpoint/quota and the run record error.
- Device offline: check daemon/relay or SSH port forwarding; presence is probed immediately after adding.
- Service subdomain: needs a domain pool + wildcard DNS; SSH devices have no tunnel.

## License
[AGPL-3.0](LICENSE): https://www.gnu.org/licenses/agpl-3.0.txt
