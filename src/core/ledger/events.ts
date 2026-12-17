/**
 * Ledger event shapes. See docs/spec.md section 3.
 * One JSON object per line in `.guild/runs/<runId>/events.jsonl`.
 */
import type { FailureReason, NodeSpec, Tier } from '../types.ts';
import type { TriggerSource } from '../trigger.ts';

export const LEDGER_VERSION = 1;

export type LedgerEventType =
  | 'run_started'
  | 'node_added'
  | 'node_amended'
  | 'node_removed'
  | 'node_ready'
  | 'node_dispatched'
  | 'node_reported'
  | 'gate_result'
  | 'node_done'
  | 'node_failed'
  | 'node_skipped'
  | 'note_added'
  | 'nudge_sent'
  | 'degradation'
  | 'usage'
  | 'run_stopped'
  | 'run_finished'
  | 'run_epoch';

export interface LedgerEvent<T = unknown> {
  /** Per-event schema version. Readers accept <= their own, refuse newer. */
  v: number;
  seq: number;
  ts: string;
  runId: string;
  type: LedgerEventType;
  payload: T;
}

export interface NodeAddedPayload {
  spec: NodeSpec;
  /** Hash of the semantic fields at load time. */
  fingerprint: string;
}

export interface NodeRemovedPayload {
  id: string;
}

export interface NodeTransitionPayload {
  id: string;
}

/**
 * How a `node_done` settlement was proven (backlog #3 trust reporting):
 * `direct` (gate passed, no review needed), `review-approved` (independent
 * review approved a verified node), or `arbiter-disabled` (settled without
 * review because the arbiter is off). Optional and backward compatible:
 * ledgers written before this field fall back to the note-text heuristic
 * in src/core/trust.ts.
 */
export type NodeDoneProvenance = 'direct' | 'review-approved' | 'arbiter-disabled';

export interface NodeDonePayload extends NodeTransitionPayload {
  provenance?: NodeDoneProvenance;
}

export interface NodeDispatchedPayload {
  id: string;
  sessionID: string;
  attempt: number;
  model?: string;
}

/**
 * Gate layer taxonomy (backlog #7): which class of check a `done` command
 * is. `static-analysis` (tsc/eslint), `verification` (test runners),
 * `script` (package runners and direct script files — coarse: the runner
 * is classified, not the script body), or `unknown`. Optional on the
 * payload: newest writers stamp it via `classifyDoneCommand` in
 * done-policy.ts, older ledgers derive it from the contemporaneous
 * `spec.done` at read time (src/core/gate-report.ts). Tamper verdicts are
 * never a gate layer: they land as `node_failed{reason:'tampered'}`.
 */
export type GateLayer = 'static-analysis' | 'verification' | 'script' | 'unknown';

export interface GateResultPayload {
  id: string;
  exitCode: number;
  tampered: boolean;
  evidencePath?: string;
  layer?: GateLayer;
}

export interface NodeFailedPayload {
  id: string;
  reason: FailureReason;
}

export interface NoteAddedPayload {
  nodeId?: string;
  text: string;
}

export interface DegradationPayload {
  kind: 'no_sandbox' | 'no_workspace_isolation' | (string & {});
}

export interface UsagePayload {
  id: string;
  tokens: number;
}

export interface RunFinishedPayload {
  resultBranch?: string;
  /**
   * Additive typed-artifact stamp (backlog #2): the summary's
   * `schemaVersion`/`artifactId`/`headSha`, stamped so the ledger alone
   * identifies the finished artifact. Optional: ledgers written before
   * this field have none of it.
   */
  schemaVersion?: number;
  artifactId?: string;
  headSha?: string | null;
}

/**
 * Boundary between executions in one run directory: a finished run being
 * reused for a new execution appends this, and per-execution accounting
 * (provider-failure counts today) restarts after it.
 */
export interface RunEpochPayload {
  epoch: number;
}

/**
 * External-trigger provenance recorded at seed time (backlog #2 remainder):
 * the delivery values the envelope requested, never anything applied.
 * Optional: ledgers seeded before this field, or for non-trigger runs,
 * carry none and replay unchanged.
 */
export interface RunStartedTriggerPayload {
  deliveryId: string;
  source: TriggerSource;
  tier?: Tier;
  label?: string;
}

export type LedgerPayloadByType = {
  run_started: { planPath?: string; quest?: boolean; trigger?: RunStartedTriggerPayload };
  node_added: NodeAddedPayload;
  node_amended: NodeAddedPayload;
  node_removed: NodeRemovedPayload;
  node_ready: NodeTransitionPayload;
  node_dispatched: NodeDispatchedPayload;
  node_reported: NodeTransitionPayload;
  gate_result: GateResultPayload;
  node_done: NodeDonePayload;
  node_failed: NodeFailedPayload;
  node_skipped: NodeTransitionPayload;
  note_added: NoteAddedPayload;
  nudge_sent: { nodeId?: string };
  degradation: DegradationPayload;
  usage: UsagePayload;
  run_stopped: Record<string, never>;
  run_finished: RunFinishedPayload;
  run_epoch: RunEpochPayload;
};
