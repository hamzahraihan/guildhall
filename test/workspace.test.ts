import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGuildTools, createToolsState, type GuildTool, type GuildToolDeps } from '../src/adapter/tools.ts';
import { createGitWorkspace, hasHead, isGitRepository, mergeBranchOrder, runGit } from '../src/adapter/workspace.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import { parsePlanFile } from '../src/core/plan.ts';

/** A throwaway git repo with one committed base file. */
async function gitRepo(prefix: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  expect((await runGit(root, ['init', '-q'])).status).toBe(0);
  await runGit(root, ['config', 'user.email', 'test@example.com']);
  await runGit(root, ['config', 'user.name', 'Guildhall Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n', 'utf8');
  writeFileSync(join(root, 'shared.txt'), 'base\n', 'utf8');
  await runGit(root, ['add', '-A']);
  expect((await runGit(root, ['commit', '-q', '-m', 'base'])).status).toBe(0);
  return root;
}

async function branchExists(root: string, branch: string): Promise<boolean> {
  return (await runGit(root, ['rev-parse', '--verify', `refs/heads/${branch}`])).status === 0;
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

const PLAN_SCOUT_ANCESTOR = `# Plan

\`\`\`guild-graph
nodes:
  - id: u
    role: construct
    goal: Create UNDER.
    writes: [under.txt]
    done: npm run test
  - id: s
    role: scout
    dependsOn: [u]
    goal: Survey the result.
  - id: a
    role: construct
    dependsOn: [s]
    goal: Create ALPHA.
    writes: [alpha.txt]
    done: npm run test
  - id: m
    role: integrate
    dependsOn: [s, a]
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
    const root = await gitRepo('guildhall-ws-iso-');
    const ws = createGitWorkspace({ root, runId: 't1' });
    const handleA = await ws.acquire('a');
    writeFileSync(join(handleA.root, 'alpha.txt'), 'ALPHA', 'utf8');
    expect(existsSync(join(root, 'alpha.txt'))).toBe(false);
    expect(readFileSync(join(handleA.root, 'alpha.txt'), 'utf8')).toBe('ALPHA');

    await ws.commitNodeWorktree('a');
    expect(await branchExists(root, 'guild/t1/a')).toBe(true);
    const shown = await runGit(root, ['show', 'guild/t1/a:alpha.txt']);
    expect(shown.stdout).toBe('ALPHA');

    await ws.release('a');
    expect(existsSync(handleA.root)).toBe(false);
    expect(await branchExists(root, 'guild/t1/a')).toBe(true);
    expect(ws.branchNames()).toContain('guild/t1/a');
  }, 120_000);

  it('merges branches into the result worktree in order', async () => {
    const root = await gitRepo('guildhall-ws-merge-');
    const ws = createGitWorkspace({ root, runId: 't2' });
    const a = await ws.acquire('a');
    const b = await ws.acquire('b');
    writeFileSync(join(a.root, 'alpha.txt'), 'ALPHA', 'utf8');
    writeFileSync(join(b.root, 'beta.txt'), 'BETA', 'utf8');
    await ws.commitNodeWorktree('a');
    await ws.commitNodeWorktree('b');

    const { conflicts } = await ws.mergeIntoResult([ws.branchFor('a'), ws.branchFor('b')]);
    expect(conflicts).toEqual([]);
    const resultDir = join(root, '.guild', 'worktrees', 't2', 'result');
    expect(readFileSync(join(resultDir, 'alpha.txt'), 'utf8')).toBe('ALPHA');
    expect(readFileSync(join(resultDir, 'beta.txt'), 'utf8')).toBe('BETA');
    expect(await branchExists(root, 'guild/t2/result')).toBe(true);
    // The user's tree is untouched until an explicit merge.
    expect(existsSync(join(root, 'alpha.txt'))).toBe(false);
  }, 120_000);

  it('aborts a conflicting merge and reports the paths, result untouched', async () => {
    const root = await gitRepo('guildhall-ws-conflict-');
    const ws = createGitWorkspace({ root, runId: 't3' });
    const a = await ws.acquire('a');
    const b = await ws.acquire('b');
    writeFileSync(join(a.root, 'shared.txt'), 'A\n', 'utf8');
    writeFileSync(join(b.root, 'shared.txt'), 'B\n', 'utf8');
    await ws.commitNodeWorktree('a');
    await ws.commitNodeWorktree('b');

    const { conflicts } = await ws.mergeIntoResult([ws.branchFor('a'), ws.branchFor('b')]);
    expect(conflicts).toContain('shared.txt');
    const resultDir = join(root, '.guild', 'worktrees', 't3', 'result');
    expect(readFileSync(join(resultDir, 'shared.txt'), 'utf8').trim()).toBe('base');
    const status = await runGit(resultDir, ['status', '--porcelain']);
    expect(status.stdout).not.toContain('UU');
  }, 120_000);

  it('runGit resolves asynchronously with spawnSync-identical semantics', async () => {
    const root = await gitRepo('guildhall-ws-rungit-');
    // Same argv, utf8-decoded output, `status ?? 1` as the old sync helper.
    const inside = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
    expect(inside.status).toBe(0);
    expect(inside.stdout.trim()).toBe('true');
    const bad = await runGit(root, ['rev-parse', '--verify', 'refs/heads/nope']);
    expect(bad.status).not.toBe(0);
    // Spawn failure (missing cwd) resolves status 1 with the error as
    // stderr, never rejects — the old spawnSync error shape.
    const missing = await runGit(join(root, 'does-not-exist'), ['status']);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain('ENOENT');
    // The synchronous startup probes the plugin relies on still answer.
    expect(isGitRepository(root)).toBe(true);
    expect(hasHead(root)).toBe(true);
    const plain = mkdtempSync(join(tmpdir(), 'guildhall-ws-plain-'));
    expect(isGitRepository(plain)).toBe(false);
    expect(hasHead(plain)).toBe(false);
  }, 120_000);

  it('compute merge order topologically', () => {
    const plan = parsePlanFile(PLAN);
    expect(mergeBranchOrder(plan, 'm')).toEqual(['a', 'b']);
  });

  it('excludes read-only scout ancestors from merge order but merges writing ancestors behind them', () => {
    const plan = parsePlanFile(PLAN_SCOUT_ANCESTOR);
    expect(mergeBranchOrder(plan, 'm')).toEqual(['u', 'a']);
  });

  it('throws naming a missing writing branch instead of silently returning no conflicts', async () => {
    const root = await gitRepo('guildhall-ws-missing-');
    const ws = createGitWorkspace({ root, runId: 't4' });
    const a = await ws.acquire('a');
    writeFileSync(join(a.root, 'alpha.txt'), 'ALPHA', 'utf8');
    await ws.commitNodeWorktree('a');

    await expect(ws.mergeIntoResult([ws.branchFor('a'), 'guild/t4/missing'])).rejects.toThrow(/guild\/t4\/missing/);
    const resultDir = join(root, '.guild', 'worktrees', 't4', 'result');
    // Atomic: the earlier successful merge in the same call is rolled back.
    expect(existsSync(join(resultDir, 'alpha.txt'))).toBe(false);
    expect(readFileSync(join(resultDir, 'shared.txt'), 'utf8').trim()).toBe('base');
  }, 120_000);
});

describe('isolated adapter flow (issue #12)', () => {
  async function fixture(
    planText: string,
    // Probe-aware (backlog #6): baseline probe (probe.log) fails, report gate passes.
    runCommand: (command: string, outputPath: string) => Promise<number> = async (_command, outputPath) =>
      outputPath.endsWith('probe.log') ? 1 : 0,
  ) {
    const root = await gitRepo('guildhall-ws-e2e-');
    const planPath = join(root, '.guild', 'plans', 'current.md');
    mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
    writeFileSync(planPath, planText, 'utf8');
    const runDir = join(root, '.guild', 'runs', 'current');
    const deps: GuildToolDeps = {
      workspaceRoot: root,
      runId: 'current',
      runDir,
      planPath,
      sandboxed: true,
      isolated: true,
      workspaceFor: (id: string) => createGitWorkspace({ root, runId: id }),
      runCommand,
      env: process.env,
    };
    const state = createToolsState(deps);
    const tools = createGuildTools(deps, state);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const graph = byName.get('guild_graph')!;
    const report = byName.get('guild_report')!;
    const fold = () => LedgerStore.open({ dir: runDir, runId: 'current' }).fold();
    return { root, runDir, graph, report, fold, deps, state };
  }

  const call = (tool: GuildTool, input: Record<string, unknown>, sessionID: string) =>
    tool.execute(input, { sessionID });

  it('runs parallel constructs in worktrees and merges at the integrate brief', async () => {
    const { root, runDir, graph, report, fold, deps, state: toolsState } = await fixture(PLAN);
    const totals = new Map([
      ['ses_a', 700],
      ['ses_b', 800],
      ['ses_m', 900],
    ]);
    deps.tokensForSession = async (sessionID) => totals.get(sessionID);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    const next1 = (await call(graph, { action: 'next' }, 'gm')).output;
    expect(next1).toContain('ready: a, b');

    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    expect(existsSync(wt('a'))).toBe(true);
    writeFileSync(join(wt('a'), 'alpha.txt'), 'ALPHA', 'utf8');
    await call(report, { nodeId: 'a', status: 'done', summary: 'alpha made' }, 'ses_a');
    // Per-report eviction: node a settled done, so its session's last-seen
    // total is dropped even though the run is still live.
    expect(toolsState.lastSeenTokens.has('ses_a')).toBe(false);

    await call(graph, { action: 'brief', nodeId: 'b' }, 'gm');
    writeFileSync(join(wt('b'), 'beta.txt'), 'BETA', 'utf8');
    await call(report, { nodeId: 'b', status: 'done', summary: 'beta made' }, 'ses_b');

    expect(fold().nodes['a']!.state.state).toBe('done');
    expect(fold().nodes['b']!.state.state).toBe('done');
    expect(await branchExists(root, 'guild/current/a')).toBe(true);
    expect(await branchExists(root, 'guild/current/b')).toBe(true);

    const next2 = (await call(graph, { action: 'next' }, 'gm')).output;
    expect(next2).toContain('ready: m');
    await call(graph, { action: 'brief', nodeId: 'm' }, 'gm');
    // Mid-run the per-run caches are populated; they must be gone at finish.
    expect(toolsState.workspaces.has(runDir)).toBe(true);
    expect(toolsState.resultBranches.get(runDir)).toBe('guild/current/result');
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
    expect(await branchExists(root, 'guild/current/result')).toBe(true);
    expect(existsSync(join(root, 'alpha.txt'))).toBe(false);
    expect(existsSync(join(root, 'beta.txt'))).toBe(false);

    // Released-run state is gone: workspace provider, result branch, node
    // roots, and every bound session's last-seen token total.
    expect(toolsState.workspaces.has(runDir)).toBe(false);
    expect(toolsState.resultBranches.has(runDir)).toBe(false);
    expect([...toolsState.nodeRoots.keys()].filter((key) => key.startsWith(`${runDir}:`))).toEqual([]);
    expect(toolsState.lastSeenTokens.size).toBe(0);
  }, 120_000);

  it('fails the integrate node with the conflicting paths on merge conflict', async () => {
    const { root, runDir, graph, report, fold } = await fixture(PLAN_CONFLICT);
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

  it('merges construct ancestors of a scout ancestor into the result at the integrate brief', async () => {
    const { root, graph, report } = await fixture(PLAN_SCOUT_ANCESTOR);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'u' }, 'gm');
    writeFileSync(join(wt('u'), 'under.txt'), 'UNDER', 'utf8');
    await call(report, { nodeId: 'u', status: 'done', summary: 'under made' }, 'ses_u');

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 's' }, 'gm');
    // Scouts never acquire a worktree, so no guild/current/s branch exists.
    expect(existsSync(wt('s'))).toBe(false);
    await call(report, { nodeId: 's', status: 'done', summary: 'surveyed' }, 'ses_s');
    expect(await branchExists(root, 'guild/current/s')).toBe(false);
    // Scout reports park in verifying for independent review before settling.
    const reviewed = await call(
      graph,
      { action: 'review', nodeId: 's', verdict: 'approve', summary: 'reviewed' },
      'arbiter',
    );
    expect(reviewed.output).toContain('review approved');

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    writeFileSync(join(wt('a'), 'alpha.txt'), 'ALPHA', 'utf8');
    await call(report, { nodeId: 'a', status: 'done', summary: 'alpha made' }, 'ses_a');

    await call(graph, { action: 'next' }, 'gm');
    const briefOut = (await call(graph, { action: 'brief', nodeId: 'm' }, 'gm')).output;
    expect(briefOut).toContain('Integrated result');
    expect(readFileSync(join(wt('result'), 'under.txt'), 'utf8')).toBe('UNDER');
    expect(readFileSync(join(wt('result'), 'alpha.txt'), 'utf8')).toBe('ALPHA');
  }, 120_000);

  it('fails the integrate node in the ledger, naming the branch, when a writing ancestor branch is missing', async () => {
    const { root, runDir, graph, report, fold } = await fixture(PLAN);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    writeFileSync(join(wt('a'), 'alpha.txt'), 'ALPHA', 'utf8');
    await call(report, { nodeId: 'a', status: 'done', summary: 'a' }, 'ses_a');
    await call(graph, { action: 'brief', nodeId: 'b' }, 'gm');
    writeFileSync(join(wt('b'), 'beta.txt'), 'BETA', 'utf8');
    await call(report, { nodeId: 'b', status: 'done', summary: 'b' }, 'ses_b');

    // Simulate the lost writing-ancestor branch the silent-drop bug masked.
    expect((await runGit(root, ['worktree', 'remove', '--force', wt('a')])).status).toBe(0);
    expect((await runGit(root, ['branch', '-D', 'guild/current/a'])).status).toBe(0);

    await call(graph, { action: 'next' }, 'gm');
    const briefOut = (await call(graph, { action: 'brief', nodeId: 'm' }, 'gm')).output;
    expect(briefOut).toContain('guild/current/a');
    expect(existsSync(join(wt('result'), 'beta.txt'))).toBe(false);

    const state = fold();
    expect(state.nodes['m']!.state.state).toBe('failed');
    const events = LedgerStore.open({ dir: runDir, runId: 'current' }).readAll();
    const note = events.find(
      (e) => e.type === 'note_added' && JSON.stringify(e.payload).includes('guild/current/a'),
    );
    expect(note).toBeDefined();
  }, 120_000);

  it('salvage-commits uncommitted worktree changes when the gate fails the node', async () => {
    const { root, graph, report, fold } = await fixture(PLAN, async () => 1);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    writeFileSync(join(wt('a'), 'alpha.txt'), 'ALPHA', 'utf8');
    await call(report, { nodeId: 'a', status: 'done', summary: 'alpha made' }, 'ses_a');

    expect(fold().nodes['a']!.state.state).toBe('failed');
    const shown = await runGit(root, ['show', 'guild/current/a:alpha.txt']);
    expect(shown.status).toBe(0);
    expect(shown.stdout).toBe('ALPHA');
    const subject = (await runGit(root, ['log', '-1', '--format=%s', 'guild/current/a'])).stdout.trim();
    expect(subject).toContain('salvage');
    expect(subject).toBe('guildhall(current): node a (salvage: uncommitted work preserved on failure)');
  }, 120_000);

  it('adds no salvage commit when a failed node left its worktree clean', async () => {
    const { root, graph, report, fold } = await fixture(PLAN, async () => 1);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    expect(existsSync(wt('a'))).toBe(true);
    await call(report, { nodeId: 'a', status: 'done', summary: 'nothing made' }, 'ses_a');

    expect(fold().nodes['a']!.state.state).toBe('failed');
    const branchHead = (await runGit(root, ['rev-parse', 'guild/current/a'])).stdout.trim();
    const baseHead = (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(branchHead).toBe(baseHead);
    const subject = (await runGit(root, ['log', '-1', '--format=%s', 'guild/current/a'])).stdout.trim();
    expect(subject).not.toContain('salvage');
  }, 120_000);

  it('salvage-commits uncommitted worktree changes when review rejects the node', async () => {
    const { root, graph, report, fold } = await fixture(PLAN_HIGH_RISK);
    const wt = (key: string) => join(root, '.guild', 'worktrees', 'current', key);

    await call(graph, { action: 'next' }, 'gm');
    await call(graph, { action: 'brief', nodeId: 'a' }, 'gm');
    writeFileSync(join(wt('a'), 'alpha.txt'), 'ALPHA', 'utf8');
    const reported = await call(report, { nodeId: 'a', status: 'done', summary: 'alpha made' }, 'ses_a');
    expect(reported.output).toContain('flagged for independent review');
    expect(fold().nodes['a']!.state.state).toBe('verifying');
    // No commit yet: review-flagged work lands on the branch at approval.
    expect((await runGit(root, ['show', 'guild/current/a:alpha.txt'])).status).not.toBe(0);

    const reviewed = await call(
      graph,
      { action: 'review', nodeId: 'a', verdict: 'reject', summary: 'not good enough' },
      'arbiter',
    );
    expect(reviewed.output).toContain('review rejected');

    expect(fold().nodes['a']!.state.state).toBe('failed');
    const shown = await runGit(root, ['show', 'guild/current/a:alpha.txt']);
    expect(shown.status).toBe(0);
    expect(shown.stdout).toBe('ALPHA');
    const subject = (await runGit(root, ['log', '-1', '--format=%s', 'guild/current/a'])).stdout.trim();
    expect(subject).toBe('guildhall(current): node a (salvage: uncommitted work preserved on failure)');
  }, 120_000);
});
