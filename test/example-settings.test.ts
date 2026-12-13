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
      // but the rest of the example must resolve warning-free.
      expect(warnings.filter((warning) => !warning.includes('"$schema"'))).toEqual([]);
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

    it('resolves the "omo-free" preset chains, head pins, and caps as documented', () => {
      // Array-dependent like the rest of this suite (probe-skipped on a
      // pre-feature base; activates post-merge). The preset is selected by
      // override over the full shipped example file.
      const { config } = resolveGuildhallConfig(
        [{ source: examplePath, text: readFileSync(examplePath, 'utf8') }],
        { preset: 'omo-free' },
      );
      expect(config.preset).toBe('omo-free');
      // (c) Slim fallback.maxRetries: 6 -> Guildhall caps.maxAttempts: 6.
      expect(config.caps.maxAttempts).toBe(6);
      // (a) Every mapped agent's head pin is the muse-ember free model.
      expect(config.agentModels.guildmaster).toBe('opencode/muse-ember-1.1-free');
      expect(config.agentModels.arbiter).toBe('opencode/muse-ember-1.1-free');
      expect(config.agentModels.scout).toBe('opencode/muse-ember-1.1-free');
      expect(config.agentModels.artificer).toBe('opencode/muse-ember-1.1-free');
      expect(config.agentModels.construct).toBe('opencode/muse-ember-1.1-free');
      expect(config.agentModels.chronicler).toBe('opencode/muse-ember-1.1-free');
      // (b) Full chains, exactly as listed in the omo-free preset.
      expect(chainsOf(config)?.guildmaster).toEqual([
        'opencode/muse-ember-1.1-free',
        'sandbase/deepseek/deepseek-v4.1-flash:free',
        '100millionseek/deepseek-v4.1-flash-free',
        'opencode/deepseek-v4.1-flash-free',
        'opencode/mimo-v2.6-flash-free',
        'agnes/agnes-3.0-flash',
        'opencode/seaglass-alpha',
      ]);
      expect(chainsOf(config)?.arbiter).toEqual([
        'opencode/muse-ember-1.1-free',
        'sandbase/deepseek-v4.1-flash:free',
        '100millionseek/deepseek-v4.1-flash-free',
        'opencode/mimo-v2.6-flash-free',
        'opencode/hy4-flash-free',
        'agnes/agnes-3.0-flash',
        'opencode/seaglass-alpha',
      ]);
      expect(chainsOf(config)?.scout).toEqual([
        'opencode/muse-ember-1.1-free',
        'opencode/deepseek-v4.1-flash-free',
        'sandbase/deepseek/deepseek-v4.1-flash:free',
        'opencode/hy4-flash-free',
        '100millionseek/deepseek-v4.1-flash-free',
        'opencode/mimo-v2.6-flash-free',
        'agnes/agnes-3.0-flash',
        'opencode/seaglass-alpha',
      ]);
      expect(chainsOf(config)?.artificer).toEqual([
        'opencode/muse-ember-1.1-free',
        'opencode/mimo-v2.6-flash-free',
        'opencode/hy4-flash-free',
        'opencode/deepseek-v4.1-flash-free',
        'sandbase/deepseek/deepseek-v4.1-flash:free',
        '100millionseek/deepseek-v4.1-flash-free',
        'agnes/agnes-3.0-flash',
        'opencode/seaglass-alpha',
      ]);
      expect(chainsOf(config)?.construct).toEqual([
        'opencode/muse-ember-1.1-free',
        '100millionseek/deepseek-v4.1-flash-free',
        'opencode/mimo-v2.6-flash-free',
        'opencode/hy4-flash-free',
        'sandbase/deepseek/deepseek-v4.1-flash:free',
        'agnes/agnes-3.0-flash',
        'opencode/seaglass-alpha',
      ]);
      expect(chainsOf(config)?.chronicler).toEqual([
        'opencode/muse-ember-1.1-free',
        'opencode/deepseek-v4.1-flash-free',
        'sandbase/deepseek/deepseek-v4.1-flash:free',
        'agnes/agnes-3.0-flash',
        'opencode/seaglass-alpha',
        'opencode/nemotron-3.5-super-vl-free',
        'kilo/nvidia/nemotron-3.5-super-vl:free',
      ]);
      // (d) Cartographer is omitted by this preset: no pin, no chain.
      expect(config.agentModels.cartographer).toBeUndefined();
      expect(chainsOf(config)?.cartographer).toBeUndefined();
    });
  },
);
