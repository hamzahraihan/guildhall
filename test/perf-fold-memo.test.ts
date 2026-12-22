/**
 * Fold memo (perf-lag fix): on a tracker miss one shell tool call used to
 * fold the whole ledger up to three times (gate lookup, the gate's own
 * re-read, capture, truncate), and every fold opened a store whose
 * constructor also re-parsed the live log. The memo keys the folded run
 * state and the sessionID -> node index on the ledger tail fingerprint, so
 * an unchanged tail folds once across a gate + capture + truncate sequence
 * and across consecutive calls, while any append — the gate's own refusal
 * note included — forces a fresh fold.
 *
 * Fixture modelled on setupHost in test/shell.test.ts: the real plugin hooks
 * with a null sandbox pinned off. Attribution is seeded by appending
 * `node_dispatched` directly, which is exactly the tracker-miss path
 * (no subagent dispatch, so no baseline done probe).
 */
import './fixture-home.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import { findSessionNode } from '../src/adapter/shell.ts';
import { TierDispatchTracker } from '../src/adapter/dispatch.ts';
import type { GuildTool } from '../src/adapter/tools.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

const PLAN = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Create alpha.txt.
    writes: [alpha.txt]
    done: npm run test
\`\`\`
`;

type HookFn = (event: never) => unknown;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setupHost() {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-fold-memo-'));
  roots.push(root);
  execFileSync('git', ['init'], { cwd: root });
  mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
  // Pin the sandbox off: detection is machine-dependent, and the null-sandbox
  // done path is what makes a non-allowlisted command refuse.
  mkdirSync(join(root, '.opencode'), { recursive: true });
  writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{ "integrations": { "sandbox": "off" } }', 'utf8');
  writeFileSync(join(root, '.guild', 'plans', 'current.md'), PLAN, 'utf8');

  const toolHooks = new Map<string, HookFn>();
  const added = new Map<string, GuildTool>();
  async function* eventStream(): AsyncGenerator<unknown> {
    yield* [];
  }
  const context = {
    app: { version: '2.4.3' },
    options: {},
    location: { directory: root },
    agent: { transform: () => ({ dispose() {} }) },
    command: {
      transform: (callback: (editor: { add(entry: unknown): void }) => void) => {
        callback({ add: () => undefined });
        return { dispose() {} };
      },
    },
    session: {
      hook: () => ({ dispose() {} }),
      prompt: async () => undefined,
    },
    tool: {
      transform: (callback: (editor: { add(entry: GuildTool): void }) => void) => {
        callback({
          add: (entry) => {
            added.set(entry.name, entry);
          },
        });
        return { dispose() {} };
      },
      hook: (name: string, callback: HookFn) => {
        toolHooks.set(name, callback);
        return { dispose() {} };
      },
    },
    shell: { hook: () => ({ dispose() {} }) },
    event: { subscribe: () => eventStream() },
  };
  await plugin.setup(context as never);

  const graph = added.get('guild_graph')!;
  const before = toolHooks.get('execute.before')!;
  const after = toolHooks.get('execute.after')!;
  const runDir = join(root, '.guild', 'runs', 'current');
  const store = () => LedgerStore.open({ dir: runDir, runId: 'current', now: () => 0 });
  const shell = (sessionID: string, input: Record<string, unknown>, id = 's1') =>
    before({ tool: 'shell', id, sessionID, agent: 'construct', messageID: 'm1', input } as never) as Promise<void>;

  return { root, graph, before, after, runDir, store, shell };
}

/** Seed the run and bind a session to node `a` through the ledger (tracker miss). */
async function seedBoundRun(host: Awaited<ReturnType<typeof setupHost>>): Promise<void> {
  await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
  host.store().append('node_dispatched', { id: 'a', sessionID: 'ses_worker', attempt: 1 });
}

