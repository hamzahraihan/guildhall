# Changelog

All notable changes to Guildhall are documented here, following
[Keep a Changelog](https://keepachangelog.com/) and
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Brainstorming-style `/plan` interview: the Cartographer classifies the
  request, builds shared understanding, asks one question at a time through
  the question tool with the recommended option first, gates on explicit
  approval before writing the plan, and self-reviews the finished plan. The
  `interview` skill describes the same loop, and `to-graph` gains the
  writing-plans rules for turning an approved design into validated graph
  nodes.
- Preset descriptions: `presets.<name>.description` is optional metadata
  (validated as a non-empty string, shown in listings, never part of the
  effective config), and the resolved config exposes `presetMetadata` with
  each preset's description, source (`built-in`/`user`) and `extends`. The
  pure helpers `inspectPreset` (metadata, root-first chain, folded body,
  effective config), `formatPresetJsonc` (a pasteable snippet) and
  `validatePresets` (structured issues, optionally pin-checking chain
  variants against the host model catalog) back the `/preset` command.
- `/preset` management grammar: bare `/preset` lists presets with the
  active one marked plus source and description, `/preset <name>` still
  switches (and persists), `/preset show <name>` prints the merged
  effective config with a per-agent chain view, `/preset validate` checks
  the map and model pins, and `/preset export <name>` prints a pasteable
  JSONC snippet for sharing or forking. The sidebar Preset row expands
  into the same picker, with keyboard/mouse where the host supports them
  and cycling where it does not.
- `guildhall.example.jsonc` gains a commented "preset galleries" section:
  several copyable presets demonstrating `description`, `extends`,
  per-agent model chains and variants.
- Plugin setup now materializes the global
  `~/.config/opencode/guildhall.jsonc` with exactly
  `{"preset": "default"}` when the file is missing, so a fresh install
  (including inside WSL) has a discoverable, editable config. An existing
  file is never read or overwritten, the project
  `.opencode/guildhall.jsonc` is never written, and a failed create (for
  example a read-only home) only warns and never fails setup. Resolution is
  unchanged because the built-in `default` preset is already auto-active;
  persisted writes (sidebar agent toggles and `/preset`) still rewrite the
  file.
- New `guildhall` installer CLI (issue #19): `install` (the default
  command) registers the plugin in the host OpenCode config - global by
  default, project with `--project` - preserving comments and formatting,
  idempotently, and creates `guildhall.jsonc` with the `--preset <name>`
  selector only when it is missing, never overwriting it. `doctor` reports
  host version, plugin registration, config validity and the active preset;
  `uninstall` removes the entry and keeps `guildhall.jsonc` unless
  `--purge`. `--dry-run` writes nothing, `--yes` skips prompts, and
  `--version`/`-h`/`--help` print the version or usage.
- `/help` and `/status` commands backed by shared registries: `/help` lists
  every command, registered tool and `guildhall.jsonc` key with a one-line
  purpose from `COMMAND_HELP`/`CONFIG_KEY_HELP` (`src/core/help.ts`) plus
  the adapter's live tool descriptors, so it cannot drift; `/status` prints
  one truthful snapshot - active run (id + state from the ledger, or none),
  active preset and its source, loaded config files, integration modes with
  any degradations, and the version - through `src/core/status.ts`, the
  same check evaluator the installer CLI's `doctor` uses. A first-run
  onboarding hint (`ONBOARDING_HINT_LINE`) appears in both when no
  `guildhall.jsonc` existed before setup created one, and once as a setup
  toast where the host has a toast surface.
- The sidebar Preset picker takes keyboard navigation where the host TUI
  API supports it: once open, ArrowUp/ArrowDown move the selection, Enter
  switches (the same persist-and-reload path as a click) and Escape closes.
  Capability is probed structurally; a host without keyboard delivery
  degrades to the mouse-only picker that cycles to the next preset on
  click.

### Changed

- Guildmaster is enforced as the host's default agent while enabled: the
  agent transform calls `editor.default('guildmaster')` (guarded for hosts
  whose editor lacks `default`), overriding the host default and re-applying
  on transform replay/reload. Disabled Guildmaster leaves the host default
  untouched, and the host's built-in `build`, `plan` and `explore` agents
  remain available.
- The host's built-in `general` agent is removed while Guildhall is active:
  the plugin removes the `general` agent registration (falling back to a
  trailing catch-all deny permission rule when the host editor lacks
  remove), Guildmaster denies `subagent`/`general` and its prompt points
  ad-hoc work at Journeyman, and the existing subagent `execute.before` hook
  refuses any dispatch targeting `general`. The `general` id is reserved in
  Guildhall config, so `agents.general` cannot be defined. Guildmaster plans
  and dispatches (it denies edit and shell by design), and Journeyman handles
  general-purpose subagent work including edits and shell commands.
- Unsupported model variants now rewrite to the nearest lower supported
  variant on the host ladder (`minimal < low < medium < high < xhigh < max`;
  the ladder order is hardcoded because the host schema carries no variant
  ordering metadata) before falling back to the bare host-default ref when
  no lower variant is supported or the variant is off the ladder. Together
  with the existing warning/toast at setup and on every poll, a configured
  `#max` on a model lacking `max` becomes `#xhigh` (or the next supported
  rung) instead of losing the variant outright. Catalog-miss fail-open and
  the runtime rejection backstop (strip to bare) are unchanged.

### Fixed

- The sidebar agent-row model label now keeps the model variant: a session
  running `subq-savant-1.4-free` with variant `high` reads
  `subq-savant-1.4-free#high` instead of dropping the suffix, so a fallback
  switch shows the variant it actually ran on. The host `ModelRef.variant`
  is narrowed through with the rest of the model, an empty variant adds
  nothing, an id already carrying the suffix is never doubled, and the TUI
  now refreshes sessions on the host `session.model.selected` event instead
  of waiting for the next fingerprint change or the 60 s heartbeat.

## [1.3.5] - 2026-12-21

### Added

- Built-in `default` preset (`src/core/defaultPresets.ts`), auto-active
  when no `preset` selector is configured: free-model chains for the guild
  agents plus `caps.maxAttempts: 6`. It always appears in `presets` and the
  `/preset` list; an explicit selector or programmatic override wins, a
  user-defined `default` replaces it wholesale, and `"default": {}`
  neutralizes it.
- `integrations.sandbox: "on"` as an explicit alias for trying agentbox; an
  unavailable provider falls back to the null sandbox (`off`) with the
  existing `no_sandbox` degradation.

### Changed

- Agent model fallback chains now inherit the chain head's variant: a
  fallback entry with no variant of its own resolves to
  `provider/model#<head variant>` (precedence: entry variant, then
  agent-level `variant`, then inherited head variant), with dedupe after
  inheritance. A bare fallback in a preset or config therefore dispatches
  with the head's variant; the adapter's catalog strip still drops it to the
  host default when the model does not define it.
- Cartographer is registered by default (previously opt-in); set
  `agents.cartographer: false` (boolean or `{enabled: false}`) to disable it
  as with any other built-in agent.
- Persisted user actions (sidebar agent toggles and `/preset` switches) now
  write the global `~/.config/opencode/guildhall.jsonc` instead of the
  project `.opencode/guildhall.jsonc`; the project file is never written and
  still overrides global on reads.
- Renamed the shipped example preset `omo-free` to `custom-free` in
  `guildhall.example.jsonc` (update any `"preset": "omo-free"` selector;
  no behavior change). The upstream oh-my-opencode-slim `omo-free`
  provenance text is unchanged.

## [1.3.0] - 2026-12-20

### Fixed

- Done commands now inherit the user's toolchain location environment
  (curated `scrubEnv` allowlist: `CARGO_TARGET_DIR`, `GOMODCACHE`,
  `GOCACHE`, `GOROOT`, `JAVA_HOME`, `PNPM_HOME`, `BUN_INSTALL`,
  `GRADLE_USER_HOME`, `DOTNET_ROOT`, `NUGET_PACKAGES`, `PIP_CACHE_DIR`,
  `UV_CACHE_DIR`, `CONDA_PREFIX`, `VIRTUAL_ENV`, `PYENV_ROOT`, `NVM_DIR`,
  `VOLTA_HOME`, `MISE_DATA_DIR`, `ASDF_DATA_DIR`, `XDG_*_HOME`), plus a
  config `envPassthrough: string[]` escape hatch (default `[]`) for
  anything the curated list lacks — secret-named and loader/code-exec
  hook variables stay hard-denied even when listed there (ADR 0004). In
  isolated worktrees `CARGO_TARGET_DIR` gains a per-node
  `guildhall-<runId>-<nodeId>` subdirectory; in the shared tree it
  passes verbatim.
- Unsupported model variants are now dropped to the host default (bare
  `provider/model` ref; there is no `#auto` special case) instead of
  looping failed dispatches (`Model "..." has no variants. Omit the
  variant.` previously classified `other`, never advanced the chain, and
  was re-dispatched with the same `#variant` until attempts burned). The
  single setup `model.list()` catalog now also maps each model to its
  supported `variants[].id` set — a present-but-empty `variants: []` is
  authoritative, a missing field/model or a failed catalog fails open —
  and a sanitized copy of the resolved config (tier models, agent-model
  heads/chains, custom-agent models; never the shared cached config, and
  never your file) sheds unsupported suffixes at setup and on every poll,
  with a warning/toast per distinct drop. A reactive backstop covers
  catalog misses: host variant rejections (sync tool error, async
  execution failure, the retry hook, and `guild_task` spawns) strip to
  bare, are learned in a process-lifetime strip-set consulted at every
  stamp/pick/switch, and retry the same model/entry without consuming a
  fallback chain entry. Supported variants (e.g. muse-ember `#high`) are
  preserved unchanged.

### Added

- Journeyman agent: a built-in general-purpose subagent across the guild
  trades with a broad edit/shell lane (host defaults plus edit allow,
  `subagent` denied), guided by the new bundled `craft` skill, which fuses
  type-first vertical-slice design, measure-first performance discipline and
  ruthless simplicity. Wired through config grants, the sidebar roster, the
  JSON schema, docs and tests, and granted `craft` by default.
- New `/stop-all` command that halts every Guildhall run immediately: every
  run under the runs directory plus the configured run is stopped with `/stop`
  semantics (bound child sessions interrupted, remaining nodes cancelled, one
  `run_stopped` per newly stopped run). It is idempotent and reports an honest
  nothing-to-stop outcome when no run has started; bare `/stop` and
  `/stop <plan>` keep their one-run meaning.
- External trigger inbox (backlog #1, altered form), **disabled by
  default**: an operator-owned forwarder (webhook receiver, cron job, or
  issue poller) drops one signed JSON envelope per delivery into
  `<workspace>/.guild/triggers/inbox/`; `pollTriggerInbox`
  (`src/adapter/plugin.ts:621`) validates it (canonical payload/hash and
  timing-safe HMAC-SHA256 in `src/core/trigger.ts:80-124`) and launches
  exactly one quest per delivery, failing closed on bad/missing
  signatures and duplicate/conflicting deliveryIds. There is no inbound
  HTTP surface (`src/core/trigger.ts:5-7`), so the file inbox is the
  transport. Config: `triggers.enabled` (default false),
  `triggers.tokenEnv` (`GUILDHALL_TRIGGER_TOKEN`), `triggers.pollMs`
  (2000) (`src/core/config.ts:1397-1400`).
- Typed artifact v1 (backlog #2): `summary.json` is now built by the pure
  `src/core/artifact.ts` (`SUMMARY_SCHEMA_VERSION = 1` at `:22`). All
  legacy v0 fields keep their exact names/types; v1 adds `schemaVersion`,
  `artifactId`, `epoch`, `headSha`, and `gates {counts, perNode}`
  (`src/core/artifact.ts:47-62`), additive within the major, with an
  absent version meaning legacy v0 (`src/core/artifact.ts:87-92`). PR
  creation stays absent (no push/remote surface,
  `src/core/artifact.ts:13-15,61-62`); a human merges
  `guild/<runId>/result` explicitly.
- Gate layer taxonomy, correction detector, and prose eval (backlog #7),
  all **v1 per explicit decisions**: `gate_result` gains an optional
  `layer` (`static-analysis` | `verification` | `script` | `unknown`,
  `LEDGER_VERSION` unchanged) stamped by classifying the executed done
  command (package runners coarsely `script`); older ledgers derive it
  from the contemporaneous `spec.done`, and `guild_graph status` prints
  one aggregate `gates: …` line over sibling runs. The correction
  detector is **detector-only**: identical deterministic verdict-format
  failure notes ≥2 within one fingerprint segment surface a
  `correction candidate <nodeId>: same failure <n>x - consider a script
  node` status line (worker summaries never count; exit codes stay
  distinct per the generated text) — no promotion event and no automatic
  script generation. Prose eval is **structural-only**:
  `eval/check-prose.mjs` (exists/non-empty/≤64 KiB/no placeholders/names
  evidence) backs `suites/guildhall/prose.yaml` and the
  `guildhall-prose1/2` Gauntlet profiles; no rubric, no model calls.
- Per-bucket one-shot trust reporting (backlog #3), **reporting by
  default, with an opt-in gate**: `guild_graph status` prints one
  `trust <nodeId>: one-shot <k>/<n> (n=<n>)` line per eligible
  current-plan node (`-` when n=0), aggregated over every run directory
  under the runs dir (archives included) by the pure `src/core/trust.ts`
  aggregator. A settlement counts only when gate-proven (passing
  `gate_result` for its latest attempt in its segment, provenance
  direct or review-approved); arbiter-disabled, scout and no-`done`
  settlements never count, and segments restart at `run_epoch` and
  fingerprint-changing amendments. `node_done` events now carry an
  optional structured `provenance` field (legacy ledgers fall back to
  the existing review note texts).
- Trust-gate enforcement (backlog #3): when `trust.minOneShotRate` is
  configured (> 0), `evaluateTrustGate` (`src/core/trust.ts:77-86`)
  returns `breach` iff the bucket's one-shot rate is strictly below the
  threshold (equality passes) once at least `trust.minSamples`
  settlements exist (default 5, `src/core/trust.ts:61`; keys
  `trust.minOneShotRate`/`trust.minSamples` in `src/core/config.ts`).
  A breach withholds the brief before any workspace side effects; the
  node stays ready and no attempt is consumed. Unset/0 keeps the gate
  off and reporting continues as before. The gate only withholds —
  nothing graduates a loop to unattended execution.
- Advisory measurable-goal fields (backlog #5): nodes may carry
  optional `metric`, `target` and operator-prefixed `threshold`
  strings (`target`/`threshold` require `metric`; non-string or
  empty values are rejected by the plan parser). They are shown to
  the worker and the Arbiter as a `Measure:` line and included in
  the node fingerprint only when present (existing hashes for plans
  without them are unchanged), but they are never judged: the `done`
  command's exit 0 remains the only gate.
- Baseline verifiability probe (backlog #6), default on with no config
  flag: before a node's first brief the server dry-runs its `done`
  command on the untouched tree (attempt 1 only, same policy, scrubbed
  environment and 300 s timeout). A baseline pass — or a policy refusal —
  withholds the brief and leaves the node ready, recording a
  `note_added` (never a `gate_result`) with evidence in `probe.log`; a
  baseline failure hands the brief out as before. Probe writes are
  absorbed into the tamper baseline, taken right after the probe.
- Free-model visibility (backlog #9), **warn-only by explicit decision**:
  at plugin setup and on every config poll, every configured model ref
  (tier chains, agent chains, custom-agent models) is classified against
  the host `model.list()` pricing registry. Paid models and models with
  unknown pricing (absent from the registry, empty cost, registry
  unavailable) are reported via `console.warn` and one guarded warning
  toast per distinct report; a run seeded afterwards records
  `degradation(paid_model_configured)` / `degradation(unknown_model_pricing)`
  in its ledger and summary. Nothing is filtered, rejected, or mutated: a
  paid model still dispatches exactly as before. No config toggle and no
  schema change.
- Retry re-briefing (backlog #4): a retried node is now re-briefed with
  its own latest failure. The ledger fold carries the latest failure note
  (`lastFailureNote`) from the `note_added` sibling of `node_failed`
  (both orderings: note-before-failure for integrate/review verdicts and
  note-after-failure for provider/verdict notes; a successful outcome
  never promotes a note, and an amendment clears it). The retry brief
  quotes that note — capped at 150 tokens — in a
  `<data kind="prior-failure">` block under a "Previous attempt" heading
  between Constraints and dependency inputs, the highest-priority section
  under the brief budget; a done-command failure quotes only the verdict
  note (exit code + evidence path), never the log or the worker summary
  alongside it. Stall timeouts now record a failure note too (they did
  not before). `guild_task` retries carry the prior error the same way,
  in memory only (task records are not ledgered).

### Fixed

- Model fallback for run-graph nodes now actually advances on provider
  failures. A failed child execution is classified first: only a
  provider/quota error (HTTP status, provider/network/quota markers) is
  recorded as `failed(provider)` and advances the combined agent ++ tier
  chain; worker/user errors are recorded as `failed(not_run)` and retry the
  same chain entry. After a provider failure the dispatching session is
  nudged through the injection gate to call `guild_graph next` and
  re-dispatch the node, so a synchronous "usage limit reached" tool error no
  longer ends the turn with the node stuck. A `session.execution.failed`
  event that races ahead of the dispatch bind is buffered (bounded) and
  replayed on bind instead of being dropped, and a flattened event envelope
  is accepted. The advance stays bounded by chain length and `maxAttempts`;
  an exhausted chain still refuses further dispatches. README and
  `docs/spec.md` section 7 now describe this orchestrator-mediated behavior
  instead of claiming an automatic retry.
- Automatic in-session fallback via retry-hook model switching: a `retry`
  session hook now steers provider failures on bound node sessions onto the
  next entry of the combined agent ++ tier chain (`session.switchModel`,
  bounded by an in-memory per-session tried set, a ~2s switch timeout, and
  never throwing into the host retry loop), so per-agent fallback chains fail
  over while the host retries instead of after a terminal failure. A host
  `{retry:false}` decision flips to `{retry:true, delay:500}` only when a
  switch onto an untried model succeeded; non-provider errors and unrelated
  sessions are untouched. The existing graph-level nudge remains the fallback
  for terminal failures.

## [1.2.0] - 2026-12-13

### Added

- Per-agent model fallback chains: `agents.<id>.model` (built-in or
  custom) now accepts an array in addition to a scalar string. The first
  entry stays the registered pin; the remaining entries are tried on
  provider failure before the tier chain (one combined, deduped chain —
  agent chain then tier chain — indexed by the provider-failure count,
  with tier `backoffMs` indexed by the combined position). Scalars still
  resolve to a one-element chain, and merges (global/project/preset)
  replace a scalar or array wholesale. A commented
  `guildhall.example.jsonc` (repo root, not auto-discovered) shows scalar,
  array, custom-agent, tier, and preset forms.
- `omo-free` preset in `guildhall.example.jsonc`: adapts
  oh-my-opencode-slim's `omo-free` preset (slim orchestrator/oracle/
  explorer/designer/fixer/observer -> guildmaster/arbiter/scout/
  artificer/construct/chronicler) as per-agent free-model fallback chains,
  with slim `fallback.maxRetries: 6` mapped to `caps.maxAttempts: 6`.
  The slim `council` agent and `cartographer` are omitted, and slim
  per-agent skills are not mapped (Guildhall skill grants stay default).
- Per-agent model variants: `agents.<id>.variant` (agent-level) applies to
  chain entries lacking their own variant; per-entry `{id, variant}`
  objects and `provider/model#variant` strings count as entry-level and
  win, and chains resolve to `provider/model#variant` strings (deduped
  after normalization, keyed on the full ref). The `omo-free` example
  preset assigns scout/chronicler `low`, artificer `medium`, and
  construct/arbiter/guildmaster `high` **only on the verified
  `opencode/muse-ember-1.1-free` head** (per-entry `{id, variant}` form);
  every fallback entry is a bare plain string with no `#variant` suffix
  and the preset uses no agent-level `variant` (which normalization
  would suffix onto fallbacks), since fallback variant support is
  unverified. Cartographer is omitted entirely, pending a head model
  (no variant faked). Host/driver handling of a variant a model does
  not define is unverified (the host `Model.Ref.parse` accepts any
  non-empty variant; driver behavior was not verified live).
- Fixed: `docs/spec.md` section 9 now distinguishes config
  normalization (agent-level variant applies to entries lacking their
  own — unchanged) from preset assignment policy (heads only, fallbacks
  bare), and the `omo-free` tests resolve the shipped example
  unconditionally asserting bare fallbacks.

### Fixed

- Test-suite timeouts/collection: `vitest.config.ts` now scopes
  collection with `include: ['test/**/*.test.ts']` (all 32 suites live
  under `test/**`), so a custom `exclude` no longer replaces Vitest's
  defaults and crawls `.git/`, `dist/`, `.guild/runs/`, `.scratch/` or
  `.ak/` in the main checkout. The mock-host lifecycle tests also fold
  their two `git config` spawns into `-c user.email`/`user.name` flags
  on the commit itself, and carry a targeted 30s per-test timeout:
  their intrinsic git-spawn setup measures 2.8–4.5s under parallel load
  and occasionally exceeded the 5s default (observed 5.484s). The
  `fires review-pending…` lifecycle test likewise timed out at 5s
  (5.756s reported) in a done-gate run, so it and its three slowest
  same-describe siblings (3.400s/2.639s/1.736s in that run) carry the
  same targeted 30s timeout. No
  production behaviour changes; assertions unchanged.

## [1.1.1] - 2026-12-12

### Fixed

- npm-installed plugin failed to load (`gpt-tokenizer` was a
  devDependency but is imported at runtime by the skill/cold-start
  accounting; moved to dependencies).

## [1.1.0] - 2026-12-12

### Added

- Interactive TUI sidebar: expandable agent sections with per-agent
  session counts, click a session to open that subagent's view, hover
  painting on agent and session rows, custom-agent rows, and a State
  toggle row in the expanded agent view.
- Live agent toggles: the ~2 s `guildhall.jsonc` config poll applies
  enable/disable changes to built-in and custom agents without a
  restart.
- Per-agent model pins: `agents.<id>` accepts `{ enabled, model }`,
  applied live (with clearing) via the same poll.
- Custom agents in `guildhall.jsonc`: any non-built-in `agents.<id>`
  with a `description` and `system` prompt registers as an agent;
  built-ins accept `prompt` (replace) and `promptAppend` overrides.
- `/preset` switcher command plus a sidebar Preset row: switching
  persists the top-level `preset` selector and applies live.
- All six bundled skills wired for host registration (`interview`,
  `to-graph`, `handoff`, plus newly added `tdd`, `verify`, `debug`),
  gated by the per-agent `skills` grants.
- Lifecycle notifications as toasts, with a `notifications` toggle in
  `guildhall.jsonc` (default on).
- `guild_task`: ad-hoc background tasks outside run graphs.

### Changed

- Agent renames: `designer` is now `artificer` and `observer` is now
  `chronicler`; the old config keys still work as aliases (with a
  deprecation warning).
- The `reviewer` agent is removed: `arbiter` is now the sole
  default-on reviewer, and `agents.reviewer` config aliases to
  `arbiter`.
- Package renamed from `opencode-guildhall` to
  `@hamzahraihan/guildhall` for npm publishing (the plugin id
  `guildhall` is unchanged).

## [1.0.0] - 2026-12-10

First stable release. Guildhall plans work as a dependency graph, runs
nodes in parallel through OpenCode's native background subagents, verifies
each node deterministically, and keeps an append-only ledger so a run
survives a dead session.

### Added

- Graph core: node states (`pending`/`ready`/`running`/`verifying`/
  `done`/`failed`/`skipped`/`cancelled`), `runWhen` conditions, caps,
  fingerprints, write-set scheduler, and a pure fold over the ledger.
- Ledger: append-only `events.jsonl` with snapshots, gzipped archives,
  a heartbeat lease (one writer), and redaction of secrets.
- Adapter: `guild_graph` (next/status/brief/review) and `guild_report`
  tools; agents Guildmaster, Scout, Construct, Reviewer, and opt-in
  Arbiter; `/plan`, `/execute`, quest mode (cue or `/quest`), and `/stop`.
- Deterministic verification: server-side `done` commands under a
  policy allowlist (quest runs refuse non-allowlisted commands), shell
  boundary enforcement, protected-path and write-set tamper checks.
- Tier chains: model fallback with backoff on provider errors, recorded
  per attempt in the ledger.
- Independent review for high-risk, no-`done`, and unsandboxed nodes.
- Launch hooks: stall nudges (2, then `failed(timeout)`), one injection
  gate for internal prompts, 32 KB tool-output truncation with full
  text under node artifacts, and a one-line post-compaction pointer.
- Run lifecycle: resume with orphan sweep, `/stop` cancellation,
  `execution:` status header, token-usage events from host session
  totals with run/per-node token budgets (`over_budget`).
- Optional integrations behind capability flags: git-worktree
  `Workspace` with deterministic `integrate` merges, and agentbox
  `Sandbox` (native and WSL-staged) confining `done` commands. Both
  degrade honestly to null + a `degradation` ledger event when absent.
- `guildhall.jsonc` configuration (project > global > defaults) with
  validation, warnings for unknown keys, and hard errors naming keys.
- TUI sidebar widget showing resolved config and run status.
- Cold-start token-budget gate in CI (1,163 / 3,000 tokens) and a
  Gauntlet evaluation suite comparing configuration changes via
  ledgers.
