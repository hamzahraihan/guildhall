/**
 * Graph engine: pure transition computation over node records.
 * See docs/spec.md section 2. The caller applies transitions and appends
 * ledger events; this module never performs I/O.
 */
import { isSettled } from './types.ts';
import type { FailureReason, NodeRecord, NodeStateName, RunWhen } from './types.ts';

export interface NextResult {
  /** Pending nodes whose runWhen now holds, dispatchable. */
  ready: string[];
  /** Failed nodes with attempts left, to be retried. */
  retry: string[];
  /** Pending nodes whose runWhen can never hold. */
  skipped: string[];
}

export interface NextOptions {
  /**
   * Nodes whose tier chain is exhausted by provider failures. A failed node
   * in this set never retries and counts as settled for its dependents, even
   * with attempts left (docs/spec.md section 7). Supplied by the adapter,
   * which owns the chain configuration.
   */
  exhausted?: ReadonlySet<string>;
}

/** Evaluate one node's runWhen over its dependencies' settled states. */
export function runWhenHolds(records: Record<string, NodeRecord>, id: string, options?: NextOptions): boolean {
  const record = records[id];
  if (!record) return false;
  const condition: RunWhen = record.spec.runWhen;
  const deps = record.spec.dependsOn;
  if (condition === 'all_settled') return deps.every((dep) => settledState(records, dep, options) !== undefined);
  if (condition === 'all_ok') return deps.every((dep) => settledState(records, dep, options) === 'done');
  // any_failed: all settled and at least one failed or cancelled. Skipped never triggers.
  const settled = deps.map((dep) => settledState(records, dep, options));
  return settled.every((s) => s !== undefined) && settled.some((s) => s === 'failed' || s === 'cancelled');
}

/** True when some dependency is settled and makes an eventual `all_ok` impossible. */
function allOkImpossible(records: Record<string, NodeRecord>, id: string, options?: NextOptions): boolean {
  const deps = records[id]?.spec.dependsOn ?? [];
  return deps.some((dep) => {
    const settled = settledState(records, dep, options);
    return settled !== undefined && settled !== 'done';
  });
}

/**
 * The dependency's state once its outcome is fixed, or undefined while it can
 * still change. A retryable `failed` is not settled, unless its tier chain
 * is exhausted.
 */
function settledState(
  records: Record<string, NodeRecord>,
  id: string,
  options?: NextOptions,
): NodeStateName | undefined {
  const record = records[id];
  if (!record) return undefined;
  const settled =
    isSettled(record.spec, record.state) ||
    (record.state.state === 'failed' && (options?.exhausted?.has(id) ?? false));
  return settled ? record.state.state : undefined;
}

/** Compute the transitions the run should take now. Pure. */
export function next(records: Record<string, NodeRecord>, options?: NextOptions): NextResult {
  const result: NextResult = { ready: [], retry: [], skipped: [] };
  for (const id of Object.keys(records).sort()) {
    const { spec, state } = records[id]!;
    if (state.state === 'pending') {
      const depsSettled = spec.dependsOn.every((dep) => settledState(records, dep, options) !== undefined);
      if (depsSettled && runWhenHolds(records, id, options)) result.ready.push(id);
      else if (depsSettled || allOkImpossible(records, id, options)) result.skipped.push(id);
    } else if (state.state === 'failed' && state.attempts < spec.maxAttempts && !(options?.exhausted?.has(id) ?? false)) {
      result.retry.push(id);
    }
  }
  return result;
}

/** Apply next()'s transitions in place. Caller appends the matching ledger events. */
export function applyNext(records: Record<string, NodeRecord>, result: NextResult): void {
  for (const id of result.ready) setState(records, id, 'ready');
  for (const id of result.retry) setState(records, id, 'ready');
  for (const id of result.skipped) setState(records, id, 'skipped');
}

/** Mark a ready node dispatched. Counts one attempt. */
export function dispatch(
  records: Record<string, NodeRecord>,
  id: string,
  info: { sessionID: string; model?: string },
): void {
  const record = records[id];
  if (!record || record.state.state !== 'ready') throw new Error(`node ${id} is not ready`);
  record.state.state = 'running';
  record.state.attempts += 1;
  record.state.sessionID = info.sessionID;
  if (info.model !== undefined) record.state.model = info.model;
  delete record.state.reason;
}

/** Mark a running node as verifying (its report arrived). */
export function reportReceived(records: Record<string, NodeRecord>, id: string): void {
  requireState(records, id, 'running');
  setState(records, id, 'verifying');
}

/** Finish verification. A pass moves to done; a failure carries its reason. */
export function verify(
  records: Record<string, NodeRecord>,
  id: string,
  outcome: { ok: true } | { ok: false; reason: FailureReason },
): void {
  requireState(records, id, 'verifying');
  if (outcome.ok) {
    setState(records, id, 'done');
    return;
  }
  const record = records[id]!;
  record.state.state = 'failed';
  record.state.reason = outcome.reason;
}

/** Cancel every node that is not final (used by /stop). */
export function cancelAll(records: Record<string, NodeRecord>): string[] {
  const cancelled: string[] = [];
  for (const id of Object.keys(records).sort()) {
    const state = records[id]!.state.state;
    if (state !== 'done' && state !== 'failed' && state !== 'skipped' && state !== 'cancelled') {
      setState(records, id, 'cancelled');
      cancelled.push(id);
    }
  }
  return cancelled;
}

/** Direct dependents of a node. */
export function dependentsOf(records: Record<string, NodeRecord>, id: string): string[] {
  return Object.keys(records)
    .filter((other) => records[other]!.spec.dependsOn.includes(id))
    .sort();
}

function requireState(records: Record<string, NodeRecord>, id: string, expected: NodeStateName): void {
  const record = records[id];
  if (!record || record.state.state !== expected) {
    throw new Error(`node ${id} is ${record?.state.state ?? 'missing'}, expected ${expected}`);
  }
}

function setState(records: Record<string, NodeRecord>, id: string, state: NodeStateName): void {
  const record = records[id];
  if (!record) throw new Error(`node ${id} is missing`);
  record.state.state = state;
}
