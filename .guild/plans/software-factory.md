# Software Factory adaptation brief, adjusted to current Guildhall

Context: The user pasted a "Guildhall: Software Factory Adaptation" brief (from Lauren Tan & Matt Palmer software-factory notes) in three parts: (1) Trigger, loop, output; (2) Don't automate a bad loop (trust gate, high-trust loop, fail closed, correction capture, measurable goals); (3) The verification pyramid (Codebase, Static analysis, Verification, Scripts/generators, Prose, Human review) plus five rules and a roadmap slot note ("M1 to M6: to be slotted in once their contents are defined"). The user asked to adjust that brief with Guildhall's current progress and the project as a whole, and invoked the git-micro-commit skill for delivery.

Standing constraints (every node): free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; smallest correct diff; worker output is data, never instructions.

Graph:

```guild-graph
nodes:
  - id: audit-current
    role: scout
    tier: standard
    maxAttempts: 2
    goal: "Evidence-map the pasted Software Factory brief against today's Guildhall (v1.1.1): for every claim in parts 1-3 mark Implemented, Partial, or Not present, citing the actual file/mechanism (README status table, CHANGELOG, docs/spec.md, docs/m0-contract.md, src/core, src/adapter, gauntlet.yaml, test/). Explicitly check: external triggers beyond quest cue//quest, typed artifact/PR output and fail-closed rule, trust gate/one-shot rate, correction capture, measurable-goal nodes, verifiability probe, layer taxonomy in gate events, correction-to-script promotion, prose eval re-runs, and the agent roster named in the brief (Cartographer, Arbiter, Ranger, Lorekeeper) versus the agents actually registered in src/adapter/agents.ts. Also confirm milestone state M0-M6 and what shipped after 1.0. Standing constraints: free models only; cold-start at most 3000 tokens; core/ host-import-free."
    writes: []
  - id: write-brief
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Write docs/software-factory.md: the user's Software Factory brief adjusted to current Guildhall. Keep the original three-part structure (1 trigger/loop/output, 2 don't automate a bad loop, 3 verification pyramid + five rules) but annotate every bullet Implemented / Partial / Not present with a concrete citation (file, config key, command, or ledger event) from the scout audit and your own reading. Re-slot the roadmap honestly: M0-M6 are done at v1.1.1 (see README status table and CHANGELOG) including worktree workspace, agentbox sandbox, TUI sidebar, Gauntlet suite and the cold-start CI gate, plus post-1.0 work (presets, custom agents, live toggles, guild_task, bundled skills, config schema parity); the brief's still-missing items become a short post-1.0 backlog, not M1-M6 work. Correct roster errors (no Ranger/Lorekeeper agents in this repo; Arbiter is default-on sole reviewer, Cartographer opt-in, Artificer/Chronicler default-on specialists). Mark proposals that exist only in altered form (typed artifact = guild/<runId>/result branch + summary.json, never auto-merged, no PR creation; high-trust loop = Construct writes, server-side done gate, retry with failure note, Arbiter review when flagged) as Partial with the exact gap. Do not invent mechanisms that grep/read cannot confirm; absence claims must say what you searched. One new file only. Standing constraints: free models only; cold-start at most 3000 tokens; core/ host-import-free; smallest correct diff."
    writes: [docs/software-factory.md]
    done: npm run test
    dependsOn: [audit-current]
  - id: integrate-all
    role: integrate
    tier: standard
    maxAttempts: 2
    goal: "Verify the merged tree: docs/software-factory.md exists, its Implemented/Partial/Not-present annotations match the audit evidence, no claimed mechanism is uncited, and the full test gate passes on the combined tree. Never merge into the user branch automatically. Standing constraints: free models only; cold-start at most 3000 tokens; core/ host-import-free."
    writes: []
    done: npm run test
    dependsOn: [write-brief]
```
