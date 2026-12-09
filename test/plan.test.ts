import { describe, expect, it } from 'vitest';
import { extractGraphBlock, parsePlanFile, parsePlanYaml, PlanError } from '../src/core/plan.ts';

function planFile(yaml: string): string {
  return `# A plan\n\nSome prose.\n\n\`\`\`guild-graph\n${yaml}\n\`\`\`\n\nMore prose.\n`;
}

describe('plan parsing', () => {
  it('parses nodes and applies defaults', () => {
    const plan = parsePlanFile(
      planFile(`
nodes:
  - id: n1
    role: construct
    goal: build it
    done: npm test
`),
    );
    expect(plan.nodes).toHaveLength(1);
    const node = plan.nodes[0]!;
    expect(node).toMatchObject({
      id: 'n1',
      role: 'construct',
      tier: 'standard',
      runWhen: 'all_ok',
      risk: 'low',
      maxAttempts: 2,
      writes: ['**'],
      dependsOn: [],
      inputs: [],
      protected: [],
    });
  });

  it('accepts a bare list and explicit writes', () => {
    const plan = parsePlanYaml(`
- id: s1
  role: scout
  goal: look around
  writes: []
`);
    expect(plan.nodes[0]!.writes).toEqual([]);
  });

  it('lets a high-risk node omit done', () => {
    const plan = parsePlanYaml(`
- id: n1
  role: construct
  risk: high
  goal: risky work
`);
    expect(plan.nodes[0]!.risk).toBe('high');
  });

  it('rejects a construct without done', () => {
    expect(() => parsePlanYaml(`- id: n1\n  role: construct\n  goal: x\n`)).toThrow(/done is required/);
  });

  it('rejects scouts that write', () => {
    expect(() => parsePlanYaml(`- id: s1\n  role: scout\n  goal: x\n  writes: [src/**]\n`)).toThrow(/scouts never write/);
  });

  it('rejects duplicate ids and unknown dependencies', () => {
    expect(() =>
      parsePlanYaml(`
- id: n1
  role: scout
  goal: a
- id: n1
  role: scout
  goal: b
`),
    ).toThrow(/duplicate id/);
    expect(() => parsePlanYaml(`- id: n1\n  role: scout\n  goal: a\n  dependsOn: [n9]\n`)).toThrow(/unknown dependency n9/);
    expect(() => parsePlanYaml(`- id: n1\n  role: scout\n  goal: a\n  dependsOn: [n1]\n`)).toThrow(/depends on itself/);
  });

  it('rejects cycles', () => {
    expect(() =>
      parsePlanYaml(`
- id: a
  role: scout
  goal: a
  dependsOn: [b]
- id: b
  role: scout
  goal: b
  dependsOn: [a]
`),
    ).toThrow(/dependency cycle/);
  });

  it('rejects protected paths overlapping writes', () => {
    expect(() =>
      parsePlanYaml(`
- id: n1
  role: construct
  goal: x
  done: npm test
  writes: [src/**]
  protected: [src/secret.ts]
`),
    ).toThrow(/protected paths overlap writes/);
  });

  it('enforces the node cap', () => {
    const nodes = Array.from({ length: 25 }, (_, i) => `- id: n${i}\n  role: scout\n  goal: g`).join('\n');
    expect(() => parsePlanYaml(nodes)).toThrow(/over the 24-node limit/);
    expect(() => parsePlanYaml(nodes, { maxNodes: 25 })).not.toThrow();
    expect(() => parsePlanYaml(nodes, { maxNodes: 12 })).toThrow(/over the 12-node limit/);
  });

  it('requires exactly one guild-graph block', () => {
    expect(() => parsePlanFile('# no block')).toThrow(/no fenced guild-graph block/);
    expect(() => parsePlanFile('```guild-graph\n- id: a\n  role: scout\n  goal: g\n```\n```guild-graph\n- id: b\n  role: scout\n  goal: g\n```')).toThrow(
      /expected one guild-graph block/,
    );
  });

  it('reports invalid YAML as a plan error', () => {
    expect(() => extractGraphBlock('```guild-graph\nnodes: [\n```')).not.toThrow();
    expect(() => parsePlanYaml('nodes: [')).toThrow(PlanError);
  });
});
