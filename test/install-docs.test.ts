/**
 * Installer CLI docs (issue #19): the shipped docs must describe the
 * `guildhall` CLI surface and where `guildhall.jsonc` lives, and the
 * CHANGELOG must record it under [Unreleased]. Assertions cover only
 * strings the docs own - no CLI source is imported here.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readDoc(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

const readme = readDoc('../README.md');
const changelog = readDoc('../CHANGELOG.md');

const unreleasedStart = changelog.indexOf('## [Unreleased]');
const unreleased = changelog.slice(
  unreleasedStart,
  changelog.indexOf('\n## ', unreleasedStart + 1),
);

describe('installer CLI docs', () => {
  it('README names the three subcommands', () => {
    for (const subcommand of [
      'guildhall install',
      'guildhall doctor',
      'guildhall uninstall',
    ]) {
      expect(readme).toContain(subcommand);
    }
  });

  it('README names every installer flag', () => {
    for (const flag of [
      '--project',
      '--preset <name>',
      '--dry-run',
      '--yes',
      '--purge',
      '--version',
      '--help',
    ]) {
      expect(readme).toContain(flag);
    }
  });

  it('README names both global config paths per OS and the project path', () => {
    expect(readme).toContain('C:\\Users\\<you>\\.config\\opencode\\guildhall.jsonc');
    expect(readme).toContain('/home/<you>/.config/opencode/guildhall.jsonc');
    expect(readme).toContain('.opencode/guildhall.jsonc');
  });

  it('CHANGELOG [Unreleased] records the installer CLI', () => {
    expect(unreleasedStart).toBeGreaterThanOrEqual(0);
    expect(unreleased).toContain('installer CLI');
  });
});
