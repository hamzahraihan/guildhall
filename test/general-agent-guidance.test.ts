/**
 * General-agent guidance (issue #25) plus the docs sweep for the reserved
 * `general` id and removal of the host built-in registration: the refusal
 * message, the Guildmaster prompt, its unchanged permissions and the shipped
 * docs must agree on the Guildmaster/Journeyman role split.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GENERAL_AGENT_REFUSAL, GUILD_AGENTS } from '../src/adapter/agents.ts';

function readDoc(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

describe('general agent refusal guidance', () => {
  const refusal = GENERAL_AGENT_REFUSAL.toLowerCase();

  it('mentions Guildhall, Guildmaster planning/dispatch and Journeyman general-purpose work with edits and shell', () => {
    expect(refusal).toContain('guildhall');
    expect(refusal).toContain('guildmaster');
    expect(refusal).toMatch(/\bplan(?:ning|s)?\b/);
    expect(refusal).toContain('dispatch');
    expect(refusal).toContain('journeyman');
    expect(refusal).toContain('general-purpose');
    expect(refusal).toMatch(/\bedit/);
    expect(refusal).toContain('shell');
  });

  it('keeps guildmaster before journeyman and does not promise Guildmaster edits or shell', () => {
    const guildmasterAt = refusal.indexOf('guildmaster');
    const journeymanAt = refusal.indexOf('journeyman');
    expect(guildmasterAt).toBeGreaterThanOrEqual(0);
    expect(journeymanAt).toBeGreaterThan(guildmasterAt);
    // The text introducing Guildmaster (before Journeyman is named) must not
    // attach edit or shell work to Guildmaster.
    const guildmasterPart = refusal.slice(0, journeymanAt);
    expect(guildmasterPart).not.toMatch(/\b(edit|edits|editing|shell|shells)\b/);
    expect(refusal.slice(journeymanAt)).toMatch(/\bedit/);
    expect(refusal.slice(journeymanAt)).toContain('shell');
  });
});

describe('Guildmaster prompt guidance', () => {
  const prompt = GUILD_AGENTS.guildmaster!.system;
  const lower = prompt.toLowerCase();

  it('contains the required phrases and directs ad-hoc work to journeyman', () => {
    expect(prompt).toContain('Never dispatch the built-in general agent');
    expect(lower).toContain('journeyman');
    expect(lower).toMatch(/journeyman[^.]*\bedit/);
    expect(lower).toMatch(/journeyman[^.]*\bshell\b/);
  });

  it('keeps the Guildmaster permission array: general deny before trailing shell deny, no edit or shell allow', () => {
    const permissions = GUILD_AGENTS.guildmaster!.permissions!;
    const denyIndex = permissions.findIndex(
      (rule) => rule.action === 'subagent' && rule.resource === 'general' && rule.effect === 'deny',
    );
    expect(denyIndex).toBeGreaterThanOrEqual(0);
    expect(denyIndex).toBeLessThan(permissions.length - 1);
    expect(permissions.at(-1)).toEqual({ action: 'shell', resource: '*', effect: 'deny' });
    expect(
      permissions
        .slice(denyIndex + 1)
        .some((rule) => rule.action === 'subagent' && rule.resource === 'general'),
    ).toBe(false);
    expect(permissions.some((rule) => rule.action === 'edit' && rule.effect === 'allow')).toBe(false);
    expect(permissions.some((rule) => rule.action === 'shell' && rule.effect === 'allow')).toBe(false);
  });
});

describe('docs cover the general agent removal, reserved id and role split', () => {
  const docs = {
    'README.md': readDoc('../README.md'),
    'CHANGELOG.md': readDoc('../CHANGELOG.md'),
    'docs/software-factory.md': readDoc('../docs/software-factory.md'),
  } as const;

  it('each doc names the built-in general agent, its removal or deny fallback, and the reserved id', () => {
    for (const [name, doc] of Object.entries(docs)) {
      expect(doc, name).toMatch(/built-in `?general`? agent/i);
      expect(doc, name).toMatch(/remov/i);
      expect(doc, name).toMatch(/catch-all|fall(?:ing)? back|fallback/i);
      expect(doc, name).toMatch(/deny/i);
      expect(doc, name).toMatch(/reserv/i);
      expect(doc, name).toMatch(/agents\.general/);
    }
  });

  it('each doc states the Guildmaster/Journeyman role split accurately', () => {
    for (const [name, doc] of Object.entries(docs)) {
      expect(doc, name).toMatch(/Guildmaster[\s\S]{0,160}(plan|dispatch)/i);
      expect(doc, name).toMatch(/Guildmaster[\s\S]{0,160}den(?:y|ies)[\s\S]{0,60}(edit|shell)/i);
      expect(doc, name).toMatch(/Journeyman[\s\S]{0,160}general-purpose/i);
      expect(doc, name).toMatch(/Journeyman[\s\S]{0,160}(edit|shell)/i);
    }
  });
});
