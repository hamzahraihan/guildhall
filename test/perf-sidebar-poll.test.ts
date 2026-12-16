import './fixture-home.ts';
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// Same client-build redirect as test/sidebar.test.ts: the widget and any
// reconciler must share one solid-js instance or signals never fire.
vi.mock('solid-js', async () => {
  const specifier: string = 'solid-js/dist/solid.js';
  return await import(specifier);
});
import { LedgerStore } from '../src/core/ledger/store.ts';
import type { NodeSpec } from '../src/core/types.ts';
import {
  setupSidebar,
  sidebarPollFingerprint,
  type SidebarContextLike,
} from '../src/adapter/tui.tsx';

function spec(id: string): NodeSpec {
  return {
    id,
    role: 'construct',
    tier: 'standard',
    dependsOn: [],
    runWhen: 'all_ok',
    goal: `goal ${id}`,
    inputs: [],
    writes: [`${id}.txt`],
    protected: [],
    risk: 'low',
    maxAttempts: 2,
  };
}

function tempWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-sidebar-poll-'));
  mkdirSync(join(root, 'home'), { recursive: true });
  return root;
}

/**
 * Counting/hooking fingerprint source for `setupSidebar`'s optional seam.
 * The hook fires AFTER the real fingerprint is computed but BEFORE it is
 * returned, reproducing a ledger append that lands between the poll's
 * before-value capture and its heavy collect.
 */
function pollHarness(root: string): {
  pollFingerprint: () => string | undefined;
  calls: () => number;
  arm: (fn: () => void) => void;
} {
  let calls = 0;
  let hook: (() => void) | undefined;
  return {
    calls: () => calls,
    arm: (fn) => {
      hook = fn;
    },
    pollFingerprint: () => {
      calls += 1;
      const fingerprint = sidebarPollFingerprint({
        workspaceRoot: root,
        homeDir: join(root, 'home'),
      });
      const pending = hook;
      hook = undefined;
      pending?.();
      return fingerprint;
    },
  };
}

function sidebarCtx(root: string, onList: () => void): SidebarContextLike {
  return {
    location: { directory: root },
    data: {
      session: {
        list: () => {
          onList();
          return [];
        },
      },
    },
    ui: { slot: () => () => undefined },
  } as unknown as SidebarContextLike;
}

/**
 * Run `fn` with the 2s poll captured instead of scheduled (the seam the
 * adaptive-poll tests in test/sidebar.test.ts use). Returns the captured
 * poll callback.
 */
