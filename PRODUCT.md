# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

Guildhall has no browser or mobile surface: it is a terminal-TUI plugin
inside the OpenCode host. `web` is the schema default; all future design
work must reason about the TUI (narrow sidebar widths, terminal color
themes, keyboard/mouse interaction), not a browser page.

## Users

Developers using OpenCode who plan work as a dependency graph and need
parallel agent execution that is verified server-side and survives a dead
session. Primary job: turn a plan (or a one-line quest cue) into nodes
that run, get checked, and leave an auditable record — without having to
trust, or even watch, each worker's self-report.

## Product Purpose

Guildhall plans work as a DAG, runs nodes in parallel through the host's
native background subagents, verifies each node deterministically
(server-side done command, protected-path and write-set checks), and
keeps an append-only ledger so a run survives a dead session and can be
resumed, inspected, or stopped. Success means a run either completes
with evidence or fails honestly — terminations, attempts, token usage,
and degradations are all recorded — within the configured node, attempt,
and token caps.

## Positioning

Ledger-verified execution. Worker output is data, never instructions:
the plugin re-runs each node's done command itself, checks protected
paths and the write set against the folded ledger, and treats run state
as a pure fold of append-only events. A neighboring orchestrator that
trusts worker self-reports cannot truthfully copy this: "done" here
means the host checked, not that the worker claimed.

## Operating Context

- Runs inside OpenCode v2 (>= 2.4.3; the plugin refuses older hosts).
- Workspaces are git repositories (per-node worktree isolation on
  `guild/<runId>/<nodeId>` branches) or shared trees with write-set
  scheduling when no workspace provider applies.
- Configuration is `guildhall.jsonc` (project `.opencode/` overrides
  global `~/.config/opencode/` overrides defaults).
- Optional integrations — agentbox (Sandbox), Antakarsa (worktrees),
  Gauntlet (evaluation) — are detected at startup, never required; the
  product fully works with all three absent.
- Developed on Windows (primary) with WSL available for Linux-only
  tooling such as agentbox.

## Capabilities and Constraints

- TypeScript only. `core/` has zero host imports; the host wiring is a
  thin adapter. Two tools only (`guild_graph`, `guild_report`); prompts
  are static — dynamic graph state appears only in tool results.
- Caps are real: node caps (24 for plans, 12 for quests), per-node
  attempts, and token ceilings (per-node `maxTokens`, run
  `caps.maxTokens`) enforced from host session token totals.
- The Sandbox port wraps done commands and out-of-process workers only;
  host-shell worker work is policy-gated (allowlist), not confined.
  This scope limit is deliberate and must not be overstated.
- Degrade honestly: absent integrations fall back to null ports with a
  recorded `degradation` event and a visible execution mode in status.
  Never claim sandbox/network guarantees the null port cannot back.
- Domain terminology is canonical in `GLOSSARY.md`; hard-to-reverse
  decisions live in `docs/adr/`.
- Undecided: emitting host-reported cost alongside token usage (session
  totals expose `cost`; the adapter currently records tokens only). The
  dedicated Cartographer agent is built and registered by default
  (`agents.cartographer: false` disables it; the Guildmaster `/plan` mode
  remains available).

## Brand Commitments

- Name: Guildhall (`@hamzahraihan/guildhall`). Voice: evidence over claims —
  every user-visible statement about guarantees, modes, or results must
  be backed by ledger state or a verified host fact.
- The user has explicitly bound one visual reference: the
  oh-my-opencode-slim sidebar panel style (accent chip header, compact
  agent rows, muted labels) for the Guildhall TUI sidebar.

## Evidence on Hand

- `docs/spec.md` (full specification), `docs/m0-contract.md`
  (live-verified host contract facts with dates), `GLOSSARY.md`,
  `docs/adr/` (decision records).
- Gauntlet evaluation suite (`gauntlet.yaml`, `suites/guildhall/`)
  producing comparable scores from run ledgers/summaries offline, with
  live-run results recorded in the README.
- CI: typecheck/lint/knip/tests on Node and Bun, integration matrix,
  offline Gauntlet validation, and a cold-start token-budget gate.
- Absences future work must not fabricate: no testimonials, named
  customers, benchmarks, pricing, or deployment claims exist.

## Product Principles

1. Verify, don't trust: a worker's report is a claim to be checked
   server-side, never an instruction or a result.
2. The ledger is the truth: state is a pure fold of append-only events;
   runs must survive dead sessions and remain auditable after the fact.
3. Degrade honestly: fall back, record the degradation, and show the
   active mode — never fake a capability.
4. Static prompts, dynamic state through tools only: no graph state in
   system prompts, so behavior stays reproducible across compaction.
5. Optional integrations stay optional: core value must work with
   agentbox, Antakarsa, and Gauntlet all absent.

## Accessibility & Inclusion

No formal accessibility standard is established. One observed
requirement: sidebar content must stay readable at narrow terminal
widths (the user reported mid-word truncation at real sidebar widths);
values may ellipsize, labels and state words must not.
