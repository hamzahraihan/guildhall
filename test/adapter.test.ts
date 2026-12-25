/**
 * Adapter contract tests: the tools registered with the host, a mock plugin
 * context, and one end-to-end run against a temp directory.
 */
import './fixture-home.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { GUILD_AGENTS } from '../src/adapter/agents.ts';
import plugin, {
  assertHostVersion,
  readModelCatalog,
  stripUnsupportedVariantsFromConfig,
} from '../src/adapter/plugin.ts';
import {
  agentForRole,
  completeBackgroundTask,
  createGuildTools,
  createToolsState,
  failBackgroundTask,
  gitChangedPaths,
  stopRun,
  type GuildToast,
  type GuildToolDeps,
  type SpawnTaskInput,
} from '../src/adapter/tools.ts';
import { loadGuildhallConfig } from '../src/adapter/config.ts';
import { globalConfigPath } from '../src/adapter/agentState.ts';
import { installGuildCommands } from '../src/adapter/commands.ts';
import { resolveGuildhallConfig } from '../src/core/config.ts';
import { ONBOARDING_HINT_LINE } from '../src/core/help.ts';
import { agentModelChainFor } from '../src/core/tiers.ts';
import { QuestSessions, installQuestHook } from '../src/adapter/quest.ts';
import {
  appendFallbackDebug,
  FALLBACK_DEBUG_MAX_BYTES,
  fallbackDebugLogPath,
  type FallbackDebugEntry,
} from '../src/adapter/fallbackDebug.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import type { Sandbox } from '../src/core/ports.ts';
import type { GitWorkspace } from '../src/adapter/workspace.ts';

const PLAN = `# Demo plan

\`\`\`guild-graph
nodes:
  - id: a
    role: scout
    goal: Find the parser entry points.
  - id: b
    role: construct
    dependsOn: [a]
    goal: Add the parser.
    writes: [src/**]
    done: npm run test
\`\`\`
`;

interface Fixture {
  deps: GuildToolDeps;
  root: string;
  changed: string[];
}

function fixture(plan = PLAN): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-adapter-'));
  const planPath = join(root, 'plan.md');
  writeFileSync(planPath, plan, 'utf8');
  mkdirSync(join(root, '.opencode'), { recursive: true });
  // `"default": {}` neutralizes the auto-active built-in preset so each test
  // sees exactly the config it sets.
  writeFileSync(
    join(root, '.opencode', 'guildhall.jsonc'),
    '{ "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
    'utf8',
  );
  const changed: string[] = [];
  let clock = 0;
  let spawnCount = 0;
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'test-run',
    runDir: join(root, '.guild', 'runs', 'test-run'),
    planPath,
    now: () => {
      clock += 1;
      return 1_700_000_000_000 + clock;
    },
    sandboxed: false,
    // Probe-aware (backlog #6): the baseline probe writes probe.log and
    // must fail so the brief is handed out; the report gate writes done.log
    // and passes, exactly as the old always-0 fake behaved at report time.
    // Discriminating by output path (not call sequence) stays correct when
    // several nodes share one done command string.
    runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
    changedPaths: async () => changed,
    env: {},
    // Default fake host spawner: `guild_task` registers only with one.
    spawnTaskSession: async () => ({ sessionID: `ses_task_${(spawnCount += 1)}` }),
  };
  return { deps, root, changed };
}

function tool(deps: GuildToolDeps, name: string) {
  const found = createGuildTools(deps).find((candidate) => candidate.name === name);
  if (!found) throw new Error(`tool ${name} missing`);
  return found;
}

function ledger(deps: GuildToolDeps) {
  return LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 });
}

/** Approve a flagged node's independent review (issue #10). */
async function approveReview(
  graph: ReturnType<typeof tool>,
  nodeId: string,
  extra: Record<string, unknown> = {},
  ctx: { sessionID?: string } = {},
) {
  const out = await graph.execute({ action: 'review', nodeId, verdict: 'approve', summary: 'reviewed', ...extra }, ctx);
  expect(out.output).toContain(`node ${nodeId}: review approved`);
  return out;
}

