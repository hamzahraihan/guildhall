/**
 * `/plan`, `/execute`, `/stop` and `/preset` command wiring (issue #5,
 * docs/spec.md section 8).
 * The command definitions only turn the invocation into the static core
 * prompt templates and prompt the same session with them; all follow-up
 * behavior happens in that agent turn through guild_graph/guild_report.
 * `/preset` is the exception: it is a local config switch, so it writes
 * the global guildhall.jsonc itself (the agent-state write path), toasts
 * the outcome, and prompts the session with the result - never throwing.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from '@opencode/plugin';
import {
  ConfigError,
  formatPresetJsonc,
  inspectPreset,
  parseJsonc,
  validatePresets,
  type GuildhallConfig,
  type PresetIssue,
  type PresetSource,
  type ResolvedPreset,
} from '../core/config.ts';
import { formatAgentChainView, formatConfigSidebarLines } from '../core/sidebar.ts';
import {
  COMMAND_HELP,
  CONFIG_KEY_HELP,
  ONBOARDING_HINT_LINE,
  formatHelpText,
  type HelpToolDescriptor,
} from '../core/help.ts';
import {
  buildStatusReport,
  formatStatusLines,
  type StatusPreset,
} from '../core/status.ts';
import { globalConfigPath } from './agentState.ts';
import { loadGuildhallConfig, readGuildhallConfigSources } from './config.ts';
import type { GuildStatusSnapshot, GuildNotifier, GuildToast } from './tools.ts';
import {
  executePrompt,
  executeUsageText,
  parseExecuteArgs,
  parsePlanArgs,
  planPrompt,
} from '../core/commands.ts';
import type { Injector, PromptDelivery } from './inject.ts';

export interface GuildCommandsOptions {
  /** Plans directory the named plans live under. */
  plansDir: string;
  /** Node cap handed to the /plan template (config caps.maxNodes). */
  maxNodes?: number;
  /**
   * Halts a run immediately (issue #9): interrupts its bound child sessions
   * and records `run_stopped`. Wired by the plugin to the adapter lifecycle.
   */
  stopRun?: (planName?: string) => Promise<string>;
  /**
   * Halts every Guildhall run immediately (`/stop-all`): interrupts their
   * bound child sessions and records `run_stopped` per newly stopped run.
   * Wired by the plugin like `stopRun`.
   */
  stopAllRuns?: () => Promise<string>;
  /**
   * The gated injection path (launch hook 2, issue #11). When present,
   * command templates are prompted through it in 'wait' mode; otherwise
   * the host session prompt is called directly.
   */
  inject?: Injector;
  /** Workspace root whose project guildhall.jsonc is read (global is written). */
  workspaceRoot?: string;
  /** Home directory for the global config persisted writes target. Defaults to `os.homedir()`. */
  homeDir?: string;
  /**
   * Preset names defined when the plugin loaded. `/preset` registers only
   * when at least one is defined (like `guild_task`, registration is
   * capability-gated): with no presets there is nothing to switch to, and
   * no command surface is spent on it. The command itself always reads
   * the live config, so presets added later still list and switch.
   */
  presets?: readonly string[];
  /**
   * Variant ids the host currently accepts, read per invocation from the
   * live model catalog (`/preset validate`). Absent (or returning
   * undefined) means the catalog is unavailable: only structural preset
   * issues are then reported, never a variant false positive.
   */
  supportedVariants?: () => readonly string[] | undefined;
  /**
   * Guarded toast sink for `/preset` outcomes (success and failure).
   * Every call is swallowed on throw/rejection: a toast can never break
   * the switch or the command.
   */
  notify?: GuildNotifier;
  /** Metadata-only descriptors of the tools this host registered, for `/help`. */
  tools?: readonly HelpToolDescriptor[];
  /**
   * True when no guildhall.jsonc existed before setup materialized the
   * global one: `/help` and `/status` then append the onboarding hint.
   */
  firstRun?: boolean;
  /**
   * Ledger-backed run and integration snapshot for `/status`, wired by the
   * plugin from existing state only (`statusSnapshot` in tools.ts). Absent
   * in a bare host: `/status` then reports the run as none and the
   * integrations as unknown rather than inventing values.
   */
  statusSnapshot?: () => GuildStatusSnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The registered name/description pair for one command, read from
 * COMMAND_HELP so the command surface and `/help` cannot drift. A missing
 * entry is a programming error, not a user-facing condition.
 */
