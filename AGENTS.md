# Development Rules

## Current Product Baseline

- The product is **Clio**, a self-hosted personal assistant. M1–M4 are live in production: conversation engine and tools, long-term memory and shared goals, unified web SPA with multi-account admin, per-account assistant persona with one-time onboarding, background scheduled jobs, device-token auth with an aggregated event stream, account-level read-only GitHub repository access, the Flutter Android client with its assistant panel (models, tasks, persona and raw memory editing), and full-duplex interruptible voice.
- `src/main-thread/` is the current server. It is built on the official published packages `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` (`1.6.0` in `package.json`).
- `docs/adr/` (`0001–0039`) and `docs/GLOSSARY.md` are authoritative for requirements and terminology. `docs/private-vps-deployment.md` records deployment, backup and rollback procedure. `.scratch/` holds review drafts, not approved specs.
- The Pi checkout (`../pi`) is a read-only reference. Never import from it, from a local checkout, or from an absolute path; use official published packages.
- Hard production constraint: the VPS has 1.6 GB RAM. No local voice models or heavy transcoding on it, and each account's background jobs may add less than 20 MB.
- Do not delete legacy files without the user's approval of an explicit deletion plan.

## Layout

| Path | Responsibility |
| --- | --- |
| `src/main-thread/` | Current server: HTTP/SSE/WS, shared auth and admin, sessions and Pi integration, proactive jobs, memory, goals, assistant persona, attachments and outputs, search and sandbox, realtime voice |
| `web/app/` | React 19 + Vite + TypeScript SPA (`/`, `/goals`, `/tasks`, `/memory`, `/admin`, `/persona`) |
| `web/main-chat/` | Server-rendered login pages; SPA build output lands in `dist/` |
| `clients/android/` | Flutter Android client with a minimal Kotlin bridge; `/panel/:threadId` assistant panel and `/memory-doc` raw memory editor |
| `deploy/` | Deployment templates for the production host |

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate.
- No `any` unless absolutely necessary.
- No runtime checks of values whose types TypeScript already guarantees. Validate only at decided trust boundaries: HTTP bodies, headers and uploaded bytes.
- Inline single-line helpers that have only one call site.
- Use only erasable TypeScript syntax (Node strip-only mode): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`.
- No inline imports (`await import()`, `import("...")`); top-level imports only.

## Commands

Run from the repository root.

- `npm run format` applies Biome fixes.
- `npm run check` runs Biome with zero warnings, plus `tsc --noEmit` for server and web.
- `npm run build:web` builds the SPA into `web/main-chat/dist/`. The production VPS does not install build dependencies.
- `CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm test` runs `node --test --test-concurrency=1 test/*.test.ts`. Browser tests skip without `CHROMIUM_BIN`. If a run hangs on an existing timing flake, re-run by test file.
- `npm run start:main` runs the current server locally.

## Legacy M0 Prototype (Not the Product)

These files still exist and run, but they describe the old prototype, not the current product. Do not treat them as requirements, migration or compatibility obligations, or design evidence.

- `src/server.ts`, `src/state/`, `web/app.js`, `web/index.html`; `npm start` runs this prototype.
- The gateway binds loopback only; a non-loopback `HOST` needs `ASSISTANT_ALLOW_REMOTE=1`, and it has no authentication.
- State lives in SQLite (`node:sqlite`); events are not persisted; the snapshot is the source of truth for a page.
- The scripted assistant is deterministic; time and delays come from injected `Clock`/`Scheduler`.
- The web shell is plain HTML/CSS/JS with no frontend framework and no build step.
- Runtime data belongs in `~/.pi/assistant` (or `ASSISTANT_DATA_DIR`), never in the repository.

## Production Redlines

- Never commit or log `pi/auth.json`, `pi/models.json`, `pi/github.json`, `admin.db`, `model-policy.json`, `/etc/personal-assistant/*.env`, or `web-auth.db`.
- Follow the release SOP in `docs/private-vps-deployment.md`: confirm both account queues idle, stop services, re-check, back up both accounts and verify `sha256`, atomically swap `/opt/personal-assistant/current`, start services, verify liveness and an anonymous `401`. Do not send test messages in production sessions.
- The workspace holds uncommitted work from concurrent sessions. Never run `git checkout .`, `git reset --hard`, or `git clean -fd`.

## Issue Tracker

Issues and specs are local markdown under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`. The legacy M0/M1 tickets are not an active backlog.

## Domain Docs

Glossaries are per context; see `GLOSSARY-MAP.md` and `docs/agents/domain.md`.

## Git

- Commit only files you changed in this session.
- Stage explicit paths; never `git add -A` or `git add .`.
- Never commit runtime data, databases, uploads or secrets.
- Do not commit unless the user asks.