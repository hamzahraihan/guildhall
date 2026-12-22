/**
 * Installer planner (issue #19): pure planning of the host OpenCode config
 * edit that registers the Guildhall plugin, plus the guildhall.jsonc action.
 * The planner never touches the filesystem; it only returns a typed plan.
 */
import { describe, expect, it } from 'vitest';
import { parseJsonc } from '../src/core/config.ts';
import {
  GUILDHALL_PLUGIN_ENTRY,
  planInstall,
  type EditPlan,
  type InstallPlan,
  type ManualPlan,
} from '../src/core/install-planner.ts';

function editOf(plan: InstallPlan): EditPlan {
  expect(plan.kind).toBe('edit');
  if (plan.kind !== 'edit') throw new Error(`expected an edit plan, got ${plan.kind}`);
  return plan;
}

function manualOf(plan: InstallPlan): ManualPlan {
  expect(plan.kind).toBe('manual');
  if (plan.kind !== 'manual') throw new Error(`expected a manual plan, got ${plan.kind}`);
  return plan;
}

function parse(text: string): unknown {
  return parseJsonc(text, 'edited-opencode.jsonc');
}

describe('planInstall: plugin already registered', () => {
  it('reports already-present and leaves the text untouched', () => {
    const text = '{\n  // my config\n  "plugins": ["@hamzahraihan/guildhall"]\n}\n';
    const plan = planInstall(text, 'global');
    expect(plan.kind).toBe('already-present');
    // No edit text is produced: the caller has nothing to write.
    expect(plan).not.toHaveProperty('text');
  });

  it('detects the object form of the entry as already present', () => {
    const text = '{ "plugins": [{ "package": "@hamzahraihan/guildhall", "options": {} }] }';
    expect(planInstall(text, 'global').kind).toBe('already-present');
  });
});

describe('planInstall: missing plugins key', () => {
  it('creates the key and preserves the rest of the object and its comment', () => {
    const text = '{\n  // keep me\n  "theme": "dark"\n}\n';
    const plan = editOf(planInstall(text, 'global'));
    expect(parse(plan.text)).toEqual({ theme: 'dark', plugins: [GUILDHALL_PLUGIN_ENTRY] });
    expect(plan.text).toContain('// keep me');
    expect(plan.text).toContain('"theme": "dark"');
    expect(plan.changes.length).toBeGreaterThan(0);
  });

  it('creates the key in an empty object', () => {
    const plan = editOf(planInstall('{}\n', 'global'));
    expect(parse(plan.text)).toEqual({ plugins: [GUILDHALL_PLUGIN_ENTRY] });
  });

  it('builds a config when the host file is empty', () => {
    const plan = editOf(planInstall('', 'global'));
    expect(parse(plan.text)).toEqual({ plugins: [GUILDHALL_PLUGIN_ENTRY] });
  });

  it('keeps a trailing comma style intact', () => {
    const text = '{\n  "theme": "dark",\n}\n';
    const plan = editOf(planInstall(text, 'global'));
    expect(parse(plan.text)).toEqual({ theme: 'dark', plugins: [GUILDHALL_PLUGIN_ENTRY] });
    expect(plan.text).toContain('"theme": "dark",');
  });
});

describe('planInstall: existing plugins array', () => {
  it('appends to a single-line array', () => {
    const plan = editOf(planInstall('{ "plugins": ["other"] }', 'global'));
    expect(parse(plan.text)).toEqual({ plugins: ['other', GUILDHALL_PLUGIN_ENTRY] });
  });

  it('appends to a commented multi-line array with every comment byte-preserved', () => {
    const text = [
      '{',
      '  // top comment',
      '  "plugins": [',
      '    "other-plugin", // keep me',
      '    /* block comment */',
      '  ],',
      '  "theme": "dark"',
      '}',
      '',
    ].join('\n');
    const plan = editOf(planInstall(text, 'global'));
    expect(parse(plan.text)).toEqual({
      plugins: ['other-plugin', GUILDHALL_PLUGIN_ENTRY],
      theme: 'dark',
    });
    for (const comment of ['// top comment', '// keep me', '/* block comment */']) {
      expect(plan.text).toContain(comment);
    }
    expect(plan.text).toContain('"theme": "dark"');
  });

  it('appends to an empty array', () => {
    const plan = editOf(planInstall('{\n  "plugins": []\n}\n', 'global'));
    expect(parse(plan.text)).toEqual({ plugins: [GUILDHALL_PLUGIN_ENTRY] });
  });

  it('is idempotent: planning the edited text again is already-present', () => {
    const first = editOf(planInstall('{\n  "theme": "dark"\n}\n', 'global'));
    expect(planInstall(first.text, 'global').kind).toBe('already-present');
  });
});

describe('planInstall: manual fallbacks', () => {
  it('returns manual with a snippet for malformed JSONC', () => {
    const plan = manualOf(planInstall('{ "plugins": [ }', 'global'));
    expect(plan.snippet).toBe(`"plugins": ["${GUILDHALL_PLUGIN_ENTRY}"]`);
    expect(plan.reason).toMatch(/JSONC/i);
  });

  it('returns manual when plugins is not an array', () => {
    const plan = manualOf(planInstall('{ "plugins": "@hamzahraihan/guildhall" }', 'global'));
    expect(plan.reason).toMatch(/not an array/i);
    expect(plan.snippet).toContain(GUILDHALL_PLUGIN_ENTRY);
  });

  it('returns manual for duplicate plugins keys', () => {
    const plan = manualOf(planInstall('{ "plugins": [], "plugins": [] }', 'global'));
    expect(plan.reason).toMatch(/duplicate/i);
  });

  it('returns manual when the top-level value is not an object', () => {
    expect(planInstall('[]', 'global').kind).toBe('manual');
  });
});

describe('planInstall: scope, entry and guildhall.jsonc action', () => {
  it('echoes the target scope', () => {
    expect(planInstall('{}', 'project').scope).toBe('project');
    expect(planInstall('{}', 'global').scope).toBe('global');
  });

  it('models the guildhall.jsonc create/no-op action', () => {
    expect(planInstall('{}', 'global', { guildhallConfigExists: false }).guildhallConfig).toBe('create');
    expect(planInstall('{}', 'global', { guildhallConfigExists: true }).guildhallConfig).toBe('noop');
  });

  it('plans a custom plugin entry when asked', () => {
    const plan = editOf(planInstall('{}', 'global', { plugin: '@scope/other' }));
    expect(parse(plan.text)).toEqual({ plugins: ['@scope/other'] });
  });
});
