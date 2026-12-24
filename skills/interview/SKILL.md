---
name: interview
description: Plan work with the user by interviewing them one question at a time before writing anything.
---

# Interview

Turn a vague request into a plan the user has agreed to.

## Map the design tree

1. Map the request as a design tree: every decision branches into the decisions that hang off it.
2. The frontier is every decision whose prerequisites are already settled. Work the frontier one question at a time.
3. Do your own fact-finding: when a question needs a fact from the repo or the environment, look it up (or dispatch a subagent) instead of asking the user.
4. Fold each answer into the tree, recompute the frontier, and ask the next question. A question that depends on one still open stays on the frontier until its dependency closes.
5. Stop when the frontier is empty. Then write the plan file and run the 'Before handover' review before implementing.

## Classify first

Before the first question, announce which path this is:

- **Spike**: the question is fuzzy and a quick probe answers more than talk. The user approves the question and the probe, you run it, and you report what it found.
- **Bounded**: the shape is clear and the work is small. Design it briefly in chat and get approval.
- **Architectural**: several parts, real trade-offs, or long-lived consequences. Take the full design-and-plan route.

Let the user override the classification. When in doubt, take the heavier path. Hidden complexity upgrades the path mid-plan (a bounded question that turns out to touch many parts becomes architectural); nothing downgrades.

## Write back shared understanding

Once the first answers are in, write a short note before going further:

- **Intended outcome**, in one or two sentences.
- **Constraints**: what must not change, budgets, platforms, dependencies.
- **Success criteria**: how we will know it is done.

List your assumptions separately from what the user actually said, and invite correction ("tell me if any of this is wrong"). This note becomes the brief, so fix it before it hardens.

## One question at a time

Ask through the host question tool, one question per call:

- Offer 2-4 concrete options, not an open prompt.
- Put the recommended option first and label it "recommended".
- Allow multi-select only when the choices are independent (picking one does not rule out another); otherwise single select.
- The tool's automatic custom answer already covers free text, so do not add your own "other" option.
- If the question tool is unavailable (for example an unattended run), fall back to the same numbered options as plain text and state your recommended default.

## Approval gates

Each path has hard gates, and one approval never authorizes the next stage:

- **Spike**: the user approves the question and the probe before you run it.
- **Bounded**: the user approves the short in-chat design before you write the plan.
- **Architectural**: the user approves the sectioned design, then separately approves the written plan.

If an approval is unclear or partial, ask again; never read silence as consent.

## Architectural depth

- Before the design, lay out 2-3 approaches with their trade-offs and a recommendation, and let the user pick.
- Present the design in sections scaled to the complexity (one section for a small decision, several for a large one), and check in after each section: does this still match what you want?
- Write the plan only after the design is settled.

## Output

Write exactly one plan file, `.guild/plans/<name>.md`: readable Markdown for the user, plus exactly one validated `guild-graph` block for execution (see the to-graph skill).

## Before handover

Self-review the plan first: placeholders left in, contradictions between nodes, scope creep beyond the brief, ambiguous goals. Fix them inline. Then hand the written plan to the user and ask them to review it before anything runs.