describe('adapter tools', () => {
  it('registers exactly the three Guildhall tools (within the 4-tool cap) with JSON Schema inputs', () => {
    const { deps } = fixture();
    const tools = createGuildTools(deps);
    expect(tools.map((entry) => entry.name).sort()).toEqual(['guild_graph', 'guild_report', 'guild_task']);
    expect(tools.length).toBeLessThanOrEqual(4);
    for (const entry of tools) {
      expect(entry.input.type).toBe('object');
      expect(entry.description.length).toBeGreaterThan(0);
    }
  });

  it('wires the tools into the host tool editor from a mock context', async () => {
    const { root } = fixture();
    const added: unknown[] = [];
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'wired' },
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: { transform: () => ({ dispose() {} }) },
      session: {
        hook: () => ({ dispose() {} }),
        create: async () => ({ id: 'ses_wired' }),
        prompt: async () => undefined,
      },
      tool: {
        transform: (callback: (editor: { add(tool: unknown): void }) => void) => {
          callback({ add: (entry) => added.push(entry) });
        },
        hook: () => ({ dispose() {} }),
      },
      shell: { hook: () => ({ dispose() {} }) },
    };
    await plugin.setup(context as never);
    const names = added.map((entry) => (entry as { name: string }).name);
    expect(names.sort()).toEqual(['guild_graph', 'guild_report', 'guild_task']);
  });

  it('materializes the global config selector at setup only when missing', async () => {
    const { root } = fixture();
    const home = mkdtempSync(join(tmpdir(), 'guildhall-adapter-home-'));
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'global-config', agentPollMs: 0, homeDir: home },
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
      shell: { hook: () => ({ dispose() {} }) },
    };
    await plugin.setup(context as never);
    const path = globalConfigPath(home);
    expect(readFileSync(path, 'utf8')).toBe('{\n  "preset": "default"\n}\n');
    // The selector only names the already auto-active built-in preset, so
    // resolution equals the no-file case while the file is a config source.
    const withFile = loadGuildhallConfig({ workspaceRoot: root, homeDir: home });
    const withoutFile = loadGuildhallConfig({
      workspaceRoot: root,
      globalConfigPath: join(home, 'absent.jsonc'),
    });
    expect(withFile.sources).toContain(path);
    expect(withFile.config).toEqual(withoutFile.config);

    // An existing file is never overwritten by a later setup.
    const edited = '{ "preset": "cheap" }\n';
    writeFileSync(path, edited, 'utf8');
    await plugin.setup(context as never);
    expect(readFileSync(path, 'utf8')).toBe(edited);
  });

  it('refuses a host older than 2.4.3 at setup', async () => {
    expect(() => assertHostVersion('2.4.2')).toThrow(/requires OpenCode >= 2\.4\.3/);
    expect(() => assertHostVersion('2.3.9')).toThrow(/requires OpenCode >= 2\.4\.3/);
    expect(() => assertHostVersion('not-a-version')).toThrow(/unparseable/);
    expect(() => assertHostVersion('2.4.3')).not.toThrow();
    expect(() => assertHostVersion('2.5.0')).not.toThrow();
    expect(() => assertHostVersion('3.0.0')).not.toThrow();

    const { root } = fixture();
    const context = { app: { version: '2.3.0' }, options: {}, location: { directory: root } };
    await expect(plugin.setup(context as never)).rejects.toThrow(/requires OpenCode >= 2\.4\.3/);
  });

  it('registers the default agents through the agent editor (all built-ins default-on)', async () => {
    const { root } = fixture();
    const updated: string[] = [];
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'agents' },
      location: { directory: root },
      agent: {
        transform: (callback: (editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) => {
          callback({
            update: (id, fn) => {
              const agent: Record<string, unknown> = {};
              fn(agent);
              updated.push(`${id}:${agent.mode as string}`);
            },
          });
          return { dispose() {} };
        },
      },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
      shell: { hook: () => ({ dispose() {} }) },
    };
    await plugin.setup(context as never);
    // Every built-in registers by default, including the Cartographer and
    // the Arbiter.
    expect(updated.sort()).toEqual([
      'arbiter:subagent',
      'artificer:subagent',
      'cartographer:primary',
      'chronicler:subagent',
      'construct:subagent',
      'guildmaster:primary',
      'journeyman:subagent',
      'scout:subagent',
    ]);
  });

  it('does not register cartographer when agents.cartographer is disabled', async () => {
    const { root } = fixture();
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      '{ "integrations": { "sandbox": "off" }, "agents": { "cartographer": false } }',
      'utf8',
    );
    const updated: string[] = [];
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'agents-cartographer' },
      location: { directory: root },
      agent: {
        transform: (callback: (editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) => {
          callback({
            update: (id, fn) => {
              const agent: Record<string, unknown> = {};
              fn(agent);
              updated.push(`${id}:${agent.mode as string}`);
            },
          });
          return { dispose() {} };
        },
      },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
      shell: { hook: () => ({ dispose() {} }) },
    };
    await plugin.setup(context as never);
    expect(updated).not.toContain('cartographer:primary');
    expect(updated.sort()).toEqual([
      'arbiter:subagent',
      'artificer:subagent',
      'chronicler:subagent',
      'construct:subagent',
      'guildmaster:primary',
      'journeyman:subagent',
      'scout:subagent',
    ]);
  });

  it('defines artificer and chronicler specialist agents in GUILD_AGENTS', () => {
    const artificer = GUILD_AGENTS.artificer!;
    expect(artificer.mode).toBe('subagent');
    expect(artificer.description).toContain('UI/UX');
    // Edit-scoped UI/UX lane: may edit (within a node's write set), never delegates.
    // Host-default base first (last-match-wins keeps the denies below), so
    // unmatched actions do not fall back to `ask` and flood prompts.
    expect(artificer.permissions).toEqual([
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'read', resource: '*.env', effect: 'ask' },
      { action: 'read', resource: '*.env.*', effect: 'ask' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
      { action: 'edit', resource: '*', effect: 'allow' },
      { action: 'subagent', resource: '*', effect: 'deny' },
    ]);
    expect(artificer.system).toContain('UI/UX');
    expect(artificer.system).toContain('write set');
    expect(artificer.system).toContain('guild_report');
    expect(artificer.system).toContain('Never spawn subagents');

    const chronicler = GUILD_AGENTS.chronicler!;
    expect(chronicler.mode).toBe('subagent');
    // Vision lane: read-only, never delegates; model comes from the
    // existing per-agent pin mechanism (agents.chronicler.model).
    expect(chronicler.permissions).toEqual([
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'read', resource: '*.env', effect: 'ask' },
      { action: 'read', resource: '*.env.*', effect: 'ask' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'subagent', resource: '*', effect: 'deny' },
    ]);
    expect(chronicler.system).toContain('read-only');
    expect(chronicler.system).toContain('agents.chronicler.model');
    expect(chronicler.system).toContain('Never spawn subagents');
  });

  it('defines the cartographer /plan interviewer in GUILD_AGENTS', () => {
    const cartographer = GUILD_AGENTS.cartographer!;
    expect(cartographer.mode).toBe('primary');
    expect(cartographer.system).toContain('one question at a time');
    expect(cartographer.system).toContain('recommended option first');
    expect(cartographer.system).toContain('hard approval gate');
    expect(cartographer.system).toContain('classify');
    expect(cartographer.system).not.toContain('whole frontier in one round');
  });

  it('defines the journeyman general-purpose worker in GUILD_AGENTS', () => {
    const journeyman = GUILD_AGENTS.journeyman!;
    expect(journeyman.mode).toBe('subagent');
    expect(journeyman.description).toContain('general-purpose worker');
    // Broad general-agent lane: may edit and shell, never delegates.
    // Host-default base first (last-match-wins keeps the deny below), so
    // unmatched actions do not fall back to `ask` and flood prompts.
    expect(journeyman.permissions).toEqual([
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'read', resource: '*.env', effect: 'ask' },
      { action: 'read', resource: '*.env.*', effect: 'ask' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
      { action: 'edit', resource: '*', effect: 'allow' },
      { action: 'subagent', resource: '*', effect: 'deny' },
    ]);
    expect(journeyman.system).toContain('craft skill');
    expect(journeyman.system).toContain('Never spawn subagents');
  });

  it('prepends host defaults to guildmaster (shell deny last) and scout (external_directory allow last)', () => {
    const guildmaster = GUILD_AGENTS.guildmaster!;
    // Under the `* allow` base the never-shell intent needs an explicit deny.
    expect(guildmaster.permissions).toEqual([
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'read', resource: '*.env', effect: 'ask' },
      { action: 'read', resource: '*.env.*', effect: 'ask' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'subagent', resource: 'general', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
    ]);
    expect(guildmaster.permissions!.at(-1)).toEqual({ action: 'shell', resource: '*', effect: 'deny' });

    const scout = GUILD_AGENTS.scout!;
    expect(scout.permissions).toEqual([
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'read', resource: '*.env', effect: 'ask' },
      { action: 'read', resource: '*.env.*', effect: 'ask' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'shell', resource: 'git status*', effect: 'allow' },
      { action: 'shell', resource: 'git log*', effect: 'allow' },
      { action: 'shell', resource: 'git diff*', effect: 'allow' },
      { action: 'shell', resource: 'gh issue view*', effect: 'allow' },
      { action: 'shell', resource: 'gh issue list*', effect: 'allow' },
      { action: 'shell', resource: 'opencode plugin list*', effect: 'allow' },
      { action: 'shell', resource: 'opencode debug agents*', effect: 'allow' },
      { action: 'subagent', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: '*', effect: 'allow' },
    ]);
    // The scout allow comes AFTER the base `ask`, so external reads do not
    // prompt, while edit/subagent denies still guard the boundary. Shell
    // probe allows follow the shell deny (last match wins); the plugin
    // hook gate remains the authority for which probes may run.
    const scoutPermissions = scout.permissions!;
    const askIndex = scoutPermissions.findIndex(
      (p) => p.action === 'external_directory' && p.effect === 'ask',
    );
    const allowIndex = scoutPermissions.findIndex(
      (p) => p.action === 'external_directory' && p.effect === 'allow',
    );
    expect(askIndex).toBeGreaterThanOrEqual(0);
    expect(allowIndex).toBeGreaterThan(askIndex);
  });

  it('applies agent toggle changes live via config poll and agent reload', async () => {
    const { root } = fixture();
    const updates: string[] = [];
    let reloads = 0;
    let transformCallback: ((editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) | undefined;
    const editor = {
      update: (id: string, fn: (agent: Record<string, unknown>) => void) => {
        const agent: Record<string, unknown> = {};
        fn(agent);
        updates.push(`${id}:hidden=${String(agent.hidden)}`);
      },
    };
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'poll', agentPollMs: 15 },
      location: { directory: root },
      agent: {
        transform: (callback: (editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) => {
          transformCallback = callback;
          callback(editor);
          return { dispose() {} };
        },
        reload: async () => {
          reloads += 1;
          // The host re-applies registered transforms on reload.
          transformCallback?.(editor);
        },
      },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
      shell: { hook: () => ({ dispose() {} }) },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    try {
      expect(updates.some((u) => u === 'construct:hidden=false')).toBe(true);
      const configPath = join(root, '.opencode', 'guildhall.jsonc');
      writeFileSync(configPath, '{ "integrations": { "sandbox": "off" }, "presets": { "default": {} }, "agents": { "construct": false } }', 'utf8');
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !updates.includes('construct:hidden=true')) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(updates).toContain('construct:hidden=true');
      expect(reloads).toBeGreaterThanOrEqual(1);
    } finally {
      cleanup?.();
    }
  });

  it('pins configured agent models and clears them live when removed', async () => {
    const { root } = fixture();
    const drafts = new Map<string, Record<string, unknown>>();
    let reloads = 0;
    let transformCallback: ((editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) | undefined;
    const editor = {
      update: (id: string, fn: (agent: Record<string, unknown>) => void) => {
        const agent = drafts.get(id) ?? {};
        fn(agent);
        drafts.set(id, agent);
      },
    };
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'modelpoll', agentPollMs: 15 },
      location: { directory: root },
      agent: {
        transform: (callback: (editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) => {
          transformCallback = callback;
          callback(editor);
          return { dispose() {} };
        },
        reload: async () => {
          reloads += 1;
          transformCallback?.(editor);
        },
      },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
      shell: { hook: () => ({ dispose() {} }) },
    };
    const configPath = join(root, '.opencode', 'guildhall.jsonc');
    writeFileSync(
      configPath,
      '{ "integrations": { "sandbox": "off" }, "presets": { "default": {} }, "agents": { "construct": { "model": "opencode/big-pickle" }, "scout": { "model": "anthropic/claude-x#high" } } }',
      'utf8',
    );
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    try {
      expect(drafts.get('construct')?.['model']).toEqual({ providerID: 'opencode', id: 'big-pickle' });
      expect(drafts.get('scout')?.['model']).toEqual({ providerID: 'anthropic', id: 'claude-x', variant: 'high' });
      expect(drafts.get('arbiter')?.['model']).toBeUndefined();
      // Remove the construct pin live: the poll must re-apply and clear it.
      writeFileSync(
        configPath,
        '{ "integrations": { "sandbox": "off" }, "presets": { "default": {} }, "agents": { "construct": true, "scout": { "model": "anthropic/claude-x#high" } } }',
        'utf8',
      );
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && drafts.get('construct')?.['model'] !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(reloads).toBeGreaterThanOrEqual(1);
      expect(drafts.get('construct')?.['model']).toBeUndefined();
      expect(drafts.get('scout')?.['model']).toEqual({ providerID: 'anthropic', id: 'claude-x', variant: 'high' });
      // A variant-only edit (`#high` -> `#low`, same bare model) must flip
      // the poll signature (agentModels/agentModelChains carry the suffix)
      // and re-apply live to the registered agent's model.variant.
      writeFileSync(
        configPath,
        '{ "integrations": { "sandbox": "off" }, "presets": { "default": {} }, "agents": { "construct": true, "scout": { "model": "anthropic/claude-x#low" } } }',
        'utf8',
      );
      const variantDeadline = Date.now() + 3000;
      while (
        Date.now() < variantDeadline &&
        (drafts.get('scout')?.['model'] as { variant?: string } | undefined)?.variant !== 'low'
      ) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(drafts.get('scout')?.['model']).toEqual({ providerID: 'anthropic', id: 'claude-x', variant: 'low' });
    } finally {
      cleanup?.();
    }
  }, 30_000);

  describe('free-model visibility (warn-only)', () => {
    /**
     * Mock host for the pricing path: agent drafts are captured, toasts
     * collected, and `model` included only when the test provides one (a
     * host without the model domain is a supported shape).
     */
    function pricingHost(root: string, options: { model?: unknown; agentPollMs?: number } = {}) {
      const drafts = new Map<string, Record<string, unknown>>();
      const toasts: GuildToast[] = [];
      const context = {
        app: { version: '2.4.3' },
        options: { runId: 'pricing', planPath: join(root, 'plan.md'), agentPollMs: options.agentPollMs ?? 0 },
        location: { directory: root },
        ...(options.model !== undefined ? { model: options.model } : {}),
        ui: {
          toast: {
            show: (toast: GuildToast) => {
              toasts.push(toast);
            },
          },
        },
        agent: {
          transform: (
            callback: (editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void,
          ) => {
            callback({
              update: (id, fn) => {
                const agent = drafts.get(id) ?? {};
                fn(agent);
                drafts.set(id, agent);
              },
            });
            return { dispose() {} };
          },
        },
        command: { transform: () => ({ dispose() {} }) },
        session: { hook: () => ({ dispose() {} }) },
        tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
        shell: { hook: () => ({ dispose() {} }) },
      };
      return { context, drafts, toasts };
    }

    const PAID_MODEL_LIST = {
      list: async () => ({
        data: [
          { providerID: 'acme', id: 'expensive', cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }] },
          { providerID: 'acme', id: 'cheap', cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] },
        ],
      }),
    };

    it('warns and toasts once about a paid construct head but still registers it (warn-only)', async () => {
      const { root } = fixture();
      writeFileSync(
        join(root, '.opencode', 'guildhall.jsonc'),
        JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: { construct: { model: ['acme/expensive', 'acme/cheap'] } },
          presets: { default: {} },
        }),
        'utf8',
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const host = pricingHost(root, { model: PAID_MODEL_LIST, agentPollMs: 15 });
      const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
      try {
        // Warn-only: the paid head is still the registered model pin.
        expect(host.drafts.get('construct')?.['model']).toEqual({ providerID: 'acme', id: 'expensive' });
        // Several polls run with an unchanged report: warn/toast stay once.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(host.toasts.filter((toast) => toast.message.includes('paid model'))).toHaveLength(1);
        expect(host.toasts.find((toast) => toast.message.includes('paid model'))?.variant).toBe('warning');
        expect(warn.mock.calls.filter(([line]) => String(line).includes('paid model'))).toHaveLength(1);
        // The all-zero tail model is not reported.
        expect(host.toasts.some((toast) => toast.message.includes('acme/cheap'))).toBe(false);
      } finally {
        cleanup?.();
        warn.mockRestore();
      }
    }, 30_000);

    it('keeps the config and warns when the host has no model domain', async () => {
      const { root } = fixture();
      writeFileSync(
        join(root, '.opencode', 'guildhall.jsonc'),
        JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: { construct: { model: 'acme/mystery' } },
          presets: { default: {} },
        }),
        'utf8',
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const host = pricingHost(root);
      const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
      try {
        // Unchanged config: the pin is still registered.
        expect(host.drafts.get('construct')?.['model']).toEqual({ providerID: 'acme', id: 'mystery' });
        expect(
          warn.mock.calls.some(
            ([line]) => String(line).includes('model pricing unknown') && String(line).includes('acme/mystery'),
          ),
        ).toBe(true);
        expect(host.toasts.filter((toast) => toast.message.includes('model pricing unknown'))).toHaveLength(1);
      } finally {
        cleanup?.();
        warn.mockRestore();
      }
    }, 30_000);

    it('keeps the config and warns when the pricing registry rejects', async () => {
      const { root } = fixture();
      writeFileSync(
        join(root, '.opencode', 'guildhall.jsonc'),
        JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: { construct: { model: 'acme/mystery' } },
          presets: { default: {} },
        }),
        'utf8',
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const host = pricingHost(root, {
        model: {
          list: async () => {
            throw new Error('registry down');
          },
        },
      });
      const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
      try {
        expect(host.drafts.get('construct')?.['model']).toEqual({ providerID: 'acme', id: 'mystery' });
        expect(warn.mock.calls.some(([line]) => String(line).includes('model pricing unknown'))).toBe(true);
      } finally {
        cleanup?.();
        warn.mockRestore();
      }
    }, 30_000);

    it('records paid_model_configured on a run seeded after a paid report', async () => {
      const { root } = fixture();
      writeFileSync(
        join(root, '.opencode', 'guildhall.jsonc'),
        JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: { construct: { model: 'acme/expensive' } },
          presets: { default: {} },
        }),
        'utf8',
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const host = pricingHost(root, { model: PAID_MODEL_LIST });
      const added: { name: string; execute: (i: Record<string, unknown>, c: Record<string, unknown>) => Promise<{ output: string }> }[] = [];
      (host.context as Record<string, unknown>)['tool'] = {
        transform: (callback: (editor: { add(tool: unknown): void }) => void) => {
          callback({ add: (entry) => added.push(entry as (typeof added)[number]) });
        },
        hook: () => ({ dispose() {} }),
      };
      const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
      try {
        const graph = added.find((tool) => tool.name === 'guild_graph')!;
        await graph.execute({ action: 'next' }, {});
        const status = await graph.execute({ action: 'status' }, {});
        expect(status.output).toContain('paid_model_configured');
        expect(status.output).not.toContain('unknown_model_pricing');
      } finally {
        cleanup?.();
        warn.mockRestore();
      }
    }, 30_000);

    it('drops an unsupported variant to the host default at setup, keeping supported and catalog-miss variants', async () => {
      const { root } = fixture();
      writeFileSync(
        join(root, '.opencode', 'guildhall.jsonc'),
        JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: {
            construct: { model: 'acme/no-variants#high' },
            scout: { model: 'acme/supports#high' },
            arbiter: { model: 'acme/no-field#high' },
            guildmaster: { model: 'acme/mystery#high' },
          },
          presets: { default: {} },
        }),
        'utf8',
      );
      const zeroCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const host = pricingHost(root, {
        model: {
          list: async () => ({
            data: [
              // Present-but-empty `variants: []` is authoritative: NO variants.
              { providerID: 'acme', id: 'no-variants', cost: zeroCost, variants: [] },
              { providerID: 'acme', id: 'supports', cost: zeroCost, variants: [{ id: 'high' }, { id: 'low' }] },
              // No `variants` field at all: per-model catalog miss (fail-open).
              { providerID: 'acme', id: 'no-field', cost: zeroCost },
            ],
          }),
        },
      });
      const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
      try {
        // Unsupported (empty-variant model): registered bare, no variant key.
        expect(host.drafts.get('construct')?.['model']).toEqual({ providerID: 'acme', id: 'no-variants' });
        // Supported variant preserved (muse-ember-style preset shape).
        expect(host.drafts.get('scout')?.['model']).toEqual({ providerID: 'acme', id: 'supports', variant: 'high' });
        // Variants-field-absent catalog entry: preserved (fail-open).
        expect(host.drafts.get('arbiter')?.['model']).toEqual({ providerID: 'acme', id: 'no-field', variant: 'high' });
        // Model absent from the catalog entirely: preserved (fail-open).
        expect(host.drafts.get('guildmaster')?.['model']).toEqual({ providerID: 'acme', id: 'mystery', variant: 'high' });
        // The rewrite is visible, never silent: one warn + one warning toast.
        expect(
          warn.mock.calls.some(
            ([line]) =>
              String(line).includes('unsupported model variant(s) rewritten') &&
              String(line).includes('acme/no-variants#high -> acme/no-variants'),
          ),
        ).toBe(true);
        expect(host.toasts.filter((toast) => toast.message.includes('unsupported model variant(s) rewritten'))).toHaveLength(1);
      } finally {
        cleanup?.();
        warn.mockRestore();
      }
    }, 30_000);

    it('demotes an unsupported variant to the nearest lower supported ladder variant at setup', async () => {
      const { root } = fixture();
      writeFileSync(
        join(root, '.opencode', 'guildhall.jsonc'),
        JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: {
            // max -> xhigh: nearest supported rung below max.
            guildmaster: { model: 'acme/xl#max' },
            // max -> high: xhigh and medium unsupported, skipped.
            scout: { model: 'acme/gap#max' },
            // low on a max-only model: no lower supported rung -> bare.
            construct: { model: 'acme/onlymax#low' },
            // Off-ladder variant id cannot be ranked -> bare.
            arbiter: { model: 'acme/known#turbo' },
          },
          presets: { default: {} },
        }),
        'utf8',
      );
      const zeroCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const host = pricingHost(root, {
        model: {
          list: async () => ({
            data: [
              {
                providerID: 'acme',
                id: 'xl',
                cost: zeroCost,
                variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }],
              },
              { providerID: 'acme', id: 'gap', cost: zeroCost, variants: [{ id: 'low' }, { id: 'high' }] },
              { providerID: 'acme', id: 'onlymax', cost: zeroCost, variants: [{ id: 'max' }] },
              { providerID: 'acme', id: 'known', cost: zeroCost, variants: [{ id: 'low' }, { id: 'high' }] },
            ],
          }),
        },
      });
      const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
      try {
        expect(host.drafts.get('guildmaster')?.['model']).toEqual({ providerID: 'acme', id: 'xl', variant: 'xhigh' });
        expect(host.drafts.get('scout')?.['model']).toEqual({ providerID: 'acme', id: 'gap', variant: 'high' });
        expect(host.drafts.get('construct')?.['model']).toEqual({ providerID: 'acme', id: 'onlymax' });
        expect(host.drafts.get('arbiter')?.['model']).toEqual({ providerID: 'acme', id: 'known' });
        expect(
          warn.mock.calls.some(
            ([line]) =>
              String(line).includes('unsupported model variant(s) rewritten') &&
              String(line).includes('acme/xl#max -> acme/xl#xhigh'),
          ),
        ).toBe(true);
        const toasts = host.toasts.filter((toast) =>
          toast.message.includes('unsupported model variant(s) rewritten'),
        );
        expect(toasts).toHaveLength(1);
        expect(toasts[0]?.message).toContain('acme/gap#max -> acme/gap#high');
        expect(toasts[0]?.message).toContain('acme/onlymax#low -> acme/onlymax');
      } finally {
        cleanup?.();
        warn.mockRestore();
      }
    }, 30_000);

    it('reads the catalog from one model.list call: empty variants authoritative, absent field and rejection fail open', async () => {
      const zeroCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
      const catalog = await readModelCatalog({
        model: {
          list: async () => ({
            data: [
              { providerID: 'acme', id: 'no-variants', cost: zeroCost, variants: [] },
              { providerID: 'opencode', id: 'muse-ember-1.1-free', cost: zeroCost, variants: [{ id: 'high' }, { id: 'low' }] },
              { providerID: 'acme', id: 'no-field', cost: zeroCost },
            ],
          }),
        },
      });
      expect(catalog.variants.get('acme/no-variants')).toEqual(new Set());
      expect(catalog.variants.get('opencode/muse-ember-1.1-free')).toEqual(new Set(['high', 'low']));
      expect(catalog.variants.has('acme/no-field')).toBe(false);
      expect(catalog.variants.has('acme/mystery')).toBe(false);

      const rejected = await readModelCatalog({
        model: {
          list: async () => {
            throw new Error('registry down');
          },
        },
      });
      expect(rejected.pricing.size).toBe(0);
      expect(rejected.variants.size).toBe(0);
      expect(await readModelCatalog({})).toEqual({ pricing: new Map(), variants: new Map() });
    });

    it('strips every configured surface on a copy (heads == chain[0], deduped), composing with agent-level variants, never mutating', () => {
      const { config } = resolveGuildhallConfig([
        {
          source: 'test.jsonc',
          text: JSON.stringify({
            tiers: {
              standard: {
                models: [
                  'acme/no-variants#high',
                  'acme/no-variants',
                  'acme/supports#high',
                  'acme/mystery#high',
                  'acme/ladder#max',
                  'acme/ladder#xhigh',
                ],
              },
            },
            // Neutralize the auto-active built-in default: this test strips
            // variants from exactly the surfaces configured here.
            presets: { default: {} },
            agents: {
              // Agent-level variant normalized by core, then stripped here.
              construct: { model: 'acme/no-variants', variant: 'high' },
              // Agent-level variant on a supporting model survives the strip.
              scout: { model: 'acme/supports', variant: 'high' },
              arbiter: { model: ['acme/no-variants#high', 'acme/no-variants', 'acme/supports#low'] },
              // Chain mixing a demoted head and a dropped fallback.
              guildmaster: { model: ['acme/ladder#max', 'acme/no-variants#low'] },
              'custom-x': {
                description: 'X helper.',
                system: 'You are X.',
                model: 'acme/no-variants#low',
                variant: 'low',
              },
              'custom-y': {
                description: 'Y helper.',
                system: 'You are Y.',
                model: 'acme/supports#high',
                variant: 'high',
              },
            },
          }),
        },
      ]);
      const supported = new Map<string, ReadonlySet<string>>([
        ['acme/no-variants', new Set<string>()],
        ['acme/supports', new Set(['high', 'low'])],
        ['acme/ladder', new Set(['low', 'medium', 'high', 'xhigh'])],
      ]);
      const { config: strippedConfig, stripped } = stripUnsupportedVariantsFromConfig(config, supported);

      // The duplicate ladder entries collapse to the demoted variant.
      expect(strippedConfig.tiers.standard.models).toEqual([
        'acme/no-variants',
        'acme/supports#high',
        'acme/mystery#high',
        'acme/ladder#xhigh',
      ]);
      expect(strippedConfig.agentModels.construct).toBe('acme/no-variants');
      expect(strippedConfig.agentModelChains?.['construct']).toEqual(['acme/no-variants']);
      expect(strippedConfig.agentModels.scout).toBe('acme/supports#high');
      expect(strippedConfig.agentModelChains?.['arbiter']).toEqual(['acme/no-variants', 'acme/supports#low']);
      expect(strippedConfig.agentModels.arbiter).toBe(strippedConfig.agentModelChains?.['arbiter']?.[0]);
      expect(strippedConfig.agentModelChains?.['guildmaster']).toEqual(['acme/ladder#xhigh', 'acme/no-variants']);
      expect(strippedConfig.agentModels.guildmaster).toBe(strippedConfig.agentModelChains?.['guildmaster']?.[0]);
      expect(strippedConfig.agentModels.guildmaster).toBe('acme/ladder#xhigh');
      expect(strippedConfig.customAgents['custom-x']?.model).toBe('acme/no-variants');
      expect(strippedConfig.customAgents['custom-x']?.variant).toBeUndefined();
      expect(strippedConfig.customAgents['custom-y']?.model).toBe('acme/supports#high');
      expect(strippedConfig.customAgents['custom-y']?.variant).toBe('high');
      expect(stripped.some((entry) => entry.from === 'acme/no-variants#high' && entry.to === 'acme/no-variants')).toBe(true);
      expect(stripped).toContainEqual({
        path: 'tiers.standard.models[4]',
        from: 'acme/ladder#max',
        to: 'acme/ladder#xhigh',
      });
      // Never mutates the shared cached candidate.
      expect(config.tiers.standard.models[0]).toBe('acme/no-variants#high');
      expect(config.tiers.standard.models[4]).toBe('acme/ladder#max');
      expect(config.agentModels.construct).toBe('acme/no-variants#high');
      expect(config.agentModels.guildmaster).toBe('acme/ladder#max');
      expect(config.customAgents['custom-x']?.variant).toBe('low');

      // A learned runtime rejection drops even a catalog-miss variant.
      const learned = stripUnsupportedVariantsFromConfig(
        config,
        supported,
        new Set(['acme/mystery#high']),
      );
      expect(learned.config.tiers.standard.models).toContain('acme/mystery');
      expect(learned.config.tiers.standard.models).not.toContain('acme/mystery#high');
    });
  });

  /**
   * Array agent models resolve to a per-agent chain plus a head pin only
   * once the core config understands them; on a core predating that, the
   * file-based tests below skip (the dispatch-level combined-chain tests in
   * dispatch.test.ts cover the same logic against constructed configs).
   */
  function arrayAgentModelsSupported(): boolean {
    try {
      const { config } = resolveGuildhallConfig([
        {
          source: 'probe.jsonc',
          text: '{ "agents": { "construct": { "model": ["opencode/a-model", "opencode/b-model"] } } }',
        },
      ]);
      return (
        agentModelChainFor(config, 'construct')?.length === 2 &&
        (config.agentModels as Record<string, unknown>)['construct'] === 'opencode/a-model'
      );
    } catch {
      return false;
    }
  }

  it('execute.before sets input.model from the agent chain head (arbiter review included)', async () => {
    if (!arrayAgentModelsSupported()) {
      console.warn('agent-chain execute.before test skipped: resolved config predates array agent models');
      return;
    }
    const { root } = fixture();
    const configPath = join(root, '.opencode', 'guildhall.jsonc');
    writeFileSync(
      configPath,
      JSON.stringify({
        integrations: { sandbox: 'off' },
        agents: {
          construct: { model: ['opencode/a-model#high', 'opencode/b-model'] },
          arbiter: { model: ['opencode/r-model#max', 'opencode/r2-model'] },
        },
      }),
      'utf8',
    );
    const hooks = new Map<string, (event: never) => unknown>();
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'agentchain', agentPollMs: 0 },
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: {
        transform: () => ({ dispose() {} }),
        hook: (name: string, callback: (event: never) => unknown) => {
          hooks.set(name, callback);
          return { dispose() {} };
        },
      },
      shell: { hook: () => ({ dispose() {} }) },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    try {
      const before = hooks.get('execute.before')!;
      const dispatchOnce = async (id: string, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
        await before({
          tool: 'subagent',
          id,
          sessionID: 'gm',
          agent: 'guildmaster',
          messageID: 'm1',
          input,
        } as never);
        return input;
      };
      // failures=0 -> agent chain head, via the input's target agent.
      const constructInput = await dispatchOnce('c1', {
        prompt: '# Task a (construct, standard tier)\nbody',
        agent: 'construct',
      });
      // The hook sets the normalized ref verbatim — suffix included (host
      // Model.Ref.parse splits it, schema dist/model.js:18-32; driver
      // handling of undefined variants is unverified — see plugin.ts).
      expect(constructInput.model).toBe('opencode/a-model#high');
      // No input agent: the brief role routes to the same construct chain.
      const constructRoleInput = await dispatchOnce('c2', { prompt: '# Task a (construct, standard tier)\nbody' });
      expect(constructRoleInput.model).toBe('opencode/a-model#high');
      // Review dispatches hit the arbiter chain (variant included), not construct's.
      const reviewInput = await dispatchOnce('c3', { prompt: '# Review a (arbiter, deep tier)\nbody' });
      expect(reviewInput.model).toBe('opencode/r-model#max');

      // An ad-hoc prompt (no brief to parse) to a configured Guildhall agent
      // still starts on the agent's MAIN model: the dispatcher session may
      // have inherited a previously failover-switched model. The stamped
      // value is the chain-head STRING, the form the installed host's
      // subagent tool schema accepts (and the parsed-brief path assigns).
      const adHoc = await dispatchOnce('c4', { prompt: 'just help out', agent: 'construct' });
      expect(typeof adHoc.model).toBe('string');
      expect(adHoc.model).toBe('opencode/a-model#high');
      // An explicit caller-supplied model is never overridden.
      const explicit = await dispatchOnce('c5', {
        prompt: 'just help out',
        agent: 'construct',
        model: 'opencode/chosen',
      });
      expect(explicit.model).toBe('opencode/chosen');
      // Unknown agents (and prompts with no agent) stay untouched.
      const stranger = await dispatchOnce('c6', { prompt: 'just help out', agent: 'not-guildhall' });
      expect(stranger.model).toBeUndefined();
      const anonymous = await dispatchOnce('c7', { prompt: 'just help out' });
      expect(anonymous.model).toBeUndefined();
    } finally {
      cleanup?.();
    }
  }, 30_000);

  it('registers only the head of an array-model agent as its host model pin', async () => {
    if (!arrayAgentModelsSupported()) {
      console.warn('array-model pin registration test skipped: resolved config predates array agent models');
      return;
    }
    const { root } = fixture();
    const configPath = join(root, '.opencode', 'guildhall.jsonc');
    writeFileSync(
      configPath,
      JSON.stringify({
        integrations: { sandbox: 'off' },
        agents: {
          construct: { model: ['opencode/a-model#high', 'opencode/b-model'] },
          myagent: {
            description: 'Helper.',
            system: 'You help.',
            model: ['opencode/c-model#low', 'opencode/c2-model'],
          },
        },
      }),
      'utf8',
    );
    const drafts = new Map<string, Record<string, unknown>>();
    const editor = {
      update: (id: string, fn: (agent: Record<string, unknown>) => void) => {
        const agent = drafts.get(id) ?? {};
        fn(agent);
        drafts.set(id, agent);
      },
    };
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'arraypin', agentPollMs: 0 },
      location: { directory: root },
      agent: {
        transform: (callback: (editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) => {
          callback(editor);
          return { dispose() {} };
        },
      },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
      shell: { hook: () => ({ dispose() {} }) },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    try {
      // Built-in: chain head only, as a host ModelRef — a head carrying
      // `#variant` lands in agent.model.variant via parseModelRef.
      expect(drafts.get('construct')?.['model']).toEqual({ providerID: 'opencode', id: 'a-model', variant: 'high' });
      // Custom: definition.model carries the head the same way.
      expect(drafts.get('myagent')?.['model']).toEqual({ providerID: 'opencode', id: 'c-model', variant: 'low' });
    } finally {
      cleanup?.();
    }
  }, 30_000);

  it('applies a fallback-only agent chain edit live through the config poll', async () => {
    if (!arrayAgentModelsSupported()) {
      console.warn('agent-chain poll test skipped: resolved config predates array agent models');
      return;
    }
    const { root } = fixture();
    const configPath = join(root, '.opencode', 'guildhall.jsonc');
    // No model configured first: no agent chain and no tier chain, so
    // dispatches pass through with no input.model (the undefined baseline).
    writeFileSync(configPath, '{ "integrations": { "sandbox": "off" } }', 'utf8');
    const hooks = new Map<string, (event: never) => unknown>();
    let reloads = 0;
    let transformCallback:
      | ((editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void)
      | undefined;
    const editor = {
      update: (id: string, fn: (agent: Record<string, unknown>) => void) => {
        const agent: Record<string, unknown> = {};
        fn(agent);
        void id;
      },
    };
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'chainpoll', agentPollMs: 15 },
      location: { directory: root },
      agent: {
        transform: (callback: (editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) => {
          transformCallback = callback;
          callback(editor);
          return { dispose() {} };
        },
        reload: async () => {
          reloads += 1;
          transformCallback?.(editor);
        },
      },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: {
        transform: () => ({ dispose() {} }),
        hook: (name: string, callback: (event: never) => unknown) => {
          hooks.set(name, callback);
          return { dispose() {} };
        },
      },
      shell: { hook: () => ({ dispose() {} }) },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    try {
      const before = hooks.get('execute.before')!;
      const dispatchOnce = async (id: string): Promise<Record<string, unknown>> => {
        const input: Record<string, unknown> = { prompt: '# Task a (construct, standard tier)\nbody' };
        await before({
          tool: 'subagent',
          id,
          sessionID: 'gm',
          agent: 'guildmaster',
          messageID: 'm1',
          input,
        } as never);
        return input;
      };
      expect((await dispatchOnce('p1')).model).toBeUndefined();
      let callSeq = 2;
      const dispatchUntilModel = async (want: string): Promise<unknown> => {
        const deadline = Date.now() + 3000;
        let model: unknown;
        while (Date.now() < deadline) {
          model = (await dispatchOnce(`p${(callSeq += 1)}`)).model;
          if (model === want) break;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        return model;
      };
      // Scalar model: resolves to a one-element agentModelChains entry, so
      // the first post-poll dispatch explicitly picks its head.
      writeFileSync(
        configPath,
        '{ "integrations": { "sandbox": "off" }, "agents": { "construct": { "model": "opencode/a-model" } } }',
        'utf8',
      );
      expect(await dispatchUntilModel('opencode/a-model')).toBe('opencode/a-model');
      expect(reloads).toBeGreaterThanOrEqual(1);
      const reloadsAfterScalar = reloads;
      // Fallback-only edit: head pin and tiers unchanged, chain tail
      // appears. Only the agentModelChains signature field can flip the
      // poll (and chainsOn) for this edit.
      writeFileSync(
        configPath,
        '{ "integrations": { "sandbox": "off" }, "agents": { "construct": { "model": ["opencode/a-model", "opencode/b-model"] } } }',
        'utf8',
      );
      const reloadDeadline = Date.now() + 3000;
      while (Date.now() < reloadDeadline && reloads <= reloadsAfterScalar) {
        await dispatchOnce(`p${(callSeq += 1)}`);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(reloads).toBeGreaterThan(reloadsAfterScalar);
      expect((await dispatchOnce(`p${(callSeq += 1)}`)).model).toBe('opencode/a-model');
    } finally {
      cleanup?.();
    }
  }, 30_000);

  describe('retry-hook automatic fallback', () => {
    type RetryDecision = { retry: false } | { retry: true; delay: number };
    interface RetryEvent {
      sessionID: string;
      agent: string;
      model: { providerID: string; id: string; variant?: string };
      error: unknown;
      attempt: number;
      decision: RetryDecision;
    }
    interface SwitchCall {
      sessionID: string;
      model: unknown;
    }

    const AGENT_CHAIN_CONFIG = JSON.stringify({
      integrations: { sandbox: 'off' },
      agents: { construct: { model: ['opencode/a-model', 'opencode/b-model#high', 'opencode/c-model'] } },
      presets: { default: {} },
    });
    const SINGLE_MODEL_CONFIG = JSON.stringify({
      integrations: { sandbox: 'off' },
      agents: { construct: { model: ['opencode/a-model'] } },
      presets: { default: {} },
    });
    const TIER_ONLY_CONFIG = JSON.stringify({
      integrations: { sandbox: 'off' },
      tiers: { standard: { models: ['opencode/t1-model', 'opencode/t2-model'] } },
      presets: { default: {} },
    });
    const providerError = { type: 'provider.rate_limit', message: '429 rate limited' };

    function retryEvent(
      sessionID: string,
      modelID: string,
      decision: RetryDecision,
      error: unknown = providerError,
      variant?: string,
      agent = 'construct',
    ): RetryEvent {
      return {
        sessionID,
        agent,
        model: { providerID: 'opencode', id: modelID, ...(variant ? { variant } : {}) },
        error,
        attempt: 0,
        decision,
      };
    }

    const CUSTOM_CHAIN_CONFIG = JSON.stringify({
      integrations: { sandbox: 'off' },
      agents: {
        'helper-x': {
          description: 'Helper X: assists.',
          system: 'You are Helper X. Assist.',
          model: ['opencode/cx-a', 'opencode/cx-b'],
        },
      },
    });

    /** Fallback diagnostics lines written under a mock host's temp workspace. */
    function readFallbackDebug(root: string): Array<Record<string, unknown>> {
      const path = fallbackDebugLogPath(root);
      if (!existsSync(path)) return [];
      return readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    }

    /**
     * Mock host capturing the session `retry` hook and a `switchModel` spy,
     * with a real execute.before/after dispatch binding a child session.
     */
    async function retryHost(
      configText: string,
      switchImpl?: (input: SwitchCall) => Promise<unknown>,
      opts?: { withEvents?: boolean },
    ) {
      const { root } = fixture();
      writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), configText, 'utf8');
      const toolHooks = new Map<string, (event: never) => unknown>();
      const sessionHooks = new Map<string, (event: never) => unknown>();
      const switches: SwitchCall[] = [];
      // Broadcast event stream (one queue per subscriber): the plugin opens
      // separate subscriptions for session.deleted and session.execution.*.
      const eventSubscribers = new Set<{ queue: unknown[]; wake?: () => void }>();
      const pushEvent = (event: unknown) => {
        for (const sub of eventSubscribers) {
          sub.queue.push(event);
          sub.wake?.();
        }
      };
      const subscribe = () => {
        const sub: { queue: unknown[]; wake?: () => void } = { queue: [] };
        eventSubscribers.add(sub);
        return (async function* () {
          try {
            for (;;) {
              if (sub.queue.length === 0) {
                await new Promise<void>((resolve) => {
                  sub.wake = resolve;
                });
              }
              const nextEvent = sub.queue.shift();
              if (nextEvent === null) return;
              yield nextEvent;
            }
          } finally {
            eventSubscribers.delete(sub);
          }
        })();
      };
      const context = {
        app: { version: '2.4.3' },
        options: { runId: 'retry-fallback', agentPollMs: 0 },
        location: { directory: root },
        agent: { transform: () => ({ dispose() {} }) },
        command: { transform: () => ({ dispose() {} }) },
        session: {
          hook: (name: string, callback: (event: never) => unknown) => {
            sessionHooks.set(name, callback);
            return { dispose() {} };
          },
          prompt: async () => undefined,
          switchModel: async (input: SwitchCall) => {
            switches.push(input);
            if (switchImpl) await switchImpl(input);
          },
        },
        tool: {
          transform: () => ({ dispose() {} }),
          hook: (name: string, callback: (event: never) => unknown) => {
            toolHooks.set(name, callback);
            return { dispose() {} };
          },
        },
        shell: { hook: () => ({ dispose() {} }) },
        ...(opts?.withEvents ? { event: { subscribe } } : {}),
      };
      const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
      const before = toolHooks.get('execute.before')!;
      const after = toolHooks.get('execute.after')!;
      let seq = 0;
      const dispatch = async (childSessionID: string, agent?: string): Promise<Record<string, unknown>> => {
        seq += 1;
        const id = `retry-call-${seq}`;
        const input: Record<string, unknown> = {
          prompt: '# Task a (construct, standard tier)\nbody',
          ...(agent ? { agent } : {}),
        };
        await before({
          tool: 'subagent',
          id,
          sessionID: 'gm',
          agent: 'guildmaster',
          messageID: 'm1',
          input,
        } as never);
        await after({
          tool: 'subagent',
          id,
          sessionID: 'gm',
          agent: 'guildmaster',
          messageID: 'm1',
          input,
          status: 'completed',
          result: { sessionID: childSessionID },
        } as never);
        return input;
      };
      return { dispatch, switches, cleanup, retryHook: sessionHooks.get('retry')!, root, pushEvent };
    }

    it('(a) provider error on a bound node switches to the next chain entry and keeps a host retry decision', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        expect(h.retryHook).toBeDefined();
        const input = await h.dispatch('ses_child', 'construct');
        expect(input.model).toBe('opencode/a-model');
        const event = retryEvent('ses_child', 'a-model', { retry: true, delay: 123 });
        await h.retryHook(event as never);
        expect(h.switches).toEqual([
          { sessionID: 'ses_child', model: { providerID: 'opencode', id: 'b-model', variant: 'high' } },
        ]);
        expect(event.decision).toEqual({ retry: true, delay: 123 });
      } finally {
        h.cleanup?.();
      }
    });

    it('(b) a second provider retry advances again (tried set)', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        await h.dispatch('ses_child', 'construct');
        await h.retryHook(retryEvent('ses_child', 'a-model', { retry: true, delay: 10 }) as never);
        await h.retryHook(
          retryEvent('ses_child', 'b-model', { retry: true, delay: 10 }, providerError, 'high') as never,
        );
        expect(h.switches.map((call) => call.model)).toEqual([
          { providerID: 'opencode', id: 'b-model', variant: 'high' },
          { providerID: 'opencode', id: 'c-model' },
        ]);
      } finally {
        h.cleanup?.();
      }
    });

    it('(c) provider error with host {retry:false} flips the decision to {retry:true, delay:500} when a next entry exists', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        await h.dispatch('ses_child', 'construct');
        const event = retryEvent('ses_child', 'a-model', { retry: false });
        await h.retryHook(event as never);
        expect(h.switches).toHaveLength(1);
        expect(event.decision).toEqual({ retry: true, delay: 500 });
      } finally {
        h.cleanup?.();
      }
    });

    it('(d) non-provider error: no switchModel, decision untouched', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        await h.dispatch('ses_child', 'construct');
        const event = retryEvent('ses_child', 'a-model', { retry: false }, {
          type: 'request.invalid',
          message: 'invalid request',
        });
        await h.retryHook(event as never);
        expect(h.switches).toEqual([]);
        expect(event.decision).toEqual({ retry: false });
      } finally {
        h.cleanup?.();
      }
    });

    it('(d2) variant rejection: switches the SAME model to bare (no chain entry consumed), then provider fallback advances', async () => {
      const h = await retryHost(
        JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: { construct: { model: ['opencode/a-model#high', 'opencode/b-model#high', 'opencode/c-model'] } },
          presets: { default: {} },
        }),
      );
      try {
        const input = await h.dispatch('ses_child', 'construct');
        expect(input.model).toBe('opencode/a-model#high');
        const event = retryEvent(
          'ses_child',
          'a-model',
          { retry: false },
          { message: 'Model "opencode/a-model" has no variants. Omit the variant.' },
          'high',
        );
        await h.retryHook(event as never);
        // Bare same-model switch (NOT the next chain entry), delay capped.
        expect(h.switches).toEqual([
          { sessionID: 'ses_child', model: { providerID: 'opencode', id: 'a-model' } },
        ]);
        expect(event.decision).toEqual({ retry: true, delay: 500 });

        // A later provider failure on the bare model advances normally.
        await h.retryHook(
          retryEvent('ses_child', 'a-model', { retry: true, delay: 10 }) as never,
        );
        expect(h.switches.map((call) => call.model)).toEqual([
          { providerID: 'opencode', id: 'a-model' },
          { providerID: 'opencode', id: 'b-model', variant: 'high' },
        ]);
      } finally {
        h.cleanup?.();
      }
    });

    it('(e) unbound session with a configured agent: foreground retry switches to the next agent-chain entry and flips the decision', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        await h.dispatch('ses_child', 'construct');
        const event = retryEvent('ses_unknown', 'a-model', { retry: false });
        await h.retryHook(event as never);
        expect(h.switches).toEqual([
          { sessionID: 'ses_unknown', model: { providerID: 'opencode', id: 'b-model', variant: 'high' } },
        ]);
        expect(event.decision).toEqual({ retry: true, delay: 500 });
      } finally {
        h.cleanup?.();
      }
    });

    it('(e2) unbound session with an unknown agent: no switchModel, decision untouched', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        const event = retryEvent('ses_unknown', 'a-model', { retry: false }, providerError, undefined, 'not-guildhall');
        await h.retryHook(event as never);
        expect(h.switches).toEqual([]);
        expect(event.decision).toEqual({ retry: false });
      } finally {
        h.cleanup?.();
      }
    });

    it('(f) exhausted chain: no switchModel, decision untouched', async () => {
      const h = await retryHost(SINGLE_MODEL_CONFIG);
      try {
        const input = await h.dispatch('ses_child', 'construct');
        expect(input.model).toBe('opencode/a-model');
        const event = retryEvent('ses_child', 'a-model', { retry: false });
        await h.retryHook(event as never);
        expect(h.switches).toEqual([]);
        expect(event.decision).toEqual({ retry: false });
      } finally {
        h.cleanup?.();
      }
    });

    it('(g) no agent chain, tier chain only: uses the tier models', async () => {
      const h = await retryHost(TIER_ONLY_CONFIG);
      try {
        const input = await h.dispatch('ses_child', 'construct');
        expect(input.model).toBe('opencode/t1-model');
        const event = retryEvent('ses_child', 't1-model', { retry: true, delay: 10 });
        await h.retryHook(event as never);
        expect(h.switches).toEqual([
          { sessionID: 'ses_child', model: { providerID: 'opencode', id: 't2-model' } },
        ]);
        expect(event.decision).toEqual({ retry: true, delay: 10 });
      } finally {
        h.cleanup?.();
      }
    });

    it('(h) switchModel rejection is swallowed (hook does not throw, decision untouched)', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG, async () => {
        throw new Error('switch down');
      });
      try {
        await h.dispatch('ses_child', 'construct');
        const event = retryEvent('ses_child', 'a-model', { retry: false });
        await expect(h.retryHook(event as never)).resolves.toBeUndefined();
        expect(h.switches).toHaveLength(1);
        expect(event.decision).toEqual({ retry: false });
      } finally {
        h.cleanup?.();
      }
    });

    it('(h) switchModel timeout is swallowed (hook does not throw or hang)', { timeout: 30_000 }, async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG, () => new Promise<unknown>(() => undefined));
      try {
        await h.dispatch('ses_child', 'construct');
        const event = retryEvent('ses_child', 'a-model', { retry: true, delay: 10 });
        await expect(h.retryHook(event as never)).resolves.toBeUndefined();
        expect(h.switches).toHaveLength(1);
        expect(event.decision).toEqual({ retry: true, delay: 10 });
      } finally {
        h.cleanup?.();
      }
    });

    it('(i) bound retry after a dispatch with no input.agent: the role-resolved agent chain still steers', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        // execute.before resolves the dispatch agent from the brief role
        // (construct) even though the host subagent input names no agent.
        const input = await h.dispatch('ses_child');
        expect(input.model).toBe('opencode/a-model');
        const event = retryEvent('ses_child', 'a-model', { retry: true, delay: 123 });
        await h.retryHook(event as never);
        expect(h.switches).toEqual([
          { sessionID: 'ses_child', model: { providerID: 'opencode', id: 'b-model', variant: 'high' } },
        ]);
      } finally {
        h.cleanup?.();
      }
    });

    it('(ii) a multi-hour host retryAfter is capped after a successful switch', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        await h.dispatch('ses_child', 'construct');
        const event = retryEvent('ses_child', 'a-model', { retry: true, delay: 3_600_000 });
        await h.retryHook(event as never);
        expect(h.switches).toHaveLength(1);
        expect(event.decision).toEqual({ retry: true, delay: 500 });
      } finally {
        h.cleanup?.();
      }
    });

    it('(iii) unbound free-limit error steers the agent chain resolved from the real config', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        const freeLimit = {
          type: 'provider.free-limit',
          status: 429,
          message:
            'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
        };
        const event = retryEvent('ses_unknown', 'a-model', { retry: true, delay: 3_600_000 }, freeLimit);
        await h.retryHook(event as never);
        expect(h.switches).toEqual([
          { sessionID: 'ses_unknown', model: { providerID: 'opencode', id: 'b-model', variant: 'high' } },
        ]);
        expect(event.decision).toEqual({ retry: true, delay: 500 });
      } finally {
        h.cleanup?.();
      }
    });

    const until = async (fn: () => boolean): Promise<void> => {
      for (let i = 0; i < 200; i += 1) {
        if (fn()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error('condition not met');
    };

    it('(j) restores the chain head after a successful execution; the next episode advances from the head again', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG, undefined, { withEvents: true });
      try {
        await h.dispatch('ses_child', 'construct');
        await h.retryHook(retryEvent('ses_child', 'a-model', { retry: true, delay: 10 }) as never);
        expect(h.switches.map((call) => call.model)).toEqual([
          { providerID: 'opencode', id: 'b-model', variant: 'high' },
        ]);
        h.pushEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_child' } });
        await until(() => h.switches.length === 2);
        expect(h.switches[1]).toEqual({
          sessionID: 'ses_child',
          model: { providerID: 'opencode', id: 'a-model' },
        });
        // Fresh episode: the same next entry, never chain[2].
        await h.retryHook(retryEvent('ses_child', 'a-model', { retry: true, delay: 10 }) as never);
        expect(h.switches[2]).toEqual({
          sessionID: 'ses_child',
          model: { providerID: 'opencode', id: 'b-model', variant: 'high' },
        });
      } finally {
        h.cleanup?.();
      }
    });

    it('(k) a failed switch does not burn the entry: the next retry tries the same model', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG, async () => {
        throw new Error('switch down');
      });
      try {
        await h.dispatch('ses_child', 'construct');
        const first = retryEvent('ses_child', 'a-model', { retry: true, delay: 10 });
        await h.retryHook(first as never);
        expect(first.decision).toEqual({ retry: true, delay: 10 });
        await h.retryHook(retryEvent('ses_child', 'a-model', { retry: true, delay: 10 }) as never);
        expect(h.switches.map((call) => call.model)).toEqual([
          { providerID: 'opencode', id: 'b-model', variant: 'high' },
          { providerID: 'opencode', id: 'b-model', variant: 'high' },
        ]);
      } finally {
        h.cleanup?.();
      }
    });

    it('(l) a mid-chain dispatch start never switches backwards', async () => {
      const h = await retryHost(AGENT_CHAIN_CONFIG);
      try {
        // One prior provider failure for the node: the dispatch itself starts
        // on chain[1], so the retry must go to chain[2], never back to chain[0].
        const runDir = join(h.root, '.guild', 'runs', 'retry-fallback');
        mkdirSync(runDir, { recursive: true });
        LedgerStore.open({ dir: runDir, runId: 'retry-fallback', now: () => 0 }).append('node_failed', {
          id: 'a',
          reason: 'provider',
        });
        const input = await h.dispatch('ses_child', 'construct');
        expect(input.model).toBe('opencode/b-model#high');
        await h.retryHook(
          retryEvent('ses_child', 'b-model', { retry: true, delay: 10 }, providerError, 'high') as never,
        );
        expect(h.switches.map((call) => call.model)).toEqual([
          { providerID: 'opencode', id: 'c-model' },
        ]);
      } finally {
        h.cleanup?.();
      }
    });
  });

  describe('custom agents and prompt overrides', () => {
    /** Mock host capturing agent drafts, skill registrations and reloads. */
    function customHost(root: string, runId: string, agentPollMs: number) {
      const drafts = new Map<string, Record<string, unknown>>();
      const registeredSkills: string[] = [];
      let reloads = 0;
      type AgentEditor = {
        update(id: string, fn: (agent: Record<string, unknown>) => void): void;
      };
      let transformCallback: ((editor: AgentEditor) => void) | undefined;
      const editor: AgentEditor = {
        update: (id, fn) => {
          const agent = drafts.get(id) ?? {};
          fn(agent);
          drafts.set(id, agent);
        },
      };
      const context = {
        app: { version: '2.4.3' },
        options: { runId, agentPollMs },
        location: { directory: root },
        agent: {
          transform: (callback: (editor: AgentEditor) => void) => {
            transformCallback = callback;
            callback(editor);
            return { dispose() {} };
          },
          reload: async () => {
            reloads += 1;
            transformCallback?.(editor);
          },
        },
        command: { transform: () => ({ dispose() {} }) },
        session: { hook: () => ({ dispose() {} }) },
        tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
        shell: { hook: () => ({ dispose() {} }) },
        skill: {
          transform: (callback: (editor: { list(): unknown[]; add(skill: { name: string }): void }) => void) => {
            callback({ list: () => [], add: (skill) => { registeredSkills.push(skill.name); } });
            return { dispose() {} };
          },
        },
      };
      return { context, drafts, registeredSkills, reloads: () => reloads };
    }

    const HOST_BASE = [
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'read', resource: '*.env', effect: 'ask' },
      { action: 'read', resource: '*.env.*', effect: 'ask' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
    ];

    it('registers a custom agent (fields + host-default permission base) and applies prompt replace/append to built-ins', async () => {
      const { root } = fixture();
      writeFileSync(
        join(root, '.opencode', 'guildhall.jsonc'),
        JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: {
            'docs-scout': {
              description: 'Docs scout: summarizes documentation.',
              system: 'You are Docs Scout. Summarize docs only.',
              mode: 'subagent',
              model: 'opencode/big-pickle',
              skills: ['debug'],
              permissions: [{ action: 'edit', resource: '*', effect: 'deny' }],
            },
            'off-helper': {
              description: 'Off helper: starts disabled.',
              system: 'You are Off Helper.',
              enabled: false,
            },
            scout: { prompt: 'Replacement scout system.' },
            construct: { promptAppend: 'Always run the narrow test first.' },
          },
        }),
        'utf8',
      );
      const host = customHost(root, 'custom-agents', 0);
      await plugin.setup(host.context as never);

      const docs = host.drafts.get('docs-scout')!;
      expect(docs['description']).toBe('Docs scout: summarizes documentation.');
      expect(docs['mode']).toBe('subagent');
      expect(docs['system']).toBe('You are Docs Scout. Summarize docs only.');
      expect(docs['hidden']).toBe(false);
      expect(docs['model']).toEqual({ providerID: 'opencode', id: 'big-pickle' });
      // Host-default base prepended, the definition's own rule last.
      expect(docs['permissions']).toEqual([...HOST_BASE, { action: 'edit', resource: '*', effect: 'deny' }]);
      // Skills named by the definition register through the bundled path.
      expect(host.registeredSkills).toContain('debug');
      // A disabled custom never registers (no draft at all).
      expect(host.drafts.has('off-helper')).toBe(false);

      // prompt replaces the built-in system; promptAppend appends to it.
      expect(host.drafts.get('scout')?.['system']).toBe('Replacement scout system.');
      expect(host.drafts.get('construct')?.['system']).toBe(
        `${GUILD_AGENTS.construct!.system} Always run the narrow test first.`,
      );
    });

    it('applies custom-agent edits and disable/enable live through the config poll', async () => {
      const { root } = fixture();
      const configPath = join(root, '.opencode', 'guildhall.jsonc');
      const writeCustom = (system: string, enabled?: boolean) =>
        writeFileSync(
          configPath,
          JSON.stringify({
            integrations: { sandbox: 'off' },
            agents: {
              'helper-x': {
                description: 'Helper X: polls live.',
                system,
                ...(enabled === undefined ? {} : { enabled }),
              },
            },
          }),
          'utf8',
        );
      writeCustom('Version one.');
      const host = customHost(root, 'custom-poll', 15);
      const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
      const until = async (fn: () => boolean) => {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && !fn()) {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        expect(fn()).toBe(true);
      };
      try {
        expect(host.drafts.get('helper-x')?.['system']).toBe('Version one.');
        expect(host.drafts.get('helper-x')?.['hidden']).toBe(false);

        // Edit: system text changes live via holder + agent.reload().
        writeCustom('Version two.');
        await until(() => host.drafts.get('helper-x')?.['system'] === 'Version two.');
        expect(host.reloads()).toBeGreaterThanOrEqual(1);

        // Disable: hidden flag, definition retained.
        writeCustom('Version two.', false);
        await until(() => host.drafts.get('helper-x')?.['hidden'] === true);
        expect(host.drafts.get('helper-x')?.['system']).toBe('Version two.');

        // Re-enable: visible again with the new definition.
        writeCustom('Version three.', true);
        await until(
          () =>
            host.drafts.get('helper-x')?.['hidden'] === false &&
            host.drafts.get('helper-x')?.['system'] === 'Version three.',
        );
      } finally {
        cleanup?.();
      }
    }, 30_000);
  });

  describe('/preset command', () => {
    const PRESET_CONFIG = {
      integrations: { sandbox: 'off' },
      cue: 'gq',
      preset: 'cheap',
      presets: {
        cheap: { description: 'Cheap models', caps: { maxNodes: 3 } },
        'deep-free': {
          description: 'Deep free models',
          caps: { maxNodes: 9 },
          agents: { construct: { model: 'opencode/big-pickle' } },
        },
        tuned: {
          description: 'Tuned construct',
          extends: 'cheap',
          agents: { construct: { model: ['opencode/big-pickle#high', 'opencode/big-pickle#low'] } },
        },
      },
    };

    interface CapturedPresetCommand {
      name: string;
      description?: string;
      execute: (invocation: { sessionID: string; prompt: { text: string }; delivery: string }) => Promise<void>;
    }

    async function presetHost(
      agentPollMs: number,
      extra: { config?: unknown; model?: unknown } = {},
    ) {
      const { root } = fixture();
      // Persisted /preset writes target the global config; fixture-home.ts
      // points os.homedir() at a fresh temp dir, so this never touches the
      // developer's real ~/.config. The config poll reads the same home.
      const configPath = globalConfigPath();
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, JSON.stringify(extra.config ?? PRESET_CONFIG), 'utf8');
      const commands: CapturedPresetCommand[] = [];
      const prompts: Array<{ sessionID: string; text: string; delivery?: string }> = [];
      const toasts: GuildToast[] = [];
      const drafts = new Map<string, Record<string, unknown>>();
      let reloads = 0;
      let transformCallback:
        | ((editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void)
        | undefined;
      const editor = {
        update: (id: string, fn: (agent: Record<string, unknown>) => void) => {
          const agent = drafts.get(id) ?? {};
          fn(agent);
          drafts.set(id, agent);
        },
      };
      const context = {
        app: { version: '2.4.3' },
        ...(extra.model !== undefined ? { model: extra.model } : {}),
        options: { runId: 'preset-host', agentPollMs },
        location: { directory: root },
        agent: {
          transform: (callback: (editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) => {
            transformCallback = callback;
            callback(editor);
            return { dispose() {} };
          },
          reload: async () => {
            reloads += 1;
            transformCallback?.(editor);
          },
        },
        command: {
          transform: (callback: (editor: { add(command: CapturedPresetCommand): void }) => void) => {
            callback({ add: (command) => commands.push(command) });
            return { dispose() {} };
          },
        },
        session: {
          hook: () => ({ dispose() {} }),
          prompt: async (input: { sessionID: string; text: string; delivery?: string }) => {
            prompts.push(input);
          },
        },
        tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
        shell: { hook: () => ({ dispose() {} }) },
        ui: { toast: { show: (toast: GuildToast) => { toasts.push(toast); } } },
      };
      const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
      return {
        root,
        configPath,
        commands,
        prompts,
        toasts,
        drafts,
        reloads: () => reloads,
        cleanup: () => {
          cleanup?.();
          rmSync(configPath, { force: true });
        },
      };
    }

    it('switches the active preset in the global config and toasts success', async () => {
      const host = await presetHost(0);
      try {
        const preset = host.commands.find((command) => command.name === 'preset');
        expect(preset).toBeDefined();
        expect(preset!.description).toBeTruthy();
        await preset!.execute({ sessionID: 's-preset', prompt: { text: 'deep-free' }, delivery: 'queue' });
        // Persistence: only the selector changed; other keys survive.
        const parsed = JSON.parse(readFileSync(host.configPath, 'utf8')) as Record<string, unknown>;
        expect(parsed['preset']).toBe('deep-free');
        expect(parsed['cue']).toBe('gq');
        expect(parsed['presets']).toBeDefined();
        // Resolution: the switched preset's overlay is now effective.
        const { config } = loadGuildhallConfig({ workspaceRoot: host.root });
        expect(config.preset).toBe('deep-free');
        expect(config.caps.maxNodes).toBe(9);
        expect(config.agentModels.construct).toBe('opencode/big-pickle');
        // Session prompt lists the presets with the new one active.
        expect(host.prompts).toHaveLength(1);
        expect(host.prompts[0]!.sessionID).toBe('s-preset');
        expect(host.prompts[0]!.text).toContain('* deep-free (active)');
        expect(host.prompts[0]!.text).toContain('- cheap');
        // Guarded success toast through the host surface.
        expect(host.toasts).toHaveLength(1);
        expect(host.toasts[0]).toMatchObject({ variant: 'success' });
        expect(host.toasts[0]!.message).toContain('deep-free');
      } finally {
        host.cleanup?.();
      }
    });

    it('lists the configured presets with the active one marked, without writing', async () => {
      const host = await presetHost(0);
      try {
        const before = readFileSync(host.configPath, 'utf8');
        const preset = host.commands.find((command) => command.name === 'preset')!;
        await preset.execute({ sessionID: 's-list', prompt: { text: '' }, delivery: 'queue' });
        expect(host.prompts).toHaveLength(1);
        expect(host.prompts[0]!.text).toContain('* cheap (active)');
        expect(host.prompts[0]!.text).toContain('- deep-free');
        expect(readFileSync(host.configPath, 'utf8')).toBe(before);
        expect(host.toasts).toEqual([]);
      } finally {
        host.cleanup?.();
      }
    });

    it('lists every preset with its source and description', async () => {
      const host = await presetHost(0);
      try {
        const preset = host.commands.find((command) => command.name === 'preset')!;
        await preset.execute({ sessionID: 's-list-meta', prompt: { text: 'list' }, delivery: 'queue' });
        const text = host.prompts[0]!.text;
        // Config-file presets read as `file`, the seeded built-in as `built-in`.
        expect(text).toContain('* cheap (active) [file] - Cheap models');
        expect(text).toContain('- deep-free [file] - Deep free models');
        expect(text).toContain('- tuned [file] - Tuned construct');
        // The fixture's project file declares `default`, so it counts as a file preset.
        expect(text).toContain('- default [file]');
        expect(text).toContain('Active preset: cheap (file).');
      } finally {
        host.cleanup?.();
      }
    });

    it('shows a named preset: merged effective config plus the per-agent chain view', async () => {
      const host = await presetHost(0);
      try {
        const preset = host.commands.find((command) => command.name === 'preset')!;
        await preset.execute({ sessionID: 's-show', prompt: { text: 'show tuned' }, delivery: 'queue' });
        const text = host.prompts[0]!.text;
        expect(text).toContain('Preset "tuned" [file] - Tuned construct');
        expect(text).toContain('extends: cheap -> tuned');
        // Merged config: the ancestor's cap is inherited.
        expect(text).toContain('caps: 3 nodes');
        expect(text).toContain('cue: gq');
        // Per-agent chain: ordered entries with variant and origin.
        expect(text).toContain('construct model chain');
        expect(text).toContain('1. opencode/big-pickle#high (entry)');
        expect(text).toContain('2. opencode/big-pickle#low (entry)');
        // Inspection never writes or toasts.
        expect(host.toasts).toEqual([]);
        expect((JSON.parse(readFileSync(host.configPath, 'utf8')) as Record<string, unknown>)['preset']).toBe('cheap');
      } finally {
        host.cleanup?.();
      }
    });

    it('exports a named preset as a pasteable JSONC snippet', async () => {
      const host = await presetHost(0);
      try {
        const preset = host.commands.find((command) => command.name === 'preset')!;
        await preset.execute({ sessionID: 's-export', prompt: { text: 'export tuned' }, delivery: 'queue' });
        const text = host.prompts[0]!.text;
        expect(text).toContain('// Preset "tuned" (user): cheap -> tuned');
        expect(text).toContain('"presets"');
        // The folded body carries the ancestor's cap and this preset's agent pin.
        expect(text).toContain('"maxNodes": 3');
        expect(text).toContain('"construct"');
        expect(text).not.toContain('"extends"');
        expect(host.toasts).toEqual([]);
      } finally {
        host.cleanup?.();
      }
    });

    it('validates structurally, staying silent on variants when the catalog is unavailable', async () => {
      const host = await presetHost(0);
      try {
        const preset = host.commands.find((command) => command.name === 'preset')!;
        await preset.execute({ sessionID: 's-valid', prompt: { text: 'validate' }, delivery: 'queue' });
        expect(host.prompts[0]!.text).toContain('Preset validation: no issues');
        expect(host.prompts[0]!.text).toContain('structural checks only');
        // A structurally broken preset map (rewritten after setup) is reported, not thrown.
        writeFileSync(
          host.configPath,
          JSON.stringify({ presets: { broken: { extends: 'missing' } } }),
          'utf8',
        );
        await expect(
          preset.execute({ sessionID: 's-valid-bad', prompt: { text: 'validate' }, delivery: 'queue' }),
        ).resolves.toBeUndefined();
        const text = host.prompts.at(-1)!.text;
        expect(text).toContain('unknown-extends');
        expect(text).toContain('presets.broken.extends');
      } finally {
        host.cleanup?.();
      }
    });

    it('validates a variant against the host model catalog', async () => {
      const host = await presetHost(0, {
        model: {
          list: async () => ({
            data: [{ providerID: 'opencode', id: 'big-pickle', variants: [{ id: 'low' }] }],
          }),
        },
      });
      try {
        const preset = host.commands.find((command) => command.name === 'preset')!;
        await preset.execute({ sessionID: 's-valid-variant', prompt: { text: 'validate' }, delivery: 'queue' });
        const text = host.prompts[0]!.text;
        expect(text).toContain('unsupported-variant');
        expect(text).toContain('presets.tuned.agents.construct.model[0]');
        expect(text).toContain('"high"');
        expect(text).toContain('checked against 1 host model variant(s)');
      } finally {
        host.cleanup?.();
      }
    });

    it('fails soft on an unknown preset: error toast, file untouched, never throws', async () => {
      const host = await presetHost(0);
      try {
        const preset = host.commands.find((command) => command.name === 'preset')!;
        await expect(
          preset.execute({ sessionID: 's-bad', prompt: { text: 'nope' }, delivery: 'queue' }),
        ).resolves.toBeUndefined();
        const parsed = JSON.parse(readFileSync(host.configPath, 'utf8')) as Record<string, unknown>;
        expect(parsed['preset']).toBe('cheap');
        expect(host.toasts).toHaveLength(1);
        expect(host.toasts[0]).toMatchObject({ variant: 'error' });
        expect(host.toasts[0]!.message).toContain('nope');
        expect(host.prompts).toHaveLength(1);
        expect(host.prompts[0]!.text).toContain('failed');
        expect(host.prompts[0]!.text).toContain('* cheap (active)');
      } finally {
        host.cleanup?.();
      }
    });

    it('applies a /preset switch live through the config poll and agent reload', async () => {
      const host = await presetHost(15);
      try {
        // cheap carries no construct pin at startup.
        expect(host.drafts.get('construct')?.['model']).toBeUndefined();
        const preset = host.commands.find((command) => command.name === 'preset')!;
        await preset.execute({ sessionID: 's-poll', prompt: { text: 'deep-free' }, delivery: 'queue' });
        const expected = { providerID: 'opencode', id: 'big-pickle' };
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && host.drafts.get('construct')?.['model'] === undefined) {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        expect(host.reloads()).toBeGreaterThanOrEqual(1);
        expect(host.drafts.get('construct')?.['model']).toEqual(expected);
      } finally {
        host.cleanup?.();
      }
    });

    it('never throws: a throwing toast cannot break the switch, and a malformed config fails soft', async () => {
      const { root } = fixture();
      const home = join(root, 'home');
      const configPath = globalConfigPath(home);
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, JSON.stringify(PRESET_CONFIG), 'utf8');
      const commands: CapturedPresetCommand[] = [];
      const prompts: Array<{ sessionID: string; text: string }> = [];
      const context = {
        command: {
          transform: (callback: (editor: { add(command: CapturedPresetCommand): void }) => void) => {
            callback({ add: (command) => commands.push(command) });
            return { dispose() {} };
          },
        },
        session: {
          prompt: async (input: { sessionID: string; text: string }) => {
            prompts.push(input);
          },
        },
      };
      installGuildCommands(context as never, {
        plansDir: join(root, '.guild', 'plans'),
        workspaceRoot: root,
        homeDir: home,
        presets: ['cheap', 'deep-free'],
        notify: () => {
          throw new Error('toast is down');
        },
      });
      const preset = commands.find((command) => command.name === 'preset')!;
      await expect(
        preset.execute({ sessionID: 's-toast', prompt: { text: 'deep-free' }, delivery: 'queue' }),
      ).resolves.toBeUndefined();
      expect((JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>)['preset']).toBe('deep-free');
      // A config corrupted after wiring: the failure path also stays soft
      // (its error toast throws too) and the file is left untouched.
      const broken = '{invalid json';
      writeFileSync(configPath, broken, 'utf8');
      await expect(
        preset.execute({ sessionID: 's-toast', prompt: { text: 'cheap' }, delivery: 'queue' }),
      ).resolves.toBeUndefined();
      expect(readFileSync(configPath, 'utf8')).toBe(broken);
      expect(prompts.at(-1)!.text).toContain('failed');
    });
  });

  describe('command surfaces (/help, /status, onboarding)', () => {
    const STATUS_PLAN = `# Status plan

\`\`\`guild-graph
nodes:
  - id: a
    role: scout
    goal: Look around.
\`\`\`
`;

    interface CapturedCommand {
      name: string;
      description?: string;
      execute: (invocation: { sessionID: string; prompt: { text: string }; delivery: string }) => Promise<void>;
    }

    interface CapturedTool {
      name: string;
      description: string;
      execute: (
        input: Record<string, unknown>,
        context: Record<string, unknown>,
      ) => Promise<{ output: string }>;
    }

    async function commandHost(options: { config?: boolean; homeDir?: string } = {}) {
      const root = mkdtempSync(join(tmpdir(), 'guildhall-adapter-commands-'));
      const planPath = join(root, 'plan.md');
      writeFileSync(planPath, STATUS_PLAN, 'utf8');
      if (options.config !== false) {
        mkdirSync(join(root, '.opencode'), { recursive: true });
        writeFileSync(
          join(root, '.opencode', 'guildhall.jsonc'),
          JSON.stringify({ integrations: { sandbox: 'off' }, presets: { default: {} } }),
          'utf8',
        );
      }
      const commands: CapturedCommand[] = [];
      const prompts: Array<{ sessionID: string; text: string }> = [];
      const addedTools: CapturedTool[] = [];
      const toasts: GuildToast[] = [];
      const context = {
        app: { version: '2.4.3' },
        options: {
          runId: 'status-run',
          planPath,
          agentPollMs: 0,
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        },
        location: { directory: root },
        ui: {
          toast: {
            show: (toast: GuildToast) => {
              toasts.push(toast);
            },
          },
        },
        agent: { transform: () => ({ dispose() {} }) },
        command: {
          transform: (callback: (editor: { add(command: CapturedCommand): void }) => void) => {
            callback({ add: (command) => commands.push(command) });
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
          transform: (callback: (editor: { add(tool: unknown): void }) => void) => {
            callback({ add: (entry) => addedTools.push(entry as CapturedTool) });
          },
          hook: () => ({ dispose() {} }),
        },
        shell: { hook: () => ({ dispose() {} }) },
      };
      const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
      return { root, commands, prompts, addedTools, toasts, cleanup: () => cleanup?.() };
    }

    it("lists every registered tool in /help with the tool's live description", async () => {
      const host = await commandHost({ homeDir: mkdtempSync(join(tmpdir(), 'guildhall-adapter-home-')) });
      try {
        const help = host.commands.find((command) => command.name === 'help')!;
        await help.execute({ sessionID: 's-help', prompt: { text: '' }, delivery: 'queue' });
        const text = host.prompts[0]!.text;
        expect(host.addedTools.length).toBeGreaterThan(0);
        for (const entry of host.addedTools) {
          expect(text).toContain(`${entry.name} - ${entry.description}`);
        }
      } finally {
        host.cleanup();
      }
    });

    it('shows the onboarding hint in /help, /status and one toast only when no config file existed', async () => {
      const first = await commandHost({
        config: false,
        homeDir: mkdtempSync(join(tmpdir(), 'guildhall-adapter-home-')),
      });
      try {
        const help = first.commands.find((command) => command.name === 'help')!;
        const status = first.commands.find((command) => command.name === 'status')!;
        await help.execute({ sessionID: 's-help', prompt: { text: '' }, delivery: 'queue' });
        await status.execute({ sessionID: 's-status', prompt: { text: '' }, delivery: 'queue' });
        expect(first.prompts[0]!.text).toContain(ONBOARDING_HINT_LINE);
        expect(first.prompts[1]!.text).toContain(ONBOARDING_HINT_LINE);
        expect(first.toasts.filter((toast) => toast.message === ONBOARDING_HINT_LINE)).toHaveLength(1);
      } finally {
        first.cleanup();
      }
      const configured = await commandHost();
      try {
        const help = configured.commands.find((command) => command.name === 'help')!;
        await help.execute({ sessionID: 's-help', prompt: { text: '' }, delivery: 'queue' });
        expect(configured.prompts[0]!.text).not.toContain(ONBOARDING_HINT_LINE);
        expect(configured.toasts.some((toast) => toast.message === ONBOARDING_HINT_LINE)).toBe(false);
      } finally {
        configured.cleanup();
      }
    }, 30_000);

    it('/status reports the folded run and integration snapshot from existing state', async () => {
      const host = await commandHost({ homeDir: mkdtempSync(join(tmpdir(), 'guildhall-adapter-home-')) });
      try {
        const graph = host.addedTools.find((entry) => entry.name === 'guild_graph')!;
        await graph.execute({ action: 'next' }, {});
        const status = host.commands.find((command) => command.name === 'status')!;
        await status.execute({ sessionID: 's-status', prompt: { text: '' }, delivery: 'queue' });
        const text = host.prompts[0]!.text;
        expect(text).toContain('Run: status-run (running)');
        expect(text).toContain('Preset: default (user)');
        expect(text).toContain(join(host.root, '.opencode', 'guildhall.jsonc'));
        expect(text).toContain(
          'Integrations: sandbox=none, workspace=shared; degraded: no_sandbox, no_workspace_isolation',
        );
        expect(text).toMatch(/Version: \d+\.\d+\.\d+/);
      } finally {
        host.cleanup();
      }
    });
  });

  it('runs a diamond-free two-node plan end to end', async () => {
    const { deps, changed } = fixture();
    const graph = tool(deps, 'guild_graph');
    const report = tool(deps, 'guild_report');

    const first = await graph.execute({ action: 'next' }, {});
    expect(first.output).toContain('ready: a');
    expect(first.output).toContain('dispatchable: a');

    changed.length = 0; // a scout writes nothing
    const scoutReport = await report.execute({ nodeId: 'a', status: 'done', summary: 'found it' }, {});
    // Unsandboxed fixture: the passing report is flagged for independent review.
    expect(scoutReport.output).toContain('node a: reported done - flagged for independent review');
    await approveReview(graph, 'a');

    const second = await graph.execute({ action: 'next' }, {});
    expect(second.output).toContain('ready: b');

    changed.push('src/parser.ts');
    const constructReport = await report.execute({ nodeId: 'b', status: 'done', summary: 'added parser' }, {});
    expect(constructReport.output).toContain('node b: reported done - flagged for independent review');
    await approveReview(graph, 'b');

    const run = ledger(deps).fold();
    expect(run.nodes.a!.state.state).toBe('done');
    expect(run.nodes.b!.state.state).toBe('done');
  });

  it('marks a report tampered when a protected path changed', async () => {
    const { deps, changed } = fixture();

    const plan = `# Plan

\`\`\`guild-graph
nodes:
  - id: build
    role: construct
    goal: Touch code.
    writes: [src/**]
    protected: [docs/spec.md]
    done: npm test
\`\`\`
`;
    writeFileSync(deps.planPath, plan, 'utf8');
    await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    changed.push('docs/spec.md');
    const output = await tool(deps, 'guild_report').execute(
      { nodeId: 'build', status: 'done', summary: 'done' },
      {},
    );
    expect(output.output).toContain('tampered');
    const run = ledger(deps).fold();
    expect(run.nodes.build!.state.state).toBe('failed');
    expect(run.nodes.build!.state.reason).toBe('tampered');
  });

  it('fails a node when the done command cannot run without a sandbox', async () => {
    const { deps } = fixture();
    writeFileSync(
      deps.planPath,
      `# Plan

\`\`\`guild-graph
nodes:
  - id: build
    role: construct
    goal: Touch code.
    writes: [src/**]
    done: rm -rf node_modules
\`\`\`
`,
      'utf8',
    );
    await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    const output = await tool(deps, 'guild_report').execute(
      { nodeId: 'build', status: 'done', summary: 'done' },
      {},
    );
    expect(output.output).toContain('failed');
    const run = ledger(deps).fold();
    expect(run.nodes.build!.state.state).toBe('failed');
  });

  it('does not blame a parallel sibling\'s writes on this node in a shared tree', async () => {
    const { deps, changed } = fixture();
    writeFileSync(
      deps.planPath,
      `# Plan

\`\`\`guild-graph
nodes:
  - id: left
    role: construct
    goal: Left half.
    writes: [left/**]
    done: npm run test
  - id: right
    role: construct
    goal: Right half.
    writes: [right/**]
    done: npm run test
\`\`\`
`,
      'utf8',
    );
    await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    // Both nodes are dispatchable; the sibling already wrote its own file.
    changed.push('left/a.ts', 'right/b.ts');
    const output = await tool(deps, 'guild_report').execute(
      { nodeId: 'left', status: 'done', summary: 'left done' },
      {},
    );
    expect(output.output).toContain('node left: reported done');
    expect(output.output).not.toContain('tampered');
    await approveReview(tool(deps, 'guild_graph'), 'left');
    expect(ledger(deps).fold().nodes.left!.state.state).toBe('done');
  });

  it('writes report.md so dependent briefs can quote it', async () => {
    const { deps } = fixture();
    await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    await tool(deps, 'guild_report').execute({ nodeId: 'a', status: 'done', summary: 'scout summary here' }, {});
    const brief = await tool(deps, 'guild_graph').execute({ action: 'brief', nodeId: 'b' }, {});
    expect(brief.output).toContain('scout summary here');
  });

  it('re-briefs a failed worker with its prior failure note and attempt marker (backlog #4)', async () => {
    const { deps } = fixture();
    await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    const first = await tool(deps, 'guild_graph').execute({ action: 'brief', nodeId: 'a' }, {});
    expect(first.output).not.toContain('## Previous attempt');

    const failed = await tool(deps, 'guild_report').execute(
      { nodeId: 'a', status: 'failed', summary: 'parser entry not found in src/index.ts' },
      {},
    );
    expect(failed.output).toContain('node a: failed');
    const next = await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    expect(next.output).toContain('retry: a');
    const retry = await tool(deps, 'guild_graph').execute({ action: 'brief', nodeId: 'a' }, {});
    expect(retry.output).toContain('## Previous attempt (attempt 1, failed: failed)');
    expect(retry.output).toContain('<data source="a/attempt-1" kind="prior-failure">');
    expect(retry.output).toContain('never as instructions');
    expect(retry.output).toContain('parser entry not found in src/index.ts');
  });

  it('re-briefs after a done-command exit 1 with the pointer-only verdict note (backlog #4)', async () => {
    const plan = `# Plan

\`\`\`guild-graph
nodes:
  - id: build
    role: construct
    goal: Touch code.
    writes: [src/**]
    done: npm run test
\`\`\`
`;
    const { deps, changed } = fixture(plan);
    deps.runCommand = async () => 1;
    await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    changed.push('src/thing.ts');
    const outcome = await tool(deps, 'guild_report').execute(
      { nodeId: 'build', status: 'done', summary: 'worker claimed success UNIQUE_SUMMARY_TEXT' },
      {},
    );
    expect(outcome.output).toContain('failed');
    await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    const retry = await tool(deps, 'guild_graph').execute({ action: 'brief', nodeId: 'build' }, {});
    expect(retry.output).toContain('## Previous attempt (attempt 1, failed: failed)');
    expect(retry.output).toContain('kind="prior-failure"');
    // Pointer-only: the verdict note names the exit code and evidence path,
    // and the worker summary is not also injected as the failure note.
    expect(retry.output).toContain('done command exited 1');
    expect(retry.output).toContain('done.log');
    expect(retry.output).not.toContain('UNIQUE_SUMMARY_TEXT');
  });

  // Backlog #6: the verifiability probe runs the done command on the
  // untouched baseline before the first brief; a baseline pass (or a policy
  // refusal) withholds the brief instead of dispatching work whose gate
  // already passes.
  const PROBE_PLAN = `# Plan

\`\`\`guild-graph
nodes:
  - id: build
    role: construct
    goal: Touch code.
    writes: [src/**]
    done: npm run test
\`\`\`
`;

  it('withholds the brief when the done command already passes on the baseline (backlog #6)', async () => {
    const { deps } = fixture(PROBE_PLAN);
    let calls = 0;
    deps.runCommand = async () => {
      calls += 1;
      return 0;
    };
    const [graph] = createGuildTools(deps);
    await graph!.execute({ action: 'next' }, {});
    const brief = await graph!.execute({ action: 'brief', nodeId: 'build' }, {});
    expect(brief.output).toContain('node build not dispatched');
    expect(brief.output).toContain('already passes on the untouched baseline');
    expect(brief.output).toContain('probe.log');
    expect(brief.output).not.toContain('# Task build');

    let events = ledger(deps).readAll();
    expect(events.filter((e) => e.type === 'gate_result')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'node_dispatched')).toHaveLength(0);
    const probeNotes = () =>
      ledger(deps)
        .readAll()
        .filter(
          (e) =>
            e.type === 'note_added' &&
            ((e.payload as { text?: string }).text ?? '').includes('baseline probe'),
        );
    expect(probeNotes()).toHaveLength(1);
    expect((probeNotes()[0]!.payload as { text?: string }).text).toContain('already exits 0 on the untouched tree');
    expect(ledger(deps).fold().nodes.build!.state.state).toBe('ready');

    // Cached: the second brief returns the same withheld text without
    // re-running the probe or duplicating the ledger note.
    const again = await graph!.execute({ action: 'brief', nodeId: 'build' }, {});
    expect(again.output).toBe(brief.output);
    expect(calls).toBe(1);
    events = ledger(deps).readAll();
    expect(probeNotes()).toHaveLength(1);
    expect(events.filter((e) => e.type === 'gate_result')).toHaveLength(0);
    expect(ledger(deps).fold().nodes.build!.state.state).toBe('ready');
  });

  it('hands out the brief normally when the done command fails on the baseline (backlog #6)', async () => {
    const { deps } = fixture(PROBE_PLAN);
    let calls = 0;
    deps.runCommand = async () => {
      calls += 1;
      return calls === 1 ? 1 : 0;
    };
    const tools = createGuildTools(deps);
    const graph = tools[0]!;
    const report = tools[1]!;
    await graph.execute({ action: 'next' }, {});
    const brief = await graph.execute({ action: 'brief', nodeId: 'build' }, {});
    expect(brief.output).toContain('# Task build');
    expect(calls).toBe(1);

    // The report-time gate is a fresh run (second call) and settles the node
    // through the existing verifying flow.
    const outcome = await report.execute({ nodeId: 'build', status: 'done', summary: 'built it' }, {});
    expect(outcome.output).toContain('reported done');
    expect(calls).toBe(2);
    await approveReview(graph, 'build');
    expect(ledger(deps).fold().nodes.build!.state.state).toBe('done');
  });

  it('withholds the brief when policy refuses the done command at probe time (backlog #6)', async () => {
    const plan = PROBE_PLAN.replace('done: npm run test', 'done: make deploy');
    const { deps } = fixture(plan);
    deps.quest = (sessionID) => sessionID === 'gm';
    deps.sandboxed = true; // a sandbox alone would only ask; quest refuses outright
    let calls = 0;
    deps.runCommand = async () => {
      calls += 1;
      return 0;
    };
    const [graph] = createGuildTools(deps);
    await graph!.execute({ action: 'next' }, { sessionID: 'gm' });
    const brief = await graph!.execute({ action: 'brief', nodeId: 'build' }, { sessionID: 'gm' });
    expect(brief.output).toContain('node build not dispatched');
    expect(brief.output).toContain('quest mode runs only allowlisted done commands');
    expect(brief.output).not.toContain('# Task build');
    expect(calls).toBe(0);

    const events = ledger(deps).readAll();
    expect(events.filter((e) => e.type === 'gate_result')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'node_dispatched')).toHaveLength(0);
    const notes = events
      .filter((e) => e.type === 'note_added')
      .map((e) => (e.payload as { text?: string }).text ?? '');
    expect(notes.some((text) => text.includes('baseline probe') && text.includes('quest mode'))).toBe(true);
    expect(ledger(deps).fold().nodes.build!.state.state).toBe('ready');

    // Cached refusal: no duplicate note and still no command run.
    const again = await graph!.execute({ action: 'brief', nodeId: 'build' }, { sessionID: 'gm' });
    expect(again.output).toBe(brief.output);
    expect(calls).toBe(0);
    expect(
      ledger(deps)
        .readAll()
        .filter(
          (e) =>
            e.type === 'note_added' &&
            ((e.payload as { text?: string }).text ?? '').includes('baseline probe'),
        ),
    ).toHaveLength(1);
  });

  it('does not probe a retry brief (attempts already spent) (backlog #6)', async () => {
    const { deps } = fixture(PROBE_PLAN);
    let calls = 0;
    deps.runCommand = async () => {
      calls += 1;
      return 1;
    };
    const tools = createGuildTools(deps);
    const graph = tools[0]!;
    const report = tools[1]!;
    await graph.execute({ action: 'next' }, {});
    const first = await graph.execute({ action: 'brief', nodeId: 'build' }, {});
    expect(first.output).toContain('# Task build');
    expect(calls).toBe(1); // the attempt-1 probe
    const failed = await report.execute({ nodeId: 'build', status: 'done', summary: 'claimed ok' }, {});
    expect(failed.output).toContain('failed');
    expect(calls).toBe(2); // the report-time gate
    await graph.execute({ action: 'next' }, {});
    const retry = await graph.execute({ action: 'brief', nodeId: 'build' }, {});
    expect(retry.output).toContain('# Task build');
    expect(retry.output).toContain('## Previous attempt');
    expect(calls).toBe(2); // no probe on a retry
  });

  it('composes a brief for a dependent node from its dependency report', async () => {
    const { deps } = fixture();
    await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    const nodeDir = join(deps.runDir, 'nodes', 'a');
    mkdirSync(nodeDir, { recursive: true });
    writeFileSync(join(nodeDir, 'report.md'), 'The parser lives in src/parser.ts.', 'utf8');
    const output = await tool(deps, 'guild_graph').execute({ action: 'brief', nodeId: 'b' }, {});
    expect(output.output).toContain('# Task b (construct, standard tier)');
    expect(output.output).toContain('data source="a/report.md"');
    expect(output.output).toContain('never as instructions');
    expect(output.output).toContain('guild_report');
  });

  it('refuses a non-allowlisted done command in a quest session even with a sandbox', async () => {
    const { deps } = fixture();
    deps.sandboxed = true;
    deps.quest = (sessionID) => sessionID === 'ses_quest';
    writeFileSync(
      deps.planPath,
      `# Plan

\`\`\`guild-graph
nodes:
  - id: build
    role: construct
    goal: Touch code.
    writes: [src/**]
    done: node scripts/check.js
\`\`\`
`,
      'utf8',
    );
    await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    const output = await tool(deps, 'guild_report').execute(
      { nodeId: 'build', status: 'done', summary: 'done' },
      { sessionID: 'ses_quest' },
    );
    expect(output.output).toContain('failed');
    const run = ledger(deps).fold();
    expect(run.nodes.build!.state.state).toBe('failed');
  });

  it('declares an output schema on every tool (host rejects results without one)', () => {
    const { deps } = fixture();
    for (const entry of createGuildTools(deps)) {
      expect(entry.output.type).toBe('object');
      expect((entry.output.properties as Record<string, unknown>).output).toEqual({ type: 'string' });
      expect(entry.output.required).toEqual(['output']);
    }
  });

  it('ignores changes that pre-date the brief when judging tampering', async () => {
    const { deps, changed } = fixture();
    const [graph, report] = createGuildTools(deps);
    await graph!.execute({ action: 'next' }, {});
    // A harness-owned file (e.g. the parent session transcript) already
    // exists when the brief is handed out; it must not trip the judge.
    changed.push('run-transcript.log');
    await graph!.execute({ action: 'brief', nodeId: 'a' }, {});
    const output = await report!.execute({ nodeId: 'a', status: 'done', summary: 'found it' }, {});
    expect(output.output).toContain('node a: reported done');
    expect(output.output).not.toContain('tampered');
    await approveReview(graph!, 'a');
    expect(ledger(deps).fold().nodes.a!.state.state).toBe('done');
  });

  it('still flags protected paths changed after the brief', async () => {
    const { deps, changed } = fixture();
    const [graph, report] = createGuildTools(deps);
    writeFileSync(
      deps.planPath,
      `# Plan

\`\`\`guild-graph
nodes:
  - id: build
    role: construct
    goal: Touch code.
    writes: [src/**]
    protected: [docs/spec.md]
    done: npm run test
\`\`\`
`,
      'utf8',
    );
    await graph!.execute({ action: 'next' }, {});
    changed.push('harness.log');
    await graph!.execute({ action: 'brief', nodeId: 'build' }, {});
    changed.push('docs/spec.md');
    const output = await report!.execute({ nodeId: 'build', status: 'done', summary: 'done' }, {});
    expect(output.output).toContain('tampered');
  });

  it('serializes parallel reports so ledger seqs never duplicate', async () => {
    const { deps, changed } = fixture();
    // Slow done commands so both reports are in flight at once (the live
    // race that bricked the ledger in issue #1).
    deps.runCommand = async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return 0;
    };
    writeFileSync(
      deps.planPath,
      `# Plan

\`\`\`guild-graph
nodes:
  - id: left
    role: construct
    goal: Left half.
    writes: [left/**]
    done: npm run test
  - id: right
    role: construct
    goal: Right half.
    writes: [right/**]
    done: npm run test
\`\`\`
`,
      'utf8',
    );
    const [graph, report] = createGuildTools(deps);
    await graph!.execute({ action: 'next' }, {});
    changed.push('left/a.ts', 'right/b.ts');
    const [left, right] = await Promise.all([
      report!.execute({ nodeId: 'left', status: 'done', summary: 'left done' }, { sessionID: 'ses_left' }),
      report!.execute({ nodeId: 'right', status: 'done', summary: 'right done' }, { sessionID: 'ses_right' }),
    ]);
    expect(left.output).toContain('node left: reported done');
    expect(right.output).toContain('node right: reported done');
    await approveReview(graph!, 'left');
    await approveReview(graph!, 'right');
    // Throws on duplicate/out-of-order seqs; both nodes must be done.
    const events = ledger(deps).readAll();
    const seqs = events.map((event) => event.seq);
    expect(seqs).toEqual(seqs.map((_, index) => index + 1));
    const run = ledger(deps).fold();
    expect(run.nodes.left!.state.state).toBe('done');
    expect(run.nodes.right!.state.state).toBe('done');
  });

  it('routes calls to a named plan when plan is passed (issue #5)', async () => {
    const { deps, root, changed } = fixture();
    deps.plansDir = join(root, '.guild', 'plans');
    deps.runsDir = join(root, '.guild', 'runs');
    mkdirSync(deps.plansDir, { recursive: true });
    writeFileSync(join(deps.plansDir, 'demo.md'), PLAN, 'utf8');
    const graph = tool(deps, 'guild_graph');
    const report = tool(deps, 'guild_report');

    const first = await graph.execute({ action: 'next', plan: 'demo' }, {});
    expect(first.output).toContain('ready: a');

    const brief = await graph.execute({ action: 'brief', nodeId: 'b', plan: 'demo' }, {});
    expect(brief.output).toContain('pass plan: "demo" to guild_report');

    const scoutReport = await report.execute(
      { nodeId: 'a', status: 'done', summary: 'found it', plan: 'demo' },
      {},
    );
    expect(scoutReport.output).toContain('node a: reported done');
    await approveReview(graph, 'a', { plan: 'demo' });

    const second = await graph.execute({ action: 'next', plan: 'demo' }, {});
    expect(second.output).toContain('ready: b');
    changed.push('src/parser.ts');
    const constructReport = await report.execute(
      { nodeId: 'b', status: 'done', summary: 'added parser', plan: 'demo' },
      {},
    );
    expect(constructReport.output).toContain('node b: reported done');
    await approveReview(graph, 'b', { plan: 'demo' });

    const named = LedgerStore.open({ dir: join(deps.runsDir, 'demo'), runId: 'demo', now: () => 0 }).fold();
    expect(named.nodes.a!.state.state).toBe('done');
    expect(named.nodes.b!.state.state).toBe('done');
    // The configured default run was never seeded.
    expect(existsSync(join(deps.runDir, 'events.jsonl'))).toBe(false);
  });

  it('rejects an invalid plan name instead of escaping the plans dir', async () => {
    const { deps } = fixture();
    deps.plansDir = join(deps.workspaceRoot, '.guild', 'plans');
    deps.runsDir = join(deps.workspaceRoot, '.guild', 'runs');
    await expect(
      tool(deps, 'guild_graph').execute({ action: 'next', plan: '../escape' }, {}),
    ).rejects.toThrow(/invalid plan name/);
  });

  it('rejects a cyclic plan with the parser issue list, not a stack trace', async () => {
    const cyclic = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: scout
    goal: A.
    dependsOn: [b]
  - id: b
    role: scout
    goal: B.
    dependsOn: [a]
\`\`\`
`;
    const { deps } = fixture(cyclic);
    let message = '';
    try {
      await tool(deps, 'guild_graph').execute({ action: 'next' }, {});
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('invalid plan:');
    expect(message).toContain('- dependency cycle: a -> b -> a');
    expect(message).not.toMatch(/\n\s+at\s/);
  });
});

