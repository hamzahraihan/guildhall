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
import type { Plugin } from '@opencode/plugin';
import { ConfigError, parseJsonc, type GuildhallConfig } from '../core/config.ts';
import { globalConfigPath } from './agentState.ts';
import { loadGuildhallConfig } from './config.ts';
import type { GuildNotifier, GuildToast } from './tools.ts';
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
   * Guarded toast sink for `/preset` outcomes (success and failure).
   * Every call is swallowed on throw/rejection: a toast can never break
   * the switch or the command.
   */
  notify?: GuildNotifier;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse the `/preset` argument: the first token is the preset name to
 * switch to; no argument (or the explicit `list`) lists instead.
 */
export function presetCommandArg(text: string): string | null {
  const [first = ''] = text.trim().split(/\s+/);
  return first === '' || first === 'list' ? null : first;
}

/** Plain-text listing of the configured presets, the active one marked. */
export function formatPresetList(config: GuildhallConfig): string {
  if (config.presets.length === 0) {
    return [
      'Guildhall presets: none configured.',
      'Define a top-level "presets" map in guildhall.jsonc, then run `/preset <name>` to switch.',
    ].join('\n');
  }
  return [
    'Guildhall presets:',
    ...config.presets.map((name) => (name === config.preset ? `* ${name} (active)` : `- ${name}`)),
    'Run /preset <name> to switch; the change applies live on the next config poll (about 2s).',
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
      name: 'plan',
      description: 'Interview and write a validated Guildhall plan (.guild/plans/<name>.md); does not execute it.',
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
      name: 'execute',
      description: 'Execute a Guildhall plan by name (.guild/plans/<name>.md) until every node is terminal.',
      execute: async (invocation) => {
        const { name } = parseExecuteArgs(invocation.prompt.text);
        const text = name ? executePrompt(name, { plansDir }) : executeUsageText(plansDir);
        await prompt(invocation.sessionID, text, invocation.delivery);
      },
    });
    editor.add({
      name: 'stop',
      description: 'Halt a Guildhall run immediately: interrupt its child sessions and cancel remaining nodes. With a plan name, stops that run; otherwise the configured run.',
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
      name: 'stop-all',
      description: 'Halts every Guildhall run immediately, interrupting child sessions and cancelling remaining nodes.',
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
        name: 'preset',
        description: 'List configured Guildhall presets, or switch the active one with /preset <name> (applies live).',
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
          let config: GuildhallConfig;
          try {
            config = loadGuildhallConfig({
              workspaceRoot,
              ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
            }).config;
          } catch (error) {
            await fail(error instanceof Error ? error.message : String(error));
            return;
          }
          const name = presetCommandArg(invocation.prompt.text);
          if (name === null) {
            await promptResult(
              `${formatPresetList(config)}\nTell the user which preset is active.`,
            );
            return;
          }
          try {
            const switched = await writePreset(workspaceRoot, name, {
              ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
            });
            await safeNotify({
              title: 'Guildhall',
              message: `Preset switched to "${name}"`,
              variant: 'success',
            });
            await promptResult(
              `${formatPresetList(switched)}\nTell the user the active preset is now "${name}"; it applies live on the next config poll.`,
            );
          } catch (error) {
            await fail(error instanceof Error ? error.message : String(error), config);
          }
        },
      });
    }
  });
}
