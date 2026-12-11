/**
 * Config tests (docs/spec.md section 9): JSONC parsing, validation errors,
 * unknown-key warnings, global/project merge precedence, file discovery in
 * the adapter, and plugin wiring (cue + caps reach the tools).
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadGuildhallConfig } from '../src/adapter/config.ts';
import plugin from '../src/adapter/plugin.ts';
import { ConfigError, parseJsonc, resolveGuildhallConfig } from '../src/core/config.ts';
import { DEFAULT_DONE_ALLOWLIST } from '../src/core/done-policy.ts';
import { parsePlanFile } from '../src/core/plan.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('guildhall config defaults', () => {
  it('resolves built-in defaults with no files', () => {
    const { config, warnings } = resolveGuildhallConfig([]);
    expect(warnings).toEqual([]);
    expect(config.cue).toBe('quest');
    expect(config.caps).toEqual({ maxNodes: 24, maxAttempts: 2 });
    expect(config.doneAllowlist).toEqual([...DEFAULT_DONE_ALLOWLIST]);
    expect(config.ledger.snapshotEvery).toBe(500);
    expect(config.paths).toEqual({ plansDir: '.guild/plans', runsDir: '.guild/runs' });
    expect(config.agents).toEqual({
      guildmaster: true,
      scout: true,
      construct: true,
      reviewer: true,
      arbiter: false,
      cartographer: false,
    });
    expect(config.integrations).toEqual({ sandbox: 'auto', workspace: 'auto' });
    expect(config.shell).toBeUndefined();
    expect(config.tiers.fast.models).toEqual([]);
    expect(config.tiers.standard.models).toEqual([]);
    expect(config.tiers.deep.models).toEqual([]);
  });
});

describe('JSONC parsing', () => {
  it('parses line and block comments and trailing commas', () => {
    const text = `{
      // a line comment
      "cue": "gq", /* block
         comment */
      "caps": { "maxNodes": 7, },
      "tiers": { "fast": ["m1",], },
    }`;
    const { config } = resolveGuildhallConfig([{ source: 'c.jsonc', text }]);
    expect(config.cue).toBe('gq');
    expect(config.caps.maxNodes).toBe(7);
    expect(config.tiers.fast.models).toEqual(['m1']);
  });

  it('keeps comment-like text inside strings intact', () => {
    const value = parseJsonc('{ "shell": "pwsh // not a comment" }', 'c.jsonc');
    expect(value).toEqual({ shell: 'pwsh // not a comment' });
  });

  it('fails malformed JSON with the file path and position', () => {
    const source = join('some', 'guildhall.jsonc');
    let caught: unknown;
    try {
      resolveGuildhallConfig([{ source, text: '{ "cue": "x", oops }' }]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const configError = caught as ConfigError;
    expect(configError.source).toBe(source);
    expect(configError.message).toContain(source);
    expect(configError.message).toMatch(/line \d+, column \d+/);
  });

  it('fails an unterminated block comment with position', () => {
    expect(() => parseJsonc('{ /* never closed', 'c.jsonc')).toThrow(/unterminated block comment at line 1, column 3/);
  });

  it('rejects a non-object top level', () => {
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '[1, 2]' }])).toThrow(ConfigError);
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '[1, 2]' }])).toThrow(/top-level object/);
  });
});

describe('validation', () => {
  it('warns on unknown keys at every level but still resolves', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'global.jsonc',
        text: '{ "bogus": 1, "caps": { "maxNodes": 3, "warp": true }, "tiers": { "swift": ["m"] } }',
      },
    ]);
    expect(config.caps.maxNodes).toBe(3);
    expect(warnings.some((warning) => warning.includes('"bogus"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('"caps.warp"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('"tiers.swift"'))).toBe(true);
  });

  it('rejects negative and non-integer caps, naming the key', () => {
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "caps": { "maxNodes": -2 } }' }])).toThrow(
      /caps\.maxNodes/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "caps": { "maxTokens": 1.5 } }' }])).toThrow(
      /caps\.maxTokens/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "caps": { "maxAttempts": "2" } }' }])).toThrow(
      /caps\.maxAttempts/,
    );
  });

  it('rejects empty tier chains and bad tier shapes', () => {
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "tiers": { "fast": [] } }' }])).toThrow(
      /tiers\.fast/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "tiers": { "deep": { "models": [] } } }' }])).toThrow(
      /tiers\.deep\.models/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "tiers": { "standard": 42 } }' }])).toThrow(
      /tiers\.standard/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "tiers": { "standard": { "backoffMs": [10] } } }' }])).toThrow(
      /tiers\.standard\.models/,
    );
  });

  it('rejects empty done allowlists, multi-word cues and non-boolean agents', () => {
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "doneAllowlist": [] }' }])).toThrow(
      /doneAllowlist/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "doneAllowlist": ["ok", 7] }' }])).toThrow(
      /doneAllowlist\[1\]/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "cue": "two words" }' }])).toThrow(/cue/);
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "arbiter": "yes" } }' }])).toThrow(
      /agents\.arbiter/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "ledger": { "snapshotEvery": 0 } }' }])).toThrow(
      /ledger\.snapshotEvery/,
    );
  });
});

describe('caps reach plan parsing', () => {
  it('uses caps.maxAttempts as the per-node default and caps.maxNodes as the plan limit', () => {
    const { config } = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "caps": { "maxAttempts": 4, "maxNodes": 1 } }' },
    ]);
    const planText = [
      '```guild-graph',
      'nodes:',
      '  - id: a',
      '    role: scout',
      '    goal: Look.',
      '```',
    ].join('\n');
    const plan = parsePlanFile(planText, { maxNodes: config.caps.maxNodes, maxAttempts: config.caps.maxAttempts });
    expect(plan.nodes[0]?.maxAttempts).toBe(4);
    const twoNodeText = [
      '```guild-graph',
      'nodes:',
      '  - id: a',
      '    role: scout',
      '    goal: Look.',
      '  - id: b',
      '    role: scout',
      '    goal: Also look.',
      '```',
    ].join('\n');
    expect(() =>
      parsePlanFile(twoNodeText, { maxNodes: config.caps.maxNodes, maxAttempts: config.caps.maxAttempts }),
    ).toThrow(/over the 1-node limit/);
  });
});

