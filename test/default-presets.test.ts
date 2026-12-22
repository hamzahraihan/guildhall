/**
 * Built-in presets (src/core/defaultPresets.ts): the shipped `default` preset
 * must resolve through the core config path with zero errors and warnings,
 * and its chains mirror guildhall.example.jsonc's `custom-free` preset (head
 * variants on the verified head model, bare-string fallbacks that inherit the
 * head variant at resolution, cartographer omitted).
 */
import { describe, expect, it } from 'vitest';
import { BUILT_IN_PRESETS } from '../src/core/defaultPresets.ts';
import { resolveGuildhallConfig } from '../src/core/config.ts';

/** `agentModelChains` on the resolved config. */
function chainsOf(config: unknown): Readonly<Record<string, readonly string[]>> | undefined {
  return (config as { agentModelChains?: Readonly<Record<string, readonly string[]>> }).agentModelChains;
}

describe('built-in presets', () => {
  it('ships exactly one preset named default', () => {
    expect(Object.keys(BUILT_IN_PRESETS)).toEqual(['default']);
    expect(BUILT_IN_PRESETS.default).toBeDefined();
  });

  it('ships a non-empty description for the built-in default', () => {
    const description = BUILT_IN_PRESETS.default?.['description'];
    expect(typeof description).toBe('string');
    expect((description as string).length).toBeGreaterThan(0);
    const { config } = resolveGuildhallConfig([]);
    expect(config.presetMetadata?.default).toEqual({
      name: 'default',
      description,
      source: 'built-in',
    });
  });

  it('resolves the built-in default with zero errors and warnings', () => {
    // A resolve error would throw and fail the test, covering the
    // zero-errors half; the warnings assertion below is a literal zero.
    const { config, warnings } = resolveGuildhallConfig([]);
    expect(warnings).toEqual([]);
    expect(config.preset).toBe('default');
    expect(config.presets).toEqual(['default']);
    // Slim fallback.maxRetries: 6 -> Guildhall caps.maxAttempts: 6.
    expect(config.caps.maxAttempts).toBe(6);
    // Heads pin the muse-ember free model with each job's variant:
    // scout/chronicler low, artificer medium, construct/arbiter/guildmaster high.
    expect(config.agentModels.guildmaster).toBe('opencode/muse-ember-1.1-free#high');
    expect(config.agentModels.arbiter).toBe('opencode/muse-ember-1.1-free#high');
    expect(config.agentModels.scout).toBe('opencode/muse-ember-1.1-free#low');
    expect(config.agentModels.artificer).toBe('opencode/muse-ember-1.1-free#medium');
    expect(config.agentModels.construct).toBe('opencode/muse-ember-1.1-free#high');
    expect(config.agentModels.chronicler).toBe('opencode/muse-ember-1.1-free#low');
    // Cartographer and journeyman have no slim equivalent and are omitted:
    // no pin, no chain, no faked variant.
    expect(config.agentModels.cartographer).toBeUndefined();
    expect(config.agentModels.journeyman).toBeUndefined();
    expect(chainsOf(config)?.cartographer).toBeUndefined();
    expect(chainsOf(config)?.journeyman).toBeUndefined();
  });

  it('carries the example omo-free chains: variant head, inherited by every fallback', () => {
    const { config } = resolveGuildhallConfig([]);
    const chains = chainsOf(config);
    expect(chains?.guildmaster).toEqual([
      'opencode/muse-ember-1.1-free#high',
      'sandbase/deepseek/deepseek-v4.1-flash:free#high',
      '100millionseek/deepseek-v4.1-flash-free#high',
      'opencode/deepseek-v4.1-flash-free#high',
      'opencode/mimo-v2.6-flash-free#high',
      'agnes/agnes-3.0-flash#high',
      'opencode/seaglass-alpha#high',
    ]);
    expect(chains?.arbiter).toEqual([
      'opencode/muse-ember-1.1-free#high',
      'sandbase/deepseek/deepseek-v4.1-flash:free#high',
      '100millionseek/deepseek-v4.1-flash-free#high',
      'opencode/mimo-v2.6-flash-free#high',
      'opencode/hy4-flash-free#high',
      'agnes/agnes-3.0-flash#high',
      'opencode/seaglass-alpha#high',
    ]);
    expect(chains?.scout).toEqual([
      'opencode/muse-ember-1.1-free#low',
      'opencode/deepseek-v4.1-flash-free#low',
      'sandbase/deepseek/deepseek-v4.1-flash:free#low',
      'opencode/hy4-flash-free#low',
      '100millionseek/deepseek-v4.1-flash-free#low',
      'opencode/mimo-v2.6-flash-free#low',
      'agnes/agnes-3.0-flash#low',
      'opencode/seaglass-alpha#low',
    ]);
    expect(chains?.artificer).toEqual([
      'opencode/muse-ember-1.1-free#medium',
      'opencode/mimo-v2.6-flash-free#medium',
      'opencode/hy4-flash-free#medium',
      'opencode/deepseek-v4.1-flash-free#medium',
      'sandbase/deepseek/deepseek-v4.1-flash:free#medium',
      '100millionseek/deepseek-v4.1-flash-free#medium',
      'agnes/agnes-3.0-flash#medium',
      'opencode/seaglass-alpha#medium',
    ]);
    expect(chains?.construct).toEqual([
      'opencode/muse-ember-1.1-free#high',
      '100millionseek/deepseek-v4.1-flash-free#high',
      'opencode/mimo-v2.6-flash-free#high',
      'opencode/hy4-flash-free#high',
      'sandbase/deepseek/deepseek-v4.1-flash:free#high',
      'agnes/agnes-3.0-flash#high',
      'opencode/seaglass-alpha#high',
    ]);
    expect(chains?.chronicler).toEqual([
      'opencode/muse-ember-1.1-free#low',
      'opencode/deepseek-v4.1-flash-free#low',
      'sandbase/deepseek/deepseek-v4.1-flash:free#low',
      'agnes/agnes-3.0-flash#low',
      'opencode/seaglass-alpha#low',
      'opencode/nemotron-3.5-super-vl-free#low',
      'kilo/nvidia/nemotron-3.5-super-vl:free#low',
    ]);
    // The preset writes every fallback bare; resolution gives each the head's
    // variant by inheritance, so only the head's variant is ever assigned.
    for (const chain of Object.values(chains ?? {})) {
      const head = chain[0] ?? '';
      const hash = head.indexOf('#');
      const headVariant = hash >= 0 ? head.slice(hash + 1) : '';
      expect(headVariant).not.toBe('');
      for (const fallback of chain.slice(1)) expect(fallback.endsWith(`#${headVariant}`)).toBe(true);
    }
  });
});
