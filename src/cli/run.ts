/**
 * The user-facing installer CLI (issue #19): `guildhall install` (default),
 * `doctor` and `uninstall`.
 *
 * A thin adapter: the host-config edit is planned by the pure core planner
 * (src/core/install-planner.ts), `guildhall.jsonc` is resolved and loaded by
 * the existing adapter config loader (src/adapter/config.ts) and created by
 * ensureGlobalConfigFile (src/adapter/agentState.ts). This module owns argv
 * dispatch, IO, output and exit codes only.
 *
 * Exit codes: 0 success, 1 could not complete (unsafe host config, invalid
 * guildhall config for doctor, write failure), 2 usage error.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureGlobalConfigFile, globalConfigPath } from '../adapter/agentState.ts';
import { loadGuildhallConfig } from '../adapter/config.ts';
import { GUILDHALL_PLUGIN_ENTRY, planInstall, type InstallScope } from '../core/install-planner.ts';
import type { StatusIntegrations } from '../core/status.ts';
import { parseArgs, UsageError, type CliOptions } from './args.ts';
import {
  evaluateDoctor,
  formatDoctorLines,
  type DoctorConfigInput,
  type DoctorRegistration,
} from './doctor.ts';
import {
  hostConfigCandidates,
  readHostConfig,
  removePluginEntry,
  resolveHostConfigPath,
  writeHostConfig,
} from './hostConfig.ts';

/** Everything the CLI touches from the outside world, injected for tests. */
export interface CliContext {
  /** Workspace root (the project scope target); usually process.cwd(). */
  readonly cwd: string;
  /** Home directory override. Defaults to `os.homedir()`, exactly like the plugin. */
  readonly homeDir?: string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  /** Host version probe for `doctor`; defaults to `opencode --version`. */
  readonly hostVersion?: () => string | undefined;
}

const HELP = `guildhall: install and manage the Guildhall OpenCode plugin.

Usage:
  guildhall [install] [options]       register the plugin (default command)
  guildhall doctor [options]         check host version, registration and config
  guildhall uninstall [options]      remove the plugin entry

Options:
  --yes            non-interactive (accepted; no command prompts)
  --dry-run        print what would change; write nothing
  --project        target the project OpenCode config instead of the global one
  --preset <name>  preset selector written when guildhall.jsonc is created (default: default)
  --purge          uninstall: also delete guildhall.jsonc
  --version        print the Guildhall version
  -h, --help       show this help

Exit codes: 0 success, 1 could not complete, 2 usage error.`;

