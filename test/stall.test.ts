/**
 * Stall detection (docs/spec.md section 8): idle running/verifying nodes
 * (and briefed ready nodes) are nudged at most twice, then failed.
 */
import { describe, expect, it } from 'vitest';
import type { LedgerEvent } from '../src/core/ledger/events.ts';
import { MAX_STALL_NUDGES, STALL_MS, nodeActivity, stallActions } from '../src/core/stall.ts';
import type { LedgerEventType } from '../src/core/ledger/events.ts';
import type { NodeRecord, NodeSpec } from '../src/core/types.ts';

const T0 = Date.parse('2026-12-09T00:00:00.000Z');

function ev(seq: number, type: LedgerEventType, payload: unknown, ts: number): LedgerEvent {
  return { v: 1, seq, ts: new Date(ts).toISOString(), runId: 'r', type, payload } as LedgerEvent;
}

function spec(id: string): NodeSpec {
  return {
    id,
    role: 'construct',
    tier: 'standard',
    dependsOn: [],
    runWhen: 'all_ok',
    goal: 'g',
    inputs: [],
    writes: [],
    protected: [],
    risk: 'low',
    maxAttempts: 2,
  };
}

function record(id: string, state: NodeRecord['state']['state']): NodeRecord {
  return { spec: spec(id), state: { state, attempts: 1, tokens: 0 } };
}

describe('stallActions', () => {
  it('nudges a running node idle past the stall window', () => {
    const records = { a: record('a', 'running') };
    const events = [ev(1, 'node_dispatched', { id: 'a', sessionID: 's', attempt: 1 }, T0)];
    const actions = stallActions(events, records, T0 + STALL_MS + 1);
    expect(actions).toEqual([{ kind: 'nudge', id: 'a', nudges: 1, idleMs: STALL_MS + 1 }]);
  });

  it('does not act at exactly the stall boundary', () => {
    const records = { a: record('a', 'running') };
    const events = [ev(1, 'node_dispatched', { id: 'a', sessionID: 's', attempt: 1 }, T0)];
    expect(stallActions(events, records, T0 + STALL_MS)).toEqual([]);
  });

  it('counts prior nudges and fails the node after the maximum', () => {
    const records = { a: record('a', 'running') };
    const events = [
      ev(1, 'node_dispatched', { id: 'a', sessionID: 's', attempt: 1 }, T0),
      ev(2, 'nudge_sent', { nodeId: 'a' }, T0 + 1000),
    ];
    // The nudge_sent event counts as activity, so idle time runs from it.
    expect(stallActions(events, records, T0 + STALL_MS + 5000)).toEqual([
      { kind: 'nudge', id: 'a', nudges: 2, idleMs: STALL_MS + 4000 },
    ]);
    const events2 = [...events, ev(3, 'nudge_sent', { nodeId: 'a' }, T0 + 2000)];
    expect(stallActions(events2, records, T0 + STALL_MS + 5000)).toEqual([
      { kind: 'fail', id: 'a', nudges: MAX_STALL_NUDGES, idleMs: STALL_MS + 3000 },
    ]);
  });

  it('uses the latest event as activity, so recent work is not stalled', () => {
    const records = { a: record('a', 'verifying') };
    const events = [
      ev(1, 'node_dispatched', { id: 'a', sessionID: 's', attempt: 1 }, T0),
      ev(2, 'node_reported', { id: 'a' }, T0 + STALL_MS + 10_000),
    ];
    expect(stallActions(events, records, T0 + STALL_MS + 20_000)).toEqual([]);
    expect(nodeActivity(events).get('a')).toBe(T0 + STALL_MS + 10_000);
  });

  it('ignores pending and terminal nodes however idle', () => {
    const records = { a: record('a', 'pending'), b: record('b', 'done'), c: record('c', 'ready') };
    const events = [
      ev(1, 'node_dispatched', { id: 'b', sessionID: 's', attempt: 1 }, T0),
      ev(2, 'node_ready', { id: 'c' }, T0),
    ];
    expect(stallActions(events, records, T0 + STALL_MS * 3)).toEqual([]);
  });

  it('treats a ready node as stalled only once its brief is overdue', () => {
    const records = { a: record('a', 'ready') };
    const events = [ev(1, 'node_ready', { id: 'a' }, T0)];
    const now = T0 + STALL_MS + 1;
    expect(stallActions(events, records, now)).toEqual([]);
    expect(stallActions(events, records, now, new Map([['a', now - 1000]]))).toEqual([]);
    expect(stallActions(events, records, now, new Map([['a', T0]]))).toEqual([
      { kind: 'nudge', id: 'a', nudges: 1, idleMs: STALL_MS + 1 },
    ]);
  });
});
