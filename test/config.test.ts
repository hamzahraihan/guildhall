/**
 * Config tests (docs/spec.md section 9): JSONC parsing, validation errors,
 * unknown-key warnings, global/project merge precedence, file discovery in
 * the adapter, and plugin wiring (cue + caps reach the tools).
 */
import './fixture-home.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { loadGuildhallConfig } from '../src/adapter/config.ts';
import plugin from '../src/adapter/plugin.ts';
import { ConfigError, SKILL_GRANT_AGENTS, formatPresetJsonc, inspectPreset, parseJsonc, resolveGuildhallConfig as resolveGuildhallConfigBase, validatePresets, type ConfigSource, type ResolveGuildhallConfigOptions } from '../src/core/config.ts';
import { DEFAULT_DONE_ALLOWLIST } from '../src/core/done-policy.ts';
import { CONFIG_KEY_HELP } from '../src/core/help.ts';
import { parsePlanFile } from '../src/core/plan.ts';

/**
 * Most suites here exercise base resolution, not the preset layer. The
 * built-in `default` preset is auto-active now, so neutralize it with a
 * final source defining an empty user `default` (the documented escape
 * hatch: a user preset of the same name replaces the built-in wholesale).
 * Preset suites opt back into the shipped behavior with
 * `resolveGuildhallConfigBase`.
 */
function resolveGuildhallConfig(
  sources: readonly ConfigSource[],
  options?: ResolveGuildhallConfigOptions | string,
): ReturnType<typeof resolveGuildhallConfigBase> {
  return resolveGuildhallConfigBase(
    [...sources, { source: 'no-built-in-default.jsonc', text: '{ "presets": { "default": {} } }' }],
    options,
  );
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('guildhall config defaults', () => {
  it('resolves built-in defaults, with the built-in default preset auto-active', () => {
    // Shipped behavior: no files and no selector still activates `default`.
    const { config, warnings } = resolveGuildhallConfigBase([]);
    expect(warnings).toEqual([]);
    expect(config.cue).toBe('quest');
    expect(config.notifications).toBe(true);
    // The auto-active built-in preset contributes caps (maxAttempts 6) over DEFAULT_CAPS.
    expect(config.caps).toEqual({ maxNodes: 24, maxAttempts: 6 });
    expect(config.doneAllowlist).toEqual([...DEFAULT_DONE_ALLOWLIST]);
    expect(config.envPassthrough).toEqual([]);
    expect(config.ledger.snapshotEvery).toBe(500);
    expect(config.paths).toEqual({ plansDir: '.guild/plans', runsDir: '.guild/runs' });
    expect(config.agents).toEqual({
      guildmaster: true,
      scout: true,
      construct: true,
      journeyman: true,
      artificer: true,
      chronicler: true,
      arbiter: true,
      cartographer: true,
    });
    expect(config.integrations).toEqual({ sandbox: 'auto', workspace: 'auto' });
    expect(config.triggers).toEqual({ enabled: false, tokenEnv: 'GUILDHALL_TRIGGER_TOKEN', pollMs: 2000 });
    expect(config.customAgents).toEqual({});
    expect(config.agentPrompts).toEqual({});
    // The preset's free-model chains pin the six mapped agents (details in default-presets.test.ts).
    expect(config.agentModels).toEqual({
      guildmaster: 'opencode/muse-ember-1.1-free#high',
      scout: 'opencode/muse-ember-1.1-free#low',
      construct: 'opencode/muse-ember-1.1-free#high',
      artificer: 'opencode/muse-ember-1.1-free#medium',
      chronicler: 'opencode/muse-ember-1.1-free#low',
      arbiter: 'opencode/muse-ember-1.1-free#high',
    });
    expect(Object.keys(config.agentModelChains ?? {}).sort()).toEqual([
      'arbiter',
      'artificer',
      'chronicler',
      'construct',
      'guildmaster',
      'scout',
    ]);
    expect(config.preset).toBe('default');
    expect(config.presets).toEqual(['default']);
    expect(config.shell).toBeUndefined();
    expect(config.tiers.fast.models).toEqual([]);
    expect(config.tiers.standard.models).toEqual([]);
    expect(config.tiers.deep.models).toEqual([]);
  });
});

describe('triggers config section', () => {
  const resolve = (text: string) => resolveGuildhallConfig([{ source: 'c.jsonc', text }]);

  it('resolves a configured triggers section', () => {
    const { config } = resolve('{ "triggers": { "enabled": true, "tokenEnv": "MY_TOKEN", "pollMs": 500 } }');
    expect(config.triggers).toEqual({ enabled: true, tokenEnv: 'MY_TOKEN', pollMs: 500 });
  });

  it('a preset can carry the triggers section', () => {
    const { config } = resolve(
      '{ "preset": "p", "presets": { "p": { "triggers": { "enabled": true } } } }',
    );
    expect(config.triggers).toEqual({ enabled: true, tokenEnv: 'GUILDHALL_TRIGGER_TOKEN', pollMs: 2000 });
  });

  it('bad enabled/tokenEnv/pollMs are ConfigErrors naming triggers.*', () => {
    const cases: Array<[string, string]> = [
      ['{ "triggers": { "enabled": "yes" } }', 'triggers.enabled'],
      ['{ "triggers": { "tokenEnv": "lower-case" } }', 'triggers.tokenEnv'],
      ['{ "triggers": { "tokenEnv": "1BAD" } }', 'triggers.tokenEnv'],
      ['{ "triggers": { "pollMs": 100 } }', 'triggers.pollMs'],
      ['{ "triggers": { "pollMs": 2.5 } }', 'triggers.pollMs'],
      ['{ "triggers": "on" }', 'triggers'],
    ];
    for (const [text, key] of cases) {
      let caught: unknown;
      try {
        resolve(text);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect((caught as ConfigError).issues.join(' ')).toContain(key);
    }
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

  it('parses envPassthrough top-level and in a preset, replacing wholesale', () => {
    const { config } = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "envPassthrough": ["MY_TOOL_HOME"] }' },
    ]);
    expect(config.envPassthrough).toEqual(['MY_TOOL_HOME']);
    const preset = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: `{
          "envPassthrough": ["BASE_HOME"],
          "preset": "p",
          "presets": { "p": { "envPassthrough": ["PRESET_HOME"] } }
        }`,
      },
    ]);
    expect(preset.config.envPassthrough).toEqual(['PRESET_HOME']);
  });

  it('rejects bad envPassthrough naming the key', () => {
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "envPassthrough": "MY_HOME" }' }])).toThrow(
      /envPassthrough/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "envPassthrough": ["ok", 7] }' }])).toThrow(
      /envPassthrough\[1\]/,
    );
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "presets": { "p": { "envPassthrough": [""] } } }' }]),
    ).toThrow(/presets\.p\.envPassthrough/);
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
      journeyman: true,
      artificer: true,
      chronicler: true,
      arbiter: true,
      cartographer: true,
    });
    expect(config.paths).toEqual({ plansDir: 'plans', runsDir: 'runs' });
    expect(config.ledger.snapshotEvery).toBe(42);
    expect(config.doneAllowlist).toEqual(['customcheck *']);
  });

  it('agent toggles default on (including cartographer), can be disabled, and reject wrong types', () => {
    const off = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "agents": { "scout": false, "construct": false, "artificer": false, "chronicler": false } }' },
    ]).config;
    expect(off.agents).toEqual({
      guildmaster: true,
      scout: false,
      construct: false,
      journeyman: true,
      artificer: false,
      chronicler: false,
      arbiter: true,
      cartographer: true,
    });
    expect(
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "cartographer": false } }' }]).config.agents
        .cartographer,
    ).toBe(false);
    expect(
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "cartographer": { "enabled": false } } }' },
      ]).config.agents.cartographer,
    ).toBe(false);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "guildmaster": "no" } }' }]),
    ).toThrow(/agents\.guildmaster/);
  });

  it('resolves the notifications toggle from guildhall.jsonc (default on) and rejects wrong types', () => {
    expect(
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "notifications": false }' }]).config.notifications,
    ).toBe(false);
    expect(
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "notifications": false, "preset": "quiet", "presets": { "quiet": { "notifications": true } } }',
        },
      ]).config.notifications,
    ).toBe(true); // the active preset overlays the base toggle
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "notifications": "no" }' }]),
    ).toThrow(/notifications/);
  });

  it('agent object form resolves enabled + model; boolean shorthand still works', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": "opencode/big-pickle" }, "scout": false, "chronicler": { "model": "opencode/big-pickle" }, "arbiter": { "enabled": true, "model": "anthropic/claude-x#high" } } }',
      },
    ]);
    expect(config.agentModels).toEqual({ construct: 'opencode/big-pickle', chronicler: 'opencode/big-pickle', arbiter: 'anthropic/claude-x#high' });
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
      { source: 'c.jsonc', text: '{ "agents": { "construct": { "bogus": 1 } } }' },
    ]);
    expect(warnings.some((warning) => warning.includes('"agents.construct.bogus"'))).toBe(true);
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

