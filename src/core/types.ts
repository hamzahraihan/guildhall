/**
 * Domain types for the Guildhall graph core.
 * See docs/spec.md sections 1-3 and GLOSSARY.md.
 * No host imports may ever appear in this tree.
 */

/** What a node does. Orthogonal to tier. */
export type Role = 'scout' | 'construct' | 'integrate';

/** Which ordered model chain runs a node. Orthogonal to role. */
export type Tier = 'fast' | 'standard' | 'deep';

export type Risk = 'low' | 'high';

/** When a node may run, evaluated over settled dependency states. */
export type RunWhen = 'all_ok' | 'all_settled' | 'any_failed';

/** Node lifecycle states. See docs/spec.md section 2. */
export type NodeStateName =
  | 'pending'
  | 'ready'
  | 'running'
  | 'verifying'
  | 'done'
  | 'failed'
  | 'skipped'
  | 'cancelled';

/** Why a node failed. See docs/spec.md section 2. */
export type FailureReason =
  | 'failed'
  | 'tampered'
  | 'over_budget'
  | 'not_run'
  | 'orphaned'
  | 'timeout'
  | 'provider';

/** A validated node from the plan. */
export interface NodeSpec {
  readonly id: string;
  readonly role: Role;
  readonly tier: Tier;
  readonly dependsOn: readonly string[];
  readonly runWhen: RunWhen;
  readonly goal: string;
  /**
   * Measurable-goal criteria (backlog #5), advisory only: shown to the
   * worker and the Arbiter, never judged. The `done` exit code remains the
   * only gate. `target`/`threshold` require `metric`.
   */
  readonly metric?: string;
  readonly target?: string;
  readonly threshold?: string;
  /** Path to the full brief, expanded at dispatch. */
  readonly brief?: string;
  readonly inputs: readonly string[];
  /** Verification command. Required unless role scout or risk high. */
  readonly done?: string;
  /** Paths the node may change. Empty for scouts. */
  readonly writes: readonly string[];
  /** Paths that must not change. Disjoint from writes. */
  readonly protected: readonly string[];
  readonly risk: Risk;
  readonly maxAttempts: number;
  readonly maxTokens?: number;
}

/** A validated plan. */
export interface Plan {
  readonly nodes: readonly NodeSpec[];
}

/** Mutable per-node state carried by the run. */
export interface NodeState {
  state: NodeStateName;
  attempts: number;
  reason?: FailureReason;
  sessionID?: string;
  model?: string;
  tokens: number;
  /** Fingerprint of the spec the state was accepted for. */
  fingerprint?: string;
  /**
   * The latest failure note for this node (backlog #4): the last `note_added`
   * that explains a `node_failed`, folded so a retry brief can quote it.
   * Optional for snapshot compatibility: an old snapshot without it folds
   * from the tail as before (the note is simply unavailable until the next
   * failure records one).
   */
  lastFailureNote?: string;
  /**
   * Fold-internal pending note: the latest `note_added` for this node since
   * its last dispatch, not yet promoted. It becomes `lastFailureNote` only
   * on `node_failed`; a successful outcome discards it. Carried in the state
   * (and snapshots) so a prefix-resume split between the note and the
   * failure folds identically to a whole-ledger fold. Cleared when the
   * promotion or discard happens, so settled states stay clean.
   */
  pendingFailureNote?: string;
}

/** One node's spec plus its current state. */
export interface NodeRecord {
  spec: NodeSpec;
  state: NodeState;
}

/** The folded run state. This is a pure function of the ledger. */
export interface RunState {
  runId: string;
  nodes: Record<string, NodeRecord>;
  usage: { tokens: number };
  degradations: string[];
  stopped: boolean;
  finished: boolean;
  /**
   * Latest execution epoch in this run directory (absent = 0: a ledger that
   * predates epochs is one execution). Bumped by `run_epoch` when a finished
   * run is reused for a new execution.
   */
  epoch?: number;
  /** True when the run was started by a quest cue (docs/spec.md section 8). */
  quest?: boolean;
  resultBranch?: string;
}

export function initialNodeState(): NodeState {
  return { state: 'pending', attempts: 0, tokens: 0 };
}

export function isTerminal(name: NodeStateName): boolean {
  return name === 'done' || name === 'failed' || name === 'skipped' || name === 'cancelled';
}

/**
 * A dependency is settled when its outcome can no longer change:
 * a terminal state that is not a retryable failure.
 * `failed` with attempts left is NOT settled - the retry may still succeed,
 * so dependents must keep waiting. See docs/spec.md section 2.
 */
export function isSettled(spec: NodeSpec, state: NodeState): boolean {
  if (!isTerminal(state.state)) return false;
  if (state.state === 'failed' && state.attempts < spec.maxAttempts) return false;
  return true;
}
