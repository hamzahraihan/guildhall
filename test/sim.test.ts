import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePlanYaml } from '../src/core/plan.ts';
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
});