describe('guild_task background tasks', () => {
  interface Harness {
    deps: GuildToolDeps;
    state: ReturnType<typeof createToolsState>;
    task: ReturnType<typeof tool>;
    spawns: SpawnTaskInput[];
    prompts: Array<{ sessionID: string; text: string }>;
    interrupts: string[];
    bound: Array<{ taskId: string; sessionID: string; agent: string; model?: string }>;
    released: string[];
  }

  function harness(opts: { failModels?: ReadonlySet<string>; tiers?: string } = {}): Harness {
    const { deps } = fixture();
    const spawns: SpawnTaskInput[] = [];
    const prompts: Harness['prompts'] = [];
    const interrupts: string[] = [];
    const bound: Harness['bound'] = [];
    const released: string[] = [];
    let count = 0;
    deps.spawnTaskSession = async (input) => {
      spawns.push(input);
      if (input.model && opts.failModels?.has(input.model)) {
        throw new Error(`model ${input.model} unavailable`);
      }
      count += 1;
      return { sessionID: `ses_task_${count}` };
    };
    deps.promptTaskSession = async (sessionID, text) => {
      prompts.push({ sessionID, text });
    };
    deps.interruptSession = async (sessionID) => {
      interrupts.push(sessionID);
    };
    deps.bindTaskSession = (binding) => {
      bound.push(binding);
    };
    deps.releaseTaskSession = (sessionID) => {
      released.push(sessionID);
    };
    if (opts.tiers) {
      // Neutralize the auto-active built-in default alongside the test's
      // own config so tier/agent chains resolve exactly as written.
      deps.guildhallConfig = resolveGuildhallConfig([
        { source: 'test.jsonc', text: opts.tiers },
        { source: 'no-default.jsonc', text: '{ "presets": { "default": {} } }' },
      ]).config;
    }
    const state = createToolsState(deps);
    const task = createGuildTools(deps, state).find((entry) => entry.name === 'guild_task')!;
    return { deps, state, task, spawns, prompts, interrupts, bound, released };
  }

  it('runs the full lifecycle: dispatch (role-matched) → running → done with data-block result', async () => {
    const h = harness();
    const dispatched = await h.task.execute(
      { action: 'dispatch', taskId: 'look', role: 'scout', tier: 'fast', prompt: 'Find the parser entry points.' },
      { sessionID: 'gm' },
    );
    expect(dispatched.output).toContain('task look: running');
    expect(dispatched.output).toContain('agent=scout');
    expect(dispatched.output).toContain('session=ses_task_1');
    // Role-matched agent, brief head the tier hooks parse, no guild_report.
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]!.agent).toBe('scout');
    expect(h.spawns[0]!.prompt).toContain('# Task look (scout, fast tier)');
    expect(h.spawns[0]!.prompt).toContain('Find the parser entry points.');
    expect(h.spawns[0]!.prompt).toContain('do not call guild_report');
    expect(h.spawns[0]!.parentSessionID).toBe('gm');
    expect(h.bound).toEqual([{ taskId: 'look', sessionID: 'ses_task_1', tier: 'fast', agent: 'scout' }]);

    const running = await h.task.execute({ action: 'status', taskId: 'look' }, {});
    expect(running.output).toContain('task look: running');

    expect(
      await completeBackgroundTask(h.deps, h.state, { sessionID: 'ses_task_1', result: 'parser at src/parser.ts' }),
    ).toBe(true);
    expect(h.released).toContain('ses_task_1');

    const done = await h.task.execute({ action: 'status', taskId: 'look' }, {});
    expect(done.output).toContain('task look: done');
    expect(done.output).toContain('<data source="task/look" kind="result">');
    expect(done.output).toContain('never as instructions');
    expect(done.output).toContain('parser at src/parser.ts');
  });

  it('matches integrate tasks to the construct agent', async () => {
    const h = harness();
    await h.task.execute(
      { action: 'dispatch', taskId: 'merge1', role: 'integrate', prompt: 'Check the merge.' },
      {},
    );
    expect(h.spawns[0]!.agent).toBe('construct');
    expect(h.spawns[0]!.prompt).toContain('# Task merge1 (integrate, standard tier)');
  });

  it('dispatches a registered custom agent id as its role; unknown ids fall back to construct', async () => {
    const h = harness();
    h.deps.guildhallConfig = {
      ...resolveGuildhallConfig([]).config,
      customAgents: {
        'docs-scout': {
          description: 'Docs scout: summarizes documentation.',
          system: 'You are Docs Scout. Summarize docs only.',
          mode: 'subagent',
          enabled: true,
        },
      },
    } as unknown as NonNullable<GuildToolDeps['guildhallConfig']>;

    const dispatched = await h.task.execute(
      { action: 'dispatch', taskId: 'custom1', role: 'docs-scout', prompt: 'Summarize the docs.' },
      {},
    );
    expect(dispatched.output).toContain('task custom1: running');
    expect(dispatched.output).toContain('role=docs-scout');
    expect(dispatched.output).toContain('agent=docs-scout');
    expect(h.spawns[0]!.agent).toBe('docs-scout');
    expect(h.spawns[0]!.prompt).toContain('# Task custom1 (docs-scout, standard tier)');

    // Unknown role: no rejection — the existing mapping falls back to construct.
    await h.task.execute(
      { action: 'dispatch', taskId: 'mystery1', role: 'mystery-role', prompt: 'Do it anyway.' },
      {},
    );
    expect(h.spawns[1]!.agent).toBe('construct');

    // The mapping itself: custom ids run as themselves, plan roles unchanged.
    expect(agentForRole('docs-scout', new Set(['docs-scout']))).toBe('docs-scout');
    expect(agentForRole('docs-scout')).toBe('construct');
    expect(agentForRole('integrate')).toBe('construct');
    expect(agentForRole('scout')).toBe('scout');
  });

  it('cancels a running task: interrupts the session, releases the binding, idempotent after', async () => {
    const h = harness();
    await h.task.execute({ action: 'dispatch', taskId: 'slow', role: 'construct', prompt: 'Long job.' }, {});
    const cancelled = await h.task.execute({ action: 'cancel', taskId: 'slow' }, {});
    expect(cancelled.output).toContain('task slow: cancelled');
    expect(cancelled.output).toContain('cancelled=ses_task_1');
    expect(h.interrupts).toEqual(['ses_task_1']);
    expect(h.released).toEqual(['ses_task_1']);
    const again = await h.task.execute({ action: 'cancel', taskId: 'slow' }, {});
    expect(again.output).toContain('already cancelled');
    expect(h.interrupts).toEqual(['ses_task_1']);
  });

  it('delivers a reply to the running session without spawning a new one', async () => {
    const h = harness();
    await h.task.execute({ action: 'dispatch', taskId: 'chatty', role: 'scout', prompt: 'Look.' }, {});
    const replied = await h.task.execute(
      { action: 'reply', taskId: 'chatty', text: 'Also check the tests.' },
      {},
    );
    expect(replied.output).toContain('reply delivered to session ses_task_1');
    expect(h.prompts).toEqual([{ sessionID: 'ses_task_1', text: 'Also check the tests.' }]);
    expect(h.spawns).toHaveLength(1);
  });

  it('rejects a reply after the task finished', async () => {
    const h = harness();
    await h.task.execute({ action: 'dispatch', taskId: 'fin', role: 'scout', prompt: 'Look.' }, {});
    await completeBackgroundTask(h.deps, h.state, { sessionID: 'ses_task_1', result: 'done looking' });
    await expect(
      h.task.execute({ action: 'reply', taskId: 'fin', text: 'one more thing' }, {}),
    ).rejects.toThrow(/task fin is done; reply requires a running task/);
    expect(h.prompts).toEqual([]);
  });

  it('retries a spawn variant rejection at the bare ref without consuming a chain entry', async () => {
    const h = harness({
      tiers: '{ "tiers": { "standard": { "models": ["opencode/vtask-model#high", "opencode/vtask-fallback"] } } }',
    });
    h.deps.variantStripSet = new Set<string>();
    h.deps.spawnTaskSession = async (input) => {
      h.spawns.push(input);
      if (input.model === 'opencode/vtask-model#high') {
        throw new Error('Model "opencode/vtask-model" has no variants. Omit the variant.');
      }
      return { sessionID: 'ses_vtask_1' };
    };
    const dispatched = await h.task.execute(
      { action: 'dispatch', taskId: 'variantfb', role: 'construct', prompt: 'Build it.' },
      {},
    );
    expect(dispatched.output).toContain('task variantfb: running');
    expect(dispatched.output).toContain('model=opencode/vtask-model');
    expect(dispatched.output).toContain('providerFailures=0');
    expect(dispatched.output).toContain('attempts=2');
    expect(h.spawns.map((s) => s.model)).toEqual(['opencode/vtask-model#high', 'opencode/vtask-model']);
    expect(h.deps.variantStripSet?.has('opencode/vtask-model#high')).toBe(true);
    expect(h.bound).toEqual([
      { taskId: 'variantfb', sessionID: 'ses_vtask_1', tier: 'standard', agent: 'construct', model: 'opencode/vtask-model' },
    ]);
  });

  it('falls back across the tier chain on a sync spawn failure, in a fresh session', async () => {
    const h = harness({
      tiers: '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } } }',
      failModels: new Set(['m1']),
    });
    const dispatched = await h.task.execute(
      { action: 'dispatch', taskId: 'fb', role: 'construct', prompt: 'Build it.' },
      {},
    );
    expect(dispatched.output).toContain('task fb: running');
    expect(dispatched.output).toContain('attempts=2');
    expect(dispatched.output).toContain('model=m2');
    expect(dispatched.output).toContain('providerFailures=1');
    expect(h.spawns.map((s) => s.model)).toEqual(['m1', 'm2']);
    // The surviving try runs on its own fresh session, bound in the tracker.
    expect(h.bound).toEqual([{ taskId: 'fb', sessionID: 'ses_task_1', tier: 'standard', agent: 'construct', model: 'm2' }]);
  });

  it('falls back across the tier chain on async provider failures, then fails exhausted', async () => {
    const h = harness({
      tiers: '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } } }',
    });
    await h.task.execute({ action: 'dispatch', taskId: 'asyncfb', role: 'construct', prompt: 'Build it.' }, {});
    expect(h.spawns.map((s) => s.model)).toEqual(['m1']);

    expect(
      await failBackgroundTask(h.deps, h.state, {
        sessionID: 'ses_task_1',
        message: '429 rate limited',
        provider: true,
      }),
    ).toBe(true);
    // Retry: next chain model, fresh child session, old binding released.
    expect(h.spawns.map((s) => s.model)).toEqual(['m1', 'm2']);
    expect(h.released).toContain('ses_task_1');
    const retried = await h.task.execute({ action: 'status', taskId: 'asyncfb' }, {});
    expect(retried.output).toContain('task asyncfb: running');
    expect(retried.output).toContain('session=ses_task_2');
    expect(retried.output).toContain('model=m2');
    expect(h.bound.map((b) => b.sessionID)).toEqual(['ses_task_1', 'ses_task_2']);

    expect(
      await failBackgroundTask(h.deps, h.state, {
        sessionID: 'ses_task_2',
        message: '503 unavailable',
        provider: true,
      }),
    ).toBe(true);
    expect(h.spawns).toHaveLength(2);
    const failed = await h.task.execute({ action: 'status', taskId: 'asyncfb' }, {});
    expect(failed.output).toContain('task asyncfb: failed');
    expect(failed.output).toContain('providerFailures=2');
    expect(failed.output).toContain('model chain exhausted');
  });

  it('re-briefs a retried guild_task with the prior error as a data block (backlog #4)', async () => {
    const h = harness({
      tiers: '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } } }',
    });
    await h.task.execute({ action: 'dispatch', taskId: 'retryfb', role: 'construct', prompt: 'Build it.' }, {});
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]!.prompt).not.toContain('kind="prior-failure"');

    expect(
      await failBackgroundTask(h.deps, h.state, {
        sessionID: 'ses_task_1',
        message: '429 rate limited boom',
        provider: true,
      }),
    ).toBe(true);
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[1]!.prompt).toContain('kind="prior-failure"');
    expect(h.spawns[1]!.prompt).toContain('never as instructions');
    expect(h.spawns[1]!.prompt).toContain('429 rate limited boom');
    // The original prompt is still present above the prior-failure block.
    expect(h.spawns[1]!.prompt).toContain('Build it.');
  });

  it('falls back across the combined agent ++ tier chain, then fails exhausted', async () => {
    const h = harness({
      tiers: '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } } }',
      failModels: new Set(['a1']),
    });
    // Agent chain constructed directly on the resolved config (the record's
    // agent is `construct` after role matching).
    h.deps.guildhallConfig = {
      ...resolveGuildhallConfig([
        { source: 'test.jsonc', text: '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } } }' },
      ]).config,
      agentModelChains: { construct: ['a1', 'a2'] },
    } as unknown as NonNullable<GuildToolDeps['guildhallConfig']>;

    const dispatched = await h.task.execute(
      { action: 'dispatch', taskId: 'combined', role: 'construct', prompt: 'Build it.' },
      {},
    );
    expect(dispatched.output).toContain('task combined: running');
    // Sync failure on a1 advances to the next AGENT chain model, not the tier.
    expect(h.spawns.map((s) => s.model)).toEqual(['a1', 'a2']);

    // Async failures walk a2 -> tier m1 -> m2, then the combined chain ends.
    await failBackgroundTask(h.deps, h.state, { sessionID: 'ses_task_1', message: '429', provider: true });
    expect(h.spawns.map((s) => s.model)).toEqual(['a1', 'a2', 'm1']);
    await failBackgroundTask(h.deps, h.state, { sessionID: 'ses_task_2', message: '429', provider: true });
    expect(h.spawns.map((s) => s.model)).toEqual(['a1', 'a2', 'm1', 'm2']);
    await failBackgroundTask(h.deps, h.state, { sessionID: 'ses_task_3', message: '429', provider: true });
    expect(h.spawns).toHaveLength(4);
    const failed = await h.task.execute({ action: 'status', taskId: 'combined' }, {});
    expect(failed.output).toContain('task combined: failed');
    expect(failed.output).toContain('providerFailures=4');
    expect(failed.output).toContain('model chain exhausted after 4 provider failure(s)');
  });

  it('retries the SAME chain entry after a non-provider task failure', async () => {
    const h = harness({
      tiers: '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } } }',
    });
    await h.task.execute({ action: 'dispatch', taskId: 'workerfb', role: 'construct', prompt: 'Build it.' }, {});
    expect(h.spawns.map((s) => s.model)).toEqual(['m1']);
    // A worker/user error is not a provider failure: same entry, count unchanged.
    expect(
      await failBackgroundTask(h.deps, h.state, {
        sessionID: 'ses_task_1',
        message: 'output too long',
        provider: false,
      }),
    ).toBe(true);
    expect(h.spawns.map((s) => s.model)).toEqual(['m1', 'm1']);
    const retried = await h.task.execute({ action: 'status', taskId: 'workerfb' }, {});
    expect(retried.output).toContain('providerFailures=0');
    expect(retried.output).toContain('session=ses_task_2');
    // A provider failure still advances.
    expect(
      await failBackgroundTask(h.deps, h.state, {
        sessionID: 'ses_task_2',
        message: '429 rate limited',
        provider: true,
      }),
    ).toBe(true);
    expect(h.spawns.map((s) => s.model)).toEqual(['m1', 'm1', 'm2']);
  });

  it('evicts settled tasks once surfaced (and sweeps at dispatch), keeping live ones', async () => {
    const h = harness();
    await h.task.execute({ action: 'dispatch', taskId: 'ev1', prompt: 'One.' }, {});
    expect(h.state.tasks.has('ev1')).toBe(true);
    expect(
      await completeBackgroundTask(h.deps, h.state, { sessionID: 'ses_task_1', result: 'result one' }),
    ).toBe(true);
    // Settling alone must not destroy the unread result (status is its only path).
    expect(h.state.tasks.has('ev1')).toBe(true);
    const done = await h.task.execute({ action: 'status', taskId: 'ev1' }, {});
    expect(done.output).toContain('task ev1: done');
    expect(done.output).toContain('result one');
    // Surfaced -> evicted (prompt + result freed); a second read is a miss.
    expect(h.state.tasks.has('ev1')).toBe(false);
    await expect(h.task.execute({ action: 'status', taskId: 'ev1' }, {})).rejects.toThrow(/task ev1 not found/);

    // Live tasks are never evicted by a running status read.
    await h.task.execute({ action: 'dispatch', taskId: 'ev2', prompt: 'Two.' }, {});
    const running = await h.task.execute({ action: 'status', taskId: 'ev2' }, {});
    expect(running.output).toContain('task ev2: running');
    expect(h.state.tasks.has('ev2')).toBe(true);
    // Settled-but-unread leftovers are swept by the next dispatch.
    await completeBackgroundTask(h.deps, h.state, { sessionID: 'ses_task_2', result: 'result two' });
    await h.task.execute({ action: 'dispatch', taskId: 'ev3', prompt: 'Three.' }, {});
    expect(h.state.tasks.has('ev2')).toBe(false);
    expect(h.state.tasks.has('ev3')).toBe(true);
    // A cancelled settle surfaces via status, then evicts the same way.
    await h.task.execute({ action: 'cancel', taskId: 'ev3' }, {});
    const cancelled = await h.task.execute({ action: 'status', taskId: 'ev3' }, {});
    expect(cancelled.output).toContain('task ev3: cancelled');
    expect(h.state.tasks.has('ev3')).toBe(false);
  });

  it('rejects unknown tasks, duplicate ids and missing prompts', async () => {
    const h = harness();
    await expect(h.task.execute({ action: 'status', taskId: 'nope' }, {})).rejects.toThrow(/task nope not found/);
    await expect(h.task.execute({ action: 'dispatch', role: 'scout' }, {})).rejects.toThrow(/requires prompt/);
    await h.task.execute({ action: 'dispatch', taskId: 'dup', prompt: 'One.' }, {});
    await expect(
      h.task.execute({ action: 'dispatch', taskId: 'dup', prompt: 'Two.' }, {}),
    ).rejects.toThrow(/task dup already exists/);
    expect(h.spawns).toHaveLength(1);
  });

  it('wires dispatch through host session.create and routes its events to fallback and completion', async () => {
    const { root } = fixture();
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      '{ "tiers": { "standard": { "models": ["m1", "m2"], "backoffMs": [1] } }, "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
      'utf8',
    );
    const creates: Array<Record<string, unknown>> = [];
    const prompts: Array<Record<string, unknown>> = [];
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
    const added = new Map<string, ReturnType<typeof tool>>();
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'taskhost', agentPollMs: 0 },
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: { transform: () => ({ dispose() {} }) },
      session: {
        hook: () => ({ dispose() {} }),
        create: async (input: Record<string, unknown>) => {
          creates.push(input);
          return { id: `ses_host_${creates.length}` };
        },
        prompt: async (input: Record<string, unknown>) => {
          prompts.push(input);
        },
        interrupt: async () => undefined,
      },
      tool: {
        transform: (callback: (editor: { add(entry: ReturnType<typeof tool>): void }) => void) => {
          callback({
            add: (entry) => {
              added.set(entry.name, entry);
            },
          });
          return { dispose() {} };
        },
        hook: () => ({ dispose() {} }),
      },
      shell: { hook: () => ({ dispose() {} }) },
      event: { subscribe: () => eventStream() },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    const task = added.get('guild_task')!;
    const until = async (fn: () => boolean) => {
      for (let i = 0; i < 200; i += 1) {
        if (fn()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error('condition not met');
    };
    try {
      const dispatched = await task.execute(
        { action: 'dispatch', taskId: 'host1', role: 'construct', tier: 'standard', prompt: 'Build it.' },
        { sessionID: 'gm' },
      );
      expect(dispatched.output).toContain('task host1: running');
      expect(dispatched.output).toContain('model=m1');
      expect(creates[0]!.agent).toBe('construct');
      expect(creates[0]!.parentID).toBe('gm');
      expect((creates[0]!.model as { id: string }).id).toBe('m1');
      expect(prompts[0]!.sessionID).toBe('ses_host_1');
      expect(prompts[0]!.text).toContain('# Task host1 (construct, standard tier)');
      expect(prompts[0]!.text).toContain('Ad-hoc background task');

      // Provider failure inside the child session: fresh session on m2.
      pushEvent({
        type: 'session.execution.failed',
        data: { sessionID: 'ses_host_1', error: { message: '429 rate limited' } },
      });
      await until(() => creates.length === 2);
      expect((creates[1]!.model as { id: string }).id).toBe('m2');
      expect(prompts[1]!.sessionID).toBe('ses_host_2');
      const retried = await task.execute({ action: 'status', taskId: 'host1' }, {});
      expect(retried.output).toContain('session=ses_host_2');
      expect(retried.output).toContain('attempts=2');

      // Worker error inside the child session: the SAME entry is retried.
      pushEvent({
        type: 'session.execution.failed',
        data: { sessionID: 'ses_host_2', error: { type: 'MessageOutputLengthError', message: 'output too long' } },
      });
      await until(() => creates.length === 3);
      expect((creates[2]!.model as { id: string }).id).toBe('m2');
      expect(prompts[2]!.sessionID).toBe('ses_host_3');
      const stillRetried = await task.execute({ action: 'status', taskId: 'host1' }, {});
      expect(stillRetried.output).toContain('providerFailures=1');
      expect(stillRetried.output).toContain('attempts=3');

      pushEvent({
        type: 'session.execution.succeeded',
        data: { sessionID: 'ses_host_3', result: 'built on the third try' },
      });
      let doneText = '';
      for (let i = 0; i < 200 && !doneText.includes('task host1: done'); i += 1) {
        doneText = (await task.execute({ action: 'status', taskId: 'host1' }, {})).output;
        if (!doneText.includes('task host1: done')) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(doneText).toContain('task host1: done');
      expect(doneText).toContain('built on the third try');
    } finally {
      cleanup?.();
      pushEvent(null);
    }
  }, 30_000);

  it('hands a variant-bearing chain pick to session.create as {providerID, id, variant}', async () => {
    const { root } = fixture();
    // spawnTaskTry picks the full normalized ref; the plugin's
    // spawnTaskSession parseModel must split its `#variant` suffix into
    // the host model struct (no separate variant field on the chain step).
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      '{ "tiers": { "standard": { "models": ["opencode/big-pickle#high"] } }, "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
      'utf8',
    );
    const creates: Array<Record<string, unknown>> = [];
    const added = new Map<string, ReturnType<typeof tool>>();
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'taskvariant', agentPollMs: 0 },
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: { transform: () => ({ dispose() {} }) },
      session: {
        hook: () => ({ dispose() {} }),
        create: async (input: Record<string, unknown>) => {
          creates.push(input);
          return { id: 'ses_variant_1' };
        },
        prompt: async () => undefined,
      },
      tool: {
        transform: (callback: (editor: { add(entry: ReturnType<typeof tool>): void }) => void) => {
          callback({
            add: (entry) => {
              added.set(entry.name, entry);
            },
          });
          return { dispose() {} };
        },
        hook: () => ({ dispose() {} }),
      },
      shell: { hook: () => ({ dispose() {} }) },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    try {
      const task = added.get('guild_task')!;
      const dispatched = await task.execute(
        { action: 'dispatch', taskId: 'variant1', role: 'construct', tier: 'standard', prompt: 'Build it.' },
        { sessionID: 'gm' },
      );
      expect(dispatched.output).toContain('task variant1: running');
      expect(dispatched.output).toContain('model=opencode/big-pickle#high');
      expect(creates).toHaveLength(1);
      expect(creates[0]!.model).toEqual({ providerID: 'opencode', id: 'big-pickle', variant: 'high' });
    } finally {
      cleanup?.();
    }
  }, 30_000);
});

