/**
 * Quest prompt template (docs/spec.md section 8): static instructions plus
 * the user's request, never graph state. Also the QuestSessions bound:
 * release/clear eviction, the hard cap, re-marking on a later cue, and the
 * done-command refusal that must keep applying inside a live quest run.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { QUEST_CAP, questPrompt } from '../src/core/quest.ts';
import { MAX_QUEST_SESSIONS, QuestSessions, installQuestHook } from '../src/adapter/quest.ts';
import { createGuildTools, type GuildToolDeps } from '../src/adapter/tools.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

describe('quest prompt', () => {
  it('keeps the request and states the cap, plan path and cue', () => {
    const text = questPrompt('speed up the parser', { planPath: '.guild/plans/q.md' });
    expect(text).toContain('"quest"');
    expect(text).toContain(`${QUEST_CAP} nodes`);
    expect(text).toContain('.guild/plans/q.md');
    expect(text).toContain('guild_report');
    expect(text.endsWith('speed up the parser')).toBe(true);
  });

  it('covers ambiguity, stalls and the evidence report', () => {
    const text = questPrompt('speed up the parser', { planPath: '.guild/plans/q.md' });
    expect(text).toContain('ambiguous');
    expect(text).toContain('stop and ask before planning');
    expect(text).toContain('nudged:');
    expect(text).toContain('(timeout)');
    expect(text).toContain('evidence report');
    expect(text).toContain('done commands and their results');
  });

  it('honors a configured cue word', () => {
    const text = questPrompt('do it', { planPath: 'p.md', cue: 'mission' });
    expect(text).toContain('"mission"');
    expect(text).not.toContain('"quest"');
  });
});

describe('QuestSessions bound and release', () => {
  it('release drops one mark and clear drops all', () => {
    const sessions = new QuestSessions();
    sessions.mark('ses_a');
    sessions.mark('ses_b');
    expect(sessions.size).toBe(2);
    sessions.release('ses_a');
    expect(sessions.isQuest('ses_a')).toBe(false);
    expect(sessions.isQuest('ses_b')).toBe(true);
    sessions.clear();
    expect(sessions.isQuest('ses_b')).toBe(false);
    expect(sessions.size).toBe(0);
  });

  it('evicts the oldest mark past the cap, and re-marking refreshes position', () => {
    const sessions = new QuestSessions(2);
    sessions.mark('ses_a');
    sessions.mark('ses_b');
    sessions.mark('ses_c');
    expect(sessions.size).toBe(2);
    expect(sessions.isQuest('ses_a')).toBe(false);
    expect(sessions.isQuest('ses_b')).toBe(true);
    // Re-marking ses_b makes it newest, so the next overflow evicts ses_c.
    sessions.mark('ses_b');
    sessions.mark('ses_d');
    expect(sessions.isQuest('ses_b')).toBe(true);
    expect(sessions.isQuest('ses_c')).toBe(false);
    expect(sessions.isQuest('ses_d')).toBe(true);
  });

  it('the default cap keeps the set finite', () => {
    const sessions = new QuestSessions();
    for (let i = 0; i < MAX_QUEST_SESSIONS + 1; i += 1) sessions.mark(`ses_${i}`);
    expect(sessions.size).toBe(MAX_QUEST_SESSIONS);
    expect(sessions.isQuest('ses_0')).toBe(false);
    expect(sessions.isQuest(`ses_${MAX_QUEST_SESSIONS}`)).toBe(true);
  });

  it('a released session that cues again re-marks via the prompt hook', () => {
    const sessions = new QuestSessions();
    let handler: ((input: { sessionID: string; prompt: { text: string } }) => void) | undefined;
    const context = {
      session: {
        hook: (name: string, callback: (input: { sessionID: string; prompt: { text: string } }) => void) => {
          if (name === 'prompt') handler = callback;
          return { dispose() {} };
        },
      },
    };
    installQuestHook(context as never, { sessions, planPath: 'C:/repo/.guild/plans/current.md' });
    const fire = (sessionID: string, text: string): string => {
      const prompt = { text };
      handler?.({ sessionID, prompt });
      return prompt.text;
    };

    expect(fire('ses_a', 'quest fix the parser')).toContain('Quest (cue "quest")');
    expect(sessions.isQuest('ses_a')).toBe(true);
    sessions.release('ses_a');
    expect(sessions.isQuest('ses_a')).toBe(false);
    // The existing prompt hook is the re-mark path: cueing again marks anew.
    expect(fire('ses_a', 'quest fix the other parser')).toContain('Quest (cue "quest")');
    expect(sessions.isQuest('ses_a')).toBe(true);
  });
});

describe('quest done-command refusal across mark release', () => {
  const PLAN = `# Quest plan

\`\`\`guild-graph
nodes:
  - id: build
    role: construct
    goal: Touch code.
    writes: [src/**]
    done: make deploy
\`\`\`
`;

  function fixture(sessions: QuestSessions) {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-quest-sessions-'));
    const planPath = join(root, 'plan.md');
    writeFileSync(planPath, PLAN, 'utf8');
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{ "integrations": { "sandbox": "off" } }', 'utf8');
    const deps: GuildToolDeps = {
      workspaceRoot: root,
      runId: 'test-run',
      runDir: join(root, '.guild', 'runs', 'test-run'),
      planPath,
      sandboxed: true, // a sandbox alone would only ask; quest refuses outright
      // Probe-aware (backlog #6): baseline probe (probe.log) fails, report gate passes.
      runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
      changedPaths: async () => [],
      env: {},
      quest: (sessionID) => sessions.isQuest(sessionID),
    };
    const tools = createGuildTools(deps);
    const fold = () => LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 }).fold();
    return { deps, graph: tools[0]!, report: tools[1]!, fold };
  }

  it('refuses a non-allowlisted done command while the quest mark is live', async () => {
    const sessions = new QuestSessions();
    sessions.mark('gm');
    const { graph, report, fold } = fixture(sessions);
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(fold().quest).toBe(true);
    expect(sessions.isQuest('gm')).toBe(true);
    const out = await report.execute({ nodeId: 'build', status: 'done', summary: 'done' }, { sessionID: 'gm' });
    expect(out.output).toContain('failed');
    expect(fold().nodes.build!.state.state).toBe('failed');
  });

  it('still refuses from an unmarked worker session after the mark is released post-seed', async () => {
    // The safety proof behind plugin.ts releasing the mark at
    // session.deleted (the only wired release; no completed-tool-call
    // path releases a mark): once the run seeded its ledger quest flag,
    // workers (never cue-marked) are refused via run.quest, with or
    // without the live mark.
    const sessions = new QuestSessions();
    sessions.mark('gm');
    const { graph, report, fold } = fixture(sessions);
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    expect(fold().quest).toBe(true);
    sessions.release('gm');
    expect(sessions.isQuest('gm')).toBe(false);
    const out = await report.execute(
      { nodeId: 'build', status: 'done', summary: 'done' },
      { sessionID: 'worker-a' },
    );
    expect(out.output).toContain('failed');
    expect(fold().nodes.build!.state.state).toBe('failed');
  });
});
