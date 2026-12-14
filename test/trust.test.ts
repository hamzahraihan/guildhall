/**
 * Trust reporting (backlog #3, v1 report-only): the pure per-bucket
 * one-shot aggregator over ledger event streams. See src/core/trust.ts.
 */
import { describe, expect, it } from 'vitest';
import type {
  LedgerEvent,
  LedgerEventType,
  LedgerPayloadByType,
  NodeDoneProvenance,
} from '../src/core/ledger/events.ts';
import type { NodeSpec } from '../src/core/types.ts';
import {
  deriveTrustPlanName,
  formatTrustLine,
  oneShotRates,
  planNameFromPath,
  trustBucketKey,
  type TrustBucketFields,
} from '../src/core/trust.ts';

function spec(id: string, overrides: Partial<NodeSpec> = {}): NodeSpec {
  return {
    id,
    role: 'construct',
    tier: 'standard',
    dependsOn: [],
    runWhen: 'all_ok',
    goal: `goal ${id}`,
    inputs: [],
    writes: ['src/**'],
    protected: [],
    risk: 'low',
    maxAttempts: 3,
    done: 'npm run test',
    ...overrides,
  };
}

/** Minimal event-stream builder: seq-ordered, one builder per run. */
class RunBuilder {
  readonly events: LedgerEvent[] = [];
  private seq = 0;

  constructor(private readonly runId = 'plan-a') {}

  private push<T extends LedgerEventType>(type: T, payload: LedgerPayloadByType[T]): this {
    this.seq += 1;
    this.events.push({
      v: 1,
      seq: this.seq,
      ts: new Date(1_700_000_000_000 + this.seq).toISOString(),
      runId: this.runId,
      type,
      payload,
    });
    return this;
  }

  started(planPath?: string): this {
    return this.push('run_started', planPath === undefined ? {} : { planPath });
  }

  added(node: NodeSpec, fingerprint = 'f1'): this {
    return this.push('node_added', { spec: node, fingerprint });
  }

  amended(node: NodeSpec, fingerprint: string): this {
    return this.push('node_amended', { spec: node, fingerprint });
  }

  epoch(epoch = 1): this {
    return this.push('run_epoch', { epoch });
  }

  dispatch(id = 'a', attempt = 1): this {
    return this.push('node_dispatched', { id, sessionID: `ses_${id}_${attempt}`, attempt });
  }

  gate(id = 'a', exitCode = 0, tampered = false): this {
    return this.push('gate_result', { id, exitCode, tampered });
  }

  fail(id = 'a', reason: 'failed' | 'provider' | 'tampered' = 'failed'): this {
    return this.push('node_failed', { id, reason });
  }

  note(text: string, id = 'a'): this {
    return this.push('note_added', { nodeId: id, text });
  }

  done(id = 'a', provenance?: NodeDoneProvenance): this {
    return this.push('node_done', provenance === undefined ? { id } : { id, provenance });
  }
}

const BASE: TrustBucketFields = {
  plan: 'plan-a',
  nodeId: 'a',
  fingerprint: 'f1',
  role: 'construct',
  tier: 'standard',
  risk: 'low',
};

function rate(
  runs: ReadonlyArray<{ name: string; events: readonly LedgerEvent[] }>,
  fields: Partial<TrustBucketFields> = {},
) {
  return oneShotRates(runs).get(trustBucketKey({ ...BASE, ...fields }));
}

/** One clean one-shot settlement for node a in a fresh stream. */
function oneShot(node: NodeSpec = spec('a'), fingerprint = 'f1', provenance?: NodeDoneProvenance): RunBuilder {
  return new RunBuilder()
    .started()
    .added(node, fingerprint)
    .dispatch()
    .gate()
    .done('a', provenance);
}

