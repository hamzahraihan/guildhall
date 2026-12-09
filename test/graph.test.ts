import { describe, expect, it } from 'vitest';
import { applyNext, cancelAll, dependentsOf, dispatch, next, reportReceived, verify } from '../src/core/graph.ts';
import { initialNodeState, isSettled, type NodeRecord, type NodeSpec, type RunWhen } from '../src/core/types.ts';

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

function record(s: NodeSpec): NodeRecord {
  return { spec: s, state: initialNodeState() };
}

function recordsOf(...specs: NodeSpec[]): Record<string, NodeRecord> {
  return Object.fromEntries(specs.map((s) => [s.id, record(s)]));
}

/** Drive a node to a final outcome. */
function settle(records: Record<string, NodeRecord>, id: string, outcome: 'done' | 'failed', attempts = 2): void {
  const r = records[id]!;
  r.state.state = 'ready';
  for (let i = 0; i < attempts; i += 1) {
    dispatch(records, id, { sessionID: `ses_${id}_${i}` });
    reportReceived(records, id);
    if (outcome === 'done') {
      verify(records, id, { ok: true });
      return;
    }
    verify(records, id, { ok: false, reason: 'failed' });
    if (r.state.attempts < r.spec.maxAttempts) r.state.state = 'ready';
    else return;
  }
}

describe('graph transitions', () => {
  it('runs a diamond in dependency order', () => {
    const records = recordsOf(
      spec('n1', { role: 'scout' }),
      spec('n2', { dependsOn: ['n1'] }),
      spec('n3', { dependsOn: ['n1'] }),
      spec('n4', { dependsOn: ['n2', 'n3'] }),
    );
    let step = next(records);
    expect(step.ready).toEqual(['n1']);
    applyNext(records, step);
    settle(records, 'n1', 'done');
    step = next(records);
    expect(step.ready).toEqual(['n2', 'n3']);
    applyNext(records, step);
    settle(records, 'n2', 'done');
    settle(records, 'n3', 'done');
    step = next(records);
    expect(step.ready).toEqual(['n4']);
    expect(dependentsOf(records, 'n2')).toEqual(['n4']);
  });

  it('skips dependents of a finally failed dependency under all_ok', () => {
    const records = recordsOf(spec('a'), spec('b', { dependsOn: ['a'] }));
    records.a!.state.state = 'ready';
    settle(records, 'a', 'failed');
    const step = next(records);
    expect(step.ready).toEqual([]);
    expect(step.skipped).toEqual(['b']);
  });

  it('runs all_settled cleanup after a failure', () => {
    const records = recordsOf(spec('a'), spec('cleanup', { dependsOn: ['a'], runWhen: 'all_settled' }));
    records.a!.state.state = 'ready';
    settle(records, 'a', 'failed');
    expect(next(records).ready).toEqual(['cleanup']);
  });

  it('any_failed runs only when something actually failed', () => {
    const records = recordsOf(spec('a'), spec('cleanup', { dependsOn: ['a'], runWhen: 'any_failed' }));
    records.a!.state.state = 'ready';
    settle(records, 'a', 'done');
    expect(next(records).skipped).toEqual(['cleanup']);
  });

  it('a skipped dependency never triggers any_failed', () => {
    // a fails -> b (all_ok) is skipped -> cleanup (any_failed) must NOT run.
    const records = recordsOf(
      spec('a'),
      spec('b', { dependsOn: ['a'] }),
      spec('cleanup', { dependsOn: ['b'], runWhen: 'any_failed' }),
    );
    records.a!.state.state = 'ready';
    settle(records, 'a', 'failed');
    applyNext(records, next(records));
    expect(records.b!.state.state).toBe('skipped');
    const step = next(records);
    expect(step.ready).toEqual([]);
    expect(step.skipped).toEqual(['cleanup']);
  });

  it('does not settle dependents on a retryable failure', () => {
    const records = recordsOf(spec('a'), spec('b', { dependsOn: ['a'] }));
    records.a!.state.state = 'ready';
    dispatch(records, 'a', { sessionID: 's1' });
    reportReceived(records, 'a');
    verify(records, 'a', { ok: false, reason: 'failed' });
    expect(isSettled(records.a!.spec, records.a!.state)).toBe(false);
    const step = next(records);
    expect(step.ready).toEqual([]);
    expect(step.skipped).toEqual([]);
    expect(step.retry).toEqual(['a']);
    applyNext(records, step);
    expect(records.a!.state.state).toBe('ready');
    expect(records.a!.state.attempts).toBe(1);
  });

  it('cancels non-final nodes on stop', () => {
    const records = recordsOf(spec('a'), spec('b', { dependsOn: ['a'] }));
    expect(cancelAll(records)).toEqual(['a', 'b']);
    expect(records.a!.state.state).toBe('cancelled');
    expect(records.b!.state.state).toBe('cancelled');
  });
});

