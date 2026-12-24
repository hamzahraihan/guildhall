/**
 * Command template tests (issue #5): /plan and /execute prompt building,
 * argument parsing, and registration through a mock plugin context.
 */
import './fixture-home.ts';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import { parsePresetCommand } from '../src/adapter/commands.ts';
import { COMMAND_HELP, ONBOARDING_HINT_LINE } from '../src/core/help.ts';
import {
  executePrompt,
  executeUsageText,
  parseExecuteArgs,
  parsePlanArgs,
  planPrompt,
} from '../src/core/commands.ts';

const PLANS_DIR = join('root', '.guild', 'plans');

describe('command argument parsing', () => {
  it('parses /plan <name> <request>', () => {
    expect(parsePlanArgs('demo add alpha.txt')).toEqual({ name: 'demo', request: 'add alpha.txt' });
    expect(parsePlanArgs('demo')).toEqual({ name: 'demo', request: '' });
    expect(parsePlanArgs('  demo   spaced   out  ')).toEqual({ name: 'demo', request: 'spaced out' });
  });

  it('treats a non-slug first token as part of the request', () => {
    expect(parsePlanArgs('fix: the parser')).toEqual({ name: null, request: 'fix: the parser' });
    expect(parsePlanArgs('')).toEqual({ name: null, request: '' });
    expect(parsePlanArgs('../x steal')).toEqual({ name: null, request: '../x steal' });
  });

  it('parses /execute <name> and rejects unusable names', () => {
    expect(parseExecuteArgs('demo')).toEqual({ name: 'demo' });
    expect(parseExecuteArgs('demo extra words')).toEqual({ name: 'demo' });
    expect(parseExecuteArgs('')).toEqual({ name: null });
    expect(parseExecuteArgs('../escape')).toEqual({ name: null });
  });

  it('parses the /preset grammar, falling incomplete subcommands through to switch', () => {
    expect(parsePresetCommand('')).toEqual({ kind: 'list' });
    expect(parsePresetCommand('  list ')).toEqual({ kind: 'list' });
    expect(parsePresetCommand('cheap')).toEqual({ kind: 'switch', name: 'cheap' });
    expect(parsePresetCommand('show cheap')).toEqual({ kind: 'show', name: 'cheap' });
    expect(parsePresetCommand('export cheap')).toEqual({ kind: 'export', name: 'cheap' });
    expect(parsePresetCommand('validate')).toEqual({ kind: 'validate' });
    // No name: not a well-formed subcommand, so the switch path decides
    // (it switches only when such a preset exists, else reports unknown).
    expect(parsePresetCommand('show')).toEqual({ kind: 'switch', name: 'show' });
    expect(parsePresetCommand('export')).toEqual({ kind: 'switch', name: 'export' });
  });
});

describe('plan prompt', () => {
  const prompt = planPrompt({ name: 'demo', request: 'add alpha.txt' }, { plansDir: PLANS_DIR });

  it('targets the named plan file and carries the request', () => {
    expect(prompt).toContain(join(PLANS_DIR, 'demo.md'));
    expect(prompt).toContain('guild-graph');
    expect(prompt).toContain('add alpha.txt');
  });

  it('instructs the ** writes warning and the done-command review', () => {
    expect(prompt).toContain('default writes `**`');
    expect(prompt).toContain('serialize');
    expect(prompt).toContain('every done command for review');
  });

  it('paces the interview one question at a time with recommended options', () => {
    expect(prompt).toContain('one question at a time');
    expect(prompt).toContain('recommended option first');
    expect(prompt).toContain('hard approval gate');
    expect(prompt).toContain('use the question tool for selectable questions when it is available');
    expect(prompt).not.toContain('whole frontier in one round');
  });

  it('instructs validation and forbids executing', () => {
    expect(prompt).toContain('Validate before handing over');
    expect(prompt).toContain('no cycles');
    expect(prompt).toContain('Do not execute it');
    expect(prompt).toContain('/execute <name>');
    expect(prompt).toContain('at most 24 nodes');
  });

  it('leaves the name to the interview when none was given', () => {
    const unnamed = planPrompt({ name: null, request: 'thing' }, { plansDir: PLANS_DIR });
    expect(unnamed).toContain(join(PLANS_DIR, '<name>.md'));
    expect(unnamed).toContain('Agree the plan name');
  });
});

