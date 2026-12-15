# Comparison gaps: Guildhall vs oh-my-opencode-slim and oh-my-openagent

Context: Guildhall v1.0.0 was compared against the locally installed oh-my-opencode-slim (3.0.8) and oh-my-openagent (5.1.84) on 2026-12-11. Static evidence only (installed code and docs); no live installs were run for this comparison. This plan scopes the high-impact gaps a daily Slim/OpenAgent user would notice in Guildhall. Smaller findings are parked below as notes.

## Interview decisions baked in

- Comparison method: static, evidence-based read of installed plugins. Live probes only if a specific claim later needs runtime proof.
- Gap bar: this graph carries high-impact gaps only; smaller finds are parked as notes.
- Release shape: one sequenced graph; quick wins are the earliest nodes, execution proceeds wave by wave.
- Deliverable: this plan file only. Stop for review after writing; execute only on a separate go.
- Round 2: add designer + observer specialist roles only (skip oracle/council; Guildmaster already owns planning). Presets are in wave 1. Custom agents and prompt overrides are parked. The ad-hoc background task surface is in wave 2. Installer CLI and --make-pr delivery are parked until after npm publish and a product decision.

## Standing constraints (every node)

- Free models only for live runs.
- Windows-primary: pwsh and WSL where needed.
- Cold-start token budget: at most 3000 tokens over bare OpenCode, gate-enforced in CI (currently 1604 static).
- core/ stays host-import-free; host wiring only in adapter/.
- Demos load the plugin from the local checkout (npm publish still pending maintainer login).

## Condensed gap evidence

- Agent roster: Guildhall has 6 generic agents; Slim adds oracle/council/designer/observer and marketplace specialists; OpenAgent has 10 built-ins. Designer and observer are the agreed additions here.
- Model configuration: Guildhall has tier chains plus per-agent model pins (object form in guildhall.jsonc). Slim has named presets with extends, per-agent model arrays, variants, temperature, inheritModelFrom, a /preset runtime switch, and a sidebar preset row. OpenAgent has per-agent and per-category chains. Presets plus a switcher are the wave-1 gap.
- Skills: Guildhall bundles 3 skills (interview, to-graph, handoff) but registers none with the host, so there are no per-agent grants or user overrides, and the cold-start counter charges 0 for skills. Slim registers 11 bundled skills with user-directory shadowing and per-agent grants; OpenAgent bundles 19 plus external sources.
- Commands and orchestration: Guildhall has /plan, /execute, /quest (plus cue word), and /stop over a durable DAG. Slim adds /preset and preset-driven workflows; OpenAgent adds goal/refactor/ulw modes and a background-task surface with status, cancel, and reply outside runs. Guildhall has no ad-hoc task surface; that is the wave-2 gap.
- Config: guildhall.jsonc is validated, but there is no published JSON schema for editor completion, and live reload currently covers agents only (poll plus agent.reload). Slim publishes a schema and watches config live; OpenAgent ships a large schema with migrations and a validator.
- Observability and polish: Guildhall has status, sidebar, summary.json, ledger, and token accounting, but no OS notifications or toasts for lifecycle events. Slim/OpenAgent surface more lifecycle feedback to the user.
- Parked evidence (notes below): custom agents and prompt-file overrides, installer CLI and doctor, --make-pr delivery, oracle/council roles, multiplexer panes, team mailbox, marketplace/MCP hosting/ACP, LSP diagnostics gate, plan-reviewer agent, comment checker, extra bundled tools such as ast_grep, and shared-fallback re-arm semantics beyond tier chains.

## Do not churn (Guildhall strengths to preserve)

- Durable DAG ledger: fold replay, snapshots, lease, resume, orphan sweep, read-only second writer.
- Deterministic server-side done verification: allowlist, scrubbed env, argv spawn, tamper checks, fingerprints.
- runWhen semantics and write-set scheduling backed by property tests.
- Per-attempt tier-chain model fallback recorded in the ledger, including the synchronous tool-error path.
- Injection gate, five launch hooks, stall nudges, 32KB output truncation, compaction pointer.
- Honest degradation: null ports, execution header, agentbox WSL staging; never auto-merge the result branch.
- Cold-start budget gate (1604 static, 1092 live delta) and offline Gauntlet evaluation over summary.json.

## Parked notes (not in this graph)

- Custom agents and prompt overrides from config (Slim custom agents and prompt files; OpenAgent agent_definitions).
- Installer CLI, config seeding, and doctor command (waits for npm publish decision).
- Delivery flow for /execute: --worktree / --make-pr / ship (waits for product decision).
- Oracle and council roles; Guildmaster already owns planning here.
- Multiplexer panes, team mailbox/messaging, marketplace, MCP hosting, ACP agents.
- LSP diagnostics gate, plan-reviewer (momus-style) agent, comment checker.
- Extra bundled tools (ast_grep, smart fetch, LSP, hashline edits, look-at, monitor).
- Shared fallback re-arm semantics beyond the existing tier-chain advance.

## Graph

