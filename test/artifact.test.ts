import { describe, expect, it } from 'vitest';
import {
  SUMMARY_SCHEMA_VERSION,
  buildArtifactId,
  buildRunSummary,
  runSummarySchemaVersion,
} from '../src/core/artifact.ts';
import { gateCounts } from '../src/core/gate-report.ts';
import type { LedgerEvent } from '../src/core/ledger/events.ts';

function ev(seq: number, type: LedgerEvent['type'], payload: unknown): LedgerEvent {
  return { v: 1, seq, ts: '2026-12-14T12:00:00.000Z', runId: 'run1', type, payload } as LedgerEvent;
}

const spec = {
  id: 'b',
  role: 'construct',
  tier: 'standard',
  dependsOn: [],
  runWhen: 'all_ok',
  goal: 'Build it.',
  inputs: [],
  done: 'npm run test',
  writes: ['src/**'],
  protected: [],
  risk: 'low',
  maxAttempts: 1,
} as const;

describe('typed run artifact (backlog #2)', () => {
  it('builds a deterministic artifactId from runId, epoch, headSha short and finishedAt', () => {
    const input = {
      runId: 'run1',
      epoch: 2,
      headSha: 'abc1234deadbeef',
      finishedAt: '2026-12-14T12:00:00.000Z',
    };
    expect(buildArtifactId(input)).toBe('run1@e2#abc1234#20261214T120000Z');
    expect(buildArtifactId(input)).toBe(buildArtifactId({ ...input }));
  });

  it('uses epoch 0 and a nohead placeholder when there is no headSha', () => {
    expect(buildArtifactId({ runId: 'run1', headSha: null, finishedAt: '2026-12-14T12:00:00.000Z' })).toBe(
      'run1@e0#nohead#20261214T120000Z',
    );
  });

  it('treats a summary without schemaVersion as legacy v0 and never crashes on a newer one', () => {
    expect(SUMMARY_SCHEMA_VERSION).toBe(1);
    expect(runSummarySchemaVersion({})).toBe(0);
    expect(runSummarySchemaVersion({ schemaVersion: 1 })).toBe(1);
    expect(runSummarySchemaVersion({ schemaVersion: 99 })).toBe(99);
    expect(runSummarySchemaVersion(null)).toBe(0);
  });

  it('builds a v1 summary preserving every legacy field plus additive typed identity and gates', () => {
    const events: LedgerEvent[] = [
      ev(1, 'node_added', { spec, fingerprint: 'f1' }),
      ev(2, 'gate_result', { id: 'b', exitCode: 1, tampered: false }),
      ev(3, 'gate_result', { id: 'b', exitCode: 0, tampered: false, evidencePath: 'nodes/b/done.log' }),
    ];
    const summary = buildRunSummary({
      runId: 'run1',
      finishedAt: '2026-12-14T12:00:00.000Z',
      quest: true,
      epoch: 1,
      headSha: 'abc1234deadbeef',
      tokens: 42,
      degradations: ['no_sandbox'],
      resultBranch: 'guild/run1/result',
      branches: ['guild/run1/b'],
      nodes: {
        b: { state: 'done', attempts: 1, tokens: 42 },
        a: { state: 'failed', attempts: 2, tokens: 0, reason: 'failed' },
      },
      events,
    });

    expect(summary.schemaVersion).toBe(1);
    expect(summary.artifactId).toBe('run1@e1#abc1234#20261214T120000Z');
    expect(summary.runId).toBe('run1');
    expect(summary.epoch).toBe(1);
    expect(summary.headSha).toBe('abc1234deadbeef');
    expect(summary.finishedAt).toBe('2026-12-14T12:00:00.000Z');
    expect(summary.quest).toBe(true);
    expect(summary.tokens).toBe(42);
    expect(summary.degradations).toEqual(['no_sandbox']);
    expect(summary.resultBranch).toBe('guild/run1/result');
    expect(summary.branches).toEqual(['guild/run1/b']);
    expect(Object.keys(summary.nodes)).toEqual(['a', 'b']);
    expect(summary.nodes).toEqual({
      a: { state: 'failed', attempts: 2, tokens: 0, reason: 'failed' },
      b: { state: 'done', attempts: 1, tokens: 42 },
    });
    // gates.counts is gateCounts over the [{name, events}] wrapper shape.
    expect(summary.gates.counts).toEqual(gateCounts([{ name: 'run1', events }]));
    expect(summary.gates.counts).toEqual({
      'static-analysis': 0,
      verification: 0,
      script: 2,
      unknown: 0,
      total: 2,
    });
    // perNode keeps only the last gate_result per node, layer derived from spec.done.
    expect(summary.gates.perNode).toEqual({
      b: { exitCode: 0, tampered: false, layer: 'script', evidencePath: 'nodes/b/done.log' },
    });
    expect('pullRequest' in summary).toBe(false);
  });

  it('defaults epoch to 0, quest to false and gates to empty counts', () => {
    const summary = buildRunSummary({
      runId: 'run1',
      finishedAt: '2026-12-14T12:00:00.000Z',
      tokens: 0,
      degradations: [],
      resultBranch: null,
      branches: [],
      nodes: {},
    });
    expect(summary.epoch).toBe(0);
    expect(summary.quest).toBe(false);
    expect(summary.headSha).toBeNull();
    expect(summary.gates.counts.total).toBe(0);
    expect(summary.gates.perNode).toEqual({});
  });
});
