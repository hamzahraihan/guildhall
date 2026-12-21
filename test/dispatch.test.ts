/**
 * Tier-chain dispatch tests (issue #7): brief parsing, chain picking by
 * provider-failure count, and a mock-host end-to-end where child sessions
 * fail with provider errors and the retry lands on the next model.
 */
import './fixture-home.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TierDispatchTracker,
  canonicalModelRef,
  classifyFailure,
  extractSessionID,
  hasAgentModelChains,
  isProviderRetryError,
  isVariantRejection,
  nextUntriedModel,
  parseBriefPrompt,
  resolveChainPick,
  stripVariantSuffix,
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
import { DONE_TIMEOUT_MS } from '../src/core/done-policy.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import {
  agentModelChainFor,
  buildDispatchChain,
  chainExhausted,
  pickForFailureCount,
  providerFailureCounts,
} from '../src/core/tiers.ts';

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
    // Probe-aware (backlog #6): probe.log (baseline) fails so briefs are
    // handed out; done.log (report gate) passes, as the old fake did.
    runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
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
    expect(parseBriefPrompt(brief)).toEqual({ nodeId: 'a', role: 'construct', tier: 'standard', planName: 'demo' });
    expect(parseBriefPrompt('# Task s (scout, fast tier)')).toEqual({ nodeId: 's', role: 'scout', tier: 'fast' });
    expect(parseBriefPrompt('# Review a (arbiter, deep tier)')).toEqual({ nodeId: 'a', role: 'arbiter', tier: 'deep' });
    // The review brief capitalizes the line ("Pass plan:"); the run name must
    // still be read or the arbiter resolves the default run's ledger.
    expect(parseBriefPrompt('# Review a (arbiter, deep tier)\nPass plan: "demo" to guild_graph as well.')).toEqual({
      nodeId: 'a',
      role: 'arbiter',
      tier: 'deep',
      planName: 'demo',
    });
    expect(parseBriefPrompt('# Task a (construct, standard tier)\npass plan: "demo" to guild_report.')).toEqual({
      nodeId: 'a',
      role: 'construct',
      tier: 'standard',
      planName: 'demo',
    });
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

  it('releaseNode drops every session bound to a node in one run and nothing else', () => {
    const tracker = new TierDispatchTracker();
    // Worker + reviewer sessions for the same node, a same-id node in a
    // named plan, another node, and a task binding reusing the id.
    tracker.remember('call1', { nodeId: 'a', tier: 'standard', model: 'm1' });
    tracker.bind('call1', 'ses_worker');
    tracker.bindSession({ nodeId: 'a', tier: 'deep', sessionID: 'ses_reviewer' });
    tracker.bindSession({ nodeId: 'a', tier: 'standard', sessionID: 'ses_named', planName: 'demo' });
    tracker.bindSession({ nodeId: 'b', tier: 'fast', sessionID: 'ses_b' });
    tracker.bindSession({ nodeId: 'a', tier: 'fast', sessionID: 'ses_task', taskId: 'a' });

    expect(tracker.releaseNode('a')).toEqual(['ses_worker', 'ses_reviewer']);
    expect(tracker.resolve('ses_worker')).toBeUndefined();
    expect(tracker.resolve('ses_reviewer')).toBeUndefined();
    expect(tracker.boundSessions()).toEqual(['ses_named', 'ses_b', 'ses_task']);

    expect(tracker.releaseNode('a', 'demo')).toEqual(['ses_named']);
    expect(tracker.boundSessions()).toEqual(['ses_b', 'ses_task']);
    // Releasing again is a no-op; live bindings stay resolvable.
    expect(tracker.releaseNode('a')).toEqual([]);
    expect(tracker.resolve('ses_b')?.nodeId).toBe('b');
  });
});

