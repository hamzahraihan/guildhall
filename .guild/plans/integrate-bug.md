# Fix silent integrate-merge drop for scout ancestors

Context: Fix for the silent integrate-merge drop in src/adapter/workspace.ts (scout ancestors are DFS-included in mergeBranchOrder despite never acquiring a worktree, so their guild/<run>/<node> branch never exists; mergeIntoResult then abort+resets and returns {conflicts:[]} immediately, the construct branch is never merged, and briefFor only fails on non-empty conflicts — the integrate worker is silently briefed into an unmerged result tree). Plan/run name: `integrate-bug` (every later guild_graph/guild_report call passes plan:"integrate-bug"). Standing constraints: free models only; core/ stays free of @opencode/* imports; do not weaken existing tests; production behavior for non-integrate paths unchanged.

```guild-graph
nodes:
  - id: fix-integrate-merge
    role: construct
    tier: deep
    risk: high
    maxAttempts: 3
    dependsOn: []
    writes: [src/adapter/workspace.ts, src/adapter/tools.ts, src/core/ports.ts, test/workspace.test.ts, test/**]
    done: npm run test
    goal: "Fix the silent integrate-merge drop in src/adapter/workspace.ts: mergeBranchOrder (lines ~234-254) DFS-includes every non-integrate ancestor regardless of role, including scout ancestors whose branch guild/<run>/<node> never exists because scouts never acquire a worktree (tools.ts acquire path; commitNodeWorktree no-ops, workspace.ts ~180-181). mergeIntoResult (~194-207) then fails merging the missing ref, abort+reset, and returns {conflicts:[]} immediately, so the construct branch is never merged and briefFor (tools.ts ~994-1006) only fails on non-empty conflicts — the integrate worker is silently briefed into an unmerged result tree. Fix, smallest correct diff, TDD red-first: (1) exclude ancestors whose role never acquires a worktree (read-only roles scout and chronicler) from mergeBranchOrder; (2) make mergeIntoResult surface a missing branch ref / failed merge with empty conflicts as a distinct loud failure (throw or equivalent) instead of silent {conflicts:[]} so the node fails in the ledger with the branch named; (3) regression test in test/workspace.test.ts extending the PLAN fixture (~lines 27-48, currently construct-only deps for the integrate node) with a scout ancestor: assert merge order excludes the scout branch, the construct ancestor's change lands in the result tree, and a missing writing-ancestor branch fails loudly. Prefer touching only src/adapter/workspace.ts + tests; touch src/adapter/tools.ts or src/core/ports.ts only if the signature genuinely requires it, and say why in the report. No behavior change for construct-only ancestries. Prove with the new test red-then-green and full npm run test gate (513+ tests). Standing constraints: free models only; core/ stays free of @opencode/* imports; do not weaken existing tests; production behavior for non-integrate paths unchanged."
```
