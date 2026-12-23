# Docs index

A topic index for Guildhall's documentation. The [README](../README.md) is the
guided tour; come here to find the doc behind a topic.

## Getting started

- **Installation** - add the plugin to OpenCode: [README, Install](../README.md#install).
- **First run** - plan and execute your first graph, or run it in one go:
  [README, Quick start](../README.md#quick-start); the onboarding hint for a
  fresh config lives under [README, `/help` and `/status`](../README.md#help-and-status).
- **Presets and model chains** - switch presets and read the per-agent fallback
  chains: [README, `/preset`](../README.md#preset),
  [README, Sidebar widget](../README.md#sidebar-widget).

## Configuration

- **`guildhall.jsonc`** - every config key:
  [README, `guildhall.jsonc`](../README.md#guildhalljsonc); a commented,
  copyable example: [`guildhall.example.jsonc`](../guildhall.example.jsonc);
  the JSON Schema for editor completion:
  [`guildhall.schema.json`](../guildhall.schema.json).

## Commands

- **`/plan`, `/execute`** - interview into a plan file, then run it:
  [README](../README.md#plan-and-execute).
- **`/preset`** - list, switch, show, validate or export presets:
  [README](../README.md#preset).
- **`/help`, `/status`** - live command/tool/config help and one truthful status
  snapshot: [README](../README.md#help-and-status).
- **`/quest`** - plan and execute the whole loop from one prompt:
  [README, Quest mode](../README.md#quest-mode).

## Architecture

- [`spec.md`](spec.md) - the full specification: graph model, done policy,
  ports, milestones.
- [`m0-contract.md`](m0-contract.md) - the verified OpenCode v2 host contract the
  adapter is built against.
- [`software-factory.md`](software-factory.md) - the Software Factory adaptation
  brief mapped against Guildhall.
- **ADRs** - the load-bearing decisions:
  - [`adr/0001-two-ports-with-capability-flags.md`](adr/0001-two-ports-with-capability-flags.md)
    - core sees two ports with capability flags and null implementations.
  - [`adr/0002-ledger-as-append-only-event-log.md`](adr/0002-ledger-as-append-only-event-log.md)
    - the ledger is an append-only event log; state is its fold.
  - [`adr/0003-done-commands-as-privilege-boundary.md`](adr/0003-done-commands-as-privilege-boundary.md)
    - `done` commands are a privilege boundary.
  - [`adr/0004-environment-passthrough.md`](adr/0004-environment-passthrough.md)
    - done-command environment passthrough is a curated allowlist.

## Agents and domain

- [`agents/domain.md`](agents/domain.md) - how skills consume this repo's domain
  docs (glossary and ADRs).
- [`agents/issue-tracker.md`](agents/issue-tracker.md) - issues live in GitHub
  Issues via the `gh` CLI.
- [`agents/triage-labels.md`](agents/triage-labels.md) - the five canonical triage
  roles and their label strings.

## Glossary

- [`GLOSSARY.md`](../GLOSSARY.md) - the vocabulary of planned work: agents, nodes,
  roles, tiers, modes and execution.
