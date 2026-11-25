# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

Apply the current design baseline stated in `AGENTS.md`. Superseded specs, diagrams, mocks, and prototype behavior do not define the new product.

## Before exploring, read these

- **`GLOSSARY-MAP.md`** at the repo root: it points at one `GLOSSARY.md` per context. Read each one relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in.
- **Context ADRs**: a context's ADRs live next to its glossary (for example `docs/adr/`).

If any of these files don't exist, proceed silently. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill creates them lazily when terms or decisions actually get resolved.

## File structure

Multi-context repo (presence of `GLOSSARY-MAP.md` at the root):

```
/
├── GLOSSARY-MAP.md
├── docs/
│   ├── GLOSSARY.md
│   ├── agents/
│   └── adr/                           ← context-specific decisions
├── src/
├── test/
└── .scratch/
```

A context is defined by its `GLOSSARY.md`, not by its parent directory.

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in that context's `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_