describe('agent model chains', () => {
  it('resolves a scalar model as head in agentModels and a one-element chain (compat)', () => {
    const { config } = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": "opencode/big-pickle" } } }' },
    ]);
    expect(config.agentModels).toEqual({ construct: 'opencode/big-pickle' });
    expect(config.agentModelChains).toEqual({ construct: ['opencode/big-pickle'] });
  });

  it('resolves a built-in array model: head in agentModels, full chain in agentModelChains', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": ["opencode/big-pickle", "anthropic/claude-x", "openai/gpt-x"] } } }',
      },
    ]);
    expect(config.agentModels).toEqual({ construct: 'opencode/big-pickle' });
    expect(config.agentModelChains).toEqual({
      construct: ['opencode/big-pickle', 'anthropic/claude-x', 'openai/gpt-x'],
    });
  });

  it('treats an array of one as a scalar', () => {
    const { config } = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "agents": { "scout": { "model": ["only-model"] } } }' },
    ]);
    expect(config.agentModels).toEqual({ scout: 'only-model' });
    expect(config.agentModelChains).toEqual({ scout: ['only-model'] });
  });

  it('dedupes duplicate ids preserving first occurrence', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": ["a", "b", "a", "c", "b"] }, "proofreader": { "description": "d", "system": "s", "model": ["x", "x", "y"] } } }',
      },
    ]);
    expect(config.agentModels).toEqual({ construct: 'a' });
    expect(config.agentModelChains).toEqual({ construct: ['a', 'b', 'c'], proofreader: ['x', 'y'] });
    expect(config.customAgents['proofreader']?.model).toBe('x');
  });

  it('resolves a custom array model: definition.model is the head, chain present', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "model": ["m1", "m2", "m3"] } } }',
      },
    ]);
    expect(config.customAgents['proofreader']).toEqual({
      description: 'd',
      system: 's',
      mode: 'subagent',
      model: 'm1',
      enabled: true,
    });
    expect(config.agentModels).toEqual({});
    expect(config.agentModelChains).toEqual({ proofreader: ['m1', 'm2', 'm3'] });
  });

  it('resolves a custom scalar model as head with a one-element chain', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "model": "solo" } } }',
      },
    ]);
    expect(config.customAgents['proofreader']?.model).toBe('solo');
    expect(config.agentModelChains).toEqual({ proofreader: ['solo'] });
  });

  it('folds a legacy alias array onto the replacement built-in chain', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "designer": { "model": ["d1", "d2"] }, "observer": { "model": ["o1", "o2", "o1"] } } }',
      },
    ]);
    expect(config.agentModels).toEqual({ artificer: 'd1', chronicler: 'o1' });
    expect(config.agentModelChains).toEqual({ artificer: ['d1', 'd2'], chronicler: ['o1', 'o2'] });
    expect(config.customAgents).toEqual({});
    expect(warnings.some((warning) => warning.includes('"agents.designer"') && warning.includes('deprecated'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('"agents.observer"') && warning.includes('deprecated'))).toBe(true);
  });

  it('keeps the array model of a system-bearing legacy alias as a custom chain under the old id', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "reviewer": { "description": "Legacy reviewer custom.", "system": "You are the legacy reviewer.", "model": ["r1", "r2"] } } }',
      },
    ]);
    expect(config.customAgents['reviewer']?.model).toBe('r1');
    expect(config.agentModelChains).toEqual({ reviewer: ['r1', 'r2'] });
    expect(config.agentModels).toEqual({});
    expect(config.agents.arbiter).toBe(true);
  });

  it('project scalar replaces global array and project array replaces global scalar wholesale', () => {
    const scalarOverArray = resolveGuildhallConfig([
      { source: 'global.jsonc', text: '{ "agents": { "construct": { "model": ["g1", "g2"] } } }' },
      { source: 'project.jsonc', text: '{ "agents": { "construct": { "model": "p1" } } }' },
    ]).config;
    expect(scalarOverArray.agentModels).toEqual({ construct: 'p1' });
    expect(scalarOverArray.agentModelChains).toEqual({ construct: ['p1'] });

    const arrayOverScalar = resolveGuildhallConfig([
      { source: 'global.jsonc', text: '{ "agents": { "construct": { "model": "g1" } } }' },
      { source: 'project.jsonc', text: '{ "agents": { "construct": { "model": ["p1", "p2"] } } }' },
    ]).config;
    expect(arrayOverScalar.agentModels).toEqual({ construct: 'p1' });
    expect(arrayOverScalar.agentModelChains).toEqual({ construct: ['p1', 'p2'] });
  });

  it('preset array replaces base scalar, and preset scalar replaces a global array wholesale', () => {
    const presetArray = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "preset": "chain", "agents": { "construct": { "model": "base-model" } }, "presets": { "chain": { "agents": { "construct": { "model": ["p1", "p2"] } } } } }',
      },
    ]).config;
    expect(presetArray.agentModels).toEqual({ construct: 'p1' });
    expect(presetArray.agentModelChains).toEqual({ construct: ['p1', 'p2'] });

    const presetScalarOverArray = resolveGuildhallConfig([
      { source: 'global.jsonc', text: '{ "agents": { "construct": { "model": ["g1", "g2"] } } }' },
      {
        source: 'project.jsonc',
        text: '{ "preset": "solo", "presets": { "solo": { "agents": { "construct": { "model": "preset-solo" } } } } }',
      },
    ]).config;
    expect(presetScalarOverArray.agentModels).toEqual({ construct: 'preset-solo' });
    expect(presetScalarOverArray.agentModelChains).toEqual({ construct: ['preset-solo'] });
  });

  it('rejects an empty array model naming agents.<id>.model (built-in, custom and preset)', () => {
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "construct": { "model": [] } } }' }]),
    ).toThrow(/agents\.construct\.model/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "model": [] } } }',
        },
      ]),
    ).toThrow(/agents\.proofreader\.model/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "presets": { "cheap": { "agents": { "construct": { "model": [] } } } } }',
        },
      ]),
    ).toThrow(/presets\.cheap\.agents\.construct\.model/);
  });

  it('rejects blank and non-string array entries naming the key and entry index', () => {
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": ["ok", "  "] } } }' },
      ]),
    ).toThrow(/agents\.construct\.model\[1\]/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "construct": { "model": ["ok", 7] } } }' }]),
    ).toThrow(/agents\.construct\.model\[1\]/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "model": ["ok", ""] } } }',
        },
      ]),
    ).toThrow(/agents\.proofreader\.model\[1\]/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "model": [7] } } }',
        },
      ]),
    ).toThrow(/agents\.proofreader\.model\[0\]/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "presets": { "cheap": { "agents": { "construct": { "model": ["ok", ""] } } } } }',
        },
      ]),
    ).toThrow(/presets\.cheap\.agents\.construct\.model\[1\]/);
  });
});

