/**
 * Issue #24: the agent transform removes the host built-in `general` agent when
 * the host editor supports removal, and otherwise appends a trailing catch-all
 * deny permission (last-match-wins) while preserving existing rules. An editor
 * without get/remove is left alone and never creates general.
 */
import './fixture-home.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GENERAL_AGENT_REFUSAL } from '../src/adapter/agents.ts';
import plugin from '../src/adapter/plugin.ts';

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-general-removal-'));
  mkdirSync(join(root, '.opencode'), { recursive: true });
  writeFileSync(
    join(root, '.opencode', 'guildhall.jsonc'),
    '{ "integrations": { "sandbox": "off" }, "presets": { "default": {} } }',
    'utf8',
  );
  return root;
}

type AgentDraft = Record<string, unknown>;
type EditorShape = {
  get?(id: string): AgentDraft | undefined;
  update(id: string, fn: (agent: AgentDraft) => void): void;
  remove?(id: string): void;
};

interface HostOptions {
  seedGeneral?: AgentDraft;
  withGet?: boolean;
  withRemove?: boolean;
}

interface MockHost {
  drafts: Map<string, AgentDraft>;
  hooks: Map<string, (event: never) => unknown>;
  updates: string[];
  removals: string[];
  transform: (editor: EditorShape) => void;
  context: Record<string, unknown>;
}

function mockHost(root: string, options: HostOptions = {}): MockHost {
  const { seedGeneral, withGet = true, withRemove = false } = options;
  const drafts = new Map<string, AgentDraft>();
  if (seedGeneral) drafts.set('general', structuredClone(seedGeneral));
  const hooks = new Map<string, (event: never) => unknown>();
  const updates: string[] = [];
  const removals: string[] = [];
  const editor: EditorShape = {
    update: (id: string, fn: (agent: AgentDraft) => void) => {
      const agent = drafts.get(id) ?? {};
      drafts.set(id, agent);
      fn(agent);
      updates.push(id);
    },
    ...(withGet ? { get: (id: string) => drafts.get(id) } : {}),
    ...(withRemove
      ? {
          remove: (id: string) => {
            drafts.delete(id);
            removals.push(id);
          },
        }
      : {}),
  };
  let captured: ((editor: EditorShape) => void) | undefined;
  const context = {
    app: { version: '2.4.3' },
    options: { runId: 'general-agent-removal' },
    location: { directory: root },
    agent: {
      transform: (callback: (editor: EditorShape) => void) => {
        captured = callback;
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
  return {
    drafts,
    hooks,
    updates,
    removals,
    transform: (ed) => {
      if (!captured) throw new Error('agent transform was not registered');
      captured(ed);
    },
    context,
  };
}

const cleanups: Array<() => void> = [];
const roots: string[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const CATCH_ALL = { action: '*', resource: '*', effect: 'deny' };

describe('general agent removal transform', () => {
  it('removes a seeded general agent when the editor supports remove', async () => {
    const root = workspace();
    roots.push(root);
    const host = mockHost(root, {
      seedGeneral: { description: 'General', mode: 'all', hidden: false },
      withGet: true,
      withRemove: true,
    });
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    expect(host.drafts.has('general')).toBe(false);
    expect(host.removals).toEqual(['general']);
    expect(host.updates).not.toContain('general');
  });

  it('falls back to a trailing catch-all deny when the editor cannot remove', async () => {
    const root = workspace();
    roots.push(root);
    const existing = [
      { action: 'read', resource: '*', effect: 'allow' },
      { action: 'edit', resource: '*', effect: 'deny' },
    ];
    const host = mockHost(root, {
      seedGeneral: { description: 'General', mode: 'all', permissions: existing },
      withGet: true,
      withRemove: false,
    });
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    const general = host.drafts.get('general');
    expect(general).toBeDefined();
    expect(host.removals).toEqual([]);
    const permissions = general?.permissions as Array<Record<string, string>>;
    expect(permissions.slice(0, existing.length)).toEqual(existing);
    expect(permissions.at(-1)).toEqual(CATCH_ALL);
  });

  it('does not crash or create general when the editor lacks get and remove', async () => {
    const root = workspace();
    roots.push(root);
    const host = mockHost(root, { withGet: false, withRemove: false });
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    expect(host.drafts.has('general')).toBe(false);
    expect(host.updates).not.toContain('general');
    expect(host.removals).toEqual([]);
  });

  it('is idempotent when the transform runs twice', async () => {
    const root = workspace();
    roots.push(root);

    const removeHost = mockHost(root, {
      seedGeneral: { description: 'General', mode: 'all' },
      withGet: true,
      withRemove: true,
    });
    const removeCleanup = (await plugin.setup(removeHost.context as never)) as
      | (() => void)
      | undefined;
    if (removeCleanup) cleanups.push(removeCleanup);
    removeHost.transform({
      get: (id) => removeHost.drafts.get(id),
      update: (id, fn) => {
        const agent = removeHost.drafts.get(id) ?? {};
        removeHost.drafts.set(id, agent);
        fn(agent);
        removeHost.updates.push(id);
      },
      remove: (id) => {
        removeHost.drafts.delete(id);
        removeHost.removals.push(id);
      },
    });
    expect(removeHost.drafts.has('general')).toBe(false);
    expect(removeHost.removals).toEqual(['general']);

    const fallbackHost = mockHost(root, {
      seedGeneral: {
        description: 'General',
        mode: 'all',
        permissions: [{ action: 'read', resource: '*', effect: 'allow' }],
      },
      withGet: true,
      withRemove: false,
    });
    const fallbackCleanup = (await plugin.setup(fallbackHost.context as never)) as
      | (() => void)
      | undefined;
    if (fallbackCleanup) cleanups.push(fallbackCleanup);
    const fallbackEditor: EditorShape = {
      get: (id) => fallbackHost.drafts.get(id),
      update: (id, fn) => {
        const agent = fallbackHost.drafts.get(id) ?? {};
        fallbackHost.drafts.set(id, agent);
        fn(agent);
        fallbackHost.updates.push(id);
      },
    };
    fallbackHost.transform(fallbackEditor);
    const permissions = fallbackHost.drafts.get('general')?.permissions as Array<
      Record<string, string>
    >;
    expect(permissions.filter((rule) => rule.action === '*')).toHaveLength(1);
    expect(permissions.at(-1)).toEqual(CATCH_ALL);
  });

  it('still registers Guildhall agents visible and executes the subagent refusal hook', async () => {
    const root = workspace();
    roots.push(root);
    const host = mockHost(root, {
      seedGeneral: { description: 'General', mode: 'all' },
      withGet: true,
      withRemove: true,
    });
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    for (const id of ['guildmaster', 'journeyman', 'scout', 'construct']) {
      const draft = host.drafts.get(id);
      expect(draft, `${id} registered`).toBeDefined();
      expect(draft?.hidden).toBe(false);
    }
    expect(host.drafts.get('guildmaster')?.mode).toBe('primary');
    expect(host.drafts.get('journeyman')?.mode).toBe('subagent');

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
        id: 'call-journeyman',
        sessionID: 'parent',
        agent: 'guildmaster',
        messageID: 'm2',
        input: { agent: 'journeyman', prompt: 'Ad-hoc chore.' },
      } as never),
    ).resolves.toBeUndefined();
  });
});
