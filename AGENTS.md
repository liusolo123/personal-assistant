# Development Rules

## Current Design Baseline

- The personal assistant is designed from official Pi and decisions explicitly confirmed in the current design round after restoring Pi to its upstream version. Read `docs/adr/` and `docs/GLOSSARY.md` for those decisions and terms. `.scratch/conversation-threads/spec.md` is a review draft, not an approved implementation.
- The old prototype, M0/M1 specs and tickets, architecture diagram, and visual mock are superseded, even if a legacy file says `ready-for-agent`. Do not treat them as requirements, migration or compatibility obligations, or design evidence. Existing code and tests describe the old prototype, not the new product. Do not carry forward features that the current round has not confirmed.
- Treat the Pi checkout as a read-only reference. If integrating Pi, use official published packages, not imports from `../pi`, a local checkout, or an absolute path. Do not inherit dependency versions from the superseded plans.
- Do not delete legacy files without the user's approval of an explicit deletion plan.

## Conversational Style

- Keep answers short and concise.
- No emojis in commits, issues, PR comments, or code.
- Technical prose only; be direct.
- Answer the question first before making edits or running commands.
- Explain non-trivial designs as: problem, concrete example or short trace, then solution.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate.
- No `any` unless absolutely necessary.
- No runtime checks of values whose types TypeScript already guarantees. Validate only at decided trust boundaries: HTTP bodies, headers and uploaded bytes.
- Inline single-line helpers that have only one call site.
- Use only erasable TypeScript syntax (Node strip-only mode): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`.
- No inline imports (`await import()`, `import("...")`); top-level imports only.

## Existing Prototype Architecture (Not the Current Design)

- The gateway binds loopback only. A non-loopback `HOST` needs `ASSISTANT_ALLOW_REMOTE=1`; M0 has no authentication.
- The HTTP/SSE interface is the only test seam. Tests start a gateway on a temporary data directory and assert responses, event order and state after a restart.
- State lives in SQLite (`node:sqlite`); events are not persisted. The snapshot is the source of truth for a page.
- The scripted assistant is deterministic. Time and delays come from injected `Clock`/`Scheduler`; tests set the delays to zero.
- The web shell is plain HTML/CSS/JS under `web/`; no frontend framework and no build step.
- Runtime data belongs in `~/.pi/assistant` (or `ASSISTANT_DATA_DIR`), never in the repository.

## Existing Prototype Commands

- `npm test` runs `node --test`; browser tests skip without `CHROMIUM_BIN`.
- `npm run check` runs Biome and `tsc --noEmit`.
- `npm run format` applies Biome fixes.
- There is no build step.

## Issue Tracker

Issues and specs are local markdown under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`. The legacy M0/M1 tickets are not an active backlog.

## Domain Docs

Glossaries are per context; see `GLOSSARY-MAP.md` and `docs/agents/domain.md`.

## Git

- Commit only files you changed in this session.
- Stage explicit paths; never `git add -A` or `git add .`.
- Never commit runtime data, databases, uploads or secrets.
- Do not commit unless the user asks.
