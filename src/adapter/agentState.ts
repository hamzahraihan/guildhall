/**
 * Agent toggle persistence (sidebar agent opt-in/out): the TUI writes the
 * global `~/.config/opencode/guildhall.jsonc`; the server-side pluginsetup
 * polls that file and re-applies agent registration live. This module is the
 * write half — read-modify-write of `agents.<id>` only, everything else
 * preserved. The project `.opencode/guildhall.jsonc` is only ever read
 * (it overrides global), never written.
 *
 * Honest limits: the file is rewritten from the parsed value, so JSONC
 * comments and formatting in it are lost on the first toggle (key order is
 * preserved by JSON.parse). A malformed file is never clobbered — the error
 * propagates and the TUI surfaces it. Unknown top-level keys survive the
 * round-trip untouched.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ConfigError, parseJsonc, type GuildhallConfig } from '../core/config.ts';
import { loadGuildhallConfig } from './config.ts';
import type { GUILD_AGENTS } from './agents.ts';

/** Agents the sidebar can toggle (every registered Guildhall agent). */
export type AgentToggleId = keyof typeof GUILD_AGENTS;

export function projectConfigPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.opencode', 'guildhall.jsonc');
}

/** Global config path persisted writes target: `<home>/.config/opencode/guildhall.jsonc`. */
export function globalConfigPath(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.config', 'opencode', 'guildhall.jsonc');
}

/** Content of a materialized global config: just the preset selector. */
function globalConfigContent(preset: string): string {
  return `{\n  "preset": ${JSON.stringify(preset)}\n}\n`;
}

/**
 * Best effort: materialize the global `guildhall.jsonc` at plugin setup (or
 * from `guildhall install`) when it is missing, containing exactly the preset
 * selector (`{"preset": "<preset>"}`, default `default`). The built-in
 * `default` preset is already auto-active, so resolution is unchanged; the
 * file only makes the selector discoverable and editable. An existing file is
 * never read or overwritten (the `wx` open makes a concurrent creator win
 * instead of clobbering).
 *
 * Returns true only when this call created the file. Never throws: a
 * read-only home, a permission error or an unusable parent path is reported
 * once on `console.warn` (naming the path) and setup continues with defaults.
 */
export function ensureGlobalConfigFile(homeDir?: string, preset = 'default'): boolean {
  const path = globalConfigPath(homeDir);
  if (existsSync(path)) return false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, globalConfigContent(preset), { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 'EEXIST') return false;
    console.warn(`[guildhall] could not create ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Set `agents.<id>` in the global config and return the re-resolved config
 * (project over global over defaults). Creates the file/directory when
 * absent. The project file is never written. Throws ConfigError (from
 * parseJsonc) on malformed JSON, and a plain Error when the top level or
 * `agents` is not an object — the file is left untouched in both cases.
 */
export async function writeAgentToggle(
  workspaceRoot: string,
  id: AgentToggleId,
  enabled: boolean,
  options: { homeDir?: string } = {},
): Promise<GuildhallConfig> {
  const path = globalConfigPath(options.homeDir);
  let parsed: Record<string, unknown> = {};
  if (existsSync(path)) {
    parsed = parseJsonc(readFileSync(path, 'utf8'), path) as Record<string, unknown>;
    if (!isRecord(parsed)) {
      throw new ConfigError(path, ['top level must be a JSON object']);
    }
  }
  const agents = isRecord(parsed['agents']) ? { ...parsed['agents'] } : {};
  const existing = agents[id];
  // Preserve the {enabled, model} object form (and any model pin in it);
  // a boolean entry is replaced wholesale, matching config resolution.
  agents[id] = isRecord(existing) ? { ...existing, enabled } : enabled;
  parsed['agents'] = agents;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  const { config } = await loadGuildhallConfig({
    workspaceRoot,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  });
  return config;
}
