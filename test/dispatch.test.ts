/**
 * Tier-chain dispatch tests (issue #7): brief parsing, chain picking by
 * provider-failure count, and a mock-host end-to-end where child sessions
 * fail with provider errors and the retry lands on the next model.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TierDispatchTracker,
  extractSessionID,
  parseBriefPrompt,
  resolveChainPick,
} from '../src/adapter/dispatch.ts';
import plugin from '../src/adapter/plugin.ts';
import {
  createGuildTools,
  createSerializer,
  markProviderFailure,
  type GuildTool,
  type GuildToolDeps,
} from '../src/adapter/tools.ts';
import { resolveGuildhallConfig } from '../src/core/config.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import { chainExhausted, pickForFailureCount, providerFailureCounts } from '../src/core/tiers.ts';

const PLAN = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build the thing.
    writes: [src/**]
    maxAttempts: 3
    done: npm run test
  - id: b
    role: construct
    dependsOn: [a]
    goal: Build on the thing.
    writes: [src/**]
    done: npm run test
\`\`\`
`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-dispatch-'));
  const planPath = join(root, 'plan.md');
  writeFileSync(planPath, PLAN, 'utf8');
  const config = resolveGuildhallConfig([
    {
      source: 'test.jsonc',
      text: '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [7] } } }',
    },
  ]).config;
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'test-run',
    runDir: join(root, '.guild', 'runs', 'test-run'),
    planPath,
    now: () => 1_700_000_000_000,
    runCommand: async () => 0,
    changedPaths: async () => [],
    env: {},
    guildhallConfig: config,
  };
  return { deps, root };
}

function tool(deps: GuildToolDeps, name: string): GuildTool {
  const found = createGuildTools(deps).find((candidate) => candidate.name === name);
  if (!found) throw new Error(`tool ${name} missing`);
  return found;
}

async function until(fn: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('condition not met');
}

describe('brief parsing and session extraction', () => {
  it('reads node id, tier and plan name from a brief prompt', () => {
    const brief = '# Task a (construct, standard tier)\nGoal: x\nWhen you report, pass plan: "demo" to guild_report.';
    expect(parseBriefPrompt(brief)).toEqual({ nodeId: 'a', tier: 'standard', planName: 'demo' });
    expect(parseBriefPrompt('# Task s (scout, fast tier)')).toEqual({ nodeId: 's', tier: 'fast' });
    expect(parseBriefPrompt('just a prompt')).toBeUndefined();
  });

  it('finds child session ids in assorted result shapes', () => {
    expect(extractSessionID({ sessionID: 'ses_abc' })).toBe('ses_abc');
    expect(extractSessionID({ metadata: { sessionID: 'ses_def' } })).toBe('ses_def');
    expect(extractSessionID({ output: 'started ses_ghi123 ok' })).toBe('ses_ghi123');
    expect(extractSessionID('ses_jkl')).toBe('ses_jkl');
    expect(extractSessionID({ output: 'nothing here' })).toBeUndefined();
    expect(extractSessionID(undefined)).toBeUndefined();
    expect(extractSessionID(42)).toBeUndefined();
  });

  it('correlates tool calls to sessions through the tracker', () => {
    const tracker = new TierDispatchTracker();
    tracker.remember('call1', { nodeId: 'a', tier: 'standard', model: 'm1' });
    expect(tracker.resolve('ses_1')).toBeUndefined();
    const bound = tracker.bind('call1', 'ses_1');
    expect(bound).toEqual({ nodeId: 'a', tier: 'standard', model: 'm1', sessionID: 'ses_1' });
    expect(tracker.resolve('ses_1')).toBe(bound);
    tracker.release('ses_1');
    expect(tracker.resolve('ses_1')).toBeUndefined();
    tracker.remember('call2', { nodeId: 'b', tier: 'fast' });
    tracker.forget('call2');
    expect(tracker.bind('call2', 'ses_2')).toBeUndefined();
  });
});

describe('tier chain picking', () => {
  it('walks the chain by provider-failure count with backoff', async () => {
    expect(pickForFailureCount({ models: ['m1', 'm2'], backoffMs: [7] }, 0)).toEqual({
      model: 'm1',
      delayMs: 0,
      exhausted: false,
    });
    expect(pickForFailureCount({ models: ['m1', 'm2'], backoffMs: [7] }, 1)).toEqual({
      model: 'm2',
      delayMs: 7,
      exhausted: false,
    });
    expect(pickForFailureCount({ models: ['m1', 'm2'] }, 2).exhausted).toBe(true);
    expect(chainExhausted({ models: ['m1'] }, 0)).toBe(false);
    expect(chainExhausted({ models: ['m1'] }, 1)).toBe(true);
    expect(chainExhausted({ models: [] }, 5)).toBe(false);
  });

  it('counts only provider failures from the ledger', async () => {
    const { deps } = fixture();
    const graph = tool(deps, 'guild_graph');
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    const serialize = createSerializer();
    expect(
      await markProviderFailure(deps, serialize, { nodeId: 'a', sessionID: 'ses_1', model: 'm1', message: '429' }),
    ).toBe(true);
    // A second mark on the now-failed node is a no-op.
    expect(
      await markProviderFailure(deps, serialize, { nodeId: 'a', sessionID: 'ses_1', message: 'dup' }),
    ).toBe(false);

    const events = openLedger(deps).readAll();
    expect(providerFailureCounts(events).get('a')).toBe(1);

    const sleeps: number[] = [];
    const step = await resolveChainPick(deps, { nodeId: 'a', tier: 'standard' }, async (ms) => {
      sleeps.push(ms);
    });
    expect(step).toEqual({ model: 'm2', delayMs: 7, exhausted: false });
    expect(sleeps).toEqual([7]);
  });
});

function openLedger(deps: GuildToolDeps) {
  return LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 });
}

describe('plugin tier-dispatch wiring', () => {
  it('falls back across the chain on provider failures, then exhausts', { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-dispatch-host-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.opencode'), { recursive: true });
    mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } }, "integrations": { "sandbox": "off" } }',
      'utf8',
    );
    writeFileSync(join(root, '.guild', 'plans', 'current.md'), PLAN, 'utf8');

    const hooks = new Map<string, (event: never) => unknown>();
    const queue: unknown[] = [];
    let wake: (() => void) | undefined;
    const pushEvent = (event: unknown) => {
      queue.push(event);
      wake?.();
    };
    async function* eventStream() {
      for (;;) {
        if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
        const nextEvent = queue.shift();
        if (nextEvent === null) return;
        yield nextEvent;
      }
    }
    const added = new Map<string, GuildTool>();
    const context = {
      app: { version: '2.4.3' },
      options: {},
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: {
        transform: (callback: (editor: { add(entry: unknown): void }) => void) => {
          callback({ add: () => undefined });
          return { dispose() {} };
        },
      },
      session: { hook: () => ({ dispose() {} }), prompt: async () => undefined },
      tool: {
        transform: (callback: (editor: { add(entry: GuildTool): void }) => void) => {
          callback({
            add: (entry) => {
              added.set(entry.name, entry);
            },
          });
          return { dispose() {} };
        },
        hook: (name: string, callback: (event: never) => unknown) => {
          hooks.set(name, callback);
          return { dispose() {} };
        },
      },
      shell: { hook: () => ({ dispose() {} }) },
      event: { subscribe: () => eventStream() },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    const graph = added.get('guild_graph')!;
    const before = hooks.get('execute.before')!;
    const after = hooks.get('execute.after')!;
    const fold = () =>
      LedgerStore.open({ dir: join(root, '.guild', 'runs', 'current'), runId: 'current', now: () => 0 }).fold();

    const dispatch = async (callID: string, childSessionID: string): Promise<Record<string, unknown>> => {
      const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await before({ tool: 'subagent', id: callID, sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      await after({
        tool: 'subagent',
        id: callID,
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'completed',
        result: { output: `child ${childSessionID} started` },
      } as never);
      return input;
    };

    try {
      const first = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
      expect(first.output).toContain('ready: a');

      const input1 = await dispatch('call1', 'ses_child1');
      expect(input1.model).toBe('m1');
      pushEvent({
        type: 'session.execution.failed',
        data: { sessionID: 'ses_child1', error: { type: 'ProviderError', message: '429 rate limited' } },
      });
      await until(() => fold().nodes.a!.state.state === 'failed');
      expect(fold().nodes.a!.state.reason).toBe('provider');
      expect(fold().nodes.a!.state.model).toBe('m1');
      expect(fold().nodes.a!.state.attempts).toBe(1);
      const statusText = (await graph.execute({ action: 'status' }, { sessionID: 'gm' })).output;
      expect(statusText).toContain('model=m1');

      const retry = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
      expect(retry.output).toContain('retry: a');
      const input2 = await dispatch('call2', 'ses_child2');
      expect(input2.model).toBe('m2');
      pushEvent({
        type: 'session.execution.failed',
        data: { sessionID: 'ses_child2', error: { type: 'ProviderError', message: '503 unavailable' } },
      });
      await until(() => providerFailureCounts(
        LedgerStore.open({ dir: join(root, '.guild', 'runs', 'current'), runId: 'current', now: () => 0 }).readAll(),
      ).get('a') === 2);

      // Chain exhausted with an attempt to spare: no retry, dependent skipped.
      const settled = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
      expect(settled.output).toContain('exhausted: a');
      expect(settled.output).not.toContain('retry: a');
      expect(settled.output).toContain('skipped: b');
      expect(fold().nodes.b!.state.state).toBe('skipped');

      // And the hook itself refuses a further dispatch for the node.
      const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      await expect(
        before({
          tool: 'subagent',
          id: 'call3',
          sessionID: 'gm',
          agent: 'guildmaster',
          messageID: 'm2',
          input: { prompt: brief.output },
        } as never),
      ).rejects.toThrow(/tier chain exhausted for node a/);
    } finally {
      cleanup?.();
      pushEvent(null);
    }
  });

  it('records a provider failure when the subagent tool errors before a session starts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-dispatch-toolerr-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.opencode'), { recursive: true });
    mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } }, "integrations": { "sandbox": "off" } }',
      'utf8',
    );
    writeFileSync(join(root, '.guild', 'plans', 'current.md'), PLAN, 'utf8');

    const hooks = new Map<string, (event: never) => unknown>();
    const queue: unknown[] = [];
    let wake: (() => void) | undefined;
    const pushEvent = (event: unknown) => {
      queue.push(event);
      wake?.();
    };
    async function* eventStream() {
      for (;;) {
        if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
        const nextEvent = queue.shift();
        if (nextEvent === null) return;
        yield nextEvent;
      }
    }
    const added = new Map<string, GuildTool>();
    const context = {
      app: { version: '2.4.3' },
      options: {},
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: {
        transform: (callback: (editor: { add(entry: unknown): void }) => void) => {
          callback({ add: () => undefined });
          return { dispose() {} };
        },
      },
      session: { hook: () => ({ dispose() {} }), prompt: async () => undefined },
      tool: {
        transform: (callback: (editor: { add(entry: GuildTool): void }) => void) => {
          callback({
            add: (entry) => {
              added.set(entry.name, entry);
            },
          });
          return { dispose() {} };
        },
        hook: (name: string, callback: (event: never) => unknown) => {
          hooks.set(name, callback);
          return { dispose() {} };
        },
      },
      shell: { hook: () => ({ dispose() {} }) },
      event: { subscribe: () => eventStream() },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    const graph = added.get('guild_graph')!;
    const before = hooks.get('execute.before')!;
    const after = hooks.get('execute.after')!;
    const fold = () =>
      LedgerStore.open({ dir: join(root, '.guild', 'runs', 'current'), runId: 'current', now: () => 0 }).fold();

    try {
      const first = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
      expect(first.output).toContain('ready: a');

      // The host rejects the unavailable model synchronously: the tool call
      // errors, no child session exists, and no execution.failed event ever
      // arrives. The chain must still advance (issue #7 live demo).
      const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await before({ tool: 'subagent', id: 'call1', sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      expect(input.model).toBe('m1');
      await after({
        tool: 'subagent',
        id: 'call1',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'error',
        error: new Error('Model "m1" is not available.'),
      } as never);

      await until(() => fold().nodes.a!.state.state === 'failed');
      expect(fold().nodes.a!.state.reason).toBe('provider');
      expect(fold().nodes.a!.state.model).toBe('m1');
      expect(fold().nodes.a!.state.attempts).toBe(1);

      // The retry dispatch picks the next chain model.
      const retry = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
      expect(retry.output).toContain('retry: a');
      // The node's done command (`npm run test`) runs for real at report
      // time; give the temp root an instant test script BEFORE the retry
      // brief snapshots its tamper baseline.
      writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"node --version"}}', 'utf8');
      const brief2 = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input2: Record<string, unknown> = { prompt: brief2.output };
      await before({ tool: 'subagent', id: 'call2', sessionID: 'gm', agent: 'guildmaster', messageID: 'm2', input: input2 } as never);
      expect(input2.model).toBe('m2');

      // The worker runs on m2 (bound when the tool completes) and reports in:
      // the report path records m2 on attempt 2's dispatch (issue #7 live
      // demo gap).
      await after({
        tool: 'subagent',
        id: 'call2',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm2',
        input: input2,
        status: 'completed',
        result: { sessionID: 'ses_child2' },
      } as never);
      const report = added.get('guild_report')!;
      await report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, { sessionID: 'ses_child2' });
      expect(fold().nodes.a!.state.model).toBe('m2');
      // Unsandboxed runs always review (issue #10): parked in verifying.
      expect(fold().nodes.a!.state.state).toBe('verifying');
      const review = await graph.execute(
        { action: 'review', nodeId: 'a', verdict: 'approve', summary: 'checked' },
        { sessionID: 'ses_child2' },
      );
      expect(review.output).toContain('review approved');
      expect(fold().nodes.a!.state.state).toBe('done');
      const status = await graph.execute({ action: 'status' }, { sessionID: 'gm' });
      expect(status.output).toContain('model=m2');
    } finally {
      cleanup?.();
      pushEvent(null);
    }
  }, 30_000);
});
