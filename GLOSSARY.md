# Guildhall

The vocabulary of planned work: the agents that run it, the nodes that make it up, and the record it leaves behind.

## Language

**Agent**:
A registered OpenCode agent (Guildmaster, Scout, Construct, Artificer, Chronicler, Arbiter; Cartographer opt-in) with its own session and model.
_Avoid_: Subagent, assistant

**Node**:
One unit of planned work in a run's dependency graph.
_Avoid_: Task, ticket, job

**Role**:
What a node does: `scout` (read-only investigation), `construct` (implements changes), or `integrate` (merges or verifies parallel branches).
_Avoid_: Kind, type

**Tier**:
Which model chain executes a node: `fast`, `standard`, or `deep`.
_Avoid_: Model; scout/worker/planner as tier names

**Mode**:
The workflow shape of a run: plan (interview now, execute later) or quest (plan and execute in one go).
_Avoid_: Using "mode" for the execution environment

**Execution**:
The runtime environment of a run: sandboxed or unsandboxed, isolated workspace or shared tree.
_Avoid_: Mode

**Attempt**:
One execution try of a node. `maxAttempts` counts total attempts, so 2 means the first try plus one retry.
_Avoid_: Retry, as a count of retries

**Skipped**:
A terminal node state for a node whose `runWhen` can never be satisfied because its dependencies failed or were skipped.
_Avoid_: Cancelled (different state: stopped by the user)

**Brief**:
The full instruction document a node executes; the plan references it by path.
_Avoid_: Prompt (a prompt is one message; the brief is the document)

**Measurable goal**:
A node's optional advisory `metric` (with optional `target` and operator-prefixed `threshold`) naming how its outcome could be measured. Shown to the worker and the reviewer, never judged: the `done` command's exit code remains the only gate.
_Avoid_: Gate, verdict (the fields advise; they do not decide)

**Report**:
A node's structured result, submitted through the report tool. Treated as untrusted data.
_Avoid_: Output, result

**Field note**:
A short observation a node records for later nodes or the final report. Treated as untrusted data.
_Avoid_: Log entry, comment

**Fingerprint**:
The hash of a node's semantic fields; when it changes, that node and its dependents are invalidated.
_Avoid_: Version, checksum

**Nudge**:
A bounded prompt sent to a stalled node; at most two per session.
_Avoid_: Reminder, ping

**Review**:
An independent check of a high-risk node's result by a separate read-only session that does not share the planner's context.
_Avoid_: Test (gates are deterministic; review is judgment)

**One-shot success**:
A gate-proven settlement that succeeded on the first dispatch of its segment (segments restart at a run epoch or a fingerprint-changing amendment), with no failure before it. Reported per trust bucket in `guild_graph status`; the opt-in trust gate (`evaluateTrustGate`, `src/core/trust.ts:77-86`) withholds a brief when the configured `trust.minOneShotRate` is breached, reporting continues when the gate is unset, and there is still no graduation/promotion to unattended execution.
_Avoid_: First-try pass (attempt numbers carry over epochs and amendments)

**Gate layer**:
Which class of check a node's `done` command is: `static-analysis` (tsc/eslint), `verification` (test runners), `script` (package runners and script files, classified coarsely by the runner), or `unknown`. Stamped optionally on `gate_result` events and derived from the contemporaneous `spec.done` for older ledgers; aggregated in `guild_graph status`.
_Avoid_: Gate type (the layer classifies the command, it does not change the verdict)

**Correction candidate**:
A node whose identical deterministic verdict-format failure note repeats at least twice within one fingerprint segment (worker free-text summaries never count). Surfaced in `guild_graph status` as a suggestion only — promotion to a script node stays a planner/human decision, never automatic.
_Avoid_: Promoted script (nothing is promoted automatically)

**Trust bucket**:
The full key a one-shot rate accumulates under: plan/run name, node id, fingerprint, role, tier and risk. Only gate-proven settlements (direct or review-approved, with a passing gate result) enter it; arbiter-disabled, scout and no-`done` settlements never do.
_Avoid_: Trust score (counts and rates accumulate here; the opt-in gate consumes the rate, it is not a graduation score)

**Run**:
One execution of a plan, identified by `runId`.
_Avoid_: Session (the host's word for a conversation)

**Ledger**:
The durable, append-only record of a run's events; the run's state is a fold of it.
_Avoid_: Log

**Plan**:
The document that defines a run's nodes and their dependencies.
_Avoid_: Graph (the plan is the document; the graph is its shape)

**Quest**:
A run started from a cue word that plans and executes without a separate planning session.
_Avoid_: Mode (quest is one mode; what it starts is a run)