describe('oneShotRates', () => {
  it('counts a gate-proven one-shot settlement in numerator and denominator', () => {
    const run = oneShot(spec('a'), 'f1', 'direct');
    expect(rate([{ name: 'plan-a', events: run.events }])).toEqual({ oneShot: 1, settled: 1 });
  });

  it('counts retry-then-done in the denominator only', () => {
    const run = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch('a', 1)
      .gate('a', 1)
      .fail()
      .dispatch('a', 2)
      .gate()
      .done('a', 'direct');
    expect(rate([{ name: 'plan-a', events: run.events }])).toEqual({ oneShot: 0, settled: 1 });
  });

  it('counts a provider failure followed by done in the denominator only', () => {
    const run = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch('a', 1)
      .fail('a', 'provider')
      .dispatch('a', 2)
      .gate()
      .done('a', 'direct');
    expect(rate([{ name: 'plan-a', events: run.events }])).toEqual({ oneShot: 0, settled: 1 });
  });

  it('excludes arbiter-disabled settlements entirely (circularity guard)', () => {
    const run = oneShot(spec('a'), 'f1', 'arbiter-disabled');
    expect(rate([{ name: 'plan-a', events: run.events }])).toBeUndefined();
  });

  it('excludes settlements whose gate did not pass (exit != 0 or tampered)', () => {
    const gateFailed = new RunBuilder().started().added(spec('a')).dispatch().gate('a', 1).done('a', 'direct');
    const gateTampered = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch()
      .gate('a', 0, true)
      .done('a', 'direct');
    const rates = oneShotRates([
      { name: 'plan-a', events: gateFailed.events },
      { name: 'plan-a', events: gateTampered.events },
    ]);
    expect(rates.size).toBe(0);
  });

  it('excludes a settlement with no gate evidence for its latest attempt', () => {
    // Gate passed on attempt 1, the attempt failed, attempt 2 settles with
    // no fresh gate_result: the earlier gate must not carry over.
    const run = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch('a', 1)
      .gate()
      .fail()
      .dispatch('a', 2)
      .done('a', 'direct');
    expect(rate([{ name: 'plan-a', events: run.events }])).toBeUndefined();
  });

  it('segments by run_epoch: attempt numbers continue but first-in-segment counts', () => {
    const run = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch('a', 1)
      .fail('a', 'provider')
      .epoch(1)
      .dispatch('a', 2)
      .gate()
      .done('a', 'direct');
    expect(rate([{ name: 'plan-a', events: run.events }])).toEqual({ oneShot: 1, settled: 1 });
  });

  it('segments by a node_amended fingerprint change', () => {
    const run = new RunBuilder()
      .started()
      .added(spec('a'), 'f1')
      .dispatch('a', 1)
      .gate('a', 1)
      .fail()
      .amended(spec('a', { goal: 'revised goal' }), 'f2')
      .dispatch('a', 2)
      .gate()
      .done('a', 'direct');
    const runs = [{ name: 'plan-a', events: run.events }];
    expect(rate(runs, { fingerprint: 'f2' })).toEqual({ oneShot: 1, settled: 1 });
    expect(rate(runs, { fingerprint: 'f1' })).toBeUndefined();
  });

  it('accumulates cross-run into the same bucket', () => {
    const first = oneShot(spec('a'), 'f1', 'direct');
    const second = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch('a', 1)
      .fail('a', 'provider')
      .dispatch('a', 2)
      .gate()
      .done('a', 'direct');
    expect(
      rate([
        { name: 'plan-a', events: first.events },
        { name: 'plan-a', events: second.events },
      ]),
    ).toEqual({ oneShot: 1, settled: 2 });
  });

  it('separates buckets by plan, fingerprint, role, tier and risk', () => {
    const runs = [
      { name: 'plan-a', events: oneShot(spec('a')).events },
      { name: 'plan-b', events: oneShot(spec('a')).events },
      { name: 'plan-a', events: oneShot(spec('a'), 'f9').events },
      { name: 'plan-a', events: oneShot(spec('a', { tier: 'deep' })).events },
      { name: 'plan-a', events: oneShot(spec('a', { risk: 'high' }), 'f1', 'review-approved').events },
      { name: 'plan-a', events: oneShot(spec('a', { role: 'integrate' })).events },
    ];
    expect(rate(runs)).toEqual({ oneShot: 1, settled: 1 });
    expect(rate(runs, { plan: 'plan-b' })).toEqual({ oneShot: 1, settled: 1 });
    expect(rate(runs, { fingerprint: 'f9' })).toEqual({ oneShot: 1, settled: 1 });
    expect(rate(runs, { tier: 'deep' })).toEqual({ oneShot: 1, settled: 1 });
    expect(rate(runs, { risk: 'high' })).toEqual({ oneShot: 1, settled: 1 });
    expect(rate(runs, { role: 'integrate' })).toEqual({ oneShot: 1, settled: 1 });
  });

  it('excludes scouts and nodes without a done command entirely', () => {
    const scoutRun = new RunBuilder()
      .started()
      .added(spec('a', { role: 'scout' }))
      .dispatch()
      .gate()
      .done('a', 'direct');
    const noDoneSpec = { ...spec('a', { risk: 'high' }) };
    delete (noDoneSpec as { done?: string }).done;
    const noDone = new RunBuilder()
      .started()
      .added(noDoneSpec)
      .dispatch()
      .gate()
      .done('a', 'review-approved');
    const rates = oneShotRates([
      { name: 'plan-a', events: scoutRun.events },
      { name: 'plan-a', events: noDone.events },
    ]);
    expect(rates.size).toBe(0);
  });

  it('does not count unsettled or failed nodes', () => {
    const pending = new RunBuilder().started().added(spec('a')).dispatch().gate();
    const failed = new RunBuilder().started().added(spec('a')).dispatch().gate('a', 1).fail();
    const rates = oneShotRates([
      { name: 'plan-a', events: pending.events },
      { name: 'plan-a', events: failed.events },
    ]);
    expect(rates.size).toBe(0);
  });

  it('prefers structured provenance over note text', () => {
    const directDespiteNote = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch()
      .note('review unavailable (arbiter is disabled): settling done without independent review')
      .gate()
      .done('a', 'direct');
    expect(rate([{ name: 'plan-a', events: directDespiteNote.events }])).toEqual({
      oneShot: 1,
      settled: 1,
    });

    const disabledDespiteNote = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch()
      .gate()
      .note('review approved by arbiter')
      .done('a', 'arbiter-disabled');
    expect(rate([{ name: 'plan-a', events: disabledDespiteNote.events }])).toBeUndefined();
  });

  it('falls back to note text for legacy ledgers without provenance', () => {
    const approved = new RunBuilder()
      .started()
      .added(spec('a', { risk: 'high' }))
      .dispatch()
      .gate()
      .note('review approved by arbiter: looks correct')
      .done('a');
    expect(rate([{ name: 'plan-a', events: approved.events }], { risk: 'high' })).toEqual({
      oneShot: 1,
      settled: 1,
    });

    const unavailable = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch()
      .gate()
      .note('review unavailable (arbiter is disabled): settling done without independent review')
      .done('a');
    expect(rate([{ name: 'plan-a', events: unavailable.events }])).toBeUndefined();

    // No provenance note at all in the attempt window: legacy direct done.
    const direct = new RunBuilder()
      .started()
      .added(spec('a'))
      .dispatch()
      .note('built it')
      .gate()
      .done('a');
    expect(rate([{ name: 'plan-a', events: direct.events }])).toEqual({ oneShot: 1, settled: 1 });
  });
});

