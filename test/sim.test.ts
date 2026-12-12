import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePlanYaml } from '../src/core/plan.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import type { Plan } from '../src/core/types.ts';
import { formatStatus, runSimulation } from '../src/sim/run.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRunDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'guild-sim-'));
  dirs.push(dir);
  return join(dir, 'run');
}

/** Full fold of the on-disk ledger via a fresh store (the oracle). */
function diskState(runDir: string) {
  return LedgerStore.open({ dir: runDir, runId: 'run' }).fold();
}

const diamond: Plan = parsePlanYaml(`
nodes:
  - id: n1
    role: scout
    goal: recon
  - id: n2
    role: construct
    goal: left
    done: npm test
    dependsOn: [n1]
  - id: n3
    role: construct
    goal: right
    done: npm test
    dependsOn: [n1]
  - id: n4
    role: integrate
    goal: merge
    done: npm test
    dependsOn: [n2, n3]
`);

describe('simulator', () => {
  it('runs a diamond graph to completion', () => {
    const result = runSimulation({ plan: diamond, runDir: tempRunDir() });
    expect(result.killed).toBe(false);
    const states = Object.fromEntries(Object.entries(result.final.nodes).map(([id, r]) => [id, r.state.state]));
    expect(states).toEqual({ n1: 'done', n2: 'done', n3: 'done', n4: 'done' });
    expect(result.final.finished).toBe(true);
    expect(formatStatus(result.final)).toContain('run run');
  });

  it('skips dependents of a finally failed node', () => {
    const result = runSimulation({ plan: diamond, runDir: tempRunDir(), outcomes: { n2: 'fail' } });
    expect(result.final.nodes.n2!.state.state).toBe('failed');
    expect(result.final.nodes.n2!.state.attempts).toBe(2);
    expect(result.final.nodes.n3!.state.state).toBe('done');
    expect(result.final.nodes.n4!.state.state).toBe('skipped');
  });

  it('retries a one-time failure in a fresh attempt', () => {
    const result = runSimulation({ plan: diamond, runDir: tempRunDir(), outcomes: { n2: 'fail-once' } });
    expect(result.final.nodes.n2!.state.state).toBe('done');
    expect(result.final.nodes.n2!.state.attempts).toBe(2);
  });

  it('survives a kill at every append point', () => {
    // Baseline: one uninterrupted run.
    const baseline = runSimulation({ plan: diamond, runDir: tempRunDir() });
    const baselineStates = Object.fromEntries(
      Object.entries(baseline.final.nodes).map(([id, r]) => [id, r.state.state]),
    );
    const totalEvents = baseline.appended;

    for (let killAt = 1; killAt < totalEvents; killAt += 1) {
      const runDir = tempRunDir();
      const first = runSimulation({ plan: diamond, runDir, killAfter: killAt });
      if (!first.killed) continue;
      const resumed = runSimulation({ plan: diamond, runDir, resume: true });
      const states = Object.fromEntries(Object.entries(resumed.final.nodes).map(([id, r]) => [id, r.state.state]));
      expect(states, `kill after ${killAt} events`).toEqual(baselineStates);
      expect(resumed.final.finished).toBe(true);
    }
  }, 30_000);

  it('keeps incremental state equal to a full fold after a mixed append sequence', () => {
    const runDir = tempRunDir();
    const foldSpy = vi.spyOn(LedgerStore.prototype, 'fold');
    let result: ReturnType<typeof runSimulation>;
    let foldCalls: number;
    try {
      // Mixed sequence: pass, fail-once (failed -> retry -> done), fail
      // (failed twice -> settled) and the resulting skip of the dependent.
      result = runSimulation({ plan: diamond, runDir, outcomes: { n2: 'fail-once', n3: 'fail' } });
      foldCalls = foldSpy.mock.calls.length;
    } finally {
      foldSpy.mockRestore();
    }
    expect(result.killed).toBe(false);
    // The completion path re-reads nothing: only the initial load folds
    // from disk; every later append is folded incrementally onto state.
    expect(foldCalls!).toBe(1);
    expect(result.final.nodes.n1!.state).toMatchObject({ state: 'done', attempts: 1, tokens: 100 });
    expect(result.final.nodes.n2!.state).toMatchObject({ state: 'done', attempts: 2, tokens: 200 });
    expect(result.final.nodes.n3!.state).toMatchObject({ state: 'failed', attempts: 2, tokens: 200, reason: 'failed' });
    expect(result.final.nodes.n4!.state).toMatchObject({ state: 'skipped', attempts: 0, tokens: 0 });
    expect(result.final.usage.tokens).toBe(500);
    expect(result.final.finished).toBe(true);
    // Incremental state must be exactly what a fresh full fold of disk gives.
    expect(result.final).toEqual(diskState(runDir));
    expect(formatStatus(result.final)).toBe(formatStatus(diskState(runDir)));
  });

  it('re-reads the ledger from disk on kill and on resume', () => {
    const runDir = tempRunDir();
    const killed = runSimulation({ plan: diamond, runDir, killAfter: 3 });
    expect(killed.killed).toBe(true);
    // The kill return is a fresh fold of disk, not incremental state.
    expect(killed.final).toEqual(diskState(runDir));

    // A write that did not go through the killed invocation's store (as if
    // flushed by a prior process before dying) is only visible if resume
    // performs its initial full fold from disk.
    LedgerStore.open({ dir: runDir, runId: 'run' }).append('degradation', { kind: 'external-marker' });

    const resumed = runSimulation({ plan: diamond, runDir, resume: true });
    expect(resumed.killed).toBe(false);
    expect(resumed.final.degradations).toContain('external-marker');
    expect(resumed.final.finished).toBe(true);
    expect(resumed.final).toEqual(diskState(runDir));
  });
});