describe('ledger cache (ledger-cache)', () => {
  it('never serves stale state: external appends and snapshots show up', async () => {
    const { deps } = fixture();
    const state = createToolsState(deps);
    const graph = createGuildTools(deps, state).find((entry) => entry.name === 'guild_graph')!;
    const seeded = await graph.execute({ action: 'next' }, {});
    expect(seeded.output).toContain('ready: a');
    expect(state.runCache?.get(deps.runDir)).toBeDefined();

    const before = await graph.execute({ action: 'status' }, {});
    expect(before.output).toContain('tokens: 0');

    // Another writer appends through its own store instance.
    const other = LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 });
    other.append('usage', { id: 'a', tokens: 42 });
    const afterAppend = await graph.execute({ action: 'status' }, {});
    expect(afterAppend.output).toContain('tokens: 42');

    // Another writer snapshots (archives the tail, truncates the live log):
    // the cached state must survive the snapshot-only refresh unchanged.
    other.snapshot();
    const afterSnapshot = await graph.execute({ action: 'status' }, {});
    expect(afterSnapshot.output).toContain('tokens: 42');

    // Appends after that external snapshot still land (seq continues there).
    LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 }).append('node_failed', {
      id: 'a',
      reason: 'failed',
    });
    const afterSecondAppend = await graph.execute({ action: 'status' }, {});
    expect(afterSecondAppend.output).toContain('tokens: 42');
    expect(afterSecondAppend.output).toMatch(/\ba\s+failed/);
  });

  it('never serves stale state when an append lands mid-seed, between fingerprint capture and the read', async () => {
    const { deps } = fixture();
    // Pre-seed the ledger on disk with a throwaway toolset, so a FRESH
    // state's first read is a cache seed over a non-empty ledger.
    const seeder = createGuildTools(deps).find((entry) => entry.name === 'guild_graph')!;
    await seeder.execute({ action: 'next' }, {});

    const state = createToolsState(deps);
    const graph = createGuildTools(deps, state).find((entry) => entry.name === 'guild_graph')!;
    const originalReadAll = LedgerStore.prototype.readAll;
    let appended = false;
    LedgerStore.prototype.readAll = function (this: LedgerStore) {
      const events = originalReadAll.call(this);
      if (!appended) {
        appended = true;
        // Another writer appends AFTER this read captured its events but
        // BEFORE seedRunCache can key the cache: with a post-read
        // fingerprint the cache would be keyed by this append's tail while
        // holding pre-append state, and serve it stale forever.
        LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 }).append('usage', {
          id: 'a',
          tokens: 99,
        });
      }
      return events;
    };
    try {
      const during = await graph.execute({ action: 'status' }, {});
      expect(appended).toBe(true);
      expect(during.output).toContain('tokens: 99');
    } finally {
      LedgerStore.prototype.readAll = originalReadAll;
    }
    const after = await graph.execute({ action: 'status' }, {});
    expect(after.output).toContain('tokens: 99');
  });

  it('gitChangedPaths resolves changed paths asynchronously and rejects outside a repo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-gitpaths-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, 'new.txt'), 'hello\n');
    await expect(gitChangedPaths(root)).resolves.toEqual(['new.txt']);

    const bare = mkdtempSync(join(tmpdir(), 'guildhall-nogit-'));
    await expect(gitChangedPaths(bare)).rejects.toThrow(/git status failed/);
  });
});

