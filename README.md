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
| M0 host contract | Verified against OpenCode v2.4.3 (`docs/m0-contract.md`); cold-start baseline not measured yet |
| M1 core, ledger, simulator | Done: graph engine, fingerprints, `runWhen`, caps, crash-safe ledger, CLI simulator |
| M2 adapter, agents, tools | Adapter and agents written; `guild_graph` and `guild_report` registered; live v2 diamond check still pending |
| M3 plan/execute, quest, skills | Quest cue hook and the `interview`, `to-graph`, `handoff` skills written; `/plan` and `/execute` still pending |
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
`guild_report`, plus a prompt hook that expands the quest cue. It also
registers the Guildmaster, Scout and Construct agents itself through the
agent editor (v2 has no agent markdown directory); commands such as `/plan`
and `/execute` are command templates under `commands`.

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
