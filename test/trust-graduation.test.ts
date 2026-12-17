/**
 * Per-source trust graduation (backlog #3 remainder, decision B): a trigger
 * source with a clean settled history exempts its runs from the opt-in trust
 * gate's brief withholding - and from nothing else. See
 * src/core/trust.ts triggerSourceOf/triggerSourceRates/graduatedTriggerSources
 * and trustGateRefusal in src/adapter/tools.ts.
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGuildTools, type GuildToolDeps } from '../src/adapter/tools.ts';
import {
  resolveGuildhallConfig,
  type GuildhallConfig,
  type TrustConfig,
} from '../src/core/config.ts';
import type {
  LedgerEvent,
  LedgerEventType,
  LedgerPayloadByType,
} from '../src/core/ledger/events.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import type { RunSummaryTrigger } from '../src/core/artifact.ts';
import type { TriggerSource } from '../src/core/trigger.ts';
import {
  formatSourceTrustLine,
  graduatedTriggerSources,
  triggerSourceOf,
  triggerSourceRates,
  type TrustRun,
} from '../src/core/trust.ts';

/** Minimal event-stream builder: seq-ordered, one builder per run. */
class RunBuilder {
  readonly events: LedgerEvent[] = [];
  private seq = 0;

  private push<T extends LedgerEventType>(type: T, payload: LedgerPayloadByType[T]): this {
    this.seq += 1;
    this.events.push({
      v: 1,
      seq: this.seq,
      ts: new Date(1_700_000_000_000 + this.seq).toISOString(),
      runId: 'run-a',
      type,
      payload,
    });
    return this;
  }

  /** `trigger` is deliberately untyped so malformed provenance can be tested. */
  started(trigger?: unknown): this {
    return this.push(
      'run_started',
      trigger === undefined ? {} : ({ trigger } as LedgerPayloadByType['run_started']),
    );
  }

  epoch(epoch = 1): this {
    return this.push('run_epoch', { epoch });
  }

  fail(id = 'a', reason: 'failed' | 'provider' = 'failed'): this {
    return this.push('node_failed', { id, reason });
  }

  skip(id = 'a'): this {
    return this.push('node_skipped', { id });
  }

  gate(id = 'a', exitCode = 0, tampered = false): this {
    return this.push('gate_result', { id, exitCode, tampered });
  }

  stopped(): this {
    return this.push('run_stopped', {});
  }

  finished(): this {
    return this.push('run_finished', {});
  }
}

function run(name: string, events: readonly LedgerEvent[]): TrustRun {
  return { name, events };
}

describe('triggerSourceOf', () => {
  it('is undefined for an empty stream or a run with no trigger provenance', () => {
    expect(triggerSourceOf([])).toBeUndefined();
    expect(triggerSourceOf(new RunBuilder().started().finished().events)).toBeUndefined();
  });

  it('skips malformed provenance and returns the first usable source', () => {
    const events = new RunBuilder()
      .started('nope')
      .started({ source: 'bogus' })
      .started({ source: 42 })
      .started({ source: 'cron' })
      .started({ source: 'webhook' })
      .events;
    expect(triggerSourceOf(events)).toBe('cron');
  });

  it('reads a valid source that carries no deliveryId', () => {
    expect(triggerSourceOf(new RunBuilder().started({ source: 'issue' }).events)).toBe('issue');
  });
});

describe('triggerSourceRates', () => {
  it('counts only trigger-launched runs and settles only finished tails', () => {
    const rates = triggerSourceRates([
      run('plain', new RunBuilder().started().finished().events),
      run('open', new RunBuilder().started({ source: 'cron' }).events),
      run('done', new RunBuilder().started({ source: 'cron' }).finished().events),
    ]);
    expect(rates.get('cron')).toEqual({ successful: 1, settled: 1 });
    expect(rates.has('webhook')).toBe(false);
  });

  it('a failed run is settled but not successful', () => {
    const rates = triggerSourceRates([
      run('r', new RunBuilder().started({ source: 'cron' }).fail().finished().events),
    ]);
    expect(rates.get('cron')).toEqual({ successful: 0, settled: 1 });
  });

  it('a stopped run is not successful even though /stop also appends run_finished', () => {
    const rates = triggerSourceRates([
      run('stopped', new RunBuilder().started({ source: 'cron' }).stopped().finished().events),
      run('clean', new RunBuilder().started({ source: 'cron' }).finished().events),
    ]);
    expect(rates.get('cron')).toEqual({ successful: 1, settled: 2 });
  });

  it('fails closed on skipped nodes and failed or tampered gates', () => {
    const bad = [
      new RunBuilder().started({ source: 'cron' }).skip().finished(),
      new RunBuilder().started({ source: 'cron' }).gate('a', 1).finished(),
      new RunBuilder().started({ source: 'cron' }).gate('a', 0, true).finished(),
      new RunBuilder().started({ source: 'cron' }).finished().fail(),
    ];
    for (const builder of bad) {
      expect(triggerSourceRates([run('r', builder.events)]).get('cron')).toEqual({
        successful: 0,
        settled: 1,
      });
    }
  });

  it('judges only the current execution tail but attributes the source before the first epoch', () => {
    const rates = triggerSourceRates([
      // The failure before the epoch belongs to the previous execution,
      // where run_started also lives.
      run('clean-tail', new RunBuilder().started({ source: 'cron' }).fail().epoch().finished().events),
      run('bad-tail', new RunBuilder().started({ source: 'issue' }).epoch().fail().finished().events),
    ]);
    expect(rates.get('cron')).toEqual({ successful: 1, settled: 1 });
    expect(rates.get('issue')).toEqual({ successful: 0, settled: 1 });
  });

  it('aggregates sibling run directories per source and keeps sources separate', () => {
    const rates = triggerSourceRates([
      run('s1', new RunBuilder().started({ source: 'cron' }).finished().events),
      run('s2', new RunBuilder().started({ source: 'cron' }).fail().finished().events),
      run('s3', new RunBuilder().started({ source: 'webhook' }).finished().events),
    ]);
    expect(rates.get('cron')).toEqual({ successful: 1, settled: 2 });
    expect(rates.get('webhook')).toEqual({ successful: 1, settled: 1 });
  });
});