describe('retry-hook model helpers', () => {
  it('canonicalizes a host model ref to provider/model[#variant]', () => {
    expect(canonicalModelRef({ providerID: 'opencode', id: 'big-pickle' })).toBe('opencode/big-pickle');
    expect(canonicalModelRef({ providerID: 'anthropic', id: 'claude-x', variant: 'high' })).toBe(
      'anthropic/claude-x#high',
    );
    // No provider id: the bare model id (bare chain entries in some configs).
    expect(canonicalModelRef({ providerID: '', id: 'big-pickle' })).toBe('big-pickle');
    expect(canonicalModelRef({ providerID: 'opencode', id: 'big-pickle', variant: '' })).toBe(
      'opencode/big-pickle',
    );
  });

  it('picks the first untried chain model, skipping tried entries', () => {
    const models = ['opencode/a-model', 'opencode/b-model#low', 'opencode/c-model'];
    expect(nextUntriedModel(models, new Set())).toBe('opencode/a-model');
    expect(nextUntriedModel(models, new Set(['opencode/a-model']))).toBe('opencode/b-model#low');
    expect(nextUntriedModel(models, new Set(['opencode/a-model', 'opencode/b-model#low']))).toBe(
      'opencode/c-model',
    );
  });

  it('returns undefined when the chain is exhausted for the session', () => {
    expect(nextUntriedModel(['opencode/a-model'], new Set(['opencode/a-model']))).toBeUndefined();
    expect(nextUntriedModel([], new Set())).toBeUndefined();
  });

  it('treats provider-namespaced and classified provider errors as provider-side only', () => {
    expect(isProviderRetryError({ type: 'provider.rate_limit', message: 'slow down' })).toBe(true);
    expect(isProviderRetryError({ type: 'ProviderError', status: 429, message: 'rate limited' })).toBe(true);
    expect(isProviderRetryError({ type: 'request.invalid', message: 'invalid request' })).toBe(false);
    expect(isProviderRetryError({ status: 400, message: 'invalid request' })).toBe(false);
    expect(isProviderRetryError({ type: 'content.filtered', message: 'output blocked' })).toBe(false);
    expect(isProviderRetryError(undefined)).toBe(false);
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

  it('scopes provider-failure counts to the latest execution epoch', () => {
    const { deps } = fixture();
    mkdirSync(deps.runDir, { recursive: true });
    const store = openLedger(deps);
    store.append('node_failed', { id: 'a', reason: 'provider' });
    store.append('node_failed', { id: 'a', reason: 'provider' });
    // No epoch event: the whole ledger is one execution (epoch 0), so old
    // ledgers keep counting exactly as before.
    expect(providerFailureCounts(store.readAll()).get('a')).toBe(2);
    // A finished run directory reused for a new execution starts an epoch:
    // failures from the finished execution no longer count, so the next
    // dispatch is back on the chain head.
    store.append('run_epoch', { epoch: 1 });
    expect(providerFailureCounts(store.readAll()).get('a')).toBeUndefined();
    store.append('node_failed', { id: 'a', reason: 'provider' });
    expect(providerFailureCounts(store.readAll()).get('a')).toBe(1);
  });
});

describe('combined agent ++ tier dispatch chains', () => {
  const TIER_TEXT =
    '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [7], "exhaustedBackoffMs": 99 } } }';

  function depsWithChains(configText: string, agentModelChains: Record<string, readonly string[]>): GuildToolDeps {
    const { deps } = fixture();
    const config = resolveGuildhallConfig([{ source: 'test.jsonc', text: configText }]).config;
    return {
      ...deps,
      guildhallConfig: { ...config, agentModelChains } as unknown as NonNullable<GuildToolDeps['guildhallConfig']>,
    };
  }

  function seedProviderFailures(deps: GuildToolDeps, nodeId: string, count: number): void {
    mkdirSync(deps.runDir, { recursive: true });
    const store = openLedger(deps);
    for (let remaining = count; remaining > 0; remaining -= 1) {
      store.append('node_failed', { id: nodeId, reason: 'provider' });
    }
  }

  const noopSleep = async (_ms: number): Promise<void> => undefined;

  it('builds the combined chain deduped in order, tier backoff passed through unchanged', () => {
    const chain = buildDispatchChain(['a1', 'm1', 'a2'], { models: ['m1', 'm2'], backoffMs: [7], exhaustedBackoffMs: 99 });
    expect(chain).toEqual({ models: ['a1', 'm1', 'a2', 'm2'], backoffMs: [7], exhaustedBackoffMs: 99 });
    expect(buildDispatchChain(undefined, undefined)).toEqual({ models: [] });
    expect(buildDispatchChain(['a1'], undefined)).toEqual({ models: ['a1'] });
    expect(buildDispatchChain(undefined, { models: ['m1'] })).toEqual({ models: ['m1'] });
  });

  it('reads agent chains for built-ins and customs, undefined for unknown agents; scalar is a one-element chain', () => {
    const deps = depsWithChains('{}', { construct: ['a1', 'a2'], arbiter: ['r1'] });
    const config = {
      ...deps.guildhallConfig!,
      // An array-valued custom definition model is a chain even without an
      // agentModelChains entry (constructed directly, not via the resolver).
      customAgents: {
        customx: { description: 'X.', system: 'X.', mode: 'subagent', enabled: true, model: ['cx1', 'cx2'] },
      },
    } as unknown as NonNullable<GuildToolDeps['guildhallConfig']>;
    expect(agentModelChainFor(config, 'construct')).toEqual(['a1', 'a2']);
    expect(agentModelChainFor(config, 'arbiter')).toEqual(['r1']);
    expect(agentModelChainFor(config, 'customx')).toEqual(['cx1', 'cx2']);
    expect(agentModelChainFor(config, 'no-such-agent')).toBeUndefined();
    // Integrated truth: a scalar model resolves to a one-element
    // agentModelChains entry, which IS the chain (picked at failures=0).
    const scalar = depsWithChains('{}', { construct: ['opencode/pinned'] });
    expect(agentModelChainFor(scalar.guildhallConfig, 'construct')).toEqual(['opencode/pinned']);
    expect(hasAgentModelChains(scalar.guildhallConfig)).toBe(true);
    // Legacy shape only: a bare string in agentModels with no
    // agentModelChains entry synthesizes no chain (hand-built fixture).
    const legacy = {
      ...resolveGuildhallConfig([]).config,
      agentModels: { construct: 'opencode/pinned' },
      agentModelChains: {},
    } as unknown as NonNullable<GuildToolDeps['guildhallConfig']>;
    expect(agentModelChainFor(legacy, 'construct')).toBeUndefined();
    expect(hasAgentModelChains(legacy)).toBe(false);
    expect(hasAgentModelChains(config)).toBe(true);
    expect(hasAgentModelChains(undefined)).toBe(false);
  });

  it('walks agent chain then tier chain by provider-failure count', async () => {
    const deps = depsWithChains(TIER_TEXT, { construct: ['a1', 'a2'] });
    const parsed = { nodeId: 'a', role: 'construct', tier: 'standard' } as const;

    // failures=0 -> agent head, no delay.
    expect(await resolveChainPick(deps, parsed, noopSleep, 'construct')).toEqual({
      model: 'a1',
      delayMs: 0,
      exhausted: false,
    });

    // failures=1 -> agent[1], delayed by backoffMs[0] (step into combined index 1).
    seedProviderFailures(deps, 'a', 1);
    const sleeps: number[] = [];
    const step1 = await resolveChainPick(deps, parsed, async (ms) => { sleeps.push(ms); }, 'construct');
    expect(step1).toEqual({ model: 'a2', delayMs: 7, exhausted: false });
    expect(sleeps).toEqual([7]);

    // failures=len(agentChain)=2 -> tier[0]; backoffMs[1] is unset, so no delay.
    seedProviderFailures(deps, 'a', 1);
    expect(await resolveChainPick(deps, parsed, noopSleep, 'construct')).toEqual({
      model: 'm1',
      delayMs: 0,
      exhausted: false,
    });

    // failures=3 -> tier[1].
    seedProviderFailures(deps, 'a', 1);
    expect((await resolveChainPick(deps, parsed, noopSleep, 'construct')).model).toBe('m2');

    // failures=4=len(combined) -> exhausted, with the tier exhausted backoff.
    seedProviderFailures(deps, 'a', 1);
    expect(await resolveChainPick(deps, parsed, noopSleep, 'construct')).toEqual({
      delayMs: 99,
      exhausted: true,
    });
  });

  it('exhausts an agent-only chain with no tier configured', async () => {
    const deps = depsWithChains('{}', { construct: ['a1', 'a2'] });
    const parsed = { nodeId: 'a', role: 'construct', tier: 'standard' } as const;
    expect((await resolveChainPick(deps, parsed, noopSleep, 'construct')).model).toBe('a1');
    seedProviderFailures(deps, 'a', 2);
    expect(await resolveChainPick(deps, parsed, noopSleep, 'construct')).toEqual({
      delayMs: 0,
      exhausted: true,
    });
  });

  it('keeps tier-only behavior byte-identical when no agent chain applies', async () => {
    const deps = depsWithChains(TIER_TEXT, {});
    const parsed = { nodeId: 'a', role: 'construct', tier: 'standard' } as const;
    expect(await resolveChainPick(deps, parsed, noopSleep, 'construct')).toEqual({
      model: 'm1',
      delayMs: 0,
      exhausted: false,
    });
    seedProviderFailures(deps, 'a', 1);
    expect(await resolveChainPick(deps, parsed, noopSleep, 'construct')).toEqual({
      model: 'm2',
      delayMs: 7,
      exhausted: false,
    });
    // Both chains empty/absent: exact pass-through, even with an agent id.
    const bare = depsWithChains('{}', {});
    expect(await resolveChainPick(bare, parsed, noopSleep, 'construct')).toEqual({ delayMs: 0, exhausted: false });
    expect(await resolveChainPick(bare, parsed, noopSleep)).toEqual({ delayMs: 0, exhausted: false });
  });

  it('picks a scalar agent model (one-element chain) at failures=0 ahead of the tier chain', async () => {
    // Integrated semantics: scalar model => agentModelChains [head], so the
    // first dispatch explicitly picks the head, then falls into the tier.
    const deps = depsWithChains(TIER_TEXT, { construct: ['opencode/pinned'] });
    const parsed = { nodeId: 'a', role: 'construct', tier: 'standard' } as const;
    expect(await resolveChainPick(deps, parsed, noopSleep, 'construct')).toEqual({
      model: 'opencode/pinned',
      delayMs: 0,
      exhausted: false,
    });
    seedProviderFailures(deps, 'a', 1);
    expect((await resolveChainPick(deps, parsed, noopSleep, 'construct')).model).toBe('m1');
  });

  it('preserves #variant suffixes in the combined chain, deduped on the full ref', () => {
    // Same bare model at different variants are DISTINCT steps; only an
    // identical full ref (`provider/model#variant`) dedupes.
    const chain = buildDispatchChain(['free/model', 'free/model#high'], {
      models: ['free/model#high', 'free/model#low'],
    });
    expect(chain.models).toEqual(['free/model', 'free/model#high', 'free/model#low']);
  });

  it('resolveChainPick returns variant-bearing steps for agent entries and the agent-level default', async () => {
    const variantTier =
      '{ "tiers": { "standard": { "models": ["free/tier#low"], "backoffMs": [7] } } }';
    // Per-entry variants (normalized `provider/model#variant` chain strings,
    // the {id, variant} entry after config normalization), then the tier's.
    const deps = depsWithChains(variantTier, { construct: ['free/agent#high', 'free/agent#low'] });
    const parsed = { nodeId: 'a', role: 'construct', tier: 'standard' } as const;
    expect((await resolveChainPick(deps, parsed, noopSleep, 'construct')).model).toBe('free/agent#high');
    seedProviderFailures(deps, 'a', 1);
    expect((await resolveChainPick(deps, parsed, noopSleep, 'construct')).model).toBe('free/agent#low');
    seedProviderFailures(deps, 'a', 1);
    expect((await resolveChainPick(deps, parsed, noopSleep, 'construct')).model).toBe('free/tier#low');

    // Agent-level default: a scalar agents.<id>.model resolves to a
    // one-element chain, picked at failures=0 ahead of the tier chain.
    const { deps: bareDeps } = fixture();
    const scalarConfig = resolveGuildhallConfig([
      {
        source: 'test.jsonc',
        text: '{ "agents": { "construct": { "model": "free/default#high" } }, "presets": { "default": {} } }',
      },
    ]).config;
    const scalarDeps: GuildToolDeps = { ...bareDeps, guildhallConfig: scalarConfig };
    expect(agentModelChainFor(scalarConfig, 'construct')).toEqual(['free/default#high']);
    expect((await resolveChainPick(scalarDeps, parsed, noopSleep, 'construct')).model).toBe('free/default#high');
  });

  it('hits the arbiter chain for a review brief (role fallback and explicit agent)', async () => {
    const deps = depsWithChains(TIER_TEXT, { construct: ['a1'], arbiter: ['r1', 'r2'] });
    const parsed = parseBriefPrompt('# Review a (arbiter, standard tier)')!;
    expect(parsed.role).toBe('arbiter');
    // No explicit agent id: the parsed role routes to the arbiter chain.
    expect((await resolveChainPick(deps, parsed, noopSleep)).model).toBe('r1');
    expect((await resolveChainPick(deps, parsed, noopSleep, 'arbiter')).model).toBe('r1');
    seedProviderFailures(deps, 'a', 1);
    expect((await resolveChainPick(deps, parsed, noopSleep)).model).toBe('r2');
  });

  it('looks up a custom agent id chain by its registered id', async () => {
    const deps = depsWithChains(TIER_TEXT, { 'docs-scout': ['c1', 'c2'] });
    const parsed = { nodeId: 'a', role: 'docs-scout', tier: 'standard' } as const;
    expect((await resolveChainPick(deps, parsed, noopSleep, 'docs-scout')).model).toBe('c1');
    seedProviderFailures(deps, 'a', 1);
    expect((await resolveChainPick(deps, parsed, noopSleep, 'docs-scout')).model).toBe('c2');
    // failures=2 exhausts the combined head start at tier[0] only after the
    // agent chain ends — here it lands on tier[0], never re-reading c1.
    seedProviderFailures(deps, 'a', 1);
    expect((await resolveChainPick(deps, parsed, noopSleep, 'docs-scout')).model).toBe('m1');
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
      '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } }, "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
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
      ).rejects.toThrow(/model chain exhausted for node a/);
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
      '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } }, "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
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

  it('releases tracker bindings on terminal-done and retains them while still needed', { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-dispatch-evict-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.opencode'), { recursive: true });
    mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } }, "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
      'utf8',
    );
    writeFileSync(join(root, '.guild', 'plans', 'current.md'), PLAN, 'utf8');
    // The node's done command runs for real. It must FAIL at the baseline
    // probe (backlog #6: a baseline pass withholds the brief), then pass at
    // report time — package.json is rewritten to passing after the brief.
    // Its path is already in the tamper baseline, so the rewrite is exempt.
    writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"exit 1"}}', 'utf8');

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
    const report = added.get('guild_report')!;
    const before = hooks.get('execute.before')!;
    const after = hooks.get('execute.after')!;
    const fold = () =>
      LedgerStore.open({ dir: join(root, '.guild', 'runs', 'current'), runId: 'current', now: () => 0 }).fold();

    // Shell attribution is the observable: an attributed call gets the done
    // timeout stamped on its input; an unattributed one passes untouched.
    // The reviewer session below exists only in the tracker (the ledger
    // binds the worker session), so its probe isolates tracker retention.
    const shellProbe = async (sessionID: string): Promise<Record<string, unknown>> => {
      const input: Record<string, unknown> = { command: 'npm run test' };
      await before({ tool: 'shell', id: `probe-${sessionID}`, sessionID, messageID: 'mp', input } as never);
      return input;
    };
    const dispatch = async (callID: string, briefText: string, childSessionID: string) => {
      const input: Record<string, unknown> = { prompt: briefText };
      await before({ tool: 'subagent', id: callID, sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      await after({
        tool: 'subagent',
        id: callID,
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'completed',
        result: { sessionID: childSessionID },
      } as never);
    };

    try {
      expect((await graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('ready: a');
      const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      // Baseline probe already failed above; now let the report gate pass.
      writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"node --version"}}', 'utf8');
      await dispatch('call1', brief.output, 'ses_child1');

      // Retained while the worker is still working: the ledger has no
      // sessionID for the node yet, so attribution is tracker-only.
      expect((await shellProbe('ses_child1')).timeout).toBe(DONE_TIMEOUT_MS);

      // Report settles into verifying (unsandboxed runs always review); the
      // completed-report after-hook must NOT evict yet.
      await report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, { sessionID: 'ses_child1' });
      expect(fold().nodes.a!.state.state).toBe('verifying');
      await after({
        tool: 'guild_report',
        id: 'rep1',
        sessionID: 'ses_child1',
        messageID: 'm1',
        input: { nodeId: 'a' },
        status: 'completed',
        result: { output: 'node a: reported done - flagged for independent review' },
      } as never);

      // The reviewer dispatches against the verifying node and is bound;
      // retained while review is still owed.
      const reviewBrief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      expect(reviewBrief.output).toContain('# Review a');
      await dispatch('call2', reviewBrief.output, 'ses_rev');
      expect((await shellProbe('ses_rev')).timeout).toBe(DONE_TIMEOUT_MS);

      // Approval records terminal-done, but the binding is released by the
      // verdict path (the completed guild_graph after-hook), not eagerly.
      const review = await graph.execute(
        { action: 'review', nodeId: 'a', verdict: 'approve', summary: 'checked' },
        { sessionID: 'ses_rev' },
      );
      expect(review.output).toContain('review approved');
      expect(fold().nodes.a!.state.state).toBe('done');
      expect((await shellProbe('ses_rev')).timeout).toBe(DONE_TIMEOUT_MS);

      await after({
        tool: 'guild_graph',
        id: 'rev1',
        sessionID: 'ses_rev',
        messageID: 'm2',
        input: { action: 'review', nodeId: 'a' },
        status: 'completed',
        result: { output: 'node a: review approved by arbiter' },
      } as never);

      // Released: the reviewer session is no longer attributed to the node.
      expect((await shellProbe('ses_rev')).timeout).toBeUndefined();
      // The worker session was released with the node too; shell attribution
      // still works for it via the ledger fallback (sessionID recorded at
      // report), which is exactly why eviction is safe in the default run.
      expect((await shellProbe('ses_child1')).timeout).toBe(DONE_TIMEOUT_MS);
    } finally {
      cleanup?.();
      pushEvent(null);
    }
  });
});

