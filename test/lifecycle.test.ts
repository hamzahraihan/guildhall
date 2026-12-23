/**
 * Run lifecycle (issue #9): the one-writer lease (heartbeat/stale takeover,
 * read-only second session), the resume orphan sweep, `/stop` halting a run
 * (interrupt + run_stopped + fold cancellation, idempotent), and the
 * execution-environment status header.
 */
import './fixture-home.ts';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import {
  createGuildTools,
  createToolsState,
  stopRun,
  type GuildTool,
  type GuildToolDeps,
  type ToolsState,
} from '../src/adapter/tools.ts';
import { LedgerStore, LEASE_STALE_MS } from '../src/core/ledger/store.ts';
import type { RunState } from '../src/core/types.ts';

const T0 = 1_700_000_000_000;

const PLAN_L = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Make alpha.
    writes: [alpha.txt]
    maxAttempts: 2
    done: npm run test
\`\`\`
`;

const PLAN_L1 = PLAN_L.replace('maxAttempts: 2', 'maxAttempts: 1');

const PLAN2 = `# Plan

\`\`\`guild-graph
nodes:
  - id: s
    role: scout
    goal: Recon the layout.
  - id: c
    role: construct
    dependsOn: [s]
    goal: Make alpha.
    writes: [alpha.txt]
    done: npm run test
\`\`\`
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(plan: string): string {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-life-'));
  roots.push(root);
  writeFileSync(join(root, 'plan.md'), plan, 'utf8');
  return root;
}

interface Writer {
  deps: GuildToolDeps;
  state: ToolsState;
  graph: GuildTool;
  report: GuildTool;
  interrupted: string[];
}

function makeWriter(
  root: string,
  options: {
    owner: string;
    now: () => number;
    sandboxed?: boolean;
    isolated?: boolean;
    liveSession?: (sessionID: string) => boolean;
    childSessions?: () => readonly string[];
  },
): Writer {
  const interrupted: string[] = [];
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'test-run',
    runDir: join(root, '.guild', 'runs', 'test-run'),
    planPath: join(root, 'plan.md'),
    now: options.now,
    leaseOwner: options.owner,
    sandboxed: options.sandboxed ?? false,
    isolated: options.isolated ?? false,
    // Probe-aware (backlog #6): baseline probe (probe.log) fails, report gate passes.
    runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
    changedPaths: async () => [],
    env: {},
    interruptSession: async (sessionID) => {
      interrupted.push(sessionID);
    },
    ...(options.liveSession ? { liveSession: options.liveSession } : {}),
    ...(options.childSessions ? { childSessions: options.childSessions } : {}),
  };
  const state = createToolsState(deps);
  const [graph, report] = createGuildTools(deps, state);
  return { deps, state, graph: graph!, report: report!, interrupted };
}

function foldRun(deps: GuildToolDeps): RunState {
  return LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 }).fold();
}

function eventTypes(deps: GuildToolDeps): string[] {
  return LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 })
    .readAll()
    .map((event) => event.type);
}

interface ActionInput extends Record<string, unknown> {
  action: string;
  nodeId?: string;
}

async function graph(writer: Writer, input: ActionInput, sessionID = 'gm'): Promise<string> {
  return (await writer.graph.execute(input, { sessionID })).output;
}

describe('run lease (issue #9)', () => {
  it('makes a second writer read-only until the lease goes stale', async () => {
    const root = makeRoot(PLAN_L);
    let now = T0;
    const a = makeWriter(root, { owner: 'writer-a', now: () => now });
    const b = makeWriter(root, { owner: 'writer-b', now: () => now });

    await graph(a, { action: 'next' });
    // b can inspect, including the execution header, but cannot write.
    const statusB = await graph(b, { action: 'status' }, 'gm2');
    expect(statusB).toContain('execution: sandbox=none workspace=shared (degraded)');
    await expect(graph(b, { action: 'next' }, 'gm2')).rejects.toThrow(/read-only/);
    await expect(graph(b, { action: 'brief', nodeId: 'a' }, 'gm2')).rejects.toThrow(/read-only/);
    await expect(
      b.report.execute({ nodeId: 'a', status: 'done', summary: 'x' }, { sessionID: 'w1' }),
    ).rejects.toThrow(/read-only/);
    expect(eventTypes(a.deps).filter((type) => type === 'run_started')).toHaveLength(1);

    // Heartbeats refresh the lease: a stays the writer at +30s.
    now = T0 + 30_000;
    await graph(a, { action: 'status' });
    await expect(graph(b, { action: 'next' }, 'gm2')).rejects.toThrow(/read-only/);

    // Past the stale window b takes over and advances the run.
    now = T0 + 30_000 + LEASE_STALE_MS + 1_000;
    const out = await graph(b, { action: 'next' }, 'gm2');
    expect(out).not.toContain('execution');
    expect(out).toContain('dispatchable:');
  });

  it('shows a non-degraded execution header when both ports are real', async () => {
    const root = makeRoot(PLAN_L);
    const w = makeWriter(root, { owner: 'writer-a', now: () => T0, sandboxed: true, isolated: true });
    const status = await graph(w, { action: 'status' });
    expect(status).toContain('execution: sandbox=sandbox workspace=isolated\n');
    expect(status).not.toContain('(degraded)');
  });
});

describe('resume orphan sweep (issue #9)', () => {
  it('orphans a dead running node and retries it within maxAttempts', async () => {
    const root = makeRoot(PLAN_L);
    let now = T0;
    const a = makeWriter(root, { owner: 'writer-a', now: () => now });
    await graph(a, { action: 'next' });
    // Simulate a crashed worker process: dispatched, never reported.
    LedgerStore.open({ dir: a.deps.runDir, runId: a.deps.runId, now: () => now }).append(
      'node_dispatched',
      { id: 'a', sessionID: 'ses_dead', attempt: 1 },
    );

    now = T0 + LEASE_STALE_MS + 1_000;
    const b = makeWriter(root, { owner: 'writer-b', now: () => now });
    await graph(b, { action: 'status' }, 'gm2');
    const folded = foldRun(a.deps);
    expect(folded.nodes.a!.state.state).toBe('failed');
    expect(folded.nodes.a!.state.reason).toBe('orphaned');
    expect(folded.nodes.a!.state.attempts).toBe(1);

    const out = await graph(b, { action: 'next' }, 'gm2');
    expect(out).toContain('retry: a');
  });

  it('leaves an exhausted orphan failed without retrying', async () => {
    const root = makeRoot(PLAN_L1);
    let now = T0;
    const a = makeWriter(root, { owner: 'writer-a', now: () => now });
    await graph(a, { action: 'next' });
    LedgerStore.open({ dir: a.deps.runDir, runId: a.deps.runId, now: () => now }).append(
      'node_dispatched',
      { id: 'a', sessionID: 'ses_dead', attempt: 1 },
    );

    now = T0 + LEASE_STALE_MS + 1_000;
    const b = makeWriter(root, { owner: 'writer-b', now: () => now });
    const out = await graph(b, { action: 'next' }, 'gm2');
    expect(out).toContain('retry: -');
    const folded = foldRun(a.deps);
    expect(folded.nodes.a!.state.state).toBe('failed');
    expect(folded.nodes.a!.state.reason).toBe('orphaned');
    expect(folded.nodes.a!.state.attempts).toBe(1);
  });

  it('does not orphan a node whose worker session is still live', async () => {
    const root = makeRoot(PLAN_L);
    let now = T0;
    const a = makeWriter(root, { owner: 'writer-a', now: () => now });
    await graph(a, { action: 'next' });
    LedgerStore.open({ dir: a.deps.runDir, runId: a.deps.runId, now: () => now }).append(
      'node_dispatched',
      { id: 'a', sessionID: 'ses_live', attempt: 1 },
    );

    now = T0 + LEASE_STALE_MS + 1_000;
    const b = makeWriter(root, {
      owner: 'writer-b',
      now: () => now,
      liveSession: (sid) => sid === 'ses_live',
    });
    const status = await graph(b, { action: 'status' }, 'gm2');
    expect(status).toContain('running');
    expect(status).not.toContain('orphaned');
    expect(foldRun(a.deps).nodes.a!.state.state).toBe('running');
  });
});

describe('/stop (issue #9)', () => {
  it('interrupts bound sessions, cancels open nodes, and is idempotent', async () => {
    const root = makeRoot(PLAN2);
    let now = T0;
    const w = makeWriter(root, {
      owner: 'writer-a',
      now: () => now,
      childSessions: () => ['ses_extra'],
    });
    await graph(w, { action: 'next' });
    LedgerStore.open({ dir: w.deps.runDir, runId: w.deps.runId, now: () => now }).append(
      'node_dispatched',
      { id: 's', sessionID: 'ses_w1', attempt: 1 },
    );

    const out = await stopRun(w.deps, w.state);
    expect(out).toContain('stopped: cancelled c, s');
    expect(w.interrupted).toContain('ses_w1');
    expect(w.interrupted).toContain('ses_extra');

    const folded = foldRun(w.deps);
    expect(folded.stopped).toBe(true);
    expect(folded.finished).toBe(true);
    expect(folded.nodes.s!.state.state).toBe('cancelled');
    expect(folded.nodes.c!.state.state).toBe('cancelled');
    expect(existsSync(join(w.deps.runDir, 'summary.json'))).toBe(true);
    expect(eventTypes(w.deps).filter((type) => type === 'run_stopped')).toHaveLength(1);
    expect(eventTypes(w.deps).filter((type) => type === 'run_finished')).toHaveLength(1);

    // Idempotent: a second stop appends nothing.
    const again = await stopRun(w.deps, w.state);
    expect(again).toContain('already stopped');
    expect(eventTypes(w.deps).filter((type) => type === 'run_stopped')).toHaveLength(1);

    // Guards: nothing advances, briefs and reports refuse, status still reads.
    const next = await graph(w, { action: 'next' });
    expect(next).toContain('run stopped');
    await expect(graph(w, { action: 'brief', nodeId: 'c' })).rejects.toThrow(/stopped/);
    await expect(
      w.report.execute({ nodeId: 'c', status: 'done', summary: 'x' }, { sessionID: 'ses_w1' }),
    ).rejects.toThrow(/stopped/);
    const status = await graph(w, { action: 'status' });
    expect(status).toContain('(stopped)');
    expect(status).toContain('execution:');
  });

  it('reports nothing to stop when no run has started', async () => {
    const root = makeRoot(PLAN_L);
    const w = makeWriter(root, { owner: 'writer-a', now: () => T0 });
    const out = await stopRun(w.deps, w.state);
    expect(out).toContain('nothing to stop');
    expect(existsSync(w.deps.runDir)).toBe(false);
  });
});

describe('/stop command through the mock host (issue #9)', () => {
  it('registers stop and prompts the invoker with the halt outcome', async () => {
    const root = makeRoot(PLAN2);
    const plansDir = join(root, '.guild', 'plans');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(join(plansDir, 'stop-run.md'), PLAN2, 'utf8');
    // Pin the sandbox off: detection is machine-dependent (agentbox may be
    // installed) and this test exercises /stop, not the sandbox provider.
    const opencodeDir = join(root, '.opencode');
    mkdirSync(opencodeDir, { recursive: true });
    writeFileSync(join(opencodeDir, 'guildhall.jsonc'), '{ "integrations": { "sandbox": "off" } }', 'utf8');

    const tools = new Map<string, GuildTool>();
    const commands = new Map<string, { execute: (invocation: never) => Promise<void> }>();
    const prompted: { sessionID: string; text: string }[] = [];
    const interrupted: string[] = [];
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'stop-run' },
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: {
        transform: (callback: (editor: { add(def: { name: string; execute: (i: never) => Promise<void> }): void }) => void) => {
          callback({ add: (def) => commands.set(def.name, def) });
          return { dispose() {} };
        },
      },
      session: {
        hook: () => ({ dispose() {} }),
        prompt: async (input: { sessionID: string; text: string }) => {
          prompted.push(input);
        },
        interrupt: async (input: { sessionID: string }) => {
          interrupted.push(input.sessionID);
        },
      },
      tool: {
        transform: (callback: (editor: { add(entry: GuildTool): void }) => void) => {
          callback({
            add: (entry) => {
              tools.set(entry.name, entry);
            },
          });
          return { dispose() {} };
        },
        hook: () => ({ dispose() {} }),
      },
      shell: { hook: () => ({ dispose() {} }) },
    };
    await plugin.setup(context as never);

    expect([...commands.keys()].sort()).toEqual(['execute', 'help', 'plan', 'preset', 'quest', 'status', 'stop', 'stop-all']);
    const graphTool = tools.get('guild_graph');
    expect(graphTool).toBeDefined();
    await graphTool!.execute({ action: 'next' }, { sessionID: 'gm' });

    const stop = commands.get('stop')!;
    // The host strips the command word: bare `/stop` arrives with empty text.
    await stop.execute({
      sessionID: 'gm',
      prompt: { text: '' },
      delivery: 'queue',
    } as never);
    const last = prompted[prompted.length - 1]!;
    expect(last.text).toContain('run stop-run stopped');
    expect(last.text).toContain('will not advance further');

    const runDir = join(root, '.guild', 'runs', 'stop-run');
    const types = LedgerStore.open({ dir: runDir, runId: 'stop-run', now: () => 0 })
      .readAll()
      .map((event) => event.type);
    expect(types.filter((type) => type === 'run_stopped')).toHaveLength(1);

    await stop.execute({
      sessionID: 'gm',
      prompt: { text: '' },
      delivery: 'queue',
    } as never);
    expect(prompted[prompted.length - 1]!.text).toContain('already stopped');
    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as {
      nodes: Record<string, { state: string }>;
    };
    expect(summary.nodes.c!.state).toBe('cancelled');
  }, 30_000);
});
