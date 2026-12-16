# Integrate agent-model-fallbacks branches (follow-up)

Context: Follow-up integration run for the finished agent-model-fallbacks plan. That run ended config+dispatch done/arbiter-approved, docs node failed only on load-timeout gate flakes (content arbiter-verified), integrate-all skipped, so no merged result branch exists. This plan single integrate node merges the three existing branches in topo order into guild/agent-model-fallbacks/result and runs the full gate on the merged tree, where pre-merge probe-skipped test assertions (example-settings array assertions, dispatch file-based tests) activate. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout.

```guild-graph
nodes:
  - id: integrate-branches
    role: integrate
    tier: standard
    risk: low
    maxAttempts: 2
    dependsOn: []
    goal: "Merge, in this exact topo order, into branch guild/agent-model-fallbacks/result (created from the repo's current user-branch HEAD): guild/agent-model-fallbacks/agent-model-chains-config, then guild/agent-model-fallbacks/agent-model-chains-dispatch, then guild/agent-model-fallbacks/agent-model-settings-docs. These are pre-existing branches from the finished agent-model-fallbacks run (config and dispatch arbiter-approved; docs branch content-verified, its node failed only because its standalone done-gate hit unrelated load-timeout flakes). Do NOT reimplement any of their changes; merge only. If a merge conflict occurs, resolve it minimally without changing semantics and list every conflicted path and resolution in your report; if a conflict is not trivially resolvable, stop and report failed with the conflict details instead of guessing. Never merge into the user branch, never push. On the merged tree run the full gate `npm run test`; if the only failures are load-timeout flakes in unrelated lifecycle/review tests, rerun once and report both runs. Explicitly confirm the previously probe-skipped assertions now RUN on the merged tree: test/example-settings.test.ts full array assertions (8 tests, 0 skipped) and the dispatch node's file-based tests (execute.before head, head-only registration pin, poll fallback-only edit, sidebar head). Report their counts/names as evidence. If any of them fail on the merged tree, report failed with the failure output — do not edit source or tests to make them pass (writes are []); surface it for a fix node. Report: result branch name, merge order, any conflicts, full-gate evidence (files/tests passed, reruns), and probe-activation evidence. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: []
    done: npm run test
```
