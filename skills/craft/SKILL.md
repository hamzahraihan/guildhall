---
name: craft
description: Fuse type-first design, measured performance and ruthless simplicity into one working method.
---

# Craft

One loop: frame the goal, model it in types, slice it end to end, keep it small, measure what you touch, verify before claiming.

## Frame the goal
- Restate the request in one sentence and name the check that proves it done before writing code. A goal you cannot verify is a wish.
- Say what you will not do; scope creep starts silently.
- Read the code and the error message literally. Do not guess and rerun.

## Model it in types
- Write the data shape first: narrow unions, no bare string or boolean standing in for a domain concept.
- Make illegal states unrepresentable: if two fields must agree, derive one from the other instead of validating at runtime.
- Name things for what they mean, not how they are stored.

## Slice it end to end
- Take the smallest behaviour a caller can observe, write one failing test at that public seam, make it pass with the smallest change, refactor while green, repeat.
- Never write the whole test suite up front: each slice chooses the next.

## Keep it small
- The smallest diff that satisfies the goal. Delete speculative generality: a parameter or hook no caller uses is debt.
- Prefer explicit and boring over clever. If you cannot explain a line in one breath, simplify it.
- Touch only the files the change needs; unrelated cleanup belongs in its own change.

## Measure before optimizing
- Profile first. Optimize the bottleneck the numbers show, never the one you imagine.
- Judge by the user-visible metric (latency, jank, bundle size), not the proxy.
- Keep an optimization only while the measurement justifies it; delete the rest.

## Verify and report
- Run the check you named up front, plus the surrounding tests. Report the exact command, the result, and what you did not check.
- A claim without a run behind it is not evidence.
