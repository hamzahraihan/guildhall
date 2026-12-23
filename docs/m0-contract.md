# M0 host contract

Status: verified against OpenCode v2.4.3 (`@opencode/cli`, Windows 11, pwsh) with plugin SDK `@opencode/plugin` 2.0.12 at `C:\Users\Asep Saepuloh\.config\opencode\node_modules\@opencode\plugin`. Evidence: the SDK type declarations (`dist/promise/*.d.ts`), the running server's OpenAPI document (`GET /openapi.json`), and the live diamond run of 2026-12-09 (issue #1, see the last section).

## Plugin API shape

The v2 plugin API is `define(plugin)` from `@opencode/plugin/promise`: `Plugin = { id: string, setup(context) => Cleanup | void }`. This is a domain-object API, not v1 hooks. `setup` receives domains: `app`, `location`, `options`, `agent`, `aisdk`, `command`, `event`, `experimental.terminal`, `integration`, `mcp`, `model`, `generate`, `permission`, `plugin`, `provider`, `reference`, `rpc`, `session`, `shell`, `skill`, `storage`, `tool`, `vcs`, `websearch`, `worktree`.

Registration is `transform(editor, callback)` for each domain and `hook(name, callback)` for hookable domains; both return `{ dispose }` registrations. `PluginOptions` is `Readonly<Record<string, any>>`: free-form values from the plugin's entry in the OpenCode config.

## Decision matrix (spec section 14)

