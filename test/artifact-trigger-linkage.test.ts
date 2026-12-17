/**
 * Trigger-provenance linkage on the typed run artifact (backlog #2 remainder).
 * Unit cases build summaries from `run_started` events; end-to-end cases drive
 * `pollTriggerInbox` with a signed envelope into a fake origin store, then
 * createGuildTools with `triggerOriginFor`, walking next/brief/report into a
 * real summary.json. No host needed.
 */
import './fixture-home.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRunSummary, type RunSummaryTrigger } from '../src/core/artifact.ts';
import type { LedgerEvent } from '../src/core/ledger/events.ts';
import { signTriggerPayload, type TriggerPayload } from '../src/core/trigger.ts';
import {
  pollTriggerInbox,
  TriggerOrigins,
  type TriggerIntakeDeps,
} from '../src/adapter/plugin.ts';
import { createGuildTools, type GuildToolDeps } from '../src/adapter/tools.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const SECRET = 'linkage-test-secret-value';
const EXPECTED_TRIGGER = {
  deliveryId: 'nightly-1',
  source: 'cron',
  tier: 'deep',
  label: 'nightly',
} as const;
const PLAN = `# Trigger linkage plan

\`\`\`guild-graph
nodes:
  - id: b
    role: construct
    goal: Build it.
    writes: [src/**]
    done: npm run test
    maxAttempts: 1
\`\`\`
`;

function ev(seq: number, type: LedgerEvent['type'], payload: unknown): LedgerEvent {
  return { v: 1, seq, ts: '2026-12-14T12:00:00.000Z', runId: 'run1', type, payload } as LedgerEvent;
}

function summaryInput(events: readonly LedgerEvent[]) {
  return {
    runId: 'run1',
    finishedAt: '2026-12-14T12:00:00.000Z',
    tokens: 0,
    degradations: [],
    resultBranch: null,
    branches: [],
    nodes: {},
    events,
  };
}

describe('buildRunSummary trigger provenance', () => {
  it('derives summary.trigger from a run_started event carrying delivery provenance', () => {
    const summary = buildRunSummary(
      summaryInput([
        ev(1, 'run_started', { planPath: 'plans/x.md', quest: true, trigger: { ...EXPECTED_TRIGGER } }),
      ]),
    );
    expect(summary.trigger).toEqual(EXPECTED_TRIGGER);
  });

  it('leaves summary.trigger absent when run_started carries none', () => {
    const without = buildRunSummary(summaryInput([ev(1, 'run_started', { planPath: 'plans/x.md' })]));
    expect('trigger' in without).toBe(false);
    expect(without.trigger).toBeUndefined();
    const noEvents = buildRunSummary(summaryInput([]));
    expect('trigger' in noEvents).toBe(false);
  });

  it('omits malformed trigger values defensively, without throwing', () => {
    const badSource = buildRunSummary(
      summaryInput([
        ev(1, 'run_started', { planPath: 'plans/x.md', trigger: { deliveryId: 'd1', source: 'bogus' } }),
      ]),
    );
    expect('trigger' in badSource).toBe(false);

    const badTier = buildRunSummary(
      summaryInput([
        ev(1, 'run_started', {
          planPath: 'plans/x.md',
          trigger: { deliveryId: 'd1', source: 'webhook', tier: 'mega' },
        }),
      ]),
    );
    expect(badTier.trigger).toEqual({ deliveryId: 'd1', source: 'webhook' });
    expect(badTier.trigger).not.toHaveProperty('tier');

    const badLabel = buildRunSummary(
      summaryInput([
        ev(1, 'run_started', {
          planPath: 'plans/x.md',
          trigger: { deliveryId: 'd1', source: 'issue', label: 42 },
        }),
      ]),
    );
    expect(badLabel.trigger).toEqual({ deliveryId: 'd1', source: 'issue' });
    expect(badLabel.trigger).not.toHaveProperty('label');

    expect(() =>
      buildRunSummary(summaryInput([ev(1, 'run_started', { planPath: 'plans/x.md', trigger: 'nope' })])),
    ).not.toThrow();
    expect(() =>
      buildRunSummary(summaryInput([ev(1, 'run_started', { planPath: 'plans/x.md', trigger: null })])),
    ).not.toThrow();
  });
});

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function triggerWorkspace(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(root);
  const triggersDir = join(root, 'triggers');
  for (const sub of ['inbox', 'claimed', 'processed', 'rejected', 'duplicates']) {
    mkdirSync(join(triggersDir, sub), { recursive: true });
  }
  const planPath = join(root, 'plan.md');
  const runDir = join(root, '.guild', 'runs', 'test-run');
  writeFileSync(planPath, PLAN, 'utf8');
  return { root, triggersDir, planPath, runDir };
}

