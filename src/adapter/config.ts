/**
 * Config file discovery for the adapter (docs/spec.md section 9):
 * project `.opencode/guildhall.jsonc` overrides the global
 * `~/.config/opencode/guildhall.jsonc`, which overrides built-in defaults.
 * Parsing, validation and merging live in core/config.ts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveGuildhallConfig, type ConfigSource, type GuildhallConfig } from '../core/config.ts';

export interface LoadGuildhallConfigOptions {
  /** Workspace root; the project config is `<root>/.opencode/guildhall.jsonc`. */
  workspaceRoot: string;
  /** Home directory for the global config. Defaults to `os.homedir()`. */
  homeDir?: string;
  /** Explicit project config path (tests). */
  projectConfigPath?: string;
  /** Explicit global config path (tests). */
  globalConfigPath?: string;
}

export interface LoadedGuildhallConfig {
  readonly config: GuildhallConfig;
  readonly warnings: readonly string[];
  /** Config files that were found and read, global first. */
  readonly sources: readonly string[];
}

export function loadGuildhallConfig(options: LoadGuildhallConfigOptions): LoadedGuildhallConfig {
  const home = options.homeDir ?? homedir();
  const globalPath = options.globalConfigPath ?? join(home, '.config', 'opencode', 'guildhall.jsonc');
  const projectPath = options.projectConfigPath ?? join(options.workspaceRoot, '.opencode', 'guildhall.jsonc');
  const sources: ConfigSource[] = [];
  for (const path of [globalPath, projectPath]) {
    if (existsSync(path)) sources.push({ source: path, text: readFileSync(path, 'utf8') });
  }
  const { config, warnings } = resolveGuildhallConfig(sources);
  return { config, warnings, sources: sources.map((source) => source.source) };
}
