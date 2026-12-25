/**
 * The host's built-in `general` agent is disabled while Guildhall is active:
 * hidden by the agent transform, denied by the Guildmaster permission rule,
 * and refused by the existing subagent execute.before hook.
 */
import './fixture-home.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GENERAL_AGENT_REFUSAL, GUILD_AGENTS } from '../src/adapter/agents.ts';
import plugin from '../src/adapter/plugin.ts';

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-general-agent-'));
  mkdirSync(join(root, '.opencode'), { recursive: true });
  writeFileSync(
    join(root, '.opencode', 'guildhall.jsonc'),
    '{ "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
    'utf8',
  );
  return root;
}

interface MockHost {
  drafts: Map<string, Record<string, unknown>>;
  hooks: Map<string, (event: never) => unknown>;
  updates: string[];
  removals: string[];
  context: Record<string, unknown>;
}

function mockHost(root: string, seedGeneral: boolean): MockHost {
  const drafts = new Map<string, Record<string, unknown>>();
  if (seedGeneral) {
    drafts.set('general', { description: 'General', mode: 'all', hidden: false });
  }
  const hooks = new Map<string, (event: never) => unknown>();
  const updates: string[] = [];
  const removals: string[] = [];
  const editor = {
    get: (id: string) => drafts.get(id),
    update: (id: string, fn: (agent: Record<string, unknown>) => void) => {
      const agent = drafts.get(id) ?? {};
      drafts.set(id, agent);
      fn(agent);
      updates.push(id);
    },
    remove: (id: string) => {
      drafts.delete(id);
      removals.push(id);
    },
  };
  const context = {
    app: { version: '2.4.3' },
    options: { runId: 'general-agent' },
    location: { directory: root },
    agent: {
      transform: (
        callback: (editor: {
          get(id: string): Record<string, unknown> | undefined;
          update(id: string, fn: (agent: Record<string, unknown>) => void): void;
          remove(id: string): void;
        }) => void,
      ) => {
        callback(editor);
        return { dispose() {} };
      },
    },
    command: { transform: () => ({ dispose() {} }) },
    session: { hook: () => ({ dispose() {} }) },
    tool: {
      transform: () => ({ dispose() {} }),
      hook: (name: string, callback: (event: never) => unknown) => {
        hooks.set(name, callback);
        return { dispose() {} };
      },
    },
    shell: { hook: () => ({ dispose() {} }) },
  };
  return { drafts, hooks, updates, removals, context };
}

const cleanups: Array<() => void> = [];
const roots: string[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('built-in general agent restriction', () => {
  it('denies subagent/general in the Guildmaster permission rules before the trailing shell deny', () => {
    const permissions = GUILD_AGENTS.guildmaster!.permissions!;
    const denyIndex = permissions.findIndex(
      (rule) => rule.action === 'subagent' && rule.resource === 'general' && rule.effect === 'deny',
    );
    expect(denyIndex).toBeGreaterThanOrEqual(0);
    expect(permissions.at(-1)).toEqual({ action: 'shell', resource: '*', effect: 'deny' });
    expect(denyIndex).toBeLessThan(permissions.length - 1);
    // Last-match-wins: nothing after the deny re-allows subagent/general.
    const later = permissions.slice(denyIndex + 1);
    expect(later.some((rule) => rule.action === 'subagent' && rule.resource === 'general')).toBe(false);
    // The prompt tells the Guildmaster to use journeyman instead.
    expect(GUILD_AGENTS.guildmaster!.system).toContain('Never dispatch the built-in general agent');
    expect(GUILD_AGENTS.guildmaster!.system).toContain('journeyman');
  });

  it('removes the host built-in general agent while Guildhall agents still register', async () => {
    const root = workspace();
    roots.push(root);
    const host = mockHost(root, true);
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    expect(host.drafts.has('general')).toBe(false);
    expect(host.removals).toContain('general');
    for (const id of ['guildmaster', 'journeyman', 'scout', 'construct']) {
      const draft = host.drafts.get(id);
      expect(draft, `${id} registered`).toBeDefined();
      expect(draft?.hidden).toBe(false);
    }
    expect(host.drafts.get('guildmaster')?.mode).toBe('primary');
    expect(host.drafts.get('journeyman')?.mode).toBe('subagent');
  });

  it('does not create a general agent when the host has none', async () => {
    const root = workspace();
    roots.push(root);
    const host = mockHost(root, false);
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    expect(host.drafts.has('general')).toBe(false);
    expect(host.updates).not.toContain('general');
  });

  it('rejects subagent calls targeting general and allows journeyman', async () => {
    const root = workspace();
    roots.push(root);
    const host = mockHost(root, true);
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);
    const before = host.hooks.get('execute.before')!;
    expect(before).toBeDefined();

    await expect(
      before({
        tool: 'subagent',
        id: 'call-general',
        sessionID: 'parent',
        agent: 'build',
        messageID: 'm1',
        input: { agent: 'general', prompt: 'Do the thing.' },
      } as never),
    ).rejects.toThrow(GENERAL_AGENT_REFUSAL);
    await expect(
      before({
        tool: 'subagent',
        id: 'call-general-no-prompt',
        sessionID: 'parent',
        agent: 'custom-agent',
        messageID: 'm2',
        input: { agent: 'general' },
      } as never),
    ).rejects.toThrow(/guildmaster.*journeyman/);

    await expect(
      before({
        tool: 'subagent',
        id: 'call-journeyman',
        sessionID: 'parent',
        agent: 'guildmaster',
        messageID: 'm3',
        input: { agent: 'journeyman', prompt: 'Ad-hoc chore: list the project files.' },
      } as never),
    ).resolves.toBeUndefined();
  });
});
