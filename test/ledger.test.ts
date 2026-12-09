import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fold, LedgerVersionError } from '../src/core/ledger/fold.ts';
import type { LedgerEvent, LedgerEventType, LedgerPayloadByType } from '../src/core/ledger/events.ts';
import { Lease, LEASE_STALE_MS, LedgerStore } from '../src/core/ledger/store.ts';
import type { NodeSpec } from '../src/core/types.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'guild-ledger-'));
  dirs.push(dir);
  return dir;
}

function spec(id: string, overrides: Partial<NodeSpec> = {}): NodeSpec {
  return {
    id,
    role: 'construct',
    tier: 'standard',
    dependsOn: [],
    runWhen: 'all_ok',
    goal: `goal ${id}`,
    inputs: [],
    writes: [],
    protected: [],
    risk: 'low',
    maxAttempts: 2,
    ...overrides,
  };
}

let seq = 0;
function ev<T extends LedgerEventType>(type: T, payload: LedgerPayloadByType[T]): LedgerEvent {
  seq += 1;
  return { v: 1, seq, ts: new Date(1_700_000_000_000 + seq).toISOString(), runId: 'r1', type, payload };
}

function sampleEvents(): LedgerEvent[] {
  seq = 0;
  return [
    ev('run_started', {}),
    ev('node_added', { spec: spec('a'), fingerprint: 'f-a' }),
    ev('node_added', { spec: spec('b', { dependsOn: ['a'] }), fingerprint: 'f-b' }),
    ev('node_ready', { id: 'a' }),
    ev('node_dispatched', { id: 'a', sessionID: 'ses_a_1', attempt: 1 }),
    ev('node_reported', { id: 'a' }),
    ev('gate_result', { id: 'a', exitCode: 0, tampered: false }),
    ev('usage', { id: 'a', tokens: 120 }),
    ev('node_done', { id: 'a' }),
    ev('node_ready', { id: 'b' }),
    ev('node_dispatched', { id: 'b', sessionID: 'ses_b_1', attempt: 1 }),
    ev('node_reported', { id: 'b' }),
    ev('gate_result', { id: 'b', exitCode: 1, tampered: false }),
    ev('node_failed', { id: 'b', reason: 'failed' }),
    ev('degradation', { kind: 'no_sandbox' }),
    ev('usage', { id: 'b', tokens: 80 }),
    ev('run_finished', {}),
  ];
}

describe('fold', () => {
  it('is deterministic and never mutates the initial state', () => {
    const events = sampleEvents();
    const a = fold(events);
    const b = fold(events);
    expect(a).toEqual(b);
    expect(a.nodes.b!.state.state).toBe('failed');
    expect(a.usage.tokens).toBe(200);
    expect(a.degradations).toEqual(['no_sandbox']);
    expect(a.finished).toBe(true);
  });

  it('run_stopped cancels non-terminal nodes and keeps terminal ones', () => {
    seq = 0;
    const events: LedgerEvent[] = [
      ev('run_started', {}),
      ev('node_added', { spec: spec('a'), fingerprint: 'f-a' }),
      ev('node_added', { spec: spec('b', { dependsOn: ['a'] }), fingerprint: 'f-b' }),
      ev('node_added', { spec: spec('c', { dependsOn: ['b'] }), fingerprint: 'f-c' }),
      ev('node_ready', { id: 'a' }),
      ev('node_done', { id: 'a' }),
      ev('node_ready', { id: 'b' }),
      ev('node_dispatched', { id: 'b', sessionID: 'ses_b_1', attempt: 1 }),
      ev('run_stopped', {}),
    ];
    const state = fold(events);
    expect(state.stopped).toBe(true);
    expect(state.nodes.a!.state.state).toBe('done');
    expect(state.nodes.b!.state.state).toBe('cancelled');
    expect(state.nodes.c!.state.state).toBe('cancelled');
    // A stop after settle still leaves terminal states untouched.
    const settled = fold([
      ...events.slice(0, 8),
      ev('node_failed', { id: 'b', reason: 'failed' }),
      ev('run_stopped', {}),
    ]);
    expect(settled.nodes.b!.state.state).toBe('failed');
    expect(settled.nodes.c!.state.state).toBe('cancelled');
  });

  it('resumes from any prefix: fold(prefix) + rest === fold(all)', () => {
    const events = sampleEvents();
    const all = fold(events);
    for (let k = 0; k <= events.length; k += 1) {
      const prefix = fold(events.slice(0, k));
      const resumed = fold(events.slice(k), prefix);
      expect(resumed).toEqual(all);
    }
  });

  it('refuses newer schema versions with a clear error', () => {
    const event: LedgerEvent = { v: 2, seq: 1, ts: '', runId: 'r1', type: 'run_started', payload: {} };
    expect(() => fold([event])).toThrow(LedgerVersionError);
    expect(() => fold([event])).toThrow(/newer than this Guildhall supports/);
  });

  it('resets unfinished nodes on amendment but never redoes completed work', () => {
    const events = [
      ev('node_added', { spec: spec('a'), fingerprint: 'f1' }),
      ev('node_added', { spec: spec('b'), fingerprint: 'f2' }),
      ev('node_ready', { id: 'a' }),
      ev('node_dispatched', { id: 'a', sessionID: 's', attempt: 1 }),
      ev('node_reported', { id: 'a' }),
      ev('node_done', { id: 'a' }),
      ev('node_amended', { spec: spec('a', { goal: 'changed' }), fingerprint: 'f3' }),
      ev('node_amended', { spec: spec('b', { goal: 'changed' }), fingerprint: 'f4' }),
    ];
    const state = fold(events);
    expect(state.nodes.a!.state.state).toBe('done');
    expect(state.nodes.a!.state.fingerprint).toBe('f3');
    expect(state.nodes.b!.state.state).toBe('pending');
    expect(state.nodes.b!.state.fingerprint).toBe('f4');
  });

  it('removes nodes', () => {
    const events = [ev('node_added', { spec: spec('a'), fingerprint: 'f' }), ev('node_removed', { id: 'a' })];
    expect(fold(events).nodes).toEqual({});
  });

  it('records quest runs from run_started', () => {
    expect(fold([ev('run_started', { quest: true })]).quest).toBe(true);
    expect(fold([ev('run_started', {})]).quest).toBeUndefined();
    expect(fold([ev('run_started', { quest: false })]).quest).toBeUndefined();
  });
});

