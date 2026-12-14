/**
 * Gate layer taxonomy (backlog #7, part A): stored `layer` on
 * gate_result, derived fallback from the contemporaneous spec.done, and
 * simulator parity. See src/core/gate-report.ts.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GateLayer, LedgerEvent, LedgerEventType, LedgerPayloadByType } from '../src/core/ledger/events.ts';
import { formatGateLine, gateCounts } from '../src/core/gate-report.ts';
import { parsePlanYaml } from '../src/core/plan.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import type { NodeSpec } from '../src/core/types.ts';
import { runSimulation } from '../src/sim/run.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function spec(id: string, done?: string): NodeSpec {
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
    ...(done === undefined ? {} : { done }),
  };
}

class Builder {
  readonly events: LedgerEvent[] = [];
  private seq = 0;
  private push<T extends LedgerEventType>(type: T, payload: LedgerPayloadByType[T]): this {
    this.seq += 1;
    this.events.push({
      v: 1,
      seq: this.seq,
      ts: new Date(1_700_000_000_000 + this.seq).toISOString(),
      runId: 'run-1',
      type,
      payload,
    });
    return this;
  }
  added(node: NodeSpec, fingerprint = 'f1'): this {
    return this.push('node_added', { spec: node, fingerprint });
  }
  amended(node: NodeSpec, fingerprint: string): this {
    return this.push('node_amended', { spec: node, fingerprint });
  }
  gate(id = 'a', layer?: GateLayer): this {
    return this.push(
      'gate_result',
      layer === undefined ? { id, exitCode: 0, tampered: false } : { id, exitCode: 0, tampered: false, layer },
    );
  }
}

describe('gateCounts', () => {
  it('derives the layer from the contemporaneous spec.done when unstored', () => {
    const run = new Builder().added(spec('a', 'eslint src')).gate();
    expect(gateCounts([{ name: 'run-1', events: run.events }])).toMatchObject({
      'static-analysis': 1,
      verification: 0,
      script: 0,
      unknown: 0,
      total: 1,
    });
  });

  it('stored layer wins over the (later amended) spec.done', () => {
    const run = new Builder()
      .added(spec('a', 'eslint src'), 'f1')
      .gate('a', 'script')
      .amended(spec('a', 'vitest run'), 'f2')
      .gate();
    expect(gateCounts([{ name: 'run-1', events: run.events }])).toMatchObject({
      'static-analysis': 0,
      verification: 1,
      script: 1,
      unknown: 0,
      total: 2,
    });
  });

  it('counts unknown without a spec or a classifiable done', () => {
    const run = new Builder().added(spec('a')).gate().gate('ghost');
    expect(gateCounts([{ name: 'run-1', events: run.events }]).unknown).toBe(2);
  });

  it('formats the aggregate status line with all four keys', () => {
    expect(formatGateLine({ 'static-analysis': 1, verification: 2, script: 0, unknown: 3, total: 6 })).toBe(
      'gates: static-analysis=1 verification=2 script=0 unknown=3',
    );
  });
});

describe('simulator parity', () => {
  it('sim gate events carry the classified layer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guild-gate-'));
    dirs.push(dir);
    const runDir = join(dir, 'run');
    const plan = parsePlanYaml(`
nodes:
  - id: a
    role: construct
    goal: typed
    done: tsc --noEmit
  - id: b
    role: construct
    goal: tested
    done: vitest run
    dependsOn: [a]
`);
    runSimulation({ plan, runDir });
    const events = LedgerStore.open({ dir: runDir, runId: 'run' }).readAll();
    const layers = events
      .filter((e) => e.type === 'gate_result')
      .map((e) => (e.payload as { layer?: string }).layer);
    expect(layers).toEqual(['static-analysis', 'verification']);
  });
});
