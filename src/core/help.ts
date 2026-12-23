/**
 * Help and onboarding text shared by `/help`, `/status` and the CLI doctor
 * (pure data and formatting: no fs, no host imports). Tool descriptions are
 * never duplicated here; the adapter passes its live tool descriptors in.
 */

export interface CommandHelpEntry {
  readonly name: string;
  readonly purpose: string;
}

export interface ConfigKeyHelpEntry {
  readonly key: string;
  readonly purpose: string;
}

export interface HelpToolDescriptor {
  readonly name: string;
  readonly description: string;
}

export interface FormatHelpTextOptions {
  readonly commands: readonly CommandHelpEntry[];
  readonly tools: readonly HelpToolDescriptor[];
  readonly configKeys?: readonly ConfigKeyHelpEntry[];
  readonly firstRunHint?: string;
}

/** Shown to first-run users by /help and /status. */
export const ONBOARDING_HINT_LINE =
  'New to Guildhall? Run /plan <name> <request> to plan work, /execute <name> to run it, or /help to see commands, tools and config keys.';

/** Every slash command Guildhall registers, in display order. */
export const COMMAND_HELP: readonly CommandHelpEntry[] = [
  {
    name: 'plan',
    purpose: 'Interview and write a validated Guildhall plan (.guild/plans/<name>.md); does not execute it.',
  },
  {
    name: 'execute',
    purpose: 'Execute a Guildhall plan by name (.guild/plans/<name>.md) until every node is terminal.',
  },
  {
    name: 'stop',
    purpose:
      'Halt a Guildhall run immediately: interrupt its child sessions and cancel remaining nodes. With a plan name, stops that run; otherwise the configured run.',
  },
  {
    name: 'stop-all',
    purpose: 'Halts every Guildhall run immediately, interrupting child sessions and cancelling remaining nodes.',
  },
  {
    name: 'preset',
    purpose:
      'Guildhall presets: list (default), switch with /preset <name>, or inspect with show <name>, validate or export <name>.',
  },
  {
    name: 'quest',
    purpose: 'Run one request end to end as a Guildhall quest (scout, plan, execute, verify).',
  },
  {
    name: 'help',
    purpose: 'Show this help: commands, tools and config keys.',
  },
  {
    name: 'status',
    purpose: 'Show one snapshot: active run, preset, config files, integrations and version.',
  },
];

/**
 * One-line purposes for every top-level config key plus the preset-entry
 * extras (`description`, `extends`). Where guildhall.schema.json carries a
 * description for a key, the purpose matches it verbatim.
 */
export const CONFIG_KEY_HELP: readonly ConfigKeyHelpEntry[] = [
  {
    key: 'tiers',
    purpose: 'Ordered model fallback chains per tier: fast, standard and deep.',
  },
  {
    key: 'shell',
    purpose: 'Declared shell for done commands.',
  },
  {
    key: 'cue',
    purpose: 'Single word (no whitespace) that starts a quest when a prompt begins with it.',
  },
  {
    key: 'notifications',
    purpose: 'Lifecycle toasts (run finished/failed/stopped, review pending). Defaults on.',
  },
  {
    key: 'caps',
    purpose: 'Run limits: maxNodes, maxAttempts and maxTokens.',
  },
  {
    key: 'doneAllowlist',
    purpose:
      'Plain-invocation patterns done commands must match (last "*" token matches any remaining tokens).',
  },
  {
    key: 'envPassthrough',
    purpose:
      "Extra environment variable names passed through to done commands beyond Guildhall's curated allowlist. Secret-named and loader/code-exec hook variables are hard-denied even when listed here. Defaults to [].",
  },
  {
    key: 'agents',
    purpose:
      'Built-in agent toggles (boolean or object form) plus custom agent definitions under any non-built-in id matching the pattern.',
  },
  {
    key: 'skills',
    purpose:
      'Per-agent skill grants (skill names each agent may load); an empty array grants none. Agents not listed here (artificer, chronicler) take no grants.',
  },
  {
    key: 'paths',
    purpose: 'Directory paths for plans and runs: plansDir and runsDir.',
  },
  {
    key: 'ledger',
    purpose: 'Ledger settings: snapshotEvery controls how often the live log snapshots.',
  },
  {
    key: 'trust',
    purpose:
      "Opt-in trust gate (backlog #3): withhold a node's brief when its bucket's gate-proven one-shot rate is strictly below minOneShotRate at >= minSamples settlements. Absent (or minOneShotRate 0) = gate off, report-only behavior unchanged.",
  },
  {
    key: 'integrations',
    purpose:
      'Optional providers: sandbox (auto, on, off, or agentbox) and workspace (auto, off, or antakarsa).',
  },
  {
    key: 'triggers',
    purpose:
      'External-trigger intake: signed envelope files dropped into .guild/triggers/inbox/ may start a quest run. Disabled by default; the HMAC secret is read from the env var named by tokenEnv (never from this file). Setup-bound: enabling takes a plugin reload.',
  },
  {
    key: 'preset',
    purpose: 'Name of the active preset from the "presets" map.',
  },
  {
    key: 'presets',
    purpose: 'Named partial configs; the active preset overlays the base config.',
  },
  {
    key: 'description',
    purpose:
      'Optional human-readable summary, shown in preset listings. Metadata only: never part of the effective config.',
  },
  {
    key: 'extends',
    purpose: 'Name of another preset to inherit from (root first, this entry last).',
  },
];

/** Render the /help body from the shared registries and the adapter's live tools. */
export function formatHelpText(options: FormatHelpTextOptions): string {
  const lines: string[] = ['Guildhall help', '', 'Commands:'];
  if (options.commands.length === 0) {
    lines.push('  (none)');
  } else {
    for (const command of options.commands) {
      lines.push(`  /${command.name} - ${command.purpose}`);
    }
  }
  lines.push('', 'Tools:');
  if (options.tools.length === 0) {
    lines.push('  (none)');
  } else {
    for (const tool of options.tools) {
      lines.push(`  ${tool.name} - ${tool.description}`);
    }
  }
  if (options.configKeys !== undefined && options.configKeys.length > 0) {
    lines.push('', 'Config keys:');
    for (const entry of options.configKeys) {
      lines.push(`  ${entry.key} - ${entry.purpose}`);
    }
  }
  if (options.firstRunHint !== undefined && options.firstRunHint.length > 0) {
    lines.push('', options.firstRunHint);
  }
  return lines.join('\n');
}
