/**
 * Quest mode instructions (docs/spec.md section 8). Static text: graph state
 * never appears here, only in tool results. The cue word and plan path are
 * configuration, not run state.
 */

/** Quest runs are capped tighter than an explicit /plan + /execute session. */
export const QUEST_CAP = 12;

export interface QuestPromptOptions {
  /** Configured cue word (default "quest"). */
  cue?: string;
  /** Where the quest's plan file is written. */
  planPath: string;
}

export function questPrompt(request: string, options: QuestPromptOptions): string {
  const cue = options.cue ?? 'quest';
  return [
    `Quest (cue "${cue}"): run this request end to end as a Guildhall graph.`,
    '',
    '1. Scout the repository read-only: find the files, tests and commands the work touches.',
    `2. Plan the work as a graph of at most ${QUEST_CAP} nodes and write it to ${options.planPath} in the guild-graph format (docs/spec.md section 4).`,
    '3. Drive it with guild_graph: call `next`, then for each dispatchable node dispatch `node:<id>` and read its brief.',
    '4. Reconcile every report with guild_report; retry failures within maxAttempts and let impossible nodes skip.',
    '5. Finish with an evidence report: what changed, which checks ran, and what is still open.',
    '',
    'Quest rules: done commands are refused unless allowlisted, so rely on allowlisted checks. Stop and ask on unresolvable ambiguity; /stop halts immediately.',
    '',
    'Request:',
    request,
  ].join('\n');
}