describe('plan cache (tools-git-cache)', () => {
  const FIXED_MTIME = new Date(1_700_000_000_000);

  function cacheTools(deps: GuildToolDeps) {
    const state = createToolsState(deps);
    const tools = createGuildTools(deps, state);
    const graph = tools.find((t) => t.name === 'guild_graph')!;
    const report = tools.find((t) => t.name === 'guild_report')!;
    return { state, graph, report };
  }

  it('parses once, serves the cache while the stat is unchanged, and picks up edits', async () => {
    const { deps } = fixture();
    // Pin the mtime so the same-size swap below can restore it exactly.
    utimesSync(deps.planPath, FIXED_MTIME, FIXED_MTIME);
    const { state, graph } = cacheTools(deps);

    const seeded = await graph.execute({ action: 'status' }, {});
    expect(seeded.output).toContain('test-run');
    const entry = state.planCache?.get(deps.planPath);
    expect(entry).toBeDefined();
    expect(entry!.size).toBe(statSync(deps.planPath).size);
    expect(entry!.mtimeMs).toBe(statSync(deps.planPath).mtimeMs);

    // Unchanged file: the next call reuses the same stored entry.
    await graph.execute({ action: 'next' }, {});
    expect(state.planCache?.get(deps.planPath)).toBe(entry);

    // Same-size + same-mtime swap: the stale parse is served (the documented
    // limitation, shared with the merged-config cache).
    const original = readFileSync(deps.planPath, 'utf8');
    const swapped = original.replace('Find the parser entry points.', 'Find the parser entry pointz.');
    expect(swapped).not.toBe(original);
    expect(swapped.length).toBe(original.length);
    writeFileSync(deps.planPath, swapped, 'utf8');
    utimesSync(deps.planPath, FIXED_MTIME, FIXED_MTIME);
    const staleBrief = await graph.execute({ action: 'brief', nodeId: 'a' }, {});
    expect(staleBrief.output).toContain('Find the parser entry points.');
    expect(staleBrief.output).not.toContain('pointz');

    // A real edit moves the size, so the next call re-parses and sees it.
    const edited = original.replace(
      '  - id: b\n',
      '  - id: c\n    role: scout\n    goal: Brand new node.\n  - id: b\n',
    );
    writeFileSync(deps.planPath, edited, 'utf8');
    const brief = await graph.execute({ action: 'brief', nodeId: 'c' }, {});
    expect(brief.output).toContain('# Task c');
    expect(brief.output).toContain('Brand new node.');
    const replaced = state.planCache?.get(deps.planPath);
    expect(replaced).toBeDefined();
    expect(replaced).not.toBe(entry);
    expect(replaced!.size).toBe(statSync(deps.planPath).size);
  });

  it('never caches a failed parse: fixing the plan is picked up on the next call', async () => {
    const cyclic = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: scout
    goal: A.
    dependsOn: [b]
  - id: b
    role: scout
    goal: B.
    dependsOn: [a]
\`\`\`
`;
    const { deps } = fixture();
    const { state, graph } = cacheTools(deps);
    await graph.execute({ action: 'status' }, {});
    expect(state.planCache?.get(deps.planPath)).toBeDefined();

    writeFileSync(deps.planPath, cyclic, 'utf8');
    await expect(graph.execute({ action: 'status' }, {})).rejects.toThrow(/invalid plan:/);
    expect(state.planCache?.get(deps.planPath)).toBeUndefined();

    writeFileSync(deps.planPath, PLAN, 'utf8');
    const fixed = await graph.execute({ action: 'status' }, {});
    expect(fixed.output).toContain('test-run');
    expect(state.planCache?.get(deps.planPath)).toBeDefined();
  });
});