describe('agent model variants', () => {
  it('applies an agent-level variant to a scalar model; a scalar #suffix stays unchanged', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": "opencode/muse-ember-1.1-free", "variant": "high" }, "scout": { "model": "opencode/m#low", "variant": "high" } } }',
      },
    ]);
    expect(config.agentModels).toEqual({
      construct: 'opencode/muse-ember-1.1-free#high',
      scout: 'opencode/m#low',
    });
    expect(config.agentModelChains).toEqual({
      construct: ['opencode/muse-ember-1.1-free#high'],
      scout: ['opencode/m#low'],
    });
  });

  it('applies an agent-level variant to every entry of a string array model', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": ["p/a", "p/b"], "variant": "medium" } } }',
      },
    ]);
    expect(config.agentModels).toEqual({ construct: 'p/a#medium' });
    expect(config.agentModelChains).toEqual({ construct: ['p/a#medium', 'p/b#medium'] });
  });

  it('resolves model array entries mixing strings and {id, variant?} objects', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": ["p/a", { "id": "p/b", "variant": "low" }, { "id": "p/c" }, "p/d#high"] } } }',
      },
    ]);
    expect(config.agentModels).toEqual({ construct: 'p/a' });
    expect(config.agentModelChains).toEqual({ construct: ['p/a', 'p/b#low', 'p/c', 'p/d#high'] });
  });

  it('entry variant beats the agent-level variant (#suffix in an id likewise; object variant beats the #suffix)', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": [{ "id": "p/a", "variant": "low" }, "p/b#minimal", { "id": "p/c", "variant": "high" }, "p/d"], "variant": "medium" }, "scout": { "model": [{ "id": "p/a#low", "variant": "high" }], "variant": "medium" } } }',
      },
    ]);
    expect(config.agentModelChains).toEqual({
      construct: ['p/a#low', 'p/b#minimal', 'p/c#high', 'p/d#medium'],
      scout: ['p/a#high'],
    });
    expect(config.agentModels).toEqual({ construct: 'p/a#low', scout: 'p/a#high' });
  });

  it('dedupes after normalization: identical provider/model#variant collapse, different variants stay distinct', () => {
    const collapsed = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": ["p/a#high", { "id": "p/a", "variant": "high" }, "p/a"], "variant": "high" } } }',
      },
    ]).config;
    expect(collapsed.agentModelChains).toEqual({ construct: ['p/a#high'] });
    expect(collapsed.agentModels).toEqual({ construct: 'p/a#high' });

    const distinct = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": [{ "id": "p/a", "variant": "low" }, { "id": "p/a", "variant": "high" }, "p/a"], "variant": "minimal" } } }',
      },
    ]).config;
    expect(distinct.agentModelChains).toEqual({ construct: ['p/a#low', 'p/a#high', 'p/a#minimal'] });
  });

  it('inherits the head variant onto bare fallbacks; explicit entry variants stay; a bare head changes nothing', () => {
    const inherited = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": [{ "id": "p/a", "variant": "high" }, "p/b", "p/c#minimal", { "id": "p/d" }] } } }',
      },
    ]).config;
    expect(inherited.agentModelChains).toEqual({ construct: ['p/a#high', 'p/b#high', 'p/c#minimal', 'p/d#high'] });
    expect(inherited.agentModels).toEqual({ construct: 'p/a#high' });

    const bareHead = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": ["p/a", "p/b#low", "p/c"] } } }',
      },
    ]).config;
    expect(bareHead.agentModelChains).toEqual({ construct: ['p/a', 'p/b#low', 'p/c'] });

    // An empty head suffix counts as no variant, like the adapter's splitVariantRef.
    const emptyHead = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": ["p/a#", "p/b"] } } }',
      },
    ]).config;
    expect(emptyHead.agentModelChains).toEqual({ construct: ['p/a#', 'p/b'] });
  });

  it('never propagates a middle entry variant; the agent-level variant fills bare entries before inheritance', () => {
    const middle = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": [{ "id": "p/a", "variant": "high" }, "p/b#low", "p/c"] } } }',
      },
    ]).config;
    expect(middle.agentModelChains).toEqual({ construct: ['p/a#high', 'p/b#low', 'p/c#high'] });

    const agentLevel = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": [{ "id": "p/a", "variant": "high" }, "p/b"], "variant": "low" } } }',
      },
    ]).config;
    expect(agentLevel.agentModelChains).toEqual({ construct: ['p/a#high', 'p/b#low'] });
  });

  it('dedupes after inheritance and resolves custom-agent inheritance', () => {
    const collapsed = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": ["p/a#high", "p/a"] } } }',
      },
    ]).config;
    expect(collapsed.agentModelChains).toEqual({ construct: ['p/a#high'] });
    expect(collapsed.agentModels).toEqual({ construct: 'p/a#high' });

    const custom = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "model": [{ "id": "p/a", "variant": "high" }, "p/b"] } } }',
      },
    ]).config;
    expect(custom.customAgents['proofreader']?.model).toBe('p/a#high');
    expect(custom.agentModelChains).toEqual({ proofreader: ['p/a#high', 'p/b#high'] });
  });

  it('resolves custom-agent variants: definition.variant mirrors the agent level and the model head is normalized', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "model": [{ "id": "p/a", "variant": "high" }, "p/b"], "variant": "low" } } }',
      },
    ]);
    expect(config.customAgents['proofreader']).toEqual({
      description: 'd',
      system: 's',
      mode: 'subagent',
      model: 'p/a#high',
      variant: 'low',
      enabled: true,
    });
    expect(config.agentModels).toEqual({});
    expect(config.agentModelChains).toEqual({ proofreader: ['p/a#high', 'p/b#low'] });

    const scalar = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "model": "p/m", "variant": "low" } } }',
      },
    ]).config;
    expect(scalar.customAgents['proofreader']?.model).toBe('p/m#low');
    expect(scalar.customAgents['proofreader']?.variant).toBe('low');
    expect(scalar.agentModelChains).toEqual({ proofreader: ['p/m#low'] });

    // A variant with no model is preserved on the definition but starts no chain.
    const modelLess = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "variant": "low" } } }',
      },
    ]).config;
    expect(modelLess.customAgents['proofreader']?.variant).toBe('low');
    expect(modelLess.customAgents['proofreader']?.model).toBeUndefined();
    expect(modelLess.agentModelChains).toEqual({});
  });

  it('folds a legacy alias variant like model (built-in fold and system-bearing custom)', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "designer": { "model": "p/d", "variant": "high" }, "observer": { "model": [{ "id": "p/o", "variant": "low" }, "p/o2"], "variant": "high" } } }',
      },
    ]);
    expect(config.agentModels).toEqual({ artificer: 'p/d#high', chronicler: 'p/o#low' });
    expect(config.agentModelChains).toEqual({ artificer: ['p/d#high'], chronicler: ['p/o#low', 'p/o2#high'] });
    expect(config.customAgents).toEqual({});
    expect(warnings.some((warning) => warning.includes('"agents.designer"') && warning.includes('deprecated'))).toBe(true);

    const legacyCustom = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "reviewer": { "description": "Legacy reviewer custom.", "system": "You are the legacy reviewer.", "model": "p/r", "variant": "minimal" } } }',
      },
    ]).config;
    expect(legacyCustom.customAgents['reviewer']).toEqual({
      description: 'Legacy reviewer custom.',
      system: 'You are the legacy reviewer.',
      mode: 'subagent',
      model: 'p/r#minimal',
      variant: 'minimal',
      enabled: true,
    });
    expect(legacyCustom.agentModelChains).toEqual({ reviewer: ['p/r#minimal'] });
    expect(legacyCustom.agentModels).toEqual({});
    expect(legacyCustom.agents.arbiter).toBe(true);
  });

  it('resolves preset variants (preset variant over a base model; preset model objects) and cross-file variant merges', () => {
    const presetVariant = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "preset": "cheap", "agents": { "construct": { "model": "p/base" } }, "presets": { "cheap": { "agents": { "construct": { "variant": "low" } } } } }',
      },
    ]).config;
    expect(presetVariant.agentModels).toEqual({ construct: 'p/base#low' });
    expect(presetVariant.agentModelChains).toEqual({ construct: ['p/base#low'] });

    const presetChain = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "preset": "chain", "presets": { "chain": { "agents": { "construct": { "model": [{ "id": "p/a", "variant": "high" }, "p/b"], "variant": "low" } } } } }',
      },
    ]).config;
    expect(presetChain.agentModels).toEqual({ construct: 'p/a#high' });
    expect(presetChain.agentModelChains).toEqual({ construct: ['p/a#high', 'p/b#low'] });

    const crossFile = resolveGuildhallConfig([
      { source: 'global.jsonc', text: '{ "agents": { "construct": { "model": "p/g", "variant": "low" } } }' },
      { source: 'project.jsonc', text: '{ "agents": { "construct": { "variant": "high" } } }' },
    ]).config;
    expect(crossFile.agentModels).toEqual({ construct: 'p/g#high' });
    expect(crossFile.agentModelChains).toEqual({ construct: ['p/g#high'] });
  });

  it('rejects invalid agent-level variants naming agents.<id>.variant (built-in, custom, legacy, preset)', () => {
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": "p/m", "variant": "" } } }' },
      ]),
    ).toThrow(/agents\.construct\.variant/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": "p/m", "variant": 7 } } }' },
      ]),
    ).toThrow(/agents\.construct\.variant/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "agents": { "proofreader": { "description": "d", "system": "s", "model": "p/m", "variant": "  " } } }',
        },
      ]),
    ).toThrow(/agents\.proofreader\.variant/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "designer": { "model": "p/m", "variant": 7 } } }' },
      ]),
    ).toThrow(/agents\.designer\.variant/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "presets": { "cheap": { "agents": { "construct": { "model": "p/m", "variant": "" } } } } }',
        },
      ]),
    ).toThrow(/presets\.cheap\.agents\.construct\.variant/);
  });

  it('rejects invalid model entry objects naming the entry key path (empty/missing/non-string id, bad variant, unknown key)', () => {
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": [{ "id": "" }] } } }' },
      ]),
    ).toThrow(/agents\.construct\.model\[0\]\.id/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": [{ "variant": "high" }] } } }' },
      ]),
    ).toThrow(/agents\.construct\.model\[0\]\.id/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": [{ "id": 7 }] } } }' },
      ]),
    ).toThrow(/agents\.construct\.model\[0\]\.id/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": [{ "id": "p/m", "variant": "" }] } } }' },
      ]),
    ).toThrow(/agents\.construct\.model\[0\]\.variant/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": [{ "id": "p/m", "variant": 7 }] } } }' },
      ]),
    ).toThrow(/agents\.construct\.model\[0\]\.variant/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "construct": { "model": [{ "id": "p/m", "bogus": 1 }] } } }' },
      ]),
    ).toThrow(/agents\.construct\.model\[0\]\.bogus/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "presets": { "cheap": { "agents": { "construct": { "model": [{ "id": "p/m", "variant": 7 }] } } } } }',
        },
      ]),
    ).toThrow(/presets\.cheap\.agents\.construct\.model\[0\]\.variant/);
  });

  it('handles the boolean entry form per existing rules: no variant can ride it, and a boolean replaces an object wholesale', () => {
    const boolOnly = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "agents": { "construct": false } }' },
    ]).config;
    expect(boolOnly.agents.construct).toBe(false);
    expect(boolOnly.agentModels).toEqual({});
    expect(boolOnly.agentModelChains).toEqual({});

    const boolOverObject = resolveGuildhallConfig([
      { source: 'global.jsonc', text: '{ "agents": { "construct": { "model": "p/g", "variant": "low" } } }' },
      { source: 'project.jsonc', text: '{ "agents": { "construct": false } }' },
    ]).config;
    expect(boolOverObject.agents.construct).toBe(false);
    expect(boolOverObject.agentModels).toEqual({});
    expect(boolOverObject.agentModelChains).toEqual({});

    // A variant with no model on a built-in starts no chain (nothing to apply it to).
    const variantOnly = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "agents": { "construct": { "variant": "high" } } }' },
    ]).config;
    expect(variantOnly.agents.construct).toBe(true);
    expect(variantOnly.agentModels).toEqual({});
    expect(variantOnly.agentModelChains).toEqual({});
  });

  it('resolves no-variant configs byte-identical to before', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "construct": { "model": "anthropic/claude-x#high" }, "scout": { "model": ["a", "b", "a"] }, "proofreader": { "description": "d", "system": "s", "model": "solo" } } }',
      },
    ]);
    expect(config.agentModels).toEqual({ construct: 'anthropic/claude-x#high', scout: 'a' });
    expect(config.agentModelChains).toEqual({
      construct: ['anthropic/claude-x#high'],
      scout: ['a', 'b'],
      proofreader: ['solo'],
    });
    expect(config.customAgents['proofreader']).toEqual({
      description: 'd',
      system: 's',
      mode: 'subagent',
      model: 'solo',
      enabled: true,
    });
    expect('variant' in config.customAgents['proofreader']!).toBe(false);
  });
});

describe('deprecated pre-rename agent keys', () => {
  it('maps old-key boolean and object entries onto the new ids with a deprecation warning', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "designer": false, "observer": { "enabled": false, "model": "opencode/big-pickle", "promptAppend": "Extra rule." } } }',
      },
    ]);
    expect(config.agents.artificer).toBe(false);
    expect(config.agents.chronicler).toBe(false);
    expect(config.agentModels).toEqual({ chronicler: 'opencode/big-pickle' });
    expect(config.agentPrompts).toEqual({ chronicler: { promptAppend: 'Extra rule.' } });
    expect(config.customAgents).toEqual({});
    expect(warnings.some((warning) => warning.includes('"agents.designer"') && warning.includes('deprecated'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('"agents.observer"') && warning.includes('deprecated'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('"agents.artificer"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('"agents.chronicler"'))).toBe(true);
  });

  it('maps the legacy reviewer key onto the arbiter with a deprecation warning', () => {
    const off = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "agents": { "reviewer": false } }' },
    ]);
    expect(off.config.agents.arbiter).toBe(false);
    expect(off.config.customAgents).toEqual({});
    expect(off.warnings.some((warning) => warning.includes('"agents.reviewer"') && warning.includes('deprecated') && warning.includes('"agents.arbiter"'))).toBe(true);

    const pinned = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "reviewer": { "enabled": false, "model": "opencode/big-pickle", "promptAppend": "Extra rule." } } }',
      },
    ]);
    expect(pinned.config.agents.arbiter).toBe(false);
    expect(pinned.config.agentModels).toEqual({ arbiter: 'opencode/big-pickle' });
    expect(pinned.config.agentPrompts).toEqual({ arbiter: { promptAppend: 'Extra rule.' } });
    expect(pinned.warnings.some((warning) => warning.includes('"agents.reviewer"') && warning.includes('deprecated'))).toBe(true);
  });

  it('lets agents.arbiter win over the legacy agents.reviewer entry', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "reviewer": false, "arbiter": true } }',
      },
    ]);
    expect(config.agents.arbiter).toBe(true);
    expect(warnings.some((warning) => warning.includes('"agents.reviewer"'))).toBe(true);

    const perField = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "reviewer": { "enabled": false, "model": "old-model" }, "arbiter": { "model": "new-model" } } }',
      },
    ]);
    // Two object entries merge per-field, with the new key winning.
    expect(perField.config.agents.arbiter).toBe(false);
    expect(perField.config.agentModels).toEqual({ arbiter: 'new-model' });
  });

  it('registers a legacy reviewer object containing system as a legacy custom agent', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "reviewer": { "description": "Legacy reviewer custom.", "system": "You are the legacy reviewer." } } }',
      },
    ]);
    expect(config.customAgents).toEqual({
      reviewer: {
        description: 'Legacy reviewer custom.',
        system: 'You are the legacy reviewer.',
        mode: 'subagent',
        enabled: true,
      },
    });
    // The built-in arbiter stays default-on, untouched by the legacy custom.
    expect(config.agents.arbiter).toBe(true);
    expect(config.agentModels).toEqual({});
    expect(warnings.some((warning) => warning.includes('"agents.reviewer"') && warning.includes('deprecated'))).toBe(true);
  });

  it('lets the new key win over the old key when both are present', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "designer": false, "artificer": true, "observer": { "model": "old-model" }, "chronicler": { "model": "new-model" } } }',
      },
    ]);
    expect(config.agents.artificer).toBe(true);
    expect(config.agentModels).toEqual({ chronicler: 'new-model' });
    // The old keys are still reported as deprecated.
    expect(warnings.some((warning) => warning.includes('"agents.designer"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('"agents.observer"'))).toBe(true);
  });

  it('registers an old-key object containing system as a legacy custom agent under the old id', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "designer": { "description": "Legacy designer custom.", "system": "You are the legacy designer." }, "observer": { "description": "Legacy observer custom.", "system": "You are the legacy observer.", "enabled": false } } }',
      },
    ]);
    expect(config.customAgents).toEqual({
      designer: {
        description: 'Legacy designer custom.',
        system: 'You are the legacy designer.',
        mode: 'subagent',
        enabled: true,
      },
      observer: {
        description: 'Legacy observer custom.',
        system: 'You are the legacy observer.',
        mode: 'subagent',
        enabled: false,
      },
    });
    // The built-ins under the new ids are untouched by the legacy customs.
    expect(config.agents.artificer).toBe(true);
    expect(config.agents.chronicler).toBe(true);
    expect(config.agentModels).toEqual({});
    expect(warnings.some((warning) => warning.includes('"agents.designer"') && warning.includes('deprecated'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('"agents.observer"') && warning.includes('deprecated'))).toBe(true);
  });
});

