/**
 * Docs refresh (software-factory-refresh): the shipped docs must not carry
 * the stale phrases the audit-state checklist identified, and the refreshed
 * claims (opt-in trust gate, complete agent roster) must be present.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readDoc(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

/** Relative file links in a markdown doc, with any `#anchor` fragment stripped. */
function relativeLinkTargets(markdown: string): string[] {
  const targets: string[] = [];
  for (const match of markdown.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    const target = match[1];
    if (target && !/^[a-z][a-z0-9+.-]*:/i.test(target)) targets.push(target);
  }
  return targets;
}

const spec = readDoc('../docs/spec.md');
const softwareFactory = readDoc('../docs/software-factory.md');
const glossary = readDoc('../GLOSSARY.md');
const changelog = readDoc('../CHANGELOG.md');
const readme = readDoc('../README.md');
const docsIndex = readDoc('../docs/index.md');

describe('docs refresh stale phrases', () => {
  it('spec.md carries no draft-status or restart-on-toggle claim', () => {
    expect(spec).not.toContain('Status: draft');
    expect(spec).not.toContain('toggling one needs a restart');
    expect(spec).not.toContain('toggling needs a restart');
  });

  it('no refreshed doc carries a stale trust-reporting token', () => {
    for (const [name, doc] of [
      ['docs/spec.md', spec],
      ['docs/software-factory.md', softwareFactory],
      ['GLOSSARY.md', glossary],
      ['CHANGELOG.md', changelog],
    ] as const) {
      expect(doc, name).not.toContain('report-only');
      expect(doc, name).not.toContain('REPORT-ONLY');
    }
  });

  it('software-factory.md carries no restart-on-toggle claim', () => {
    expect(softwareFactory).not.toContain('toggling needs a restart');
  });

  it('the combined docs name the opt-in trust gate evaluator', () => {
    const combined = [softwareFactory, spec, glossary, changelog, readme].join('\n');
    expect(combined).toContain('evaluateTrustGate');
  });

  it('GLOSSARY.md lists Artificer and Chronicler', () => {
    expect(glossary).toContain('Artificer');
    expect(glossary).toContain('Chronicler');
  });

  it('README documents /help and /status and their capability-guarded degradation', () => {
    expect(readme).toContain('/help');
    expect(readme).toContain('/status');
    expect(readme).toMatch(/degrad/i);
    expect(readme).toMatch(/mouse-only|cycles to the next preset/);
  });
});

describe('docs index and quick start', () => {
  it('README links the docs index from its Reference section', () => {
    expect(readme).toContain('](docs/index.md)');
  });

  it('docs/index.md links back to the README and the specification', () => {
    expect(docsIndex).toContain('../README.md');
    expect(docsIndex).toContain('spec.md');
  });

  it('every relative link in docs/index.md points at an existing file', () => {
    const targets = relativeLinkTargets(docsIndex);
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      const resolved = fileURLToPath(new URL(`../docs/${target}`, import.meta.url));
      expect(existsSync(resolved), `docs/index.md link target ${target}`).toBe(true);
    }
  });

  it('the quick start covers install, a first Run and presets', () => {
    const start = readme.indexOf('## Quick start');
    const end = readme.indexOf('## Reference');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const quickStart = readme.slice(start, end);

    // install: the OpenCode CLI, the plugins array form, and the installer CLI
    expect(quickStart).toContain('opencode plugin add @hamzahraihan/guildhall');
    expect(quickStart).toContain('"plugins": ["@hamzahraihan/guildhall"]');
    expect(quickStart).toContain('bunx @hamzahraihan/guildhall install');
    // a first Run: /quest in one go, or /plan then /execute
    expect(quickStart).toContain('/quest');
    expect(quickStart).toContain('/plan');
    expect(quickStart).toContain('/execute');
    // presets
    expect(quickStart).toContain('/preset');
    // the host requirement line stays
    expect(quickStart).toContain('Requires OpenCode >= 2.4.3');
  });
});
