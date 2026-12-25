# Software Factory adaptation brief, adjusted to current Guildhall

Status of this note: evidence map against Guildhall **v1.2.0**
(`package.json:3`). Every bullet below is marked **Implemented**,
**Partial**, or **Not present**, with a concrete citation (file, config
key, command, or ledger event) so the claim can be re-checked.

Source caveat (read first): the original pasted "Software Factory"
brief text is **not in this repo**. A grep of this tree for
`Software Factory|verification pyramid|five rules` returns no matches;
the only copy known to the audit is a paraphrase in the uncommitted
plan context `.guild/plans/software-factory.md:3` (main tree), which
names the three parts — (1) trigger/loop/output, (2) trust gate,
high-trust loop, fail closed, correction capture, measurable goals,
(3) verification pyramid (Codebase, Static analysis, Verification,
Scripts/generators, Prose, Human review) *plus five rules*, the rules'
text itself unspecified there. This note therefore maps the paraphrase
and does **not invent five-rule text**. Where a paraphrased item has no
counterpart in code, the absence claim states what was searched.

Standing constraints, as they stand today:

- Cold-start ≤ 3,000 tokens — **Implemented and CI-gated**:
  `src/adapter/coldstart.ts:33` (`COLDSTART_BUDGET_TOKENS = 3000`),
  asserted in `test/coldstart.test.ts:45-47`, run by `bun run check`
  in CI (`.github/workflows/ci.yml`). Measured delta 1,092/3,000 per
  `README.md:16`.
- `core/` host-import-free — **Implemented**: grep of `src/core/` for
  `@opencode/` returns no matches; rule stated at `src/core/types.ts:4`
  and `README.md:33`. Host wiring lives in `src/adapter/` only.
