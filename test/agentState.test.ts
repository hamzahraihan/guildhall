/**
 * Agent toggle persistence (src/adapter/agentState.ts): read-modify-write of
 * the global guildhall.jsonc agents toggles. Comments/formatting are lost
 * on rewrite (documented tradeoff); malformed files are left untouched; the
 * project file is never written.
 */
import './fixture-home.ts';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ensureGlobalConfigFile,
  globalConfigPath,
  projectConfigPath,
  writeAgentToggle,
} from '../src/adapter/agentState.ts';

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'guildhall-agentstate-'));
}

describe('writeAgentToggle', () => {
  it('creates the global config with just the toggle when absent', async () => {
    const root = tempRoot();
    const home = join(root, 'home');
    // Journeyman has no entry in the built-in `default` preset, so the toggle
    // resolves as written (a mapped agent would be re-enabled by its preset
    // model entry when the file has no `default` override).
    const config = await writeAgentToggle(root, 'journeyman', false, { homeDir: home });
    expect(config.agents.journeyman).toBe(false);
    expect(config.agents.scout).toBe(true);
    const path = globalConfigPath(home);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ agents: { journeyman: false } });
    expect(existsSync(projectConfigPath(root))).toBe(false);
  });

  it('preserves other config keys when flipping a toggle', async () => {
    const root = tempRoot();
    const home = join(root, 'home');
    const path = globalConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{ "cue": "gq", "agents": { "scout": false } }', 'utf8');
    const config = await writeAgentToggle(root, 'scout', true, { homeDir: home });
    expect(config.cue).toBe('gq');
    expect(config.agents.scout).toBe(true);
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { cue?: string; agents?: unknown };
    expect(raw.cue).toBe('gq');
    expect(raw.agents).toEqual({ scout: true });
    expect(existsSync(projectConfigPath(root))).toBe(false);
  });

  it('preserves a model pin when flipping enabled in object form', async () => {
    const root = tempRoot();
    const home = join(root, 'home');
    const path = globalConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    // `"default": {}` neutralizes the auto-active built-in preset so the pin
    // under test is the effective construct model.
    writeFileSync(
      path,
      '{ "presets": { "default": {} }, "agents": { "construct": { "enabled": true, "model": "opencode/big-pickle" } } }',
      'utf8',
    );
    const config = await writeAgentToggle(root, 'construct', false, { homeDir: home });
    expect(config.agents.construct).toBe(false);
    expect(config.agentModels.construct).toBe('opencode/big-pickle');
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { agents?: { construct?: unknown } };
    expect(raw.agents?.construct).toEqual({ enabled: false, model: 'opencode/big-pickle' });
  });

  it('preserves an array model when flipping enabled in object form', async () => {
    const root = tempRoot();
    const home = join(root, 'home');
    const path = globalConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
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
      resolved = await writeAgentToggle(root, 'construct', false, { homeDir: home });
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
    const home = join(root, 'home');
    const path = globalConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{invalid json', 'utf8');
    await expect(writeAgentToggle(root, 'scout', false, { homeDir: home })).rejects.toThrow();
    expect(readFileSync(path, 'utf8')).toBe('{invalid json');
    expect(existsSync(projectConfigPath(root))).toBe(false);
  });

  it('never writes an existing project config and keeps project-over-global reads', async () => {
    const root = tempRoot();
    const home = join(root, 'home');
    const projectPath = projectConfigPath(root);
    mkdirSync(dirname(projectPath), { recursive: true });
    const projectText =
      '{\n  // project comment survives because the file is never rewritten\n  "presets": { "default": {} },\n  "agents": { "journeyman": false }\n}\n';
    writeFileSync(projectPath, projectText, 'utf8');
    const config = await writeAgentToggle(root, 'journeyman', true, { homeDir: home });
    // The global file received the toggle...
    expect(JSON.parse(readFileSync(globalConfigPath(home), 'utf8'))).toEqual({
      agents: { journeyman: true },
    });
    // ...the project file is byte-identical...
    expect(readFileSync(projectPath, 'utf8')).toBe(projectText);
    // ...and project still overrides global on reads.
    expect(config.agents.journeyman).toBe(false);
  });
});

describe('ensureGlobalConfigFile', () => {
  it('creates the global config with the default preset selector, nested dirs included', () => {
    const home = join(tempRoot(), 'nested', 'home');
    expect(ensureGlobalConfigFile(home)).toBe(true);
    expect(readFileSync(globalConfigPath(home), 'utf8')).toBe('{\n  "preset": "default"\n}\n');
  });

  it('never overwrites an existing file and reports no creation', () => {
    const home = join(tempRoot(), 'home');
    const path = globalConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const edited = '{ "preset": "cheap" }\n';
    writeFileSync(path, edited, 'utf8');
    expect(ensureGlobalConfigFile(home)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(edited);
  });

  it('never throws when the path cannot be created', () => {
    const home = join(tempRoot(), 'home');
    mkdirSync(home, { recursive: true });
    // `.config` is a file, so the opencode dir (and the config under it) cannot exist.
    writeFileSync(join(home, '.config'), 'not a directory', 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(ensureGlobalConfigFile(home)).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(globalConfigPath(home)));
    } finally {
      warn.mockRestore();
    }
  });
});
