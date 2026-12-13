/**
 * Example settings (guildhall.example.jsonc at the repo root): the shipped
 * example must stay parseable through the core config path and resolve the
 * documented scalar/array model, tier, and preset behavior. The file is NOT
 * auto-discovered (discovery is only ~/.config/opencode/guildhall.jsonc and
 * <root>/.opencode/guildhall.jsonc), so nothing loads it at runtime; this
 * test is the only consumer.
 *
 * Branch-base proofing: until the agent-model-chains-config node lands in
 * this branch's base (topo-order integrate merge), the core validator
 * rejects array `model` values, so the full-example resolve below would
 * fail for a reason outside this file. A runtime probe detects that case
 * and skips ONLY the array-dependent full-resolve assertions (with the
 * pending node named in the suite title); the JSONC-parse, scalar-model,
 * tier, and preset-subset assertions derived from the example still run
 * on every base. Once array-model support is present, every assertion
 * activates — nothing here is permanently weakened.
 *
 * Variant proofing follows the same pattern: the "omo-free" variant
 * assertions additionally probe for agent-level/entry variant support
 * (pending the agent-variants config node on this branch's base) and
 * skip only until that support lands; post-merge they run in full.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseJsonc, resolveGuildhallConfig } from '../src/core/config.ts';

const examplePath = fileURLToPath(new URL('../guildhall.example.jsonc', import.meta.url));

function loadExample() {
  return resolveGuildhallConfig([{ source: examplePath, text: readFileSync(examplePath, 'utf8') }]);
}

interface RawExample {
  readonly $schema?: unknown;
  readonly preset?: unknown;
  readonly presets?: unknown;
  readonly tiers?: {
    readonly standard?: unknown;
    readonly deep?: unknown;
  };
  readonly agents?: Readonly<
    Record<
      string,
      {
        readonly model?: unknown;
        readonly system?: unknown;
      }
    >
  >;
}

function parseExample(): RawExample {
  const value: unknown = parseJsonc(readFileSync(examplePath, 'utf8'), examplePath);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`guildhall.example.jsonc: expected a top-level object, got ${JSON.stringify(value)}`);
  }
  return value as RawExample;
}

/** `agentModelChains` exists on the resolved config only post-config-node. */
function chainsOf(config: unknown): Readonly<Record<string, readonly string[]>> | undefined {
  return (config as { agentModelChains?: Readonly<Record<string, readonly string[]>> }).agentModelChains;
}

function supportsAgentModelChains(): boolean {
  try {
    const { config } = resolveGuildhallConfig([
      {
        source: 'probe.jsonc',
        text: JSON.stringify({
          agents: { construct: { model: ['opencode/big-pickle', 'provider/free-fallback-model'] } },
        }),
      },
    ]);
    const chain = chainsOf(config)?.construct;
    return (
      config.agentModels.construct === 'opencode/big-pickle' &&
      chain?.length === 2 &&
      chain[0] === 'opencode/big-pickle' &&
      chain[1] === 'provider/free-fallback-model'
    );
  } catch {
    return false;
  }
}

const SUPPORTS_AGENT_MODEL_CHAINS = supportsAgentModelChains();

/** The raw `presets["omo-free"]` entry of the shipped example. */
function omoFreePresetEntry(raw: RawExample): unknown {
  const presets = raw.presets;
  if (typeof presets !== 'object' || presets === null || Array.isArray(presets)) {
    throw new Error('guildhall.example.jsonc: expected a "presets" object');
  }
  return (presets as Readonly<Record<string, unknown>>)['omo-free'];
}

/**
 * Variant support probe (see the header note): agent-level `variant`
 * applies to entries lacking their own; an entry `{id, variant}` object
 * or a `"provider/model#variant"` string counts as entry-level and wins;
 * chains resolve to `"provider/model#variant"` strings, warning-free.
 */
function supportsAgentVariants(): boolean {
  try {
    const { config, warnings } = resolveGuildhallConfig([
      {
        source: 'probe.jsonc',
        text: JSON.stringify({
          agents: {
            construct: {
              variant: 'high',
              model: ['opencode/big-pickle', { id: 'provider/free-fallback-model', variant: 'low' }],
            },
            scout: { variant: 'low', model: ['opencode/big-pickle#medium'] },
          },
        }),
      },
    ]);
    const construct = chainsOf(config)?.construct;
    const scout = chainsOf(config)?.scout;
    return (
      warnings.length === 0 &&
      construct?.length === 2 &&
      construct[0] === 'opencode/big-pickle#high' &&
      construct[1] === 'provider/free-fallback-model#low' &&
      scout?.length === 1 &&
      scout[0] === 'opencode/big-pickle#medium'
    );
  } catch {
    return false;
  }
}

const SUPPORTS_AGENT_VARIANTS = supportsAgentVariants();

