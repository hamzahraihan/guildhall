/**
 * Example settings (guildhall.example.jsonc at the repo root): the shipped
 * example must stay parseable through the core config path and resolve the
 * documented scalar/array model, tier, and preset behavior. The file is NOT
 * auto-discovered (discovery is only ~/.config/opencode/guildhall.jsonc and
 * <root>/.opencode/guildhall.jsonc), so nothing loads it at runtime; this
 * test is the only consumer.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveGuildhallConfig } from '../src/core/config.ts';

const examplePath = fileURLToPath(new URL('../guildhall.example.jsonc', import.meta.url));

function loadExample() {
  return resolveGuildhallConfig([{ source: examplePath, text: readFileSync(examplePath, 'utf8') }]);
}

describe('guildhall.example.jsonc', () => {
  it('lives at the repo root under a non-discovered name', () => {
    expect(examplePath.endsWith('guildhall.example.jsonc')).toBe(true);
  });

  it('resolves the construct array chain and its head pin as documented', () => {
    const { config, warnings } = loadExample();
    // "$schema" is editor-only; tolerate its unknown-key warning if present,
    // but the rest of the example must resolve warning-free.
    expect(warnings.filter((warning) => !warning.includes('"$schema"'))).toEqual([]);
    // First array entry = registered pin (head); full chain on agentModelChains.
    expect(config.agentModels.construct).toBe('opencode/big-pickle');
    expect(config.agentModelChains?.construct).toEqual(['opencode/big-pickle', 'provider/free-fallback-model']);
  });

  it('resolves a scalar built-in model as a one-element chain', () => {
    const { config } = loadExample();
    expect(config.agentModels.scout).toBe('opencode/big-pickle');
    expect(config.agentModelChains?.scout).toEqual(['opencode/big-pickle']);
  });

  it('resolves a custom agent array model with the head as its definition model', () => {
    const { config } = loadExample();
    expect(config.customAgents['proofreader']?.model).toBe('opencode/big-pickle');
    expect(config.agentModelChains?.proofreader).toEqual([
      'opencode/big-pickle',
      'provider/free-fallback-model',
    ]);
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
    expect(config.agentModelChains?.arbiter).toEqual(['opencode/big-pickle']);
  });
});
