/**
 * `/stop-all`: halts every Guildhall run under the runs directory plus the
 * configured run (one `run_stopped` per newly stopped run, shared sessions
 * interrupted/counted once, idempotent), its command registration, and the
 * mock-host prompt pattern mirroring `/stop`.
 */
import './fixture-home.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import { installGuildCommands } from '../src/adapter/commands.ts';
import {
  createGuildTools,
  createToolsState,
  stopAllRuns,
  type GuildTool,
  type GuildToolDeps,
  type ToolsState,
} from '../src/adapter/tools.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import type { RunState } from '../src/core/types.ts';

const T0 = 1_700_000_000_000;

const PLAN = `# Plan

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

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeEnv(options: { childSessions?: () => readonly string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-stopall-'));
  roots.push(root);
  const plansDir = join(root, '.guild', 'plans');
  const runsDir = join(root, '.guild', 'runs');
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(join(plansDir, 'run-a.md'), PLAN, 'utf8');
  writeFileSync(join(plansDir, 'run-b.md'), PLAN, 'utf8');
  const interrupted: string[] = [];
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'run-a',
    runDir: join(runsDir, 'run-a'),
    planPath: join(plansDir, 'run-a.md'),
    plansDir,
    runsDir,
    now: () => T0,
    leaseOwner: 'writer-a',
    sandboxed: false,
    isolated: false,
    runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
    changedPaths: async () => [],
    env: {},
    interruptSession: async (sessionID) => {
      interrupted.push(sessionID);
    },
    ...(options.childSessions ? { childSessions: options.childSessions } : {}),
  };
  const state = createToolsState(deps);
  const [graph] = createGuildTools(deps, state);
  return { root, plansDir, runsDir, deps, state, graph: graph!, interrupted };
}

function foldRun(runDir: string, runId: string): RunState {
  return LedgerStore.open({ dir: runDir, runId, now: () => 0 }).fold();
}

function eventTypes(runDir: string, runId: string): string[] {
  return LedgerStore.open({ dir: runDir, runId, now: () => 0 })
    .readAll()
    .map((event) => event.type);
}

async function startRun(env: ReturnType<typeof makeEnv>, plan: string, sessionID: string): Promise<void> {
  await env.graph.execute({ action: 'next', plan }, { sessionID: 'gm' });
  LedgerStore.open({ dir: join(env.runsDir, plan), runId: plan, now: () => T0 }).append('node_dispatched', {
    id: 'a',
    sessionID,
    attempt: 1,
  });
}

describe('/stop-all over started runs', () => {
  it('stops both started runs, interrupts each session once, and appends run_stopped once per run', async () => {
    // ses_a is both run-a's ledger session and a process-bound session, so a
    // naive per-run sweep would interrupt/count it (and ses_proc) twice.
    const env = makeEnv({ childSessions: () => ['ses_a', 'ses_proc'] });
    await startRun(env, 'run-a', 'ses_a');
    await startRun(env, 'run-b', 'ses_b');
    // Enumeration noise: a stray file and a non-slug directory are skipped.
    writeFileSync(join(env.runsDir, 'stray.txt'), 'x', 'utf8');
    mkdirSync(join(env.runsDir, 'not a slug'), { recursive: true });

    const out = await stopAllRuns(env.deps, env.state);
    expect(out).toContain('all runs: stopped 2 run(s); already stopped 0 run(s); nothing to stop 0 run(s); interrupted 3 session(s)');
    expect(out).toContain('run run-a stopped: cancelled a; interrupted 2 session(s)');
    expect(out).toContain('run run-b stopped: cancelled a; interrupted 1 session(s)');
    expect([...env.interrupted].sort()).toEqual(['ses_a', 'ses_b', 'ses_proc']);
    expect(new Set(env.interrupted).size).toBe(env.interrupted.length);

    for (const plan of ['run-a', 'run-b']) {
      const runDir = join(env.runsDir, plan);
      const folded = foldRun(runDir, plan);
      expect(folded.stopped).toBe(true);
      expect(folded.finished).toBe(true);
      expect(folded.nodes.a!.state.state).toBe('cancelled');
      expect(eventTypes(runDir, plan).filter((type) => type === 'run_stopped')).toHaveLength(1);
      expect(existsSync(join(runDir, 'summary.json'))).toBe(true);
    }
  });

  it('is idempotent: a second /stop-all appends nothing and interrupts nothing', async () => {
    const env = makeEnv({ childSessions: () => ['ses_proc'] });
    await startRun(env, 'run-a', 'ses_a');
    await startRun(env, 'run-b', 'ses_b');

    await stopAllRuns(env.deps, env.state);
    const before = ['run-a', 'run-b'].map((plan) => eventTypes(join(env.runsDir, plan), plan));
    const interruptedBefore = [...env.interrupted];

    const out = await stopAllRuns(env.deps, env.state);
    expect(out).toContain('stopped 0 run(s); already stopped 2 run(s)');
    expect(out).toContain('run run-a already stopped');
    expect(out).toContain('run run-b already stopped');
    expect(['run-a', 'run-b'].map((plan) => eventTypes(join(env.runsDir, plan), plan))).toEqual(before);
    expect(env.interrupted).toEqual(interruptedBefore);
  });

  it('reports one honest nothing-to-stop line when no runs have started', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-stopall-empty-'));
    roots.push(root);
    const interrupted: string[] = [];
    const deps: GuildToolDeps = {
      workspaceRoot: root,
      runId: 'run-a',
      runDir: join(root, '.guild', 'runs', 'run-a'),
      planPath: join(root, '.guild', 'plans', 'run-a.md'),
      now: () => T0,
      leaseOwner: 'writer-a',
      env: {},
      interruptSession: async (sessionID) => {
        interrupted.push(sessionID);
      },
    };
    const state = createToolsState(deps);
    const out = await stopAllRuns(deps, state);
    expect(out).toBe('all runs: nothing to stop (no runs have started)');
    expect(existsSync(deps.runDir)).toBe(false);
    expect(interrupted).toEqual([]);
  });
});

describe('/stop-all command registration', () => {
  interface CapturedCommand {
    name: string;
    description?: string;
    execute: (invocation: { sessionID: string; prompt: { text: string }; delivery: string }) => Promise<void>;
  }

  function fakeContext() {
    const commands: CapturedCommand[] = [];
    const prompts: Array<{ sessionID: string; text: string; delivery?: string }> = [];
    const context = {
      command: {
        transform: (callback: (editor: { add(command: CapturedCommand): void }) => void) => {
          callback({ add: (command) => commands.push(command) });
          return { dispose() {} };
        },
      },
      session: {
        prompt: async (input: { sessionID: string; text: string; delivery?: string }) => {
          prompts.push(input);
        },
      },
    };
    return { context, commands, prompts };
  }

  it('invokes stopAllRuns and prompts the invoker with the aggregate result', async () => {
    const { context, commands, prompts } = fakeContext();
    let calls = 0;
    installGuildCommands(context as never, {
      plansDir: join('root', '.guild', 'plans'),
      stopAllRuns: async () => {
        calls += 1;
        return 'all runs: stopped 2 run(s); interrupted 3 session(s)';
      },
    });
    const stopAll = commands.find((command) => command.name === 'stop-all')!;
    expect(stopAll).toBeDefined();
    expect(stopAll.description).toContain('every Guildhall run immediately');
    expect(stopAll.description).toContain('interrupting child sessions');
    expect(stopAll.description).toContain('cancelling remaining nodes');

    await stopAll.execute({ sessionID: 's-stopall', prompt: { text: '' }, delivery: 'queue' });
    expect(calls).toBe(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.sessionID).toBe('s-stopall');
    expect(prompts[0]!.delivery).toBe('queue');
    expect(prompts[0]!.text).toContain('all runs: stopped 2 run(s); interrupted 3 session(s)');
    expect(prompts[0]!.text).toContain('Tell the user every run is halted and will not advance further.');
  });

  it('prompts the honest not-wired message when stopAllRuns is not wired', async () => {
    const { context, commands, prompts } = fakeContext();
    installGuildCommands(context as never, { plansDir: join('root', '.guild', 'plans') });
    const stopAll = commands.find((command) => command.name === 'stop-all')!;
    await stopAll.execute({ sessionID: 's-stopall', prompt: { text: '' }, delivery: 'queue' });
    expect(prompts[0]!.text).toContain('Guildhall /stop-all is not wired in this host.');
    expect(prompts[0]!.text).toContain('every run is halted and will not advance further');
  });
});

describe('/stop-all command through the mock host', () => {
  it('registers stop-all and prompts the invoker with the halt outcome', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-stopall-host-'));
    roots.push(root);
    const plansDir = join(root, '.guild', 'plans');
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(join(plansDir, 'stop-run.md'), PLAN, 'utf8');
    const opencodeDir = join(root, '.opencode');
    mkdirSync(opencodeDir, { recursive: true });
    writeFileSync(join(opencodeDir, 'guildhall.jsonc'), '{ "integrations": { "sandbox": "off" } }', 'utf8');

    const tools = new Map<string, GuildTool>();
    const commands = new Map<string, { execute: (invocation: never) => Promise<void> }>();
    const prompted: { sessionID: string; text: string }[] = [];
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
        interrupt: async () => {},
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

    const stopAll = commands.get('stop-all')!;
    await stopAll.execute({
      sessionID: 'gm',
      prompt: { text: '' },
      delivery: 'queue',
    } as never);
    const last = prompted[prompted.length - 1]!;
    expect(last.text).toContain('run stop-run stopped');
    expect(last.text).toContain('Tell the user every run is halted and will not advance further.');

    const runDir = join(root, '.guild', 'runs', 'stop-run');
    const types = LedgerStore.open({ dir: runDir, runId: 'stop-run', now: () => 0 })
      .readAll()
      .map((event) => event.type);
    expect(types.filter((type) => type === 'run_stopped')).toHaveLength(1);
    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as {
      nodes: Record<string, { state: string }>;
    };
    expect(summary.nodes.a!.state).toBe('cancelled');
  }, 30_000);
});