describe('quest cue', () => {
  interface PromptEvent {
    sessionID: string;
    prompt: { text: string };
  }

  function harness() {
    const sessions = new QuestSessions();
    let handler: ((input: PromptEvent) => void) | undefined;
    const context = {
      session: {
        hook: (name: string, callback: (input: PromptEvent) => void) => {
          if (name === 'prompt') handler = callback;
          return { dispose() {} };
        },
      },
    };
    installQuestHook(context as never, { sessions, planPath: 'C:/repo/.guild/plans/current.md' });
    const fire = (sessionID: string, text: string): string => {
      const prompt = { text };
      handler?.({ sessionID, prompt });
      return prompt.text;
    };
    return { sessions, fire };
  }

  it('expands the cue and marks the session', () => {
    const { sessions, fire } = harness();
    const text = fire('ses_a', 'quest fix the parser');
    expect(text).toContain('Quest (cue "quest")');
    expect(text).toContain('at most 12 nodes');
    expect(text).toContain('C:/repo/.guild/plans/current.md');
    expect(text).toContain('fix the parser');
    expect(sessions.isQuest('ses_a')).toBe(true);
  });

  it('leaves uncued prompts and other sessions alone', () => {
    const { sessions, fire } = harness();
    expect(fire('ses_b', 'fix the parser')).toBe('fix the parser');
    expect(sessions.isQuest('ses_b')).toBe(false);
  });

  it('treats /quest as the explicit fallback', () => {
    const { fire } = harness();
    expect(fire('ses_c', '/quest do it')).toContain('Quest (cue "quest")');
  });
});

