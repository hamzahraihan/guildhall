# Guildhall

**A guild of AI workers for OpenCode v2: plan as a graph, run in parallel, verify everything, keep the ledger.**

[![npm](https://img.shields.io/npm/v/@hamzahraihan/guildhall)](https://www.npmjs.com/package/@hamzahraihan/guildhall)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![CI](https://github.com/hamzahraihan/guildhall/actions/workflows/ci.yml/badge.svg)](https://github.com/hamzahraihan/guildhall/actions/workflows/ci.yml)

Most agent setups answer one prompt with one model. Guildhall runs a crew:
it turns a request into a dependency graph (a DAG), hands each ready node to a
background subagent in parallel, checks each result against a real command, and
writes everything to an append-only ledger. Kill the session mid-run and the run
is still there - resumable, with its history intact.

```
            request
               │
               ▼
   ┌─────────────────────────┐
   │ plan as a DAG           │  scout reads the repo
   └────────────┬────────────┘
                ▼
   ┌─────────────────────────┐
   │ dispatch ready nodes    │  construct / journeyman /
   │ in parallel             │  artificer workers
   └────────────┬────────────┘
                ▼
   ┌─────────────────────────┐
   │ verify each node        │  worker says "done"?
   │ with its `done` command │  the gate decides, not the worker
   └────────────┬────────────┘
                ▼
   ┌─────────────────────────┐
   │ append to the ledger    │──▶ survives a dead session
   └────────────┬────────────┘
                ▼
        summary.json + evidence report
```

## Why it's different

- **The worker never grades its own homework.** A node is done only when its `done` command passes server-side, inside the done policy (allowlist, sandbox capabilities, quest flag) - and flagged nodes (high risk, no `done` command, no sandbox) additionally need an independent Arbiter review.
- **Crash-safe by construction.** An append-only ledger plus a run lease:
  resume exactly where the last session died.
- **Parallel where it is safe.** Write-set scheduling serializes only
  overlapping writes; inside a git repo every write node gets its own worktree
  and branch, and an `integrate` node merges them deterministically.
- **Honest degradation.** Without a sandbox or workspace integration it says
  so in `graph status` and records it in the ledger - it never claims a
  guarantee it cannot back.
- **A core with no host dependency.** `core/` imports zero `@opencode/*`, so
  the whole engine also runs in the CLI simulator with no model calls.
- **Budget-aware model chains.** Model fallback chains per tier and per agent,
  with token ceilings per run and per node.

## Meet the guild

| Agent | Trade |
| --- | --- |
| Guildmaster | Primary. Interviews, plans the graph, dispatches nodes, reconciles reports. |
| Scout | Read-only recon over local code and external docs. |
| Construct | Single-node worker: smallest correct diff, then the `done` gate. |
| Journeyman | General-purpose worker across the guild trades (the `craft` method). |
| Artificer | UI/UX lane: interfaces, layouts, interaction design. |
| Chronicler | Read-only vision lane for images and UI screenshots. |
| Arbiter | Independent reviewer for flagged nodes: approve or reject. |
| Cartographer | `/plan` specialist (on by default; disable with `agents.cartographer: false`). |

## Quick start

Install the published plugin:

```sh
opencode plugin add @hamzahraihan/guildhall
```

or add it to `plugins` in `opencode.jsonc` (project or global):

```jsonc
{
  "plugins": ["@hamzahraihan/guildhall"]
}
```

The bundled installer CLI does the same and checks the setup (`install` is its default command):

```sh
bunx @hamzahraihan/guildhall install   # register the plugin
bunx @hamzahraihan/guildhall doctor    # check host version, registration, config, preset
```

Start your first Run - `/quest` plans and executes in one go:

```
/quest add retry logic to the flaky checkout test
```

or plan and run it as separate steps:

```
/plan checkout-retry add retry logic to the flaky checkout test
/execute checkout-retry
```

Browse presets with `/preset` (the sidebar Preset row is the same picker):
`/preset` lists them, `/preset <name>` applies one live.

Requires OpenCode >= 2.4.3; the plugin refuses to load on older hosts.
Optional integrations are never required: agentbox (sandbox) and Antakarsa (worktrees) are detected at startup, and Gauntlet runs offline against the ledger and run summary.

## Reference

Topic index: [`docs/index.md`](docs/index.md).
Full specification: [`docs/spec.md`](docs/spec.md). Host contract:
[`docs/m0-contract.md`](docs/m0-contract.md). Decisions: [`docs/adr/`](docs/adr).
Vocabulary: [`GLOSSARY.md`](GLOSSARY.md).

## Layout

```
src/core/     graph engine, ledger, fingerprints, briefs, tiers, cue, ports, scheduler
src/adapter/  OpenCode v2 plugin entry, tools, agent definitions, quest hook
src/sim/      CLI simulator that runs a plan without model calls
skills/       interview, to-graph, handoff, tdd, verify, debug, craft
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

`bun run hooks:install` points git at `.githooks/`, so `pre-commit` runs `bun run check` (bypass once with `git commit --no-verify`); on Unix run `chmod +x .githooks/pre-commit`.

Simulate a plan (no model calls):

```sh
npm run sim -- path/to/plan.md [--isolated] [--fail ids] [--fail-once ids] \
  [--kill-at N] [--resume] [--snapshot-every N] [--dir runDir]
```

## Configure in OpenCode

The plugin registers the `guild_graph` (next/status/brief) and
`guild_report` tools (plus `guild_task` when the host wires a session
spawner), a prompt hook that expands the quest cue, and the `/plan`,
`/execute`, `/stop`, `/stop-all`, `/quest`, `/preset`, `/help` and `/status`
commands. It also
registers the Guildmaster, Scout and Construct agents itself through the
agent editor (v2 has no agent markdown directory), and defines the
specialist subagents in the same registry: Journeyman (general-purpose
worker guided by the `craft` skill, broad edit/shell access, `subagent`
denied), Artificer (UI/UX lane, edit-scoped within a node's write set,
`subagent` denied) and Chronicler (read-only vision lane for images and UI
screenshots, `subagent` denied; its model is chosen with the per-agent
`agents.chronicler.model` pin).

While Guildhall is active the host's built-in `general` agent is removed from
the agent registry (falling back to a trailing catch-all deny rule when the
host editor lacks remove), and any `subagent` call targeting `general` is
refused. The `general` id is reserved in Guildhall config: `agents.general`
cannot be defined. Guildmaster plans and dispatches (it denies edit and shell
by design), and the Journeyman subagent handles general-purpose subagent work
including edits and shell commands. While Guildhall is active it also selects
`guildmaster` as the host's default agent whenever Guildmaster is enabled,
overriding the host default; the host's built-in `build`, `plan` and `explore`
agents remain available.

### Install

The package is published on npm as `@hamzahraihan/guildhall`. Register it
with the bundled installer CLI (no global install needed):

```sh
bunx @hamzahraihan/guildhall install   # default command: register the plugin
bunx @hamzahraihan/guildhall doctor    # check host version, registration, config, preset
bunx @hamzahraihan/guildhall uninstall # remove the plugin entry
```

`install` edits your OpenCode config in place, preserving comments and
formatting: it appends `@hamzahraihan/guildhall` to the `plugins` array (or
creates the key), is idempotent, and never overwrites `guildhall.jsonc` - it
creates it with the chosen preset selector only when missing. When the
config cannot be edited safely it prints the exact snippet to add by hand
and exits non-zero. `doctor` reports the host version when discoverable,
plugin registration, `guildhall.jsonc` validity and the active preset.
`uninstall` removes the entry and keeps `guildhall.jsonc` unless `--purge`.

Flags: `--project` targets the project config instead of the global one;
`--preset <name>` picks the preset written into a newly created
`guildhall.jsonc`; `--dry-run` prints what would change and writes nothing;
`--yes` applies changes without asking; `--version` and `-h`/`--help` print
the CLI version or usage.

`guildhall.jsonc` lives at `~/.config/opencode/guildhall.jsonc` globally
(Windows: `C:\Users\<you>\.config\opencode\guildhall.jsonc`; WSL/Linux:
`/home/<you>/.config/opencode/guildhall.jsonc`) or at
`.opencode/guildhall.jsonc` in a project.

Or install it with the OpenCode CLI:

```sh
opencode plugin add @hamzahraihan/guildhall
```

or add it to `plugins` in your OpenCode config (`opencode.jsonc` at your
project root, or the global config):

```jsonc
{
  "plugins": ["@hamzahraihan/guildhall"]
}
```

A bare package name stays on the version it installed; append a version,
tag or range (`@hamzahraihan/guildhall@latest`, `@^1.3.0`) to let OpenCode
update it automatically, or run `opencode plugin update`.

To override config from the entry itself, use the object form - plugin
options win over `guildhall.jsonc`, which wins over defaults:

```jsonc
{
  "plugins": [
    { "package": "@hamzahraihan/guildhall", "options": { "cue": "quest" } }
  ]
}
```

Options (`GuildhallOptions`): `runId`, `planPath`, `sandboxed`, `quest`,
`cue`, `isolated`, `agentPollMs`, `homeDir`, `notifications`,
`fallbackDebugPath`. Most projects need none of them.

For local development, point the package at a checkout instead (build
first with `bun install && bun run build`):

```jsonc
{
  "plugins": ["C:/path/to/guildhall"]
}
```

Requires OpenCode >= 2.4.3; the plugin refuses to load on older hosts.
Optional integrations (agentbox, Antakarsa) are detected at startup and
are never required.

### `/plan` and `/execute`

- `/plan <name> <request>` interviews brainstorming-style: it classifies the
  request, asks one question at a time through the question tool with the
  recommended option first, and gets your approval of the design before
  writing `.guild/plans/<name>.md` with one validated `guild-graph` block. It
  self-reviews the plan, warns on the default `writes: **`, and shows every
  `done` command for review. It does not execute.
- `/execute <name>` loads that plan and drives it with
  `guild_graph`/`guild_report` (passing `plan: "<name>"`) until every node
  is terminal, then summarizes the outcome. An invalid plan stops with the
  parser's issue list.

`/plan` works in any primary session that can edit; `/execute` is meant to
run as the Guildmaster.

### `/preset`

`/preset` manages the named presets (the `presets` map plus the active
`preset` selector) without a restart:

```
/preset                 list presets: the active one marked, with source and description
/preset <name>          switch to that preset (applies live)
/preset show <name>     show one preset: merged effective config plus a per-agent chain view
/preset validate        validate the preset map and every model pin
/preset export <name>   print a pasteable JSONC snippet for sharing or forking
```

- `/preset` lists the configured presets with the active one marked, each
  preset's `source` (`built-in` or `user`) and its `description` when one is
  declared. The command is always registered: the built-in `default` preset
  always exists, so there is always something to list and switch to.
- `/preset <name>` switches to that preset. A switch persists the top-level
  `preset` selector to the global `~/.config/opencode/guildhall.jsonc`
  (created at plugin setup with `{"preset": "default"}` when missing, then
  rewritten by each switch) through the same read-modify-write path as the
  sidebar agent toggles (only the selector changes; like a toggle write,
  JSONC comments in the file are lost on the first switch). The project
  `.opencode/guildhall.jsonc` is still read and still overrides global, so a
  project `preset` selector shadows the written value. The 2s config poll
  then applies it live - holder refresh plus `agent.reload()` - with no
  restart, and the sidebar's Preset row shows the active name. A guarded
  toast reports success or failure; the command never throws, and an
  unknown preset leaves the file untouched.
- `/preset show <name>` prints the merged effective config for that preset
  (its `extends` ancestors folded in, root first) together with the
  per-agent chain view: each agent's head pin, its fallback entries and the
  variant each entry resolves to (entry, agent-level or inherited from the
  head). It is the quickest way to see what a preset actually changes.
- `/preset validate` checks the whole preset map without starting a run:
  unknown active name, an `extends` naming an undefined preset, `extends`
  cycles, invalid entries, and model pins whose variant is not in the host
  model catalog (the same `model.list()` catalog the adapter uses to
  resolve unsupported variants). It reports nothing when everything is
  sound.
- `/preset export <name>` prints one preset as a standalone JSONC snippet -
  a comment header (name, source, `extends` chain) over a `presets` object
  holding the folded body - so you can share it or paste it back to fork it
  under a new name.
- The sidebar Preset row is the same picker in the TUI: click it to expand
  the preset list and choose one. Once open, the arrow keys move the
  selection, Enter switches and Escape closes, where the host renderer
  delivers keyboard input to the widget; a host without that degrades to the
  mouse-only picker and just cycles to the next preset on each click.
  Selecting one takes the same persist-and-reload path as
  `/preset <name>`.
- Example galleries live in the `preset galleries` section of
  `guildhall.example.jsonc` at the repo root: copyable presets that use
  `description`, `extends`, per-agent model chains and variants. They are
  not auto-discovered - copy the file to a `guildhall.jsonc` path to use
  them.

### `/help` and `/status`

Both read the live registries, so their output cannot drift from what the
plugin actually registers:

- `/help` lists every command (`/plan`, `/execute`, `/stop`, `/stop-all`,
  `/preset`, `/quest`, `/help`, `/status`), every registered tool
  (`guild_graph`, `guild_report`, and `guild_task` when it is available) and
  every `guildhall.jsonc` key, each with a one-line purpose. Command and
  config-key lines come from `COMMAND_HELP`/`CONFIG_KEY_HELP`
  (`src/core/help.ts`); tool lines come from the adapter's live tool
  descriptors, so a newly registered tool appears without a doc edit.
- `/status` prints one truthful snapshot: the active run (id and state from
  the ledger, or `none`), the active preset and whether it is `built-in` or
  a file, the loaded `guildhall.jsonc` files (or none), the integration
  modes (sandbox/workspace) with any degraded ones named, and the plugin
  version. The installer CLI's `doctor` evaluates the same checks
  (`src/core/status.ts`), so the two surfaces agree.

**First run.** When no `guildhall.jsonc` existed before the plugin created
one, `/help` and `/status` end with a one-line onboarding hint
(`ONBOARDING_HINT_LINE`), and setup shows it once as a toast on hosts that
expose a toast surface. An existing config file suppresses it.

### Quest mode

A prompt starting with the cue word (`quest` by default, configurable via
`cue` in `guildhall.jsonc`) or an explicit `/quest <request>` runs the whole
loop in one session: scout, write a plan of at most 12 nodes, dispatch within
the configured caps, verify, and end with an evidence report. Quest runs
refuse non-allowlisted `done` commands outright (the refusal is recorded on
the run itself, so it holds for workers in child sessions too). A node idle
for 10 minutes is nudged through the ledger (`nudge_sent`, at most 2); a node
still stalled after that fails with reason `timeout`, and quest stops and
asks. Ambiguous requests stop and ask before planning.

### External triggers (file inbox)

External deliveries can start a quest without a prompt in a session.
Intake is disabled by default (`triggers.enabled: false`). When enabled,
an operator-owned forwarder (webhook receiver, cron job, or issue poller)
drops one signed JSON envelope per delivery into
`<workspace>/.guild/triggers/inbox/`; `pollTriggerInbox`
(`src/adapter/plugin.ts:621`) validates it (canonical payload/hash and
timing-safe HMAC-SHA256 in `src/core/trigger.ts:80-124`, token from the
`triggers.tokenEnv` env var, default `GUILDHALL_TRIGGER_TOKEN`) and
launches exactly one quest per delivery, failing closed on bad
signatures or duplicate deliveryIds. There is no inbound HTTP surface in
the host (`src/core/trigger.ts:5-7`), so the file inbox is the transport
and the forwarder stays operator-owned.

### Launch hooks

All five launch hooks from the spec are wired (issue #11): `node:<id>`
expansion (a Guildmaster dispatch becomes a child session bound to its
node), the injection gate (every internal prompt into a live session -
command templates and stall nudges - reserves the session's slot first;
nudges drop when busy, explicit user commands wait briefly then deliver),
the bounded stall nudge above, oversized tool-output truncation (results
over 32 KB shown to a node session are cut to the limit with a pointer;
the full text is saved under the node's `artifacts/`), and a one-line
post-compaction pointer (after the host compacts a session mid-run, its
next prompt gains one line pointing at `guild_graph status` - never graph
state, never the system prompt).

### Bundled skills

The plugin registers seven bundled skills with the host skill domain
(`skills/<name>/SKILL.md`, loaded on demand; from a packaged install the
embedded copies in `src/adapter/skills.ts` are used): `interview`,
`to-graph`, `handoff`, `tdd`, `verify`, `debug` and `craft`. A user skill of the
same name (host registry, `~/.config/opencode/skills` or
`<root>/.opencode/skills`) shadows the bundled copy. Registration is
gated by the per-agent `skills` grants in `guildhall.jsonc`
(core defaults: Guildmaster `interview`/`to-graph`/`handoff`, Construct
`tdd`/`verify`, Journeyman `craft`, Arbiter `verify`, Cartographer
`interview`/`to-graph`; a bundled skill granted to no enabled agent is
not registered).
`debug` is granted to no agent by default — no existing default grants
it — so it stays unregistered until you opt in, e.g.
`"skills": { "construct": ["tdd", "verify", "debug"] }`. Only each
skill's name + description enter cold start; the counter charges all
seven and the total stays within the 3,000-token budget
(`test/coldstart.test.ts`, `test/skills.test.ts`).

### Custom agents and prompt overrides

Any `agents.<id>` whose id is not a built-in defines a custom agent, registered
through the same agent editor as the built-ins. A definition needs a
`description` and a `system` prompt; `mode` (`subagent` by default, or
`primary`/`all`), `model`, `enabled` (default true), `skills` and `permissions`
are optional. The host-default permission base is prepended to your
`permissions` rules (last match wins, so your rules keep their effect):

```jsonc
{
  "agents": {
    "docs-scout": {
      "description": "Docs scout: summarizes documentation, read-only.",
      "system": "You are Docs Scout. Summarize docs only; never edit files.",
      "mode": "subagent",
      "model": "opencode/big-pickle",
      "skills": ["debug"],
      "permissions": [{ "action": "edit", "resource": "*", "effect": "deny" }]
    }
  }
}
```

Built-in agents keep their definitions but accept prompt overrides in the
same section: `prompt` replaces the built-in system prompt entirely (you lose
the built-in instructions, including reporting discipline — replace with care),
and `promptAppend` appends after it:

```jsonc
{
  "agents": {
    "scout": { "promptAppend": "Always cite file paths and line numbers." },
    "construct": { "prompt": "You are Construct. Smallest diff, then guild_report." }
  }
}
```

Skills named in a custom definition register through the same bundled-skills
path as the per-agent `skills` grants (a custom naming no skills grants none;
user skills still shadow bundled ones). Edits, disables (`"enabled": false` —
the agent hides, never unregisters) and re-enables apply live within ~2 s,
like the built-in toggles; skill-grant changes join at the next plugin reload.
A custom agent id can be dispatched directly with `guild_task` (`role` set to
the id); plan roles in a graph stay `scout`/`construct`/`integrate`, and an
unknown `guild_task` role falls back to the construct agent.

### `guildhall.jsonc`

Guildhall reads its own config file: project `.opencode/guildhall.jsonc`
wins over global `~/.config/opencode/guildhall.jsonc`, which wins over
built-in defaults. Values set in `opencode.json` plugin options override
the file. Persisted writes (sidebar agent toggles and `/preset`) always go
to the global `~/.config/opencode/guildhall.jsonc`, which plugin setup
creates with `{"preset": "default"}` when missing (the installer CLI's
`guildhall install` creates the same file with its `--preset <name>`
selector; Windows: `C:\Users\<you>\.config\opencode\guildhall.jsonc`;
WSL/Linux: `/home/<you>/.config/opencode/guildhall.jsonc`); persisted
writes then rewrite it. It is never the project file: the project file is still read
and still overrides global. Like any toggle or preset write, JSONC comments in the
written file are lost on the first rewrite. Keys: `tiers` (model fallback chains per tier), `shell`, `cue`,
`preset`/`presets` (named partial-config profiles with optional
`extends`, each entry optionally carrying a metadata-only `description`;
the built-in `default` is auto-active when nothing is selected;
manage live with `/preset` - list, switch, `show`, `validate`, `export`),
`notifications` (lifecycle toasts, default on),
`caps` (`maxNodes`, `maxAttempts`, `maxTokens`), `doneAllowlist`,
`envPassthrough` (extra env names passed to done commands beyond the
curated toolchain-location allowlist; secret/hook names stay denied —
see `docs/spec.md` section 5 and ADR 0004), `agents`
(`cartographer` (default on), `arbiter` (the default-on reviewer),
`journeyman`, `artificer`, `chronicler` toggles and per-agent
`{enabled, model, variant}` pins (a scalar model pin or a fallback chain — see
"Per-agent model chains" below), plus `{prompt, promptAppend}` prompt overrides on
built-ins and full custom-agent definitions under any other id — see
"Custom agents and prompt overrides" above), `skills` (per-agent skill grants),
`trust` (`minOneShotRate`, `minSamples`; opt-in trust gate, off when unset),
`triggers` (`enabled` (default off), `tokenEnv`, `pollMs`; external trigger
inbox — see "External triggers" above),
`paths` (`plansDir`, `runsDir`), `ledger.snapshotEvery`, `preset` /
`presets` (named config overlays), and `integrations` (`sandbox` (`auto`
default, `on`/`agentbox`, `off`; falls back to off when agentbox is
unavailable), `workspace` (`auto`, `off`, or a provider name)). Unknown
keys warn; invalid values fail plugin load with the file and key named. See
`docs/spec.md` section 9. The pre-rename `agents.designer`/`agents.observer`
keys still work with a deprecation warning: boolean and
`{enabled, model, prompt, promptAppend}` entries map onto
`artificer`/`chronicler` (the new key wins when both are present), while an
entry containing `system` registers as a legacy custom agent under the old id.
The removed `agents.reviewer` key works the same way, mapping onto
`arbiter`.

`guildhall.schema.json` at the repo root is the published JSON Schema for
this file. Point your editor at it with a `$schema` key —

```jsonc
{ "$schema": "./guildhall.schema.json", "cue": "quest" }
```

(in a local checkout, that repo-root path; from an installed package,
point `$schema` at wherever you keep the schema file). `$schema` is
editor-only: Guildhall ignores it (no unknown-key
warning at load), and completion/validation in the editor comes from the
schema. The schema's property keys mirror the core validator exactly — a
test in `test/config.test.ts` asserts parity at every level (`$schema` is
the one intentional schema-only key) — so a config the schema accepts is a
config the validator accepts, and vice versa.

`guildhall.example.jsonc` at the repo root is a commented, copyable example
covering scalar and array agent models, a custom agent, tier chains, presets,
and a `preset galleries` section: several small presets that demonstrate
`description`, `extends`, per-agent model chains and variants. It is
**not** auto-discovered: copy its contents to
`~/.config/opencode/guildhall.jsonc` (global) or
`.opencode/guildhall.jsonc` (project) to use it.

#### The `custom-free` preset (example)

`guildhall.example.jsonc` also carries a `custom-free` preset adapting
oh-my-opencode-slim's `omo-free` preset (the user's local preset) — free-model
fallback chains per agent, as array `agents.<id>.model` values whose first
entry is the registered pin. Slim -> Guildhall mapping:

| oh-my-opencode-slim | Guildhall |
| --- | --- |
| `orchestrator` | `guildmaster` |
| `oracle` | `arbiter` |
| `explorer` | `scout` |
| `designer` | `artificer` |
| `fixer` | `construct` |
| `observer` | `chronicler` |

Slim `{id, variant}` model variants are carried over in per-entry form on
the head model only (see "Model variants" below): the preset assigns each
agent its job variant on its verified head (`opencode/muse-ember-1.1-free`),
and every fallback entry is written as a bare plain string with no
`#variant` suffix. Config resolution gives each bare fallback the head's
variant by inheritance, so the fallbacks dispatch with it too (unsupported
ones are demoted to the nearest lower supported variant, or dropped to the
host default, by the adapter's catalog rewrite); the preset deliberately
uses no agent-level `variant`, since inheritance already covers the
fallbacks and the head form says where the variant comes from.
Slim's `council` agent has no Guildhall equivalent and is omitted, as is
`cartographer` (no slim equivalent, and no head model chosen yet). Slim
`fallback.maxRetries: 6` maps to `caps.maxAttempts: 6`. Slim per-agent
skills are not mapped: Guildhall skill grants stay at their defaults, and
the preset is model-focused only.

To activate it (instructions only — nothing here is auto-discovered):

1. Copy `guildhall.example.jsonc` to `~/.config/opencode/guildhall.jsonc`
   (Windows: `C:\Users\<you>\.config\opencode\guildhall.jsonc`), or to a
   project's `.opencode/guildhall.jsonc`.
2. Set the top-level selector to `"preset": "custom-free"`.
3. Replace the placeholder tier model ids (`provider/free-fallback-model`):
   the file's base `tiers` example (big-pickle / placeholder) still applies
   as tier fallback after each agent chain when the preset is activated
   wholesale.

**The built-in `default` preset.** Independently of this example, Guildhall
ships a built-in `default` preset (`src/core/defaultPresets.ts`): it always
appears in `presets` and in the `/preset` list, and it is active when nothing
else is selected (no `preset` selector and no programmatic override), so a
fresh install starts with free-model chains for every guild agent plus
`caps.maxAttempts: 6`. An explicit selector or override wins. A user-defined
preset of the same name replaces the built-in wholesale: define your own
`default` to override it, or `"default": {}` to neutralize it.

**Per-agent model chains.** `agents.<id>.model` — on a built-in or a custom
agent — accepts a scalar string or a non-empty array of non-empty strings
or `{id, variant?}` entry objects (see "Model variants" below).
A scalar is unchanged behavior: one registered model pin. With an array, the
**first entry is the registered pin** (at registration; the chain head in
`agentModels` for built-ins, or the custom definition's `model` for custom
agents) and the **remaining entries are the per-agent fallback chain**:
tried, in order, on provider failure (429/5xx/timeout/unavailable model)
*before* the tier chain. Dispatch uses one combined chain — the agent chain
first, then the node's tier-chain models, duplicates removed preserving
order — **indexed by the provider-failure count** (0 picks the head; after N
provider failures it picks combined index N). The tier chain's `backoffMs`
passes through unchanged, so `backoffMs[j]` is the delay before the step
*into combined index j+1* (likewise `exhaustedBackoffMs`); exhausting the
combined chain (or `maxAttempts`) fails the node with reason `provider`.
Merging treats the model value as one leaf: a closer scalar replaces an
array wholesale and a closer array replaces a scalar wholesale — across
global/project files and preset overlays alike (arrays are never
concatenated). Invalid shapes (an empty array, a blank or non-string entry,
or a non-string/non-array model) are rejected at load naming
`agents.<id>.model` (in a preset entry, `presets.<name>.agents.<id>.model`,
with `[index]` for a bad array entry); duplicate entries collapse to their
first occurrence. Chain edits apply live via the ~2 s poll below, to
subsequent dispatches only.

#### Model variants

A model may carry a variant — a per-model knob (such as reasoning effort)
that only some models define. There are two written forms, plus a string
shorthand that counts as the per-entry form:

- **Agent-level:** `"agents.<id>.variant"` next to `model`. Note the
  `custom-free` example preset does NOT use this form (see the assignment
  table below): normalization applies an agent-level variant to every
  entry lacking its own, fallbacks included.
- **Per-entry:** a chain entry object `{ "id": "provider/model", "variant": "medium" }`.
- **String suffix:** a plain string entry `"provider/model#low"` — the
  `#suffix` counts as that entry's variant.

```jsonc
{
  "agents": {
    "scout": { "variant": "low", "model": ["opencode/muse-ember-1.1-free", "opencode/deepseek-v4.1-flash-free"] },
    "construct": { "variant": "high", "model": [{ "id": "opencode/muse-ember-1.1-free", "variant": "medium" }, "provider/free-fallback-model#low"] }
  }
}
```

**Precedence: entry > agent-level > inherited head variant.** A per-entry
variant (object form or `#suffix`) wins over the agent-level `variant`; the
agent-level variant applies to every chain entry lacking its own. Then
every later entry still without a variant inherits the **chain head's**
variant (the first resolved entry only; a middle entry's variant is never
propagated, and an empty `#` suffix counts as no variant). Resolution
normalizes each entry to a `"provider/model#variant"` string (the chain
head likewise in `agentModels`), inherits, then dedupes. The dispatch chain
above resolves the scout to
`opencode/muse-ember-1.1-free#low` / `opencode/deepseek-v4.1-flash-free#low`
and the construct to `opencode/muse-ember-1.1-free#medium` /
`provider/free-fallback-model#low` (its own suffix wins). A head with a
variant and bare fallbacks inherits it: `[{ "id": "p/a", "variant": "high" }, "p/b"]`
resolves to `p/a#high` / `p/b#high`. Dedupe runs after inheritance, so
`["p/a#high", "p/a"]` collapses to `["p/a#high"]`. A scalar is a one-element
chain, so nothing is inherited; a head with no variant propagates nothing.
Use per-entry variants when fallbacks need different variants.

**Assign a variant only where the model defines one.** In the `custom-free`
example preset every head is `opencode/muse-ember-1.1-free`, which defines
`minimal`/`low`/`medium`/`high`/`xhigh`/`max` (verified per-model
inventory, variant-host-support scout), so the per-job assignments there
are verified **for the heads only**, expressed with the per-entry
`{id, variant}` form on the first entry. Every fallback entry is written as
a bare plain string with no `#variant` suffix — the fallback models'
variant support is unverified (several define none) — and resolution gives
each of them the head's variant by inheritance; the adapter's catalog
rewrite then demotes an unsupported one to the nearest lower supported
variant, or drops it to the host default. The preset uses no agent-level
`variant` (inheritance already covers the fallbacks, and the head form
states where the variant comes from):

| Agent | Head variant (entry form) | Fallbacks |
| --- | --- | --- |
| `scout` | `low` | written bare, inherit `low` |
| `chronicler` | `low` | written bare, inherit `low` |
| `artificer` | `medium` | written bare, inherit `medium` |
| `cartographer` | — omitted \* | — |
| `construct` | `high` | written bare, inherit `high` |
| `arbiter` | `high` | written bare, inherit `high` |
| `guildmaster` | `high` | written bare, inherit `high` |

\* `cartographer` has no entry (and no head model) in the `custom-free`
preset: no variant, pending a head model — never faked. Where a model
defines no variants, omit the variant for that agent/entry instead of
guessing one.

**Unsupported variants are demoted, then dropped:** the canonical variant
ladder is `minimal < low < medium < high < xhigh < max`. That order is
Guildhall's assumption: the host schema carries no variant ordering
metadata (variant ids are opaque branded strings), so ids off this list
cannot be ranked and fall to the bare ref. The installed host schema's
canonical parser
(`node_modules/@opencode/schema/dist/model.js:18-32`, `Model.Ref.parse`)
splits any non-empty `#variant` into `{providerID, id, variant}`, so a
variant the model does not define is not a config-load error — but at
runtime the host rejects it (`Model "..." has no variants. Omit the
variant.`). Guildhall therefore maintains the host model catalog
(`model.list()`, the same single setup call used for pricing): when the
catalog entry for a configured `provider/model` carries a `variants`
field and the configured variant is not in it (an empty `variants: []`
means the model defines **no** variants), an unsupported `#variant` is
rewritten to the nearest lower supported variant on the ladder (e.g.
`max` -> `xhigh`, or `max` -> `high` when `xhigh` is not defined); if no
lower ladder variant is supported (or the variant is off the ladder) it
falls to the bare ref — the host default. This happens at setup and on
every config poll, rewritten on an in-memory copy of the resolved config
(tier chains, agent-model heads/chains, and custom-agent models; your
file is never edited), with a warning and toast naming each rewrite.
There is no `#auto` variant: the bare ref *is* the host default, and a
variant-less model would reject a literal `#auto` too. If the catalog
does not know the model (or the entry has no `variants` field, or the
catalog is unavailable), the configured variant is kept untouched
(fail-open) — and if the host then rejects it anyway, a reactive
backstop strips the suffix to bare, learns it for the rest of the
process, and retries the same model/entry without consuming a fallback
chain entry. Assign variants only where verified; an accidental
unsupported one now degrades to a lower supported variant or the host
default instead of looping failed dispatches.

Live reload: the plugin re-reads `guildhall.jsonc` every ~2 s and applies
agent toggles/model pins and per-agent model chains (via `agent.reload()`), the `preset` selector,
`tier` chains, `caps`, `doneAllowlist`, `envPassthrough`, and `cue` to subsequent dispatches,
verifications, and prompts only — never retroactively. A lowered
`caps.maxNodes` below an in-flight plan's size surfaces as a plan-limit
error on the next `guild_graph` call rather than silently overshooting the
cap; a `cue` set through plugin options overrides the file and stays fixed.
Anything bound at setup applies at the next run start (plugin reload)
instead: `paths`/`planPath`, `shell`, integration provider detection
(sandbox/workspace), `ledger.snapshotEvery`, skills registration and
grants, the `notifications` toggle, and the session-event subscription
that enabling tier chains after startup would need (the next dispatch
already uses the new chains; only async provider-failure marking via the
event stream waits for reload). Malformed edits keep the last good config
and warn once per distinct error.

**Paid / unpriced model visibility (warn-only).** At setup and on every config
poll Guildhall classifies each configured model ref against the host's pricing
registry (`model.list()`): a model is *free* when its cost entries are all zero,
*paid* when any entry is nonzero, and *unknown* when the registry has no entry,
the cost is empty, or the registry is unavailable. Paid and unknown refs are
reported with `console.warn` and one warning toast per distinct report, and a
run seeded afterwards records `degradation(paid_model_configured)` /
`degradation(unknown_model_pricing)` in its ledger (shown by `graph status`
and in `summary.json`). The pricing classification itself is visibility only:
nothing is filtered, rejected or rewritten for cost reasons, so a paid model
still dispatches (the one rewrite on this path is the unsupported-variant
rewrite — demotion or drop — described under "Model variants" above, driven
by the same `model.list()` catalog). There is no config toggle and
no schema key.

**Trust gate (opt-in).** `guild_graph status` reports per-bucket one-shot
rates for eligible nodes. When you configure `trust.minOneShotRate` (> 0),
`evaluateTrustGate` (`src/core/trust.ts:77-86`) returns `breach` when a
bucket's rate is strictly below the threshold (equality passes) once it has
at least `trust.minSamples` settlements (default 5, `src/core/trust.ts:61`),
and a breach withholds that node's brief — the node stays ready and no
attempt is consumed. Unset or 0 keeps the gate off and reporting continues;
nothing ever graduates a loop to unattended execution.

When a chain is configured (`tiers.standard: ["model-a", "model-b"]` or an
agent chain like `agents.construct.model: ["model-a", "model-b"]`,
`backoffMs` between steps), a provider failure (429/5xx/timeout/quota/
unavailable model) is recorded in the ledger and the Guildmaster is nudged
through the injection gate to call `guild_graph next` and re-dispatch the
node; the next dispatch uses the next model in the combined chain after the
backoff. The advance is orchestrator-mediated (the host performs the
dispatch), not a plugin-side retry loop; worker/user errors are recorded as
`not_run` and retry the same chain entry instead of advancing. The model
tried is recorded per attempt in the ledger and shown by `guild_graph
status`. Exhausting the chain (or `maxAttempts`) fails the node with reason
`provider` and dependents follow `runWhen`. With no chains configured,
dispatch is unchanged. Token usage is accounted from
the host's per-session totals (`session.get`; the host total sums input,
output, reasoning and cache reads/writes): the adapter emits `usage` deltas
when a node reports and tops them up at run finish (a child's final steps
land after its report), and `status`/`summary.json` carry the totals. When
`caps.maxTokens` (run ceiling) or a per-node `maxTokens` budget is exceeded,
`guild_graph next` fails the affected nodes with reason `over_budget`
instead of dispatching them. Hosts without a session token source simply
emit no usage events.

Shell commands a node runs through the host `shell` tool pass the same done
policy as the server-side gate (allowlist, sandbox capability, quest flag)
once the worker session is attributed via the dispatch tracker or the
ledger. Refused commands never execute and the refusal is audited with a
`note_added` ledger event; allowed commands get a 300 s timeout and their
(redacted) output is stored under the node's `artifacts/`. The server-side
done runs themselves spawn a tokenized argv vector (never a concatenated
shell string) with the environment scrubbed to an explicit allowlist.
Sessions Guildhall cannot attribute to a node pass through untouched.

When agentbox is detected at startup (native binary, or via WSL on Windows),
done commands run inside it (`--net off`): denials detected from its stderr
are logged to the ledger with the command. The WSL route stages a native copy
of the worktree first because bubblewrap cannot chdir into drvfs paths, so
gate writes in staged runs are discarded. Without agentbox, runs use the null
sandbox and record `degradation(no_sandbox)` as before.

### Sidebar widget

The plugin ships a second, TUI-only entry (`./tui` export, id
`guildhall:tui`) that appends a compact block to the host sidebar's
`sidebar.content` slot — the same mechanism oh-my-opencode-slim uses for its
preset row. It shows the newest run's folded state (active/finished/stopped,
done progress, degradations, result branch), an AGENTS section listing every built-in agent with live per-agent session counts — click an agent to expand its sessions, then click
a session to open that subagent's view — and the resolved `guildhall.jsonc`
(active preset name whenever a preset is active - now always, since the
built-in `default` is auto-active when nothing else is selected - tier
chains, caps, sandbox/workspace modes, arbiter/cartographer toggles,
cue word), refreshed by a 2 s poll. The Preset row is a picker: expand it to
choose a preset (once open, arrow keys move the selection, Enter switches
and Escape closes where the host delivers keyboard input; otherwise it
degrades to mouse-only and cycles to the next preset on click), and the
choice persists and reloads exactly like `/preset <name>` (see "`/preset`"
above). A malformed config
renders as an error line in the block instead of breaking the TUI. The entry
registers no agents or tools, so the cold-start budget is unaffected.
`solid-js` is pinned to 1.x (2.x dropped `onMount`, which `@opentui/solid`
needs); `@opentui/*` and `solid-js` are runtime dependencies. The `.tsx`
entry compiles into `dist` (`./tui` export) like the main entry.

### Run lifecycle

One writer per run: the plugin holds a lease file in the run dir (heartbeat
15 s, stale after 60 s). A second plugin process on the same run is read-only —
`guild_graph status` works, `next`/`brief`/`report` refuse until the lease goes
stale or is released. On resume, nodes left `running`/`verifying` whose child
session is gone (and idle past the stale window) fail with reason `orphaned`
and retry per `maxAttempts`; nodes with live sessions keep running. `/stop`
interrupts bound child sessions, cancels every open node (`run_stopped` in the
ledger, idempotent), and writes `summary.json` — a typed artifact v1 built by
`src/core/artifact.ts` (`SUMMARY_SCHEMA_VERSION = 1` at `:22`; additive
`schemaVersion`, `artifactId`, `epoch`, `headSha`, and `gates` fields on top
of the legacy v0 fields, `src/core/artifact.ts:47-62`; no PR creation — a
human merges `guild/<runId>/result` explicitly) — bare `/stop` targets the
configured run and `/stop <plan>` that named run, so both keep their one-run
meaning. `/stop-all` stops every run under the runs directory plus the
configured run the same way (interrupting bound child sessions and cancelling
remaining nodes, one `run_stopped` per newly stopped run), is likewise
idempotent, and reports an honest nothing-to-stop outcome when no run has
started; afterwards `next` reports the
run stopped and reports are refused. `guild_graph status` opens with an
`execution:` line naming the sandbox/workspace in use (or `none`/`shared`,
marked `(degraded)`).

### Independent review

A `done` verdict is not final when the node is flagged: `risk: high`, no
`done` command, or any run without a sandbox. The node parks in `verifying`
and `guild_graph next` emits `review: <id> agent=<name>`. The Guildmaster
dispatches that agent — the read-only `arbiter`, the sole default-on
reviewer — with a review brief (original brief,
worker report, changed paths, done evidence, all as data). The reviewer
records its verdict with `guild_graph` action `review`: approve completes
the node, reject fails it (retry rules apply). A crashed reviewer follows
the usual stall path and fails the node with `timeout`. Review-required
reasons, verdicts, and summaries land in the ledger as notes; `status`
marks verifying nodes `review=pending`.

### Worktree workspace

Inside a git repo (config `integrations.workspace` is `auto` unless set to
`off`), each write node works in its own worktree on branch
`guild/<runId>/<nodeId>` — parallel constructs never touch the shared tree.
Scouts read the main tree. When a construct reports `done` (or a review
approves), the plugin commits its worktree changes onto the node branch.
Terminal node failures salvage-commit uncommitted worktree changes onto the node branch (marked '(salvage: ...)') so failed work survives worktree release for inspection/salvage.
An `integrate` node's brief triggers a deterministic plugin-side merge of
its dependencies' branches (topological order) into `guild/<runId>/result`;
a conflict aborts atomically, fails the node, and records the conflicting
paths. The result is never merged into your branch automatically — merge
`guild/<runId>/result` explicitly when ready. Worktrees are released when
the run finishes; branches stay and are listed in the run summary and in
`status` (`result: <branch>` line). Repos without commits, non-git
workspaces, and `integrations.workspace: "off"` keep the shared-tree
write-set scheduling. Node shell calls run with the worktree as their
working directory.

### Gauntlet quality evaluation

`gauntlet.yaml` + `suites/guildhall/retry-flaky.yaml` define an offline
evaluation suite (issue #14). Gauntlet clones this repo at a pinned commit,
runs the profile command in the checkout, and judges the trial with the
task's success command — which reads `.guild/runs/eval/summary.json`, so
scoring is pure ledger/summary evaluation with no shared code.

The fixture is designed so the config decides: `eval/flaky-check.mjs` fails
its first invocation (marker `.flaky` in the node worktree), so
`caps.maxAttempts: 1` (profile `guildhall-retry1`) must fail and
`caps.maxAttempts: 2` (`guildhall-retry2`) passes on retry. Both profiles run
`opencode run` with the Guildhall plugin and a free model
(`eval/run-profile.mjs` writes `opencode.jsonc` plus the variant's
`guildhall.jsonc`). Integrations are pinned off (`sandbox: "off"`) because an
agentbox WSL sandbox has no node/npm on this machine (gate exit 127), and
trials run serially because parallel trials share run/branch names.

```sh
gauntlet validate            # fast, offline task-spec check (also in CI)
gauntlet run guildhall -profiles guildhall-retry1,guildhall-retry2 -trials 2
```

First live results (2026-12-10, run `20261210T165849-623bef`, 2 trials per
profile): retry1 1/2 — the failing trial failed with attempts=1 exactly as
designed, while the passing trial's worker pre-ran the check and consumed
the marker (LLM variance); retry2 2/2, one via the designed retry
(attempts=2). The score difference demonstrates retry semantics against a
flaky gate; it is not a model-quality measurement. CI runs
`gauntlet validate -offline` only; live runs need model access.
