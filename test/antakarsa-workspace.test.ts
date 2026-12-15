import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createAntakarsaWorkspace,
  detectAntakarsa,
  type AntakarsaProbe,
  type AntakarsaRunner,
} from '../src/adapter/antakarsa-workspace.ts';
import { createGuildTools, createToolsState, type GuildToolDeps } from '../src/adapter/tools.ts';
import { createGitWorkspace, runGit } from '../src/adapter/workspace.ts';
import { resolveGuildhallConfig } from '../src/core/config.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

/** A throwaway git repo with one committed base file (workspace.test.ts fixture). */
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

interface FakeCall {
  file: string;
  args: readonly string[];
  cwd: string;
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/**
 * Fake Antakarsa CLI runner: mimics `create-task --mode attach --json`
 * (allocate `ak/<slug>` + `worktree-<slug>` under `--worktree-root`, suffix
 * `-2`.. on collision, run the real `git worktree add`) so commit/merge/release
 * assertions use real git. Records every call for argv assertions. No live
 * Antakarsa server is involved.
 */
function fakeRunner(calls: FakeCall[], binary = 'antakarsa'): AntakarsaRunner {
  return async (file, args, cwd) => {
    calls.push({ file, args, cwd });
    if (file !== binary || args[0] !== 'create-task') {
      return { status: 1, stdout: '', stderr: `fake runner: unexpected ${file} ${args.join(' ')}` };
    }
    const repo = flagValue(args, '--repo');
    const name = flagValue(args, '--name');
    const worktreeRoot = flagValue(args, '--worktree-root');
    if (!repo || !name || !worktreeRoot) {
      return { status: 1, stdout: '', stderr: 'fake runner: missing --repo/--name/--worktree-root' };
    }
    // Antakarsa's Slug() folds a (pre-slugged here) name unchanged.
    const slug = name.toLowerCase();
    for (let i = 1; i <= 1000; i += 1) {
      const candidate = i === 1 ? slug : `${slug}-${i}`;
      const dir = join(worktreeRoot, `worktree-${candidate}`);
      const branch = `ak/${candidate}`;
      if (existsSync(dir)) continue;
      if (await branchExists(repo, branch)) continue;
      mkdirSync(worktreeRoot, { recursive: true });
      const added = await runGit(repo, ['worktree', 'add', '-b', branch, dir, 'HEAD']);
      if (added.status !== 0) return { status: added.status, stdout: added.stdout, stderr: added.stderr };
      return {
        status: 0,
        stdout: JSON.stringify({
          task_id: `t_fake_${candidate}`,
          worktree_path: dir,
          branch,
          repo_root: repo,
          mode: 'attach',
          status: 'attached',
        }),
        stderr: '',
      };
    }
    return { status: 1, stdout: '', stderr: 'fake runner: no free name' };
  };
}

const okProbe: AntakarsaProbe = async (_file, args) => {
  if (args[0] === '--version') {
    return {
      status: 0,
      stdout: JSON.stringify({ binary_version: '1.2.3', contract_version: '7' }),
      stderr: '',
    };
  }
  if (args[0] === 'create-task') {
    return { status: 0, stdout: 'Usage of create-task:\n  -mode string\n  -worktree-root string', stderr: '' };
  }
  return { status: 1, stdout: '', stderr: 'unexpected probe args' };
};

/** The GUI sibling binary: --version works, but create-task is refused. */
const mcpOnlyProbe: AntakarsaProbe = async (_file, args) => {
  if (args[0] === '--version') return { status: 0, stdout: 'antakarsa-mcp 1.2.3', stderr: '' };
  return { status: 2, stdout: '', stderr: 'usage: antakarsa-mcp [mcp|events|list-tasks|--version] [flags]' };
};

describe('detectAntakarsa', () => {
  it('probes --version --json and requires create-task support', async () => {
    const detection = await detectAntakarsa({ probe: okProbe });
    expect(detection?.binary).toBe('antakarsa');
    expect(detection?.version).toBe('1.2.3');
  });

  it('is undefined when the version probe fails (binary absent/broken)', async () => {
    const probe: AntakarsaProbe = async () => ({ status: null, stdout: '', stderr: 'ENOENT' });
    expect(await detectAntakarsa({ probe })).toBeUndefined();
  });

  it('is undefined for a binary that refuses create-task (e.g. antakarsa-mcp)', async () => {
    expect(await detectAntakarsa({ probe: mcpOnlyProbe })).toBeUndefined();
  });
});

describe('AntakarsaWorkspace provider', () => {
  it('acquires via create-task attach, records the ak/* branch, commits excluding .ak/, releases keeping the branch', async () => {
    const root = await gitRepo('guildhall-ak-iso-');
    const calls: FakeCall[] = [];
    const ws = createAntakarsaWorkspace({ root, runId: 't1', runner: fakeRunner(calls) });

    // Deterministic guess before acquire.
    expect(ws.branchFor('a')).toBe('ak/guild-t1-a');
    expect(ws.resultBranch()).toBe('guild/t1/result');

    const handle = await ws.acquire('a');
    expect(handle.root).toBe(join(root, '.guild', 'worktrees', 't1', 'worktree-guild-t1-a'));
    writeFileSync(join(handle.root, 'alpha.txt'), 'ALPHA', 'utf8');
    expect(existsSync(join(root, 'alpha.txt'))).toBe(false);
    // A nested .ak DB must never be staged onto the node branch.
    mkdirSync(join(handle.root, '.ak'), { recursive: true });
    writeFileSync(join(handle.root, '.ak', 'antakarsa.db'), 'not-committed', 'utf8');

    await ws.commitNodeWorktree('a');
    expect(await branchExists(root, 'ak/guild-t1-a')).toBe(true);
    expect((await runGit(root, ['show', 'ak/guild-t1-a:alpha.txt'])).stdout).toBe('ALPHA');
    const tree = (await runGit(root, ['ls-tree', '-r', '--name-only', 'ak/guild-t1-a'])).stdout;
    expect(tree).not.toContain('.ak/');

    // argv: attach only, --json, worktree root under .guild/worktrees/<runId>, slug task name.
    const createCalls = calls.filter((c) => c.args[0] === 'create-task');
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]!.file).toBe('antakarsa');
    expect(createCalls[0]!.args).toContain('--json');
    expect(flagValue(createCalls[0]!.args, '--mode')).toBe('attach');
    expect(flagValue(createCalls[0]!.args, '--name')).toBe('guild-t1-a');
    expect(flagValue(createCalls[0]!.args, '--worktree-root')).toBe(join(root, '.guild', 'worktrees', 't1'));
    expect(flagValue(createCalls[0]!.args, '--repo')).toBe(root);
    expect(calls.some((c) => c.args.includes('launch'))).toBe(false);
    expect(calls.some((c) => c.args[0] === 'kill-task')).toBe(false);

    await ws.release('a');
    expect(existsSync(handle.root)).toBe(false);
    // Branches are never deleted; the recorded ak/* name survives release.
    expect(await branchExists(root, 'ak/guild-t1-a')).toBe(true);
    expect(ws.branchFor('a')).toBe('ak/guild-t1-a');
    expect(ws.branchNames()).toContain('ak/guild-t1-a');
    expect(calls.some((c) => c.args[0] === 'kill-task')).toBe(false);
  }, 120_000);