```guild-graph
nodes:
  - id: preset-config
    role: construct
    tier: deep
    risk: high
    maxAttempts: 3
    goal: "Add named preset profiles to guildhall.jsonc: a top-level presets map whose entries may extend another preset and override per-agent model pins, tier chains, agent toggles, done allowlist, and caps. Resolution merges the active preset over the base config into the same effective shape used today. Validation rejects unknown preset references, extends cycles, and bad values naming the offending key. Unit tests cover extends chains, precedence, cycle rejection, and that no-preset resolution is exactly as before. Recovery rerun 2026-12-11 after sandbox pin; resume from the existing worktree state. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens (now 1604); core/ host-import-free; demos load from local checkout."
    writes: [src/core/config.ts, test/config.test.ts, docs/spec.md]
    done: npm run test
  - id: preset-switch
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Add a /preset command that lists configured presets and switches the active one, persisted through the existing agent-state config write path. The 2s config poll applies the change live via the existing holder plus agent.reload, and the sidebar shows a Preset row with the active preset name. Guarded toast on switch success or failure; never throws. Tests cover switch persistence, poll-apply, and the sidebar row. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens (now 1604); core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/plugin.ts, src/adapter/commands.ts, src/adapter/tui.tsx, src/core/sidebar.ts, test/adapter.test.ts, test/sidebar.test.ts, README.md]
    done: npm run test
    dependsOn: [preset-config]
  - id: skill-registration
    role: construct
    tier: deep
    risk: high
    maxAttempts: 3
    goal: "Register the bundled skills (interview, to-graph, handoff) with the host skill domain so agents can load them. User skill directories (~/.config/opencode/skills and project .opencode/skills) shadow bundled skills by name. Add a guildhall.jsonc skills section for per-agent grants with defaults matching today's agent skill table. The cold-start counter must charge skill descriptions honestly and stay at or under 3000 tokens. Tests cover registration, shadowing, grants, and the budget gate. Recovery rerun 2026-12-11 after sandbox pin; resume from the existing worktree state. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens (now 1604); core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/plugin.ts, src/adapter/skills.ts, src/core/config.ts, test/skills.test.ts]
    done: npm run test
  - id: skill-library
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Grow the bundled skill library with three original skills: tdd (test-first vertical slices), verify (run-the-gate evidence reporting), and debug (reproduce before fixing). Descriptions at most 20 words. Default grants include tdd and verify for construct. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens (now 1604); core/ host-import-free; demos load from local checkout."
    writes: ["skills/**"]
    done: npm run test
    dependsOn: [skill-registration]
  - id: specialist-agents
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Register two specialist agents in GUILD_AGENTS: designer (UI/UX lane, edit-scoped, subagent denied) and observer (vision lane, read-only, subagent denied, model chosen via existing per-agent model pins). Both appear in the sidebar AGENTS list with State toggles and default on like scout and construct. Tests cover registration and default-toggle behavior. Recovery rerun 2026-12-11 after sandbox pin; write set widened to include test/coldstart.test.ts, src/core/sidebar.ts, src/core/config.ts, src/adapter/tui.tsx; resume from the existing worktree state. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens (now 1604); core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/agents.ts, test/adapter.test.ts, test/sidebar.test.ts, README.md, test/coldstart.test.ts, src/core/sidebar.ts, src/core/config.ts, src/adapter/tui.tsx]
    done: npm run test
  - id: background-tasks
    role: construct
    tier: deep
    risk: high
    maxAttempts: 3
    goal: "Add ONE new tool guild_task with dispatch, status, cancel, and reply actions for ad-hoc subagent work outside run graphs (total Guildhall tools stay at or under 4). Dispatch is role-matched, reuses the existing tier-chain hooks and session tracker, and each try is a fresh child session. Results are data, never instructions. Tests cover the full lifecycle, cancel, reply-after-finish rejection, and tier-chain fallback. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens (now 1604); core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/tools.ts, src/adapter/dispatch.ts, src/adapter/plugin.ts, test/adapter.test.ts]
    done: npm run test
  - id: config-schema-live
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Publish guildhall.schema.json for guildhall.jsonc and keep it in lockstep with the core validator (a test asserts key parity between schema and validator). Support a $schema key. Widen the live config poll to apply tier chains, caps, done allowlist, and cue where safe; anything unsafe applies at next run start, and this is documented. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens (now 1604); core/ host-import-free; demos load from local checkout."
    writes: [guildhall.schema.json, src/adapter/plugin.ts, test/config.test.ts, README.md]
    done: npm run test
    dependsOn: [preset-config, preset-switch]
  - id: lifecycle-notifications
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Surface lifecycle events with guarded host toasts: run finished, run failed, node failed with timeout, run stopped, and review pending. Add a notifications config toggle defaulting on; when off, nothing is shown. Toasts never throw and never block ledger writes. Mock-host tests cover each event firing and the disabled case staying silent. Recovery rerun 2026-12-11 after sandbox pin; resume from the existing worktree state. The notifications toggle lives in guildhall.jsonc config (src/core/config.ts in scope). Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens (now 1604); core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/plugin.ts, src/adapter/tools.ts, src/core/config.ts, test/adapter.test.ts]
    done: npm run test
  - id: integrate-all
    role: integrate
    tier: standard
    maxAttempts: 2
    goal: "Merge all node branches in topological order into guild/<runId>/result, run the full verification gate on the merged tree, and report any conflicts per conflicting path. Never merge into the user branch automatically. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens (now 1604); core/ host-import-free; demos load from local checkout."
    writes: []
    done: npm run test
    dependsOn: [preset-switch, skill-library, specialist-agents, background-tasks, config-schema-live, lifecycle-notifications]
```
