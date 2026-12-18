/**
 * Auto workspace preference: `integrations.workspace: "auto"` (the default)
 * prefers the Antakarsa provider when its CLI probe passes and silently keeps
 * plain git otherwise; only an explicit `antakarsa` reports unavailable.
 *
 * Seam: this suite mocks the antakarsa-workspace module's `detectAntakarsa`
 * to delegate to the real function with an injected probe (an injected probe
 * bypasses the module's per-process detection cache, so a case can never leak
 * its outcome into another), and stubs `createAntakarsaWorkspace` so provider
 * selection is observable through branch naming without ever spawning the
 * real CLI. Everything else is the real plugin wiring.
 */
import './fixture-home.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import type { AntakarsaProbe } from '../src/adapter/antakarsa-workspace.ts';
import type { GuildTool } from '../src/adapter/tools.ts';
import { runGit } from '../src/adapter/workspace.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

const mockState = vi.hoisted(() => ({
  detected: false,
  probeCalls: 0,
  workspaceRuns: [] as string[],
}));

vi.mock('../src/adapter/antakarsa-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/adapter/antakarsa-workspace.ts')>();
  const probe: AntakarsaProbe = async (_file, args) => {
    if (!mockState.detected) return { status: 1, stdout: '', stderr: 'antakarsa: not found' };
    if (args[0] === '--version') {
      return { status: 0, stdout: JSON.stringify({ binary_version: '9.9.9' }), stderr: '' };
    }
    if (args[0] === 'create-task') {
      return { status: 0, stdout: 'Usage of create-task:\n  -mode string', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected probe args' };
  };
  return {
    ...actual,
    detectAntakarsa: (options: { probe?: AntakarsaProbe; binary?: string } = {}) => {
      mockState.probeCalls += 1;
      // Always injected: the real per-process cache is neither read nor
      // written, so one case's detection cannot leak into another.
      return actual.detectAntakarsa({ ...options, probe });
    },
    createAntakarsaWorkspace: (options: { root: string; runId: string }) => {
      mockState.workspaceRuns.push(options.runId);
      return {
        isolated: true,
        branchFor: (nodeId: string) => `ak/stub-${options.runId}-${nodeId}`,
        resultBranch: () => `guild/${options.runId}/result`,
        branchNames: () => [] as string[],
        acquire: async () => ({ root: options.root }),
        acquireResult: async () => ({ root: options.root }),
        commitNodeWorktree: async () => undefined,
        mergeIntoResult: async () => ({ conflicts: [] as string[] }),
        release: async () => undefined,
        releaseAll: async () => undefined,
      };
    },
  };
});

const PLAN = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Create ALPHA.
    writes: [alpha.txt]
    risk: high
\`\`\`
`;

const roots: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may still hold a handle briefly; the temp dir is disposable.
    }
  }
  mockState.detected = false;
  mockState.probeCalls = 0;
  mockState.workspaceRuns.length = 0;
});