function capturePoll(fn: () => void): () => void {
  const realSetInterval = globalThis.setInterval;
  let poll: (() => void) | undefined;
  globalThis.setInterval = ((callback: () => void) => {
    poll = callback;
    return 0;
  }) as unknown as typeof setInterval;
  try {
    fn();
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  if (poll === undefined) throw new Error('setupSidebar did not schedule a poll');
  return poll;
}

describe('sidebarPollFingerprint (perf)', () => {
  it('ignores changes inside an older non-selected run dir and detects newest-dir changes', () => {
    const root = tempWorkspace();
    const olderDir = join(root, '.guild', 'runs', 'r_older');
    const newestDir = join(root, '.guild', 'runs', 'r_newest');
    const olderStore = LedgerStore.open({ dir: olderDir, runId: 'r_older' });
    olderStore.append('run_started', { planPath: '.guild/plans/r_older.md' });
    olderStore.append('node_added', { spec: spec('a'), fingerprint: 'fp-a' });
    const newestStore = LedgerStore.open({ dir: newestDir, runId: 'r_newest' });
    newestStore.append('run_started', { planPath: '.guild/plans/r_newest.md' });
    newestStore.append('node_added', { spec: spec('a'), fingerprint: 'fp-a' });
    // Pin selection deterministically: both unfinished, newest mtime wins.
    utimesSync(olderDir, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    utimesSync(newestDir, new Date(), new Date());

    const options = { workspaceRoot: root, homeDir: join(root, 'home') };
    const before = sidebarPollFingerprint(options);
    expect(before).toBeDefined();
    expect(sidebarPollFingerprint(options)).toBe(before);

    // An append inside the older, non-selected dir (and a new archive
    // segment there) cannot change the folded payload - the fold only ever
    // reads the newest dir - so the fingerprint must not move.
    olderStore.append('node_ready', { id: 'a' });
    writeFileSync(join(olderDir, 'archive', 'events-1.jsonl.gz'), 'not a real segment');
    expect(sidebarPollFingerprint(options)).toBe(before);

    // Runs-dir membership is part of the fingerprint even for a dir with no
    // ledger yet (it cannot win selection, but it is what the next tick will
    // see), so the gate re-evaluates rather than trusting a stale value.
    mkdirSync(join(root, '.guild', 'runs', 'r_scratch'), { recursive: true });
    const afterScratch = sidebarPollFingerprint(options);
    expect(afterScratch).not.toBe(before);

    // A ledger append in the newest dir changes the fingerprint...
    newestStore.append('node_ready', { id: 'a' });
    const afterAppend = sidebarPollFingerprint(options);
    expect(afterAppend).not.toBe(before);

    // ...and so does the newest run finishing (summary.json appears).
    writeFileSync(join(newestDir, 'summary.json'), '{}');
    expect(sidebarPollFingerprint(options)).not.toBe(afterAppend);
  });
});

describe('adaptive sidebar poll (perf)', () => {
  it('collects a change that lands after the before-value on the next poll', () => {
    const root = tempWorkspace();
    const runDir = join(root, '.guild', 'runs', 'r1');
    const store = LedgerStore.open({ dir: runDir, runId: 'r1' });
    store.append('run_started', { planPath: '.guild/plans/r1.md' });
    store.append('node_added', { spec: spec('a'), fingerprint: 'fp-a' });
    store.append('node_ready', { id: 'a' });

    let listCalls = 0;
    const harness = pollHarness(root);
    let cleanup: (() => void) | undefined;
    let poll: (() => void) | undefined;
    try {
      poll = capturePoll(() => {
        cleanup = setupSidebar(sidebarCtx(root, () => {
          listCalls += 1;
        }), { pollFingerprint: harness.pollFingerprint });
      });
      const afterSetup = listCalls;
      expect(afterSetup).toBeGreaterThan(0);

      // Primer change: reopens this tick's gate so the tick collects.
      store.append('node_dispatched', { id: 'a', sessionID: 'ses_1', attempt: 1 });
      // Append node b AFTER the tick's before-value is captured but BEFORE
      // its collect reads the ledger. The stored before-value no longer
      // matches disk, so the next tick must recollect.
      harness.arm(() => {
        store.append('node_added', { spec: spec('b'), fingerprint: 'fp-b' });
        store.append('node_ready', { id: 'b' });
      });
      poll();
      expect(listCalls).toBe(afterSetup + 1);
      poll();
      expect(listCalls).toBe(afterSetup + 2);
      // Settled: fingerprint now matches the stored before-value.
      poll();
      expect(listCalls).toBe(afterSetup + 2);
    } finally {
      cleanup?.();
    }
  });

  it('computes the poll fingerprint exactly once per tick', () => {
    const root = tempWorkspace();
    const runDir = join(root, '.guild', 'runs', 'r1');
    const store = LedgerStore.open({ dir: runDir, runId: 'r1' });
    store.append('run_started', { planPath: '.guild/plans/r1.md' });
    store.append('node_added', { spec: spec('a'), fingerprint: 'fp-a' });
    store.append('node_ready', { id: 'a' });

    const harness = pollHarness(root);
    let cleanup: (() => void) | undefined;
    let poll: (() => void) | undefined;
    try {
      poll = capturePoll(() => {
        cleanup = setupSidebar(sidebarCtx(root, () => undefined), {
          pollFingerprint: harness.pollFingerprint,
        });
      });
      const afterSetup = harness.calls();
      // Unchanged fingerprint: each gated tick computes it once and skips.
      poll();
      expect(harness.calls()).toBe(afterSetup + 1);
      poll();
      expect(harness.calls()).toBe(afterSetup + 2);
      // A collecting tick also computes it exactly once (no second
      // after-collect computation).
      store.append('node_dispatched', { id: 'a', sessionID: 'ses_1', attempt: 1 });
      poll();
      expect(harness.calls()).toBe(afterSetup + 3);
      poll();
      expect(harness.calls()).toBe(afterSetup + 4);
    } finally {
      cleanup?.();
    }
  });
});