describe('merge precedence', () => {
  it('merges sections deeply; the closer file wins scalars and replaces arrays', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'global.jsonc',
        text: `{
          "cue": "globalcue",
          "caps": { "maxTokens": 9000, "maxNodes": 30 },
          "tiers": { "fast": ["global-model"] },
          "integrations": { "sandbox": "agentbox" }
        }`,
      },
      {
        source: 'project.jsonc',
        text: `{
          "caps": { "maxNodes": 5 },
          "tiers": { "fast": ["project-model", "fallback"] },
          "integrations": { "workspace": "off" }
        }`,
      },
    ]);
    expect(config.cue).toBe('globalcue');
    expect(config.caps).toEqual({ maxNodes: 5, maxAttempts: 2, maxTokens: 9000 });
    expect(config.tiers.fast.models).toEqual(['project-model', 'fallback']);
    expect(config.integrations).toEqual({ sandbox: 'agentbox', workspace: 'off' });
  });

  it('accepts tier objects with backoff settings', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "tiers": { "deep": { "models": ["a", "b"], "backoffMs": [250], "exhaustedBackoffMs": 5000 } } }',
      },
    ]);
    expect(config.tiers.deep).toEqual({ models: ['a', 'b'], backoffMs: [250], exhaustedBackoffMs: 5000 });
  });

  it('reads shell, paths, agents and snapshot interval', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: `{
          "shell": "pwsh",
          "agents": { "arbiter": true },
          "paths": { "plansDir": "plans", "runsDir": "runs" },
          "ledger": { "snapshotEvery": 42 },
          "doneAllowlist": ["customcheck *"]
        }`,
      },
    ]);
    expect(config.shell).toBe('pwsh');
    expect(config.agents).toEqual({
      guildmaster: true,
      scout: true,
      construct: true,
      reviewer: true,
      arbiter: true,
      cartographer: false,
    });
    expect(config.paths).toEqual({ plansDir: 'plans', runsDir: 'runs' });
    expect(config.ledger.snapshotEvery).toBe(42);
    expect(config.doneAllowlist).toEqual(['customcheck *']);
  });

  it('agent toggles default on except arbiter/cartographer and reject wrong types', () => {
    const off = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "agents": { "scout": false, "construct": false } }' },
    ]).config;
    expect(off.agents).toEqual({
      guildmaster: true,
      scout: false,
      construct: false,
      reviewer: true,
      arbiter: false,
      cartographer: false,
    });
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "guildmaster": "no" } }' }]),
    ).toThrow(/agents\.guildmaster/);
  });

  it('agent object form resolves enabled + model; boolean shorthand still works', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": "opencode/big-pickle" }, "scout": false, "arbiter": { "enabled": true, "model": "anthropic/claude-x#high" } } }',
      },
    ]);
    expect(config.agentModels).toEqual({ construct: 'opencode/big-pickle', arbiter: 'anthropic/claude-x#high' });
    expect(config.agents.construct).toBe(true); // object without enabled keeps default-on
    expect(config.agents.arbiter).toBe(true);
    expect(config.agents.scout).toBe(false);
  });

  it('rejects bad agent model values and warns on unknown sub-keys', () => {
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "construct": { "model": 7 } } }' }]),
    ).toThrow(/agents\.construct\.model/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "construct": { "model": "" } } }' }]),
    ).toThrow(/agents\.construct\.model/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "construct": "fast" } }' }]),
    ).toThrow(/agents\.construct/);
    const { warnings } = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "agents": { "construct": { "mode": "x" } } }' },
    ]);
    expect(warnings.some((warning) => warning.includes('"agents.construct.mode"'))).toBe(true);
  });

  it('merges agent model from global with enabled from project', () => {
    const { config } = resolveGuildhallConfig([
      { source: 'g.jsonc', text: '{ "agents": { "construct": { "model": "opencode/big-pickle" } } }' },
      { source: 'p.jsonc', text: '{ "agents": { "construct": { "enabled": false } } }' },
    ]);
    expect(config.agents.construct).toBe(false);
    expect(config.agentModels.construct).toBe('opencode/big-pickle');
  });
});

