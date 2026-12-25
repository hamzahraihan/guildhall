/**
 * Issue #23: reserve the host's `general` agent id so no config layer can
 * register it and `guild_task` can never dispatch it. Covers config
 * validation (base and presets), guild_task refusal before any task record
 * or spawn, the plugin's spawn guard, and the unchanged custom/plan role
 * mappings.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, resolveGuildhallConfig, validatePresets, type GuildhallConfig } from '../src/core/config.ts';
import { GENERAL_AGENT_REFUSAL } from '../src/adapter/agents.ts';
import { assertTaskSpawnAgentAllowed } from '../src/adapter/plugin.ts';
import {
  agentForRole,
  createGuildTools,
  createToolsState,
  registeredCustomAgentIds,
  type GuildTool,
  type GuildToolDeps,
  type SpawnTaskInput,
} from '../src/adapter/tools.ts';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function configIssues(text: string, source = 'guildhall.jsonc'): readonly string[] {
  try {
    resolveGuildhallConfig([{ source, text }]);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues;
  }
  throw new Error('expected a ConfigError');
}

/** Semantic guidance check: reserved id + Guildmaster + Journeyman, no exact wording pinned. */
function expectReservedGuidance(issues: readonly string[]): void {
  const text = issues.join('\n').toLowerCase();
  expect(text).toContain('general');
  expect(text).toContain('reserved');
  expect(text).toContain('guildmaster');
  expect(text).toContain('journeyman');
  expect(text).toMatch(/plan/);
  expect(text).toMatch(/dispatch/);
  expect(text).toMatch(/general-purpose/);
}

function baseConfigWith(extra: Record<string, unknown>): string {
  return JSON.stringify({ ...extra, presets: { default: {} } });
}

describe('agents.general is reserved in config validation', () => {
  it('rejects a custom-definition object at agents.general with Guildmaster/Journeyman guidance', () => {
    const issues = configIssues(
      baseConfigWith({
        agents: {
          general: { description: 'General agent', system: 'You are general.' },
        },
      }),
    );
    expect(issues.some((issue) => issue.includes('agents.general'))).toBe(true);
    expectReservedGuidance(issues);
  });

  it('rejects non-object agents.general entries (boolean, string, null, number) with the same guidance', () => {
    for (const value of [true, false, 'general', null, 42, ['general']]) {
      const issues = configIssues(baseConfigWith({ agents: { general: value } }));
      expect(issues.some((issue) => issue.includes('agents.general')), `value ${JSON.stringify(value)}`).toBe(true);
      expectReservedGuidance(issues);
    }
  });

  it('rejects agents.general inside preset entries', () => {
    const text = JSON.stringify({
      preset: 'strict',
      presets: {
        default: {},
        strict: {
          agents: {
            general: { description: 'General agent', system: 'You are general.' },
          },
        },
      },
    });
    const issues = configIssues(text);
    expect(issues.some((issue) => issue.includes('presets.strict.agents.general'))).toBe(true);
    expectReservedGuidance(issues);

    // validatePresets surfaces the same invalid-config issue for the preset.
    const presetIssues = validatePresets([{ source: 'guildhall.jsonc', text }]);
    expect(presetIssues.some((issue) => issue.kind === 'invalid-config' && issue.path === 'presets.strict.agents.general')).toBe(true);
    expectReservedGuidance(presetIssues.map((issue) => issue.message));

    // A non-object preset entry is rejected too.
    const nonObject = configIssues(
      JSON.stringify({ presets: { default: {}, loose: { agents: { general: true } } } }),
    );
    expect(nonObject.some((issue) => issue.includes('presets.loose.agents.general'))).toBe(true);
    expectReservedGuidance(nonObject);
  });

  it('leaves built-in ids, legacy aliases and custom agent ids working', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'guildhall.jsonc',
        text: baseConfigWith({
          agents: {
            guildmaster: true,
            scout: false,
            designer: { enabled: false },
            'docs-scout': { description: 'Docs scout', system: 'Summarize docs.' },
          },
        }),
      },
    ]);
    expect(config.agents.guildmaster).toBe(true);
    expect(config.agents.scout).toBe(false);
    expect(config.agents.artificer).toBe(false);
    expect(config.customAgents['docs-scout']).toBeDefined();
    expect(config.customAgents['general']).toBeUndefined();
    expect(warnings.some((warning) => warning.includes('deprecated config key "agents.designer"'))).toBe(true);
  });
});

interface TaskHarness {
  deps: GuildToolDeps;
  state: ReturnType<typeof createToolsState>;
  task: GuildTool;
  spawns: SpawnTaskInput[];
}