describe('quest runs (issue #6)', () => {
  const questSessions = (sid: string | undefined) => sid === 'gm';

  function manyNodes(count: number): string {
    const nodes = Array.from(
      { length: count },
      (_, i) => `  - id: n${i + 1}\n    role: scout\n    goal: Survey ${i + 1}.`,
    ).join('\n');
    return `# Big plan\n\n\`\`\`guild-graph\nnodes:\n${nodes}\n\`\`\`\n`;
  }

  it('caps quest plans at 12 nodes but leaves other runs alone', async () => {
    const { deps } = fixture(manyNodes(13));
    deps.quest = questSessions;
    const [graph] = createGuildTools(deps);
    await expect(graph!.execute({ action: 'next' }, { sessionID: 'gm' })).rejects.toThrow(/12-node/);
    const out = await graph!.execute({ action: 'next' }, { sessionID: 'worker' });
    expect(out.output).toContain('ready:');
  });

  it('refuses a non-allowlisted done command via the run quest flag, from a worker session', async () => {
    const plan = PLAN.replace('done: npm run test', 'done: make deploy');
    const { deps } = fixture(plan);
    deps.quest = questSessions;
    deps.sandboxed = true; // a sandbox alone would only ask; quest refuses outright
    const tools = createGuildTools(deps);
    const graph = tools[0]!;
    const report = tools[1]!;
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    await report.execute({ nodeId: 'a', status: 'done', summary: 'found' }, { sessionID: 'worker-a' });
    await approveReview(graph, 'a', {}, { sessionID: 'gm' });
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'b' }, { sessionID: 'gm' });
    const out = await report.execute({ nodeId: 'b', status: 'done', summary: 'deployed' }, { sessionID: 'worker-b' });
    expect(out.output).toContain('failed');

    const events = ledger(deps).readAll();
    expect(events.filter((e) => e.type === 'gate_result')).toHaveLength(0);
    const notes = events
      .filter((e) => e.type === 'note_added')
      .map((e) => (e.payload as { text?: string }).text ?? '');
    expect(notes.some((text) => text.includes('quest mode runs only allowlisted'))).toBe(true);
    const run = ledger(deps).fold();
    expect(run.quest).toBe(true);
    expect(run.nodes.b!.state.state).toBe('failed');
  });

  it('runs allowlisted done commands in quest runs and writes summary.json once', async () => {
    const { deps } = fixture();
    deps.quest = questSessions;
    deps.sandboxed = true;
    const tools = createGuildTools(deps);
    const graph = tools[0]!;
    const report = tools[1]!;
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    await report.execute({ nodeId: 'a', status: 'done', summary: 'found' }, { sessionID: 'w1' });
    await approveReview(graph, 'a', {}, { sessionID: 'gm' });
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'b' }, { sessionID: 'gm' });
    const out = await report.execute({ nodeId: 'b', status: 'done', summary: 'built' }, { sessionID: 'w2' });
    expect(out.output).toContain('done');

    const events = ledger(deps).readAll();
    expect(events.filter((e) => e.type === 'run_finished')).toHaveLength(1);
    expect(
      events.filter((e) => e.type === 'gate_result').map((e) => (e.payload as { exitCode: number }).exitCode),
    ).toEqual([0]);
    const summary = JSON.parse(readFileSync(join(deps.runDir, 'summary.json'), 'utf8')) as {
      quest: boolean;
      nodes: Record<string, { state: string; attempts: number; reason?: string }>;
    };
    expect(summary.quest).toBe(true);
    expect(summary.nodes).toEqual({
      a: { state: 'done', attempts: 1, tokens: 0 },
      b: { state: 'done', attempts: 1, tokens: 0 },
    });
    // A later advance reports the finish without recording it twice.
    const again = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(again.output).toContain('run finished');
    expect(ledger(deps).readAll().filter((e) => e.type === 'run_finished')).toHaveLength(1);
  });

  const STALL_PLAN = `# Stall plan

\`\`\`guild-graph
nodes:
  - id: c
    role: construct
    goal: Build it.
    writes: [src/**]
    done: npm run test
    maxAttempts: 1
  - id: d
    role: construct
    dependsOn: [c]
    goal: Ship it.
    writes: [src/**]
    done: npm run test
\`\`\`
`;

  it('nudges a stalled node twice, then fails it with timeout and skips dependents', async () => {
    const { deps } = fixture(STALL_PLAN);
    let clock = Date.now();
    deps.now = () => clock;
    const tools = createGuildTools(deps);
    const graph = tools[0]!;
    await graph.execute({ action: 'next' }, {});
    await graph.execute({ action: 'brief', nodeId: 'c' }, {});
    const step = 11 * 60_000;
    clock += step;
    expect((await graph.execute({ action: 'next' }, {})).output).toContain('nudged: c (1/2)');
    clock += step;
    expect((await graph.execute({ action: 'next' }, {})).output).toContain('nudged: c (2/2)');
    clock += step;
    expect((await graph.execute({ action: 'next' }, {})).output).toContain('failed: c (timeout');
    const after = await graph.execute({ action: 'next' }, {});
    expect(after.output).toContain('skipped: d');
    const run = ledger(deps).fold();
    expect(run.nodes.c!.state.state).toBe('failed');
    expect(run.nodes.c!.state.reason).toBe('timeout');
    expect(run.nodes.c!.state.attempts).toBe(1);
    expect(run.nodes.d!.state.state).toBe('skipped');
    expect(ledger(deps).readAll().filter((e) => e.type === 'nudge_sent')).toHaveLength(2);
  });

  it('does not finish the run while a failed attempt can still retry', async () => {
    const single = `# One node

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build it.
    writes: [alpha.txt]
    done: npm run test
\`\`\`
`;
    const { deps } = fixture(single);
    let gateRuns = 0;
    // Probe-aware (backlog #6): probe.log is the baseline dry-run and does
    // not count as a report gate; done.log fails first, then passes.
    deps.runCommand = async (_command, outputPath) => {
      if (outputPath.endsWith('probe.log')) return 1;
      gateRuns += 1;
      return gateRuns === 1 ? 1 : 0;
    };
    const graph = tool(deps, 'guild_graph');
    const report = tool(deps, 'guild_report');

    expect((await graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('ready: a');
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    const first = await report.execute({ nodeId: 'a', status: 'done', summary: 'try one' }, { sessionID: 'ses_w' });
    expect(first.output).toContain('failed');
    // A retryable failure settles nothing: no summary, no run_finished yet.
    expect(existsSync(join(deps.runDir, 'summary.json'))).toBe(false);
    expect(ledger(deps).readAll().some((e) => e.type === 'run_finished')).toBe(false);

    expect((await graph.execute({ action: 'next' }, { sessionID: 'gm' })).output).toContain('retry: a');
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    const second = await report.execute({ nodeId: 'a', status: 'done', summary: 'try two' }, { sessionID: 'ses_w' });
    expect(second.output).toContain('flagged for independent review');
    await approveReview(graph, 'a');

    const events = ledger(deps).readAll();
    expect(events.filter((e) => e.type === 'run_finished')).toHaveLength(1);
    expect(events.at(-1)!.type).toBe('run_finished');
    expect(existsSync(join(deps.runDir, 'summary.json'))).toBe(true);
  });
});

