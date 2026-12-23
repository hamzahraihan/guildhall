---
name: to-graph
description: Turn a settled plan into a validated guild-graph YAML block with nodes, deps, write sets and done commands.
---

# To graph

Write the plan as one ```guild-graph fenced block (YAML) and validate it before running anything.

Above the block, keep the plan readable:

- **Goal**: one sentence on what the finished work achieves.
- **Global constraints**: the standing rules every node inherits (platform, budget, protected modules, model policy). State them once here instead of repeating them in each node.
- **Review focus**: the five failure modes most likely to bite this plan, one line each, and each one pinned by some node's test or gate.

Node rules:

- One node per independently verifiable unit of work. If two changes cannot be checked separately, they are one node.
- `role: scout` first for anything unknown: find the files, tests and commands the work touches. Scouts write nothing and need no done command.
- `role: construct` nodes make the change. Keep each `writes` set as narrow as the work allows: overlapping sets serialize, and the `**` default serializes everything.
- `role: integrate` merges the branches of its direct dependencies. Use it only when the plan created branches.
- `dependsOn` only for real data dependencies (the later node needs the earlier node's output), never just to order work.
- `done` must be a command the allowlist accepts: a package script (`npm run test`), `vitest`, `tsc`, `eslint`, `pytest`, `go test`, `cargo test`, and so on. Prefer the narrowest check that proves the node.
- `done` must fail on the untouched baseline: point each fix node at a test file it creates or extends, never an existing green test, or the baseline probe withholds its brief.
- List specs and contracts a node must not change under `protected`.
- When a node has a number that matters, set the advisory measurable goal: `metric` (what is measured), plus optional `target` and an operator-prefixed `threshold` such as `>= 90%` (both require `metric`). These are shown to the worker and reviewer but never judged; `done` still decides.
- Ids are stable: dependents and ledger history refer to them, and they are never reused.
- Default `maxAttempts` is 2 (one retry). Raise it only for flaky external work.
- No placeholders in a node goal: no `TBD`, no "add appropriate tests", no "similar to node X". Write it so a worker who never saw the plan can do it.
- When a node consumes another's output, name the interface in the goal: the exact symbols, types and signatures it may rely on.

Before handing the plan over, self-review it:

- **Spec coverage**: every requirement has at least one node.
- **Placeholder scan**: no `TBD`, no vague goals, no "similar to node X".
- **Cross-node consistency**: a consumer node names the same interface (symbols and types) that the producing node delivers.
- **Review-focus coverage**: each failure mode listed above is pinned by some node's test or gate.
- **Cycles and allowlist**: no cycles, and every `done` command is one the allowlist accepts.
- **Write sets**: warn the user if any construct node still has the default write set.

The simulator (`npm run sim -- <plan.md>`) runs the graph without model calls.
