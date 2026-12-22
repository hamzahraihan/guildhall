/**
 * Done-command enforcement at the host shell boundary (issue #8): the
 * plugin's tool hooks attribute shell calls to worker sessions, apply the
 * done policy, bound the timeout, scrub the environment, and store redacted
 * output under the node's artifacts. The `create.before` hook only sees
 * Guildhall's own trees (no session attribution there), so it bounds those.
 */
import './fixture-home.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import type { GuildTool } from '../src/adapter/tools.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

const PLAN = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Create alpha.txt.
    writes: [alpha.txt]
    done: npm run test
\`\`\`
`;

type HookFn = (event: never) => unknown;

async function setupHost(options: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-shell-'));
  execFileSync('git', ['init'], { cwd: root });
  mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
  // Pin the sandbox off: detection is machine-dependent (agentbox may be
  // installed) and these tests exercise the null-sandbox done path.
  mkdirSync(join(root, '.opencode'), { recursive: true });
  writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{ "integrations": { "sandbox": "off" } }', 'utf8');
  writeFileSync(join(root, '.guild', 'plans', 'current.md'), PLAN, 'utf8');
  // Written before any brief, so it lands in the tamper baseline. It FAILS
  // first (backlog #6: a baseline pass withholds the brief); dispatchWorker
  // rewrites it to passing after the brief, before any report gate runs.
  // The path is already in the tamper baseline, so the rewrite is exempt.
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'exit 1' } }), 'utf8');
  const passTestScript = () =>
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e ""' } }), 'utf8');

  const toolHooks = new Map<string, HookFn>();
  // The real host runs every registration for a hook name; mocks keyed by
  // name alone would let a later hook shadow an earlier one.
  const sessionHookLists = new Map<string, HookFn[]>();
  const sessionHooks = {
    run: async (name: string, event: unknown) => {
      for (const callback of sessionHookLists.get(name) ?? []) await callback(event as never);
    },
    has: (name: string) => (sessionHookLists.get(name) ?? []).length > 0,
  };
  const shellHooks = new Map<string, HookFn>();
  const added = new Map<string, GuildTool>();
  async function* eventStream(): AsyncGenerator<unknown> {
    yield* [];
  }
  const context = {
    app: { version: '2.4.3' },
    options,
    location: { directory: root },
    agent: { transform: () => ({ dispose() {} }) },
    command: {
      transform: (callback: (editor: { add(entry: unknown): void }) => void) => {
        callback({ add: () => undefined });
        return { dispose() {} };
      },
    },
    session: {
      hook: (name: string, callback: HookFn) => {
        const list = sessionHookLists.get(name) ?? [];
        list.push(callback);
        sessionHookLists.set(name, list);
        return { dispose() {} };
      },
      prompt: async () => undefined,
    },
    tool: {
      transform: (callback: (editor: { add(entry: GuildTool): void }) => void) => {
        callback({
          add: (entry) => {
            added.set(entry.name, entry);
          },
        });
        return { dispose() {} };
      },
      hook: (name: string, callback: HookFn) => {
        toolHooks.set(name, callback);
        return { dispose() {} };
      },
    },
    shell: {
      hook: (name: string, callback: HookFn) => {
        shellHooks.set(name, callback);
        return { dispose() {} };
      },
    },
    event: { subscribe: () => eventStream() },
  };
  await plugin.setup(context as never);

  const graph = added.get('guild_graph')!;
  const report = added.get('guild_report')!;
  const before = toolHooks.get('execute.before')!;
  const after = toolHooks.get('execute.after')!;
  const runDir = join(root, '.guild', 'runs', 'current');
  const fold = () => LedgerStore.open({ dir: runDir, runId: 'current', now: () => 0 }).fold();
  const dispatchWorker = async (childSessionID: string) => {
    const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    passTestScript();
    const input: Record<string, unknown> = { prompt: brief.output };
    await before({
      tool: 'subagent',
      id: 'c1',
      sessionID: 'gm',
      agent: 'guildmaster',
      messageID: 'm1',
      input,
    } as never);
    await after({
      tool: 'subagent',
      id: 'c1',
      sessionID: 'gm',
      agent: 'guildmaster',
      messageID: 'm1',
      input,
      status: 'completed',
      result: { output: `child ${childSessionID} started` },
    } as never);
  };
  const shell = (sessionID: string, input: Record<string, unknown>, id = 's1', agent = 'construct') =>
    before({ tool: 'shell', id, sessionID, agent, messageID: 'm1', input } as never) as Promise<void>;

  return { root, graph, report, before, after, sessionHooks, shellHooks, runDir, fold, dispatchWorker, shell, passTestScript };
}