describe('custom agents and built-in prompt overrides', () => {
  it('resolves a custom definition with mode/enabled defaults', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "proofreader": { "description": "Proofreads prose.", "system": "You proofread text." } } }',
      },
    ]);
    expect(warnings).toEqual([]);
    expect(config.customAgents).toEqual({
      proofreader: {
        description: 'Proofreads prose.',
        system: 'You proofread text.',
        mode: 'subagent',
        enabled: true,
      },
    });
    expect(config.agentPrompts).toEqual({});
    // Built-in defaults are untouched by a custom definition.
    expect(config.agents.construct).toBe(true);
    expect(config.agents.arbiter).toBe(true);
  });

  it('resolves a full custom definition: mode, model, permissions, skills, enabled', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: `{ "agents": { "proofreader": {
          "description": "Proofreads prose.",
          "system": "You proofread text.",
          "mode": "primary",
          "model": "opencode/big-pickle",
          "permissions": [
            { "action": "edit", "resource": "*.md", "effect": "allow" },
            { "action": "shell", "resource": "*", "effect": "deny" }
          ],
          "skills": ["verify", "verify"],
          "enabled": false
        } } }`,
      },
    ]);
    expect(config.customAgents['proofreader']).toEqual({
      description: 'Proofreads prose.',
      system: 'You proofread text.',
      mode: 'primary',
      model: 'opencode/big-pickle',
      permissions: [
        { action: 'edit', resource: '*.md', effect: 'allow' },
        { action: 'shell', resource: '*', effect: 'deny' },
      ],
      skills: ['verify'], // duplicates collapse, order preserved
      enabled: false,
    });
  });

  it('rejects custom definitions missing or empty system/description, naming the key', () => {
    const wrap = (entry: string): string => `{ "agents": { "proofreader": ${entry} } }`;
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap('{ "description": "d" }') }])).toThrow(
      /agents\.proofreader\.system/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap('{ "system": "s" }') }])).toThrow(
      /agents\.proofreader\.description/,
    );
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap('{ "description": "d", "system": "  " }') }]),
    ).toThrow(/agents\.proofreader\.system/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap('{ "description": "", "system": "s" }') }]),
    ).toThrow(/agents\.proofreader\.description/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap('{ "description": 7, "system": "s" }') }]),
    ).toThrow(/agents\.proofreader\.description/);
  });

  it('rejects bad mode, non-string model and malformed permissions, naming the key', () => {
    const wrap = (extra: string): string =>
      `{ "agents": { "proofreader": { "description": "d", "system": "s"${extra} } } }`;
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "mode": "bogus"') }])).toThrow(
      /agents\.proofreader\.mode/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "mode": 7') }])).toThrow(
      /agents\.proofreader\.mode/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "model": 7') }])).toThrow(
      /agents\.proofreader\.model/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "model": ""') }])).toThrow(
      /agents\.proofreader\.model/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "enabled": "yes"') }])).toThrow(
      /agents\.proofreader\.enabled/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "skills": "verify"') }])).toThrow(
      /agents\.proofreader\.skills/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "skills": ["ok", 7]') }])).toThrow(
      /agents\.proofreader\.skills\[1\]/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "permissions": {}') }])).toThrow(
      /agents\.proofreader\.permissions/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "permissions": ["edit"]') }])).toThrow(
      /agents\.proofreader\.permissions\[0\]/,
    );
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: wrap(', "permissions": [{ "action": "edit" }]') }]),
    ).toThrow(/agents\.proofreader\.permissions\[0\]\.resource/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: wrap(', "permissions": [{ "action": "edit", "resource": "*", "effect": "maybe" }]') },
      ]),
    ).toThrow(/agents\.proofreader\.permissions\[0\]\.effect/);
  });

  it('rejects non-object custom entries and invalid custom ids, naming the key', () => {
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "proofreader": true } }' }])).toThrow(
      /agents\.proofreader/,
    );
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "proofreader": "yes" } }' }])).toThrow(
      /agents\.proofreader/,
    );
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "agents": { "bad id": { "description": "d", "system": "s" } } }' },
      ]),
    ).toThrow(/agents\.bad id: invalid custom agent id/);
  });

  it('warns on unknown keys inside a custom definition and its permission rules, but still resolves', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: `{ "agents": { "proofreader": {
          "description": "d", "system": "s", "bogus": 1,
          "permissions": [{ "action": "edit", "resource": "*", "effect": "allow", "warp": true }]
        } } }`,
      },
    ]);
    expect(config.customAgents['proofreader']?.system).toBe('s');
    expect(warnings.some((warning) => warning.includes('"agents.proofreader.bogus"'))).toBe(true);
    expect(
      warnings.some((warning) => warning.includes('"agents.proofreader.permissions[0].warp"')),
    ).toBe(true);
  });

  it('resolves built-in prompt/promptAppend alongside enabled and model', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: `{ "agents": {
          "construct": { "prompt": "Replacement system.", "promptAppend": "Extra rule.", "model": "opencode/big-pickle" },
          "guildmaster": { "promptAppend": "Be terse." },
          "scout": { "enabled": false }
        } }`,
      },
    ]);
    expect(config.agentPrompts).toEqual({
      construct: { prompt: 'Replacement system.', promptAppend: 'Extra rule.' },
      guildmaster: { promptAppend: 'Be terse.' },
    });
    expect(config.agentModels).toEqual({ construct: 'opencode/big-pickle' });
    expect(config.agents.scout).toBe(false);
    expect(config.customAgents).toEqual({});
  });

  it('keeps boolean and object backward compat for built-ins (no prompt keys fabricated)', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "agents": { "scout": false, "construct": true, "arbiter": { "enabled": true, "model": "m1" } } }',
      },
    ]);
    expect(config.agents).toEqual({
      guildmaster: true,
      scout: false,
      construct: true,
      journeyman: true,
      artificer: true,
      chronicler: true,
      arbiter: true,
      cartographer: true,
    });
    expect(config.agentModels).toEqual({ arbiter: 'm1' });
    expect(config.agentPrompts).toEqual({});
    expect(config.customAgents).toEqual({});
  });

  it('rejects bad built-in prompt values, naming the key', () => {
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "construct": { "prompt": 7 } } }' }]),
    ).toThrow(/agents\.construct\.prompt/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "agents": { "construct": { "promptAppend": "" } } }' }]),
    ).toThrow(/agents\.construct\.promptAppend/);
  });

  it('rejects custom-definition keys on built-in ids, steering to prompt/promptAppend', () => {
    for (const key of ['system', 'description', 'mode']) {
      const text = `{ "agents": { "construct": { "${key}": "x" } } }`;
      expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text }])).toThrow(
        new RegExp(`agents\\.construct\\.${key}`),
      );
      expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text }])).toThrow(/promptAppend/);
      expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text }])).toThrow(/"prompt"/);
    }
  });

  it('merges a custom definition and prompt overrides across files (closer file wins)', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'global.jsonc',
        text: `{ "agents": {
          "proofreader": { "description": "d", "system": "global system", "mode": "all" },
          "construct": { "promptAppend": "global append" }
        } }`,
      },
      {
        source: 'project.jsonc',
        text: `{ "agents": {
          "proofreader": { "description": "d", "system": "project system", "model": "opencode/big-pickle" },
          "construct": { "prompt": "project prompt" }
        } }`,
      },
    ]);
    // Records merge deeply: project system/model land on the global definition,
    // the global mode survives because the project entry omits it.
    expect(config.customAgents['proofreader']).toEqual({
      description: 'd',
      system: 'project system',
      mode: 'all',
      model: 'opencode/big-pickle',
      enabled: true,
    });
    expect(config.agentPrompts).toEqual({
      construct: { prompt: 'project prompt', promptAppend: 'global append' },
    });
  });
});