// --- Property test over random DAGs and failure patterns -------------------

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomDag(rng: () => number, size: number): NodeSpec[] {
  const runWhens: RunWhen[] = ['all_ok', 'all_settled', 'any_failed'];
  return Array.from({ length: size }, (_, i) => {
    const deps = Array.from({ length: i }, (_, j) => j).filter(() => rng() < 0.3);
    return spec(`n${i}`, {
      dependsOn: deps.map((j) => `n${j}`),
      runWhen: runWhens[Math.floor(rng() * runWhens.length)]!,
    });
  });
}

/** Independent oracle: settled means final outcome reached. */
function oracleSettled(r: NodeRecord): boolean {
  const s = r.state.state;
  if (s === 'done' || s === 'skipped' || s === 'cancelled') return true;
  return s === 'failed' && r.state.attempts >= r.spec.maxAttempts;
}

describe('runWhen property (random DAGs)', () => {
  it('never runs a node before its runWhen holds, and skipped deps never trigger any_failed', () => {
    for (let trial = 0; trial < 40; trial += 1) {
      const rng = mulberry32(trial + 1);
      const specs = randomDag(rng, 6 + Math.floor(rng() * 5));
      const records = recordsOf(...specs);
      const everSkipped = new Set<string>();
      let guard = 0;

      for (;;) {
        guard += 1;
        if (guard > 2000) throw new Error('did not settle');

        const step = next(records);
        // Oracle check before applying: every node about to become ready must
        // satisfy its runWhen over settled deps; any_failed needs a real failure.
        for (const id of step.ready) {
          const r = records[id]!;
          const settledDeps = r.spec.dependsOn.map((dep) => records[dep]!).filter(oracleSettled);
          expect(settledDeps).toHaveLength(r.spec.dependsOn.length);
          if (r.spec.runWhen === 'all_ok') {
            expect(settledDeps.every((dep) => dep.state.state === 'done')).toBe(true);
          } else if (r.spec.runWhen === 'any_failed') {
            expect(
              settledDeps.some((dep) => dep.state.state === 'failed' || dep.state.state === 'cancelled'),
            ).toBe(true);
          }
          expect(everSkipped.has(id)).toBe(false);
        }
        for (const id of step.retry) expect(everSkipped.has(id)).toBe(false);
        for (const id of step.skipped) everSkipped.add(id);
        applyNext(records, step);

        // Dispatch every ready node, then settle it randomly.
        for (const id of [...step.ready, ...step.retry]) {
          // A node may only run with all dependency outcomes fixed.
          for (const dep of records[id]!.spec.dependsOn) {
            expect(oracleSettled(records[dep]!)).toBe(true);
          }
          dispatch(records, id, { sessionID: `ses_${id}` });
          reportReceived(records, id);
          const pass = rng() < 0.7;
          verify(records, id, pass ? { ok: true } : { ok: false, reason: 'failed' });
        }

        if (Object.values(records).every((r) => oracleSettled(r))) break;
      }
    }
  });
});