describe('guildhall.example.jsonc', () => {
  it('lives at the repo root under a non-discovered name', () => {
    expect(examplePath.endsWith('guildhall.example.jsonc')).toBe(true);
  });

  it('parses as JSONC and carries the documented raw shapes', () => {
    const raw = parseExample();
    expect(raw.$schema).toBe('./guildhall.schema.json');
    expect(raw.agents?.construct?.model).toEqual(['opencode/big-pickle', 'provider/free-fallback-model']);
    expect(raw.agents?.scout?.model).toBe('opencode/big-pickle');
    expect(typeof raw.agents?.proofreader?.system).toBe('string');
    expect(raw.agents?.proofreader?.model).toEqual(['opencode/big-pickle', 'provider/free-fallback-model']);
    expect(raw.preset).toBe('deep-free');
  });

  it('resolves the example scalar pin and standard tier subset', () => {
    // Derived from the shipped example itself: the scalar scout pin and the
    // standard tier object resolve on every base (no array models involved).
    const raw = parseExample();
    const { config } = resolveGuildhallConfig([
      {
        source: examplePath,
        text: JSON.stringify({
          tiers: { standard: raw.tiers?.standard },
          agents: { scout: { model: raw.agents?.scout?.model } },
        }),
      },
    ]);
    expect(config.agentModels.scout).toBe('opencode/big-pickle');
    expect(config.tiers.standard.models).toEqual(['opencode/big-pickle', 'provider/free-fallback-model']);
    expect(config.tiers.standard.backoffMs).toEqual([250]);
  });

  it('resolves the example preset subset (extends, caps, deep tier, scalar arbiter pin)', () => {
    // The preset entries carry no array agent models, so this runs on every
    // base and keeps the preset example honest pre-merge.
    const raw = parseExample();
    const { config } = resolveGuildhallConfig([
      {
        source: examplePath,
        text: JSON.stringify({ preset: raw.preset, presets: raw.presets }),
      },
    ]);
    expect(config.preset).toBe('deep-free');
    expect(config.caps).toEqual(expect.objectContaining({ maxNodes: 12, maxAttempts: 3 }));
    expect(config.tiers.deep.models).toEqual(['opencode/big-pickle', 'provider/free-fallback-model']);
    expect(config.tiers.deep.backoffMs).toEqual([500]);
    expect(config.agentModels.arbiter).toBe('opencode/big-pickle');
  });
});