  it('records the collision-suffixed branch returned by create-task', async () => {
    const root = await gitRepo('guildhall-ak-collide-');
    const calls: FakeCall[] = [];
    const runner = fakeRunner(calls);
    const first = createAntakarsaWorkspace({ root, runId: 't2', runner });
    await first.acquire('a');
    expect(first.branchFor('a')).toBe('ak/guild-t2-a');

    // A second provider (e.g. after a restart) collides and Antakarsa suffixes.
    const second = createAntakarsaWorkspace({ root, runId: 't2', runner });
    expect(second.branchFor('a')).toBe('ak/guild-t2-a'); // guess pre-acquire
    await second.acquire('a');
    expect(second.branchFor('a')).toBe('ak/guild-t2-a-2');
    expect(second.branchNames()).toContain('ak/guild-t2-a-2');
  }, 120_000);

  it('merges recorded ak/* branches into the plain-git guild/<run>/result worktree', async () => {
    const root = await gitRepo('guildhall-ak-merge-');
    const calls: FakeCall[] = [];
    const ws = createAntakarsaWorkspace({ root, runId: 't3', runner: fakeRunner(calls) });
    const a = await ws.acquire('a');
    const b = await ws.acquire('b');
    writeFileSync(join(a.root, 'alpha.txt'), 'ALPHA', 'utf8');
    writeFileSync(join(b.root, 'beta.txt'), 'BETA', 'utf8');
    await ws.commitNodeWorktree('a');
    await ws.commitNodeWorktree('b');

    const { conflicts } = await ws.mergeIntoResult([ws.branchFor('a'), ws.branchFor('b')]);
    expect(conflicts).toEqual([]);
    const resultDir = join(root, '.guild', 'worktrees', 't3', 'result');
    // Basename 'result' is the salvage keying invariant (tools.ts).
    expect(resultDir.endsWith('result')).toBe(true);
    expect(readFileSync(join(resultDir, 'alpha.txt'), 'utf8')).toBe('ALPHA');
    expect(readFileSync(join(resultDir, 'beta.txt'), 'utf8')).toBe('BETA');
    expect(await branchExists(root, 'guild/t3/result')).toBe(true);
    expect(ws.branchNames()).toEqual(
      expect.arrayContaining(['ak/guild-t3-a', 'ak/guild-t3-b', 'guild/t3/result']),
    );
    expect(existsSync(join(root, 'alpha.txt'))).toBe(false);
  }, 120_000);

