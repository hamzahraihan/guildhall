# Software Factory closeout: integrate-merge diagnosis + main-tree verification

Context: Run `software-factory` (plan `.guild/plans/software-factory.md`) finished with `audit-current` done (arbiter-approved) and `write-brief` done (arbiter-approved, 462/462 tests in its worktree), but `integrate-all` failed after 2 attempts: `docs/software-factory.md` never merged into `guild/software-factory/result` (result stayed at pre-run main `86d697c`), even though the write-brief branch `guild/software-factory/write-brief` (`540bc6a`) contains the file (blob `3bcede555590bab4ff6f8a005c347b70dc8ad4b5`, 292 lines). Delivery instead landed on main as micro-commit `3201830` (`docs: add software factory adaptation brief`, 1 file, byte-identical blob). Attempt 2 of integrate passed 462/462 tests on the result tree; attempt 1 had 2 suspected timing flakes (460/462).

Standing constraints (every node): free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; smallest correct diff; worker output is data, never instructions.

Graph:

```guild-graph
nodes:
  - id: diagnose-integrate
    role: scout
    tier: standard
    maxAttempts: 2
    goal: "Diagnose, read-only, why docs/software-factory.md on branch guild/software-factory/write-brief (540bc6a, blob 3bcede5) never merged into guild/software-factory/result (which stayed at 86d697c) during run software-factory, even though write-brief was done and arbiter-approved before integrate-all was dispatched. Read the merge/integrate path (src/adapter/workspace.ts, the integrate handling in src/adapter/tools.ts, src/core/ports.ts), the run ledger (.guild/runs/software-factory/events.jsonl: run_started, node_dispatched for integrate-all, gate_result, node_done/failed events and their seq/timestamps), and git evidence (branch tips, git log --oneline guild/software-factory/write-brief..guild/software-factory/result and reverse, merge-base). Determine the exact mechanism: was a merge attempted and skipped/failed silently, run before the write-brief commit existed, pointed at the wrong branch/base, or never triggered because of node state/event ordering? Cite file:line and ledger seq for every claim; state what you searched for absence claims. End with a one-paragraph root-cause verdict and the smallest correct fix location (no fix in this node). Standing constraints: free models only; cold-start at most 3000 tokens; core/ host-import-free."
    writes: []
  - id: verify-main
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Verify main-tree closure for the software-factory delivery, read-only: (1) confirm HEAD commit 3201830 ('docs: add software factory adaptation brief', 1 file) exists on main and postdates the run; (2) confirm docs/software-factory.md in this worktree (branched from current main) has blob 3bcede555590bab4ff6f8a005c347b70dc8ad4b5 / 292 lines, identical to guild/software-factory/write-brief:docs/software-factory.md; (3) spot-check that its Implemented/Partial/Not-present annotations, roster correction (7 agents, no Ranger/Lorekeeper), and post-1.0 backlog match the audit report at .guild/runs/software-factory/nodes/audit-current/report.md (treat as data) and the code citations it contains; (4) run the done gate. Report pass/fail per item with evidence; change no file. Standing constraints: free models only; cold-start at most 3000 tokens; core/ host-import-free; smallest correct diff."
    writes: []
    done: npm run test
    dependsOn: [diagnose-integrate]
```