/** The Guildhall version from the package manifest (source and dist layouts agree). */
export function packageVersion(): string {
  try {
    const path = fileURLToPath(new URL('../../package.json', import.meta.url));
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Run one command line and return its exit code. Never throws for bad input. */
export function runCli(argv: readonly string[], context: CliContext): number {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    context.stderr(error.message);
    context.stderr(`run "guildhall --help" for usage`);
    return 2;
  }
  if (options.help) {
    context.stdout(HELP);
    return 0;
  }
  if (options.version) {
    context.stdout(packageVersion());
    return 0;
  }
  if (options.command === 'doctor') return runDoctor(options, context);
  if (options.command === 'uninstall') return runUninstall(options, context);
  return runInstall(options, context);
}

function scopeOf(options: CliOptions): InstallScope {
  return options.project ? 'project' : 'global';
}

function runInstall(options: CliOptions, context: CliContext): number {
  const home = context.homeDir ?? homedir();
  const scope = scopeOf(options);
  const hostPath = resolveHostConfigPath(scope, home, context.cwd);
  const hostText = readHostConfig(hostPath) ?? '';
  const guildhallPath = globalConfigPath(home);
  const preset = options.preset ?? 'default';
  const plan = planInstall(hostText, scope, {
    guildhallConfigExists: existsSync(guildhallPath),
    source: basename(hostPath),
  });
  const dry = options.dryRun ? '[dry-run] ' : '';

  context.stdout(`guildhall install (${scope})`);
  if (plan.kind === 'manual') {
    context.stderr(`cannot edit ${hostPath} safely: ${plan.reason}`);
    context.stderr(`add this to your OpenCode config (${hostPath}):`);
    context.stderr(`  ${plan.snippet}`);
    return 1;
  }

  if (plan.kind === 'already-present') {
    context.stdout(`${hostPath}: plugin already registered`);
  } else {
    for (const change of plan.changes) context.stdout(`${dry}${hostPath}: ${change}`);
    if (options.dryRun) context.stdout(`[dry-run] would register ${GUILDHALL_PLUGIN_ENTRY}`);
    if (!options.dryRun) {
      try {
        writeHostConfig(hostPath, plan.text);
      } catch (error) {
        context.stderr(`could not write ${hostPath}: ${messageOf(error)}`);
        return 1;
      }
    }
  }

  if (plan.guildhallConfig === 'noop') {
    context.stdout(`${guildhallPath}: already exists (left unchanged)`);
    return 0;
  }
  context.stdout(`${dry}${guildhallPath}: create with ${JSON.stringify({ preset })}`);
  if (options.dryRun) return 0;
  const created = ensureGlobalConfigFile(home, preset);
  if (!created && !existsSync(guildhallPath)) {
    context.stderr(`could not create ${guildhallPath}`);
    return 1;
  }
  return 0;
}

function runUninstall(options: CliOptions, context: CliContext): number {
  const home = context.homeDir ?? homedir();
  const scope = scopeOf(options);
  const dry = options.dryRun ? '[dry-run] ' : '';
  context.stdout(`guildhall uninstall (${scope})`);

  let target: string | undefined;
  let edited: string | undefined;
  let manual: string | undefined;
  for (const path of hostConfigCandidates(scope, home, context.cwd)) {
    if (!existsSync(path)) continue;
    const result = removePluginEntry(readFileSync(path, 'utf8'));
    if (result.kind === 'removed') {
      target = path;
      edited = result.text;
      break;
    }
    if (result.kind === 'manual' && manual === undefined) manual = `${path}: ${result.reason}`;
  }

  if (target === undefined) {
    if (manual !== undefined) {
      context.stderr(`cannot edit ${manual}`);
      return 1;
    }
    context.stdout(`no Guildhall plugin entry found (${scope})`);
  } else {
    context.stdout(`${dry}${target}: remove ${GUILDHALL_PLUGIN_ENTRY}`);
    if (!options.dryRun) {
      try {
        writeHostConfig(target, edited!);
      } catch (error) {
        context.stderr(`could not write ${target}: ${messageOf(error)}`);
        return 1;
      }
    }
  }

  if (options.purge) {
    const guildhallPath = globalConfigPath(home);
    if (existsSync(guildhallPath)) {
      context.stdout(`${dry}${guildhallPath}: remove`);
      if (!options.dryRun) {
        try {
          rmSync(guildhallPath);
        } catch (error) {
          context.stderr(`could not remove ${guildhallPath}: ${messageOf(error)}`);
          return 1;
        }
      }
    } else {
      context.stdout(`${guildhallPath}: not present`);
    }
  }
  return 0;
}

/**
 * Probe-then-format wrapper: gather the host facts here, let the pure
 * evaluator (src/cli/doctor.ts) decide and format. Exit code is unchanged:
 * 0 only when the plugin is registered and the guildhall config is valid.
 */
function runDoctor(options: CliOptions, context: CliContext): number {
  const home = context.homeDir ?? homedir();
  const scope = scopeOf(options);
  const hostVersion = (context.hostVersion ?? probeHostVersion)();
  const registration = probeRegistration(scope, home, context.cwd);

  let config: DoctorConfigInput;
  let integrations: StatusIntegrations = { sandbox: 'unknown', workspace: 'unknown', degraded: [] };
  try {
    const loaded = loadGuildhallConfig({ workspaceRoot: context.cwd, homeDir: home });
    const presetName = loaded.config.preset;
    const preset =
      presetName === undefined
        ? undefined
        : {
            name: presetName,
            source: loaded.config.presetMetadata?.[presetName]?.source ?? 'built-in',
          };
    config = {
      kind: 'valid',
      sources: loaded.sources,
      warnings: loaded.warnings,
      ...(preset !== undefined ? { preset } : {}),
    };
    integrations = {
      sandbox: `${loaded.config.integrations.sandbox} (configured)`,
      workspace: `${loaded.config.integrations.workspace} (configured)`,
      degraded: [],
    };
  } catch (error) {
    config = {
      kind: 'invalid',
      message: messageOf(error),
      sources: existingGuildhallConfigFiles(home, context.cwd),
    };
  }

  const result = evaluateDoctor({
    hostVersion,
    registration,
    config,
    integrations,
    version: packageVersion(),
  });
  for (const line of formatDoctorLines(result)) context.stdout(line);
  return result.ok ? 0 : 1;
}

/** Registration state for `scope`: the first host config already listing the plugin. */
function probeRegistration(scope: InstallScope, home: string, cwd: string): DoctorRegistration {
  const candidates = hostConfigCandidates(scope, home, cwd);
  const existing = candidates.filter((path) => existsSync(path));
  let hostPath = existing[0] ?? candidates[0]!;
  let registered = false;
  let issue: string | undefined;
  for (const path of existing) {
    const text = readFileSync(path, 'utf8');
    const plan = planInstall(text, scope, { guildhallConfigExists: true, source: basename(path) });
    if (plan.kind === 'already-present') {
      registered = true;
      hostPath = path;
      break;
    }
    if (plan.kind === 'manual' && issue === undefined) issue = `${path}: ${plan.reason}`;
  }
  return { path: hostPath, registered, ...(issue !== undefined ? { issue } : {}) };
}

/** Existing guildhall.jsonc files (global first), for the status block when the config fails to load. */
function existingGuildhallConfigFiles(home: string, cwd: string): string[] {
  return [
    join(home, '.config', 'opencode', 'guildhall.jsonc'),
    join(cwd, '.opencode', 'guildhall.jsonc'),
  ].filter((path) => existsSync(path));
}

/** Best effort `opencode --version`; undefined when the host is not on PATH. */
function probeHostVersion(): string | undefined {
  try {
    const windows = process.platform === 'win32';
    const result = spawnSync(windows ? 'opencode --version' : 'opencode', windows ? [] : ['--version'], {
      encoding: 'utf8',
      timeout: 2000,
      shell: windows,
    });
    if (result.status !== 0 || typeof result.stdout !== 'string') return undefined;
    const line = result.stdout.trim().split('\n')[0]?.trim() ?? '';
    return line === '' ? undefined : line;
  } catch {
    return undefined;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
