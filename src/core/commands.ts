/**
 * `/plan` and `/execute` command templates (docs/spec.md sections 4 and 8).
 * Static text like the quest prompt: graph state never appears here, only in
 * tool results. Plan paths are configuration, not run state.
 */
import { join } from 'node:path';

/** Plan names double as file names and run ids, so they stay slug-shaped. */
const PLAN_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export function isPlanName(value: string): boolean {
  return PLAN_NAME.test(value);
}

export interface PlanCommandArgs {
  /** Plan slug from the first argument token, or null when none was given. */
  name: string | null;
  /** The rest of the /plan prompt: the work to plan. */
  request: string;
}

/**
 * Parse `/plan <name> <request...>`. When the first token is not slug-shaped
 * the whole text is the request and the interview agrees a name instead.
 */
export function parsePlanArgs(text: string): PlanCommandArgs {
  const trimmed = text.trim();
  if (!trimmed) return { name: null, request: '' };
  const [first = '', ...rest] = trimmed.split(/\s+/);
  if (isPlanName(first)) return { name: first, request: rest.join(' ') };
  return { name: null, request: trimmed };
}

/** Parse `/execute <name>`; null when no usable name was given. */
export function parseExecuteArgs(text: string): { name: string | null } {
  const [first = ''] = text.trim().split(/\s+/);
  return { name: isPlanName(first) ? first : null };
}

/** The plan file a name refers to under the plans directory. */
export function planFilePath(plansDir: string, name: string): string {
  return join(plansDir, `${name}.md`);
}

export interface PlanPromptArgs {
  name: string | null;
  request: string;
}

export interface PlanPromptOptions {
  plansDir: string;
  /** Node cap for one plan file; /plan uses the configured caps (default 24). */
  maxNodes?: number;
}

export function planPrompt(args: PlanPromptArgs, options: PlanPromptOptions): string {
  const maxNodes = options.maxNodes ?? 24;
  const target = args.name
    ? planFilePath(options.plansDir, args.name)
    : join(options.plansDir, '<name>.md');
  return [
    'Plan mode (/plan): interview the user, then write a validated Guildhall plan file. Do not execute it.',
    '',
    `1. Interview first (the interview skill): classify the request, then ask one question at a time with the recommended option first - use the question tool for selectable questions when it is available, plain text otherwise - and do your own fact-finding for repo questions. Capture the shared understanding (intended outcome, constraints, success criteria) before designing; for architectural depth, consider 2-3 approaches with a recommendation before settling the design. Get explicit approval of the settled design before writing the plan: a hard approval gate. Self-review the plan (placeholders, contradictions, scope creep) before writing or handing it over. If the request below already settles the frontier, state your assumptions and proceed without unnecessary questions.`,
    `2. Agree the plan name with the user${args.name ? ` (given: ${args.name})` : ''} and write ${target}: readable Markdown plus exactly one \`\`\`guild-graph fenced block holding YAML nodes (the to-graph skill has the node rules). A scout node first for anything unknown; construct nodes with the narrowest true writes sets; dependsOn only for real data dependencies; at most ${maxNodes} nodes.`,
    '3. Validate before handing over: re-read the file and check every parser rule yourself - unique ids, every dependsOn id exists, no cycles or self-dependencies, scout writes empty, protected disjoint from writes, a done command on every construct/integrate node unless risk is high, and every done command matching the allowlist (package scripts like `npm run test`, vitest, jest, tsc, eslint, pytest, go test, cargo test). Fix the YAML until it passes; never hand over a plan guild_graph would reject.',
    '4. Warn explicitly about every construct/integrate node still on the default writes `**`: say that `**` overlaps every other write set, so those nodes serialize and nothing runs in parallel, and narrow the sets where the work allows.',
    '5. Show the user every done command for review (node id: command), plus the node list with roles and dependencies. End by naming the plan file and telling the user to run `/execute <name>`.',
    '',
    'Request:',
    args.request || '(no request given - interview the user for the goal)',
  ].join('\n');
}

export interface ExecutePromptOptions {
  plansDir: string;
}

export function executePrompt(name: string, options: ExecutePromptOptions): string {
  const planPath = planFilePath(options.plansDir, name);
  return [
    `Execute mode (/execute): run the Guildhall plan ${name} at ${planPath} to completion.`,
    '',
    `1. Pass plan: "${name}" on every guild_graph and guild_report call so the tools load ${planPath} and its run ledger.`,
    '2. Drive the graph: guild_graph next, then for each dispatchable node take its brief (guild_graph brief), dispatch a subagent whose agent matches the node role (scout nodes use scout, construct/integrate use construct) with the brief as its prompt. Dispatch every dispatchable node before waiting; workers report with guild_report. Reconcile reports and retry within maxAttempts.',
    '3. If guild_graph rejects the plan, stop and relay the parser issue list exactly as returned - do not guess-fix the plan and do not dump a stack trace. Same when the plan file cannot be read: report the path and the error, then stop.',
    '4. Loop until guild_graph status shows every node terminal (done, failed, skipped or cancelled). Never edit files yourself.',
    '5. Finish with a summary of the outcome: one line per node (state, attempts, the done evidence or failure reason), plus anything still open.',
  ].join('\n');
}

/** Shown (via the session prompt) when /execute is invoked without a name. */
export function executeUsageText(plansDir: string): string {
  return [
    'Guildhall /execute needs a plan name: `/execute <name>` loads the plan at '
      + `${join(plansDir, '<name>.md')}.`,
    'Tell the user which plans exist under the plans directory (or that none do yet, and that /plan writes one), then stop.',
  ].join('\n');
}
