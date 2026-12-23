# Guildhall specification

Items marked **default** are proposals to confirm. Items marked **M0** depend on the host-contract note. Section 15 defines the optional integrations; read it before sections 5, 8 and 10.

## 1. Node

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | Short, stable, unique per run (`n1`, `n2`). |
| `role` | `scout` or `construct` or `integrate` | `integrate` merges parallel branches when the workspace is isolated, otherwise it only verifies (section 15). |
| `tier` | `fast`, `standard`, `deep` | Config maps a tier to an ordered model chain. Role says what a node does; tier says which chain runs it - they are independent. |
| `dependsOn` | id[] | No cycles; unknown ids rejected. |
| `runWhen` | `all_ok` (default), `all_settled`, `any_failed` | Cleanup and report nodes use `all_settled`. |
| `goal` | string | One line. |
| `metric` | string | Optional, advisory: what is measured (e.g. `test coverage`). Shown to the worker and the Arbiter; never judged - `done` exit 0 remains the only gate. |
| `target` | string | Optional, advisory: the desired value of `metric` (e.g. `90%`). Requires `metric`. |
| `threshold` | string | Optional, advisory: an operator-prefixed pass mark for `metric` (e.g. `>= 90%`). Requires `metric`. |
| `brief` | path | File holding the full brief; expanded at dispatch. |
| `inputs` | path[] | Artifacts from dependencies, by reference. |
| `done` | command | Must exit 0. Required unless `risk: high` with review. |
| `writes` | glob[] | Paths the node may change. Default for `construct` and `integrate` is `**`. Used for scheduling and attribution when the workspace is not isolated (section 15). Scouts never write. In a shared tree, overlapping writes serialize, so the `**` default yields no parallelism unless narrowed. |
| `protected` | glob[] | Paths that must not change; a change marks the node `tampered`. Must not overlap `writes` (rejected at load). |
| `risk` | `low` or `high` | `high` adds an independent review. |
| `maxAttempts` | number | **Default** 2, counting total attempts (2 = one retry; 1 = no retry). |
| `maxTokens` | number | Optional per-node budget; none by default - the run ceiling applies. |

## 2. States

`pending` becomes `ready` when dependencies satisfy `runWhen`. Then `running` (dispatched), `verifying` (report received, gates running), and `done`. Terminal states are `done`, `failed`, `skipped` and `cancelled`.

`runWhen` is evaluated over terminal dependency states: `all_ok` runs when every dependency is `done`; `all_settled` runs when every dependency is terminal; `any_failed` runs when every dependency is terminal and at least one is `failed` or `cancelled` - a merely `skipped` dependency never triggers it.

- `running` or `verifying` can become `failed` (reasons: `failed`, `tampered`, `over_budget`, `not_run`, `orphaned`, `timeout`).
- `failed` becomes `ready` while `attempts < maxAttempts` (fresh session, short failure note); otherwise dependents become `skipped` per `runWhen`.
- `pending` becomes `skipped` when `runWhen` can never be satisfied.
- Any non-final state becomes `cancelled` on `/stop` (one run) or `/stop-all` (every run under the runs directory plus the configured run, with `/stop` semantics per run).

## 3. Ledger

