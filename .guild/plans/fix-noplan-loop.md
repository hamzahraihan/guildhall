# Fix the Guildmaster no-plan loop

Context: user-reported bug. `guildmaster` is the global default agent (opencode.json L2), so sessions in projects with no Guildhall plan start as Guildmaster. Its prompt (src/adapter/agents.ts L54-77) unconditionally orders guild_graph calls, but with no plan file, guild_graph next/status throws raw ENOENT from loadPlan statSync (src/adapter/tools.ts L2242). With no no-plan exit in the prompt, the model loops on the identical failing call and degenerates into repeated tool-call fragments ("GO. NOW. Emit. [Tool.] ..."). Free models only. core/ stays host-import-free and unchanged. Cold-start token budget (<= 3000) is CI-gated.

```guild-graph
nodes:
  - id: fix-noplan-loop
    role: construct
    tier: standard
    risk: high
    maxAttempts: 3
    dependsOn: []
    writes: [src/adapter/tools.ts, src/adapter/agents.ts, test/no-plan.test.ts]
    protected: [src/core/**]
    done: npm run test -- test/no-plan.test.ts
    goal: "Fix the Guildmaster no-plan loop: in a project with no Guildhall plan, guild_graph next/status threw raw ENOENT (loadPlan statSync, tools.ts L2242) and the Guildmaster prompt unconditionally ordered guild_graph calls, so a guildmaster-default session looped on the identical failing call and degenerated into repeated tool-call fragments. (1) tools.ts graphTool: when the resolved plan file does not exist, return one graceful nothing-to-do message (output, not a throw) naming the missing plan/run, saying there is nothing to dispatch and not to retry guild_graph for that request; check planPath existence specifically so ENOENT from other paths still surfaces; apply to next/status and brief/review as one consistent behavior; existing-plan behavior unchanged. (2) agents.ts Guildmaster prompt: add the shortest guard that carries this meaning: drive the graph only for graph/execute/quest work or an in-progress run, answer ordinary requests without calling guild_graph, and never repeat the same guild_graph call in a loop when it reports no plan or nothing dispatchable (cold-start token budget is CI-gated, keep it tight). (3) New test/no-plan.test.ts proves: next and status with a missing plan file return the graceful message without throwing (brief/review likewise if handled), a repeated next returns the same message with no run dir created and nothing appended, and the GUILD_AGENTS guildmaster prompt contains the no-plan/anti-loop guard. (4) Run npm run typecheck and the FULL npm run test before reporting because the done gate runs only test/no-plan.test.ts; report flakes honestly with rerun evidence."
```