describe('shell tool enforcement (issue #8)', () => {
  // 30s: dispatchWorker now runs the real baseline probe (npm spawn) under parallel load.
  it('allows allowlisted commands from a tracked worker and bounds them', { timeout: 30_000 }, async () => {
    const host = await setupHost();
    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await host.dispatchWorker('ses_worker');

    const input: Record<string, unknown> = {
      command: 'npm run test',
      env: { PATH: 'x', GITHUB_TOKEN: 'ghp_secret', NODE_OPTIONS: '--evil' },
    };
    await host.shell('ses_worker', input);
    expect(input.timeout).toBe(300_000);
    expect(input.env).toEqual({ PATH: 'x' });
  });

  it('refuses non-allowlisted commands, audits them, and ignores strangers', { timeout: 30_000 }, async () => {
    const host = await setupHost();
    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await host.dispatchWorker('ses_worker');

    const refused: Record<string, unknown> = { command: 'git status' };
    await expect(host.shell('ses_worker', refused)).rejects.toThrow(/refused/);
    expect(refused.timeout).toBeUndefined();

    const events = LedgerStore.open({ dir: host.runDir, runId: 'current', now: () => 0 }).readAll();
    const notes = events
      .filter((event) => event.type === 'note_added')
      .map((event) => (event.payload as { text?: string }).text ?? '');
    expect(notes.some((text) => text.includes('git status'))).toBe(true);

    const stranger: Record<string, unknown> = { command: 'git status' };
    await host.shell('ses_stranger', stranger);
    expect(stranger.timeout).toBeUndefined();
  });

  it('gates scout probes fail-closed for unattributed scout calls', async () => {
    const host = await setupHost();

    const allowed: Record<string, unknown> = {
      command: 'git status',
      env: { PATH: 'x', GITHUB_TOKEN: 'secret' },
    };
    await host.shell('ses_scout', allowed, 's1', 'scout');
    expect(allowed.timeout).toBe(300_000);
    expect(allowed.env).toEqual({ PATH: 'x' });

    const viewed: Record<string, unknown> = { command: 'gh issue view 1' };
    await host.shell('ses_scout', viewed, 's2', 'scout');
    expect(viewed.timeout).toBe(300_000);

    await expect(host.shell('ses_scout', { command: 'rm x' }, 's3', 'scout')).rejects.toThrow(/scout policy/);
    await expect(host.shell('ses_scout', { command: 'git status; rm x' }, 's4', 'scout')).rejects.toThrow(
      /scout policy/,
    );
    await expect(
      host.shell('ses_scout', { command: 'git diff --output=x' }, 's5', 'scout'),
    ).rejects.toThrow(/scout policy/);
    await expect(host.shell('ses_scout', { command: 'gh issue create' }, 's6', 'scout')).rejects.toThrow(
      /scout policy/,
    );
  });

  // 30s: dispatchWorker now runs the real baseline probe (npm spawn) under parallel load.
  it('gates attributed scout probes and ledgers refusals', { timeout: 30_000 }, async () => {
    const host = await setupHost();
    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await host.dispatchWorker('ses_worker');

    const allowed: Record<string, unknown> = { command: 'git log --oneline -1' };
    await host.shell('ses_worker', allowed, 's1', 'scout');
    expect(allowed.timeout).toBe(300_000);

    await expect(host.shell('ses_worker', { command: 'rm x' }, 's2', 'scout')).rejects.toThrow(/scout policy/);
    const events = LedgerStore.open({ dir: host.runDir, runId: 'current', now: () => 0 }).readAll();
    const notes = events
      .filter((event) => event.type === 'note_added')
      .map((event) => (event.payload as { text?: string }).text ?? '');
    expect(notes.some((text) => text.includes('scout policy') && text.includes('rm x'))).toBe(true);
  });

  it('attributes by ledger-bound session when the tracker has no binding', async () => {
    const host = await setupHost();
    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await host.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    host.passTestScript();
    const reported = await host.report.execute(
      { nodeId: 'a', status: 'done', summary: 'created alpha.txt' },
      { sessionID: 'ses_reporter' },
    );
    expect(reported.output).toContain('done');

    const refused: Record<string, unknown> = { command: 'git status' };
    await expect(host.shell('ses_reporter', refused)).rejects.toThrow(/refused/);

    const allowed: Record<string, unknown> = { command: 'npm run test' };
    await host.shell('ses_reporter', allowed);
    expect(allowed.timeout).toBe(300_000);
  }, 30_000);

  it('stores redacted shell output under the node artifacts', { timeout: 30_000 }, async () => {
    const host = await setupHost();
    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await host.dispatchWorker('ses_worker');

    await host.after({
      tool: 'shell',
      id: 'call/9',
      sessionID: 'ses_worker',
      agent: 'construct',
      messageID: 'm1',
      input: { command: 'npm run test' },
      status: 'completed',
      result: { output: 'leaked ghp_abcdefghijklmnopqrstuvwxyz0123456789 end' },
    } as never);

    const logPath = join(host.runDir, 'nodes', 'a', 'artifacts', 'shell-call-9.log');
    expect(existsSync(logPath)).toBe(true);
    const text = readFileSync(logPath, 'utf8');
    expect(text).toContain('[redacted]');
    expect(text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');
  });

  it('refuses non-allowlisted commands in quest runs even with a sandbox', { timeout: 30_000 }, async () => {
    const host = await setupHost({ sandboxed: true });
    await host.sessionHooks.run('prompt', { sessionID: 'gm', prompt: { text: 'quest create alpha.txt' } });

    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(host.fold().quest).toBe(true);
    await host.dispatchWorker('ses_worker');

    await expect(host.shell('ses_worker', { command: 'make deploy' })).rejects.toThrow(/quest mode/);
    const allowed: Record<string, unknown> = { command: 'npm run test' };
    await host.shell('ses_worker', allowed);
    expect(allowed.timeout).toBe(300_000);
  });

  it('bounds Guildhall-tree shell creation through the create.before hook', async () => {
    const host = await setupHost();
    const createBefore = host.shellHooks.get('create.before')!;

    const underGuildhall = {
      cwd: join(host.root, '.guild', 'runs', 'current'),
      timeout: 1_000,
      env: { PATH: 'x', NODE_OPTIONS: '--evil', GITHUB_TOKEN: 't' } as Record<string, string>,
    };
    await createBefore(underGuildhall as never);
    expect(underGuildhall.timeout).toBe(300_000);
    expect(underGuildhall.env).toEqual({ PATH: 'x' });

    const underWorkspace = {
      cwd: host.root,
      timeout: 1_000,
      env: { PATH: 'x', NODE_OPTIONS: '--evil' } as Record<string, string>,
    };
    await createBefore(underWorkspace as never);
    expect(underWorkspace.timeout).toBe(1_000);
    expect(underWorkspace.env).toEqual({ PATH: 'x', NODE_OPTIONS: '--evil' });
  });
});