function commandHelpFields(name: string): { name: string; description: string } {
  const entry = COMMAND_HELP.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`COMMAND_HELP has no entry for ${name}`);
  return { name: entry.name, description: entry.purpose };
}

/**
 * Guildhall version from the package manifest for `/status`. The CLI's copy
 * is not importable from the adapter (core/ stays host-free, cli/ is the
 * binary), so this reads the same manifest relative to the adapter module.
 */
export function guildhallVersion(): string {
  try {
    const path = fileURLToPath(new URL('../../package.json', import.meta.url));
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.length > 0 ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * The `/preset` grammar:
 * - `/preset` or `/preset list` -> list
 * - `/preset show <name>` -> show
 * - `/preset export <name>` -> export
 * - `/preset validate` -> validate
 * - anything else -> switch, using the first token as the preset name.
 * `show`/`export` without a name are not well-formed subcommands, so they
 * fall through to `switch`; the caller then switches only when a preset of
 * that name exists and otherwise reports the usual unknown-preset message.
 */
export type PresetCommand =
  | { readonly kind: 'list' }
  | { readonly kind: 'switch'; readonly name: string }
  | { readonly kind: 'show'; readonly name: string }
  | { readonly kind: 'export'; readonly name: string }
  | { readonly kind: 'validate' };

export function parsePresetCommand(text: string): PresetCommand {
  const [first = '', second] = text.trim().split(/\s+/).filter((token) => token.length > 0);
  if (first === '' || first === 'list') return { kind: 'list' };
  if (first === 'show' && second !== undefined) return { kind: 'show', name: second };
  if (first === 'export' && second !== undefined) return { kind: 'export', name: second };
  if (first === 'validate') return { kind: 'validate' };
  return { kind: 'switch', name: first };
}

/** How a preset source reads to a user: built-in, or a config file. */
export function presetSourceLabel(source: PresetSource): string {
  return source === 'user' ? 'file' : 'built-in';
}

/** Plain-text listing of the configured presets: active marker, source and description. */
export function formatPresetList(config: GuildhallConfig): string {
  if (config.presets.length === 0) {
    return [
      'Guildhall presets: none configured.',
      'Define a top-level "presets" map in guildhall.jsonc, then run `/preset <name>` to switch.',
    ].join('\n');
  }
  const metadata = config.presetMetadata ?? {};
  const rows = config.presets.map((name) => {
    const meta = metadata[name];
    const active = name === config.preset;
    const source = meta === undefined ? '' : ` [${presetSourceLabel(meta.source)}]`;
    const description = meta?.description?.trim();
    const suffix = description !== undefined && description.length > 0 ? ` - ${description}` : '';
    return `${active ? '*' : '-'} ${name}${active ? ' (active)' : ''}${source}${suffix}`;
  });
  const activeMeta = config.preset === undefined ? undefined : metadata[config.preset];
  const activeLine =
    config.preset === undefined
      ? 'No preset is active.'
      : `Active preset: ${config.preset} (${activeMeta === undefined ? 'unknown source' : presetSourceLabel(activeMeta.source)}).`;
  return [
    'Guildhall presets:',
    ...rows,
    activeLine,
    'Run /preset <name> to switch; /preset show <name>, validate or export <name> to inspect.',
  ].join('\n');
}

/**
 * `/preset show <name>`: the named preset's metadata and merged effective
 * config (the resolver's output for that preset), followed by a per-agent
 * model-chain view. The chain entries are the config's own
 * `agentModelChainDetails` - already resolved, never re-merged here.
 */
export function formatPresetShow(preset: ResolvedPreset): string {
  const { config } = preset;
  const lines: string[] = [
    `Preset ${JSON.stringify(preset.name)} [${presetSourceLabel(preset.source)}]` +
      (preset.description !== undefined ? ` - ${preset.description}` : ''),
  ];
  if (preset.chain.length > 1) lines.push(`extends: ${preset.chain.join(' -> ')}`);
  lines.push(...formatConfigSidebarLines(config));
  const tiers = Object.entries(config.tiers).filter(([, chain]) => chain.models.length > 0);
  if (tiers.length > 0) {
    lines.push(`tier models: ${tiers.map(([tier, chain]) => `${tier} ${chain.models.join(' -> ')}`).join(' · ')}`);
  }
  const pins = Object.entries(config.agentModels).sort(([a], [b]) => a.localeCompare(b));
  if (pins.length > 0) {
    lines.push(`agent pins: ${pins.map(([agent, model]) => `${agent} ${model}`).join(' · ')}`);
  }
  const chains = Object.entries(config.agentModelChainDetails ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (chains.length > 0) {
    lines.push('Agent model chains:');
    for (const [agent, entries] of chains) {
      const view = formatAgentChainView(
        agent,
        entries.map((entry) => ({
          id: entry.model,
          ...(entry.variant !== undefined ? { variant: entry.variant } : {}),
          origin: entry.origin,
        })),
      );
      lines.push(view.header);
      for (const row of view.rows) lines.push(`  ${row.line}`);
    }
  }
  return lines.join('\n');
}

/** `/preset validate`: the structured preset issues as readable lines. */
export function formatPresetValidation(
  issues: readonly PresetIssue[],
  supportedVariants?: number,
): string {
  if (issues.length === 0) {
    return (
      'Preset validation: no issues' +
      (supportedVariants !== undefined
        ? ` (checked against ${supportedVariants} host model variant(s)).`
        : ' (structural checks only; the host model catalog is unavailable).')
    );
  }
  return [
    `Preset validation found ${issues.length} issue(s)` +
      (supportedVariants !== undefined ? ` (checked against ${supportedVariants} host model variant(s))` : '') +
      ':',
    ...issues.map(
      (issue) =>
        `- ${issue.kind}${issue.path.length > 0 ? ` ${issue.path}` : ''}: ${issue.message}`,
    ),
  ].join('\n');
}

/**
 * Persist `preset: "<name>"` in the global guildhall.jsonc through the
 * same read-modify-write path as the sidebar agent toggles
 * (agentState.ts): only the top-level `preset` selector changes, every
 * other key survives, and a malformed file is never clobbered. The project
 * file is never written (it still overrides global on reads, so a project
 * `preset` selector shadows the written value). The name is validated
 * against the currently resolved presets first, then the re-resolved config
 * must report it active. Returns the effective config. Throws on unknown
 * names and malformed files; callers guard.
 */
export async function writePreset(
  workspaceRoot: string,
  name: string,
  options: { homeDir?: string } = {},
): Promise<GuildhallConfig> {
  const trimmed = name.trim();
  if (trimmed === '') throw new Error('preset name must be non-empty');
  const before = loadGuildhallConfig({
    workspaceRoot,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  }).config;
  if (!before.presets.includes(trimmed)) {
    throw new Error(
      `unknown preset ${JSON.stringify(trimmed)}` +
        (before.presets.length > 0
          ? `: configured presets are ${before.presets.join(', ')}`
          : ': no presets are configured'),
    );
  }
  const path = globalConfigPath(options.homeDir);
  let parsed: Record<string, unknown> = {};
  if (existsSync(path)) {
    parsed = parseJsonc(readFileSync(path, 'utf8'), path) as Record<string, unknown>;
    if (!isRecord(parsed)) {
      throw new ConfigError(path, ['top level must be a JSON object']);
    }
  }
  parsed['preset'] = trimmed;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  const { config } = await loadGuildhallConfig({
    workspaceRoot,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  });
  if (config.preset !== trimmed) {
    throw new Error(`preset ${JSON.stringify(trimmed)} did not resolve as active after writing ${path}`);
  }
  return config;
}

/** Register the `plan`, `execute`, `stop`, `stop-all` and (when presets are defined) `preset` commands with the host. */
export function installGuildCommands(
  context: Pick<Plugin.Context, 'command' | 'session'>,
  options: GuildCommandsOptions,
) {
  const { plansDir } = options;
  const prompt = async (sessionID: string, text: string, delivery: PromptDelivery): Promise<void> => {
    if (options.inject) {
      await options.inject(sessionID, text, delivery, 'wait');
    } else {
      await context.session.prompt({ sessionID, text, delivery });
    }
  };
  return context.command.transform((editor) => {
    editor.add({
      ...commandHelpFields('plan'),
      execute: async (invocation) => {
        const args = parsePlanArgs(invocation.prompt.text);
        const text = planPrompt(args, {
          plansDir,
          ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
        });
        await prompt(invocation.sessionID, text, invocation.delivery);
      },
    });
    editor.add({
      ...commandHelpFields('execute'),
      execute: async (invocation) => {
        const { name } = parseExecuteArgs(invocation.prompt.text);
        const text = name ? executePrompt(name, { plansDir }) : executeUsageText(plansDir);
        await prompt(invocation.sessionID, text, invocation.delivery);
      },
    });
    editor.add({
      ...commandHelpFields('stop'),
      execute: async (invocation) => {
        const { name } = parseExecuteArgs(invocation.prompt.text);
        const result = options.stopRun
          ? await options.stopRun(name ?? undefined)
          : 'Guildhall /stop is not wired in this host.';
        await prompt(
          invocation.sessionID,
          `${result} Tell the user the run is halted and will not advance further.`,
          invocation.delivery,
        );
      },
    });
    editor.add({
      ...commandHelpFields('stop-all'),
      execute: async (invocation) => {
        const result = options.stopAllRuns
          ? await options.stopAllRuns()
          : 'Guildhall /stop-all is not wired in this host.';
        await prompt(
          invocation.sessionID,
          `${result} Tell the user every run is halted and will not advance further.`,
          invocation.delivery,
        );
      },
    });
    if ((options.presets?.length ?? 0) > 0) {
      editor.add({
        ...commandHelpFields('preset'),
        execute: async (invocation) => {
          // Guarded by contract: the toast, the write and the prompt are
          // each swallowed on failure - /preset never throws into the host.
          const safeNotify = async (toast: GuildToast): Promise<void> => {
            try {
              await options.notify?.(toast);
            } catch {
              // A failing toast surface must never break the switch.
            }
          };
          const promptResult = async (text: string): Promise<void> => {
            try {
              await prompt(invocation.sessionID, text, invocation.delivery);
            } catch {
              // The toast already reported the outcome; stay silent.
            }
          };
          const fail = async (message: string, config?: GuildhallConfig): Promise<void> => {
            await safeNotify({
              title: 'Guildhall',
              message: `Preset switch failed: ${message}`,
              variant: 'error',
            });
            const listing = config !== undefined ? `\n${formatPresetList(config)}` : '';
            await promptResult(
              `Guildhall /preset failed: ${message}${listing}\nTell the user the preset did not change, and why.`,
            );
          };
          const workspaceRoot = options.workspaceRoot;
          if (workspaceRoot === undefined) {
            await fail('/preset is not wired to a workspace in this host.');
            return;
          }
          const loadOptions = {
            workspaceRoot,
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          };
          const command = parsePresetCommand(invocation.prompt.text);
          // `validate` runs on the raw sources so a structurally broken preset
          // map is reported as issues instead of failing the live-config load.
          if (command.kind === 'validate') {
            try {
              const supported = options.supportedVariants?.();
              const issues = validatePresets(
                readGuildhallConfigSources(loadOptions),
                supported !== undefined ? { supportedVariants: supported } : {},
              );
              await promptResult(
                `${formatPresetValidation(issues, supported?.length)}\nTell the user the validation result; do not change any preset.`,
              );
            } catch (error) {
              await fail(error instanceof Error ? error.message : String(error));
            }
            return;
          }
          let config: GuildhallConfig;
          try {
            config = loadGuildhallConfig(loadOptions).config;
          } catch (error) {
            await fail(error instanceof Error ? error.message : String(error));
            return;
          }
          if (command.kind === 'list') {
            await promptResult(
              `${formatPresetList(config)}\nTell the user which preset is active, its source, and what each preset is for.`,
            );
            return;
          }
          if (command.kind !== 'switch') {
            try {
              const inspected = inspectPreset(readGuildhallConfigSources(loadOptions), command.name);
              if (command.kind === 'show') {
                await promptResult(
                  `${formatPresetShow(inspected)}\nTell the user this is the merged effective config of preset "${command.name}", including each agent's ordered model chain.`,
                );
              } else {
                await promptResult(
                  `Preset ${JSON.stringify(inspected.name)} as JSONC:\n${formatPresetJsonc(inspected)}\nTell the user this snippet can be pasted into guildhall.jsonc.`,
                );
              }
            } catch (error) {
              await fail(error instanceof Error ? error.message : String(error), config);
            }
            return;
          }
          try {
            const switched = await writePreset(workspaceRoot, command.name, {
              ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
            });
            await safeNotify({
              title: 'Guildhall',
              message: `Preset switched to "${command.name}"`,
              variant: 'success',
            });
            await promptResult(
              `${formatPresetList(switched)}\nTell the user the active preset is now "${command.name}"; it applies live on the next config poll.`,
            );
          } catch (error) {
            await fail(error instanceof Error ? error.message : String(error), config);
          }
        },
      });
    }
    editor.add({
      ...commandHelpFields('help'),
      execute: async (invocation) => {
        const text = formatHelpText({
          commands: COMMAND_HELP,
          tools: options.tools ?? [],
          configKeys: CONFIG_KEY_HELP,
          ...(options.firstRun ? { firstRunHint: ONBOARDING_HINT_LINE } : {}),
        });
        await prompt(
          invocation.sessionID,
          `${text}\nTell the user which command, tool or config key fits their task.`,
          invocation.delivery,
        );
      },
    });
    editor.add({
      ...commandHelpFields('status'),
      execute: async (invocation) => {
        const snapshot = options.statusSnapshot?.();
        let configFiles: readonly string[] = [];
        let preset: StatusPreset | undefined;
        if (options.workspaceRoot !== undefined) {
          try {
            const loaded = loadGuildhallConfig({
              workspaceRoot: options.workspaceRoot,
              ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
            });
            configFiles = loaded.sources;
            const name = loaded.config.preset;
            if (name !== undefined) {
              const meta = loaded.config.presetMetadata?.[name];
              preset = { name, source: meta?.source ?? 'unknown' };
            }
          } catch {
            // A malformed config degrades the snapshot; /status never throws.
          }
        }
        const report = buildStatusReport({
          ...(snapshot?.run !== undefined ? { run: snapshot.run } : {}),
          ...(preset !== undefined ? { preset } : {}),
          configFiles,
          integrations: snapshot?.integrations ?? { sandbox: 'unknown', workspace: 'unknown', degraded: [] },
          version: guildhallVersion(),
          ...(options.firstRun ? { firstRun: true } : {}),
        });
        await prompt(
          invocation.sessionID,
          `${formatStatusLines(report).join('\n')}\nTell the user the active run, preset, config files, integration modes and version.`,
          invocation.delivery,
        );
      },
    });
  });
}
