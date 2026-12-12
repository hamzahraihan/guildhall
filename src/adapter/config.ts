/**
 * Config file discovery for the adapter (docs/spec.md section 9):
 * project `.opencode/guildhall.jsonc` overrides the global
 * `~/.config/opencode/guildhall.jsonc`, which overrides built-in defaults.
 * Parsing, validation and merging live in core/config.ts.
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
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

/**
 * Transparent result cache for the 2-second config polls: every call stats
 * both candidate files and reuses the parsed+validated result only while
 * the fingerprint (below) is unchanged, so an unchanged file is not re-read,
 * JSONC-stripped or re-validated every tick. A failed read/parse throws
 * before anything is stored, so it is retried on the next call and never
 * served as a cached success. Callers treat the returned config as
 * read-only (its fields are `readonly`), so sharing it is safe.
 */
interface FileFingerprint {
  readonly mtimeMs: number;
  readonly size: number;
}

interface ConfigCacheEntry {
  readonly fingerprint: string;
  readonly config: GuildhallConfig;
  readonly warnings: readonly string[];
}

/** Keyed by `resolve(globalPath) + resolve(projectPath)`; bounded so a long-lived host serving many workspaces cannot grow it without limit. */
const configCache = new Map<string, ConfigCacheEntry>();
const MAX_CACHED_CONFIGS = 32;

/** Stat a candidate file, or `null` when it does not exist (the old `existsSync` miss case). */
function statOrNull(path: string): FileFingerprint | null {
  try {
    const stat = statSync(path);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

export function loadGuildhallConfig(options: LoadGuildhallConfigOptions): LoadedGuildhallConfig {
  const home = options.homeDir ?? homedir();
  const globalPath = options.globalConfigPath ?? join(home, '.config', 'opencode', 'guildhall.jsonc');
  const projectPath = options.projectConfigPath ?? join(options.workspaceRoot, '.opencode', 'guildhall.jsonc');
  const candidates = [
    { path: globalPath, stat: statOrNull(globalPath) },
    { path: projectPath, stat: statOrNull(projectPath) },
  ];
  // A file appearing or disappearing flips its entry between a fingerprint
  // and `null`, so it always misses the cache and is re-read.
  const fingerprint = JSON.stringify(candidates.map((candidate) => candidate.stat));
  const cacheKey = `${resolve(globalPath)}\0${resolve(projectPath)}`;
  const cached = configCache.get(cacheKey);
  if (cached !== undefined && cached.fingerprint === fingerprint) {
    return {
      config: cached.config,
      warnings: cached.warnings,
      sources: candidates.flatMap((candidate) => (candidate.stat === null ? [] : [candidate.path])),
    };
  }
  const sources: ConfigSource[] = [];
  for (const { path, stat } of candidates) {
    if (stat !== null) sources.push({ source: path, text: readFileSync(path, 'utf8') });
  }
  const { config, warnings } = resolveGuildhallConfig(sources);
  configCache.set(cacheKey, { fingerprint, config, warnings });
  while (configCache.size > MAX_CACHED_CONFIGS) {
    const oldest = configCache.keys().next().value;
    if (oldest === undefined) break;
    configCache.delete(oldest);
  }
  return { config, warnings, sources: sources.map((source) => source.source) };
}
