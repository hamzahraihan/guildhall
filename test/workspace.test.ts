import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGuildTools, type GuildTool } from '../src/adapter/tools.ts';
import { createGitWorkspace, mergeBranchOrder, runGit } from '../src/adapter/workspace.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import { parsePlanFile } from '../src/core/plan.ts';

/** A throwaway git repo with one committed base file. */
function gitRepo(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  expect(runGit(root, ['init', '-q']).status).toBe(0);
  runGit(root, ['config', 'user.email', 'test@example.com']);
  runGit(root, ['config', 'user.name', 'Guildhall Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n', 'utf8');
  writeFileSync(join(root, 'shared.txt'), 'base\n', 'utf8');
  runGit(root, ['add', '-A']);
  expect(runGit(root, ['commit', '-q', '-m', 'base']).status).toBe(0);
  return root;
}

function branchExists(root: string, branch: string): boolean {
  return runGit(root, ['rev-parse', '--verify', `refs/heads/${branch}`]).status === 0;
}

const PLAN = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Create ALPHA.
    writes: [alpha.txt]
    done: npm run test
  - id: b
    role: construct
    goal: Create BETA.
    writes: [beta.txt]
    done: npm run test
  - id: m
    role: integrate
    dependsOn: [a, b]
    goal: Merge both.
    writes: []
    done: npm run test
\`\`\`
`;

const PLAN_CONFLICT = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Write shared A.
    writes: [shared.txt]
    done: npm run test
  - id: b
    role: construct
    goal: Write shared B.
    writes: [shared.txt]
    done: npm run test
  - id: m
    role: integrate
    dependsOn: [a, b]
    goal: Merge both.
    writes: []
    done: npm run test
\`\`\`
`;

const PLAN_HIGH_RISK = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Create ALPHA.
    risk: high
    writes: [alpha.txt]
    done: npm run test
\`\`\`
`;

describe('GitWorkspace provider', () => {
  it('isolates node edits, commits to the node branch, release keeps the branch', async () => {
    const root = gitRepo('guildhall-ws-iso-');
    const ws = createGitWorkspace({ root, runId: 't1' });
    const handleA = await ws.acquire('a');
    writeFileSync(join(handleA.root, 'alpha.txt'), 'ALPHA', 'utf8');
    expect(existsSync(join(root, 'alpha.txt'))).toBe(false);
    expect(readFileSync(join(handleA.root, 'alpha.txt'), 'utf8')).toBe('ALPHA');

    ws.commitNodeWorktree('a');
    expect(branchExists(root, 'guild/t1/a')).toBe(true);
    const shown = runGit(root, ['show', 'guild/t1/a:alpha.txt']);
    expect(shown.stdout).toBe('ALPHA');

    await ws.release('a');
    expect(existsSync(handleA.root)).toBe(false);
    expect(branchExists(root, 'guild/t1/a')).toBe(true);
    expect(ws.branchNames()).toContain('guild/t1/a');
  }, 120_000);

  it('merges branches into the result worktree in order', async () => {
    const root = gitRepo('guildhall-ws-merge-');
    const ws = createGitWorkspace({ root, runId: 't2' });
    const a = await ws.acquire('a');
    const b = await ws.acquire('b');
    writeFileSync(join(a.root, 'alpha.txt'), 'ALPHA', 'utf8');
    writeFileSync(join(b.root, 'beta.txt'), 'BETA', 'utf8');
    ws.commitNodeWorktree('a');
    ws.commitNodeWorktree('b');

    const { conflicts } = ws.mergeIntoResult([ws.branchFor('a'), ws.branchFor('b')]);
    expect(conflicts).toEqual([]);
    const resultDir = join(root, '.guild', 'worktrees', 't2', 'result');
    expect(readFileSync(join(resultDir, 'alpha.txt'), 'utf8')).toBe('ALPHA');
    expect(readFileSync(join(resultDir, 'beta.txt'), 'utf8')).toBe('BETA');
    expect(branchExists(root, 'guild/t2/result')).toBe(true);
    // The user's tree is untouched until an explicit merge.
    expect(existsSync(join(root, 'alpha.txt'))).toBe(false);
  }, 120_000);

  it('aborts a conflicting merge and reports the paths, result untouched', async () => {
    const root = gitRepo('guildhall-ws-conflict-');
    const ws = createGitWorkspace({ root, runId: 't3' });
    const a = await ws.acquire('a');
    const b = await ws.acquire('b');
    writeFileSync(join(a.root, 'shared.txt'), 'A\n', 'utf8');
    writeFileSync(join(b.root, 'shared.txt'), 'B\n', 'utf8');
    ws.commitNodeWorktree('a');
    ws.commitNodeWorktree('b');

    const { conflicts } = ws.mergeIntoResult([ws.branchFor('a'), ws.branchFor('b')]);
    expect(conflicts).toContain('shared.txt');
    const resultDir = join(root, '.guild', 'worktrees', 't3', 'result');
    expect(readFileSync(join(resultDir, 'shared.txt'), 'utf8').trim()).toBe('base');
    const status = runGit(resultDir, ['status', '--porcelain']);
    expect(status.stdout).not.toContain('UU');
  }, 120_000);

  it('compute merge order topologically', () => {
    const plan = parsePlanFile(PLAN);
    expect(mergeBranchOrder(plan, 'm')).toEqual(['a', 'b']);
  });
});

describe('isolated adapter flow (issue #12)', () => {
  function fixture(planText: string, runCommand: () => Promise<number> = async () => 0) {
    const root = gitRepo('guildhall-ws-e2e-');
    const planPath = join(root, '.guild', 'plans', 'current.md');
    mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
    writeFileSync(planPath, planText, 'utf8');
    const runDir = join(root, '.guild', 'runs', 'current');
    const tools = createGuildTools({
      workspaceRoot: root,
      runId: 'current',
      runDir,
      planPath,
      sandboxed: true,
      isolated: true,
      workspaceFor: (id) => createGitWorkspace({ root, runId: id }),
      runCommand,
      env: process.env,
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const graph = byName.get('guild_graph')!;
    const report = byName.get('guild_report')!;
    const fold = () => LedgerStore.open({ dir: runDir, runId: 'current' }).fold();
    return { root, runDir, graph, report, fold };
  }

  const call = (tool: GuildTool, input: Record<string, unknown>, sessionID: string) =>
    tool.execute(input, { sessionID });

  it('runs parallel constructs in worktrees and merges at the integrate brief', async () => {
    const { root, runDir, graph, report, fold } = fixture(PLAN);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    const next1 = (await call(graph, { action: 'next' }, 'gm')).output;
    expect(next1).toContain('ready: a, b');

    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    expect(existsSync(wt('a'))).toBe(true);
    writeFileSync(join(wt('a'), 'alpha.txt'), 'ALPHA', 'utf8');
    await call(report, { nodeId: 'a', status: 'done', summary: 'alpha made' }, 'ses_a');

    await call(graph, { action: 'brief', nodeId: 'b' }, 'gm');
    writeFileSync(join(wt('b'), 'beta.txt'), 'BETA', 'utf8');
    await call(report, { nodeId: 'b', status: 'done', summary: 'beta made' }, 'ses_b');

    expect(fold().nodes['a']!.state.state).toBe('done');
    expect(fold().nodes['b']!.state.state).toBe('done');
    expect(branchExists(root, 'guild/current/a')).toBe(true);
    expect(branchExists(root, 'guild/current/b')).toBe(true);

    const next2 = (await call(graph, { action: 'next' }, 'gm')).output;
    expect(next2).toContain('ready: m');
    await call(graph, { action: 'brief', nodeId: 'm' }, 'gm');
    // Merges happened deterministically at brief time.
    expect(readFileSync(join(wt('result'), 'alpha.txt'), 'utf8')).toBe('ALPHA');
    expect(readFileSync(join(wt('result'), 'beta.txt'), 'utf8')).toBe('BETA');

    await call(report, { nodeId: 'm', status: 'done', summary: 'merged' }, 'ses_m');
    const state = fold();
    expect(state.nodes['m']!.state.state).toBe('done');
    expect(state.finished).toBe(true);
    expect(state.resultBranch).toBe('guild/current/result');

    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as {
      resultBranch: string;
      branches: string[];
    };
    expect(summary.resultBranch).toBe('guild/current/result');
    expect(summary.branches).toEqual(
      expect.arrayContaining(['guild/current/a', 'guild/current/b', 'guild/current/result']),
    );

    // Worktrees released at finish; branches and the user's tree state stay.
    expect(existsSync(wt('a'))).toBe(false);
    expect(existsSync(wt('b'))).toBe(false);
    expect(existsSync(wt('result'))).toBe(false);
    expect(branchExists(root, 'guild/current/result')).toBe(true);
    expect(existsSync(join(root, 'alpha.txt'))).toBe(false);
    expect(existsSync(join(root, 'beta.txt'))).toBe(false);
  }, 120_000);

  it('fails the integrate node with the conflicting paths on merge conflict', async () => {
    const { root, runDir, graph, report, fold } = fixture(PLAN_CONFLICT);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    writeFileSync(join(wt('a'), 'shared.txt'), 'A\n', 'utf8');
    await call(report, { nodeId: 'a', status: 'done', summary: 'a' }, 'ses_a');
    await call(graph, { action: 'brief', nodeId: 'b' }, 'gm');
    writeFileSync(join(wt('b'), 'shared.txt'), 'B\n', 'utf8');
    await call(report, { nodeId: 'b', status: 'done', summary: 'b' }, 'ses_b');

    await call(graph, { action: 'next' }, 'gm');
    const briefOut = (await call(graph, { action: 'brief', nodeId: 'm' }, 'gm')).output;
    expect(briefOut.toLowerCase()).toContain('conflict');
    expect(briefOut).toContain('shared.txt');

    const state = fold();
    expect(state.nodes['m']!.state.state).toBe('failed');
    expect(state.nodes['m']!.state.reason).toBe('failed');
    const events = LedgerStore.open({ dir: runDir, runId: 'current' }).readAll();
    const note = events.find(
      (e) => e.type === 'note_added' && JSON.stringify(e.payload).includes('integrate conflict'),
    );
    expect(note).toBeDefined();
    expect(JSON.stringify(note!.payload)).toContain('shared.txt');
  }, 120_000);

  it('salvage-commits uncommitted worktree changes when the gate fails the node', async () => {
    const { root, graph, report, fold } = fixture(PLAN, async () => 1);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    writeFileSync(join(wt('a'), 'alpha.txt'), 'ALPHA', 'utf8');
    await call(report, { nodeId: 'a', status: 'done', summary: 'alpha made' }, 'ses_a');

    expect(fold().nodes['a']!.state.state).toBe('failed');
    const shown = runGit(root, ['show', 'guild/current/a:alpha.txt']);
    expect(shown.status).toBe(0);
    expect(shown.stdout).toBe('ALPHA');
    const subject = runGit(root, ['log', '-1', '--format=%s', 'guild/current/a']).stdout.trim();
    expect(subject).toContain('salvage');
    expect(subject).toBe('guildhall(current): node a (salvage: uncommitted work preserved on failure)');
  }, 120_000);

  it('adds no salvage commit when a failed node left its worktree clean', async () => {
    const { root, graph, report, fold } = fixture(PLAN, async () => 1);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    expect(existsSync(wt('a'))).toBe(true);
    await call(report, { nodeId: 'a', status: 'done', summary: 'nothing made' }, 'ses_a');

    expect(fold().nodes['a']!.state.state).toBe('failed');
    const branchHead = runGit(root, ['rev-parse', 'guild/current/a']).stdout.trim();
    const baseHead = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
    expect(branchHead).toBe(baseHead);
    const subject = runGit(root, ['log', '-1', '--format=%s', 'guild/current/a']).stdout.trim();
    expect(subject).not.toContain('salvage');
  }, 120_000);

  it('salvage-commits uncommitted worktree changes when review rejects the node', async () => {
    const { root, graph, report, fold } = fixture(PLAN_HIGH_RISK);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    writeFileSync(join(wt('a'), 'alpha.txt'), 'ALPHA', 'utf8');
    const reported = await call(report, { nodeId: 'a', status: 'done', summary: 'alpha made' }, 'ses_a');
    expect(reported.output).toContain('flagged for independent review');
    expect(fold().nodes['a']!.state.state).toBe('verifying');
    // No commit yet: review-flagged work lands on the branch at approval.
    expect(runGit(root, ['show', 'guild/current/a:alpha.txt']).status).not.toBe(0);

    const reviewed = await call(
      graph,
      { action: 'review', nodeId: 'a', verdict: 'reject', summary: 'not good enough' },
      'arbiter',
    );
    expect(reviewed.output).toContain('review rejected');

    expect(fold().nodes['a']!.state.state).toBe('failed');
    const shown = runGit(root, ['show', 'guild/current/a:alpha.txt']);
    expect(shown.status).toBe(0);
    expect(shown.stdout).toBe('ALPHA');
    const subject = runGit(root, ['log', '-1', '--format=%s', 'guild/current/a']).stdout.trim();
    expect(subject).toBe('guildhall(current): node a (salvage: uncommitted work preserved on failure)');
  }, 120_000);
});