describe('adapter file discovery', () => {
  it('prefers the project file over the global file and reports sources', () => {
    const root = tempDir('guildhall-config-root-');
    const home = tempDir('guildhall-config-home-');
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(
      join(home, '.config', 'opencode', 'guildhall.jsonc'),
      '{ "cue": "homecue", "caps": { "maxTokens": 123 } }',
      'utf8',
    );
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{ "cue": "projectcue" }', 'utf8');

    const { config, sources } = loadGuildhallConfig({ workspaceRoot: root, homeDir: home });
    expect(config.cue).toBe('projectcue');
    expect(config.caps.maxTokens).toBe(123);
    expect(sources).toHaveLength(2);
    expect(sources[0]).toContain(join('.config', 'opencode', 'guildhall.jsonc'));
    expect(sources[1]).toContain(join('.opencode', 'guildhall.jsonc'));
  });

  it('falls back to defaults when no file exists', () => {
    const root = tempDir('guildhall-config-empty-');
    const home = tempDir('guildhall-config-empty-home-');
    const { config, sources } = loadGuildhallConfig({ workspaceRoot: root, homeDir: home });
    expect(sources).toEqual([]);
    expect(config.cue).toBe('quest');
  });

  it('names the malformed project file in the error', () => {
    const root = tempDir('guildhall-config-bad-');
    const home = tempDir('guildhall-config-bad-home-');
    mkdirSync(join(root, '.opencode'), { recursive: true });
    const badPath = join(root, '.opencode', 'guildhall.jsonc');
    writeFileSync(badPath, '{ "shell": }', 'utf8');
    expect(() => loadGuildhallConfig({ workspaceRoot: root, homeDir: home })).toThrow(badPath);
  });
});
describe('plugin wiring', () => {
  it('reads the quest cue and caps from guildhall.jsonc', async () => {
    const root = tempDir('guildhall-config-plugin-');
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      '{ "cue": "gq", "caps": { "maxNodes": 1 }, "paths": { "plansDir": "plans" }, "integrations": { "sandbox": "off" } }',
      'utf8',
    );
    mkdirSync(join(root, 'plans'), { recursive: true });
    writeFileSync(
      join(root, 'plans', 'current.md'),
      [
        '# Plan',
        '',
        '```guild-graph',
        'nodes:',
        '  - id: a',
        '    role: scout',
        '    goal: Look.',
        '  - id: b',
        '    role: scout',
        '    goal: Also look.',
        '```',
        '',
      ].join('\n'),
      'utf8',
    );

    const added: Array<{ name: string; execute: (input: Record<string, unknown>, ctx: never) => Promise<unknown> }> = [];
    const promptHooks: Array<(input: { sessionID: string; prompt: { text: string } }) => void> = [];
    const context = {
      app: { version: '2.4.3' },
      options: {},
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: { transform: () => ({ dispose() {} }) },
      session: {
        hook: (_name: string, callback: (input: { sessionID: string; prompt: { text: string } }) => void) => {
          promptHooks.push(callback);
          return { dispose() {} };
        },
      },
      tool: {
        transform: (callback: (editor: { add(tool: unknown): void }) => void) => {
          callback({ add: (entry) => added.push(entry as never) });
        },
        hook: () => ({ dispose() {} }),
      },
      shell: { hook: () => ({ dispose() {} }) },
    };
    await plugin.setup(context as never);

    // Cue: only the configured word triggers the quest rewrite.
    expect(promptHooks.length).toBeGreaterThan(0);
    const runPromptHooks = (input: { sessionID: string; prompt: { text: string } }) => {
      for (const hook of promptHooks) hook(input);
    };
    const questInput = { sessionID: 's1', prompt: { text: 'gq fix the parser' } };
    runPromptHooks(questInput);
    expect(questInput.prompt.text).toContain('Quest (cue "gq")');
    const plainInput = { sessionID: 's2', prompt: { text: 'quest fix the parser' } };
    runPromptHooks(plainInput);
    expect(plainInput.prompt.text).toBe('quest fix the parser');

    // Caps + paths: the two-node plan under plans/ exceeds the configured cap.
    const graph = added.find((tool) => tool.name === 'guild_graph');
    expect(graph).toBeDefined();
    await expect(graph!.execute({ action: 'next' }, {} as never)).rejects.toThrow(/over the 1-node limit/);
    expect(existsSync(join(root, '.guild', 'runs', 'current'))).toBe(false);
  });
});
