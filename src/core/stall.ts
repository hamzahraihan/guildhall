/**
 * Stall detection (docs/spec.md section 8; launch hook 3): a node with no
 * activity for STALL_MS is stalled. The adapter nudges the worker
 * (`nudge_sent` ledger events) at most MAX_STALL_NUDGES times per node; a
 * node still stalled after that fails with reason 'timeout' and the driver
 * stops and asks. Pure functions over ledger events plus caller-supplied
 * activity times: no clock, no I/O.
 */
import type { LedgerEvent } from './ledger/events.ts';
import type { NodeRecord } from './types.ts';

/** Idle window after which a working node counts as stalled. */
export const STALL_MS = 10 * 60_000;

/** Maximum stall nudges per node before it fails with 'timeout'. */
export const MAX_STALL_NUDGES = 2;

export type StallAction =
  | { kind: 'nudge'; id: string; nudges: number; idleMs: number }
  | { kind: 'fail'; id: string; nudges: number; idleMs: number };

function payloadNodeId(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const record = payload as { id?: unknown; nodeId?: unknown };
  if (typeof record.id === 'string') return record.id;
  if (typeof record.nodeId === 'string') return record.nodeId;
  return undefined;
}

/** Last ledger activity (epoch ms) per node id, from event timestamps. */
export function nodeActivity(events: readonly LedgerEvent[]): Map<string, number> {
  const activity = new Map<string, number>();
  for (const event of events) {
    const id = payloadNodeId(event.payload);
    if (id === undefined) continue;
    const ts = Date.parse(event.ts);
    if (Number.isNaN(ts)) continue;
    activity.set(id, ts);
  }
  return activity;
}

/** How many stall nudges a node has already received, per the ledger. */
export function nudgeCounts(events: readonly LedgerEvent[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.type !== 'nudge_sent') continue;
    const id = payloadNodeId(event.payload);
    if (id === undefined) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * Stall actions to take at `nowMs`, in node id order.
 *
 * Candidates are `running`/`verifying` nodes (activity from the ledger) and
 * `ready` nodes with a recorded brief hand-out (`briefTimes`): in the
 * adapter flow a worker sits in `ready` until it reports, so the brief time
 * is its last activity signal. Ready nodes without a brief time are the
 * driver's to dispatch, not stalls.
 */
export function stallActions(
  events: readonly LedgerEvent[],
  records: Record<string, NodeRecord>,
  nowMs: number,
  briefTimes?: ReadonlyMap<string, number>,
): StallAction[] {
  const activity = nodeActivity(events);
  const nudges = nudgeCounts(events);
  const actions: StallAction[] = [];
  for (const id of Object.keys(records).sort()) {
    const stateName = records[id]!.state.state;
    let last: number | undefined;
    if (stateName === 'running' || stateName === 'verifying') {
      last = activity.get(id);
    } else if (stateName === 'ready') {
      last = briefTimes?.get(id);
    } else {
      continue;
    }
    if (last === undefined) continue;
    const idleMs = nowMs - last;
    if (idleMs <= STALL_MS) continue;
    const sent = nudges.get(id) ?? 0;
    if (sent < MAX_STALL_NUDGES) {
      actions.push({ kind: 'nudge', id, nudges: sent + 1, idleMs });
    } else {
      actions.push({ kind: 'fail', id, nudges: sent, idleMs });
    }
  }
  return actions;
}
