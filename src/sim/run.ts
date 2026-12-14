/**
 * Simulation engine: drives the graph, ledger and scheduler against a fake
 * host. This is the M1 CLI simulator's core, testable without the host.
 * See docs/spec.md section 12 ("Crash injection", DAG invariants).
 */
import { checkCaps, type Caps } from '../core/caps.ts';
import { classifyDoneCommand } from '../core/done-policy.ts';
import { next } from '../core/graph.ts';
import { fingerprintNode } from '../core/fingerprint.ts';
import type { LedgerEvent } from '../core/ledger/events.ts';
import { fold as foldEvents } from '../core/ledger/fold.ts';
import { LedgerStore } from '../core/ledger/store.ts';
import { pickDispatchable, type WritableNode } from '../core/scheduler.ts';
import type { NodeRecord, Plan, RunState } from '../core/types.ts';

export type SimOutcome = 'pass' | 'fail' | 'fail-once';

export interface SimOptions {
  plan: Plan;
  /** Run directory, `.guild/runs/<runId>`. */
  runDir: string;
  /** Workspace isolation; false exercises write-set scheduling. */
  isolated?: boolean;
  snapshotEvery?: number;
  now?: () => number;
  /** Outcome per node id. Default pass. */
  outcomes?: Record<string, SimOutcome>;
  /** Simulate death after this many appended events in this invocation. */
  killAfter?: number;
  /** Continue an existing run instead of starting fresh. */
  resume?: boolean;
  /** Read a brief file for fingerprinting. Default: read from disk, '' when missing. */
  readBrief?: (path: string) => string | undefined;
  caps?: Caps;
}

export interface SimResult {
  final: RunState;
  appended: number;
  killed: boolean;
}