describe('execute prompt', () => {
  const prompt = executePrompt('demo', { plansDir: PLANS_DIR });

  it('loads the named plan and passes plan through the tools', () => {
    expect(prompt).toContain(join(PLANS_DIR, 'demo.md'));
    expect(prompt).toContain('plan: "demo"');
    expect(prompt).toContain('every node terminal');
  });

  it('relays parser issues verbatim instead of guessing', () => {
    expect(prompt).toContain('relay the parser issue list exactly as returned');
    expect(prompt).toContain('do not dump a stack trace');
  });

  it('usage text names the missing argument', () => {
    expect(executeUsageText(PLANS_DIR)).toContain('/execute <name>');
  });
});

interface CapturedCommand {
  name: string;
  description?: string;
  execute: (invocation: { sessionID: string; prompt: { text: string }; delivery: string }) => Promise<void>;
}

describe('command registration through the plugin', () => {
  async function setup(options: { projectConfig?: boolean; homeDir?: string } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-commands-'));
    if (options.projectConfig !== false) {
      mkdirSync(join(root, '.opencode'), { recursive: true });
      writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{ "integrations": { "sandbox": "off" } }', 'utf8');
    }
    const commands: CapturedCommand[] = [];
    const prompts: Array<{ sessionID: string; text: string; delivery?: string }> = [];
    const context = {
      app: { version: '2.4.3' },
      options: options.homeDir !== undefined ? { homeDir: options.homeDir } : {},
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: {
        transform: (callback: (editor: { add(command: CapturedCommand): void }) => void) => {
          callback({ add: (command) => commands.push(command) });
          return { dispose() {} };
        },
      },
      session: {
        hook: () => ({ dispose() {} }),
        prompt: async (input: { sessionID: string; text: string; delivery?: string }) => {
          prompts.push(input);
        },
      },
      tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
      shell: { hook: () => ({ dispose() {} }) },
    };
    await plugin.setup(context as never);
    return { root, commands, prompts };
  }

  it('registers plan, execute and quest commands', async () => {
    const { commands } = await setup();
    expect(commands.map((command) => command.name).sort()).toEqual([
      'execute',
      'help',
      'plan',
      'preset',
      'quest',
      'status',
      'stop',
      'stop-all',
    ]);
    for (const command of commands) expect(command.description).toBeTruthy();
  });

  it('registers every command from COMMAND_HELP with its purpose', async () => {
    const { commands } = await setup();
    for (const command of commands) {
      const entry = COMMAND_HELP.find((candidate) => candidate.name === command.name);
      expect(entry, command.name).toBeDefined();
      expect(entry!.purpose.length).toBeGreaterThan(0);
      expect(command.description).toBe(entry!.purpose);
    }
  });

  it('/plan prompts the session with the planning template', async () => {
    const { root, commands, prompts } = await setup();
    const plan = commands.find((command) => command.name === 'plan')!;
    await plan.execute({ sessionID: 's-plan', prompt: { text: 'demo add alpha.txt' }, delivery: 'queue' });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.sessionID).toBe('s-plan');
    expect(prompts[0]!.delivery).toBe('queue');
    expect(prompts[0]!.text).toContain(join(root, '.guild', 'plans', 'demo.md'));
    expect(prompts[0]!.text).toContain('add alpha.txt');
  });

  it('/execute prompts with the named plan and usage when unnamed', async () => {
    const { root, commands, prompts } = await setup();
    const execute = commands.find((command) => command.name === 'execute')!;
    await execute.execute({ sessionID: 's-exec', prompt: { text: 'demo' }, delivery: 'steer' });
    expect(prompts[0]!.text).toContain(join(root, '.guild', 'plans', 'demo.md'));
    expect(prompts[0]!.text).toContain('plan: "demo"');

    await execute.execute({ sessionID: 's-exec', prompt: { text: '' }, delivery: 'steer' });
    expect(prompts[1]!.text).toContain('needs a plan name');
  });

  it('/quest prompts with the quest template, and not twice when already expanded', async () => {
    const { root, commands, prompts } = await setup();
    const quest = commands.find((command) => command.name === 'quest')!;
    await quest.execute({ sessionID: 's-quest', prompt: { text: 'add alpha.txt' }, delivery: 'steer' });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.sessionID).toBe('s-quest');
    expect(prompts[0]!.delivery).toBe('steer');
    expect(prompts[0]!.text).toContain('Quest (cue "quest")');
    expect(prompts[0]!.text).toContain(join(root, '.guild', 'plans', 'current.md'));
    expect(prompts[0]!.text.endsWith('add alpha.txt')).toBe(true);

    // The cue hook already rewrote this prompt; the command must not re-inject.
    await quest.execute({ sessionID: 's-quest', prompt: { text: 'Quest (cue "quest"): ...' }, delivery: 'steer' });
    expect(prompts).toHaveLength(1);
  });

  it('/help renders the command registry, registered tools and config keys', async () => {
    const { commands, prompts } = await setup();
    const help = commands.find((command) => command.name === 'help')!;
    await help.execute({ sessionID: 's-help', prompt: { text: '' }, delivery: 'queue' });
    const text = prompts[0]!.text;
    expect(text).toContain('Guildhall help');
    expect(text).toContain('/plan - ');
    expect(text).toContain('/status - ');
    // Tools are the ones this host registered: no spawner here, so no guild_task.
    expect(text).toContain('guild_graph - ');
    expect(text).toContain('guild_report - ');
    expect(text).not.toContain('guild_task - ');
    expect(text).toContain('Config keys:');
    expect(text).toContain('cue - ');
    // A config file existed before setup, so no onboarding hint.
    expect(text).not.toContain(ONBOARDING_HINT_LINE);
  });

  it('/status prints the run, preset, config files, integrations and version snapshot', async () => {
    const { root, commands, prompts } = await setup();
    const status = commands.find((command) => command.name === 'status')!;
    await status.execute({ sessionID: 's-status', prompt: { text: '' }, delivery: 'queue' });
    const text = prompts[0]!.text;
    expect(text).toContain('Run: none');
    expect(text).toContain('Preset: default (built-in)');
    expect(text).toContain('Config files: ');
    expect(text).toContain(join(root, '.opencode', 'guildhall.jsonc'));
    expect(text).toContain('Integrations: sandbox=none, workspace=shared; degraded: no_sandbox, no_workspace_isolation');
    expect(text).toMatch(/Version: \d+\.\d+\.\d+/);
    expect(text).not.toContain(ONBOARDING_HINT_LINE);
  });

  it('/help and /status show the onboarding hint only when no config file existed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'guildhall-commands-home-'));
    const { commands, prompts } = await setup({ projectConfig: false, homeDir: home });
    const help = commands.find((command) => command.name === 'help')!;
    const status = commands.find((command) => command.name === 'status')!;
    await help.execute({ sessionID: 's-first-help', prompt: { text: '' }, delivery: 'queue' });
    await status.execute({ sessionID: 's-first-status', prompt: { text: '' }, delivery: 'queue' });
    expect(prompts[0]!.text).toContain(ONBOARDING_HINT_LINE);
    expect(prompts[1]!.text).toContain(ONBOARDING_HINT_LINE);
  }, 30_000);
});