/** Count LedgerStore folds while `fn` runs; the spy is always restored. */
async function countFolds(fn: (folds: () => number) => Promise<void>): Promise<number> {
  const spy = vi.spyOn(LedgerStore.prototype, 'fold');
  try {
    await fn(() => spy.mock.calls.length);
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

describe('shell fold memo (perf-lag fix)', () => {
  it('folds once for two findSessionNode lookups on an unchanged tail', async () => {
    const host = await setupHost();
    await seedBoundRun(host);

    const tracker = new TierDispatchTracker();
    const deps = {
      workspaceRoot: host.root,
      runDir: host.runDir,
      planPath: join(host.root, '.guild', 'plans', 'current.md'),
      runId: 'current',
    };

    const folds = await countFolds(async () => {
      expect(findSessionNode(deps, tracker, 'ses_worker')).toEqual({ nodeId: 'a' });
      expect(findSessionNode(deps, tracker, 'ses_worker')).toEqual({ nodeId: 'a' });
      // Unattributed sessions still miss (no fold either, same memo).
      expect(findSessionNode(deps, tracker, 'ses_stranger')).toBeUndefined();
    });
    expect(folds).toBe(1);

    // A tail-changing append forces the next lookup to fold again, so the
    // memo never serves a fold whose fingerprint no longer matches.
    host.store().append('node_dispatched', { id: 'a', sessionID: 'ses_late', attempt: 2 });
    const refolded = await countFolds(async () => {
      expect(findSessionNode(deps, tracker, 'ses_late')).toEqual({ nodeId: 'a' });
    });
    expect(refolded).toBe(1);
  }, 30_000);

  it('folds once for a gate + capture + truncate sequence with an unchanged tail', async () => {
    const host = await setupHost();
    await seedBoundRun(host);

    const input: Record<string, unknown> = { command: 'npm run test' };
    const folds = await countFolds(async () => {
      await host.shell('ses_worker', input);
      await host.after({
        tool: 'shell',
        id: 's1',
        sessionID: 'ses_worker',
        agent: 'construct',
        messageID: 'm1',
        input,
        status: 'completed',
        result: { output: 'ok' },
      } as never);
    });

    // Gate lookup, the gate's own re-read, capture and truncate all share one
    // fold of an unchanged tail (was up to three folds plus three store opens).
    expect(folds).toBe(1);
    // Verdicts unchanged: the allowlisted call is bounded and captured.
    expect(input.timeout).toBe(300_000);
    expect(existsSync(join(host.runDir, 'nodes', 'a', 'artifacts', 'shell-s1.log'))).toBe(true);
  }, 30_000);

  it('reuses the fold across consecutive calls and refolds after every append', async () => {
    const host = await setupHost();
    await seedBoundRun(host);

    const folds = await countFolds(async (count) => {
      // Two attributed calls, unchanged tail: the second pays no fold.
      await host.shell('ses_worker', { command: 'npm run test' }, 's1');
      await host.shell('ses_worker', { command: 'npm run test' }, 's2');
      expect(count()).toBe(1);

      // An external append (another writer, here a note) changes the tail.
      host.store().append('note_added', { text: 'external note' });
      await host.shell('ses_worker', { command: 'npm run test' }, 's3');
      expect(count()).toBe(2);

      // The gate's own refusal note invalidates the memo for the lookups
      // after it: the refused call folds, and so does the next one.
      const refused: Record<string, unknown> = { command: 'git status' };
      await expect(host.shell('ses_worker', refused, 's4')).rejects.toThrow(/refused/);
      expect(refused.timeout).toBeUndefined();
      expect(count()).toBe(2);

      await host.shell('ses_worker', { command: 'npm run test' }, 's5');
      expect(count()).toBe(3);
    });

    expect(folds).toBe(3);
    // The refusal is still ledgered with the memo in play.
    const notes = host
      .store()
      .readAll()
      .filter((event) => event.type === 'note_added')
      .map((event) => (event.payload as { text?: string }).text ?? '');
    expect(notes.some((text) => text.includes('git status'))).toBe(true);
  }, 30_000);
});