/** Run (or resume) a simulated graph execution to completion or death. */
export function runSimulation(options: SimOptions): SimResult {
  const isolated = options.isolated ?? false;
  const caps = options.caps ?? { maxNodes: 24, maxAttempts: 2 };
  const outcomes = options.outcomes ?? {};
  const readBrief = options.readBrief ?? (() => undefined);
  const store = LedgerStore.open({
    dir: options.runDir,
    runId: runIdOf(options.runDir),
    ...(options.snapshotEvery !== undefined ? { snapshotEvery: options.snapshotEvery } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  let appended = 0;
  // Genuine re-read point: the initial load (a resumed invocation must see
  // whatever a prior, possibly killed, invocation left on disk).
  let state = store.fold();
  let records: Record<string, NodeRecord> = state.nodes;

  // Single-writer invariant: this invocation is the sole writer to `store`
  // between the initial fold above and the return statements below, and every
  // append it makes goes through `emit`. `emit` therefore keeps the
  // in-memory state in lockstep with disk by folding only the event it just
  // appended onto the current state — no disk re-read. Writes made outside
  // `emit` (another writer, another invocation) are NOT picked up here; they
  // are only seen at a full `store.fold()` re-read point: the initial load
  // above and the simulated kill returns below.
  const emit = (fn: () => LedgerEvent): void => {
    const event = fn();
    state = foldEvents([event], state);
    records = state.nodes;
    appended += 1;
    store.maybeSnapshot();
  };

  const fresh = Object.keys(state.nodes).length === 0;
  if (!fresh && !options.resume) {
    throw new Error(`run already exists in ${options.runDir}; pass resume: true or use a fresh directory`);
  }
  if (fresh) {
    emit(() => store.append('run_started', {}));
    for (const spec of options.plan.nodes) {
      const fingerprint = fingerprintNode(spec, readBrief);
      emit(() => store.append('node_added', { spec, fingerprint }));
    }
  }

  // Reconcile children left behind by a dead run (docs/spec.md section 3, Resume).
  for (const id of Object.keys(records).sort()) {
    const record = records[id]!;
    if (record.state.state === 'running' || record.state.state === 'verifying') {
      emit(() => store.append('node_failed', { id, reason: 'orphaned' }));
    }
  }

  let guard = 0;
  for (;;) {
    guard += 1;
    if (guard > 10_000) throw new Error('simulation did not settle');

    const step = next(records);
    for (const id of [...step.ready, ...step.retry].sort()) emit(() => store.append('node_ready', { id }));
    for (const id of step.skipped) emit(() => store.append('node_skipped', { id }));

    const readyNodes = Object.keys(records)
      .filter((id) => records[id]!.state.state === 'ready')
      .sort();
    const running = Object.values(records).filter((record) => record.state.state === 'running');
    const toDispatch = pickDispatchable(
      readyNodes.map((id) => writableFor(records, id)),
      running.map((record) => writableFor(records, record.spec.id)),
      isolated,
    );

    let dispatchedAny = false;
    for (const id of toDispatch) {
      const record = records[id]!;
      const capCheck = checkCaps(caps, { nodeCount: Object.keys(records).length, tokens: state.usage.tokens });
      if (capCheck.hit !== undefined) break;

      const attempt = record.state.attempts + 1;
      const sessionID = `ses_sim_${id}_${attempt}`;
      emit(() => store.append('node_dispatched', { id, sessionID, attempt }));
      dispatchedAny = true;

      // Fake child completes at once; the gate outcome is scripted.
      // Each emit folds its event onto `state`/`records`, performing the
      // running/verifying/done-or-failed transition and the usage accounting.
      emit(() => store.append('node_reported', { id }));
      const outcome = outcomes[id] ?? 'pass';
      const fails = outcome === 'fail' || (outcome === 'fail-once' && attempt === 1);
      emit(() =>
        store.append('gate_result', {
          id,
          exitCode: fails ? 1 : 0,
          tampered: false,
          layer: classifyDoneCommand(record.spec.done ?? ''),
        }),
      );
      emit(() => store.append('usage', { id, tokens: 100 }));
      if (fails) {
        emit(() => store.append('node_failed', { id, reason: 'failed' }));
      } else {
        emit(() => store.append('node_done', { id }));
      }

      if (options.killAfter !== undefined && appended >= options.killAfter) {
        // Simulated death: a fresh process would fold from disk, so this
        // return deliberately re-reads the ledger instead of trusting the
        // incremental in-memory state.
        return { final: store.fold(), appended, killed: true };
      }
    }

    const allSettled = Object.values(records).every(
      (record) =>
        record.state.state === 'done' ||
        record.state.state === 'skipped' ||
        record.state.state === 'cancelled' ||
        (record.state.state === 'failed' && record.state.attempts >= record.spec.maxAttempts),
    );
    if (allSettled && !dispatchedAny) break;
    if (options.killAfter !== undefined && appended >= options.killAfter) {
      // Simulated death: re-read from disk, as a fresh process would.
      return { final: store.fold(), appended, killed: true };
    }
  }

  emit(() => store.append('run_finished', {}));
  // No re-read here: under the single-writer invariant `emit` has folded
  // every appended event (including `run_finished`) onto `state`.
  return { final: state, appended, killed: false };
}

function writableFor(records: Record<string, NodeRecord>, id: string): WritableNode {
  const record = records[id]!;
  return { id, readOnly: record.spec.role === 'scout', writes: record.spec.writes };
}

function runIdOf(runDir: string): string {
  const parts = runDir.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? 'sim';
}

/** Compact status text, mirroring the spec's status table. */
export function formatStatus(state: RunState): string {
  const rows = Object.keys(state.nodes)
    .sort()
    .map((id) => {
      const { state: node } = state.nodes[id]!;
      const reason = node.reason ? ` (${node.reason})` : '';
      return `${id.padEnd(12)} ${node.state.padEnd(10)} attempts=${node.attempts} tokens=${node.tokens}${reason}`;
    });
  return [`run ${state.runId} tokens=${state.usage.tokens}`, ...rows].join('\n');
}
