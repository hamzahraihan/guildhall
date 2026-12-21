/**
 * Agent toggle persistence (src/adapter/agentState.ts): read-modify-write of
 * the project guildhall.jsonc agents toggles. Comments/formatting are lost
 * on rewrite (documented tradeoff); malformed files are left untouched.
 */
import './fixture-home.ts';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectConfigPath, writeAgentToggle } from '../src/adapter/agentState.ts';

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'guildhall-agentstate-'));
}

describe('writeAgentToggle', () => {
  it('creates the project config with just the toggle when absent', async () => {
    const root = tempRoot();
    // Journeyman has no entry in the built-in `default` preset, so the toggle
    // resolves as written (a mapped agent would be re-enabled by its preset
    // model entry when the file has no `default` override).
    const config = await writeAgentToggle(root, 'journeyman', false);
    expect(config.agents.journeyman).toBe(false);
    expect(config.agents.scout).toBe(true);
    const path = projectConfigPath(root);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ agents: { journeyman: false } });
  });

  it('preserves other config keys when flipping a toggle', async () => {
    const root = tempRoot();
    const path = projectConfigPath(root);
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(path, '{ "cue": "gq", "agents": { "scout": false } }', 'utf8');
    const config = await writeAgentToggle(root, 'scout', true);
    expect(config.cue).toBe('gq');
    expect(config.agents.scout).toBe(true);
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { cue?: string; agents?: unknown };
    expect(raw.cue).toBe('gq');
    expect(raw.agents).toEqual({ scout: true });
  });

  it('preserves a model pin when flipping enabled in object form', async () => {
    const root = tempRoot();
    const path = projectConfigPath(root);
    mkdirSync(join(root, '.opencode'), { recursive: true });
    // `"default": {}` neutralizes the auto-active built-in preset so the pin
    // under test is the effective construct model.
    writeFileSync(
      path,
      '{ "presets": { "default": {} }, "agents": { "construct": { "enabled": true, "model": "opencode/big-pickle" } } }',
      'utf8',
    );
    const config = await writeAgentToggle(root, 'construct', false);
    expect(config.agents.construct).toBe(false);
    expect(config.agentModels.construct).toBe('opencode/big-pickle');
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { agents?: { construct?: unknown } };
    expect(raw.agents?.construct).toEqual({ enabled: false, model: 'opencode/big-pickle' });
  });

  it('preserves an array model when flipping enabled in object form', async () => {
    const root = tempRoot();
    const path = projectConfigPath(root);
    mkdirSync(join(root, '.opencode'), { recursive: true });
    // Neutralize the auto-active built-in preset so the array head shows.
    writeFileSync(
      path,
      '{ "presets": { "default": {} }, "agents": { "construct": { "enabled": true, "model": ["opencode/a-model", "opencode/b-model"] } } }',
      'utf8',
    );
    // writeAgentToggle spreads the existing entry, so the array survives in
    // the written file. Its trailing re-resolve throws on cores predating
    // array agent models (after the write); tolerate that and assert the
    // file contract in both worlds.
    let resolved: Awaited<ReturnType<typeof writeAgentToggle>> | undefined;
    try {
      resolved = await writeAgentToggle(root, 'construct', false);
    } catch {
      resolved = undefined;
    }
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { agents?: { construct?: unknown } };
    expect(raw.agents?.construct).toEqual({ enabled: false, model: ['opencode/a-model', 'opencode/b-model'] });
    if (resolved) {
      expect(resolved.agents.construct).toBe(false);
      expect(resolved.agentModels.construct).toBe('opencode/a-model');
    }
  });

  it('throws on a malformed config and leaves the file untouched', async () => {
    const root = tempRoot();
    const path = projectConfigPath(root);
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(path, '{invalid json', 'utf8');
    await expect(writeAgentToggle(root, 'scout', false)).rejects.toThrow();
    expect(readFileSync(path, 'utf8')).toBe('{invalid json');
  });
});
