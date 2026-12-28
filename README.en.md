# PaseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**One instruction, many machines in parallel.** PaseoTerm is a multi-device console on Cloudflare: connect PCs, servers, a NAS, or a phone into one web UI, dispatch a cloud agent from group chat, or use the web terminal, files, service forwarding, and monitoring directly. UI languages: Simplified/Traditional Chinese, English, Japanese, Korean, French, German, Russian.

## Capabilities

- **Group-chat agent**: target `@device` / `@group` / `@all`; the cloud agent decomposes, fans out per device, and summarizes. Bring your own OpenAI-compatible endpoint/model; permission modes, approvals, and hard blocks included.
- **Terminal**: multi-device web terminals with command hints, shortcuts, and stable tab numbers; termBot assists beside the terminal with file, service, shortcut, and scheduled-task tools for that device.
- **Files**: multi-device tree, preview/edit, cross-device transfer, copy/cut/paste shortcuts, transfer records, desktop notifications.
- **Service forwarding**: open web services on devices via subpath, service subdomain, or preview-hash entrances, public or private.
- **Operations**: monitoring and alerts, scheduled tasks (auto-fallback to a working channel), run audit, config backup.

## Triple channel

One device can combine Paseo, Kettu, and SSH; priority P>K>S, one channel per run, timeouts never re-run, presence shown as P/K/S. All three channels offer the same capabilities (terminal/files/service forwarding); they differ only in how you connect and the network prerequisites.

| Channel | Connect | Network prerequisite |
| --- | --- | --- |
| Paseo | Paste pairing link | Relay traversal; works behind NAT |
| Kettu | Run `kettu pair -y`, paste link immediately (~5 min) | Relay traversal; works behind NAT; official relay needs the same account signed in on the platform |
| SSH | Host, port, user, password/key | Direct; service forwarding needs the service port publicly reachable |

## Architecture

```text
Browser/PWA → Cloudflare Worker + Durable Object (cloud agent) → Paseo / Kettu / SSH → devices
                                          └→ D1 (devices, sessions, records)
```

## Deploy

Two parts: the **Worker is the platform** (API, agent, tunnels, frontend); **Pages is the front door** (main domain + preview-hash entrances). Worker-only works, without the hash entrance.

1. Cloudflare account; locally Python 3 (+requests) and Node.js 22+.
2. Deploy Worker: `CF_ACCOUNT_ID='<id>' CF_API_TOKEN='<token>' python3 deploy/deploy.py` (creates D1, generates login token/key files, uploads, self-checks; back those files up).
3. Deploy the Pages front door bound to the Worker; set the main domain in system settings.
4. Open the console, log in with the generated token, configure a model endpoint, add devices.

See in-console help and the [agent manual](skills/mesh-platform/SKILL.md) for details.

## License

[AGPL-3.0](LICENSE)