describe('presets', () => {
  // Preset suites test the shipped preset map, which always contains the
  // built-in `default`; use the un-neutralized resolver here.
  const resolveGuildhallConfig = resolveGuildhallConfigBase;

  it('auto-activates the built-in default when no preset is selected', () => {
    const base = {
      cue: 'basecue',
      caps: { maxNodes: 11, maxTokens: 4000 },
      tiers: { fast: ['base-fast'] },
      doneAllowlist: ['basecheck *'],
      agents: { arbiter: true },
    };
    const without = resolveGuildhallConfig([{ source: 'c.jsonc', text: JSON.stringify(base) }]).config;
    const withUserPreset = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: JSON.stringify({ ...base, presets: { cheap: { caps: { maxNodes: 1 } } } }),
      },
    ]).config;
    // No selector anywhere: `default` is active and only the user's extra
    // name joins the listing.
    expect(withUserPreset.preset).toBe('default');
    expect(withUserPreset.presets).toEqual(['cheap', 'default']);
    expect(without.preset).toBe('default');
    expect(without.presets).toEqual(['default']);
    // The built-in overlay contributes caps.maxAttempts 6 and its agent
    // chains; base caps still merge underneath.
    expect(withUserPreset.caps).toEqual({ maxNodes: 11, maxAttempts: 6, maxTokens: 4000 });
    expect(withUserPreset.agentModels.guildmaster).toBe('opencode/muse-ember-1.1-free#high');
    // Identical apart from the listing (names and metadata): an inactive
    // user preset changes nothing.
    expect({ ...withUserPreset, presets: without.presets, presetMetadata: without.presetMetadata }).toEqual(without);
  });

  it('lists preset names sorted including the built-in default, and resolves with an empty presets map', () => {
    const { config } = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "presets": { "zeta": {}, "alpha": {} } }' },
    ]);
    expect(config.presets).toEqual(['alpha', 'default', 'zeta']);
    expect(config.preset).toBe('default');
    const empty = resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "presets": {} }' }]).config;
    expect(empty.presets).toEqual(['default']);
    expect(empty.caps).toEqual({ maxNodes: 24, maxAttempts: 6 });
  });

  it('a user-defined default replaces the built-in wholesale; an empty one neutralizes it', () => {
    const custom = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "presets": { "default": { "caps": { "maxNodes": 7 } } } }' },
    ]).config;
    expect(custom.preset).toBe('default');
    // No built-in maxAttempts 6 and no built-in chains: the user entry wins whole.
    expect(custom.caps).toEqual({ maxNodes: 7, maxAttempts: 2 });
    expect(custom.agentModels).toEqual({});
    const neutralized = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "presets": { "default": {} } }' },
    ]).config;
    expect(neutralized.preset).toBe('default');
    expect(neutralized.caps).toEqual({ maxNodes: 24, maxAttempts: 2 });
    expect(neutralized.agentModels).toEqual({});
  });

  it('an explicit selector still wins over the built-in default', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "preset": "cheap", "presets": { "cheap": { "caps": { "maxAttempts": 3 } } } }',
      },
    ]);
    expect(config.preset).toBe('cheap');
    expect(config.caps.maxAttempts).toBe(3); // not the built-in 6
    expect(config.agentModels).toEqual({}); // built-in chains not applied
  });

  it('merges the active preset over the base: caps, tiers, agents, doneAllowlist', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: `{
          "preset": "cheap",
          "cue": "basecue",
          "caps": { "maxNodes": 10, "maxAttempts": 2, "maxTokens": 9000 },
          "tiers": { "fast": ["base-fast"], "deep": { "models": ["base-deep"], "backoffMs": [100] } },
          "doneAllowlist": ["basecheck *"],
          "agents": { "construct": { "model": "base-model", "enabled": true }, "arbiter": false },
          "presets": {
            "cheap": {
              "caps": { "maxNodes": 3 },
              "tiers": { "fast": ["preset-fast"], "deep": { "models": ["preset-deep"] } },
              "doneAllowlist": ["presetcheck *"],
              "agents": { "construct": { "model": "preset-model" }, "arbiter": true }
            }
          }
        }`,
      },
    ]);
    expect(config.preset).toBe('cheap');
    expect(config.presets).toEqual(['cheap', 'default']);
    expect(config.cue).toBe('basecue'); // untouched by the preset
    expect(config.caps).toEqual({ maxNodes: 3, maxAttempts: 2, maxTokens: 9000 });
    expect(config.tiers.fast.models).toEqual(['preset-fast']); // arrays replace wholesale
    expect(config.tiers.deep).toEqual({ models: ['preset-deep'], backoffMs: [100] }); // records merge deeply
    expect(config.doneAllowlist).toEqual(['presetcheck *']);
    expect(config.agentModels.construct).toBe('preset-model');
    expect(config.agents.construct).toBe(true); // enabled inherited from the base object form
    expect(config.agents.arbiter).toBe(true);
  });

  it('a boolean agent entry in a preset replaces the base object form wholesale', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "preset": "off", "agents": { "construct": { "model": "base-model", "enabled": true } }, "presets": { "off": { "agents": { "construct": false } } } }',
      },
    ]);
    expect(config.agents.construct).toBe(false);
    expect(config.agentModels).toEqual({});
  });

  it('follows extends chains root-first: closer presets win, ancestors fill the rest', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: `{
          "preset": "leaf",
          "caps": { "maxNodes": 100, "maxTokens": 1000 },
          "doneAllowlist": ["base *"],
          "tiers": { "standard": ["base-std"] },
          "presets": {
            "root": {
              "caps": { "maxNodes": 50, "maxAttempts": 5 },
              "doneAllowlist": ["root *"],
              "tiers": { "standard": ["root-std"] },
              "agents": { "scout": false }
            },
            "mid": { "extends": "root", "caps": { "maxNodes": 20 }, "tiers": { "standard": ["mid-std"] } },
            "leaf": { "extends": "mid", "caps": { "maxAttempts": 9 }, "agents": { "construct": { "model": "leaf-model" } } }
          }
        }`,
      },
    ]);
    expect(config.preset).toBe('leaf');
    expect(config.presets).toEqual(['default', 'leaf', 'mid', 'root']);
    expect(config.caps).toEqual({ maxNodes: 20, maxAttempts: 9, maxTokens: 1000 });
    expect(config.doneAllowlist).toEqual(['root *']);
    expect(config.tiers.standard.models).toEqual(['mid-std']);
    expect(config.agents.scout).toBe(false);
    expect(config.agentModels.construct).toBe('leaf-model');
  });

  it('a programmatic preset override wins over the file selector', () => {
    const sources = [
      {
        source: 'c.jsonc',
        text: '{ "preset": "filepreset", "presets": { "filepreset": { "caps": { "maxNodes": 1 } }, "other": { "caps": { "maxNodes": 6 } } } }',
      },
    ];
    const viaOptions = resolveGuildhallConfig(sources, { preset: 'other' }).config;
    expect(viaOptions.preset).toBe('other');
    expect(viaOptions.caps.maxNodes).toBe(6);
    const viaString = resolveGuildhallConfig(sources, 'other').config;
    expect(viaString.preset).toBe('other');
    expect(viaString.caps.maxNodes).toBe(6);
    // Without the override the file selector applies.
    expect(resolveGuildhallConfig(sources).config.caps.maxNodes).toBe(1);
    // The override also beats the auto-activated default when no file selector exists.
    const noFileSelector = resolveGuildhallConfig(
      [{ source: 'c.jsonc', text: '{ "presets": { "other": { "caps": { "maxNodes": 6 } } } }' }],
      { preset: 'other' },
    ).config;
    expect(noFileSelector.preset).toBe('other');
    expect(noFileSelector.caps).toEqual({ maxNodes: 6, maxAttempts: 2 }); // built-in default not applied
  });

  it('resolves extends across merged files: preset defined globally, derived locally', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'global.jsonc',
        text: '{ "presets": { "base": { "caps": { "maxAttempts": 7 }, "tiers": { "fast": ["global-fast"] } } } }',
      },
      {
        source: 'project.jsonc',
        text: '{ "preset": "derived", "presets": { "derived": { "extends": "base", "caps": { "maxNodes": 4 } } } }',
      },
    ]);
    expect(config.preset).toBe('derived');
    expect(config.presets).toEqual(['base', 'default', 'derived']);
    expect(config.caps).toEqual({ maxNodes: 4, maxAttempts: 7 });
    expect(config.tiers.fast.models).toEqual(['global-fast']);
  });

  it('rejects unknown preset references, naming the offending key', () => {
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "preset": "nope", "presets": { "cheap": {} } }' }]),
    ).toThrow(/preset: unknown preset "nope"/);
    expect(() => resolveGuildhallConfig([], { preset: 'nope' })).toThrow(/preset: unknown preset "nope"/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "preset": "child", "presets": { "child": { "extends": "ghost" } } }' },
      ]),
    ).toThrow(/presets\.child\.extends: unknown preset "ghost"/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "presets": { "child": { "extends": 7 } } }' }]),
    ).toThrow(/presets\.child\.extends/);
  });

  it('rejects extends cycles, naming the extends key that closes the cycle', () => {
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "preset": "a", "presets": { "a": { "extends": "a" } } }' },
      ]),
    ).toThrow(/presets\.a\.extends: preset extends cycle detected: a -> a/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "preset": "a", "presets": { "a": { "extends": "b" }, "b": { "extends": "a" } } }',
        },
      ]),
    ).toThrow(/presets\.b\.extends: preset extends cycle detected: a -> b -> a/);
    expect(() =>
      resolveGuildhallConfig([
        {
          source: 'c.jsonc',
          text: '{ "preset": "a", "presets": { "a": { "extends": "b" }, "b": { "extends": "c" }, "c": { "extends": "b" } } }',
        },
      ]),
    ).toThrow(/cycle detected: b -> c -> b/);
  });

  it('rejects bad values inside a preset, naming the preset-prefixed key', () => {
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "presets": { "cheap": { "caps": { "maxNodes": -1 } } } }' },
      ]),
    ).toThrow(/presets\.cheap\.caps\.maxNodes/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "presets": { "cheap": { "agents": { "construct": { "model": "" } } } } }' },
      ]),
    ).toThrow(/presets\.cheap\.agents\.construct\.model/);
    expect(() =>
      resolveGuildhallConfig([
        { source: 'c.jsonc', text: '{ "presets": { "cheap": { "tiers": { "fast": [] } } } }' },
      ]),
    ).toThrow(/presets\.cheap\.tiers\.fast/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "presets": { "cheap": { "doneAllowlist": [] } } }' }]),
    ).toThrow(/presets\.cheap\.doneAllowlist/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "preset": 7, "presets": {} }' }]),
    ).toThrow(/preset/);
  });

  it('rejects non-object presets maps and entries, naming the key', () => {
    expect(() => resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "presets": [] }' }])).toThrow(/presets/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "presets": { "cheap": "fast" } }' }]),
    ).toThrow(/presets\.cheap/);
  });

  it('warns on unknown keys inside a preset with the preset-prefixed path', () => {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "preset": "cheap", "presets": { "cheap": { "bogus": 1, "caps": { "maxNodes": 2, "warp": true } } } }',
      },
    ]);
    expect(config.caps.maxNodes).toBe(2);
    expect(warnings.some((warning) => warning.includes('"presets.cheap.bogus"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('"presets.cheap.caps.warp"'))).toBe(true);
  });

  it('accepts an optional non-empty preset description as metadata only', () => {
    const { config } = resolveGuildhallConfigBase([
      {
        source: 'c.jsonc',
        text: '{ "preset": "cheap", "presets": { "cheap": { "description": "Cheap models", "caps": { "maxNodes": 2 } } } }',
      },
    ]);
    expect(config.caps.maxNodes).toBe(2);
    expect(config.presetMetadata?.cheap).toEqual({ name: 'cheap', description: 'Cheap models', source: 'user' });
    // Metadata never leaks into the effective config.
    expect('description' in config).toBe(false);
    expect(() =>
      resolveGuildhallConfigBase([{ source: 'c.jsonc', text: '{ "presets": { "cheap": { "description": "" } } }' }]),
    ).toThrow(/presets\.cheap\.description/);
    expect(() =>
      resolveGuildhallConfigBase([{ source: 'c.jsonc', text: '{ "presets": { "cheap": { "description": 7 } } }' }]),
    ).toThrow(/presets\.cheap\.description/);
  });

  it('reports each preset source: built-in, user, and user overriding a built-in name', () => {
    const shipped = resolveGuildhallConfigBase([]).config;
    expect(shipped.presetMetadata?.default).toEqual({
      name: 'default',
      description: 'Free-model fallback chains for every guild agent, plus caps (the shipped default).',
      source: 'built-in',
    });
    const overridden = resolveGuildhallConfigBase([
      { source: 'c.jsonc', text: '{ "presets": { "default": { "description": "mine" } } }' },
    ]).config;
    expect(overridden.presetMetadata?.default).toEqual({ name: 'default', description: 'mine', source: 'user' });
    const extra = resolveGuildhallConfigBase([{ source: 'c.jsonc', text: '{ "presets": { "zeta": {} } }' }]).config;
    expect(extra.presetMetadata?.zeta).toEqual({ name: 'zeta', source: 'user' });
  });

  it('inspects a preset: metadata, root-first chain, folded body and effective config', () => {
    const sources = [
      {
        source: 'c.jsonc',
        text: JSON.stringify({
          cue: 'basecue',
          presets: {
            root: { description: 'Root', caps: { maxAttempts: 2 }, tiers: { fast: ['root-fast'] } },
            mid: { extends: 'root', caps: { maxNodes: 3 } },
            leaf: { extends: 'mid', description: 'Leaf', doneAllowlist: ['leafcheck *'] },
          },
        }),
      },
    ];
    const inspected = inspectPreset(sources, 'leaf');
    expect(inspected.name).toBe('leaf');
    expect(inspected.source).toBe('user');
    expect(inspected.description).toBe('Leaf');
    expect(inspected.chain).toEqual(['root', 'mid', 'leaf']);
    expect(inspected.body).toEqual({
      description: 'Leaf',
      caps: { maxAttempts: 2, maxNodes: 3 },
      tiers: { fast: ['root-fast'] },
      doneAllowlist: ['leafcheck *'],
    });
    expect(inspected.config.preset).toBe('leaf');
    expect(inspected.config.cue).toBe('basecue');
    expect(inspected.config.caps).toEqual({ maxNodes: 3, maxAttempts: 2 });
    expect(inspected.config.doneAllowlist).toEqual(['leafcheck *']);
    // Unknown names reuse the resolver's error.
    expect(() => inspectPreset(sources, 'nope')).toThrow(/preset: unknown preset "nope"/);
  });

  it('exposes per-agent chain detail with each entry variant origin', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: JSON.stringify({
          agents: {
            scout: { model: [{ id: 'p/h', variant: 'high' }, 'p/f', 'p/g#own'] },
            construct: { variant: 'low', model: ['p/x', 'p/y'] },
            arbiter: { model: ['p/plain'] },
          },
        }),
      },
      // Neutralize the auto-active built-in default so the base agents show.
      { source: 'no-built-in-default.jsonc', text: '{ "presets": { "default": {} } }' },
    ]);
    // agentModelChains is unchanged; details add variant provenance.
    expect(config.agentModelChains?.scout).toEqual(['p/h#high', 'p/f#high', 'p/g#own']);
    expect(config.agentModelChainDetails?.scout).toEqual([
      { model: 'p/h', ref: 'p/h#high', variant: 'high', origin: 'entry' },
      { model: 'p/f', ref: 'p/f#high', variant: 'high', origin: 'inherited' },
      { model: 'p/g', ref: 'p/g#own', variant: 'own', origin: 'entry' },
    ]);
    expect(config.agentModelChainDetails?.construct).toEqual([
      { model: 'p/x', ref: 'p/x#low', variant: 'low', origin: 'agent' },
      { model: 'p/y', ref: 'p/y#low', variant: 'low', origin: 'agent' },
    ]);
    expect(config.agentModelChainDetails?.arbiter).toEqual([{ model: 'p/plain', ref: 'p/plain', origin: 'none' }]);
  });

  it('formats a resolved preset as a standalone JSONC snippet', () => {
    const sources = [
      {
        source: 'c.jsonc',
        text: JSON.stringify({
          presets: {
            root: { caps: { maxAttempts: 2 } },
            leaf: { extends: 'root', description: 'Leaf', doneAllowlist: ['leafcheck *'] },
          },
        }),
      },
    ];
    const snippet = formatPresetJsonc(inspectPreset(sources, 'leaf'));
    expect(snippet.split('\n')[0]).toBe('// Preset "leaf" (user): root -> leaf');
    const parsed = JSON.parse(
      snippet
        .split('\n')
        .filter((line) => !line.startsWith('//'))
        .join('\n'),
    ) as unknown;
    expect(parsed).toEqual({
      presets: { leaf: { description: 'Leaf', caps: { maxAttempts: 2 }, doneAllowlist: ['leafcheck *'] } },
    });
    // The snippet is valid JSONC and round-trips as a standalone preset.
    const roundTrip = inspectPreset([{ source: 'export.jsonc', text: snippet }], 'leaf');
    expect(roundTrip.body).toEqual(parsed && (parsed as { presets: { leaf: unknown } }).presets.leaf);
    expect(roundTrip.config.doneAllowlist).toEqual(['leafcheck *']);
  });

  it('validates presets: unknown names, unknown extends, cycles and invalid extends', () => {
    expect(
      validatePresets([{ source: 'c.jsonc', text: '{ "presets": { "cheap": { "extends": "default" } } }' }]),
    ).toEqual([]);
    expect(validatePresets([{ source: 'c.jsonc', text: '{ "preset": "nope" }' }])).toContainEqual({
      kind: 'unknown-preset',
      path: 'preset',
      message: 'unknown preset "nope"',
    });
    expect(
      validatePresets([{ source: 'c.jsonc', text: '{ "presets": { "child": { "extends": "ghost" } } }' }]),
    ).toContainEqual({ kind: 'unknown-extends', path: 'presets.child.extends', message: 'unknown preset "ghost"' });
    const cycle = validatePresets([
      { source: 'c.jsonc', text: '{ "presets": { "a": { "extends": "b" }, "b": { "extends": "a" } } }' },
    ]);
    expect(cycle.some((issue) => issue.kind === 'extends-cycle' && issue.path === 'presets.b.extends')).toBe(true);
    const invalidExtends = validatePresets([
      { source: 'c.jsonc', text: '{ "presets": { "child": { "extends": 7 } } }' },
    ]);
    expect(invalidExtends).toContainEqual({
      kind: 'invalid-extends',
      path: 'presets.child.extends',
      message: expect.stringContaining('expected a non-empty preset name'),
    });
  });

  it('flags unsupported model variants per preset when given the supported set', () => {
    const sources = [
      {
        source: 'c.jsonc',
        text: JSON.stringify({
          preset: 'cheap',
          presets: { cheap: { agents: { construct: { variant: 'low', model: [{ id: 'p/a', variant: 'high' }, 'p/b'] } } } },
        }),
      },
      // Neutralize the built-in default so only `cheap` contributes chains.
      { source: 'no-built-in-default.jsonc', text: '{ "presets": { "default": {} } }' },
    ];
    expect(validatePresets(sources, { supportedVariants: ['low'] })).toEqual([
      {
        kind: 'unsupported-variant',
        path: 'presets.cheap.agents.construct.model[0]',
        message: 'unsupported model variant "high" for "p/a"',
      },
    ]);
    expect(validatePresets(sources, { supportedVariants: ['high', 'low'] })).toEqual([]);
    // Without a supported set only structural checks run.
    expect(validatePresets(sources)).toEqual([]);
  });
});