async function launchViaPoll(args: {
  triggersDir: string;
  planPath: string;
  sessionID: string;
  record: (sessionID: string, origin: RunSummaryTrigger) => void;
  payload: TriggerPayload;
}): Promise<void> {
  const envelope = { v: 1, signature: signTriggerPayload(args.payload, SECRET), payload: args.payload };
  writeFileSync(join(args.triggersDir, 'inbox', `${args.payload.deliveryId}.json`), JSON.stringify(envelope));
  const deps: TriggerIntakeDeps = {
    triggersDir: args.triggersDir,
    secret: SECRET,
    planPath: args.planPath,
    cue: 'quest',
    now: () => NOW,
    isRunActive: () => false,
    createSession: async () => args.sessionID,
    markQuest: (sessionID, origin) => {
      if (origin) args.record(sessionID, origin);
    },
    inject: async () => true,
  };
  await pollTriggerInbox(deps);
}

function linkageDeps(args: {
  root: string;
  planPath: string;
  runDir: string;
  sessionID: string;
  triggerOriginFor: (sessionID: string | undefined) => RunSummaryTrigger | undefined;
}): GuildToolDeps {
  return {
    workspaceRoot: args.root,
    runId: 'test-run',
    runDir: args.runDir,
    planPath: args.planPath,
    now: () => 1_700_000_000_000,
    sandboxed: true,
    env: {},
    runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
    changedPaths: async () => ['src/x.ts'],
    quest: (sessionID) => sessionID === args.sessionID || sessionID === undefined,
    triggerOriginFor: args.triggerOriginFor,
  };
}

async function runSingleNode(deps: GuildToolDeps, sessionID: string): Promise<void> {
  const tools = createGuildTools(deps);
  const graph = tools.find((t) => t.name === 'guild_graph')!;
  const report = tools.find((t) => t.name === 'guild_report')!;
  await graph.execute({ action: 'next' }, { sessionID });
  await graph.execute({ action: 'brief', nodeId: 'b' }, { sessionID });
  const out = await report.execute({ nodeId: 'b', status: 'done', summary: 'built' }, { sessionID: 'w1' });
  expect(out.output).toContain('done');
}

function runStartedPayload(runDir: string): Record<string, unknown> {
  const events = LedgerStore.open({ dir: runDir, runId: 'test-run', now: () => 0 }).readAll();
  const started = events.filter((e) => e.type === 'run_started');
  expect(started).toHaveLength(1);
  return started[0]!.payload as Record<string, unknown>;
}

describe('trigger provenance end to end', () => {
  it('a trigger-launched run stamps the envelope provenance on run_started and in summary.json', async () => {
    const { root, triggersDir, planPath, runDir } = triggerWorkspace('guild-trigger-linkage-');
    const origins = new TriggerOrigins();
    const sessionID = 'ses_trigger-linkage';
    await launchViaPoll({
      triggersDir,
      planPath,
      sessionID,
      record: (id, origin) => origins.record(id, origin),
      payload: {
        deliveryId: 'nightly-1',
        source: 'cron',
        goal: 'run the nightly checks',
        issuedAt: '2026-12-14T11:59:00.000Z',
        tier: 'deep',
        label: 'nightly',
      },
    });
    expect(origins.originFor(sessionID)).toEqual(EXPECTED_TRIGGER);

    const deps = linkageDeps({
      root,
      planPath,
      runDir,
      sessionID,
      triggerOriginFor: (id) => origins.originFor(id),
    });
    await runSingleNode(deps, sessionID);

    expect(runStartedPayload(runDir)).toEqual({
      planPath,
      quest: true,
      trigger: EXPECTED_TRIGGER,
    });
    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as Record<string, unknown>;
    expect(summary['trigger']).toEqual(EXPECTED_TRIGGER);
  });

  it('a non-trigger run has no trigger in summary.json and its exact legacy run_started payload shape', async () => {
    const { root, planPath, runDir } = triggerWorkspace('guild-trigger-linkage-plain-');
    const sessionID = 'ses_trigger-linkage';
    const deps = linkageDeps({
      root,
      planPath,
      runDir,
      sessionID,
      triggerOriginFor: (id) => new TriggerOrigins().originFor(id),
    });
    await runSingleNode(deps, sessionID);

    expect(runStartedPayload(runDir)).toEqual({ planPath, quest: true });
    const summaryPath = join(runDir, 'summary.json');
    expect(existsSync(summaryPath)).toBe(true);
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as Record<string, unknown>;
    expect('trigger' in summary).toBe(false);
  });
});