describe('fallback advance on provider failures (diagnose-fallback)', () => {
  const AGENT_CHAIN_CONFIG =
    '{ "agents": { "construct": { "model": ["a1", "a2"] } }, "integrations": { "sandbox": "off" }, "presets": { "default": {} } }';

  /**
   * Mock host for the plugin hooks: the same context shape as the tier tests
   * above, plus a recorded `session.prompt` sink so the deterministic
   * fallback nudge is observable.
   */
  async function hostHarness(configText: string) {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-dispatch-fallback-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.opencode'), { recursive: true });
    mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
    writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), configText, 'utf8');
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
    const prompts: Array<{ sessionID: string; text: string }> = [];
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
      session: {
        hook: () => ({ dispose() {} }),
        prompt: async (input: { sessionID: string; text: string }) => {
          prompts.push(input);
        },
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
        hook: (name: string, callback: (event: never) => unknown) => {
          hooks.set(name, callback);
          return { dispose() {} };
        },
      },
      shell: { hook: () => ({ dispose() {} }) },
      event: { subscribe: () => eventStream() },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    const store = () =>
      LedgerStore.open({ dir: join(root, '.guild', 'runs', 'current'), runId: 'current', now: () => 0 });
    return {
      root,
      graph: added.get('guild_graph')!,
      before: hooks.get('execute.before')!,
      after: hooks.get('execute.after')!,
      prompts,
      pushEvent,
      fold: () => store().fold(),
      events: () => store().readAll(),
      stop: () => {
        cleanup?.();
        pushEvent(null);
      },
    };
  }

  type Harness = Awaited<ReturnType<typeof hostHarness>>;

  it('classifies provider failures apart from worker/user errors', () => {
    expect(classifyFailure({ type: 'ProviderError', message: '429 rate limited' })).toBe('provider');
    expect(classifyFailure(new Error('Model "m1" is not available.'))).toBe('provider');
    expect(classifyFailure({ type: 'APIError', status: 503, message: 'boom' })).toBe('provider');
    expect(classifyFailure({ message: 'Free usage limit reached' })).toBe('provider');
    // A 4xx carrying a provider-side message still advances: the status only
    // rules when the text has no provider signal.
    expect(classifyFailure({ status: 400, message: 'no such model: m1' })).toBe('provider');
    expect(classifyFailure({ status: 404, message: 'not found' })).toBe('provider');
    expect(classifyFailure({ type: 'MessageAbortedError', message: 'aborted' })).toBe('other');
    expect(classifyFailure({ type: 'MessageOutputLengthError', message: 'too long' })).toBe('other');
    expect(classifyFailure({ status: 400, message: 'invalid request' })).toBe('other');
    expect(classifyFailure({ type: 'UnknownError', message: 'something odd' })).toBe('other');
    expect(classifyFailure(undefined)).toBe('other');
  });

  it('detects host variant rejections only on a variant-bearing ref, without reclassifying as provider', () => {
    const live = 'Model "100millionseek/deepseek-v4.1-flash-free" has no variants. Omit the variant.';
    // The live loop wording: matches only with a `#variant` ref in hand.
    expect(isVariantRejection(new Error(live), '100millionseek/deepseek-v4.1-flash-free#high')).toBe(true);
    expect(isVariantRejection({ message: live }, '100millionseek/deepseek-v4.1-flash-free')).toBe(false);
    expect(isVariantRejection(live, 'p/m#low')).toBe(true);
    expect(isVariantRejection('unknown variant "x" for model p/m', 'p/m#x')).toBe(true);
    expect(isVariantRejection('variant "x" not supported by p/m', 'p/m#x')).toBe(true);
    expect(isVariantRejection('429 rate limited', 'p/m#high')).toBe(false);
    expect(isVariantRejection(new Error('boom'), 'p/m#high')).toBe(false);
    // Not reclassified as provider: the remedy is the same model bare.
    expect(classifyFailure(new Error(live))).toBe('other');
    expect(stripVariantSuffix('p/m#high')).toBe('p/m');
    expect(stripVariantSuffix('p/m')).toBe('p/m');
  });

  it('advances the agent chain on a sync provider error, nudges the dispatcher, then exhausts', { timeout: 30_000 }, async () => {
    const h = await hostHarness(AGENT_CHAIN_CONFIG);
    try {
      expect((await h.graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('ready: a');
      const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await h.before({ tool: 'subagent', id: 'call1', sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      expect(input.model).toBe('a1');
      await h.after({
        tool: 'subagent',
        id: 'call1',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'error',
        error: { type: 'ProviderError', status: 429, message: 'Free usage limit reached' },
      } as never);

      await until(() => h.fold().nodes.a!.state.state === 'failed');
      expect(h.fold().nodes.a!.state.reason).toBe('provider');
      expect(providerFailureCounts(h.events()).get('a')).toBe(1);
      // Deterministic nudge to the dispatching session, naming the node.
      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]!.sessionID).toBe('gm');
      expect(h.prompts[0]!.text).toContain('guild_graph');
      expect(h.prompts[0]!.text).toContain('node a');

      // The retry dispatch picks the fallback entry.
      expect((await h.graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('retry: a');
      const brief2 = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input2: Record<string, unknown> = { prompt: brief2.output };
      await h.before({ tool: 'subagent', id: 'call2', sessionID: 'gm', agent: 'guildmaster', messageID: 'm2', input: input2 } as never);
      expect(input2.model).toBe('a2');

      // Second (last) entry fails: the chain is exhausted and refused.
      await h.after({
        tool: 'subagent',
        id: 'call2',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm2',
        input: input2,
        status: 'error',
        error: { type: 'ProviderError', status: 429, message: 'Free usage limit reached' },
      } as never);
      await until(() => providerFailureCounts(h.events()).get('a') === 2);
      const settled = await h.graph.execute({ action: 'next' }, { sessionID: 'gm' });
      expect(settled.output).toContain('exhausted: a');
      expect(settled.output).not.toContain('retry: a');
      const brief3 = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      await expect(
        h.before({ tool: 'subagent', id: 'call3', sessionID: 'gm', agent: 'guildmaster', messageID: 'm3', input: { prompt: brief3.output } } as never),
      ).rejects.toThrow(/model chain exhausted for node a/);
    } finally {
      h.stop();
    }
  });

  it('re-briefs a provider-failed node with the provider error note (backlog #4)', { timeout: 30_000 }, async () => {
    const h = await hostHarness(AGENT_CHAIN_CONFIG);
    try {
      expect((await h.graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('ready: a');
      const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      expect(brief.output).not.toContain('## Previous attempt');
      const input: Record<string, unknown> = { prompt: brief.output };
      await h.before({ tool: 'subagent', id: 'call1', sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      await h.after({
        tool: 'subagent',
        id: 'call1',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'error',
        error: { type: 'ProviderError', status: 429, message: 'Free usage limit reached' },
      } as never);
      await until(() => h.fold().nodes.a!.state.state === 'failed');
      expect(h.fold().nodes.a!.state.lastFailureNote).toContain('provider error:');

      expect((await h.graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('retry: a');
      const brief2 = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      expect(brief2.output).toContain('## Previous attempt (attempt 1, failed: provider)');
      expect(brief2.output).toContain('<data source="a/attempt-1" kind="prior-failure">');
      expect(brief2.output).toContain('provider error:');
      expect(brief2.output).toContain('Free usage limit reached');
      // The retry brief still parses for dispatch: node id, tier, plan.
      const parsed = parseBriefPrompt(brief2.output);
      expect(parsed?.nodeId).toBe('a');
      expect(parsed?.role).toBe('construct');
      expect(parsed?.tier).toBe('standard');
    } finally {
      h.stop();
    }
  });

  it('starts a fresh epoch when a finished run is re-executed', { timeout: 30_000 }, async () => {
    const h = await hostHarness(AGENT_CHAIN_CONFIG);
    try {
      await h.graph.execute({ action: 'next' }, { sessionID: 'gm' });
      const fail = async (callID: string, messageID: string): Promise<Record<string, unknown>> => {
        const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
        const input: Record<string, unknown> = { prompt: brief.output };
        await h.before({ tool: 'subagent', id: callID, sessionID: 'gm', agent: 'guildmaster', messageID, input } as never);
        await h.after({
          tool: 'subagent',
          id: callID,
          sessionID: 'gm',
          agent: 'guildmaster',
          messageID,
          input,
          status: 'error',
          error: { type: 'ProviderError', status: 429, message: 'Free usage limit reached' },
        } as never);
        await until(() => h.fold().nodes.a!.state.state === 'failed');
        return input;
      };

      expect((await fail('call1', 'm1')).model).toBe('a1');
      expect((await h.graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('retry: a');
      expect((await fail('call2', 'm2')).model).toBe('a2');
      const settled = await h.graph.execute({ action: 'next' }, { sessionID: 'gm' });
      expect(settled.output).toContain('exhausted: a');
      expect(h.fold().finished).toBe(true);
      expect(providerFailureCounts(h.events()).get('a')).toBe(2);

      // Reusing the run directory for a new execution: the epoch boundary
      // makes the exhausted node retryable again...
      const reused = await h.graph.execute({ action: 'next' }, { sessionID: 'gm' });
      expect(reused.output).toContain('retry: a');
      expect(h.events().filter((event) => event.type === 'run_epoch')).toHaveLength(1);
      expect(h.fold().finished).toBe(false);
      // ...and its first dispatch of the new execution is the chain HEAD,
      // not the entry the finished execution had fallen back to.
      expect(providerFailureCounts(h.events()).get('a')).toBeUndefined();
      const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await h.before({ tool: 'subagent', id: 'call3', sessionID: 'gm', agent: 'guildmaster', messageID: 'm3', input } as never);
      expect(input.model).toBe('a1');
    } finally {
      h.stop();
    }
  });

  it('records an execution failure that arrives before the dispatch binds', { timeout: 30_000 }, async () => {
    const h = await hostHarness(AGENT_CHAIN_CONFIG);
    try {
      expect((await h.graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('ready: a');
      const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await h.before({ tool: 'subagent', id: 'call1', sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      // The child dies instantly: the event lands before execute.after binds.
      h.pushEvent({
        type: 'session.execution.failed',
        data: { sessionID: 'ses_child1', error: { type: 'ProviderError', message: '429 rate limited' } },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Still unbound: nothing was marked yet (the failure is buffered).
      expect(h.fold().nodes.a!.state.state).toBe('ready');
      await h.after({
        tool: 'subagent',
        id: 'call1',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'completed',
        result: { sessionID: 'ses_child1' },
      } as never);
      await until(() => h.fold().nodes.a!.state.state === 'failed');
      expect(h.fold().nodes.a!.state.reason).toBe('provider');
      expect(providerFailureCounts(h.events()).get('a')).toBe(1);
    } finally {
      h.stop();
    }
  });

  it('accepts a flattened event envelope for execution failures', { timeout: 30_000 }, async () => {
    const h = await hostHarness(AGENT_CHAIN_CONFIG);
    try {
      await h.graph.execute({ action: 'next' }, { sessionID: 'gm' });
      const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await h.before({ tool: 'subagent', id: 'call1', sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      await h.after({
        tool: 'subagent',
        id: 'call1',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'completed',
        result: { sessionID: 'ses_child1' },
      } as never);
      h.pushEvent({
        type: 'session.execution.failed',
        sessionID: 'ses_child1',
        error: { type: 'ProviderError', message: '429 rate limited' },
      });
      await until(() => h.fold().nodes.a!.state.state === 'failed');
      expect(h.fold().nodes.a!.state.reason).toBe('provider');
    } finally {
      h.stop();
    }
  });

  it('does not advance the chain on a worker error, and does not nudge', { timeout: 30_000 }, async () => {
    const h = await hostHarness(AGENT_CHAIN_CONFIG);
    try {
      await h.graph.execute({ action: 'next' }, { sessionID: 'gm' });
      const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await h.before({ tool: 'subagent', id: 'call1', sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      expect(input.model).toBe('a1');
      await h.after({
        tool: 'subagent',
        id: 'call1',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'error',
        error: { type: 'MessageAbortedError', message: 'user cancelled the request' },
      } as never);

      await until(() => h.fold().nodes.a!.state.state === 'failed');
      expect(h.fold().nodes.a!.state.reason).toBe('not_run');
      expect(providerFailureCounts(h.events()).get('a')).toBeUndefined();
      expect(h.prompts).toEqual([]);

      // The retry stays on the same chain entry.
      expect((await h.graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('retry: a');
      const brief2 = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input2: Record<string, unknown> = { prompt: brief2.output };
      await h.before({ tool: 'subagent', id: 'call2', sessionID: 'gm', agent: 'guildmaster', messageID: 'm2', input: input2 } as never);
      expect(input2.model).toBe('a1');
    } finally {
      h.stop();
    }
  });

  it('strips a host-rejected variant to bare on a sync error without advancing the chain, nudges, and redispatches bare', { timeout: 30_000 }, async () => {
    // No model.list in this harness: the catalog misses (fail-open keeps
    // `#high`), so only the reactive backstop can save the dispatch.
    const h = await hostHarness(
      '{ "agents": { "construct": { "model": ["vtest/m1#high", "vtest/m2"] } }, "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
    );
    try {
      await h.graph.execute({ action: 'next' }, { sessionID: 'gm' });
      const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await h.before({ tool: 'subagent', id: 'call1', sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      expect(input.model).toBe('vtest/m1#high');
      await h.after({
        tool: 'subagent',
        id: 'call1',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'error',
        error: { message: 'Model "vtest/m1" has no variants. Omit the variant.' },
      } as never);

      await until(() => h.fold().nodes.a!.state.state === 'failed');
      // Same entry, bare retry: not_run, no provider-failure count, nudged.
      expect(h.fold().nodes.a!.state.reason).toBe('not_run');
      expect(providerFailureCounts(h.events()).get('a')).toBeUndefined();
      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]!.text).toContain('node a');
      expect(h.prompts[0]!.text).toContain('unsupported variant');

      expect((await h.graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('retry: a');
      const brief2 = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input2: Record<string, unknown> = { prompt: brief2.output };
      await h.before({ tool: 'subagent', id: 'call2', sessionID: 'gm', agent: 'guildmaster', messageID: 'm2', input: input2 } as never);
      // The learned strip rewrites the SAME entry to its bare host-default ref.
      expect(input2.model).toBe('vtest/m1');
    } finally {
      h.stop();
    }
  });

  it('strips a host-rejected variant to bare on an async execution failure without advancing the chain', { timeout: 30_000 }, async () => {
    const h = await hostHarness(
      '{ "agents": { "construct": { "model": ["vtest/am1#high", "vtest/am2"] } }, "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
    );
    try {
      await h.graph.execute({ action: 'next' }, { sessionID: 'gm' });
      const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await h.before({ tool: 'subagent', id: 'call1', sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      expect(input.model).toBe('vtest/am1#high');
      await h.after({
        tool: 'subagent',
        id: 'call1',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'completed',
        result: { sessionID: 'ses_child1' },
      } as never);
      h.pushEvent({
        type: 'session.execution.failed',
        data: { sessionID: 'ses_child1', error: { message: 'Model "vtest/am1" has no variants. Omit the variant.' } },
      });

      await until(() => h.fold().nodes.a!.state.state === 'failed');
      expect(h.fold().nodes.a!.state.reason).toBe('not_run');
      expect(providerFailureCounts(h.events()).get('a')).toBeUndefined();
      expect(h.prompts).toHaveLength(1);

      expect((await h.graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('retry: a');
      const brief2 = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input2: Record<string, unknown> = { prompt: brief2.output };
      await h.before({ tool: 'subagent', id: 'call2', sessionID: 'gm', agent: 'guildmaster', messageID: 'm2', input: input2 } as never);
      expect(input2.model).toBe('vtest/am1');
    } finally {
      h.stop();
    }
  });

  it('leaves the chain untouched when the dispatch succeeds', { timeout: 30_000 }, async () => {
    const h = await hostHarness(AGENT_CHAIN_CONFIG);
    try {
      await h.graph.execute({ action: 'next' }, { sessionID: 'gm' });
      const brief = await h.graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
      const input: Record<string, unknown> = { prompt: brief.output };
      await h.before({ tool: 'subagent', id: 'call1', sessionID: 'gm', agent: 'guildmaster', messageID: 'm1', input } as never);
      await h.after({
        tool: 'subagent',
        id: 'call1',
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input,
        status: 'completed',
        result: { sessionID: 'ses_child1' },
      } as never);
      expect(providerFailureCounts(h.events()).size).toBe(0);
      expect(h.prompts).toEqual([]);
    } finally {
      h.stop();
    }
  });
});
