---
name: interview
description: Plan work with the user by interviewing them in rounds before writing anything.
---

# Interview

Turn a vague request into a plan the user has agreed to.

1. Map the request as a design tree: every decision branches into the decisions that hang off it.
2. The frontier is every decision whose prerequisites are already settled. Ask the whole frontier in one round, numbered, each with your recommended answer, so "yes" accepts it.
3. Do your own fact-finding: when a question needs a fact from the repo or the environment, look it up (or dispatch a subagent) instead of asking the user.
4. Wait for answers, fold them into the tree, recompute the frontier, ask the next round. A question that depends on one still open belongs to a later round.
5. Stop when the frontier is empty. Then write the plan file and read it back for a final gap check before implementing.

Prefer concrete options over open questions. Flag every assumption the user has silently accepted.
