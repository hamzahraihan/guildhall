/**
 * Docs refresh (software-factory-refresh): the shipped docs must not carry
 * the stale phrases the audit-state checklist identified, and the refreshed
 * claims (opt-in trust gate, complete agent roster) must be present.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readDoc(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

const spec = readDoc('../docs/spec.md');
const softwareFactory = readDoc('../docs/software-factory.md');
const glossary = readDoc('../GLOSSARY.md');
const changelog = readDoc('../CHANGELOG.md');
const readme = readDoc('../README.md');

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
