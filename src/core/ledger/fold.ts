/**
 * Fold the ledger into run state. Pure and deterministic: no clock, no
 * randomness, no I/O. See docs/spec.md section 3.
 */
import { initialNodeState, type NodeRecord, type RunState } from '../types.ts';
import { LEDGER_VERSION, type LedgerEvent } from './events.ts';

export class LedgerVersionError extends Error {
  readonly eventVersion: number;
  readonly supported: number;

  constructor(eventVersion: number, supported: number) {
    super(`ledger event version ${eventVersion} is newer than this Guildhall supports (${supported}); upgrade Guildhall`);
    this.name = 'LedgerVersionError';
    this.eventVersion = eventVersion;
    this.supported = supported;
  }
}

export function emptyRunState(runId: string): RunState {
  return { runId, nodes: {}, usage: { tokens: 0 }, degradations: [], stopped: false, finished: false };
}

/**
 * Fold events (sorted by seq) into the run state. Returns a new state; the
 * input state is not mutated.
 *
 * Amendment semantics (docs/spec.md section 4): a changed fingerprint
 * invalidates the node. Unfinished nodes reset to pending with fresh attempts;
 * completed work (done, cancelled) is never re-run by an amendment.
 */
export function fold(events: readonly LedgerEvent[], initial?: RunState): RunState {
  const state: RunState = initial ? structuredClone(initial) : emptyRunState(events[0]?.runId ?? '');
  for (const event of events) {
    if (event.v > LEDGER_VERSION) throw new LedgerVersionError(event.v, LEDGER_VERSION);
    if (event.v < 1 || !Number.isInteger(event.v)) throw new Error(`invalid ledger event version ${event.v}`);
    state.runId = event.runId;
    apply(state, event);
  }
  return state;
}

function apply(state: RunState, event: LedgerEvent): void {
  const payload = event.payload as Record<string, unknown> | undefined;
  switch (event.type) {
    case 'run_started':
      if ((payload as { quest?: unknown } | undefined)?.quest === true) state.quest = true;
      break;
    case 'node_added': {
      const { spec, fingerprint } = payload as { spec: NodeRecord['spec']; fingerprint: string };
      const existing = state.nodes[spec.id];
      const nodeState = existing ? existing.state : initialNodeState();
      nodeState.fingerprint = fingerprint;
      state.nodes[spec.id] = { spec, state: nodeState };
      break;
    }
    case 'node_amended': {
      const { spec, fingerprint } = payload as { spec: NodeRecord['spec']; fingerprint: string };
      const existing = state.nodes[spec.id];
      const nodeState = existing ? existing.state : initialNodeState();
      if (nodeState.state !== 'done' && nodeState.state !== 'cancelled') {
        const fresh = initialNodeState();
        fresh.fingerprint = fingerprint;
        state.nodes[spec.id] = { spec, state: fresh };
      } else {
        nodeState.fingerprint = fingerprint;
        state.nodes[spec.id] = { spec, state: nodeState };
      }
      break;
    }
    case 'node_removed': {
      const { id } = payload as { id: string };
      delete state.nodes[id];
      break;
    }
    case 'node_ready':
    case 'node_skipped': {
      const record = state.nodes[(payload as { id: string }).id];
      if (record) record.state.state = event.type === 'node_ready' ? 'ready' : 'skipped';
      break;
    }
    case 'node_dispatched': {
      const { id, sessionID, attempt, model } = payload as {
        id: string;
        sessionID: string;
        attempt: number;
        model?: string;
      };
      const record = state.nodes[id];
      if (record) {
        record.state.state = 'running';
        record.state.attempts = attempt;
        record.state.sessionID = sessionID;
        if (model !== undefined) record.state.model = model;
        delete record.state.reason;
      }
      break;
    }
    case 'node_reported': {
      const record = state.nodes[(payload as { id: string }).id];
      if (record) record.state.state = 'verifying';
      break;
    }
    case 'gate_result':
      break;
    case 'node_done': {
      const record = state.nodes[(payload as { id: string }).id];
      if (record) record.state.state = 'done';
      break;
    }
    case 'node_failed': {
      const { id, reason } = payload as { id: string; reason: NodeRecord['state']['reason'] };
      const record = state.nodes[id];
      if (record) {
        record.state.state = 'failed';
        if (reason !== undefined) record.state.reason = reason;
      }
      break;
    }
    case 'note_added':
      break;
    case 'nudge_sent':
      break;
    case 'degradation': {
      const kind = (payload as { kind: string }).kind;
      if (!state.degradations.includes(kind)) state.degradations.push(kind);
      break;
    }
    case 'usage': {
      const { id, tokens } = payload as { id: string; tokens: number };
      state.usage.tokens += tokens;
      const record = state.nodes[id];
      if (record) record.state.tokens += tokens;
      break;
    }
    case 'run_stopped':
      state.stopped = true;
      // Stopping cancels every node that has not reached a terminal state,
      // mirroring graph.cancelAll: the fold is the only state a resumed
      // reader sees, so the cancellation must be derivable from the log.
      for (const record of Object.values(state.nodes)) {
        const name = record.state.state;
        if (name !== 'done' && name !== 'failed' && name !== 'skipped' && name !== 'cancelled') {
          record.state.state = 'cancelled';
        }
      }
      break;
    case 'run_finished': {
      state.finished = true;
      const branch = (payload as { resultBranch?: string } | undefined)?.resultBranch;
      if (branch !== undefined) state.resultBranch = branch;
      break;
    }
    case 'run_epoch': {
      // A finished run directory reused for a new execution: the run is
      // active again. Node state (attempts, failures) intentionally carries
      // over so the retry policy can retry the nodes the old execution left.
      const epoch = (payload as { epoch?: unknown } | undefined)?.epoch;
      state.epoch = typeof epoch === 'number' ? epoch : (state.epoch ?? 0) + 1;
      state.finished = false;
      break;
    }
    default:
      break;
  }
}