describe('graduatedTriggerSources', () => {
  // cron: 1 successful / 2 settled; webhook: 1 / 1.
  const runs = [
    run('s1', new RunBuilder().started({ source: 'cron' }).finished().events),
    run('s2', new RunBuilder().started({ source: 'cron' }).fail().finished().events),
    run('s3', new RunBuilder().started({ source: 'webhook' }).finished().events),
  ];

  it('is empty when minRuns is unset or non-positive', () => {
    expect(graduatedTriggerSources(runs, undefined).size).toBe(0);
    expect(graduatedTriggerSources(runs, {}).size).toBe(0);
    expect(graduatedTriggerSources(runs, { minSuccessRate: 0 }).size).toBe(0);
  });

  it('requires settled >= minRuns (equality passes)', () => {
    expect(graduatedTriggerSources(runs, { minRuns: 2 }).has('webhook')).toBe(false);
    expect(graduatedTriggerSources(runs, { minRuns: 1 }).has('webhook')).toBe(true);
  });

  it('requires the success rate (equality passes) and defaults it to 1', () => {
    expect(graduatedTriggerSources(runs, { minRuns: 2 }).has('cron')).toBe(false);
    expect(graduatedTriggerSources(runs, { minRuns: 2, minSuccessRate: 0.6 }).has('cron')).toBe(false);
    expect(graduatedTriggerSources(runs, { minRuns: 2, minSuccessRate: 0.5 }).has('cron')).toBe(true);
    expect(graduatedTriggerSources(runs, { minRuns: 1 }).has('webhook')).toBe(true);
  });
});

describe('formatSourceTrustLine', () => {
  it('appends graduated only when graduated', () => {
    expect(formatSourceTrustLine('cron', { successful: 3, settled: 4 }, false)).toBe(
      'trust source cron: successful 3/4 (n=4)',
    );
    expect(formatSourceTrustLine('cron', { successful: 3, settled: 4 }, true)).toBe(
      'trust source cron: successful 3/4 (n=4) graduated',
    );
  });
});

const PLAN = `# Trust graduation plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build the thing.
    writes: [src/**]
    done: npm run test
\`\`\`
`;

function fixture(overrides: Partial<GuildToolDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-trust-graduation-'));
  const planPath = join(root, 'plan.md');
  writeFileSync(planPath, PLAN, 'utf8');
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'graduation-run',
    runDir: join(root, '.guild', 'runs', 'graduation-run'),
    planPath,
    now: () => 1_700_000_000_000,
    sandboxed: false,
    runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
    changedPaths: async () => [],
    env: {},
    ...overrides,
  };
  return { deps, root };
}

function tools(deps: GuildToolDeps) {
  const pair = createGuildTools(deps);
  return { graph: pair.find((t) => t.name === 'guild_graph')! };
}

function fold(deps: GuildToolDeps) {
  return LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 }).fold();
}

/**
 * Resolved config with `trust` attached directly: on this merged tree the
 * resolver still omits `trust` for an empty config file, so fixtures inject
 * the TrustConfig value (including `graduation`) by reference.
 */
function trustConfig(trust: TrustConfig): GuildhallConfig {
  const { config } = resolveGuildhallConfig([{ source: 'c.jsonc', text: '{}' }]);
  return { ...config, trust };
}

function triggerOrigin(source?: TriggerSource) {
  return (sessionID: string | undefined): RunSummaryTrigger | undefined =>
    source !== undefined && sessionID === 'gm' ? { deliveryId: 'delivery-1', source } : undefined;
}