/** A throwaway git repo with one commit (workspace.test.ts fixture). */
async function gitRepo(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-ak-auto-'));
  roots.push(root);
  expect((await runGit(root, ['init', '-q'])).status).toBe(0);
  await runGit(root, ['config', 'user.email', 'test@example.com']);
  await runGit(root, ['config', 'user.name', 'Guildhall Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n', 'utf8');
  await runGit(root, ['add', '-A']);
  expect((await runGit(root, ['commit', '-q', '-m', 'base'])).status).toBe(0);
  return root;
}

interface Selection {
  brief: string;
  degradations: readonly string[];
  warnings: string[];
  probeCalls: number;
  workspaceRuns: string[];
}

/**
 * Set up the real plugin in a git repo with the given config (workspace
 * omitted = the schema default `auto`), seed the run and brief node a, then
 * return the observables. `detected` drives the injected Antakarsa probe.
 */
async function selectWorkspace(options: {
  detected: boolean;
  workspace?: string;
}): Promise<Selection> {
  mockState.detected = options.detected;
  const root = await gitRepo();
  mkdirSync(join(root, '.opencode'), { recursive: true });
  const integrations =
    options.workspace === undefined
      ? '{ "sandbox": "off" }'
      : `{ "sandbox": "off", "workspace": ${JSON.stringify(options.workspace)} }`;
  writeFileSync(
    join(root, '.opencode', 'guildhall.jsonc'),
    `{ "integrations": ${integrations} }`,
    'utf8',
  );
  mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
  writeFileSync(join(root, '.guild', 'plans', 'current.md'), PLAN, 'utf8');

  const added: GuildTool[] = [];
  const context = {
    app: { version: '2.4.3' },
    options: { agentPollMs: 0 },
    location: { directory: root },
    agent: { transform: () => ({ dispose() {} }) },
    command: { transform: () => ({ dispose() {} }) },
    session: { hook: () => ({ dispose() {} }) },
    tool: {
      transform: (callback: (editor: { add(tool: unknown): void }) => void) => {
        callback({ add: (entry) => added.push(entry as GuildTool) });
      },
      hook: () => ({ dispose() {} }),
    },
    shell: { hook: () => ({ dispose() {} }) },
  };
  const warnings: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  try {
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);
    const graph = added.find((tool) => tool.name === 'guild_graph');
    expect(graph).toBeDefined();
    await graph!.execute({ action: 'next' }, { sessionID: 'gm' });
    const brief = (
      await graph!.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' })
    ).output;
    const run = LedgerStore.open({
      dir: join(root, '.guild', 'runs', 'current'),
      runId: 'current',
    }).fold();
    return {
      brief,
      degradations: run.degradations,
      warnings,
      probeCalls: mockState.probeCalls,
      workspaceRuns: [...mockState.workspaceRuns],
    };
  } finally {
    warn.mockRestore();
  }
}

describe('workspace auto preference', () => {
  it('auto + Antakarsa detected uses the Antakarsa workspace', async () => {
    const selection = await selectWorkspace({ workspace: 'auto', detected: true });
    expect(selection.brief).toContain('on branch ak/stub-current-a');
    expect(selection.workspaceRuns).toEqual(['current']);
    expect(selection.probeCalls).toBeGreaterThan(0);
  }, 120_000);

  it('unset workspace (defaults to auto) + Antakarsa detected: same preference', async () => {
    const selection = await selectWorkspace({ detected: true });
    expect(selection.brief).toContain('on branch ak/stub-current-a');
    expect(selection.workspaceRuns).toEqual(['current']);
  }, 120_000);

  it('auto + not detected keeps plain git with no unavailable degradation or warning', async () => {
    const selection = await selectWorkspace({ workspace: 'auto', detected: false });
    expect(selection.brief).toContain('on branch guild/current/a');
    expect(selection.workspaceRuns).toEqual([]);
    expect(selection.degradations).not.toContain('antakarsa_workspace_unavailable');
    expect(
      selection.warnings.some((warning) => warning.includes('antakarsa workspace unavailable')),
    ).toBe(false);
  }, 120_000);

  it('explicit antakarsa + not detected falls back to plain git with the degradation unchanged', async () => {
    const selection = await selectWorkspace({ workspace: 'antakarsa', detected: false });
    expect(selection.brief).toContain('on branch guild/current/a');
    expect(selection.workspaceRuns).toEqual([]);
    expect(selection.degradations).toContain('antakarsa_workspace_unavailable');
    expect(
      selection.warnings.some((warning) =>
        warning.includes('antakarsa CLI not found or create-task unsupported'),
      ),
    ).toBe(true);
  }, 120_000);

  it('explicit off probes nothing and keeps the shared tree', async () => {
    const selection = await selectWorkspace({ workspace: 'off', detected: true });
    expect(selection.probeCalls).toBe(0);
    expect(selection.workspaceRuns).toEqual([]);
    expect(selection.brief).not.toContain('## Worktree');
    expect(selection.degradations).not.toContain('antakarsa_workspace_unavailable');
  }, 120_000);
});