describe('guildhall.schema.json parity with the core validator', () => {
  // The schema is published for editors; this suite keeps it in lockstep with
  // src/core/config.ts by extracting the validator's own key sets from its
  // source and comparing them, level by level, to the schema's properties.
  // "$schema" is the one intentional schema-only top-level key (an editor
  // directive the plugin ignores); everything else must match exactly.
  const schemaPath = fileURLToPath(new URL('../guildhall.schema.json', import.meta.url));
  const validatorPath = fileURLToPath(new URL('../src/core/config.ts', import.meta.url));
  const validatorSource = readFileSync(validatorPath, 'utf8');
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
    $schema: string;
    additionalProperties: boolean;
    properties: Record<string, { type?: string }>;
    $defs: Record<string, Record<string, unknown>>;
  };

  function defProperties(name: string): Record<string, unknown> {
    const def = schema.$defs[name];
    expect(def, `schema $defs.${name}`).toBeDefined();
    return def!['properties'] as Record<string, unknown>;
  }

  function objectVariant(name: string): Record<string, unknown> {
    const variants = schema.$defs[name]!['anyOf'] as Array<Record<string, unknown>>;
    const variant = variants.find((entry) => entry['type'] === 'object');
    expect(variant, `schema $defs.${name} object variant`).toBeDefined();
    return variant!;
  }

  function quotedStrings(fragment: string): string[] {
    return [...fragment.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
  }

  function namedKeySet(name: string): string[] {
    const match = new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\);`).exec(validatorSource);
    if (!match) throw new Error(`validator key set ${name} not found in src/core/config.ts`);
    return quotedStrings(match[1]!);
  }

  function keySetContaining(sentinel: string): string[] {
    for (const match of validatorSource.matchAll(/new Set(?:<[^>]*>)?\(\[([\s\S]*?)\]\)/g)) {
      const keys = quotedStrings(match[1]!);
      if (keys.includes(sentinel)) return keys;
    }
    throw new Error(`validator key set containing "${sentinel}" not found in src/core/config.ts`);
  }

  const sorted = (values: Iterable<string>): string[] => [...values].sort();

  it('is a self-describing JSON Schema with a $schema property', () => {
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.properties['$schema']?.type).toBe('string');
    expect(schema.additionalProperties).toBe(false);
  });

  it('matches the validator key sets at every level', () => {
    expect(sorted(Object.keys(schema.properties).filter((key) => key !== '$schema'))).toEqual(
      sorted(namedKeySet('TOP_LEVEL_KEYS')),
    );
    expect(sorted(Object.keys(defProperties('presetEntry')))).toEqual(sorted(namedKeySet('PRESET_ENTRY_KEYS')));
    const tierNames = /const TIER_NAMES[^=]*=\s*\[([^\]]*)\]/.exec(validatorSource);
    if (!tierNames) throw new Error('TIER_NAMES not found in src/core/config.ts');
    expect(sorted(Object.keys(defProperties('tiers')))).toEqual(sorted(quotedStrings(tierNames[1]!)));
    expect(sorted(Object.keys(objectVariant('tierChain')['properties'] as Record<string, unknown>))).toEqual(
      sorted(keySetContaining('exhaustedBackoffMs')),
    );
    expect(sorted(Object.keys(defProperties('caps')))).toEqual(sorted(keySetContaining('maxTokens')));
    // Agents: built-in ids mirror the validator's set exactly, plus the three
    // deprecated pre-rename ids (designer/observer/reviewer) kept so existing
    // files still validate; config.ts maps or registers them via its legacy aliases.
    expect(
      sorted(
        Object.keys(defProperties('agents')).filter(
          (key) => key !== 'designer' && key !== 'observer' && key !== 'reviewer',
        ),
      ),
    ).toEqual(sorted(keySetContaining('cartographer')));
    expect(sorted(Object.keys(objectVariant('agentToggle')['properties'] as Record<string, unknown>))).toEqual(
      sorted(keySetContaining('enabled')),
    );
    expect(sorted(Object.keys(defProperties('customAgent')))).toEqual(
      sorted(namedKeySet('CUSTOM_AGENT_ENTRY_KEYS')),
    );
    expect(sorted(Object.keys(defProperties('customAgentPermission')))).toEqual(
      sorted(namedKeySet('CUSTOM_PERMISSION_KEYS')),
    );
    expect(sorted(Object.keys(defProperties('skills')))).toEqual(sorted(SKILL_GRANT_AGENTS));
    expect(sorted(Object.keys(defProperties('paths')))).toEqual(sorted(keySetContaining('plansDir')));
    expect(sorted(Object.keys(defProperties('ledger')))).toEqual(sorted(keySetContaining('snapshotEvery')));
    expect(sorted(Object.keys(defProperties('trust')))).toEqual(sorted(keySetContaining('minOneShotRate')));
    expect(sorted(Object.keys(defProperties('integrations')))).toEqual(sorted(keySetContaining('workspace')));
  });

  it('keeps CONFIG_KEY_HELP aligned with the validator key sets and schema descriptions', () => {
    const topLevel = namedKeySet('TOP_LEVEL_KEYS');
    const presetEntry = namedKeySet('PRESET_ENTRY_KEYS');
    const extras = presetEntry.filter((key) => !topLevel.includes(key));
    expect(sorted(extras)).toEqual(['description', 'extends']);
    const helpKeys = CONFIG_KEY_HELP.map((entry) => entry.key);
    expect(new Set(helpKeys).size).toBe(helpKeys.length);
    expect(sorted(helpKeys)).toEqual(sorted([...topLevel, ...extras]));
    // Schema property names where the schema has them: every help key is a
    // schema top-level property or a presetEntry property, and vice versa.
    const schemaKeys = new Set([
      ...Object.keys(schema.properties).filter((key) => key !== '$schema'),
      ...Object.keys(defProperties('presetEntry')),
    ]);
    expect(sorted(helpKeys)).toEqual(sorted(schemaKeys));
    for (const entry of CONFIG_KEY_HELP) {
      expect(entry.purpose.length, entry.key).toBeGreaterThan(0);
      expect(entry.purpose, entry.key).toBe(entry.purpose.trim());
      expect(entry.purpose.includes('\n'), entry.key).toBe(false);
      expect(entry.purpose.includes('\r'), entry.key).toBe(false);
    }
    // Where the schema carries a description, the help purpose matches it verbatim.
    const descriptionFor = (key: string): string | undefined => {
      const top = schema.properties[key] as { $ref?: string; description?: string } | undefined;
      if (top?.description !== undefined) return top.description;
      if (top?.$ref !== undefined) {
        const def = schema.$defs[top.$ref.replace('#/$defs/', '')] as { description?: string } | undefined;
        if (def?.description !== undefined) return def.description;
      }
      const presetProp = defProperties('presetEntry')[key] as { description?: string } | undefined;
      return presetProp?.description;
    };
    let checked = 0;
    for (const entry of CONFIG_KEY_HELP) {
      const description = descriptionFor(entry.key);
      if (description === undefined) continue;
      checked += 1;
      expect(entry.purpose, entry.key).toBe(description);
    }
    expect(checked).toBeGreaterThanOrEqual(10);
  });

  it('rejects unknown keys in every object section (additionalProperties: false)', () => {
    for (const name of [
      'tiers',
      'caps',
      'agents',
      'skills',
      'paths',
      'ledger',
      'trust',
      'integrations',
      'presetEntry',
      'customAgent',
      'customAgentPermission',
      'modelEntryObject',
    ]) {
      expect(schema.$defs[name]!['additionalProperties'], `$defs.${name}`).toBe(false);
    }
    expect(objectVariant('tierChain')['additionalProperties']).toBe(false);
    expect(objectVariant('agentToggle')['additionalProperties']).toBe(false);
  });

  it('gives agents a patternProperties custom-id shape that excludes built-in ids', () => {
    const patternProperties = schema.$defs['agents']!['patternProperties'] as Record<string, { $ref?: string }>;
    expect(patternProperties).toBeDefined();
    const patterns = Object.keys(patternProperties);
    expect(patterns).toHaveLength(1);
    expect(patternProperties[patterns[0]!]!.$ref).toBe('#/$defs/customAgent');
    const pattern = new RegExp(patterns[0]!);
    // Custom ids match; every built-in id is excluded by the lookahead so it
    // is validated only against its named agentToggle property above.
    expect(pattern.test('proofreader')).toBe(true);
    expect(pattern.test('my-agent_2')).toBe(true);
    for (const builtIn of Object.keys(defProperties('agents'))) {
      expect(pattern.test(builtIn), builtIn).toBe(false);
    }
    expect(pattern.test('bad id')).toBe(false);
    expect(pattern.test('9lives')).toBe(false);
    expect(pattern.test('')).toBe(false);
  });

  it('keeps deprecated pre-rename agent ids valid as toggle or custom definition', () => {
    const agents = defProperties('agents');
    for (const [oldId, newId] of [['designer', 'artificer'], ['observer', 'chronicler'], ['reviewer', 'arbiter']] as const) {
      const entry = agents[oldId] as { deprecated?: boolean; anyOf?: Array<{ $ref?: string }> };
      expect(entry.deprecated, oldId).toBe(true);
      expect(entry.anyOf?.map((variant) => variant.$ref)).toEqual(['#/$defs/agentToggle', '#/$defs/customAgent']);
      expect(agents[newId]).toEqual({ $ref: '#/$defs/agentToggle' });
    }
  });

  it('requires description/system on a custom agent and action/resource/effect on its rules', () => {
    const customAgent = schema.$defs['customAgent']!;
    expect(sorted(customAgent['required'] as string[])).toEqual(['description', 'system']);
    const customProps = defProperties('customAgent');
    const mode = customProps['mode'] as { enum?: string[] };
    expect(mode.enum).toEqual(['subagent', 'primary', 'all']);
    const permission = schema.$defs['customAgentPermission']!;
    expect(sorted(permission['required'] as string[])).toEqual(['action', 'effect', 'resource']);
    const effect = defProperties('customAgentPermission')['effect'] as { enum?: string[] };
    expect(effect.enum).toEqual(['allow', 'deny', 'ask']);
  });

  it('allows a scalar or a non-empty array of strings / {id, variant?} objects for agentToggle and customAgent model, plus an agent-level variant', () => {
    const modelEntryObject = {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1 },
        variant: { type: 'string', minLength: 1 },
      },
    };
    const expectedVariant = { type: 'string', minLength: 1, description: expect.any(String) };
    const toggleProps = objectVariant('agentToggle')['properties'] as Record<string, unknown>;
    expect(toggleProps['variant']).toEqual(expectedVariant);
    const customProps = defProperties('customAgent');
    expect(customProps['variant']).toEqual(expectedVariant);
    // Both agent forms share ONE $defs entry for the model value (and the
    // {id, variant?} entry object it references) — no duplicated shapes.
    expect(toggleProps['model']).toEqual({ $ref: '#/$defs/agentModel' });
    expect(customProps['model']).toEqual({ $ref: '#/$defs/agentModel' });
    expect(schema.$defs['agentModel']).toEqual({
      description: expect.any(String),
      anyOf: [
        { type: 'string', minLength: 1 },
        {
          type: 'array',
          minItems: 1,
          items: { anyOf: [{ type: 'string', minLength: 1 }, { $ref: '#/$defs/modelEntryObject' }] },
        },
      ],
    });
    expect(schema.$defs['modelEntryObject']).toEqual({
      description: expect.any(String),
      ...modelEntryObject,
    });
  });

  it('mirrors the trust gate ranges in $defs.trust (validator: 0<=rate<=1, positive-int samples)', () => {
    const trust = defProperties('trust');
    expect(trust['minOneShotRate']).toMatchObject({ type: 'number', minimum: 0, maximum: 1 });
    expect(trust['minSamples']).toMatchObject({ type: 'integer', minimum: 1 });
    expect(schema.properties['trust']).toEqual({ $ref: '#/$defs/trust' });
    expect(defProperties('presetEntry')['trust']).toEqual({ $ref: '#/$defs/trust' });
  });

  it('mirrors the preset description as an optional non-empty string', () => {
    const presetEntry = schema.$defs['presetEntry']!;
    expect(defProperties('presetEntry')['description']).toEqual({
      type: 'string',
      minLength: 1,
      description: expect.any(String),
    });
    expect((presetEntry['required'] as string[] | undefined) ?? []).not.toContain('description');
  });

  it('accepts a $schema key in guildhall.jsonc without failing resolution', () => {
    const { config } = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "$schema": "./guildhall.schema.json", "cue": "gq" }' },
    ]);
    expect(config.cue).toBe('gq');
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

describe('adapter config cache', () => {
  // Object identity proves no re-parse: resolveGuildhallConfig allocates a
  // fresh config object on every call, so `second.config === first.config`
  // can only hold when the cached result is reused without re-reading,
  // JSONC-stripping or re-validating the unchanged file.
  it('does not re-parse an unchanged file on a second call', () => {
    const root = tempDir('guildhall-config-cache-');
    const home = tempDir('guildhall-config-cache-home-');
    mkdirSync(join(root, '.opencode'), { recursive: true });
    const projectPath = join(root, '.opencode', 'guildhall.jsonc');
    writeFileSync(projectPath, '{ "cue": "cachedcue" }', 'utf8');
    const when = new Date('2020-01-01T00:00:00Z');
    utimesSync(projectPath, when, when);

    const first = loadGuildhallConfig({ workspaceRoot: root, homeDir: home });
    const second = loadGuildhallConfig({ workspaceRoot: root, homeDir: home });
    expect(first.config.cue).toBe('cachedcue');
    expect(second.config).toBe(first.config);
    expect(second.warnings).toBe(first.warnings);
    expect(second.sources).toEqual(first.sources);
  });

  it('picks up a changed file (content, size and mtime) and a disappearance', () => {
    const root = tempDir('guildhall-config-cache-changed-');
    const home = tempDir('guildhall-config-cache-changed-home-');
    mkdirSync(join(root, '.opencode'), { recursive: true });
    const projectPath = join(root, '.opencode', 'guildhall.jsonc');
    writeFileSync(projectPath, '{ "cue": "aaaa" }', 'utf8');
    const before = new Date('2020-01-01T00:00:00Z');
    utimesSync(projectPath, before, before);
    const first = loadGuildhallConfig({ workspaceRoot: root, homeDir: home });
    expect(first.config.cue).toBe('aaaa');

    // New content with a different size and an explicitly later mtime, so the
    // cache key (path + mtimeMs + size) cannot collide with the first read.
    writeFileSync(projectPath, '{ "cue": "bbbbbbbb" }', 'utf8');
    const after = new Date('2020-01-01T00:01:00Z');
    utimesSync(projectPath, after, after);
    const second = loadGuildhallConfig({ workspaceRoot: root, homeDir: home });
    expect(second.config.cue).toBe('bbbbbbbb');
    expect(second.config).not.toBe(first.config);
    // The new result is itself cached for the next unchanged poll.
    expect(loadGuildhallConfig({ workspaceRoot: root, homeDir: home }).config).toBe(second.config);

    rmSync(projectPath);
    const gone = loadGuildhallConfig({ workspaceRoot: root, homeDir: home });
    expect(gone.config.cue).toBe('quest');
    expect(gone.sources).toEqual([]);
  });

  it('retries a failed parse on the next call instead of caching the failure', () => {
    const root = tempDir('guildhall-config-cache-bad-');
    const home = tempDir('guildhall-config-cache-bad-home-');
    mkdirSync(join(root, '.opencode'), { recursive: true });
    const projectPath = join(root, '.opencode', 'guildhall.jsonc');
    const bad = '{ "cue":   }';
    const fixed = '{"cue":"ok"}';
    expect(fixed).toHaveLength(bad.length); // same size, so only the retry can explain success below
    const when = new Date('2020-01-01T00:00:00Z');
    writeFileSync(projectPath, bad, 'utf8');
    utimesSync(projectPath, when, when);
    expect(() => loadGuildhallConfig({ workspaceRoot: root, homeDir: home })).toThrow(projectPath);

    // Same size and mtime as the failed read: the failure must not have been
    // cached under that fingerprint, so this call re-reads and succeeds.
    writeFileSync(projectPath, fixed, 'utf8');
    utimesSync(projectPath, when, when);
    expect(loadGuildhallConfig({ workspaceRoot: root, homeDir: home }).config.cue).toBe('ok');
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

  it('does not warn about the editor-only $schema key at plugin load', async () => {
    const root = tempDir('guildhall-config-schema-');
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      '{ "$schema": "./guildhall.schema.json", "cue": "gq", "integrations": { "sandbox": "off" } }',
      'utf8',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const context = {
      app: { version: '2.4.3' },
      options: { agentPollMs: 0 },
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
      shell: { hook: () => ({ dispose() {} }) },
    };
    try {
      await plugin.setup(context as never);
      expect(warn.mock.calls.some((call) => String(call[0]).includes('"$schema"'))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('applies tier chains, caps, done allowlist and cue live via the config poll', { timeout: 30_000 }, async () => {
    const root = tempDir('guildhall-config-live-');
    // Brief composition reads `git status` for the changed-paths baseline.
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.opencode'), { recursive: true });
    mkdirSync(join(root, 'plans'), { recursive: true });
    writeFileSync(
      join(root, 'plans', 'current.md'),
      [
        '# Plan',
        '',
        '```guild-graph',
        'nodes:',
        '  - id: a',
        '    role: construct',
        '    goal: Look.',
        '    writes: [src/**]',
        // File-dependent done (backlog #6): src/check.js is absent at the
        // baseline probe (fails, brief handed out) and written after the
        // brief so the report gate passes.
        '    done: node src/check.js',
        '  - id: b',
        '    role: scout',
        '    goal: Also look.',
        '```',
        '',
      ].join('\n'),
      'utf8',
    );
    const configPath = join(root, '.opencode', 'guildhall.jsonc');
    // `"default": {}` neutralizes the auto-active built-in preset so this
    // test keeps observing the live tier chain and allowlist alone.
    const liveConfig = (overrides: string): string =>
      `{ "cue": "livecue", "caps": { "maxNodes": 24 }, "doneAllowlist": ["node *"], ` +
      `"presets": { "default": {} }, ` +
      `"tiers": { "standard": ["live-model"] }, "paths": { "plansDir": "plans" }, ` +
      `"integrations": { "sandbox": "off" }${overrides} }`;
    writeFileSync(
      configPath,
      '{ "cue": "gq", "caps": { "maxNodes": 24 }, "doneAllowlist": ["boguscheck *"], ' +
        '"presets": { "default": {} }, ' +
        '"tiers": { "standard": ["old-model"] }, "paths": { "plansDir": "plans" }, ' +
        '"integrations": { "sandbox": "off" } }',
      'utf8',
    );

    type CapturedTool = {
      name: string;
      execute: (input: Record<string, unknown>, ctx: never) => Promise<{ output: string }>;
    };
    const added: CapturedTool[] = [];
    const promptHooks: Array<(input: { sessionID: string; prompt: { text: string } }) => void> = [];
    const toolHooks = new Map<string, (event: never) => unknown>();
    let reloads = 0;
    const context = {
      app: { version: '2.4.3' },
      options: { agentPollMs: 15 },
      location: { directory: root },
      agent: {
        transform: () => ({ dispose() {} }),
        reload: async () => {
          reloads += 1;
        },
      },
      command: { transform: () => ({ dispose() {} }) },
      session: {
        hook: (_name: string, callback: (input: { sessionID: string; prompt: { text: string } }) => void) => {
          promptHooks.push(callback);
          return { dispose() {} };
        },
      },
      tool: {
        transform: (callback: (editor: { add(tool: unknown): void }) => void) => {
          callback({ add: (entry) => added.push(entry as CapturedTool) });
        },
        hook: (name: string, callback: (event: never) => unknown) => {
          toolHooks.set(name, callback);
          return { dispose() {} };
        },
      },
      shell: { hook: () => ({ dispose() {} }) },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    const waitForReloads = async (count: number): Promise<void> => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && reloads < count) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    };
    try {
      const graph = added.find((tool) => tool.name === 'guild_graph');
      const report = added.find((tool) => tool.name === 'guild_report');
      expect(graph).toBeDefined();
      expect(report).toBeDefined();
      await graph!.execute({ action: 'next' }, {} as never);

      // Rewrite guildhall.jsonc: cue, tier chain and done allowlist change.
      writeFileSync(configPath, liveConfig(''), 'utf8');
      await waitForReloads(1);
      expect(reloads).toBeGreaterThanOrEqual(1);

      // Cue: only the new word triggers the quest rewrite now.
      const runPromptHooks = (input: { sessionID: string; prompt: { text: string } }) => {
        for (const hook of promptHooks) hook(input);
      };
      const newCueInput = { sessionID: 's1', prompt: { text: 'livecue fix the parser' } };
      runPromptHooks(newCueInput);
      expect(newCueInput.prompt.text).toContain('Quest (cue "livecue")');
      const oldCueInput = { sessionID: 's2', prompt: { text: 'gq fix the parser' } };
      runPromptHooks(oldCueInput);
      expect(oldCueInput.prompt.text).toBe('gq fix the parser');

      // Tier chains: the next dispatch picks the live chain's first model.
      const brief = await graph!.execute({ action: 'brief', nodeId: 'a' }, {} as never);
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src', 'check.js'), 'console.log("ok");\n', 'utf8');
      const dispatchInput: Record<string, unknown> = { prompt: brief.output };
      const before = toolHooks.get('execute.before');
      expect(before).toBeDefined();
      await before!(
        {
          tool: 'subagent',
          id: 'call-live',
          sessionID: 'gm',
          agent: 'guildmaster',
          messageID: 'm1',
          input: dispatchInput,
        } as never,
      );
      expect(dispatchInput['model']).toBe('live-model');

      // Done allowlist: "node src/check.js" was refused under the old list
      // (boguscheck only, no sandbox) and runs under the live one.
      const reportResult = await report!.execute({ nodeId: 'a', status: 'done', summary: 'looked' }, {} as never);
      expect(reportResult.output).toContain('reported done');
      expect(reportResult.output).not.toContain('failed');

      // Caps: lowering maxNodes below the plan size fails the next plan
      // parse instead of silently dispatching beyond the new cap.
      writeFileSync(configPath, liveConfig('').replace('"maxNodes": 24', '"maxNodes": 1'), 'utf8');
      await waitForReloads(2);
      expect(reloads).toBeGreaterThanOrEqual(2);
      await expect(graph!.execute({ action: 'next' }, {} as never)).rejects.toThrow(/over the 1-node limit/);
    } finally {
      cleanup?.();
    }
  });
});
