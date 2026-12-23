/**
 * Help registry tests: one source of truth for slash commands and config
 * keys, and formatting that leaves tool descriptions to the adapter.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  COMMAND_HELP,
  CONFIG_KEY_HELP,
  ONBOARDING_HINT_LINE,
  formatHelpText,
} from '../src/core/help.ts';

const sorted = (values: Iterable<string>): string[] => [...values].sort();

function singleLine(value: string): boolean {
  return value.length > 0 && value === value.trim() && !value.includes('\n') && !value.includes('\r');
}

describe('help registries', () => {
  it('lists exactly the eight Guildhall commands with unique names and one-line purposes', () => {
    expect(sorted(COMMAND_HELP.map((entry) => entry.name))).toEqual(
      sorted(['plan', 'execute', 'stop', 'stop-all', 'preset', 'quest', 'help', 'status']),
    );
    expect(new Set(COMMAND_HELP.map((entry) => entry.name)).size).toBe(COMMAND_HELP.length);
    for (const entry of COMMAND_HELP) {
      expect(singleLine(entry.purpose), entry.name).toBe(true);
    }
  });

  it('covers every top-level config key plus the preset extras and no unknown keys', () => {
    const configSource = readFileSync(fileURLToPath(new URL('../src/core/config.ts', import.meta.url)), 'utf8');
    const namedKeySet = (name: string): string[] => {
      const match = new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\);`).exec(configSource);
      if (!match) throw new Error(`validator key set ${name} not found in src/core/config.ts`);
      return [...match[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    };
    const topLevel = namedKeySet('TOP_LEVEL_KEYS');
    const presetEntry = namedKeySet('PRESET_ENTRY_KEYS');
    const extras = presetEntry.filter((key) => !topLevel.includes(key));
    expect(sorted(extras)).toEqual(['description', 'extends']);

    const keys = CONFIG_KEY_HELP.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(sorted(keys)).toEqual(sorted([...topLevel, ...extras]));
    for (const entry of CONFIG_KEY_HELP) {
      expect(singleLine(entry.purpose), entry.key).toBe(true);
    }
  });

  it('exports a single-line onboarding hint', () => {
    expect(singleLine(ONBOARDING_HINT_LINE)).toBe(true);
    expect(ONBOARDING_HINT_LINE).toContain('/help');
  });
});

describe('formatHelpText', () => {
  it('renders commands, adapter-supplied tools, config keys and the hint', () => {
    const tools = [
      { name: 'guild_graph', description: 'Graph tool description.' },
      { name: 'guild_report', description: 'Report tool description.' },
    ];
    const text = formatHelpText({
      commands: COMMAND_HELP,
      tools,
      configKeys: CONFIG_KEY_HELP,
      firstRunHint: ONBOARDING_HINT_LINE,
    });
    const lines = text.split('\n');
    expect(lines[0]).toBe('Guildhall help');
    expect(lines).toContain('Commands:');
    expect(lines).toContain('  /plan - Interview and write a validated Guildhall plan (.guild/plans/<name>.md); does not execute it.');
    expect(lines).toContain('  /status - Show one snapshot: active run, preset, config files, integrations and version.');
    expect(lines).toContain('Tools:');
    expect(lines).toContain('  guild_graph - Graph tool description.');
    expect(lines).toContain('  guild_report - Report tool description.');
    expect(lines).toContain('Config keys:');
    expect(lines).toContain('  cue - Single word (no whitespace) that starts a quest when a prompt begins with it.');
    expect(lines.at(-1)).toBe(ONBOARDING_HINT_LINE);
  });

  it('renders tools only from the passed descriptors and omits the config section when not given', () => {
    const text = formatHelpText({
      commands: [{ name: 'help', purpose: 'Show help.' }],
      tools: [{ name: 'custom_tool', description: 'Passed through by the adapter.' }],
    });
    expect(text).toContain('/help - Show help.');
    expect(text).toContain('custom_tool - Passed through by the adapter.');
    expect(text).not.toContain('guild_graph');
    expect(text).not.toContain('Config keys:');
    expect(text).not.toContain(ONBOARDING_HINT_LINE);
  });

  it('shows (none) for empty command and tool lists', () => {
    const text = formatHelpText({ commands: [], tools: [] });
    expect(text).toBe('Guildhall help\n\nCommands:\n  (none)\n\nTools:\n  (none)');
  });
});