describe('LedgerStore', () => {
  it('appends, reads back in order and folds', () => {
    const dir = join(tempDir(), 'run1');
    const store = LedgerStore.open({ dir, runId: 'run1', now: () => 1_700_000_000_000 });
    store.append('run_started', {});
    store.append('node_added', { spec: spec('a'), fingerprint: 'f' });
    store.append('node_ready', { id: 'a' });
    const reopened = LedgerStore.open({ dir, runId: 'run1' });
    const events = reopened.readAll();
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(events[0]!.ts).toBe(new Date(1_700_000_000_000).toISOString());
    expect(reopened.fold().nodes.a!.state.state).toBe('ready');
  });

  it('snapshots, archives and still folds to the same state', () => {
    const dir = join(tempDir(), 'run2');
    const store = LedgerStore.open({ dir, runId: 'run2', snapshotEvery: 3 });
    for (let i = 0; i < 6; i += 1) {
      store.append('note_added', { text: `note ${i}` });
      store.maybeSnapshot();
    }
    const before = store.fold();
    expect(store.readAll()).toHaveLength(6);
    store.snapshot();
    expect(LedgerStore.open({ dir, runId: 'run2' }).fold()).toEqual(before);
    store.append('note_added', { text: 'after snapshot' });
    expect(LedgerStore.open({ dir, runId: 'run2' }).fold().usage.tokens).toBe(before.usage.tokens);
    expect(LedgerStore.open({ dir, runId: 'run2' }).readAll()).toHaveLength(7);
  });

  it('redacts payloads before writing', () => {
    const dir = join(tempDir(), 'run3');
    const store = LedgerStore.open({
      dir,
      runId: 'run3',
      redact: (payload) => JSON.parse(JSON.stringify(payload).replace('hunter2hunter2', '[redacted]')),
    });
    store.append('note_added', { text: 'password hunter2hunter2' });
    expect(store.readAll()[0]!.payload).toEqual({ text: 'password [redacted]' });
  });
});

describe('Lease', () => {
  it('keeps one writer and takes over stale leases', () => {
    const dir = tempDir();
    let now = 1_000_000;
    const a = new Lease(dir, 'ses_a', { now: () => now, pid: 1 });
    const b = new Lease(dir, 'ses_b', { now: () => now, pid: 2 });

    expect(a.acquire()).toBe(true);
    expect(b.heldByOther()).toBe(true);
    expect(b.acquire()).toBe(false);

    // Heartbeat keeps it alive past the stale window.
    now += LEASE_STALE_MS - 1;
    a.heartbeat();
    now += LEASE_STALE_MS - 1;
    expect(b.heldByOther()).toBe(true);

    // No heartbeat for a full window: b takes over.
    now += 2;
    expect(b.heldByOther()).toBe(false);
    expect(b.acquire()).toBe(true);
    expect(a.heldByOther()).toBe(true);

    b.release();
    expect(b.read()).toBeUndefined();
  });
});
