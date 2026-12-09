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
    '0. If the request is ambiguous in a way that changes the plan, stop and ask before planning.',
    '1. Scout the repository read-only: find the files, tests and commands the work touches. Report findings with paths, never guesses.',
    `2. Plan the work as a graph of at most ${QUEST_CAP} nodes and write it to ${options.planPath} in the guild-graph format (docs/spec.md section 4). Give every construct/integrate node a writes list and an allowlisted done command.`,
    '3. Drive it with guild_graph: call `next`, read a brief for every dispatchable node via action "brief", dispatch ALL dispatchable nodes before waiting, then keep calling `next` as reports land.',
    '4. Reconcile every report with guild_report; retry failures within maxAttempts and let impossible nodes skip.',
    '5. Watch for stalls: `next` output may report `nudged:` (the worker was reminded) or `failed: ... (timeout)`. After a timeout failure, stop and ask the user instead of looping.',
    '6. Finish with an evidence report: what changed (paths), which checks ran (done commands and their results), and what is still open (failed or skipped nodes, anything flagged for review).',
    '',
    'Quest rules: done commands are refused unless allowlisted, so rely on allowlisted checks. Stop and ask on unresolvable ambiguity; /stop halts immediately.',
    '',
    'Request:',
    request,
  ].join('\n');
}
