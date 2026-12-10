# Eval plan (Gauntlet suite fixture, issue #14)

Executed by the profiles in `gauntlet.yaml`; the done gate is `eval/flaky-check.mjs`, which fails its first invocation by design (see that file). The `.flaky` marker the gate writes is declared in `writes` so the write-set check accepts it.

```guild-graph
nodes:
  - id: a
    role: construct
    goal: Create alpha.txt containing the single word ALPHA. Do not run any checks yourself; make the file and report done.
    writes: ["alpha.txt", ".flaky"]
    done: npm run eval-check
```
