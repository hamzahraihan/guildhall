/**
 * Guildmaster is enforced as the host's default agent while enabled: the
 * agent transform calls editor.default('guildmaster'), leaves the host default
 * alone when Guildmaster is disabled, degrades when the host editor lacks
 * default(), and re-applies on transform replay.
 */
import './fixture-home.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import plugin from '../src/adapter/plugin.ts';

const BASE_CONFIG =
  '{ "integrations": { "sandbox": "off" }, "presets": { "default": {} } }';

function workspace(config = BASE_CONFIG): string {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-default-agent-'));
  mkdirSync(join(root, '.opencode'), { recursive: true });
  writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), config, 'utf8');
  return root;
}

type AgentDraft = Record<string, unknown>;
type EditorShape = {
  get?(id: string): AgentDraft | undefined;
  update(id: string, fn: (agent: AgentDraft) => void): void;
  remove?(id: string): void;
  default?(id: string | undefined): void;
};

interface HostOptions {
  seedGeneral?: AgentDraft;
  withDefault?: boolean;
}

interface MockHost {
  drafts: Map<string, AgentDraft>;
  updates: string[];
  removals: string[];
  defaults: Array<string | undefined>;
  events: string[];
  transform: (editor: EditorShape) => void;
  context: Record<string, unknown>;
}

function mockHost(root: string, options: HostOptions = {}): MockHost {
  const { seedGeneral, withDefault = true } = options;
  const drafts = new Map<string, AgentDraft>();
  if (seedGeneral) drafts.set('general', structuredClone(seedGeneral));
  const updates: string[] = [];
  const removals: string[] = [];
  const defaults: Array<string | undefined> = [];
  const events: string[] = [];
  const editor: EditorShape = {
    get: (id: string) => drafts.get(id),
    update: (id: string, fn: (agent: AgentDraft) => void) => {
      const agent = drafts.get(id) ?? {};
      drafts.set(id, agent);
      fn(agent);
      updates.push(id);
      events.push(`update:${id}`);
    },
    remove: (id: string) => {
      drafts.delete(id);
      removals.push(id);
      events.push(`remove:${id}`);
    },
    ...(withDefault
      ? {
          default: (id: string | undefined) => {
            defaults.push(id);
            events.push(`default:${id ?? ''}`);
          },
        }
      : {}),
  };
  let captured: ((editor: EditorShape) => void) | undefined;
  const context = {
    app: { version: '2.4.3' },
    options: { runId: 'default-agent' },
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
      hook: () => ({ dispose() {} }),
    },
    shell: { hook: () => ({ dispose() {} }) },
  };
  return {
    drafts,
    updates,
    removals,
    defaults,
    events,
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

describe('Guildmaster default agent enforcement', () => {
  it('sets guildmaster as the host default when Guildmaster is enabled', async () => {
    const root = workspace();
    roots.push(root);
    const host = mockHost(root);
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    expect(host.defaults).toEqual(['guildmaster']);
    const draft = host.drafts.get('guildmaster');
    expect(draft).toBeDefined();
    expect(draft?.hidden).toBe(false);
    expect(draft?.mode).toBe('primary');
    // Guildmaster registered before it became the default.
    expect(host.events.indexOf('update:guildmaster')).toBeGreaterThanOrEqual(0);
    expect(host.events.indexOf('update:guildmaster')).toBeLessThan(
      host.events.indexOf('default:guildmaster'),
    );
  });

  it('does not set the host default when Guildmaster is disabled', async () => {
    const root = workspace(
      '{ "integrations": { "sandbox": "off" }, "agents": { "guildmaster": false }, "presets": { "default": {} } }',
    );
    roots.push(root);
    const host = mockHost(root);
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    expect(host.defaults).not.toContain('guildmaster');
    expect(host.defaults).toEqual([]);
  });

  it('does not throw when the host editor lacks default() and agents still register', async () => {
    const root = workspace();
    roots.push(root);
    const host = mockHost(root, { withDefault: false });
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    expect(host.defaults).toEqual([]);
    for (const id of ['guildmaster', 'journeyman', 'scout', 'construct']) {
      const draft = host.drafts.get(id);
      expect(draft, `${id} registered`).toBeDefined();
      expect(draft?.hidden).toBe(false);
    }
    expect(host.drafts.get('guildmaster')?.mode).toBe('primary');
  });

  it('re-applies the default and general removal when the transform runs again', async () => {
    const root = workspace();
    roots.push(root);
    const host = mockHost(root, { seedGeneral: { description: 'General', mode: 'all' } });
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    if (cleanup) cleanups.push(cleanup);

    // Seed general again to prove replay still removes it, then rerun the
    // captured transform against the recording editor.
    host.drafts.set('general', { description: 'General', mode: 'all' });
    host.transform({
      get: (id) => host.drafts.get(id),
      update: (id, fn) => {
        const agent = host.drafts.get(id) ?? {};
        host.drafts.set(id, agent);
        fn(agent);
        host.updates.push(id);
        host.events.push(`update:${id}`);
      },
      remove: (id) => {
        host.drafts.delete(id);
        host.removals.push(id);
        host.events.push(`remove:${id}`);
      },
      default: (id) => {
        host.defaults.push(id);
        host.events.push(`default:${id ?? ''}`);
      },
    });

    expect(host.defaults).toEqual(['guildmaster', 'guildmaster']);
    expect(host.drafts.has('general')).toBe(false);
    expect(host.drafts.get('guildmaster')?.hidden).toBe(false);
  });
});
