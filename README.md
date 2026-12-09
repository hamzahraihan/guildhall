# Guildhall

A TypeScript-only OpenCode v2 plugin that plans work as a dependency graph (DAG),
runs nodes in parallel through the host's native background `subagent` tool,
verifies each node deterministically, and keeps an append-only ledger so a run
survives a dead session.

Full specification: [`docs/spec.md`](docs/spec.md). Host contract:
[`docs/m0-contract.md`](docs/m0-contract.md). Decisions: [`docs/adr/`](docs/adr).
Vocabulary: [`GLOSSARY.md`](GLOSSARY.md).

## Status

| Milestone | State |
| --- | --- |
| M0 host contract | Verified against OpenCode v2.4.3 (`docs/m0-contract.md`); cold-start delta 1,092/3,000 measured and CI-gated |
| M1 core, ledger, simulator | Done: graph engine, fingerprints, `runWhen`, caps, crash-safe ledger, CLI simulator |
| M2 adapter, agents, tools | Done: tools and agents registered; live v2 diamond check passed (issue #1) |
| M3 plan/execute, quest, skills | `/plan` and `/execute` registered and demoed live (issue #5); quest cue hook written, quest end to end pending (#6) |
| M4-M6 | Not started |

## Layout

```
src/core/     graph engine, ledger, fingerprints, briefs, tiers, cue, ports, scheduler
src/adapter/  OpenCode v2 plugin entry, tools, agent definitions, quest hook
src/sim/      CLI simulator that runs a plan without model calls
skills/       interview, to-graph, handoff
test/         vitest suites
docs/         spec, host contract, ADRs
```

`core/` never imports `@opencode/*`: host wiring stays in `adapter/`.

## Develop

Requires [Bun](https://bun.sh) 1.4+ (the primary toolchain) and Node 26+ (the simulator runs under Node so `core/` stays honest about working on both runtimes).

```sh
bun install
bun run test        # vitest
bun run typecheck   # tsc --noEmit
bun run lint        # oxlint
bun run knip        # unused files, exports and dependencies
bun run check       # typecheck + lint + knip + test
bun run build       # tsc -p tsconfig.build.json
```

Simulate a plan (no model calls):

```sh
npm run sim -- path/to/plan.md [--isolated] [--fail ids] [--fail-once ids] \
  [--kill-at N] [--resume] [--snapshot-every N] [--dir runDir]
```

## Configure in OpenCode

The plugin registers two tools, `guild_graph` (next/status/brief) and
`guild_report`, a prompt hook that expands the quest cue, and the `/plan`
and `/execute` commands. It also
registers the Guildmaster, Scout and Construct agents itself through the
agent editor (v2 has no agent markdown directory).

### `/plan` and `/execute`

- `/plan <name> <request>` interviews, writes `.guild/plans/<name>.md` with
  one validated `guild-graph` block, warns on the default `writes: **`, and
  shows every `done` command for review. It does not execute.
- `/execute <name>` loads that plan and drives it with
  `guild_graph`/`guild_report` (passing `plan: "<name>"`) until every node
  is terminal, then summarizes the outcome. An invalid plan stops with the
  parser's issue list.

`/plan` works in any primary session that can edit; `/execute` is meant to
run as the Guildmaster.

### `guildhall.jsonc`

Guildhall reads its own config file: project `.opencode/guildhall.jsonc`
wins over global `~/.config/opencode/guildhall.jsonc`, which wins over
built-in defaults. Values set in `opencode.json` plugin options override
the file. Keys: `tiers` (model fallback chains per tier), `shell`, `cue`,
`caps` (`maxNodes`, `maxAttempts`, `maxTokens`), `doneAllowlist`, `agents`
(`cartographer`, `arbiter` toggles), `paths` (`plansDir`, `runsDir`),
`ledger.snapshotEvery`, and `integrations` (`sandbox`, `workspace`:
`auto`, `off`, or a provider name). Unknown keys warn; invalid values fail
plugin load with the file and key named. See `docs/spec.md` section 9.
