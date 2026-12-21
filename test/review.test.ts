/**
 * Independent review flow (issue #10): flagged done verdicts park the node in
 * `verifying`; the arbiter subagent approves or rejects through guild_graph
 * action "review". Unsandboxed runs always review.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBriefPrompt } from '../src/adapter/dispatch.ts';
import { createGuildTools, type GuildToolDeps } from '../src/adapter/tools.ts';
import { resolveGuildhallConfig } from '../src/core/config.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

const PLAN = `# Review plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build the thing.
    writes: [src/**]
    done: npm run test
\`\`\`
`;

const MEASURABLE_PLAN = `# Review plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build the thing with coverage.
    writes: [src/**]
    done: npm run test
    metric: test coverage
    target: 90%
    threshold: ">= 90%"
\`\`\`
`;

const HIGH_RISK_PLAN = `# Review plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build the risky thing.
    risk: high
    writes: [src/**]
    done: npm run test
\`\`\`
`;

interface Fixture {
  deps: GuildToolDeps;
  root: string;
  changed: string[];
  setClock: (ms: number) => void;
}

function fixture(plan = PLAN, overrides: Partial<GuildToolDeps> = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-review-'));
  const planPath = join(root, 'plan.md');
  writeFileSync(planPath, plan, 'utf8');
  const changed: string[] = [];
  let clockMs = 1_700_000_000_000;
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'review-run',
    runDir: join(root, '.guild', 'runs', 'review-run'),
    planPath,
    now: () => clockMs,
    sandboxed: false,
    // Probe-aware (backlog #6): baseline probe (probe.log) fails, report gate passes.
    runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
    changedPaths: async () => changed,
    env: {},
    ...overrides,
  };
  return { deps, root, changed, setClock: (ms) => (clockMs = ms) };
}

function tools(deps: GuildToolDeps) {
  const pair = createGuildTools(deps);
  return {
    graph: pair.find((t) => t.name === 'guild_graph')!,
    report: pair.find((t) => t.name === 'guild_report')!,
  };
}

function fold(deps: GuildToolDeps) {
  return LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 }).fold();
}

/** Drive node a to a flagged verifying verdict. */
async function flagNode(deps: GuildToolDeps, changed: string[]) {
  const { graph, report } = tools(deps);
  await graph.execute({ action: 'next' }, { sessionID: 'gm' });
  await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
  changed.push('src/thing.ts');
  const outcome = await report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, { sessionID: 'worker-a' });
  return { graph, report, outcome };
}

