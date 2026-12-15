import './fixture-home.ts';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GUILD_AGENTS } from '../src/adapter/agents.ts';
import { createGuildTools, type GuildToolDeps } from '../src/adapter/tools.ts';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-no-plan-'));
  const runDir = join(root, '.guild', 'runs', 'test-run');
  const planPath = join(root, 'plan.md');
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'test-run',
    runDir,
    planPath,
  };
  const graph = createGuildTools(deps).find((tool) => tool.name === 'guild_graph')!;
  return { root, runDir, planPath, deps, graph };
}

describe('guild_graph with no plan', () => {
  it('next and status return the graceful message without throwing', async () => {
    const { graph, planPath } = fixture();
    for (const action of ['next', 'status'] as const) {
      const out = await graph.execute({ action }, {});
      expect(out.output).toContain('no Guildhall plan');
      expect(out.output).toContain('test-run');
      expect(out.output).toContain(planPath);
      expect(out.output).toContain('nothing to dispatch');
      expect(out.output).toContain('Do not retry guild_graph');
      expect(out.output).not.toContain('ENOENT');
    }
  });

  it('brief and review return the same graceful message', async () => {
    const { graph } = fixture();
    const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, {});
    expect(brief.output).toContain('no Guildhall plan');
    expect(brief.output).toContain('nothing to dispatch');
    const review = await graph.execute({ action: 'review', nodeId: 'a', verdict: 'approve' }, {});
    expect(review.output).toBe(brief.output);
  });

  it('names the resolved plan for a named missing plan', async () => {
    const { graph, root } = fixture();
    const out = await graph.execute({ action: 'next', plan: 'missing-plan' }, {});
    expect(out.output).toContain('no Guildhall plan for run missing-plan');
    expect(out.output).toContain(join(root, 'missing-plan.md'));
  });

  it('a repeated next returns the same message, creates no run dir, and appends nothing', async () => {
    const { graph, runDir } = fixture();
    const first = await graph.execute({ action: 'next' }, {});
    const second = await graph.execute({ action: 'next' }, {});
    expect(second.output).toBe(first.output);
    expect(existsSync(runDir)).toBe(false);
  });

  it('still surfaces errors from an existing but unreadable plan path', async () => {
    const { graph, planPath } = fixture();
    mkdirSync(planPath);
    await expect(graph.execute({ action: 'next' }, {})).rejects.toThrow();
  });
});

describe('guildmaster prompt no-plan guard', () => {
  it('tells the guildmaster not to loop on guild_graph when there is no plan', () => {
    const system = GUILD_AGENTS['guildmaster']!.system;
    expect(system).toContain('in-progress run');
    expect(system).toContain('without calling guild_graph');
    expect(system).toContain('never repeat');
    expect(system).toContain('no plan');
    expect(system).toContain('nothing dispatchable');
  });
});