describe.skipIf(!SUPPORTS_AGENT_MODEL_CHAINS)(
  'guildhall.example.jsonc full resolve (pending agent-model-chains-config: array models unsupported on this base)',
  () => {
    it('resolves the construct array chain and its head pin as documented', () => {
      const { config, warnings } = loadExample();
      // "$schema" is editor-only; tolerate its unknown-key warning if present,
      // but the rest of the example must resolve warning-free. Until variant
      // support lands on this base, tolerate only the omo-free "variant"
      // unknown-key warnings too (post-merge the probe turns this strict).
      expect(
        warnings.filter(
          (warning) =>
            !warning.includes('"$schema"') &&
            (SUPPORTS_AGENT_VARIANTS || !warning.includes('.variant"')),
        ),
      ).toEqual([]);
      // First array entry = registered pin (head); full chain on agentModelChains.
      expect(config.agentModels.construct).toBe('opencode/big-pickle');
      expect(chainsOf(config)?.construct).toEqual(['opencode/big-pickle', 'provider/free-fallback-model']);
    });

    it('resolves a scalar built-in model as a one-element chain', () => {
      const { config } = loadExample();
      expect(config.agentModels.scout).toBe('opencode/big-pickle');
      expect(chainsOf(config)?.scout).toEqual(['opencode/big-pickle']);
    });

    it('resolves a custom agent array model with the head as its definition model', () => {
      const { config } = loadExample();
      expect(config.customAgents['proofreader']?.model).toBe('opencode/big-pickle');
      expect(chainsOf(config)?.proofreader).toEqual(['opencode/big-pickle', 'provider/free-fallback-model']);
    });

    it('resolves the tiers example, with the active preset overlay applied', () => {
      const { config } = loadExample();
      expect(config.tiers.standard.models).toEqual(['opencode/big-pickle', 'provider/free-fallback-model']);
      expect(config.tiers.standard.backoffMs).toEqual([250]);
      // "deep-free" (extends "base-free") is active: deep tier and caps come
      // from the preset chain (base-free caps.maxNodes survives via extends).
      expect(config.preset).toBe('deep-free');
      expect(config.caps).toEqual(expect.objectContaining({ maxNodes: 12, maxAttempts: 3 }));
      expect(config.tiers.deep.models).toEqual(['opencode/big-pickle', 'provider/free-fallback-model']);
      expect(config.tiers.deep.backoffMs).toEqual([500]);
      // The preset's scalar arbiter pin lands alongside the base agents.
      expect(config.agentModels.arbiter).toBe('opencode/big-pickle');
      expect(chainsOf(config)?.arbiter).toEqual(['opencode/big-pickle']);
    });

    it.skipIf(!SUPPORTS_AGENT_VARIANTS)(
      'resolves the "omo-free" preset chains, head pins, job variants, and caps as documented',
      () => {
        // Array- and variant-dependent like the rest of this suite
        // (probe-skipped on a pre-feature base; activates post-merge).
        // The preset entry is resolved on its own, derived from the
        // shipped example, so the warnings assertion below is a literal
        // zero; a resolve error would throw and fail the test, covering
        // the zero-errors half.
        const { config, warnings } = resolveGuildhallConfig([
          {
            source: examplePath,
            text: JSON.stringify({ preset: 'omo-free', presets: { 'omo-free': omoFreePresetEntry(parseExample()) } }),
          },
        ]);
        expect(warnings).toEqual([]);
        expect(config.preset).toBe('omo-free');
        // (c) Slim fallback.maxRetries: 6 -> Guildhall caps.maxAttempts: 6.
        expect(config.caps.maxAttempts).toBe(6);
        // (a) Every mapped agent's head pin is the muse-ember free model
        // carrying its job variant: scout/chronicler low, artificer
        // medium, construct/arbiter/guildmaster high.
        expect(config.agentModels.guildmaster).toBe('opencode/muse-ember-1.1-free#high');
        expect(config.agentModels.arbiter).toBe('opencode/muse-ember-1.1-free#high');
        expect(config.agentModels.scout).toBe('opencode/muse-ember-1.1-free#low');
        expect(config.agentModels.artificer).toBe('opencode/muse-ember-1.1-free#medium');
        expect(config.agentModels.construct).toBe('opencode/muse-ember-1.1-free#high');
        expect(config.agentModels.chronicler).toBe('opencode/muse-ember-1.1-free#low');
        // (b) Full chains, exactly as listed in the omo-free preset, each
        // entry carrying the agent-level job variant (entries without their
        // own variant inherit it, fallbacks included).
        expect(chainsOf(config)?.guildmaster).toEqual([
          'opencode/muse-ember-1.1-free#high',
          'sandbase/deepseek/deepseek-v4.1-flash:free#high',
          '100millionseek/deepseek-v4.1-flash-free#high',
          'opencode/deepseek-v4.1-flash-free#high',
          'opencode/mimo-v2.6-flash-free#high',
          'agnes/agnes-3.0-flash#high',
          'opencode/seaglass-alpha#high',
        ]);
        expect(chainsOf(config)?.arbiter).toEqual([
          'opencode/muse-ember-1.1-free#high',
          'sandbase/deepseek-v4.1-flash:free#high',
          '100millionseek/deepseek-v4.1-flash-free#high',
          'opencode/mimo-v2.6-flash-free#high',
          'opencode/hy4-flash-free#high',
          'agnes/agnes-3.0-flash#high',
          'opencode/seaglass-alpha#high',
        ]);
        expect(chainsOf(config)?.scout).toEqual([
          'opencode/muse-ember-1.1-free#low',
          'opencode/deepseek-v4.1-flash-free#low',
          'sandbase/deepseek/deepseek-v4.1-flash:free#low',
          'opencode/hy4-flash-free#low',
          '100millionseek/deepseek-v4.1-flash-free#low',
          'opencode/mimo-v2.6-flash-free#low',
          'agnes/agnes-3.0-flash#low',
          'opencode/seaglass-alpha#low',
        ]);
        expect(chainsOf(config)?.artificer).toEqual([
          'opencode/muse-ember-1.1-free#medium',
          'opencode/mimo-v2.6-flash-free#medium',
          'opencode/hy4-flash-free#medium',
          'opencode/deepseek-v4.1-flash-free#medium',
          'sandbase/deepseek/deepseek-v4.1-flash:free#medium',
          '100millionseek/deepseek-v4.1-flash-free#medium',
          'agnes/agnes-3.0-flash#medium',
          'opencode/seaglass-alpha#medium',
        ]);
        expect(chainsOf(config)?.construct).toEqual([
          'opencode/muse-ember-1.1-free#high',
          '100millionseek/deepseek-v4.1-flash-free#high',
          'opencode/mimo-v2.6-flash-free#high',
          'opencode/hy4-flash-free#high',
          'sandbase/deepseek/deepseek-v4.1-flash:free#high',
          'agnes/agnes-3.0-flash#high',
          'opencode/seaglass-alpha#high',
        ]);
        expect(chainsOf(config)?.chronicler).toEqual([
          'opencode/muse-ember-1.1-free#low',
          'opencode/deepseek-v4.1-flash-free#low',
          'sandbase/deepseek/deepseek-v4.1-flash:free#low',
          'agnes/agnes-3.0-flash#low',
          'opencode/seaglass-alpha#low',
          'opencode/nemotron-3.5-super-vl-free#low',
          'kilo/nvidia/nemotron-3.5-super-vl:free#low',
        ]);
        // (d) Cartographer is omitted by this preset: no pin, no chain (its
        // "medium" job variant stays pending a head model).
        expect(config.agentModels.cartographer).toBeUndefined();
        expect(chainsOf(config)?.cartographer).toBeUndefined();
      },
    );
  },
);
