import { describe, expect, it } from 'vitest';
import { BRIEF_MAX_TOKENS, composeBrief, DATA_BLOCK_WARNING, NOTE_MAX_TOKENS } from '../src/core/brief.ts';
import { estimateTokens } from '../src/core/notes.ts';
import type { NodeSpec } from '../src/core/types.ts';

function node(overrides: Partial<NodeSpec> = {}): NodeSpec {
  return {
    id: 'parser',
    role: 'construct',
    tier: 'standard',
    dependsOn: [],
    runWhen: 'all_ok',
    goal: 'Build the plan parser',
    inputs: [],
    done: 'npm test',
    writes: ['src/core/plan.ts'],
    protected: ['docs/spec.md'],
    risk: 'low',
    maxAttempts: 2,
    ...overrides,
  };
}

function withoutDone(spec: NodeSpec): NodeSpec {
  const { done: _done, ...rest } = spec;
  return rest;
}

const base = { workspaceRoot: 'C:/repo', runDir: 'C:/repo/.guild/runs/run1' };

describe('composeBrief', () => {
  it('states the goal and constraints', () => {
    const brief = composeBrief({ node: node(), ...base });
    expect(brief).toContain('parser');
    expect(brief).toContain('Build the plan parser');
    expect(brief).toContain('src/core/plan.ts');
    expect(brief).toContain('docs/spec.md');
    expect(brief).toContain('npm test');
  });

  it('says read-only for scouts and needs no done command line', () => {
    const brief = composeBrief({
      node: withoutDone(node({ role: 'scout', writes: [] })),
      ...base,
    });
    expect(brief).toContain('read-only');
    expect(brief).toContain('independent review');
  });

  it('wraps dependency notes in a data block with the fixed warning', () => {
    const brief = composeBrief({
      node: node(),
      ...base,
      notes: [{ source: 'scout/report.md', kind: 'report', text: 'The parser lives in src/core/plan.ts' }],
    });
    expect(brief).toContain('<data source="scout/report.md" kind="report">');
    expect(brief).toContain(DATA_BLOCK_WARNING);
    expect(brief).toContain('The parser lives in src/core/plan.ts');
    expect(brief).toContain('</data>');
  });

  it('caps each note and the whole brief', () => {
    const long = 'x '.repeat(NOTE_MAX_TOKENS * 4);
    const brief = composeBrief({
      node: node(),
      ...base,
      notes: Array.from({ length: 5 }, (_, i) => ({ source: `n${i}/report.md`, kind: 'report' as const, text: long })),
    });
    expect(estimateTokens(brief)).toBeLessThanOrEqual(BRIEF_MAX_TOKENS);
    expect(brief).toContain('more inputs omitted');
  });
});