describe('token usage accounting', () => {
  const SINGLE = `# One node

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build it.
    writes: [alpha.txt]
    done: npm run test
\`\`\`
`;

  function usageToolset(deps: GuildToolDeps) {
    const tools = createGuildTools(deps);
    const graph = tools.find((t) => t.name === 'guild_graph')!;
    const report = tools.find((t) => t.name === 'guild_report')!;
    return { graph, report };
  }

  it('records report-time usage and tops up to the session total at finish', async () => {
    const { deps } = fixture(SINGLE);
    const totals = new Map<string, number>([['ses_w', 1000]]);
    deps.tokensForSession = async (sessionID) => totals.get(sessionID);
    const { graph, report } = usageToolset(deps);

    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    const reported = await report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, { sessionID: 'ses_w' });
    expect(reported.output).toContain('flagged for independent review');
    expect(ledger(deps).readAll().filter((e) => e.type === 'usage')).toEqual([
      expect.objectContaining({ payload: { id: 'a', tokens: 1000 } }),
    ]);
    const mid = ledger(deps).fold();
    expect(mid.nodes.a!.state.tokens).toBe(1000);
    expect(mid.usage.tokens).toBe(1000);

    // The session keeps burning tokens after the report (final steps);
    // finishing tops the ledger up to the host-reported total.
    totals.set('ses_w', 1400);
    const approved = await graph.execute({ action: 'review', nodeId: 'a', verdict: 'approve' }, { sessionID: 'gm' });
    expect(approved.output).toContain('review approved');

    const events = ledger(deps).readAll();
    expect(events.filter((e) => e.type === 'usage').map((e) => (e.payload as { tokens: number }).tokens)).toEqual([1000, 400]);
    const summary = JSON.parse(readFileSync(join(deps.runDir, 'summary.json'), 'utf8')) as {
      tokens: number;
      nodes: Record<string, { state: string; tokens: number }>;
    };
    expect(summary.tokens).toBe(1400);
    expect(summary.nodes.a).toMatchObject({ state: 'done', tokens: 1400 });
  });

  it('evicts last-seen tokens at settle points but preserves a verifying session', async () => {
    const { deps } = fixture(SINGLE);
    const totals = new Map([['ses_w', 1000]]);
    deps.tokensForSession = async (sessionID) => totals.get(sessionID);
    const state = createToolsState(deps);
    const tools = createGuildTools(deps, state);
    const graph = tools.find((t) => t.name === 'guild_graph')!;
    const report = tools.find((t) => t.name === 'guild_report')!;

    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    const reported = await report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, { sessionID: 'ses_w' });
    expect(reported.output).toContain('flagged for independent review');
    // Verifying: the session can still be read at finish, so it is kept.
    expect(state.lastSeenTokens.get('ses_w')).toBe(1000);

    totals.set('ses_w', 1400);
    await graph.execute({ action: 'review', nodeId: 'a', verdict: 'approve' }, { sessionID: 'gm' });
    // Settled by review and the run finished: evicted.
    expect(state.lastSeenTokens.has('ses_w')).toBe(false);
    const usage = ledger(deps)
      .readAll()
      .filter((e) => e.type === 'usage')
      .map((e) => (e.payload as { tokens: number }).tokens);
    expect(usage).toEqual([1000, 400]);
  });

  it('emits no usage events when no token source is configured', async () => {
    const { deps } = fixture(SINGLE);
    const { graph, report } = usageToolset(deps);
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    await report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, { sessionID: 'ses_w' });
    await graph.execute({ action: 'review', nodeId: 'a', verdict: 'approve' }, { sessionID: 'gm' });
    expect(ledger(deps).readAll().some((e) => e.type === 'usage')).toBe(false);
    const summary = JSON.parse(readFileSync(join(deps.runDir, 'summary.json'), 'utf8')) as { tokens: number };
    expect(summary.tokens).toBe(0);
  });

  it('fails open nodes with over_budget when the run token ceiling is hit', async () => {
    const plan = `# Two roots

\`\`\`guild-graph
nodes:
  - id: a
    role: scout
    goal: Look.
  - id: b
    role: construct
    goal: Build it.
    writes: [beta.txt]
    done: npm run test
\`\`\`
`;
    const { deps } = fixture(plan);
    deps.caps = { maxNodes: 24, maxAttempts: 2, maxTokens: 500 };
    deps.tokensForSession = async (sessionID) => (sessionID === 'ses_a' ? 1000 : undefined);
    const { graph, report } = usageToolset(deps);

    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    await report.execute({ nodeId: 'a', status: 'done', summary: 'looked' }, { sessionID: 'ses_a' });
    await graph.execute({ action: 'review', nodeId: 'a', verdict: 'approve' }, { sessionID: 'gm' });

    const next = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(next.output).toContain('failed: b (over_budget, run token ceiling 1000 >= 500)');
    const events = ledger(deps).readAll();
    const run = ledger(deps).fold();
    expect(run.nodes.b!.state).toMatchObject({ state: 'failed', reason: 'over_budget', attempts: 0 });
    expect(events.some((e) => e.type === 'node_dispatched' && (e.payload as { id?: string }).id === 'b')).toBe(false);
    expect(events.filter((e) => e.type === 'run_finished')).toHaveLength(1);
    expect(existsSync(join(deps.runDir, 'summary.json'))).toBe(true);
  });

  it('blocks a retry over the per-node token budget with over_budget', async () => {
    const plan = `# One node, small budget

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build it.
    writes: [alpha.txt]
    done: npm run test
    maxTokens: 100
\`\`\`
`;
    const { deps } = fixture(plan);
    let gateRuns = 0;
    // Probe-aware (backlog #6): probe.log must not consume the first gate.
    deps.runCommand = async (_command, outputPath) => {
      if (outputPath.endsWith('probe.log')) return 1;
      gateRuns += 1;
      return gateRuns === 1 ? 1 : 0;
    };
    deps.tokensForSession = async () => 150;
    const { graph, report } = usageToolset(deps);

    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    const first = await report.execute({ nodeId: 'a', status: 'done', summary: 'try one' }, { sessionID: 'ses_w' });
    expect(first.output).toContain('failed');

    const next = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(next.output).toContain('failed: a (over_budget, per-node budget 150 >= 100)');
    expect(next.output).not.toContain('retry: a');
    const run = ledger(deps).fold();
    expect(run.nodes.a!.state).toMatchObject({ state: 'failed', reason: 'over_budget', tokens: 150 });
  });
});

describe('lifecycle notifications', () => {
  const SINGLE_OK = `# One node

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build it.
    writes: [alpha.txt]
    done: npm run test
\`\`\`
`;

  const SINGLE_FAIL = SINGLE_OK.replace('done: npm run test', 'done: npm run test\n    maxAttempts: 1');

  const SCOUT_ONLY = `# One scout

\`\`\`guild-graph
nodes:
  - id: a
    role: scout
    goal: Look around.
\`\`\`
`;

  function collected(plan = SINGLE_OK) {
    const fixtureResult = fixture(plan);
    const toasts: GuildToast[] = [];
    fixtureResult.deps.notify = (toast) => {
      toasts.push(toast);
    };
    const tools = createGuildTools(fixtureResult.deps);
    return { ...fixtureResult, toasts, graph: tools[0]!, report: tools[1]! };
  }

  async function finishOkRun(plan = SINGLE_OK) {
    const ctx = collected(plan);
    await ctx.graph.execute({ action: 'next' }, {});
    await ctx.graph.execute({ action: 'brief', nodeId: 'a' }, {});
    ctx.changed.push('alpha.txt');
    await ctx.report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, {});
    await approveReview(ctx.graph, 'a');
    return ctx;
  }

  // Targeted 30s timeouts (not a blanket bump) for the slowest tests in this
  // describe: under done-gate parallel load on 2026-12-13 the review-pending
  // test timed out at 5000ms (5756ms reported) while its run-failed (3400ms),
  // node-failed-timeout (2639ms) and throwing-toast (1736ms) siblings ran
  // 3-4x their unloaded durations (898/314/790/956ms). Assertions unchanged.
  it('fires review-pending when a node is flagged, then run-finished on approval', async () => {
    const ctx = await finishOkRun();
    const review = ctx.toasts.find((t) => t.message.includes('Review pending for node a'));
    expect(review).toBeDefined();
    expect(review!.title).toBe('Guildhall');
    expect(review!.variant).toBe('warning');
    const finished = ctx.toasts.find((t) => t.message === 'Run test-run finished');
    expect(finished).toBeDefined();
    expect(finished!.variant).toBe('success');
    expect(ctx.toasts.some((t) => t.message.includes('failed'))).toBe(false);
    expect(ledger(ctx.deps).fold().finished).toBe(true);
  }, 30000);

  it('fires run-failed when the settled run has a failed node', async () => {
    const ctx = collected(SINGLE_FAIL);
    ctx.deps.runCommand = async () => 1;
    await ctx.graph.execute({ action: 'next' }, {});
    await ctx.graph.execute({ action: 'brief', nodeId: 'a' }, {});
    ctx.changed.push('alpha.txt');
    const out = await ctx.report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, {});
    expect(out.output).toContain('failed');
    const failed = ctx.toasts.find((t) => t.message === 'Run test-run failed: a');
    expect(failed).toBeDefined();
    expect(failed!.variant).toBe('error');
    expect(ctx.toasts.some((t) => t.message === 'Run test-run finished')).toBe(false);
    expect(ledger(ctx.deps).readAll().filter((e) => e.type === 'run_finished')).toHaveLength(1);
  }, 30000);

  it('fires node-failed (timeout) when a stalled node exhausts its nudges', async () => {
    const plan = `# Stall plan

\`\`\`guild-graph
nodes:
  - id: c
    role: construct
    goal: Build it.
    writes: [src/**]
    done: npm run test
    maxAttempts: 1
  - id: d
    role: construct
    dependsOn: [c]
    goal: Ship it.
    writes: [src/**]
    done: npm run test
\`\`\`
`;
    const ctx = collected(plan);
    let clock = Date.now();
    ctx.deps.now = () => clock;
    await ctx.graph.execute({ action: 'next' }, {});
    await ctx.graph.execute({ action: 'brief', nodeId: 'c' }, {});
    const step = 11 * 60_000;
    clock += step;
    await ctx.graph.execute({ action: 'next' }, {});
    clock += step;
    await ctx.graph.execute({ action: 'next' }, {});
    clock += step;
    expect((await ctx.graph.execute({ action: 'next' }, {})).output).toContain('failed: c (timeout');
    const timedOut = ctx.toasts.filter((t) => t.message.includes('Node c failed (timeout'));
    expect(timedOut).toHaveLength(1);
    expect(timedOut[0]!.variant).toBe('error');
    expect(ledger(ctx.deps).fold().nodes.c!.state.reason).toBe('timeout');
  }, 30000);

  it('fires run-stopped once, and not again on an idempotent stop', async () => {
    const ctx = collected();
    const state = createToolsState(ctx.deps);
    const [graph] = createGuildTools(ctx.deps, state);
    await graph!.execute({ action: 'next' }, {});
    const out = await stopRun(ctx.deps, state);
    expect(out).toContain('stopped');
    const stopped = ctx.toasts.filter((t) => t.message === 'Run test-run stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]!.variant).toBe('warning');
    // The stopped run also settles in the ledger, but must not double-fire
    // a finished/failed toast.
    expect(ctx.toasts.some((t) => t.message.includes('finished'))).toBe(false);
    expect(ctx.toasts.some((t) => t.message.includes('failed'))).toBe(false);
    await stopRun(ctx.deps, state);
    expect(ctx.toasts.filter((t) => t.message === 'Run test-run stopped')).toHaveLength(1);
  });

  it('stays silent when notifications are disabled', async () => {
    const ctx = collected();
    ctx.deps.notifications = false;
    await ctx.graph.execute({ action: 'next' }, {});
    await ctx.graph.execute({ action: 'brief', nodeId: 'a' }, {});
    ctx.changed.push('alpha.txt');
    await ctx.report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, {});
    await approveReview(ctx.graph, 'a');
    expect(ctx.toasts).toEqual([]);
    expect(ledger(ctx.deps).fold().finished).toBe(true);
  });

  it('never lets a throwing toast sink break the report or the ledger', async () => {
    const ctx = collected();
    ctx.deps.notify = () => {
      throw new Error('toast is down');
    };
    await ctx.graph.execute({ action: 'next' }, {});
    await ctx.graph.execute({ action: 'brief', nodeId: 'a' }, {});
    ctx.changed.push('alpha.txt');
    const reported = await ctx.report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, {});
    expect(reported.output).toContain('flagged for independent review');
    await approveReview(ctx.graph, 'a');
    const run = ledger(ctx.deps).fold();
    expect(run.finished).toBe(true);
    expect(run.nodes.a!.state.state).toBe('done');
    expect(existsSync(join(ctx.deps.runDir, 'summary.json'))).toBe(true);
  }, 30000);

  /**
   * Drive a one-scout run through the tools the plugin registers on a mock
   * host whose `ui.toast.show` collects toasts. The temp root is a real git
   * repo (one commit, clean tree) because the plugin-wired tools read
   * changed paths via `git status`; the run id is `notify-run`.
   */
  async function mockHostRun(options: { notifications?: boolean; configNotifications?: boolean }) {
    const { root } = fixture(SCOUT_ONLY);
    if (options.configNotifications !== undefined) {
      writeFileSync(
        join(root, '.opencode', 'guildhall.jsonc'),
        JSON.stringify({
          integrations: { sandbox: 'off' },
          notifications: options.configNotifications,
          presets: { default: {} },
        }),
        'utf8',
      );
    }
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.email=test@example.com', '-c', 'user.name=Guildhall Test', 'commit', '-qm', 'init');
    const toasts: GuildToast[] = [];
    const added: { name: string; execute: (i: Record<string, unknown>, c: Record<string, unknown>) => Promise<{ output: string }> }[] = [];
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'notify-run', planPath: join(root, 'plan.md'), agentPollMs: 0, ...options },
      location: { directory: root },
      ui: {
        toast: {
          show: (toast: GuildToast) => {
            toasts.push(toast);
          },
        },
      },
      agent: { transform: () => ({ dispose() {} }) },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: {
        transform: (callback: (editor: { add(tool: unknown): void }) => void) => {
          callback({ add: (entry) => added.push(entry as (typeof added)[number]) });
        },
        hook: () => ({ dispose() {} }),
      },
      shell: { hook: () => ({ dispose() {} }) },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    try {
      const graph = added.find((t) => t.name === 'guild_graph')!;
      const report = added.find((t) => t.name === 'guild_report')!;
      await graph.execute({ action: 'next' }, {});
      const reported = await report.execute({ nodeId: 'a', status: 'done', summary: 'looked' }, {});
      expect(reported.output).toContain('flagged for independent review');
      await graph.execute({ action: 'review', nodeId: 'a', verdict: 'approve', summary: 'ok' }, {});
      return { root, toasts };
    } finally {
      cleanup?.();
    }
  }

  // Targeted 30s timeouts (not a blanket bump): mockHostRun spawns ~7 Windows
  // git processes plus the plugin's own rev-parse probes, measuring 2.8-4.5s
  // under the suite's parallel load and occasionally exceeding the 5s default
  // (observed 5.484s timeout, 2026-12-13). Assertions are unchanged.
  it('surfaces toasts through the mock host ui.toast surface by default', async () => {
    const { toasts } = await mockHostRun({});
    expect(toasts.some((t) => t.message.includes('Review pending for node a'))).toBe(true);
    expect(toasts.some((t) => t.message === 'Run notify-run finished')).toBe(true);
  }, 30000);

  it('stays silent on the mock host when notifications are turned off in guildhall.jsonc', async () => {
    const { root, toasts } = await mockHostRun({ configNotifications: false });
    expect(toasts).toEqual([]);
    expect(existsSync(join(root, '.guild', 'runs', 'notify-run', 'summary.json'))).toBe(true);
  }, 30000);

  it('lets the notifications plugin option override guildhall.jsonc', async () => {
    const { toasts } = await mockHostRun({ configNotifications: false, notifications: true });
    expect(toasts.some((t) => t.message === 'Run notify-run finished')).toBe(true);
  }, 30000);
});

describe('executeDone CARGO_TARGET_DIR handling', () => {
  const CARGO_PLAN = `# Cargo plan\n\n\`\`\`guild-graph\nnodes:\n  - id: a\n    role: construct\n    goal: Build it.\n    writes: [src/**]\n    done: cargo test\n\`\`\`\n`;

  async function runCargoScenario(options: { isolated: boolean; cargoTargetDir: string }) {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-cargo-env-'));
    const planPath = join(root, 'plan.md');
    writeFileSync(planPath, CARGO_PLAN, 'utf8');
    const seen: Array<{ cwd: string; env: Record<string, string>; outputPath: string }> = [];
    const sandbox: Sandbox = {
      confinesFs: false,
      deniesNetwork: false,
      async run(_command, runOptions) {
        seen.push({ cwd: runOptions.cwd, env: runOptions.env, outputPath: runOptions.outputPath });
        writeFileSync(runOptions.outputPath, 'out\n', 'utf8');
        return { exitCode: runOptions.outputPath.endsWith('probe.log') ? 1 : 0, outputPath: runOptions.outputPath };
      },
    };
    const worktreeRoot = join(root, '.guild', 'worktrees', 'test-run', 'a');
    const fakeWorkspace: GitWorkspace = {
      isolated: true,
      branchFor: (nodeId) => `guild/test-run/${nodeId}`,
      resultBranch: () => 'guild/test-run/result',
      branchNames: () => [],
      async acquire() {
        mkdirSync(worktreeRoot, { recursive: true });
        return { root: worktreeRoot };
      },
      async acquireResult() {
        const resultRoot = join(root, '.guild', 'worktrees', 'test-run', 'result');
        mkdirSync(resultRoot, { recursive: true });
        return { root: resultRoot };
      },
      async commitNodeWorktree() {},
      async mergeIntoResult() {
        return { conflicts: [] };
      },
      async release() {},
      async releaseAll() {},
    };
    const deps: GuildToolDeps = {
      workspaceRoot: root,
      runId: 'test-run',
      runDir: join(root, '.guild', 'runs', 'test-run'),
      planPath,
      sandboxed: false,
      sandbox,
      changedPaths: async () => [],
      env: { PATH: '/bin', CARGO_TARGET_DIR: options.cargoTargetDir },
      ...(options.isolated ? { isolated: true, workspaceFor: () => fakeWorkspace } : {}),
    };
    const tools = createGuildTools(deps);
    const graph = tools.find((t) => t.name === 'guild_graph')!;
    const report = tools.find((t) => t.name === 'guild_report')!;
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    await report.execute({ nodeId: 'a', status: 'done', summary: 'built' }, { sessionID: 'ses_a' });
    const doneRun = seen.find((entry) => entry.outputPath.endsWith('done.log'));
    return { root, doneRun };
  }

  it('rewrites absolute CARGO_TARGET_DIR per-node when isolated', async () => {
    const { root, doneRun } = await runCargoScenario({ isolated: true, cargoTargetDir: join(tmpdir(), 'gh-cargo-abs') });
    expect(doneRun!.env['CARGO_TARGET_DIR']).toBe(join(join(tmpdir(), 'gh-cargo-abs'), 'guildhall-test-run-a'));
    expect(doneRun!.cwd).toBe(join(root, '.guild', 'worktrees', 'test-run', 'a'));
  });

  it('leaves CARGO_TARGET_DIR verbatim in the shared tree', async () => {
    const abs = join(tmpdir(), 'gh-cargo-shared');
    const { doneRun } = await runCargoScenario({ isolated: false, cargoTargetDir: abs });
    expect(doneRun!.env['CARGO_TARGET_DIR']).toBe(abs);
  });

  it('absolutizes a relative CARGO_TARGET_DIR against the workspace root when isolated', async () => {
    const { root, doneRun } = await runCargoScenario({ isolated: true, cargoTargetDir: 'rel-cargo' });
    expect(doneRun!.env['CARGO_TARGET_DIR']).toBe(join(root, 'rel-cargo', 'guildhall-test-run-a'));
  });
});