- Path `.guild/runs/<runId>/events.jsonl`, one JSON object per line: `v` (schema version), `seq`, `ts`, `runId`, `type`, payload. `v` is per event: readers accept events at or below their current version and refuse newer ones with a clear error.
- Types: `run_started`, `node_added`, `node_amended`, `node_removed`, `node_ready`, `node_dispatched` (child session id, model), `node_reported`, `gate_result` (exit code, tampered, evidence path, optional layer: `static-analysis` | `verification` | `script` | `unknown`, stamped by classifying the executed done command — package runners are coarsely `script` — and derived from the contemporaneous `spec.done` for older ledgers), `node_done`, `node_failed` (reason), `node_skipped`, `note_added`, `nudge_sent`, `degradation` (kind: `no_sandbox`, `no_workspace_isolation`, plus any later kinds), `usage` (tokens per node), `run_stopped`, `run_finished`, `run_epoch` (number; a finished run directory reused for a new execution - per-execution accounting such as provider-failure counts restarts at it).
- State is the fold of the log. Folding is pure and deterministic; clock and id sources are injected so tests are repeatable.
- One writer per run: a lock file with a lease. A second session that finds a live lease opens the run read-only. Lease liveness uses a heartbeat timestamp stored in the lock file, not OS advisory locks, because Windows file-locking semantics differ. Stale-lease takeover is tested on every platform.
- Snapshot every N events (**default** 500) and keep the log after it; at each snapshot, older segments are gzipped into `.guild/runs/<runId>/archive/`, and folding reads the archive first, then the live log.
- On finish, write `.guild/runs/<runId>/summary.json`: final node states, attempts, token usage, degradation events and the result branch - the file Gauntlet reads offline. Typed artifact v1 (backlog #2): the summary is built by the pure `src/core/artifact.ts` (`SUMMARY_SCHEMA_VERSION = 1`, `src/core/artifact.ts:22`); v1 adds `schemaVersion`, `artifactId`, `epoch`, `headSha` and `gates` to the legacy v0 fields, all additive within the major (`src/core/artifact.ts:5-11,47-62,87-92`), plus an optional `summary.trigger {deliveryId, source, tier?, label?}` recording the signed delivery values a trigger-launched run requested (absent for non-trigger runs, so legacy summaries keep their exact shape; `src/core/artifact.ts:64-81,215-247`), while `pullRequest` stays absent (no push/remote surface, `src/core/artifact.ts:13-15,61-62`) and a human merges `guild/<runId>/result` explicitly.
- `.guild/plans/` is committed to git; `.guild/runs/` is ignored.
- Redact secrets before writing: environment values and known key patterns never reach the ledger or briefs. Concretely: env values whose names look secret (`*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`) and known credential formats (`sk-`, `ghp_`, `AKIA`, `xoxb-`, `Bearer ...`), replaced in ledger events, briefs and stored output before they hit disk.

### Resume

On start, fold the log. For each node left `running` or `verifying`, ask the host whether its child session is alive. If it is, reattach. If not, mark it `failed(orphaned)` and apply the retry policy. Never redispatch a node without checking the host first, to avoid double runs.

## 4. Plan file

`.guild/plans/<slug>.md`: readable Markdown plus one fenced `guild-graph` block holding the nodes as YAML. The plan is the graph; hand edits are validated on load and re-read on each `graph next` during a run. Adding or amending a node changes its fingerprint, which invalidates that node and its dependents only; a removed node gets `node_removed`, its dependents are re-evaluated, and ids are never reused. The fingerprint covers semantic fields only (`goal`, brief content, `inputs`, `done`, `writes`, `protected`, `runWhen`, `dependsOn`), so changing `tier`, `risk`, `maxAttempts` or `maxTokens` never invalidates work. Limits (**default**): 24 nodes per plan; larger work is split into phases, each its own plan file.

## 5. Verification and the `done` policy

`done` commands are model-written, so running them is a privilege boundary, not a convenience.

- They run server-side in the `report` handler, inside the node's workspace root (a worktree when the `Workspace` port is isolated, otherwise the shared tree), through the `Sandbox` port. Which guarantees apply depends on the port's capability flags; see section 15.
- The command must match a configured allowlist of patterns (test runners, type checkers, linters, package scripts). Defaults: package scripts (`npm`, `pnpm`, `yarn`, `bun run <script>`), `vitest`, `jest`, `tsc`, `eslint`, `pytest`, `go test`, `cargo test`; extended in config. With a sandbox, a command outside the list needs host approval, and `/plan` shows `done` commands for review. Without a sandbox, and in quest mode, non-allowlisted commands are refused instead of asking.
- Environment scrubbed to an allowlist, timeout (**default** 300 s), output tail stored as a file and referenced by path. No network is enforced only when `Sandbox.deniesNetwork` is true; otherwise the allowlist and scrubbed environment are the boundary, and the spec makes no network claim. The allowlist is curated: executable resolution, home roots, identity/locale, temp dirs, Windows launch vars, `NODE_ENV`, and toolchain **location** variables (where tools keep homes/caches — `CARGO_HOME`, `CARGO_TARGET_DIR`, `GOPATH`, `GOMODCACHE`, `GOCACHE`, `GOROOT`, `JAVA_HOME`, `PNPM_HOME`, `BUN_INSTALL`, `GRADLE_USER_HOME`, `DOTNET_ROOT`, `NUGET_PACKAGES`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `CONDA_PREFIX`, `VIRTUAL_ENV`, `PYENV_ROOT`, `NVM_DIR`, `VOLTA_HOME`, `MISE_DATA_DIR`, `ASDF_DATA_DIR`, the `XDG_*_HOME` dirs, …), so a server-side done command resolves its toolchain exactly as the user's shell does (worker shell calls keep the host-inherited environment unchanged). Config `envPassthrough: string[]` (default `[]`, top-level or in a preset; arrays replace wholesale like `doneAllowlist`) widens the allowlist per name, case-insensitively. Two classes are hard-denied even when listed in `envPassthrough` (ADR 0004): secret-named variables (`*KEY*`/`*TOKEN*`/`*SECRET*`/`*PASSWORD*`, the redact name family) and loader/code-exec hooks (`NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, any `LD_*`/`DYLD_*`, `PYTHONPATH`, `PYTHONHOME`, `RUBYOPT`, `RUSTFLAGS`, `GOFLAGS`, `JAVA_TOOL_OPTIONS`). `CARGO_TARGET_DIR` is the root, never rewritten silently: in the shared tree it passes verbatim; in an isolated node worktree the done runner appends a per-node subdirectory `guildhall-<runId>-<nodeId>` (segments sanitized to `[A-Za-z0-9._-]`, a relative root first absolutized against the workspace root), since parallel worktrees sharing one target dir would lock-fight and cross-contaminate builds. This applies to the baseline probe too — it runs through the same `executeDone` path. An absent `CARGO_TARGET_DIR` stays absent (cargo's default).
- Windows: commands run through a declared shell (config `shell`: `sh` under WSL, `pwsh` when available, otherwise `cmd`), never via string concatenation of untrusted input.
- Baseline verifiability probe (backlog #6): before a node's first brief (attempt 1 only, default on, no config flag), the server dry-runs the `done` command on the untouched tree in the node's root (its worktree when isolated), under the same policy, environment scrubbing and 300 s timeout as the report gate — serialized with other tool calls, so a brief can wait up to that timeout. If the command already exits 0 the brief is withheld and the node stays `ready`: a passing `done` proves nothing. If policy refuses the command the brief is likewise withheld, since it would fail at report anyway. A non-zero probe falls through to the normal brief. Evidence is stored at `nodes/<id>/probe.log` and the outcome is recorded as a `note_added` only (never a `gate_result`, which would corrupt report-gate assertions); the result is cached per `done` string, so repeat briefs neither re-run the probe nor duplicate the note. The probe runs before the tamper baseline snapshot, so any files it writes are absorbed into that baseline.
- Gate layers (backlog #7): the executed done command is classified (`tsc`/`eslint` → `static-analysis`; `vitest`/`jest`/`pytest`/`py.test`/`go test`/`cargo test` → `verification`; package runners `npm|pnpm|yarn|bun run *` and direct `node`/`bun` script files → `script`, coarse even for `npm run check`; anything else → `unknown`) and stamped as the optional `gate_result.layer`; `guild_graph status` aggregates one `gates: …` line over sibling runs, deriving the layer from the contemporaneous `spec.done` for ledgers written before the field. Tamper verdicts are never a gate layer.
- Correction detector (backlog #7, detector only): identical deterministic verdict-format failure notes (`src/core/report.ts` templates; paths normalized, exit codes kept distinct) repeating ≥2 within one fingerprint segment (segments restart at `run_epoch` and fingerprint-changing amendments) surface a `correction candidate <nodeId>: same failure <n>x - consider a script node` status line, aggregated across sibling runs like trust rates. Worker free-text summaries never count. No promotion event, no script generation: promoting a correction to a script node stays a planner/human decision via `/plan`.
- Prose eval (backlog #7): `eval/check-prose.mjs` checks structural invariants only (report exists for each `done` node in `summary.json`, non-empty, ≤64 KiB, no placeholder markers, names evidence) — deterministic and offline, no rubric and no model calls; wired as the `suites/guildhall/prose.yaml` Gauntlet suite with `guildhall-prose1/2` profiles alongside the retry pair.
- A worker's claim of success is never used.
- High-risk nodes (and nodes without `done`) get an independent review by a separate subagent that does not share the planner's context. This always applies when running unsandboxed.

## 6. Untrusted data

Worker reports, field notes and dependency outputs are data written by a model that may have read hostile content. A dependency contributes its `report.md` plus its `artifacts/` paths to `inputs`; both are expanded into the brief as capped data blocks. When inserted into a brief they go inside a delimited data block preceded by a fixed line saying the block is data, are capped (**default** 300 tokens per note), and are never placed in a system prompt. A worker cannot change another node's `done`, `protected`, `writes` or `runWhen`.

## 7. Failures and fallback

| Trigger | Action |
| --- | --- |
| 429, 5xx, timeout, provider/quota error | Recorded as `failed(provider)`: the next `graph next` retries on the next model in the combined (agent then tier) chain, with backoff, and the Guildmaster is nudged to re-dispatch. The host performs the dispatch; the plugin does not spawn the retry itself. |
| Worker exits without `report`, or a worker/user execution error | `failed(not_run)`, retry in a fresh session on the SAME chain entry (never advances the model chain) |
| `done` fails | `failed`, retry with the failure note |
| Protected path changed, or change outside `writes` in a shared tree | `tampered`, no automatic retry; surfaced in the report |
| Chain exhausted or attempts used | Skip dependents per `runWhen` |
| Token or node cap hit | Stop dispatching, finish verifying running nodes, report |

Failure classification is best effort: only an execution failure positively identified as provider-side (HTTP status, provider/network/quota markers) advances the chain. The host's error taxonomy is not verified live, so an unrecognized failure is treated as a worker error and retries the same entry, bounded by `maxAttempts`.

## 8. Quest mode

Cue `quest` at the start of a prompt (configurable). A plain word `quest` later in a message does not trigger it; `/quest` is the explicit command. Caps (**default**): 12 nodes, 2 attempts per node, token ceiling from config. A quest writes a plan file in the same format as `/plan`; its 12-node cap is the only difference from `/plan` + `/execute` (24). `/stop` cancels running children through the host, records `run_stopped`, and is idempotent (bare `/stop` targets the configured run, `/stop <plan>` that named run). `/stop-all` applies the same per-run semantics to every run under the runs directory plus the configured run: it interrupts bound child sessions, cancels remaining nodes with one `run_stopped` per newly stopped run, is idempotent, and reports an honest nothing-to-stop outcome when no run has started. Worktrees are created by default when the `Workspace` port is isolated; otherwise write-set scheduling applies (section 15).

External trigger inbox (backlog #1, altered form): an operator-owned forwarder (webhook receiver, cron job, or issue poller) drops one signed JSON envelope per delivery into `<workspace>/.guild/triggers/inbox/`; `pollTriggerInbox` (`src/adapter/plugin.ts:621`) validates it (canonical payload/hash and timing-safe HMAC-SHA256 verification in `src/core/trigger.ts:80-124`) and launches exactly one quest per delivery. Intake is disabled by default (`triggers.enabled` defaults false, `tokenEnv` `GUILDHALL_TRIGGER_TOKEN`, `pollMs` 2000, `src/core/config.ts:1397-1400`) and fails closed on bad/missing signatures and duplicate/conflicting deliveryIds; a trigger-launched run records its delivery provenance (deliveryId, source, requested tier and label) in the run summary (section 3). There is no inbound HTTP surface — the host API has none (`src/core/trigger.ts:5-7`) — so the file inbox is the transport and an external forwarder remains required.

## 9. Config

- Files: project `.opencode/guildhall.jsonc`, then global `~/.config/opencode/guildhall.jsonc`, then defaults. Closer files override.
- Persisted writes (sidebar agent toggles and `/preset` selector switches) always target the global `~/.config/opencode/guildhall.jsonc`; plugin setup materializes it best-effort with exactly `{"preset": "default"}` when missing (2-space JSON plus a trailing newline; an existing file is never touched, and a failed create is a warning, not a setup failure), and persisted writes then rewrite it. The project file is only ever read. Each write is a read-modify-write of the single changed key (`agents.<id>` or `preset`), so every other key survives, JSONC comments/formatting are lost on the first rewrite, and a malformed file throws without being clobbered. Precedence on reads is unchanged, so a project file entry shadows a value written to global (e.g. a project `preset` selector or `agents.<id>` entry wins over the global write). The other `/preset` subcommands (`show`, `validate`, `export`) only read config and print; they never write.
- The `guildhall` installer CLI is a separate entry point over the same paths: `install` (the default command) registers the plugin entry in the host OpenCode config - global by default, project with `--project` - idempotently and preserving comments/formatting, never overwrites `guildhall.jsonc`, and creates it with the `--preset <name>` selector only when missing (exiting non-zero with the exact snippet when the host config cannot be edited safely); `doctor` reports the host version when discoverable, plugin registration, `guildhall.jsonc` validity and the active preset; `uninstall` removes the entry and keeps `guildhall.jsonc` unless `--purge`. `--dry-run` writes nothing, `--yes` skips prompts, and `--version`/`-h`/`--help` print the version or usage.
- Contents: tier chains (`tiers: { fast: [...], standard: [...], deep: [...] }`, ordered fallback per tier with backoff), `shell`, agent toggles (`agents: { arbiter: false }`), cue words, `notifications` (lifecycle toasts, default on; the plugin option of the same name overrides it), caps, `done` allowlist, `envPassthrough` (extra env names passed to done commands; section 5), paths, ledger snapshot interval, integration toggles (`integrations.sandbox`: `auto` (default), `on` (alias for trying agentbox), `off`, or a provider name - an unavailable provider falls back to off with a recorded degradation; `integrations.workspace`: `auto` (default), `off`, or a provider name), trigger inbox (`triggers.enabled` default false, `triggers.tokenEnv`, `triggers.pollMs`; section 8), and the opt-in trust gate (`trust.minOneShotRate` 0..1, `trust.minSamples`, `trust.graduation.minRuns`, `trust.graduation.minSuccessRate`; section 15).
- Presets: a top-level `presets` map of named profiles plus a top-level `preset` selector naming the active one. Each entry is a partial config using the same sections as the base — tier chains, per-agent model pins and toggles (`agents.<id>` in boolean or `{enabled, model, variant}` form), the `done` allowlist, caps, and (following the same merge rules) `shell`, `cue`, `notifications`, `paths`, `ledger` and `integrations` — plus an optional `extends: "<another preset>"` and an optional `description` (a non-empty string; metadata only, never part of the effective config). Example:
  ```jsonc
  {
    "preset": "deep-free",
    "presets": {
      "base": {
        "description": "Shared floor.",
        "caps": { "maxAttempts": 3 },
        "tiers": { "deep": ["free-model-a"] },
        "agents": { "construct": { "model": "opencode/big-pickle" } }
      },
      "deep-free": {
        "description": "base plus a bigger node cap.",
        "extends": "base",
        "caps": { "maxNodes": 8 },
        "doneAllowlist": ["npm run test"]
      }
    }
  }
  ```
  Resolution order, lowest first: built-in defaults, global file, project file, the active preset's `extends` ancestors (root first), then the active preset itself. Built-in presets seed the map lowest: `default` ships in `src/core/defaultPresets.ts` and is added under the user's `presets` map, so it always exists, and a user-defined preset of the same name replaces the built-in entry wholesale (preset names never deep-merge across that boundary, so `"default": {}` neutralizes it). The active preset is the programmatic override, else the file `preset` selector, else `default`; `extends` chains and cycle detection are unchanged. Merging follows the file rule throughout: records merge deeply, scalars and arrays are replaced wholesale — so a preset `tiers.deep: { models: [...] }` keeps a base `backoffMs`, while a preset tier array replaces the base chain. The merged result is the same effective config shape as without presets; it additionally exposes `preset` (the active name, always present now that `default` is auto-active) and `presets` (the defined names, sorted, built-ins included). Programmatic callers may pass a preset name to the resolver instead of the file selector; it wins over the file. The resolved config also exposes `presetMetadata` (per preset: `description`, `source` `built-in`/`user`, `extends`), and the pure helpers `inspectPreset` (metadata, root-first extends chain, folded body and the effective config for one name), `formatPresetJsonc` (a pasteable snippet) and `validatePresets` (structured issues, optionally pin-checking each preset's resolved chain variants against the host's supported set) back the `/preset` command: bare `/preset` lists the active name with each preset's source and description, `/preset show <name>` prints the merged effective config and per-agent chain view, `/preset validate` runs `validatePresets`, and `/preset export <name>` prints `formatPresetJsonc`. Only `/preset <name>` writes the selector.
- Per-agent model chains: `agents.<id>.model` (built-in or custom) is a non-empty string or a non-empty array whose entries are non-empty strings OR `{id, variant?}` objects (`id` a non-empty `provider/model` string, possibly already carrying a `#variant` suffix; `variant` a non-empty string when present); duplicates collapse first-wins AFTER normalization and head-variant inheritance, keyed on the full `provider/model#variant` ref (so the same model at two variants stays two distinct steps). A scalar is a one-element chain. The first entry is the registered pin (chain head in `agentModels` / the custom definition's `model`); the remaining entries are tried on provider failure before the tier chain. The combined dispatch chain is the agent chain then the tier chain's models, deduped preserving order, indexed by provider-failure count, with the tier `backoffMs[j]` delaying the step into combined index `j+1`. Merging (global/project/preset) replaces a scalar or array wholesale; invalid shapes are load errors naming `agents.<id>.model` (bad array entries also name their `[index]` and object fields the full entry key path). Variant normalization and assignment are two distinct rules: (1) CONFIG NORMALIZATION: an entry's own variant — a `{id, variant}` object's `variant`, else a non-empty `#suffix` already in its id (split at the first `#`; an empty suffix counts as none) — wins over an optional agent-level `agents.<id>.variant`, which applies to every entry lacking its own; then every entry after the chain head still without a variant inherits the head's (first resolved entry's) variant only, never a middle entry's; resolved entries are `provider/model#variant` strings when a variant applies and byte-identical otherwise; dedupe runs last, after inheritance. (2) PRESET ASSIGNMENT POLICY (this shipped preset only, `guildhall.example.jsonc` `custom-free`): a variant is assigned ONLY on a verified head model (per-entry `{id, variant}` form on the head; every fallback entry is written as a bare plain string with no `#variant` suffix and inherits the head variant at resolution, and no agent-level `variant` is used in the preset since inheritance already covers the fallbacks). Host/driver handling of a variant a model does not define is unverified: the installed host schema's `Model.Ref.parse` splits any non-empty `#variant` (`node_modules/@opencode/schema/dist/model.js:18-32`), but what the driver does with an undefined variant was not verified live — a hard rejection, if it occurred, would advance the chain only when the host's error classifies as provider-side (section 7); an unrecognized error retries the same entry. Chain edits apply live via the ~2 s poll. `guildhall.example.jsonc` (repo root, not auto-discovered) is the commented example.
- Validated at load with a clear error message naming the offending key. Unknown keys are warnings. Preset validation rejects an unknown active `preset`, an `extends` naming an undefined preset (`presets.<name>.extends`), `extends` cycles (including self-extends), and bad values inside any preset entry (named `presets.<name>.<key>`, e.g. `presets.cheap.caps.maxNodes`). A preset `description` is validated as a non-empty string, shown in listings, and otherwise metadata only: it never enters the effective config, and it is not inherited through `extends`. `validatePresets` additionally reports, when given the host model catalog's supported variants, any preset chain entry whose variant the model does not define (the same pin check the adapter applies before dispatch), plus unknown active/extends names and cycles as structured issues. Extends targets resolve against the merged map, so a preset defined in the global file may be extended by one in the project file.
- Configured-model visibility (warn-only, unconditional): at setup and on each config poll every configured model ref (tier chains, agent chains, custom-agent models) is classified against the host pricing registry (`model.list()`; free = non-empty cost with every entry all-zero, paid = any nonzero, unknown = no entry/empty cost/registry unavailable). Paid and unknown refs are warned about (console plus one guarded toast per distinct report) and a run seeded afterwards records `degradation(paid_model_configured)` / `degradation(unknown_model_pricing)`. For interactive sessions nothing is dropped, rejected or mutated - a paid model still dispatches. The unattended trigger path is the one exception (section 8): a trigger-launched quest is hard-refused when the report lists any paid or unknown-cost ref - journaled `rejected` with reason `paid-model-refused` (paid wins) or `unknown-model-refused`, never claimed and never launched, failing closed on unknown cost - since a quest session may dispatch any agent or tier. No config toggle, no schema change.
- Agent toggles and model pins apply live via the ~2 s config poll (`agent.reload()`, `src/adapter/plugin.ts:1228`); a disabled agent hides, never unregisters.

## 10. Platform and dependencies

- Use only `node:` builtins that behave the same under Node and Bun; no Bun-only APIs. CI runs on both.
- Runtime dependencies stay minimal (**default**: a schema validator at most).
- Paths use `node:path`; the ledger and plan files are LF, UTF-8.
- Windows is a first-class dev platform. agentbox is Linux-only, so on Windows the `Sandbox` port is null (or routes through WSL), and the degradation is recorded.
- Minimum host version is set by M0 and checked at startup.
- Tool names are prefixed (`guild_graph`, `guild_report`) if M0 shows collisions are possible.

## 11. Observability

No UI, so status is text: `graph status` and `/guild status` print a header line with the active execution environment (for example `execution: unsandboxed, shared tree (writes serialized on overlap)`) followed by a compact table (node, state, attempts, model, tokens). Per-node token usage and cost go into the ledger, which M6a and Gauntlet read.

### Help and status surfaces

- `/help` lists every registered command (`/plan`, `/execute`, `/stop`, `/stop-all`, `/preset`, `/quest`, `/help`, `/status`), every registered tool (`guild_graph`, `guild_report`, and `guild_task` when the host wires a session spawner) and every `guildhall.jsonc` key, each with a one-line purpose. Command and config-key lines are rendered from `COMMAND_HELP`/`CONFIG_KEY_HELP` (`src/core/help.ts`, `formatHelpText`) and tool lines from the adapter's live tool descriptors, so the text cannot drift from what is actually registered.
- `/status` prints one truthful snapshot through `formatStatusLines` (`src/core/status.ts`): the active run (id and state folded from the ledger, or `none`), the active preset and its source (`built-in` or `user`), the loaded config files (or `none`), the integration modes (`sandbox=…, workspace=…`) with any degraded ones named, and the plugin version. The installer CLI's `doctor` reports through the same check evaluator, so the two surfaces cannot disagree.
- Onboarding: when no `guildhall.jsonc` existed before plugin setup created one, `/help` and `/status` append the one-line `ONBOARDING_HINT_LINE`, and setup shows the same line once as a toast where the host exposes a toast surface. An existing config file suppresses it.
- Sidebar preset picker: where the host TUI API delivers keyboard input to the widget and supports selection, an open picker navigates with the arrow keys, switches on Enter and closes on Escape (Enter takes the same persist-and-reload path as a click). Capability is probed structurally and keyboard-hook registration is guarded, so a host without it degrades to the mouse-only picker (a click cycles to the next preset); no key handling is assumed. Slot content has no focus mechanism, so opening the picker stays mouse-driven.

## 12. Testing

- **Core:** unit tests, plus property tests over random DAGs: valid topological order, no node runs before its dependencies, resume is idempotent, ledger folds are deterministic.
- **Shared-tree scheduling:** property test over random DAGs with random `writes`: when the workspace is not isolated, no two nodes with overlapping `writes` ever run at the same time.
- **`runWhen` and skipped dependencies:** property test over random DAGs and failure patterns: a node never runs unless its `runWhen` condition holds, and a skipped dependency never triggers `any_failed`.
- **Crash injection:** kill after each append point and assert the resumed run reaches the same result.
- **Adapter:** contract tests against a mock `ctx` built from fixtures recorded in M0.
- **Integration matrix:** the baseline CI run has every optional integration off. Then run each integration on alone. The DAG invariants and the diamond-graph test hold in every configuration. Assert that `degradation` events and the `graph status` mode line match the ports in use.
- **Live:** end-to-end on OpenCode v2 behind an environment flag.
- **Token budget:** the CI check in section 13 (needs no Gauntlet).
- **Quality:** A/B runs through Gauntlet or any ledger-based comparison.

## 13. Measuring tokens

Count the first request's system prompt, tool schemas, agent descriptions and skill descriptions, with and without the plugin, using the same OpenCode config and a fixed tokenizer for the Guildmaster's model. Record both numbers in the M0 note. CI fails if the difference exceeds the budget.

## 14. M0 decision matrix

Each probe ends with a recorded answer and, if the answer is no, the fallback below.

| Question | If no |
| --- | --- |
| Can a plugin register agents? | Write agent definition files into `.opencode/agents` at install |
| Can a before-execute hook edit `subagent` input? | The Construct fetches its brief with a `graph brief` call (one extra call per node) |
| Can a model be set per call? | One Construct variant per tier, at most three |
| Is the child session id readable? | Bind from the `report` call, which carries the node id and the session id from tool context |
| Does the host deliver completions to the parent? | Rely on `graph status` plus the stall nudge |
| Are idle and error events exposed? | Use timeouts only |
| Can the prompt hook rewrite a message? | `/quest` command replaces the cue word |
| Can permissions deny `subagent` to workers? | Reject the call in a before-execute hook |
| Is the shell hook mutable? | Wrap only `done` and out-of-process workers with the `Sandbox` port |
| What is the subagent depth default, and the minimum host version? | Record them; pin the version |

## 15. Optional integrations

Guildhall runs with none of agentbox, Antakarsa or Gauntlet installed. Core depends on two ports and never names a tool. The adapter detects what is present at startup and injects either the real implementation or a null one.

| Integration | Port | What you gain | Fallback when absent | Ledger event |
| --- | --- | --- | --- | --- |
| agentbox | `Sandbox` | Process, filesystem and network confinement for `done` commands and out-of-process workers | Run in place under the section 5 allowlist, scrubbed env and timeout | `degradation(no_sandbox)` |
| Antakarsa | `Workspace` | One worktree and branch per node; `integrate` nodes merge real branches | Shared working tree with write-set scheduling (below) | `degradation(no_workspace_isolation)` |
| Gauntlet | none (offline) | A/B quality scoring over ledgers and run summaries | Compare ledgers with a script or by hand | none |

### Ports

- `Sandbox.run(cmd, opts) → { exitCode, outputPath }`, with capability flags `confinesFs` and `deniesNetwork`.
- `Workspace.acquire(nodeId) → { root }` and `release(nodeId)`, with capability flag `isolated`.
- The null `Sandbox` runs the command in place with all flags false. The null `Workspace` returns the shared repo root with `isolated: false`.
- Core branches on capability flags, never on tool names.
- Each degradation is recorded once per run, and the active mode is shown in the `graph status` header.
- **Default:** core ships only the null implementations. The adapter ships a plain `git worktree` provider for `Workspace` (enabled automatically in a git repo when `integrations.workspace` is `auto`) and prefers the Antakarsa provider there when its CLI is detected; under `auto` an absent CLI is normal and falls back silently to plain git. Core stays free of a git dependency.

### Shared-tree scheduling (`Workspace.isolated` is false)

- The scheduler never runs two ready nodes in parallel when their `writes` overlap. Ties run in id order. `scout` nodes are read-only and always run in parallel.
- `writes` defaults to `**`, so a plan that leaves the default serializes every construct and integrate node; `/plan` warns when that happens.
- Tamper detection is path-based: a change outside the node's `writes`, or inside any `protected` glob, marks it `tampered`. Concurrent nodes have disjoint `writes`, so a change is attributable to one node.
- `integrate` nodes become verification-only: they run `done` against the combined tree and merge nothing.
- With `isolated: true`, `writes` is advisory and the branch diff is authoritative.
- With `isolated: true`, an `integrate` node merges the branches of its direct dependencies in topological order (`guild/<runId>/<nodeId>`); a conflict marks it failed.
- The run's combined result is left on `guild/<runId>/result`; merging it into the user's branch is an explicit step, never automatic.
- `release` removes the worktree; branches are kept until the run finishes and listed in the summary - nothing is deleted automatically.

### Unsandboxed policy (`confinesFs` or `deniesNetwork` is false)

- The section 5 guarantees that depend on a sandbox are not claimed. The remaining boundary is the allowlist, scrubbed env and timeout.
- Non-allowlisted `done` commands are refused outright; there is no host-approval path.
- Nodes with `risk: high`, and nodes without `done`, always get independent review.
- Trust reporting and the opt-in gate (backlog #3): `graph status` shows per-bucket one-shot counts (plan/run, node, fingerprint, role, tier, risk) over gate-proven settlements. When `trust.minOneShotRate` is configured (> 0), `evaluateTrustGate` (`src/core/trust.ts:77-86`) returns `breach` iff the bucket rate is strictly below the threshold (equality passes) once at least `trust.minSamples` settlements exist (default 5, `src/core/trust.ts:61`; keys validated at `src/core/config.ts:1008-1016`); a breach withholds the brief. Unset/0 keeps the gate off and reporting continues. There is still no graduation/promotion to unattended execution.

### Gauntlet boundary

Gauntlet integration is offline and one-way: Gauntlet reads the ledger and the JSON run summary, and no Guildhall code imports from it. Nothing in the runtime or in milestones M1 through M4 requires it.

## 16. Milestones

| | Goal | Exit |
| --- | --- | --- |
| M0 | Verify host contract; measure cold-start baseline | Contract note with a decision per question; baseline numbers |
| M1 | Graph core, ledger, fingerprints, `runWhen`, caps, CLI simulator | Diamond graph runs, survives kill and restart, skips failed dependents |
| M2 | Thin adapter, 3 agents, `graph` and `report` tools | Diamond graph on live v2 within budget |
| M3 | `/plan`, `/execute`, quest mode, skills | Plan to execute with restart; quest run within caps |
| M4 | Server-side gates, tamper detection, tier chains, nudge, null ports, write-set scheduling | Forced failure falls through chain; protected edit is `tampered`; overlapping-writes nodes serialize; all with no integrations installed |
| M5 | Optional integrations: Antakarsa worktrees, `integrate` merges, agentbox confinement | With each enabled, parallel nodes edit one repo in isolation and denials are logged; with each disabled, behavior matches M4 |
| M6a | Token-budget CI check, pruning | CI fails when over budget (no Gauntlet needed) |
| M6b | Quality evaluation | A config change yields a comparable score via Gauntlet or any ledger-based comparison |

## 17. Launch hooks

Five only:

1. `node:<id>` expansion and child-session binding.
2. The injection gate.
3. Bounded stall nudge (at most 2 per session).
4. Oversized tool-output truncation.
5. One-line post-compaction pointer to `graph status`.
