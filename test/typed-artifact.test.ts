import './fixture-home.ts';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGuildTools, type GuildToolDeps } from '../src/adapter/tools.ts';
import { createGitWorkspace, runGit, type GitWorkspace } from '../src/adapter/workspace.ts';
import { gateCounts } from '../src/core/gate-report.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

const PLAN = `# Typed artifact plan

\`\`\`guild-graph
nodes:
  - id: b
    role: construct
    goal: Build it.
    writes: [src/**]
    done: npm run test
    maxAttempts: 1
\`\`\`
`;

function fixture(rootPrefix = 'guildhall-typed-artifact-') {
  const root = mkdtempSync(join(tmpdir(), rootPrefix));
  const planPath = join(root, 'plan.md');
  writeFileSync(planPath, PLAN, 'utf8');
  const runDir = join(root, '.guild', 'runs', 'test-run');
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'test-run',
    runDir,
    planPath,
    now: () => 1_700_000_000_000,
    sandboxed: true,
    runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
    changedPaths: async () => ['src/x.ts'],
    env: {},
  };
  return { root, deps, runDir };
}

async function runSingleNode(deps: GuildToolDeps): Promise<void> {
  const tools = createGuildTools(deps);
  const graph = tools.find((t) => t.name === 'guild_graph')!;
  const report = tools.find((t) => t.name === 'guild_report')!;
  await graph.execute({ action: 'next' }, { sessionID: 'gm' });
  await graph.execute({ action: 'brief', nodeId: 'b' }, { sessionID: 'gm' });
  const out = await report.execute({ nodeId: 'b', status: 'done', summary: 'built' }, { sessionID: 'w1' });
  expect(out.output).toContain('done');
}

interface Summary {
  schemaVersion?: number;
  artifactId?: string;
  epoch?: number;
  headSha?: string | null;
  runId: string;
  finishedAt: string;
  quest: boolean;
  nodes: Record<string, { state: string; attempts: number; tokens: number; reason?: string }>;
  tokens: number;
  degradations: string[];
  resultBranch: string | null;
  branches: string[];
  pullRequest?: string;
  gates: {
    counts: { 'static-analysis': number; verification: number; script: number; unknown: number; total: number };
    perNode: Record<string, { exitCode: number; tampered: boolean; layer: string; evidencePath?: string }>;
  };
}

describe('typed artifact end to end (backlog #2)', () => {
  it('writes a v1 summary.json at the legacy location with additive identity, gates and run_finished stamp', async () => {
    const { deps, runDir } = fixture();
    await runSingleNode(deps);

    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as Summary;
    expect(summary.schemaVersion).toBe(1);
    expect(summary.epoch).toBe(0);
    expect(summary.headSha).toBeNull();
    expect(summary.artifactId).toBe(`test-run@e0#nohead#${summary.finishedAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}`);
    expect(summary.artifactId).toMatch(/^test-run@e0#nohead#\d{8}T\d{6}Z$/);
    // Legacy fields keep their exact names/shapes for existing consumers.
    expect(summary.runId).toBe('test-run');
    expect(summary.quest).toBe(false);
    expect(summary.nodes).toEqual({ b: { state: 'done', attempts: 1, tokens: 0 } });
    expect(summary.tokens).toBe(0);
    expect(summary.resultBranch).toBeNull();
    expect(summary.branches).toEqual([]);
    expect('pullRequest' in summary).toBe(false);

    const events = LedgerStore.open({ dir: runDir, runId: 'test-run', now: () => 0 }).readAll();
    expect(summary.gates.counts).toEqual(gateCounts([{ name: 'test-run', events }]));
    expect(summary.gates.counts.script).toBe(1);
    expect(summary.gates.perNode.b?.exitCode).toBe(0);
    expect(summary.gates.perNode.b?.tampered).toBe(false);
    expect(summary.gates.perNode.b?.layer).toBe('script');

    const finished = events.filter((e) => e.type === 'run_finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]!.payload).toEqual(
      expect.objectContaining({
        schemaVersion: 1,
        artifactId: summary.artifactId,
        headSha: null,
      }),
    );
  });

  it('captures the workspace HEAD sha in a git repo without a workspace provider', async () => {
    const { root, deps, runDir } = fixture('guildhall-typed-artifact-git-');
    expect((await runGit(root, ['init', '-q'])).status).toBe(0);
    await runGit(root, ['config', 'user.email', 'test@example.com']);
    await runGit(root, ['config', 'user.name', 'Guildhall Test']);
    writeFileSync(join(root, 'base.txt'), 'base\n', 'utf8');
    await runGit(root, ['add', '-A']);
    expect((await runGit(root, ['commit', '-q', '-m', 'base'])).status).toBe(0);
    const head = (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim();

    await runSingleNode(deps);
    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as Summary;
    expect(summary.headSha).toBe(head);
    expect(summary.artifactId).toContain(`#${head.slice(0, 7)}#`);
  }, 120_000);

  it('records a no_head_sha degradation when a git workspace provider cannot resolve a sha', async () => {
    const { root, deps, runDir } = fixture();
    const fake: GitWorkspace = {
      isolated: true,
      branchFor: (nodeId) => `guild/test-run/${nodeId}`,
      resultBranch: () => 'guild/test-run/result',
      branchNames: () => [],
      headSha: async () => null,
      async acquire() {
        return { root };
      },
      async acquireResult() {
        return { root };
      },
      async commitNodeWorktree() {},
      async mergeIntoResult() {
        return { conflicts: [] };
      },
      async release() {},
      async releaseAll() {},
    };
    deps.workspaceFor = () => fake;
    deps.isolated = true;
    await runSingleNode(deps);

    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as Summary;
    expect(summary.headSha).toBeNull();
    expect(summary.degradations).toContain('no_head_sha');
    const events = LedgerStore.open({ dir: runDir, runId: 'test-run', now: () => 0 }).readAll();
    expect(
      events.filter((e) => e.type === 'degradation').map((e) => (e.payload as { kind: string }).kind),
    ).toContain('no_head_sha');
  });

  it('resolves headSha through GitWorkspace for a branch, falling back to HEAD, and null outside git', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-headsha-'));
    const ws = createGitWorkspace({ root, runId: 'hs' });
    expect(await ws.headSha!()).toBeNull();
    expect(await ws.headSha!('guild/hs/result')).toBeNull();

    expect((await runGit(root, ['init', '-q'])).status).toBe(0);
    await runGit(root, ['config', 'user.email', 'test@example.com']);
    await runGit(root, ['config', 'user.name', 'Guildhall Test']);
    writeFileSync(join(root, 'base.txt'), 'base\n', 'utf8');
    await runGit(root, ['add', '-A']);
    expect((await runGit(root, ['commit', '-q', '-m', 'base'])).status).toBe(0);
    const head = (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim();
    // Missing branch falls back to the workspace HEAD; no branch is HEAD itself.
    expect(await ws.headSha!()).toBe(head);
    expect(await ws.headSha!('guild/hs/result')).toBe(head);
  }, 120_000);
});
