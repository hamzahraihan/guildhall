import { describe, expect, it } from 'vitest';
import { BRIEF_MAX_TOKENS, composeBrief, DATA_BLOCK_WARNING, measureLine, NOTE_MAX_TOKENS } from '../src/core/brief.ts';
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

  it('renders the Measure line with only the present parts', () => {
    const brief = composeBrief({
      node: node({ metric: 'test coverage', target: '90%', threshold: '>= 90%' }),
      ...base,
    });
    expect(brief).toContain('- Measure: test coverage; target: 90%; threshold: >= 90%');
    // After the done bullet, inside Constraints.
    const doneIdx = brief.indexOf('- Done command');
    const measureIdx = brief.indexOf('- Measure:');
    const reportIdx = brief.indexOf('## Report');
    expect(measureIdx).toBeGreaterThan(doneIdx);
    expect(measureIdx).toBeLessThan(reportIdx);

    const metricOnly = composeBrief({ node: node({ metric: 'latency' }), ...base });
    expect(metricOnly).toContain('- Measure: latency\n');
    expect(metricOnly).not.toContain('target:');
    expect(metricOnly).not.toContain('threshold:');
  });

  it('omits the Measure line entirely when no measurable-goal fields are set', () => {
    const brief = composeBrief({ node: node(), ...base });
    expect(brief).not.toContain('- Measure:');
    expect(measureLine({})).toBeUndefined();
    expect(measureLine({ metric: 'coverage' })).toBe('- Measure: coverage');
    expect(measureLine(node({ metric: 'coverage', threshold: '>= 80%' }))).toBe(
      '- Measure: coverage; threshold: >= 80%',
    );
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

describe('composeBrief retry section', () => {
  it('(a) renders attempt/reason/note in a prior-failure data block between Constraints and Inputs', () => {
    const brief = composeBrief({
      node: node(),
      ...base,
      notes: [{ source: 'scout/report.md', kind: 'report', text: 'dep output' }],
      retry: { attempt: 1, reason: 'failed', note: 'done command exited 1; output: C:/repo/.guild/runs/run1/nodes/parser/done.log' },
    });
    expect(brief).toContain('## Previous attempt (attempt 1, failed: failed)');
    expect(brief).toContain('<data source="parser/attempt-1" kind="prior-failure">');
    expect(brief).toContain(DATA_BLOCK_WARNING);
    expect(brief).toContain('done command exited 1');
    expect(brief).toContain('done.log');
    expect(brief).toContain('</data>');
    const constraints = brief.indexOf('## Constraints');
    const previous = brief.indexOf('## Previous attempt');
    const inputs = brief.indexOf('## Inputs from dependencies');
    expect(constraints).toBeGreaterThanOrEqual(0);
    expect(previous).toBeGreaterThan(constraints);
    expect(inputs).toBeGreaterThan(previous);
  });

  it('(a2) renders a reason-only section when the note is absent', () => {
    const brief = composeBrief({ node: node(), ...base, retry: { attempt: 2, reason: 'provider' } });
    expect(brief).toContain('## Previous attempt (attempt 2, failed: provider)');
    expect(brief).not.toContain('kind="prior-failure"');
  });

  it('(b) is absent when there is no retry or the attempt is 0', () => {
    expect(composeBrief({ node: node(), ...base })).not.toContain('## Previous attempt');
    expect(composeBrief({ node: node(), ...base, retry: { attempt: 0, reason: 'failed', note: 'x' } })).not.toContain(
      '## Previous attempt',
    );
  });

  it('(c) keeps the retry block within budget while dependency blocks drop first', () => {
    const longNote = 'prior failure detail '.repeat(200);
    const long = 'x '.repeat(NOTE_MAX_TOKENS * 4);
    const brief = composeBrief({
      node: node(),
      ...base,
      notes: Array.from({ length: 5 }, (_, i) => ({ source: `n${i}/report.md`, kind: 'report' as const, text: long })),
      retry: { attempt: 1, reason: 'failed', note: longNote },
    });
    expect(estimateTokens(brief)).toBeLessThanOrEqual(BRIEF_MAX_TOKENS);
    expect(brief).toContain('## Previous attempt (attempt 1, failed: failed)');
    expect(brief).toContain('kind="prior-failure"');
    expect(brief).toContain('more inputs omitted');
  });
});