describe('independent review (issue #10)', () => {
  it('flags unsandboxed done verdicts and surfaces the arbiter on next', async () => {
    const { deps, changed } = fixture();
    const { outcome } = await flagNode(deps, changed);
    expect(outcome.output).toContain('node a: reported done - flagged for independent review');
    expect(outcome.output).toContain('agent arbiter');
    expect(fold(deps).nodes.a!.state.state).toBe('verifying');

    const { graph } = tools(deps);
    const next = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(next.output).toContain('review: a agent=arbiter');
    const status = await graph.execute({ action: 'status' }, { sessionID: 'gm' });
    expect(status.output).toContain('review=pending');
  });

  it('composes a review brief with the original brief and report as data', async () => {
    const { deps, changed } = fixture();
    const { graph } = await flagNode(deps, changed);
    const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'arbiter-session' });
    expect(brief.output).toContain('# Review a (arbiter, deep tier)');
    expect(brief.output).toContain('<data source="a/brief.md" kind="report">');
    expect(brief.output).toContain('<data source="a/report.md" kind="report">');
    expect(brief.output).toContain('built it');
    expect(brief.output).toContain('action "review"');
    expect(brief.output).toContain('verdict "approve" or "reject"');
    expect(existsSync(join(deps.runDir, 'nodes', 'a', 'review.md'))).toBe(true);
  });

  it('surfaces the Measure line in the review brief after the done line', async () => {
    const { deps, changed } = fixture(MEASURABLE_PLAN);
    const { graph } = await flagNode(deps, changed);
    const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'arbiter-session' });
    expect(brief.output).toContain('- Measure: test coverage; target: 90%; threshold: >= 90%');
    // The review brief appends it after its own Done command line (the
    // original brief block, which also carries it, appears earlier).
    const doneLineIdx = brief.output.indexOf('Done command:');
    const reviewMeasureIdx = brief.output.indexOf('- Measure:', doneLineIdx);
    expect(doneLineIdx).toBeGreaterThanOrEqual(0);
    expect(reviewMeasureIdx).toBeGreaterThan(doneLineIdx);
  });

  it('approve completes the node and finishes the run', async () => {
    const { deps, changed } = fixture();
    const { graph } = await flagNode(deps, changed);
    const out = await graph.execute(
      { action: 'review', nodeId: 'a', verdict: 'approve', summary: 'looks correct' },
      { sessionID: 'arbiter-session' },
    );
    expect(out.output).toContain('node a: review approved by arbiter');
    expect(out.output).toContain('run finished');
    const run = fold(deps);
    expect(run.nodes.a!.state.state).toBe('done');
    expect(run.finished).toBe(true);
    const summary = JSON.parse(readFileSync(join(deps.runDir, 'summary.json'), 'utf8')) as {
      nodes: Record<string, { state: string }>;
    };
    expect(summary.nodes.a!.state).toBe('done');
  });

  it('reject fails the node and the attempt rules allow a retry', async () => {
    const { deps, changed } = fixture();
    const { graph } = await flagNode(deps, changed);
    const out = await graph.execute(
      { action: 'review', nodeId: 'a', verdict: 'reject', summary: 'wrong file touched' },
      { sessionID: 'arbiter-session' },
    );
    expect(out.output).toContain('node a: review rejected by arbiter');
    const run = fold(deps);
    expect(run.nodes.a!.state.state).toBe('failed');
    expect(run.nodes.a!.state.reason).toBe('failed');
    const next = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(next.output).toContain('retry: a');
    // Backlog #4: the worker retry brief carries the review rejection note.
    const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    expect(brief.output).toContain('## Previous attempt (attempt 1, failed: failed)');
    expect(brief.output).toContain('kind="prior-failure"');
    expect(brief.output).toContain('review rejected by');
    expect(brief.output).toContain('wrong file touched');
  });

  it('sandboxed clean nodes finish without review', async () => {
    const { deps, changed } = fixture(PLAN, { sandboxed: true });
    const { graph, report } = tools(deps);
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    changed.push('src/thing.ts');
    const outcome = await report.execute({ nodeId: 'a', status: 'done', summary: 'built it' }, { sessionID: 'worker-a' });
    expect(outcome.output).toContain('node a: done');
    expect(fold(deps).nodes.a!.state.state).toBe('done');
  });

  it('high-risk nodes are flagged even when sandboxed', async () => {
    const { deps, changed } = fixture(HIGH_RISK_PLAN, { sandboxed: true });
    const { outcome } = await flagNode(deps, changed);
    expect(outcome.output).toContain('flagged for independent review');
    // The reasons live in the ledger note, not the tool output.
    const store = LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 });
    const notes = store
      .readAll()
      .filter((event) => event.type === 'note_added')
      .map((event) => (event.payload as { text?: string }).text ?? '');
    expect(notes.some((text) => text.includes('review required') && text.includes('high risk'))).toBe(true);
    expect(fold(deps).nodes.a!.state.state).toBe('verifying');
  });

  it('arbiter disabled settles done without review', async () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'test.jsonc',
        text: '{ "agents": { "arbiter": false }, "presets": { "default": {} } }',
      },
    ]);
    const { deps, changed } = fixture(PLAN, { guildhallConfig: config });
    const { outcome } = await flagNode(deps, changed);
    expect(outcome.output).toContain('node a: done (review unavailable: arbiter disabled)');
    expect(fold(deps).nodes.a!.state.state).toBe('done');
  });

  it('status reports per-bucket one-shot trust from sibling run history (report-only)', async () => {
    const { deps, root } = fixture();
    const { graph } = tools(deps);
    // Seed the current run so its spec + fingerprint are on disk.
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    const seeded = fold(deps).nodes.a!;
    expect(seeded.state.fingerprint).toBeDefined();

    // A sibling run dir (same planPath in run_started) with history: one
    // clean one-shot settlement, then a post-epoch provider failure that
    // settles on a later attempt (denominator only).
    const sibling = LedgerStore.open({
      dir: join(root, '.guild', 'runs', 'sibling-1'),
      runId: 'sibling-1',
      now: () => 0,
    });
    sibling.append('run_started', { planPath: deps.planPath });
    sibling.append('node_added', { spec: seeded.spec, fingerprint: seeded.state.fingerprint! });
    sibling.append('node_dispatched', { id: 'a', sessionID: 'ses_sib_1', attempt: 1 });
    sibling.append('gate_result', { id: 'a', exitCode: 0, tampered: false });
    sibling.append('node_done', { id: 'a', provenance: 'direct' });
    sibling.append('run_epoch', { epoch: 1 });
    sibling.append('node_dispatched', { id: 'a', sessionID: 'ses_sib_2', attempt: 2 });
    sibling.append('node_failed', { id: 'a', reason: 'provider' });
    sibling.append('node_dispatched', { id: 'a', sessionID: 'ses_sib_3', attempt: 3 });
    sibling.append('gate_result', { id: 'a', exitCode: 0, tampered: false });
    sibling.append('node_done', { id: 'a', provenance: 'direct' });

    // A corrupt sibling must be skipped, never thrown from status.
    const brokenDir = join(root, '.guild', 'runs', 'broken');
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, 'events.jsonl'), 'not json\n', 'utf8');

    // Backlog #7: two identical deterministic verdict notes in the sibling
    // become a correction candidate, and the sibling's two layer-less
    // gate_results derive to script (the plan's done is `npm run test`).
    sibling.append('note_added', { nodeId: 'a', text: 'done command exited 1; output: /tmp/done.log' });
    sibling.append('note_added', { nodeId: 'a', text: 'done command exited 1; output: /tmp/done.log' });

    const status = await graph.execute({ action: 'status' }, { sessionID: 'gm' });
    expect(status.output).toContain('trust a: one-shot 1/2 (n=2)');
    expect(status.output).toContain('gates: static-analysis=0 verification=0 script=2 unknown=0');
    expect(status.output).toContain('correction candidate a: same failure 2x - consider a script node');
  });

  it('stamps the classified gate layer on the report gate_result (backlog #7)', async () => {
    for (const [done, layer] of [
      ['tsc --noEmit', 'static-analysis'],
      ['npm run eval-check', 'script'],
    ] as const) {
      const plan = `# Layer plan\n\n\`\`\`guild-graph\nnodes:\n  - id: a\n    role: construct\n    goal: Build.\n    writes: [src/**]\n    done: ${done}\n\`\`\`\n`;
      const { deps, changed } = fixture(plan, { sandboxed: true });
      const { outcome } = await flagNode(deps, changed);
      expect(outcome.output).toContain('node a: done');
      const store = LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 });
      const gates = store
        .readAll()
        .filter((e) => e.type === 'gate_result')
        .map((e) => e.payload as { layer?: string });
      expect(gates).toHaveLength(1);
      expect(gates[0]).toMatchObject({ layer, exitCode: 0, tampered: false });
    }
  });

  it('writes no gate_result for a policy-refused done command (backlog #7)', async () => {
    const plan = PLAN.replace('done: npm run test', 'done: make deploy');
    const { deps, changed } = fixture(plan);
    const { graph, report } = tools(deps);
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    // The baseline probe withholds the brief here; the report still runs
    // the gate path, which refuses without evidence — so no gate_result.
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    changed.push('src/thing.ts');
    await report.execute({ nodeId: 'a', status: 'done', summary: 'deployed' }, { sessionID: 'worker-a' });
    const store = LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 });
    expect(store.readAll().filter((e) => e.type === 'gate_result')).toHaveLength(0);
  });

  it('reviews are only accepted for nodes awaiting review', async () => {
    const { deps } = fixture();
    const { graph } = tools(deps);
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await expect(
      graph.execute({ action: 'review', nodeId: 'a', verdict: 'approve', summary: 'too soon' }, { sessionID: 'r' }),
    ).rejects.toThrow(/not awaiting review/);
  });

  it('rejects invalid verdicts', async () => {
    const { deps, changed } = fixture();
    const { graph } = await flagNode(deps, changed);
    await expect(
      graph.execute({ action: 'review', nodeId: 'a', verdict: 'maybe', summary: 'unsure' }, { sessionID: 'r' }),
    ).rejects.toThrow(/verdict/);
  });

  it('a stalled review nudges twice then fails with timeout', async () => {
    const plan = `# Stall plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build the thing.
    writes: [src/**]
    done: npm run test
    maxAttempts: 1
\`\`\`
`;
    const fx = fixture(plan);
    const { deps, changed } = fx;
    const { graph } = await flagNode(deps, changed);
    const t0 = 1_700_000_000_000;

    fx.setClock(t0 + 11 * 60_000);
    const first = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(first.output).toContain('nudged: a (1/2)');

    fx.setClock(t0 + 22 * 60_000);
    const second = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(second.output).toContain('nudged: a (2/2)');

    fx.setClock(t0 + 33 * 60_000);
    const third = await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(third.output).toContain('failed: a (timeout');
    const run = fold(deps);
    expect(run.nodes.a!.state.state).toBe('failed');
    expect(run.nodes.a!.state.reason).toBe('timeout');
    // Backlog #4: a stall timeout now carries a failure note for re-briefing.
    expect(run.nodes.a!.state.lastFailureNote).toContain('timeout');
  });

  it('parses a review brief head for tier picking', () => {
    const parsed = parseBriefPrompt('# Review a (arbiter, deep tier)\n\nbody');
    expect(parsed?.nodeId).toBe('a');
    expect(parsed?.tier).toBe('deep');
  });

  it('the legacy agents.reviewer alias disables the arbiter and settles done without review', async () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'test.jsonc',
        text: '{ "agents": { "reviewer": false }, "presets": { "default": {} } }',
      },
    ]);
    expect(config.agents.arbiter).toBe(false);
    const { deps, changed } = fixture(PLAN, { guildhallConfig: config });
    const { outcome } = await flagNode(deps, changed);
    expect(outcome.output).toContain('review unavailable');
    expect(outcome.output).toContain('node a: done');
    const run = fold(deps);
    expect(run.nodes.a!.state.state).toBe('done');
    const store = LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 });
    const notes = store
      .readAll()
      .filter((event) => event.type === 'note_added')
      .map((event) => (event.payload as { text?: string }).text ?? '');
    expect(notes.some((text) => text.includes('review unavailable'))).toBe(true);
  });
});
