/**
 * Example settings (guildhall.example.jsonc at the repo root): the shipped
 * example must stay parseable through the core config path and resolve the
 * documented scalar/array model, tier, and preset behavior. The file is NOT
 * auto-discovered (discovery is only ~/.config/opencode/guildhall.jsonc and
 * <root>/.opencode/guildhall.jsonc), so nothing loads it at runtime; this
 * test is the only consumer.
 *
 * Array-model and variant support are in this base, so the full-example
 * resolve below runs unconditionally (the earlier branch-base probe
 * gating was removed once those nodes merged).
 *
 * The "custom-free" variant assertions resolve the shipped example's own
 * presets map unconditionally (agent-model-chains and variant support
 * are in this base now, so no probe gating remains for them): heads
 * carry their assigned `#variant`, and fallbacks written bare inherit it.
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

/** `agentModelChains` on the resolved config (always populated post-chains). */
function chainsOf(config: unknown): Readonly<Record<string, readonly string[]>> | undefined {
  return (config as { agentModelChains?: Readonly<Record<string, readonly string[]>> }).agentModelChains;
}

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
          // Neutralize the auto-active built-in default so the example pin shows.
          presets: { default: {} },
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

describe('guildhall.example.jsonc preset galleries', () => {
  interface RawPreset {
    readonly description?: unknown;
    readonly extends?: unknown;
  }

  function rawPresets(): Record<string, RawPreset> {
    return parseExample().presets as Record<string, RawPreset>;
  }

  it('resolves every shipped preset (galleries included) with description metadata', () => {
    const presets = rawPresets();
    const names = Object.keys(presets);
    // The galleries are the copyable presets added for the metadata and
    // composition surfaces; keep several of them shipped.
    expect(names.filter((name) => name.startsWith('gallery-')).length).toBeGreaterThanOrEqual(3);
    for (const name of names) {
      const description = presets[name]?.description;
      expect(typeof description, `presets.${name}.description`).toBe('string');
      expect((description as string).trim().length, `presets.${name}.description`).toBeGreaterThan(0);
      const { config, warnings } = resolveGuildhallConfig([
        { source: examplePath, text: JSON.stringify({ preset: name, presets }) },
      ]);
      expect(config.preset).toBe(name);
      expect(warnings, `presets.${name}`).toEqual([]);
      // Description/source/extends are metadata, exposed per preset but never
      // folded into the effective config.
      expect(config.presetMetadata?.[name]?.description).toBe(description);
      expect(config.presetMetadata?.[name]?.source).toBe('user');
      if (typeof presets[name]?.extends === 'string') {
        expect(config.presetMetadata?.[name]?.extends).toBe(presets[name]?.extends);
      }
    }
  });

  it('resolves a gallery that extends another: caps inherit, chains replace wholesale', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: examplePath,
        text: JSON.stringify({ preset: 'gallery-ember-high', presets: rawPresets() }),
      },
    ]);
    // base-free's maxNodes survives through two extends hops; the child's
    // maxAttempts replaces the parent's wholesale.
    expect(config.caps).toEqual(expect.objectContaining({ maxNodes: 12, maxAttempts: 4 }));
    // The child construct chain replaces gallery-ember-low's; the head's
    // per-entry high wins on the head, while the parent's agent-level "low"
    // still applies to the fallbacks (agent-level beats head inheritance).
    expect(config.agentModels.construct).toBe('opencode/muse-ember-1.1-free#high');
    expect(chainsOf(config)?.construct).toEqual([
      'opencode/muse-ember-1.1-free#high',
      'opencode/hy4-flash-free#low',
      'opencode/seaglass-alpha#low',
    ]);
  });

  it('documents the /preset grammar in README', () => {
    const readmePath = fileURLToPath(new URL('../README.md', import.meta.url));
    const readme = readFileSync(readmePath, 'utf8');
    for (const grammar of [
      '/preset',
      '/preset <name>',
      '/preset show <name>',
      '/preset validate',
      '/preset export <name>',
    ]) {
      expect(readme, grammar).toContain(grammar);
    }
  });
});

describe('guildhall.example.jsonc full resolve', () => {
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

    it(
      'resolves the shipped "custom-free" preset: variant heads, inherited fallbacks, caps',
      () => {
        // Unconditional: variant support is in this base. The shipped
        // example's own presets map is resolved verbatim (no synthetic
        // preset, no probe gating) with "custom-free" selected, so the
        // warnings assertion below is a literal zero; a resolve error
        // would throw and fail the test, covering the zero-errors half.
        const { config, warnings } = resolveGuildhallConfig([
          {
            source: examplePath,
            text: JSON.stringify({ preset: 'custom-free', presets: parseExample().presets }),
          },
        ]);
        expect(warnings).toEqual([]);
        expect(config.preset).toBe('custom-free');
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
        // (b) Full chains, exactly as listed in the custom-free preset: the
        // head carries its job variant via the {id, variant} entry form;
        // every fallback is written as a BARE plain string and inherits the
        // head's variant at resolution (the preset assigns no agent-level
        // variant).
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
          'sandbase/deepseek/deepseek-v4.1-flash:free#high',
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
        // (b2) Belt-and-braces: every fallback in every chain carries exactly
        // the head's variant, inherited.
        for (const chain of Object.values(chainsOf(config) ?? {})) {
          const head = chain[0] ?? '';
          const hash = head.indexOf('#');
          const headVariant = hash >= 0 ? head.slice(hash + 1) : '';
          expect(headVariant).not.toBe('');
          for (const fallback of chain.slice(1)) expect(fallback.endsWith(`#${headVariant}`)).toBe(true);
        }
        // Raw shipped form: the preset uses no agent-level `variant` key
        // (which normalization would apply onto fallbacks) — heads use
        // the {id, variant} entry form, fallbacks are plain strings.
        const rawAgents = (parseExample().presets as Record<string, { agents?: Record<string, { variant?: unknown; model?: unknown }> }>)['custom-free']!.agents!;
        for (const agentId of ['guildmaster', 'arbiter', 'scout', 'artificer', 'construct', 'chronicler']) {
          expect(rawAgents[agentId]?.variant).toBeUndefined();
          for (const entry of (rawAgents[agentId]?.model as unknown[]).slice(1)) {
            expect(typeof entry).toBe('string');
            expect(entry as string).not.toContain('#');
          }
        }
        // (d) Cartographer is omitted by this preset: no pin, no chain, no
        // variant — pending a head model, never faked.
        expect(config.agentModels.cartographer).toBeUndefined();
        expect(chainsOf(config)?.cartographer).toBeUndefined();
      },
    );
  },
);
