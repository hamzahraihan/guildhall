# Stop every Guildhall run with /stop-all

Context: The user asked to add a command to stop every work by Guildhall, and chose (when asked) a NEW separate slash command over extending `/stop` or changing bare `/stop`. Today `/stop` (src/adapter/commands.ts) halts only one run: bare = the configured run, `/stop <plan>` = that named run, via `stopRun` in src/adapter/tools.ts (interrupts bound+ledger sessions, appends one `run_stopped`, fold cancels non-terminal nodes, idempotent). Plan/run name: `stop-all` (every later guild_graph/guild_report call passes plan:"stop-all"). Standing constraints: free models only; core/ has zero host imports and stays unchanged for this feature; cold-start token budget (3000, CI-gated) must stay green; smallest correct diff; existing /stop semantics unchanged.
Context: bug — with no plan, guild_graph next/status throws raw ENOENT and the Guildmaster prompt loops on it; fix-noplan-loop lands before impl-stop-all.

```guild-graph
nodes:
  - id: map-stop-all
    role: scout
    tier: standard
    risk: low
    maxAttempts: 2
    dependsOn: []
    writes: []
    goal: "READ-ONLY map for adding a new /stop-all command that stops EVERY Guildhall run, reusing the existing one-run /stop machinery. Trace with file/line citations: (a) src/adapter/commands.ts installGuildCommands - how plan/execute/stop/preset register, the GuildCommandsOptions.stopRun seam, and the prompt-the-invoker pattern; (b) src/adapter/tools.ts stopRun, resolveRunDeps (slug validation via isPlanName), GuildToolDeps.runsDir/runDir/childSessions/interruptSession, and ToolsState serialization/caches keyed by runDir; (c) src/adapter/plugin.ts guildCommandsOptions wiring (around line 1242) and toolDeps; (d) tests that assert the exact command list (test/commands.test.ts, test/lifecycle.test.ts /stop describes and mock-host helpers makeRoot/makeWriter) and test/coldstart.test.ts counting (commands vs agents/tools/skills); (e) README.md, CHANGELOG.md [Unreleased] and docs/spec.md command sections that enumerate /stop. END with: the exact files/lines to change, the smallest correct multi-run design (enumerate run dirs under runsDir union the configured run, dedupe, per-run stop, aggregate result; non-slug/non-directory entries; nothing-to-stop and already-stopped cases), how to avoid double-counting or double-interrupting the process-wide bound sessions across runs, and the test plan. Do NOT edit any file."
  - id: fix-noplan-loop
    role: construct
    tier: standard
    risk: high
    maxAttempts: 3
    dependsOn: [map-stop-all]
    writes: [src/adapter/tools.ts, src/adapter/agents.ts, test/no-plan.test.ts]
    protected: [src/core/**]
    done: npm run test -- test/no-plan.test.ts
    goal: "Fix the Guildmaster no-plan loop: in a project with no Guildhall plan, guild_graph next/status threw raw ENOENT (loadPlan statSync, tools.ts L2242) and the Guildmaster prompt unconditionally ordered guild_graph calls, so a guildmaster-default session looped on the identical failing call and degenerated into repeated tool-call fragments. (1) tools.ts graphTool: when the resolved plan file does not exist, return one graceful nothing-to-do message (output, not a throw) naming the missing plan/run, saying there is nothing to dispatch and not to retry guild_graph for that request; check planPath existence specifically so ENOENT from other paths still surfaces; apply to next/status and brief/review as one consistent behavior; existing-plan behavior unchanged. (2) agents.ts Guildmaster prompt: add the shortest guard that carries this meaning: drive the graph only for graph/execute/quest work or an in-progress run, answer ordinary requests without calling guild_graph, and never repeat the same guild_graph call in a loop when it reports no plan or nothing dispatchable (cold-start token budget is CI-gated, keep it tight). (3) New test/no-plan.test.ts proves: next and status with a missing plan file return the graceful message without throwing (brief/review likewise if handled), a repeated next returns the same message with no run dir created and nothing appended, and the GUILD_AGENTS guildmaster prompt contains the no-plan/anti-loop guard. (4) Run npm run typecheck and the FULL npm run test before reporting because the done gate runs only test/no-plan.test.ts; report flakes honestly with rerun evidence."
  - id: impl-stop-all
    role: construct
    tier: standard
    risk: high
    maxAttempts: 3
    dependsOn: [map-stop-all, fix-noplan-loop]
    writes: [src/adapter/commands.ts, src/adapter/tools.ts, src/adapter/plugin.ts, src/adapter/agents.ts, test/commands.test.ts, test/lifecycle.test.ts, test/coldstart.test.ts, test/stop-all.test.ts]
    protected: [src/core/**]
    done: npm run test -- test/stop-all.test.ts
    goal: "Implement the new /stop-all command with the smallest correct diff. Requirements: (1) commands.ts registers a `stop-all` command (always, like stop) whose description says it halts every Guildhall run immediately, interrupting child sessions and cancelling remaining nodes; GuildCommandsOptions gains a stopAllRuns seam; the handler prompts the invoker with the aggregate result and tells them every run is halted and will not advance (unwired host gets the honest not-wired message, mirroring /stop). (2) tools.ts exports stopAllRuns(baseDeps, state): enumerate every run directory under runsDir (baseDeps.runsDir ?? dirname(runDir)), union the configured runDir, dedupe by resolved runDir, sorted deterministic order, directories only, skip names stopRun/resolveRunDeps would reject; stop each run with existing /stop semantics (exactly one run_stopped per newly stopped run, already-stopped and nothing-to-stop runs reported without appending, ledger sessions plus process-bound sessions interrupted - a session shared across runs must not be counted twice in the aggregate); serialize through the existing ToolsState serializer; no runs directory or no runs yields one honest nothing-to-stop line. Refactor stopRun internals only as much as multi-run reuse requires; bare and named /stop behavior must not change. (3) plugin.ts wires stopAllRuns into guildCommandsOptions exactly like stopRun; agents.ts Guildmaster halt line mentions /stop-all for every run without growing it materially. (4) Tests: the new /stop-all coverage (two-started-runs lifecycle proving both fold to stopped with their sessions interrupted and run_stopped appended once per run, second-invocation idempotency where a second /stop-all appends nothing, the no-runs case, commands.test-style invocation/prompt assertions that stopAllRuns is invoked and prompted, and a mock-host /stop-all-prompt assertion following the existing /stop pattern) goes in the NEW file test/stop-all.test.ts; the exact-command-list assertions in test/commands.test.ts and test/lifecycle.test.ts are still updated to include 'stop-all'; before reporting done, run the FULL verification yourself (`npm run typecheck` and `npm run test`) because the node's done gate runs only test/stop-all.test.ts — report any flakes honestly with rerun evidence, never hide them."
  - id: docs-stop-all
    role: construct
    tier: fast
    risk: high
    maxAttempts: 2
    dependsOn: [impl-stop-all]
    writes: [README.md, CHANGELOG.md, docs/spec.md]
    protected: [src/**, test/**]
    goal: "Document /stop-all exactly as implemented (read the impl diff first; do not invent behavior): README command/lifecycle text gains /stop-all next to /stop (stops every run under the runs directory plus the configured run, interrupts bound child sessions, cancels remaining nodes, idempotent, honest nothing-to-stop outcome; bare /stop and /stop <plan> keep their one-run meaning); docs/spec.md command enumeration gains stop-all consistently; CHANGELOG.md gains an Added entry under [Unreleased] describing the new command. Keep diffs surgical: no other README/spec claims change, no version bump, no src or test edits (protected). If any doc already matches via another wording, adjust minimally and say where, and note that guild_graph with no plan returns a graceful nothing-to-do message instead of throwing."
```
