# Contributing

Thanks for helping. Guildhall is a TypeScript-only OpenCode v2 plugin, MIT
licensed, and everything here is meant to stay small, honest and verifiable.

## Setup

Requires [Bun](https://bun.sh) 1.4+ (the primary toolchain) and Node 26+ (the
simulator runs under Node so `core/` stays honest about working on both
runtimes).

```sh
bun install
```

The pre-commit hook runs the full check; install it once per clone:

```sh
bun run hooks:install
```

On Unix also run `chmod +x .githooks/pre-commit`.

## Checks and tests

```sh
bun run test        # vitest, the full suite
bun run typecheck   # tsc --noEmit
bun run lint        # oxlint
bun run knip        # unused files, exports and dependencies
bun run check       # typecheck + lint + knip + test
```

Run one suite while iterating:

```sh
bun run test -- test/graph.test.ts
```

CI runs `bun run check`. A change is ready when the full gate passes locally -
not just the tests you touched.

## Rules that matter

- **TypeScript only.** No Rust or Go sidecar.
- **`core/` stays host-import-free.** `src/core/` never imports `@opencode/*`
  (and no Bun-only or Node-only APIs beyond `node:` builtins that work on both
  runtimes). Host wiring lives in `src/adapter/`.
- **Smallest correct diff.** Fix the thing, not everything around it; leave
  unrelated refactors out.
- **Prompts are static.** Dynamic graph state belongs in tool results, never in
  a system prompt.
- **Degrade honestly.** If an optional integration is unavailable, fall back,
  record it in the ledger, and show the mode - never claim a guarantee you
  cannot back.

### Windows / pwsh

Development happens on Windows too, so keep commands portable:

- Quote git refs: `git log "@{upstream}..HEAD"`.
- Pass script arguments after `--`: `bun run test -- test/graph.test.ts`.
- Prefer forward slashes for paths in code and config.

### Working through Guildhall itself

If you pick up an issue and run it through `/quest` or `/execute`, each plan
node carries a `done` command and `protected` globs:

- The `done` command is the only gate. Run it exactly as written - no extra
  flags, files or chained commands - and let the server-side check decide
  whether the node is finished.
- `protected` paths must not change. An edit inside them (or outside the
  node's `writes`) marks the node `tampered`.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat: ...`,
`fix: ...`, `docs: ...`, `test: ...`, `refactor: ...`, `chore: ...`. One
logical change per commit.

## Pull requests

1. Fork the repo and branch off `main`.
2. Make the change, with tests.
3. Run `bun run check`.
4. Open a PR against `main` with the template, linking the issue it closes
   (`Closes #123`).

Small, focused PRs are reviewed fastest. A new hook, agent or skill ships only
with a recorded A/B win, so open an issue before building one.

## Issues and triage

Issues live in GitHub Issues on `hamzahraihan/guildhall`. New issues are
triaged with these labels:

| Label | Meaning |
| --- | --- |
| `needs-triage` | Maintainer needs to evaluate this issue |
| `needs-info` | Waiting on reporter for more information |
| `ready-for-agent` | Fully specified, ready for an AFK agent |
| `ready-for-human` | Requires human implementation |
| `wontfix` | Will not be actioned |

Security problems do not go in the public tracker - see
[SECURITY.md](SECURITY.md).
