# Changelog

All notable changes to Guildhall are documented here, following
[Keep a Changelog](https://keepachangelog.com/) and
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-10

First stable release. Guildhall plans work as a dependency graph, runs
nodes in parallel through OpenCode's native background subagents, verifies
each node deterministically, and keeps an append-only ledger so a run
survives a dead session.

### Added

- Graph core: node states (`pending`/`ready`/`running`/`verifying`/
  `done`/`failed`/`skipped`/`cancelled`), `runWhen` conditions, caps,
  fingerprints, write-set scheduler, and a pure fold over the ledger.
- Ledger: append-only `events.jsonl` with snapshots, gzipped archives,
  a heartbeat lease (one writer), and redaction of secrets.
- Adapter: `guild_graph` (next/status/brief/review) and `guild_report`
  tools; agents Guildmaster, Scout, Construct, Reviewer, and opt-in
  Arbiter; `/plan`, `/execute`, quest mode (cue or `/quest`), and `/stop`.
- Deterministic verification: server-side `done` commands under a
  policy allowlist (quest runs refuse non-allowlisted commands), shell
  boundary enforcement, protected-path and write-set tamper checks.
- Tier chains: model fallback with backoff on provider errors, recorded
  per attempt in the ledger.
- Independent review for high-risk, no-`done`, and unsandboxed nodes.
- Launch hooks: stall nudges (2, then `failed(timeout)`), one injection
  gate for internal prompts, 32 KB tool-output truncation with full
  text under node artifacts, and a one-line post-compaction pointer.
- Run lifecycle: resume with orphan sweep, `/stop` cancellation,
  `execution:` status header, token-usage events from host session
  totals with run/per-node token budgets (`over_budget`).
- Optional integrations behind capability flags: git-worktree
  `Workspace` with deterministic `integrate` merges, and agentbox
  `Sandbox` (native and WSL-staged) confining `done` commands. Both
  degrade honestly to null + a `degradation` ledger event when absent.
- `guildhall.jsonc` configuration (project > global > defaults) with
  validation, warnings for unknown keys, and hard errors naming keys.
- TUI sidebar widget showing resolved config and run status.
- Cold-start token-budget gate in CI (1,163 / 3,000 tokens) and a
  Gauntlet evaluation suite comparing configuration changes via
  ledgers.