function taskHarness(): TaskHarness {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-reserve-general-'));
  roots.push(root);
  const spawns: SpawnTaskInput[] = [];
  let count = 0;
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'reserve-general',
    runDir: join(root, '.guild', 'runs', 'reserve-general'),
    planPath: join(root, 'plan.md'),
    env: {},
    spawnTaskSession: async (input) => {
      spawns.push(input);
      count += 1;
      return { sessionID: `ses_task_${count}` };
    },
  };
  const state = createToolsState(deps);
  const task = createGuildTools(deps, state).find((entry) => entry.name === 'guild_task')!;
  return { deps, state, task, spawns };
}

function injectedConfigWithGeneral(customAgents: Record<string, unknown> = {}): GuildhallConfig {
  const base = resolveGuildhallConfig([
    { source: 'guildhall.jsonc', text: baseConfigWith({}) },
  ]).config;
  return {
    ...base,
    customAgents: {
      ...base.customAgents,
      ...customAgents,
      general: {
        description: 'Injected general agent',
        system: 'You are the general agent.',
        mode: 'subagent',
        enabled: true,
      },
    },
  } as GuildhallConfig;
}

describe('guild_task never dispatches the general agent', () => {
  it('refuses role "general" before inserting a task record or spawning', async () => {
    const h = taskHarness();
    await expect(
      h.task.execute({ action: 'dispatch', taskId: 'gen1', role: 'general', prompt: 'Do everything.' }, {}),
    ).rejects.toThrow(GENERAL_AGENT_REFUSAL);
    expect(h.spawns).toEqual([]);
    expect(h.state.tasks.size).toBe(0);
  });

  it('refuses an injected resolved config containing general: no spawn, no record, not a registered custom id', async () => {
    const h = taskHarness();
    const injected = injectedConfigWithGeneral();
    h.deps.guildhallConfig = injected;

    // Role resolution never treats general as a valid registered custom id.
    expect(registeredCustomAgentIds(injected).has('general')).toBe(false);
    expect(agentForRole('general', registeredCustomAgentIds(injected))).not.toBe('general');
    expect(agentForRole('general', ['general'])).not.toBe('general');

    await expect(
      h.task.execute({ action: 'dispatch', taskId: 'gen2', role: 'general', prompt: 'Do everything.' }, {}),
    ).rejects.toThrow(GENERAL_AGENT_REFUSAL);
    expect(h.spawns).toEqual([]);
    expect(h.state.tasks.size).toBe(0);
  });

  it('spawn guard refuses agent "general" with the same guidance, even with general in the injected config', () => {
    const injected = injectedConfigWithGeneral();
    expect(injected.customAgents['general']).toBeDefined();

    expect(() => assertTaskSpawnAgentAllowed('general')).toThrow(GENERAL_AGENT_REFUSAL);
    expect(() => assertTaskSpawnAgentAllowed('general')).toThrow(/guildmaster/i);
    expect(() => assertTaskSpawnAgentAllowed('general')).toThrow(/journeyman/i);
    expect(() => assertTaskSpawnAgentAllowed('construct')).not.toThrow();
    expect(() => assertTaskSpawnAgentAllowed('journeyman')).not.toThrow();
    expect(() => assertTaskSpawnAgentAllowed('docs-scout')).not.toThrow();
  });

  it('still dispatches registered custom agents, falls back unknown roles to construct, and keeps plan role mapping', async () => {
    const h = taskHarness();
    const base = resolveGuildhallConfig([
      { source: 'guildhall.jsonc', text: baseConfigWith({}) },
    ]).config;
    h.deps.guildhallConfig = {
      ...base,
      customAgents: {
        'docs-scout': {
          description: 'Docs scout',
          system: 'Summarize docs only.',
          mode: 'subagent',
          enabled: true,
        },
      },
    };

    const custom = await h.task.execute(
      { action: 'dispatch', taskId: 'custom1', role: 'docs-scout', prompt: 'Summarize the docs.' },
      {},
    );
    expect(custom.output).toContain('task custom1: running');
    expect(custom.output).toContain('agent=docs-scout');
    expect(h.spawns[0]!.agent).toBe('docs-scout');

    const unknown = await h.task.execute(
      { action: 'dispatch', taskId: 'mystery1', role: 'mystery-role', prompt: 'Do it anyway.' },
      {},
    );
    expect(unknown.output).toContain('agent=construct');
    expect(h.spawns[1]!.agent).toBe('construct');

    expect(agentForRole('docs-scout', new Set(['docs-scout']))).toBe('docs-scout');
    expect(agentForRole('docs-scout')).toBe('construct');
    expect(agentForRole('scout')).toBe('scout');
    expect(agentForRole('construct')).toBe('construct');
    expect(agentForRole('integrate')).toBe('construct');
    expect(agentForRole('reviewer')).toBe('arbiter');
    expect(agentForRole('arbiter')).toBe('arbiter');
  });
});
