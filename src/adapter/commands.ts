/**
 * `/plan` and `/execute` command wiring (issue #5, docs/spec.md section 8).
 * The command definitions only turn the invocation into the static core
 * prompt templates and prompt the same session with them; all follow-up
 * behavior happens in that agent turn through guild_graph/guild_report.
 */
import type { Plugin } from '@opencode/plugin';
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
   * The gated injection path (launch hook 2, issue #11). When present,
   * command templates are prompted through it in 'wait' mode; otherwise
   * the host session prompt is called directly.
   */
  inject?: Injector;
}

/** Register the `plan` and `execute` commands with the host. */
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
  });
}
