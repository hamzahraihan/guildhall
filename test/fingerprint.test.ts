import { describe, expect, it } from 'vitest';
import { fingerprint, fingerprintNode } from '../src/core/fingerprint.ts';
import type { NodeSpec } from '../src/core/types.ts';

const base: NodeSpec = {
  id: 'n1',
  role: 'construct',
  tier: 'standard',
  dependsOn: ['n0'],
  runWhen: 'all_ok',
  goal: 'build the thing',
  inputs: ['a.md'],
  writes: ['src/**'],
  protected: [],
  risk: 'low',
  maxAttempts: 2,
};

describe('fingerprint', () => {
  it('ignores non-semantic fields', () => {
    const read = () => 'brief';
    const changed: NodeSpec = { ...base, tier: 'deep', risk: 'high', maxAttempts: 5, maxTokens: 1000 };
    expect(fingerprintNode(base, read)).toBe(fingerprintNode(changed, read));
  });

  it('changes with semantic fields', () => {
    const read = () => 'brief';
    expect(fingerprintNode(base, read)).not.toBe(fingerprintNode({ ...base, goal: 'other' }, read));
    expect(fingerprintNode(base, read)).not.toBe(fingerprintNode({ ...base, brief: 'b.md' }, read));
    expect(fingerprintNode({ ...base, brief: 'b.md' }, read)).not.toBe(
      fingerprintNode({ ...base, brief: 'b.md' }, () => 'other brief'),
    );
    expect(fingerprintNode(base, read)).not.toBe(fingerprintNode({ ...base, done: 'npm test' }, read));
    expect(fingerprintNode(base, read)).not.toBe(fingerprintNode({ ...base, runWhen: 'all_settled' }, read));
  });

  it('is order-insensitive for set-like lists', () => {
    const a = fingerprint({
      goal: 'g',
      briefContent: '',
      inputs: ['a', 'b'],
      done: '',
      writes: ['x', 'y'],
      protected: [],
      runWhen: 'all_ok',
      dependsOn: ['n1', 'n2'],
    });
    const b = fingerprint({
      goal: 'g',
      briefContent: '',
      inputs: ['b', 'a'],
      done: '',
      writes: ['y', 'x'],
      protected: [],
      runWhen: 'all_ok',
      dependsOn: ['n2', 'n1'],
    });
    expect(a).toBe(b);
  });
});