describe('trustBucketKey / formatTrustLine / plan names', () => {
  it('keys buckets by every field', () => {
    expect(trustBucketKey(BASE)).toBe(trustBucketKey({ ...BASE }));
    expect(trustBucketKey(BASE)).not.toBe(trustBucketKey({ ...BASE, tier: 'deep' }));
    expect(trustBucketKey(BASE)).not.toBe(trustBucketKey({ ...BASE, risk: 'high' }));
    expect(trustBucketKey(BASE)).not.toBe(trustBucketKey({ ...BASE, fingerprint: 'f2' }));
    expect(trustBucketKey(BASE)).not.toBe(trustBucketKey({ ...BASE, plan: 'plan-b' }));
    expect(trustBucketKey(BASE)).not.toBe(trustBucketKey({ ...BASE, nodeId: 'b' }));
    expect(trustBucketKey(BASE)).not.toBe(trustBucketKey({ ...BASE, role: 'integrate' }));
  });

  it('formats the status trust line, including the empty denominator', () => {
    expect(formatTrustLine('a', { oneShot: 7, settled: 9 })).toBe('trust a: one-shot 7/9 (n=9)');
    expect(formatTrustLine('a', { oneShot: 0, settled: 0 })).toBe('trust a: one-shot - (n=0)');
    expect(formatTrustLine('a', undefined)).toBe('trust a: one-shot - (n=0)');
  });

  it('derives plan names from plan paths on either separator', () => {
    expect(planNameFromPath('C:\\x\\.guild\\plans\\foo.md')).toBe('foo');
    expect(planNameFromPath('/x/.guild/plans/bar.md')).toBe('bar');
    expect(planNameFromPath('')).toBeUndefined();
  });

  it('derives the trust plan name from run_started planPath, else the fallback', () => {
    const withPath = new RunBuilder().started('C:\\x\\plans\\foo.md').events;
    expect(deriveTrustPlanName(withPath, 'sibling-dir')).toBe('foo');
    const withoutPath = new RunBuilder().started().events;
    expect(deriveTrustPlanName(withoutPath, 'sibling-dir')).toBe('sibling-dir');
  });
});