/** Seed node a's bucket in a sibling run: 5 settled, none one-shot (never finishes). */
async function seedBreachingBucket(deps: GuildToolDeps, root: string): Promise<void> {
  await tools(deps).graph.execute({ action: 'next' }, { sessionID: 'gm' });
  const seeded = fold(deps).nodes.a!;
  const sibling = LedgerStore.open({
    dir: join(root, '.guild', 'runs', 'sibling-bucket'),
    runId: 'sibling-bucket',
    now: () => 0,
  });
  sibling.append('run_started', { planPath: deps.planPath });
  sibling.append('node_added', { spec: seeded.spec, fingerprint: seeded.state.fingerprint! });
  for (let i = 0; i < 5; i += 1) {
    const attempt = i * 2 + 1;
    sibling.append('node_dispatched', { id: 'a', sessionID: `ses_sib_${attempt}`, attempt });
    sibling.append('node_failed', { id: 'a', reason: 'provider' });
    sibling.append('node_dispatched', { id: 'a', sessionID: `ses_sib_${attempt + 1}`, attempt: attempt + 1 });
    sibling.append('gate_result', { id: 'a', exitCode: 0, tampered: false });
    sibling.append('node_done', { id: 'a', provenance: 'direct' });
  }
}

/** One clean finished run for a source: contributes one successful settlement. */
function seedCleanRun(root: string, name: string, source: TriggerSource): void {
  const store = LedgerStore.open({ dir: join(root, '.guild', 'runs', name), runId: name, now: () => 0 });
  store.append('run_started', { trigger: { deliveryId: `delivery-${name}`, source } });
  store.append('run_finished', {});
}

function trustNotes(deps: GuildToolDeps): string[] {
  return LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 })
    .readAll()
    .filter((event) => event.type === 'note_added')
    .map((event) => (event.payload as { text?: string }).text ?? '')
    .filter((text) => text.startsWith('trust gate:'));
}

describe('trust gate with per-source graduation', () => {
  it('a graduated source is briefed despite a breaching bucket; others stay withheld', async () => {
    // Graduated: the run's source (cron) has one clean settled run.
    const graduated = fixture({
      guildhallConfig: trustConfig({ minOneShotRate: 0.5, graduation: { minRuns: 1 } }),
      triggerOriginFor: triggerOrigin('cron'),
    });
    seedCleanRun(graduated.root, 'source-clean', 'cron');
    await seedBreachingBucket(graduated.deps, graduated.root);
    const brief = await tools(graduated.deps).graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    expect(brief.output).not.toContain('trust gate');
    expect(existsSync(join(graduated.deps.runDir, 'nodes', 'a', 'brief.md'))).toBe(true);
    expect(trustNotes(graduated.deps)).toHaveLength(0);

    // Same breaching bucket, source without settled history: withheld as today.
    const ungraduated = fixture({
      guildhallConfig: trustConfig({ minOneShotRate: 0.5, graduation: { minRuns: 1 } }),
      triggerOriginFor: triggerOrigin('webhook'),
    });
    seedCleanRun(ungraduated.root, 'source-clean', 'cron');
    await seedBreachingBucket(ungraduated.deps, ungraduated.root);
    const withheld = await tools(ungraduated.deps).graph.execute(
      { action: 'brief', nodeId: 'a' },
      { sessionID: 'gm' },
    );
    expect(withheld.output).toContain('trust gate');
    expect(existsSync(join(ungraduated.deps.runDir, 'nodes', 'a', 'brief.md'))).toBe(false);
    expect(trustNotes(ungraduated.deps)).toHaveLength(1);

    // Unset graduation: identical refusal.
    const unset = fixture({
      guildhallConfig: trustConfig({ minOneShotRate: 0.5 }),
      triggerOriginFor: triggerOrigin('cron'),
    });
    seedCleanRun(unset.root, 'source-clean', 'cron');
    await seedBreachingBucket(unset.deps, unset.root);
    const stillWithheld = await tools(unset.deps).graph.execute(
      { action: 'brief', nodeId: 'a' },
      { sessionID: 'gm' },
    );
    expect(stillWithheld.output).toContain('trust gate');
    expect(existsSync(join(unset.deps.runDir, 'nodes', 'a', 'brief.md'))).toBe(false);
  });
});

describe('status source trust lines', () => {
  it('appends per-source lines only when graduation is configured', async () => {
    const configured = fixture({
      guildhallConfig: trustConfig({ graduation: { minRuns: 1 } }),
      triggerOriginFor: triggerOrigin('cron'),
    });
    seedCleanRun(configured.root, 'source-clean', 'cron');
    await tools(configured.deps).graph.execute({ action: 'next' }, { sessionID: 'gm' });
    const status = await tools(configured.deps).graph.execute({ action: 'status' }, { sessionID: 'gm' });
    expect(status.output).toContain('trust source cron: successful 1/1 (n=1) graduated');

    const unset = fixture({ triggerOriginFor: triggerOrigin('cron') });
    seedCleanRun(unset.root, 'source-clean', 'cron');
    await tools(unset.deps).graph.execute({ action: 'next' }, { sessionID: 'gm' });
    const plain = await tools(unset.deps).graph.execute({ action: 'status' }, { sessionID: 'gm' });
    expect(plain.output).not.toContain('trust source');
  });
});
