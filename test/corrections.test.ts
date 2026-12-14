/**
 * Correction detector (backlog #7, part B): identical deterministic
 * verdict-format failure notes within one fingerprint segment surface a
 * candidate. Detector only — no promotion, no ledger writes.
 * See src/core/corrections.ts.
 */
import { describe, expect, it } from 'vitest';
import { correctionCandidates, correctionTemplate, formatCorrectionLine } from '../src/core/corrections.ts';
import type { LedgerEvent, LedgerEventType, LedgerPayloadByType } from '../src/core/ledger/events.ts';
import { trustBucketKey } from '../src/core/trust.ts';
import type { NodeSpec } from '../src/core/types.ts';

function spec(id = 'a'): NodeSpec {
  return {
    id,
    role: 'construct',
    tier: 'standard',
    dependsOn: [],
    runWhen: 'all_ok',
    goal: 'goal a',
    inputs: [],
    writes: ['src/**'],
    protected: [],
    risk: 'low',
    maxAttempts: 3,
    done: 'npm run test',
  };
}

class Builder {
  readonly events: LedgerEvent[] = [];
  private seq = 0;
  constructor(private readonly runId = 'run-1') {}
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
  added(fingerprint = 'f1', node: NodeSpec = spec()): this {
    return this.push('node_added', { spec: node, fingerprint });
  }
  amended(fingerprint: string, node: NodeSpec = spec()): this {
    return this.push('node_amended', { spec: node, fingerprint });
  }
  epoch(): this {
    return this.push('run_epoch', { epoch: 1 });
  }
  note(text: string, id = 'a'): this {
    return this.push('note_added', { nodeId: id, text });
  }
}

const EXITED_1 = 'done command exited 1; output: /runs/r/nodes/a/done.log';
const EXITED_2 = 'done command exited 2; output: /runs/r/nodes/a/done.log';

const BUCKET = trustBucketKey({
  plan: 'plan-a',
  nodeId: 'a',
  fingerprint: 'f1',
  role: 'construct',
  tier: 'standard',
  risk: 'low',
});

function candidates(...builders: Builder[]) {
  return correctionCandidates(builders.map((b, i) => ({ name: 'plan-a', events: b.events, runKey: `r${i}` })));
}

describe('correctionTemplate', () => {
  it('normalizes variable parts of the report.ts verdict formats', () => {
    expect(correctionTemplate(EXITED_1)).toBe('done command exited 1; output: *');
    expect(correctionTemplate('done command exited 2; output: /x.log')).toBe('done command exited 2; output: *');
    expect(correctionTemplate('protected paths changed: src/a.ts, src/b.ts')).toBe('protected paths changed: *');
    expect(correctionTemplate('changes outside the write set: notes.txt')).toBe('changes outside the write set: *');
    expect(correctionTemplate('done command was not run')).toBe('done command was not run');
    expect(correctionTemplate('done command did not match the plan: npm run x')).toBe(
      'done command did not match the plan: *',
    );
  });

  it('rejects worker free-text summaries and review notes', () => {
    expect(correctionTemplate('built the thing, tests pass')).toBeUndefined();
    expect(correctionTemplate('review approved by arbiter: looks correct')).toBeUndefined();
    expect(correctionTemplate('review rejected by arbiter: wrong file')).toBeUndefined();
  });
});

describe('correctionCandidates', () => {
  it('surfaces a candidate after the same verdict note twice in one segment', () => {
    const run = new Builder().added().note(EXITED_1).note(EXITED_1);
    const found = candidates(run);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ nodeId: 'a', count: 2, bucketKey: BUCKET });
    expect(formatCorrectionLine(found[0]!)).toBe('correction candidate a: same failure 2x - consider a script node');
  });

  it('does not surface a single occurrence', () => {
    expect(candidates(new Builder().added().note(EXITED_1))).toEqual([]);
  });

  it('resets at a fingerprint-changing amendment', () => {
    const run = new Builder().added('f1').note(EXITED_1).amended('f2').note(EXITED_1);
    expect(candidates(run)).toEqual([]);
  });

  it('resets at run_epoch', () => {
    const run = new Builder().added().note(EXITED_1).epoch().note(EXITED_1);
    expect(candidates(run)).toEqual([]);
  });

  it('ignores repeated worker-summary free text', () => {
    const run = new Builder().added().note('still broken somehow').note('still broken somehow');
    expect(candidates(run)).toEqual([]);
  });

  it('counts exit codes per the generated text: different codes are different buckets', () => {
    // report.ts formats the code into the note, so exited 1 and exited 2
    // are distinct strings and do not combine.
    const mixed = new Builder().added().note(EXITED_1).note(EXITED_2);
    expect(candidates(mixed)).toEqual([]);

    const repeated = new Builder().added().note(EXITED_1).note(EXITED_2).note(EXITED_1);
    const found = candidates(repeated);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ count: 2, template: 'done command exited 1; output: *' });
  });

  it('normalizes differing paths in protected/outside notes into one bucket', () => {
    const run = new Builder()
      .added()
      .note('protected paths changed: src/a.ts')
      .note('protected paths changed: src/b.ts, docs/c.md');
    const found = candidates(run);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ count: 2, template: 'protected paths changed: *' });
  });

  it('aggregates one occurrence each across sibling run dirs', () => {
    const first = new Builder('run-1').added().note(EXITED_1);
    const second = new Builder('run-2').added().note(EXITED_1);
    const found = candidates(first, second);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ nodeId: 'a', count: 2 });
  });
});
