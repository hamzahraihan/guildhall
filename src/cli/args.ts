/**
 * Argument parsing for the user-facing installer CLI (issue #19).
 *
 * Hand-rolled like the developer simulator (src/sim/cli.ts): the surface is
 * small, so a parser dependency would outweigh the code it saves.
 */

/** Subcommands the CLI understands; `install` is the default. */
const COMMANDS = ['install', 'doctor', 'uninstall'] as const;

export type Command = (typeof COMMANDS)[number];

export interface CliOptions {
  readonly command: Command;
  /** Non-interactive mode. Accepted for scripts; no command prompts. */
  readonly yes: boolean;
  /** Print what would change and write nothing. */
  readonly dryRun: boolean;
  /** Target the project OpenCode config instead of the global one. */
  readonly project: boolean;
  /** `uninstall`: also delete `guildhall.jsonc`. */
  readonly purge: boolean;
  /** `install`: preset selector written when `guildhall.jsonc` is created. */
  readonly preset?: string;
  /** Print the package version and exit. */
  readonly version: boolean;
  /** Print usage and exit. */
  readonly help: boolean;
}

/** A malformed command line: reported with the usage text, exit code 2. */
export class UsageError extends Error {}

function isCommand(value: string): value is Command {
  return (COMMANDS as readonly string[]).includes(value);
}

/**
 * Parse `argv` (without the node/script prefix). Throws `UsageError` for an
 * unknown flag, a missing `--preset` value, an unknown command or a second
 * positional argument.
 */
export function parseArgs(argv: readonly string[]): CliOptions {
  let command: Command | undefined;
  let preset: string | undefined;
  let yes = false;
  let dryRun = false;
  let project = false;
  let purge = false;
  let version = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--preset') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--preset requires a preset name');
      preset = value;
      i++;
    } else if (arg === '--yes') {
      yes = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--project') {
      project = true;
    } else if (arg === '--purge') {
      purge = true;
    } else if (arg === '--version') {
      version = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg.startsWith('-')) {
      throw new UsageError(`unknown flag ${arg}`);
    } else if (command !== undefined) {
      throw new UsageError(`unexpected argument ${JSON.stringify(arg)}`);
    } else if (isCommand(arg)) {
      command = arg;
    } else {
      throw new UsageError(`unknown command ${JSON.stringify(arg)}`);
    }
  }

  return {
    command: command ?? 'install',
    yes,
    dryRun,
    project,
    purge,
    version,
    help,
    ...(preset !== undefined ? { preset } : {}),
  };
}
