import { describe, expect, it } from 'vitest';
import { judgeReport, type ReportInput } from '../src/core/report.ts';
import type { NodeSpec } from '../src/core/types.ts';

function spec(overrides: Partial<NodeSpec> = {}): NodeSpec {
  return {
    id: 'parser',
    role: 'construct',
    tier: 'standard',
    dependsOn: [],
    runWhen: 'all_ok',
    goal: 'Build the plan parser',
    inputs: [],
    done: 'npm test',
    writes: ['src/core/**'],
    protected: ['docs/spec.md'],
    risk: 'low',
    maxAttempts: 2,
    ...overrides,
  };
}

function input(overrides: Partial<ReportInput> = {}): ReportInput {
  return {
    spec: spec(),
    claim: { status: 'done', summary: 'implemented and tested' },
    done: { command: 'npm test', exitCode: 0, outputPath: '.guild/runs/r1/nodes/parser/done.log' },
    changedPaths: ['src/core/plan.ts'],
    isolated: false,
    sandboxed: true,
    ...overrides,
  };
}

function withoutDone(input: ReportInput): ReportInput {
  const { done: _done, ...rest } = input;
  return rest;
}

function specWithoutDone(): NodeSpec {
  const { done: _done, ...rest } = spec();
  return rest;
}

describe('judgeReport', () => {
  it('accepts a clean report', () => {
    expect(judgeReport(input())).toEqual({ kind: 'done', needsReview: false });
  });

  it('always flags review for unsandboxed runs (issue #10)', () => {
    expect(judgeReport(input({ sandboxed: false }))).toEqual({ kind: 'done', needsReview: true });
    const { sandboxed: _sandboxed, ...omitted } = input();
    expect(judgeReport(omitted)).toEqual({ kind: 'done', needsReview: true });
  });

  it('flags protected paths even in a worktree', () => {
    const verdict = judgeReport(input({ changedPaths: ['docs/spec.md'], isolated: true }));
    expect(verdict.kind).toBe('tampered');
  });

  it('flags changes outside the write set in a shared tree', () => {
    const verdict = judgeReport(input({ changedPaths: ['src/adapter/plugin.ts'] }));
    expect(verdict.kind).toBe('tampered');
  });

  it('allows changes outside writes in an isolated worktree', () => {
    const verdict = judgeReport(input({ changedPaths: ['src/adapter/plugin.ts'], isolated: true }));
    expect(verdict.kind).toBe('done');
  });

  it('never trusts a done claim without the command evidence', () => {
    const verdict = judgeReport(withoutDone(input()));
    expect(verdict).toMatchObject({ kind: 'failed', reason: 'failed' });
  });

  it('fails when the done command exits nonzero, keeping the output path', () => {
    const verdict = judgeReport(
      input({ done: { command: 'npm test', exitCode: 1, outputPath: 'done.log' } }),
    );
    expect(verdict).toMatchObject({ kind: 'failed', reason: 'failed' });
    if (verdict.kind === 'failed') expect(verdict.note).toContain('done.log');
  });

  it('fails when the done command differs from the plan', () => {
    const verdict = judgeReport(input({ done: { command: 'npm run build', exitCode: 0, outputPath: 'x.log' } }));
    expect(verdict.kind).toBe('failed');
  });

  it('passes a failed claim through as a retryable failure', () => {
    const verdict = judgeReport(input({ claim: { status: 'failed', summary: 'compiler error' } }));
    expect(verdict).toMatchObject({ kind: 'failed', reason: 'failed', note: 'compiler error' });
  });

  it('measurable-goal fields are advisory: a passing done still passes with a threshold set', () => {
    const verdict = judgeReport(
      input({ spec: spec({ metric: 'test coverage', target: '90%', threshold: '>= 90%' }) }),
    );
    expect(verdict).toEqual({ kind: 'done', needsReview: false });
  });

  it('measurable-goal fields are advisory: a failing done still fails despite a threshold set', () => {
    const verdict = judgeReport(
      input({
        spec: spec({ metric: 'test coverage', target: '90%', threshold: '>= 90%' }),
        done: { command: 'npm test', exitCode: 1, outputPath: 'done.log' },
      }),
    );
    expect(verdict).toMatchObject({ kind: 'failed', reason: 'failed' });
  });

  it('requires independent review for high risk and for nodes without done', () => {
    expect(judgeReport(input({ spec: spec({ risk: 'high' }) }))).toMatchObject({ kind: 'done', needsReview: true });
    expect(judgeReport({ ...withoutDone(input()), spec: specWithoutDone() })).toMatchObject({
      kind: 'done',
      needsReview: true,
    });
  });
});
