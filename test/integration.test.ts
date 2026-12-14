/**
 * Integration matrix (docs/spec.md section 12, issue #2): the diamond plan
 * runs end to end through the adapter tools under one port configuration,
 * selected by GUILD_INTEGRATION:
 *
 *   off       null Sandbox + null Workspace (shared tree)
 *   sandbox   injected Sandbox only
 *   workspace injected isolated Workspace only
 *   all       both ports injected
 *
 * The real agentbox/Antakarsa providers land in #12/#13; until then the
 * injected fakes exercise the same seams. Every leg asserts the DAG
 * invariants (a node is dispatched only after its dependencies are done)
 * and that the recorded `degradation` events match the ports in use.
 * CI runs one leg per matrix cell; locally the default leg is `off`.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGuildTools, type GuildToolDeps } from '../src/adapter/tools.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

const PLAN = `# Diamond plan

\`\`\`guild-graph
nodes:
  - id: s
    role: scout
    goal: Report the required marker contents.
  - id: a
    role: construct
    dependsOn: [s]
    goal: Create alpha.txt.
    writes: [a.txt]
    done: npm run test-a
  - id: b
    role: construct
    dependsOn: [s]
    goal: Create beta.txt.
    writes: [b.txt]
    done: npm run test-b
  - id: merge
    role: integrate
    dependsOn: [a, b]
    goal: Verify both markers.
    writes: []
    done: npm run test-all
\`\`\`
`;

const LEGS = {
  off: { sandboxed: false, isolated: false, degradations: ['no_sandbox', 'no_workspace_isolation'] },
  sandbox: { sandboxed: true, isolated: false, degradations: ['no_workspace_isolation'] },
  workspace: { sandboxed: false, isolated: true, degradations: ['no_sandbox'] },
  all: { sandboxed: true, isolated: true, degradations: [] as string[] },
} as const;

type LegName = keyof typeof LEGS;

function legName(): LegName {
  const raw = process.env.GUILD_INTEGRATION ?? 'off';
  if (!(raw in LEGS)) throw new Error(`unknown GUILD_INTEGRATION leg: ${raw}`);
  return raw as LegName;
}

describe(`integration matrix (leg: ${legName()})`, () => {
  it('completes the diamond with degradations matching the ports in use', async () => {
    const leg = LEGS[legName()];
    const root = mkdtempSync(join(tmpdir(), 'guildhall-integration-'));
    const planPath = join(root, 'plan.md');
    writeFileSync(planPath, PLAN, 'utf8');
    const changed: string[] = [];
    let clock = 0;
    const deps: GuildToolDeps = {
      workspaceRoot: root,
      runId: 'integration',
      runDir: join(root, '.guild', 'runs', 'integration'),
      planPath,
      now: () => {
        clock += 1;
        return 1_700_000_000_000 + clock;
      },
      sandboxed: leg.sandboxed,
      isolated: leg.isolated,
      // Probe-aware (backlog #6): baseline probe (probe.log) fails, report gate passes.
      runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
      changedPaths: async () => changed,
      env: {},
    };
    const tools = createGuildTools(deps);
    const graph = tools.find((candidate) => candidate.name === 'guild_graph')!;
    const report = tools.find((candidate) => candidate.name === 'guild_report')!;

    async function runNode(id: string, files: string[]): Promise<void> {
      const brief = await graph.execute({ action: 'brief', nodeId: id }, {});
      expect(brief.output).toContain(`# Task ${id} `);
      changed.push(...files);
      const outcome = await report.execute({ nodeId: id, status: 'done', summary: `${id} complete` }, {});
      if (outcome.output.includes('flagged for independent review')) {
        // Unsandboxed legs flag every done verdict for review (issue #10).
        const review = await graph.execute(
          { action: 'review', nodeId: id, verdict: 'approve', summary: 'integration review' },
          {},
        );
        expect(review.output).toContain(`node ${id}: review approved`);
      } else {
        expect(outcome.output).toContain(`node ${id}: done`);
      }
    }

    const first = await graph.execute({ action: 'next' }, {});
    expect(first.output).toContain('dispatchable: s');
    await runNode('s', []);

    const second = await graph.execute({ action: 'next' }, {});
    expect(second.output).toContain('dispatchable: a, b');
    await runNode('a', ['a.txt']);
    await runNode('b', ['b.txt']);

    const third = await graph.execute({ action: 'next' }, {});
    expect(third.output).toContain('dispatchable: merge');
    await runNode('merge', []);

    const status = await graph.execute({ action: 'status' }, {});
    expect(status.output).toContain(`degradations: ${leg.degradations.join(', ') || '-'}`);

    const store = LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 });
    const run = store.fold();
    for (const id of ['s', 'a', 'b', 'merge']) {
      expect(run.nodes[id]!.state.state, `node ${id}`).toBe('done');
      expect(run.nodes[id]!.state.attempts, `node ${id} attempts`).toBe(1);
    }
    expect(run.degradations).toEqual(leg.degradations);

    // DAG invariants over the raw log: contiguous seqs, and every dispatch
    // happens after all of its dependencies' completions.
    const events = store.readAll();
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    const indexOf = (type: string, nodeId: string) =>
      events.findIndex(
        (event) => event.type === type && (event.payload as { id?: string }).id === nodeId,
      );
    const depsOf: Record<string, string[]> = { s: [], a: ['s'], b: ['s'], merge: ['a', 'b'] };
    for (const [id, dependencies] of Object.entries(depsOf)) {
      const dispatched = indexOf('node_dispatched', id);
      expect(dispatched, `${id} dispatched`).toBeGreaterThanOrEqual(0);
      for (const dependency of dependencies) {
        const done = indexOf('node_done', dependency);
        expect(done, `${dependency} done before ${id}`).toBeGreaterThanOrEqual(0);
        expect(dispatched, `${id} dispatched only after ${dependency} done`).toBeGreaterThan(done);
      }
    }
    const gates = events.filter((event) => event.type === 'gate_result');
    expect(gates).toHaveLength(3);
    for (const gate of gates) expect((gate.payload as { exitCode?: number }).exitCode).toBe(0);
    const degradationKinds = events
      .filter((event) => event.type === 'degradation')
      .map((event) => (event.payload as { kind?: string }).kind);
    expect(degradationKinds).toEqual(leg.degradations);
  });
});