- Free models only for live runs — **Implemented (warn-only pricing
  classification, backlog #9)**: every configured model ref is classified
  against the host pricing registry (`src/core/free-models.ts:38-61`,
  `classifyModelCost`: free = every cost entry all-zero, paid = any
  nonzero entry, unknown = absent/empty/non-finite cost) by
  `analyzeConfiguredModels` (`src/core/free-models.ts:103-138`);
  paid/unknown refs are warned about but never filtered, dropped or
  mutated — a paid model still dispatches
  (`src/core/free-models.ts:2-8`; `docs/spec.md:118`; `README.md:415-425`;
  `CHANGELOG.md:77-87`). Eval/Gauntlet profiles also hardcode a free
  model (`eval/run-profile.mjs`, `gauntlet.yaml`; see
  `README.md:380-382`) and the Chronicler prompt says "for live runs use
  a free model only" (`src/adapter/agents.ts:200-201`), but visibility,
  not blocking, is the enforced form.

---

## 1. Trigger / loop / output

- **Quest trigger — Implemented.** First-word cue `quest` (configurable
  via the `cue` key) or explicit `/quest`: `src/core/cue.ts:6-12`
  (`detectQuestCue`). Commands `/plan`, `/execute`, `/quest`, `/preset`
  (when presets exist) and `/stop` are registered in-session
  (`README.md:58-60`; CHANGELOG 1.0.0 `CHANGELOG.md:66-68`, `/preset`
  added in 1.1.0 `CHANGELOG.md:31-32`). Ad-hoc spawning outside a run
  graph exists as `guild_task` (1.1.0, `CHANGELOG.md:38`;
  `README.md:208-210`).
- **External triggers beyond cue/`/quest`/in-session commands —
  Implemented (opt-in, backlog #1, altered form).** An operator-owned
  forwarder (webhook receiver, cron job, or issue poller — the envelope
  `source` labels, `src/core/trigger.ts:29-31`) drops one signed JSON
  envelope per delivery into `<workspace>/.guild/triggers/inbox/`;
  `pollTriggerInbox` (`src/adapter/plugin.ts:619`) validates it
  (canonical payload/hash and timing-safe HMAC-SHA256 verification in
  `src/core/trigger.ts:80-124`, freshness window at `:170-178`),
  claims it journal-first (`src/adapter/plugin.ts:720-731`), and
  launches exactly one quest via `session.create` + mark + gated
  injector (`src/adapter/plugin.ts:734-748`). Intake is disabled by
  default (`triggers.enabled` defaults false, `tokenEnv`
  `GUILDHALL_TRIGGER_TOKEN`, `pollMs` 2000 —
  `src/core/config.ts:1397-1400`), starts only when enabled at plugin
  setup (`src/adapter/plugin.ts:1218,1225-1226,1258-1267`), and fails
  closed on bad/missing signatures, duplicate/conflicting deliveryIds,
  and crashed-after-claim deliveries (`src/adapter/plugin.ts:586-612,
  681-714`). Exact altered-form gap: there is still no inbound
  HTTP/route surface — the host API has none
  (`src/core/trigger.ts:5-7`), so the file inbox *is* the transport
  and an external forwarder remains required; `.github/workflows/ci.yml`
  triggers are still dev CI only, never Guildhall runs.
- **Loop (scout → plan-as-graph → dispatch → verify → evidence) —
  Implemented.** The Guildmaster loop is `guild_graph next` → `brief`
  per node → dispatch all dispatchable nodes → reconcile reports
  (`src/adapter/agents.ts:54-76`). Quest mode spells the same loop out
  as a static prompt: scout read-only, plan ≤ `QUEST_CAP` (12) nodes,
  dispatch all, retry within `maxAttempts`, finish with an evidence
  report (`src/core/quest.ts:8,17-35`). Node gating is `runWhen` plus
  caps (`src/core/types.ts:15-16,57-58`; `README.md:220` config keys
  `caps.maxNodes/maxAttempts/maxTokens`).
- **Typed artifact / PR output — Shipped-partial (backlog #2 v1):
  versioned typed artifact yes, PR creation still Not present.** The
  run summary is now built by the pure `src/core/artifact.ts`
  (`SUMMARY_SCHEMA_VERSION = 1` at `:22`; integer major, additive-only
  within a major, absent version = legacy v0, higher versions opaque
  to offline readers at `:5-11,87-92`) and still written to
  `.guild/runs/<runId>/summary.json` (`src/adapter/tools.ts:2765-2790,
  2804`). All legacy v0 fields keep their exact names/types; v1 adds
  `schemaVersion`, `artifactId`
  (`<runId>@e<epoch>#<headShaShort|nohead>#<finishedAtCompact>`,
  `src/core/artifact.ts:73-85`), `epoch`, `headSha`, and
  `gates {counts, perNode}` (`src/core/artifact.ts:47-63,161-192`),
  and `run_finished` additively stamps `schemaVersion`/`artifactId`/
  `headSha` (`src/adapter/tools.ts:2791-2796`). Typed ledger events
  and per-node `report.md`/artifacts under the run dir are unchanged,
  as is the worktree-mode `guild/<runId>/result` branch, which is
  **never auto-merged** into the user's branch (`README.md:519-523`).
  Exact gap unchanged: PR creation is deferred — `pullRequest` stays
  absent because there is no push/remote surface
  (`src/core/artifact.ts:13-15,61-62`; grep of `src/` for
  `pull request|pullRequest` returns only that declaration), and
  a human merges `guild/<runId>/result` explicitly.
- **Fail closed — Partial.** Strong in the gate paths: quest and
  unsandboxed runs refuse non-allowlisted `done` commands
  (`src/core/done-policy.ts:155-165`); a non-`allow` decision becomes
  `notRun` evidence and fails judging (`src/adapter/tools.ts:1728-1732`,
  `src/core/report.ts:76-91`); done commands run as a tokenized argv
  with a scrubbed environment and no shell metacharacters
  (`src/core/done-policy.ts:62,177+`). Known exceptions: sessions that
  cannot be attributed to a node pass shell calls through untouched
  (`README.md:286-294`); disabling the Arbiter settles flagged nodes
  without review (with a ledger note); the injection gate's wait mode
  can deliver after timeout. Fail-closed is the rule in the
  verification path, not a blanket property of every path.

## 2. Don't automate a bad loop

- **Trust gate / one-shot success rate — Implemented opt-in (backlog
  #3); gate off by default, reporting when unset.** `src/core/trust.ts` aggregates
  gate-proven one-shot settlements per trust bucket (plan/run name,
  node id, fingerprint, role, tier, risk) over all run ledgers, and
  `guild_graph status` prints one `trust <nodeId>: one-shot <k>/<n>
  (n=<n>)` line per eligible node (` gate=breach` appended when the
  configured gate breaches, `src/adapter/tools.ts:2886`). Segments
  restart at `run_epoch` and fingerprint-changing amendments;
  arbiter-disabled, scout and no-`done` settlements never count. On
  top of that reporting, the pure `evaluateTrustGate`
  (`src/core/trust.ts:77-86`) now consumes
  the rate when configured: `off` when `trust.minOneShotRate` is unset
  or 0 (exact gate-off/reporting-when-unset behavior), `insufficient` below
  `trust.minSamples` settlements (default 5,
  `DEFAULT_TRUST_MIN_SAMPLES` at `src/core/trust.ts:61`; config keys at
  `src/core/config.ts:144-151`), and `breach` iff the rate is strictly
  below the threshold (equality passes). A breach withholds the brief
  in `briefFor` before any workspace/probe side effects — the node
  stays ready, no attempt is consumed, one deduped `note_added`
  records the refusal (`src/adapter/tools.ts:1078-1122,1166-1172`) —
  and the plugin `execute.before` backstop re-evaluates a hand-copied
  brief the same way before binding (`src/adapter/tools.ts:1124-1147`;
  `src/adapter/plugin.ts:1838-1845`). Override: set
  `minOneShotRate` to 0 or remove it and re-brief
  (`src/adapter/tools.ts:1168-1170`). Exact remaining gap: the gate
  only *withholds* below-threshold buckets — nothing ever graduates a
  loop to unattended status (see high-trust loop below).
- **High-trust loop — Partial (altered form).** The mechanism exists:
  Construct writes → the server re-runs the `done` command and judges
  it itself, never trusting the worker's claim
  (`src/core/report.ts:1-5,76-91`; `executeDone` at
  `src/adapter/tools.ts:2023-2069`) → a failed node retries with a
  fresh attempt while `attempts < maxAttempts` → Arbiter review when
  flagged (`src/core/report.ts:93-96`; `README.md:497-509`). Exact
  gaps: (a) no criterion ever *graduates* a loop or task type to
  trusted/unattended status — the backlog #3 trust gate only withholds
  briefs below a configured threshold (default off); every run
  otherwise pays the same gate; (b) the
  retry re-briefing gap is closed (backlog #4, shipped): a retry is
  re-briefed with the node's own latest failure note (see correction
  capture below).
- **Correction capture — Partial.** Captured as ledger `note_added`
  events (`src/core/ledger/events.ts:71-74`): worker summaries,
  verdict notes, review/shell-refusal/sandbox-denial notes (e.g.
  `src/adapter/tools.ts:986`, `README.md:289-291`). Dependency reports
  are injected into dependent briefs as capped data blocks
  (`briefFor`, `src/adapter/tools.ts:1002-1009`). Since backlog #4 the
  fold keeps the latest failure note as `lastFailureNote` state and
  `briefFor` re-injects the node's own prior-attempt failure note into
  its retry brief (a fresh tamper baseline still applies). There is no
  structured "correction" event or field (grep of `src/` for
  `correction`: none).
- **Measurable-goal nodes — Shipped (backlog #5).** Every node must
  carry a non-empty `goal` string, and `done` is required unless the
  node is a scout or `risk: high` — an exit-0 proxy for "measurable".
  `NodeSpec` now carries optional advisory `metric`/`target`/
  `threshold` strings (`target`/`threshold` require `metric`;
  `threshold` must be operator-prefixed), parsed and trimmed by
  `src/core/plan.ts` with no coercion. They are shown to the worker
  and the Arbiter (the `Measure:` brief/review line) and included in
  the fingerprint only when present, but never judged: `done` exit 0
  remains the only gate. Skill guidance (`skills/to-graph/SKILL.md`)
  tells planners when to set them.
- **Verifiability probe — Shipped (backlog #6).** `baselineProbe`
  dry-runs the node's `done` command on the untouched tree before its
  first brief (`src/adapter/tools.ts:1013-1025`): attempt-1 only,
  default on, no config flag. A baseline pass (exit 0) or a policy
  refusal (`notRun`) withholds the brief — the node stays ready, only
  a `note_added` is written (never `gate_result`), and the probe
  evidence lands in `probe.log`
  (`src/adapter/tools.ts:1022-1023,1039,1057-1073`). A non-zero exit
  falls through to the normal brief flow.

## 3. Verification pyramid + five rules

- **Codebase / Verification layers — Implemented** (as one server-side
  gate, not as labelled layers): the `done` command's exit status
  decides, with protected-path and write-set tamper checks alongside
  (`src/core/report.ts:53-91`). The worker's own claim is never the
  evidence (`src/core/report.ts:1-5`).
- **Static analysis — Partial.** `tsc` and `eslint` are in the default
  allowlist (`src/core/done-policy.ts:18-21`), so a node *can* pick a
  static check as its `done`, and since backlog #7 such commands are
  classified `static-analysis` on their `gate_result`; still nothing
  requires one.
- **Scripts / generators — Partial.** Any allowlisted script can be a
  `done` (`npm run *`, `eval/flaky-check.mjs`, the simulator;
  `src/core/done-policy.ts:9-28`), but node roles are only
  `scout|construct|integrate` (`src/core/types.ts:8`) — there is no
  generator role and generated scripts are not tracked as a class.
- **Prose — Partial.** The Arbiter model-reviews the brief, report,
  changed paths, and done evidence, treating them as data
  (`src/adapter/agents.ts:217-236`; `README.md:341-347`), but emits no
  rubric score. Gauntlet scoring is `summary.json` node states
  (`eval/check-summary.mjs`; `README.md:370-374`), and the README
  states plainly the score "is not a model-quality measurement"
  (`README.md:391-396`).
- **Human review — Partial.** A human sees the plan's done list before
  `/execute`, can `/stop` at any time, merges `guild/<runId>/result`
  manually (`README.md:360-361`), and is asked on unresolvable
  ambiguity (`src/core/quest.ts:22,30`). Exact gap: the in-loop
  reviewer is the Arbiter subagent, not a human — there is no
  human-approval ledger event.
- **Layer taxonomy in gate events — Shipped-partial (backlog #7 v1).**
  `gate_result` carries an optional `layer`
  (`static-analysis|verification|script|unknown`,
  `src/core/ledger/events.ts`) stamped by `classifyDoneCommand`
  (`src/core/done-policy.ts`; package runners coarsely `script`) at both
  producers (adapter report gate, simulator), derived from the
  contemporaneous `spec.done` for older ledgers by the pure
  `src/core/gate-report.ts` replay, and aggregated as one `gates: …`
  status line. The fold still no-ops `gate_result`; exact gap: the
  layer reports only — nothing branches on it.
- **Correction-to-script promotion — Partial, detector-only (backlog
  #7 v1).** `src/core/corrections.ts` replays raw `note_added` events
  and surfaces a `correction candidate <nodeId>: same failure <n>x -
  consider a script node` status line when an identical deterministic
  verdict-format failure repeats ≥2 within one fingerprint segment
  (path-normalized, exit codes distinct, worker summaries excluded).
  By explicit decision there is **no** automatic script generation and
  no promotion ledger event: promotion stays planner/human via
  `/plan`.
- **Prose eval re-runs — Partial, structural-only (backlog #7 v1).**
  `suites/guildhall/prose.yaml` (same prompt/protected block as
  retry-flaky) is judged by `eval/check-prose.mjs`: deterministic
  offline invariants on per-node `report.md` files (exists for each
  `done` node, non-empty, ≤64 KiB, no placeholders, names evidence),
  with `guildhall-prose1/2` profiles in `gauntlet.yaml` beside the
  retry pair. No Arbiter rubric and no prose-change re-run trigger;
  exact gap: prose quality beyond structure is still unmeasured.
- **The five rules — Not present as text; not assessable.** The rules'
  wording does not exist in this repo (see the source caveat above:
  tree-wide grep for `Software Factory|verification pyramid|five rules`
  returns no matches, and `.guild/plans/software-factory.md:3` lists
  part 3 as "plus five rules" without stating them). This note does
  not invent rule text. The nearest counterparts, each already marked
  above, are: fail-closed gating (Partial, Part 1), never trust the
  worker's claim (Implemented in the judge,
  `src/core/report.ts:1-5`), capture corrections as notes (Partial,
  Part 2), measurable node goals (Partial, Part 2), and layer-labelled
  verification (Shipped-partial, backlog #7).

---

## Roster correction

The brief names Cartographer, Arbiter, Ranger, and Lorekeeper. The
repo registers exactly eight built-ins (`GUILD_AGENTS`,
`src/adapter/agents.ts:49-268`, asserted in
`test/coldstart.test.ts:24-33`):

| Agent | Where | Default |
| --- | --- | --- |
| Guildmaster | `src/adapter/agents.ts:50` | on — plans and dispatches; denies edit and shell by design |
| Cartographer | `src/adapter/agents.ts:86` | on — `agents.cartographer` defaults true (`src/core/config.ts:132,1440`); `agents.cartographer: false` disables it and the Guildmaster covers `/plan` (`src/adapter/agents.ts:1-6`) |
| Scout | `src/adapter/agents.ts:114` | on |
| Construct | `src/adapter/agents.ts:147` | on |
| Journeyman | `src/adapter/agents.ts:174` | on (general-purpose worker including edits and shell commands, `craft` skill) |
| Artificer | `src/adapter/agents.ts:194` | on (specialist; renamed from `designer` in 1.1.0, `CHANGELOG.md:42-44`) |
| Chronicler | `src/adapter/agents.ts:214` | on (specialist; renamed from `observer`, same CHANGELOG entry) |
| Arbiter | `src/adapter/agents.ts:236` | on — **sole default-on reviewer** (`src/adapter/agents.ts:2-4`; the old `reviewer` agent was removed in 1.1.0 and `agents.reviewer` aliases to `arbiter`, `CHANGELOG.md:45-47`) |

Defaults: all eight built-ins are on (`src/core/config.ts:1432-1441`).

- **Host built-in `general` agent — unavailable while Guildhall is active.**
  Guildhall removes the host's built-in `general` agent registration during
  the agent transform, falling back to a trailing catch-all deny permission
  rule when the host editor lacks remove; the existing subagent
  `execute.before` hook still refuses any `general` dispatch. The `general`
  id is reserved in Guildhall configuration, so `agents.general` cannot be
  defined. Guildmaster plans and dispatches (it denies edit and shell by
  design), and Journeyman performs general-purpose subagent work including
  edits and shell commands.

- **Ranger / Lorekeeper — Not present.** Grep of `src/`, `skills/`,
  and config for `Ranger|Lorekeeper` returns no matches; there is no
  such agent definition, config key, or skill. A user *can* define any
  custom id via `agents.<id>` with `description` + `system`
  (`README.md:165-210`) — that is a user-defined extension point, not
  a built-in roster entry.

## Roadmap, re-slotted honestly

The brief's roadmap slot ("M1 to M6: to be slotted in once their
contents are defined") is obsolete. At v1.2.0, **M0–M6 are done**
(`README.md:14-20` status table; `CHANGELOG.md:52-90` for 1.0.0):

- **M0** host contract verified against OpenCode v2.4.3, cold-start
  delta measured and CI-gated (`README.md:16`; `docs/m0-contract.md`).
- **M1** graph core, ledger, fingerprints, `runWhen`, caps, CLI
  simulator (`README.md:17`; `CHANGELOG.md:61-65`).
- **M2** thin adapter, agents, `guild_graph`/`guild_report` tools;
  live diamond check passed (`README.md:18`).
- **M3** `/plan`, `/execute`, quest mode, skills; run lifecycle
  (lease, resume, `/stop`) (`README.md:19`).
- **M4** server-side gates, tamper detection, tier chains, stall
  nudge, null ports, write-set scheduling (`CHANGELOG.md:69-84`).
- **M5** — *altered form*: worktree workspace is plain `git worktree`
  (`src/adapter/workspace.ts:1-11`; grep of `src/` for `Antakarsa`:
  no matches — core never names it), plus agentbox `Sandbox`
  (`README.md:296-301`). Both degrade to null + a `degradation` ledger
  event when absent (`CHANGELOG.md:81-84`).
- **M6a** cold-start CI gate (`test/coldstart.test.ts:45-47`).
  **M6b** Gauntlet suite, offline in CI, live results recorded
  (`README.md:368-397`).

Post-1.0 work already shipped (not milestone work): 1.1.0 added the
interactive TUI sidebar, live agent toggles and per-agent model pins
via the ~2 s config poll (`README.md:254-268`), custom agents and
prompt overrides, `/preset` plus named presets, seven bundled skills
wired (`interview`, `to-graph`, `handoff`, `tdd`, `verify`, `debug`, `craft`),
lifecycle toasts, and `guild_task` (`CHANGELOG.md:15-50`); the config
JSON Schema mirrors the core validator with a parity test
(`README.md:238-252`; `test/config.test.ts`). 1.1.1 is a packaging fix
(`CHANGELOG.md:7-13`).

### Post-1.0 backlog (the brief's still-missing items)

These are *not* M1–M6 work; they are gaps between the brief and
v1.2.0, in the order the brief raises them:

1. External triggers (webhook/issue/cron intake) — Implemented
   (backlog #1, altered form): signed file-inbox intake
   (`src/core/trigger.ts:80-124`) validates HMAC-SHA256 deliveries and
   `pollTriggerInbox` (`src/adapter/plugin.ts:619`) launches one quest
   per delivery, disabled by default (`triggers.enabled`,
   `src/core/config.ts:1397-1400`); an operator-owned forwarder still
   terminates webhook/cron/issue because the host API has no inbound
   HTTP surface (`src/core/trigger.ts:5-7`).
2. Versioned typed artifact and/or PR creation from
   `guild/<runId>/result` — Shipped-partial (backlog #2): the
   trigger-linkage follow-up is now shipped: `run_started` and
   `summary.json` carry optional trigger provenance
   `{deliveryId, source, tier?, label?}` (`RunSummary.trigger`,
   `src/core/artifact.ts`; `run_started.trigger`,
   `src/core/ledger/events.ts`), recorded, never applied.
   `summary.json` is versioned by `src/core/artifact.ts`
   (`SUMMARY_SCHEMA_VERSION = 1` at `:22`; `schemaVersion`,
   `artifactId`, `epoch`, `headSha`, `gates`) and `run_finished` stamps
   the identity additively (`src/adapter/tools.ts:2791-2796`); PR
   creation remains Not present (no push/remote surface, `pullRequest`
   absent at `src/core/artifact.ts:13-15,61-62`), a human merges the
   result branch.
3. Trust gate: a one-shot-rate threshold that promotes loops to
   unattended execution — Implemented opt-in (backlog #3): per-source
   trust graduation is now shipped: additive config
   `trust.graduation { minRuns?, minSuccessRate? }` (`src/core/config.ts`,
   `guildhall.schema.json`); when a trigger source's settled-run success
   history meets the threshold, the advisory trust gate's brief
   withholding is skipped for that source, never weakening hard gates.
   `trust.minOneShotRate` withholds a brief below the rate at
   `trust.minSamples` (`evaluateTrustGate`, `src/core/trust.ts:77-86`);
   unset or 0 keeps the gate off (reporting when unset), and promotion
   to unattended execution remains Not present.
4. Retry re-briefing with the node's own prior-failure note, and
   notes surviving resume in the fold — Shipped: the fold carries
   `lastFailureNote` (latest `note_added` sibling of `node_failed`, both
   orderings, cleared on amendment) and retry briefs quote it in a
   capped `prior-failure` data block; `guild_task` retries carry the
   prior error in memory only (no ledger there).
5. Measurable-goal fields (metric/target/threshold) on `NodeSpec`
   with a parser check — Shipped (backlog #5): optional advisory
   strings, validated in the parser (`target`/`threshold` require
   `metric`; `threshold` operator-prefixed), surfaced in worker and
   review briefs and fingerprinted when present; `done` exit 0
   remains the only gate.
6. Verifiability probe: dry-run `done` on the baseline before
   dispatch — Shipped (backlog #6): attempt-1 only, default on; a
   baseline pass or policy refusal withholds the brief (node stays
   ready, `note_added` only, evidence in `probe.log`).
7. Layer taxonomy on `gate_result` events, correction-to-script
   promotion, and prose eval re-runs — Shipped-partial (backlog #7 v1):
   layers stamped/derived and aggregated in status; correction
   promotion detector-only (no automatic scripts, promotion stays
   human via `/plan`); prose eval structural-only (deterministic
   checker + Gauntlet suite, no rubric).
8. The five rules as written text — absent from the repo; to be
   assessed only once the text is supplied.
9. Enforcement of free-models-only — Shipped-partial (backlog #9):
   the hard block is shipped for trigger-launched quests: a trigger is
   refused before it claims if would-be-used models include a paid or
   unknown-priced model (journal reasons `paid-model-refused` /
   `unknown-model-refused`, `src/adapter/plugin.ts`). Interactive
   sessions remain warn-only: configured refs are classified against
   host pricing (`src/core/free-models.ts:38-61,103-138`), paid still
   dispatches there and nothing is mutated
   (`src/core/free-models.ts:2-8`).

## Decisions A–G and the explicit NOT-do list

Recorded from the refresh plan (`.guild/plans/software-factory-refresh.md:5`);
each later item needs ledger/A-B evidence first:

- **A. Output contract:** no PR creation in v1 — no push/remote surface;
  the result stays on `guild/<runId>/result` and a human merges it
  (`src/core/artifact.ts:13-15,61-62`). Trigger linkage now shipped:
  additive optional (`deliveryId`, `source`, `tier?`, `label?`)
  provenance in `run_started` and artifact v1; PR creation stays absent.
- **B. Trust graduation:** per-source graduation now shipped
  (`trust.graduation { minRuns?, minSuccessRate? }`,
  `src/core/config.ts`; a graduated trigger source skips the advisory
  gate's brief withholding, hard gates never weakened) — promotion to
  unattended status still later: a per-source/task-type bucket,
  fail-closed for unattended triggers until rate and `minSamples` clear
  (`evaluateTrustGate`, `src/core/trust.ts:77-86`); interactive quests
  unchanged. Nothing graduates to unattended status.
- **C. Measurable goals:** stay advisory in the engine; measurement is
  encoded inside the `done` command/script, and the `done` exit code
  remains the only gate (`src/core/report.ts:53-91`).
- **D. Correction capture:** keep the repeated-failure detector as
  shipped (`src/core/corrections.ts`); no human-edit capture and no
  end-of-quest question in unattended runs.
- **E. Pyramid enforcement:** a deterministic `/plan` warning is later,
  on evidence only; no runtime layer-based scheduling and no
  layer-ordering enforcement (`src/core/done-policy.ts` stamps the
  `layer` only).
- **F. Free models:** warn-only pricing classification stays global for
  interactive sessions (`src/core/free-models.ts:2-8,38-61`);
  hard-blocking paid/unknown has shipped for trigger-launched quests
  (pre-claim refusal, journal reasons `paid-model-refused` /
  `unknown-model-refused`).
- **G. Codebase verifiability:** Scout may report it and the planner may
  add explicit nodes; no automatic graph mutation.

Explicit NOT-do list: no Ranger/Lorekeeper agents (see the roster
correction above), no automatic script generation or promotion, no
rubric prose scoring, no layer-based scheduling, and no PR creation.
Per `AGENTS.md`, adding an agent, skill or hook without a recorded A/B
win (Gauntlet or any ledger-based comparison) is an anti-pattern.