  it('aborts a conflicting merge, reports paths, and rolls back (atomic per call)', async () => {
    const root = await gitRepo('guildhall-ak-conflict-');
    const calls: FakeCall[] = [];
    const ws = createAntakarsaWorkspace({ root, runId: 't4', runner: fakeRunner(calls) });
    const a = await ws.acquire('a');
    const b = await ws.acquire('b');
    writeFileSync(join(a.root, 'shared.txt'), 'A\n', 'utf8');
    writeFileSync(join(b.root, 'shared.txt'), 'B\n', 'utf8');
    await ws.commitNodeWorktree('a');
    await ws.commitNodeWorktree('b');

    const { conflicts } = await ws.mergeIntoResult([ws.branchFor('a'), ws.branchFor('b')]);
    expect(conflicts).toContain('shared.txt');
    const resultDir = join(root, '.guild', 'worktrees', 't4', 'result');
    expect(readFileSync(join(resultDir, 'shared.txt'), 'utf8').trim()).toBe('base');
    expect((await runGit(resultDir, ['status', '--porcelain'])).stdout).not.toContain('UU');
  }, 120_000);

  it('throws naming a missing branch and rolls back earlier merges in the same call', async () => {
    const root = await gitRepo('guildhall-ak-missing-');
    const calls: FakeCall[] = [];
    const ws = createAntakarsaWorkspace({ root, runId: 't5', runner: fakeRunner(calls) });
    const a = await ws.acquire('a');
    writeFileSync(join(a.root, 'alpha.txt'), 'ALPHA', 'utf8');
    await ws.commitNodeWorktree('a');

    await expect(ws.mergeIntoResult([ws.branchFor('a'), 'ak/guild-t5-missing'])).rejects.toThrow(
      /ak\/guild-t5-missing/,
    );
    const resultDir = join(root, '.guild', 'worktrees', 't5', 'result');
    expect(existsSync(join(resultDir, 'alpha.txt'))).toBe(false);
    expect(readFileSync(join(resultDir, 'shared.txt'), 'utf8').trim()).toBe('base');
  }, 120_000);

  it('acquireResult returns the plain-git result worktree under .guild/worktrees/<runId>/result', async () => {
    const root = await gitRepo('guildhall-ak-result-');
    const calls: FakeCall[] = [];
    const ws = createAntakarsaWorkspace({ root, runId: 't6', runner: fakeRunner(calls) });
    const result = await ws.acquireResult();
    expect(result.root).toBe(join(root, '.guild', 'worktrees', 't6', 'result'));
    // Result creation is plain git: Antakarsa is never invoked for it.
    expect(calls).toEqual([]);
    await ws.releaseAll();
    expect(existsSync(result.root)).toBe(false);
    expect(await branchExists(root, 'guild/t6/result')).toBe(true);
  }, 120_000);
});

describe('antakarsa degradation seeding + fallback (tools)', () => {
  const PLAN = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Create ALPHA.
    writes: [alpha.txt]
    done: npm run test
\`\`\`
`;

  it('records antakarsa_workspace_unavailable at seed while the plain-git fallback stays isolated', async () => {
    const root = await gitRepo('guildhall-ak-degrade-');
    const planPath = join(root, '.guild', 'plans', 'current.md');
    mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
    writeFileSync(planPath, PLAN, 'utf8');
    const runDir = join(root, '.guild', 'runs', 'current');
    const deps: GuildToolDeps = {
      workspaceRoot: root,
      runId: 'current',
      runDir,
      planPath,
      sandboxed: true,
      isolated: true,
      // Today's plain-git provider is the fallback the plugin injects.
      workspaceFor: (id: string) => createGitWorkspace({ root, runId: id }),
      antakarsaWorkspaceUnavailable: true,
      runCommand: async () => 0,
      env: process.env,
    };
    const tools = createGuildTools(deps, createToolsState(deps));
    const graph = tools.find((t) => t.name === 'guild_graph')!;
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    const run = LedgerStore.open({ dir: runDir, runId: 'current' }).fold();
    expect(run.degradations).toContain('antakarsa_workspace_unavailable');
    expect(run.degradations).not.toContain('no_workspace_isolation');
  }, 120_000);
});

describe('config: integrations.workspace accepts antakarsa', () => {
  it('resolves the free-string workspace value unchanged (no schema/core change)', () => {
    const { config } = resolveGuildhallConfig([
      { source: 'project.jsonc', text: '{ "integrations": { "workspace": "antakarsa" } }' },
    ]);
    expect(config.integrations.workspace).toBe('antakarsa');
  });
});
