# The ledger is an append-only event log; state is its fold

Every run records one append-only `events.jsonl` per line of JSON, and node/run state is derived by folding that log rather than stored as a mutable state file. A run must survive a dead session and be auditable afterwards, so the log - not a snapshot - is the source of truth; snapshots every 500 events (with older segments archived) exist only to bound replay cost, and one writer per run is enforced by a lease rather than file locks. A mutable state file would be cheaper to read but could not explain how it got there, could not be replayed deterministically in tests, and would lose the last write on a crash mid-update.

## Consequences

Folding is pure with injected clock and id sources, so tests are repeatable; readers accept events at or below their schema version and refuse newer ones, so an old reader fails loudly instead of misinterpreting a newer log.
