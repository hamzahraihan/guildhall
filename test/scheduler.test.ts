import { describe, expect, it } from 'vitest';
import { pickDispatchable, type WritableNode } from '../src/core/scheduler.ts';
import { anyOverlap } from '../src/core/globs.ts';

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

const GLOBS = ['**', 'src/**', 'src/a.ts', 'src/b.ts', 'docs/**', 'test/**', 'src/lib/**'];

function randomNode(rng: () => number, id: string): WritableNode {
  const readOnly = rng() < 0.2;
  return {
    id,
    readOnly,
    writes: readOnly ? [] : GLOBS.filter(() => rng() < 0.4),
  };
}

describe('write-set scheduling property', () => {
  it('never runs two overlapping writers at once in a shared tree', () => {
    for (let trial = 0; trial < 200; trial += 1) {
      const rng = mulberry32(trial + 1);
      const ready = Array.from({ length: 6 }, (_, i) => randomNode(rng, `r${i}`));
      const running = Array.from({ length: 3 }, (_, i) => randomNode(rng, `x${i}`));
      const picked = pickDispatchable(ready, running, false);

      const pickedWriters = ready.filter((n) => picked.includes(n.id) && !n.readOnly);
      const activeWriters = running.filter((n) => !n.readOnly);
      // Already-running nodes are the scheduler's input, not its output: only
      // assert that newly picked writers conflict with neither group.
      for (const node of pickedWriters) {
        for (const other of activeWriters) expect(anyOverlap(node.writes, other.writes)).toBe(false);
        for (const other of pickedWriters) {
          if (other !== node) expect(anyOverlap(node.writes, other.writes)).toBe(false);
        }
      }
      // Scouts are read-only and always dispatched.
      for (const node of ready) if (node.readOnly) expect(picked).toContain(node.id);
    }
  });

  it('dispatches everything when the workspace is isolated', () => {
    const ready: WritableNode[] = [
      { id: 'a', readOnly: false, writes: ['**'] },
      { id: 'b', readOnly: false, writes: ['**'] },
    ];
    expect(pickDispatchable(ready, [], true)).toEqual(['a', 'b']);
    expect(pickDispatchable(ready, [], false)).toEqual(['a']);
  });

  it('serializes ready nodes against each other, in id order', () => {
    const ready: WritableNode[] = [
      { id: 'b', readOnly: false, writes: ['src/b.ts'] },
      { id: 'a', readOnly: false, writes: ['src/a.ts'] },
      { id: 'c', readOnly: false, writes: ['src/**'] },
    ];
    // a and b are disjoint; c overlaps both, so only the first two go.
    expect(pickDispatchable(ready, [], false)).toEqual(['a', 'b']);
  });
});