| Question | Answer | Evidence | Decision |
| --- | --- | --- | --- |
| Can a plugin register agents? | Yes. `AgentEditor` has no `add`, but `update(id, draft)` creates the agent when the id is absent. | `agent.d.ts`; docs/build/plugins server page ("The update method creates the agent if it does not exist"); live-verified 2026-12-09 | Register the three default agents from `setup()` via `agent.transform` + `editor.update`. No opencode.json `agents` map needed. |
| Can a before-execute hook edit `subagent` input? | Yes. `execute.before` receives mutable `{ tool: string, sessionID, agent, messageID, id, input: unknown }`. | `tool.d.ts` `ToolHooks` | Hook `execute.before`, match the subagent tool name from `tool.list()`, inject the brief into `input`. |
| Can a model be set per call? | Yes. `session.create` accepts `model: Model.Ref` and `agent: Agent.ID`, and `session.switchModel` exists. | `/api/session` request body | Set the tier's model at child-session creation. |
| Is the child session id readable? | Yes. `session.create({ parentID })` returns the child `Session.Info` with its `id` (idempotent when `id` is passed). | `/api/session` request body; `session.d.ts` | Bind the node to the child session id at dispatch. |
| Does the host deliver completions to the parent? | Yes. "Each time the child finishes running, it sends its last reply to the parent as a `<background-result kind="subagent">` message and wakes the parent, unless the parent has a staged revert." | `/api/session` request body | Consume the completion; keep `graph status` plus the stall nudge as the safety net. |
| Are idle and error events exposed? | Yes. From the host's event manifest (`@opencode/schema/dist/event-manifest.d.ts`): completion is `session.execution.succeeded` (with `.started`, `.failed`, `.interrupted`); idle is `session.idle` and `session.status` (status type `idle`/`retry`/…); there is no `session.error` — failures surface as `session.execution.failed`, `session.step.failed`, `session.tool.failed`, `session.retry.scheduled`. Live behavior confirmed 2026-12-09: each child completion woke the Guildmaster. | `event-manifest.d.ts`; `event.d.ts`; live run | Subscribe via `event.subscribe`; treat `session.execution.*` as the child lifecycle signal. Subscriber-level capture against a live stream is still pending (the run server's INFO log did not carry session events); do not block on it before #9/#11. |
| Can the prompt hook rewrite a message? | Yes. `SessionHooks.prompt` receives `{ prompt: SessionPrompt, ... }` with a mutable `prompt`. | `session.d.ts` | Rewrite the cue word (`/quest`) in the prompt hook. |
| Can permissions deny `subagent` to workers? | Yes. `Agent.Info.permissions` is `[{ action, resource, effect: allow \| deny \| ask }]`, `session.create` accepts `permissions` (child inherits the parent's rules unless passed), and the `permission.evaluate` hook can mutate the effect. | `agent.d.ts`, `session.d.ts`, `permission.d.ts` | Deny `subagent` on the Construct's ruleset and pass it at child creation; keep the evaluate hook as a backstop. |
| Is the shell hook mutable? | Yes. `create.before` receives mutable `{ command, cwd, timeout, shell, env }`. | `shell.d.ts` | Use it to enforce the `done` policy and scrub the environment. |
| Subagent depth default, minimum host version | Depth is 1 in this deployment. Minimum host version: v2.4.3. | Environment | Record depth 1; pin host ≥ 2.4.3. |

## Other verified facts

- Tools are registered through `ToolDomain.transform(ToolEditor { list, get, namespace, add, update, remove })`. `Tool.Info = { name, input, description, execute(input, ctx), output?, options?: { namespace?, permission?, codemode?, pinned? } }`. `Tool.Context = { sessionID, agent, messageID, id, progress }`; the plugin context adds `signal` and a `progress` promise.
- **Live finding (2026-12-09): a tool that returns `output` but declares no `output` schema has its result rejected host-side** ("declared output without an output schema") — in Code Mode the model sees a rejection even though the tool's side effects ran. Both Guildhall tools now declare `output: { type: "object", properties: { output: { type: "string" } }, required: ["output"] }` and results reach the model.
- `app.version` is a string (e.g. `"2.4.3"`); `setup()` refuses hosts older than 2.4.3 with a clear error (`assertHostVersion` in `src/adapter/plugin.ts`).
- Plugin package loading from a local directory works via the package's `exports["."]` entrypoint, referenced from `opencode.json` as `{ "package": "<abs-path>", "options": {...} }` (verified live in a scratch project; `opencode plugin list` shows it as `guildhall`). Project config lives at the project root or under `.opencode/`; config edits reload live.
- `session.prompt` and `session.synthetic` both accept `{ id?, text, files?, agents?, skills?, metadata?, delivery?: "steer" | "queue", resume? }`. `resume: false` queues without starting the agent. `synthetic` adds a `description` and is the injection path with a short transcript label; both are idempotent on `id`.
- `session.shell`, `session.command`, `session.interrupt`, `session.wait`, `session.background`, `session.compact`, `session.move`, `session.switchAgent`, `session.switchModel` exist on the server, so the plugin can drive sessions without the CLI.
- `WorktreeDomain` lets a plugin register a worktree implementation (`create/remove/list` with an `AbortSignal`); later registrations win. `VcsDomain` likewise for VCS implementations. The host's own worktree API (`/api/worktree`) takes `{ projectID, from?, branch?, directory?, name? }`.
- `CommandEditor.add` lets a plugin register commands, so `/quest` can be a plugin command instead of only a cue word. **Verified live (issue #5, 2026-12-09):** plugin-registered `/plan` and `/execute` fire under `opencode run`; the command handler's `session.prompt({ sessionID, text, delivery })` delivers the template into the invoking session. `/plan` wrote a parser-valid plan and `/execute <name>` drove it to `done` (gate exit 0) in a scratch project.
- **Tier-chain dispatch (verified live, issue #7, 2026-12-09):** the built-in
  `subagent` tool accepts a `model` input field mutated by an `execute.before`
  hook — no schema rejection. An unavailable model fails **synchronously**
  inside the tool call ("Model X is not available"), surfacing as a tool
  `execute.after` error (`{ status: "error" }`), *not* as
  `session.execution.failed` (no child session ever exists). Guildhall
  therefore records the provider failure from the hook's pending binding on
  `execute.after` error, and from `session.execution.failed` for failures
  inside a started child session. The model actually tried per attempt is
  recorded on `node_dispatched` (tracker lookup at report time).
- **Shell-boundary done-policy enforcement (verified live, issue #8,
  2026-12-09):** the `shell` domain's `create.before` hook input is
  `{ command, cwd, timeout, shell, env }` with **no session/agent
  attribution**, so per-node enforcement cannot live there. The host `shell`
  *tool* hooks (`execute.before`/`execute.after`) do carry `sessionID`, so
  Guildhall attributes the call via its dispatch tracker (or the ledger's
  bound session) and applies the done policy there: refused commands throw
  before execution and are audited as `note_added`; allowed calls get
  `timeout` (milliseconds, host-side) set to 300 s and their redacted output
  stored under the node's `artifacts/`. `create.before` is still used for
  Guildhall-owned trees (cwd under the runs dir): timeout + env scrub. Host
  shell env is scrubbed only when the tool input carries `env` or the cwd is
  under a Guildhall tree.
- **Run lifecycle (verified live, issue #9, 2026-12-09):**
  `session.interrupt({ sessionID })` exists on the SessionDomain; `/stop`
  uses it on bound child sessions before appending `run_stopped`. The writer
  lease is a `lock.json` in the run dir (heartbeat 15 s, stale 60 s): a second
  plugin process (`opencode run --standalone`) on the same run received the
  read-only refusal verbatim while `status` kept working. Sessions on the
  *same* service share one plugin instance and lease owner, so the lease
  bites across processes; within one service the serializer already
  single-writes. `/stop` against an already-finished run appends nothing.
- **Independent review (verified live, issue #10, 2026-12-09):** flagged
  `done` verdicts (risk high, no done command, or an unsandboxed run) park in
  `verifying`; `guild_graph next` emits `review: <id> agent=arbiter`. The
  arbiter is the sole, default-on reviewer: a separate read-only subagent
  registered through the agent editor exactly like the other Guildhall
  agents (no further host surface needed); it gets the original brief,
  report, changed paths, and done evidence as data blocks and records its
  verdict via a `guild_graph` action. Approve completes the node, reject
  fails it. The former built-in `reviewer` agent was removed;
  `agents.reviewer` remains as a deprecated alias mapping onto `arbiter`.
- **Launch hooks (verified live, issue #11, 2026-12-10):** the
  `execute.after` tool hook's result is mutable in place - replacing a
  node-attributed call's oversized (>32 KB) output with a truncated head
  plus a pointer line reaches the worker session (proven live: the worker
  echoed "32 KB truncated" and found the full text under its artifacts).
  Compaction is observable via the `model.request` session hook
  (`kind: "compaction"`); the `compaction` hook itself is a
  context-builder, not a completion event, so the one-line pointer is
  appended by the next `prompt` hook for that session. Internal prompts
  (command templates, stall nudges) go through the plugin's own
  `InjectionGate` before `session.prompt`.
- **Worktree workspace (verified live, issue #12, 2026-12-10):** with the
  plugin loaded in a git repo, the host's `shell` tool accepts a `workdir`
  the plugin sets per node from its execute.before hook, so attributed
  worker shell calls run inside the node's own `git worktree` (branch
  `guild/<runId>/<nodeId>`; `git worktree add` invoked plugin-side via
  spawnSync — no host worktree API needed). Node work is committed to the
  branch by the plugin at report/approve time; merges into
  `guild/<runId>/result` are plugin-side `git merge` calls (the shell
  policy refuses worker-side merges anyway), atomic per integrate brief.
  Repos with no commits keep shared-tree scheduling (unborn HEAD cannot
  branch). Live diamond: parallel constructs isolated, main tree untouched,
  result branch carried both files, summary listed all branches.
- **Agentbox sandbox (verified live, issue #13, 2026-12-10):** startup
  detection is async (native `agentbox --version` + `doctor`, else the WSL
  route via `wsl.exe`); capability flags come from the real binary
  (bubblewrap/landlock ok, `--net` exposed). The binary's process exit does
  not reliably propagate command failure — the `--json` NDJSON stream's
  final `exited` event is the truth (missing event fails closed). Denials
  are detected from stderr patterns (read-only file system, permission
  denied) and logged to the ledger with the command; writes that are
  silently contained (e.g. to a throwaway `$HOME`) leave no trace, and the
  violations log stayed empty on 0.1.0. Bubblewrap cannot chdir into drvfs
  (`/mnt/<drive>`) paths, so the WSL route stages a native copy under
  `$HOME/.guildhall-stage/` and discards gate writes; only shell-safe env
  values (no whitespace/`;`/`\`/drive-colons) are forwarded, because
  `wsl.exe` argv re-joining otherwise corrupts the inner command (a bare
  `/usr/bin/env` false pass, root-caused in the issue #13 demo).
- **TUI sidebar slots (verified by import + plugin list, issue #15,
  2026-12-10):** the SDK's `SlotMap` publishes `sidebar.content` and
  `sidebar.footer` (each receiving the active `sessionID`); a plugin claims
  one via `ctx.ui.slot({ append: 'sidebar.content', render })` from a
  separate TUI entry (`Plugin.define` from `@opencode/plugin/tui`, exposed
  as the package's `./tui` export; oh-my-opencode-slim's preset row uses the
  same mechanism). Guildhall's entry (`guildhall:tui`) imports cleanly under
  Bun and the host lists the package local; the rendered block itself was
  not captured headlessly (no interactive TUI in the demo environment), so
  visual verification is unit/mock evidence. `@opentui/solid` needs
  solid-js 1.x (`onMount`); solid-js 2.x breaks the import.
- **Preset-picker keyboard navigation (issue #21, stories 24-25):** probed
  2026-12-23 against the installed packages, not a live TUI session. The
  `@opentui/solid` export `useKeyboard` exists at runtime (imported from
  `node_modules/@opentui/solid`, exported as a function; it subscribes to
  `renderer.keyInput`'s `keypress`/`keyrelease` events). The host renderer
  type (`CliRenderer`) exposes `keyInput` with `on`/`off` (SDK type
  declarations; present on the opentui test renderer). `ctx.keymap` and
  `ctx.ui.dialog` exist in the installed host type declarations
  (`@opencode/plugin/dist/tui/context.d.ts`) but are **unverified** at
  runtime - this widget does not consume them. Guildhall's sidebar registers
  the keyboard hook only when both `useKeyboard` and `renderer.keyInput` are
  present (structural probe, like `useMouse`); with the picker open,
  ArrowUp/ArrowDown move the selection, Enter switches through the same
  `writePreset` path as a click, and Escape closes it. Without those slices
  the picker keeps its mouse-only behavior byte-for-byte. Slot content has no
  focus mechanism, so the picker still opens by mouse only. No live
  interactive TUI was available, so this is unit/test-renderer evidence.
- **Token usage accounting (verified live, 2026-12-10):** the plugin API's
  `context.session.get({ sessionID })` returns `Session.Info` with
  `tokens: TokenUsageInfo` (`{ input, output, reasoning, cache: { read,
  write } }`) and `cost`. The host's `total()` sums every component
  including cache reads/writes; Guildhall records that total. Live demo: a
  construct node's `guild_report` recorded 53,816 tokens at report time and
  the finish-time top-up brought the ledger to the session's final 90,577 —
  the steps that finish a child session land after its report, so the
  report-time read alone undercounts.
- Child sessions inherit the parent's `metadata` and permission rules unless overridden.
- Session status, messages, diffs, context and inbox are all readable over REST, so a dead orchestrator can be reconstructed from the host as well as from the ledger.

## Operational pointers

- **Host log:** `~/.local/share/opencode/log/opencode.log` (Windows: `%USERPROFILE%\.local\share\opencode\log\opencode.log`). `role=server` covers sessions/plugins/permissions/tools; `role=cli` covers client startup. Plugin load failures appear as WARN `failed to load plugin` with an `err_<id>` ref. INFO level may not carry `session.*` event lines for `opencode run`.
- **Session store:** `~/.local/share/opencode/opencode.db` is a SQLite database; current installs keep sessions in `session_v2` (the legacy `session` table may be stale/empty). Observed 2026-12-12: ~4.68 GiB, 724 sessions — query metadata/counts read-only, do not dump message/blob contents wholesale.
- **Shared background service:** OpenCode clients connect to one shared service that owns config/plugins/permissions/tools. A long-running service/TUI can serve stale plugin state (e.g. agents listed but plugin missing from its list, or a previously failed package load never retried) even after config edits; use `opencode service status` / `opencode service restart` (`opencode --standalone` for an isolated fresh server) and start a fresh TUI window to pick up plugin/TUI changes.
- **Plugin package cache:** npm-loaded plugins are installed under `~/.cache/opencode/npm/<package>@latest/<generation>/node_modules/...`; a generation cached before a fix (e.g. missing runtime dependency) keeps failing until a fresh generation is fetched. Local-path package entries load from the checkout's `exports` entrypoint instead. Useful checks from the project directory: `opencode plugin list`, `opencode debug agents`, `opencode debug config`.
- **Config reload:** `opencode.json(c)` changes apply live (host watches config files, `/reload` forces full reload), but plugin setup-time decisions and TUI plugin entries may need a fresh service/TUI generation.

## Cold-start baseline

Measured 2026-12-09 on OpenCode v2.4.3 with a fixed tokenizer
(gpt-tokenizer 4.1.2, o200k_base; no chars/4 estimates anywhere).

Method. `opencode debug config` dumps config documents, not the prompt
surface, so the live numbers come from `opencode debug agents` (the resolved
agent list as the host serializes it) in two otherwise-identical scratch git
projects: bare (`{}` config) and with the guildhall plugin entry added.
Tool schemas have no debug dump; they are counted from the exact shipped
definitions (name + description + input/output schema JSON). The enforced
gate (`src/adapter/coldstart.ts`, `test/coldstart.test.ts`) charges each
agent's description + full system prompt and both tool schemas: **1,892
tokens** (seven agents since Artificer and Chronicler joined, default on like
Scout/Construct; Cartographer stays opt-in;
the gate test enforces ≤ 3,000). The live host-serialized delta is larger because it also carries
JSON field names and permission rules:

| Surface | Tokens |
|---|---|
| Bare `debug agents` dump | 15,487 |
| With guildhall | 16,316 |
| Agent delta (list above) | 829 |
| Tool schemas (guild_graph 131 + guild_report 132) | 263 |
| **Total live delta** | **1,092** |

Budget (spec section 13): at most 3,000 tokens over bare OpenCode. Both the
gate count (1,892) and the live delta (1,092) are within budget; headroom is
~1,108 tokens for the `/plan`, `/execute` and `/quest` command templates
(#5, #6), which the gate will catch if they grow. Skills contribute 0 (the
plugin registers none). Caveat: the shared service kept the plugin's agents
registered in a project after the plugin entry was removed from its config,
so the bare dump was taken in a fresh project that never loaded the plugin.

## Live diamond check (issue #1, 2026-12-09)

A scratch git repo (`G:\Temp\tmp\opencode\guildhall-live1`, throwaway) ran the full diamond on the real host: `opencode run --agent guildmaster --model opencode/muse-ember-1.1-free --auto`, plugin loaded from this repo via `opencode.jsonc`, plan at `.guild/plans/current.md` — scout root → alpha/beta constructs (parallel, disjoint writes) → merge (integrate role, read-only verification). Each construct's done command (`npm run test-a` / `test-b` / `test-all`) was allowlisted and re-run server-side by `guild_report`.

Result (second run, after the fixes below): all four nodes `done` on attempt 1; 29 ledger events with contiguous seqs; 3 `gate_result` events all exit 0; wall time 92 s (ledger timestamps 03:48:18–03:49:50 UTC); `alpha.txt` = exactly `ALPHA`, `beta.txt` = exactly `BETA` (byte-verified); `git status` showed only the two node outputs plus the harness transcript. Child sessions: scout `ses_da7154439ffdy5pTe50yzvcW0l`, alpha `ses_da714a81cffe0u0H5Wt9Kz2sLf`, beta `ses_da714a812ffezOE6AOQrpGk8Xa`, merge `ses_da7142f3dffen04qNBneiCUCJs`. The Guildmaster saw real `guild_graph` outputs and drove `next → brief → dispatch` without reading the ledger directly.

Three host-contract surprises found and fixed in the adapter during the first live run:

1. **Missing tool output schema** (above): results were rejected host-side while side effects applied. Fixed by declaring `output` on both tools.
2. **No tamper baseline**: the judge compared live `git status --porcelain` against the write set, so the harness's own untracked transcript file tripped `tampered` for the scout. Fixed: `guild_graph brief` snapshots the changed paths as the node's baseline; the judge only counts changes since the brief. Protected-path checks are unaffected.
3. **Ledger seq race**: parallel alpha/beta reports opened the store at the same seq and duplicated it, bricking later opens ("ledger out of order"). Fixed: all ledger open/append sequences serialize through one promise chain (`ToolsState.serialize`); the done command runs outside the lock and phase B re-opens the store fresh. Regression-tested with genuinely concurrent reports.

Known tradeoff, recorded deliberately: in a shared tree, sibling write sets excuse changed paths at report time (a parallel node's own files cannot be attributed by `git status`). A node writing a *dispatchable* sibling's files would not be flagged by the write-set check; protected paths always are. Isolated workspaces (issue #12) remove the need for the excuse.

Host version gate: `setup()` throws for hosts older than 2.4.3 or with an unparseable version string, before registering anything.
