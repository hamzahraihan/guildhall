/**
 * Guildhall tool definitions: `guild_graph` and `guild_report`.
 * See docs/spec.md sections 10-11. This module is host-facing glue: the
 * domain logic lives in src/core, and plugin.ts registers these tools with
 * the OpenCode v2 tool editor (docs/m0-contract.md).
 *
 * The tool shape here structurally mirrors the host's `Tool.Info` so the
 * logic stays testable without a running host:
 *   { name, input (JSON Schema), output (JSON Schema), description,
 *     execute(input, ctx) -> Result }
 *
 * Two live-run findings are baked in (issue #1):
 * - The host rejects tool results when no `output` schema is declared, so
 *   both tools declare one even though the result is a plain string.
 * - Ledger appends are serialized through a promise chain: parallel worker
 *   reports otherwise open the store at the same seq and duplicate it,
 *   which bricks later opens ("ledger out of order"). The done command
 *   itself runs outside the lock so reports still overlap their gates.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { composeBrief, type BriefNote } from '../core/brief.ts';
import { isPlanName, planFilePath } from '../core/commands.ts';
import type { Caps } from '../core/caps.ts';
import type { GuildhallConfig } from '../core/config.ts';
import { decideDone } from '../core/done-policy.ts';
import { fingerprintNode } from '../core/fingerprint.ts';
import { dispatch, next, reportReceived, verify } from '../core/graph.ts';
import { LedgerStore } from '../core/ledger/store.ts';
import { parsePlanFile, type PlanLimits } from '../core/plan.ts';
import { doneOutputPath, nullSandbox } from '../core/ports.ts';
import { QUEST_CAP } from '../core/quest.ts';
import { redactText, redactValue } from '../core/redact.ts';
import { judgeReport, type DoneEvidence, type ReportVerdict } from '../core/report.ts';
import { MAX_STALL_NUDGES, stallActions } from '../core/stall.ts';
import { chainExhausted, providerFailureCounts } from '../core/tiers.ts';
import { isTerminal, type NodeRecord, type NodeSpec, type Plan, type RunState } from '../core/types.ts';

/** Minimal context a tool needs; the host passes a superset. */
export interface GuildToolContext {
  sessionID?: string;
}

export interface GuildToolResult {
  output: string;
}

/** Structural mirror of the host's Tool.Info (see docs/m0-contract.md). */
export interface GuildTool {
  name: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  description: string;
  execute(input: Record<string, unknown>, ctx: GuildToolContext): Promise<GuildToolResult>;
}

export interface GuildToolDeps {
  /** Workspace root the nodes edit. */
  workspaceRoot: string;
  /** Run directory, `.guild/runs/<runId>`. */
  runDir: string;
  /** Plan file the run follows. */
  planPath: string;
  /** Run id recorded in ledger events. */
  runId: string;
  /** Plans directory for named-plan routing (`/execute <name>`); falls back to planPath's dir. */
  plansDir?: string;
  /** Runs directory for named-plan routing; falls back to runDir's parent. */
  runsDir?: string;
  now?: () => number;
  /** Sandbox capability flag from the ports (section 15). */
  sandboxed?: boolean;
  /** Quest runs refuse non-allowlisted done commands outright; a function checks per session. */
  quest?: boolean | ((sessionID: string | undefined) => boolean);
  doneAllowlist?: readonly string[];
  /** Runs the done command in the current workspace. Defaults to the null sandbox. */
  runCommand?: (command: string, outputPath: string) => Promise<number>;
  /**
   * Delivers a stall nudge to a worker session. The plugin wires this to the
   * host session prompt; when absent, nudges are ledger-only (issue #6).
   */
  nudgeSession?: (sessionID: string, text: string) => Promise<void>;
  /**
   * Model the tier-dispatch tracker bound to a worker session (issue #7).
   * Recorded on this attempt's `node_dispatched` so status shows the model
   * that actually ran, including after a fallback retry.
   */
  modelForSession?: (sessionID: string) => string | undefined;
  /** Changed paths in the workspace. Defaults to `git status --porcelain`. */
  changedPaths?: () => Promise<string[]>;
  /** True when the workspace gives each node an isolated tree. */
  isolated?: boolean;
  /**
   * Ledger serializer shared with the tier-dispatch hooks (issue #7), so
   * provider-failure marks cannot race tool appends. Defaults to a fresh one.
   */
  serialize?: Serializer;
  env?: Record<string, string | undefined>;
  /** Run caps from guildhall.jsonc: maxNodes bounds plan parsing, maxAttempts is the per-node default. */
  caps?: Caps;
  /** Ledger snapshot interval in events (config `ledger.snapshotEvery`). */
  snapshotEvery?: number;
  /** Declared shell for done commands (config `shell`). */
  shell?: string;
  /**
   * The resolved guildhall.jsonc. Tier chains, integration toggles and agent
   * toggles are read by later lanes (#7, #12, #13); tools consume the concrete
   * fields above today.
   */
  guildhallConfig?: GuildhallConfig;
}

/**
 * Per-`createGuildTools` shared state. The plugin creates one tool set per
 * process, so the serializer also serializes across both tools.
 */
interface ToolsState {
  /** Run `fn` exclusively, in call order. Guards every ledger open/append. */
  serialize: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * Changed paths present when a node's brief was handed out. The report
   * judge only counts changes made since this baseline, so harness files
   * that pre-date the node (transcripts, build output) never trip it.
   */
  baselines: Map<string, ReadonlySet<string>>;
  /** Current changed paths, excluding Guildhall's own `.guild/` tree. */
  changedNow: () => Promise<string[]>;
}

const GRAPH_INPUT = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['next', 'status', 'brief'] },
    nodeId: { type: 'string', description: 'Node id, required for action "brief".' },
    plan: { type: 'string', description: 'Named plan/run under .guild/plans and .guild/runs; defaults to the configured run.' },
  },
  required: ['action'],
  additionalProperties: false,
} as const;

const REPORT_INPUT = {
  type: 'object',
  properties: {
    nodeId: { type: 'string' },
    status: { type: 'string', enum: ['done', 'failed'] },
    summary: { type: 'string', description: 'What you did and the evidence for it.' },
    plan: { type: 'string', description: 'Named plan/run this node belongs to, when not the configured run.' },
  },
  required: ['nodeId', 'status', 'summary'],
  additionalProperties: false,
} as const;

/** Both tools return `{ output: string }`; declare it (see header note). */
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { output: { type: 'string' } },
  required: ['output'],
  additionalProperties: true,
} as const;

/** Runs `fn` exclusively, in call order. Guards every ledger open/append. */
export type Serializer = <T>(fn: () => Promise<T>) => Promise<T>;

export function createGuildTools(deps: GuildToolDeps): GuildTool[] {
  const state: ToolsState = {
    serialize: deps.serialize ?? createSerializer(),
    baselines: new Map(),
    changedNow: async () => {
      const raw = deps.changedPaths ? await deps.changedPaths() : gitChangedPaths(deps.workspaceRoot);
      return raw.filter((path) => !path.startsWith('.guild/'));
    },
  };
  return [graphTool(deps, state), reportTool(deps, state)];
}

export function createSerializer(): ToolsState['serialize'] {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const result = tail.then(fn, fn);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

// ---------------------------------------------------------------------------

/**
 * Resolve the effective run deps for one tool call. Without a `plan` input
 * the configured run applies unchanged; with one, the call targets
 * `<plansDir>/<name>.md` and `<runsDir>/<name>` (issue #5: /execute <name>).
 */
export function resolveRunDeps(base: GuildToolDeps, input: Record<string, unknown>): GuildToolDeps {
  const plan = input.plan;
  if (plan === undefined) return base;
  if (typeof plan !== 'string' || !isPlanName(plan)) {
    throw new Error(`invalid plan name ${JSON.stringify(plan)}: use letters, digits, "-" and "_"`);
  }
  const plansDir = base.plansDir ?? dirname(base.planPath);
  const runsDir = base.runsDir ?? dirname(base.runDir);
  return {
    ...base,
    runId: plan,
    planPath: planFilePath(plansDir, plan),
    runDir: join(runsDir, plan),
  };
}

/** True when this session drives a quest (cue-marked) or quest mode is configured on. */
function isQuestSession(deps: GuildToolDeps, sessionID: string | undefined): boolean {
  return typeof deps.quest === 'function' ? deps.quest(sessionID) : (deps.quest ?? false);
}

function graphTool(baseDeps: GuildToolDeps, state: ToolsState): GuildTool {
  return {
    name: 'guild_graph',
    input: GRAPH_INPUT,
    output: OUTPUT_SCHEMA,
    description:
      'Inspect or advance the Guildhall run graph. action "next" advances pending nodes and returns ready/retry/skipped ids; "status" prints the run state; "brief" composes the brief for one node. Pass plan to target a named plan/run.',
    async execute(input, ctx) {
      return state.serialize(async () => {
        const deps = resolveRunDeps(baseDeps, input);
        const action = input.action;
        const sessionQuest = isQuestSession(baseDeps, ctx.sessionID);
        const plan = loadPlan(deps, sessionQuest || peekQuestRun(deps));
        const { store, run } = openRun(deps, plan, sessionQuest);
        if (action === 'status') return { output: formatStatus(run) };
        if (action === 'brief') {
          const nodeId = input.nodeId;
          if (typeof nodeId !== 'string') throw new Error('action "brief" requires nodeId');
          const planName = typeof input.plan === 'string' ? input.plan : undefined;
          return { output: await briefFor(deps, state, plan, nodeId, planName) };
        }
        if (action !== 'next') throw new Error(`unknown action ${String(action)}`);
        return { output: await advance(deps, plan, store, run) };
      });
    },
  };
}

/** Apply the pending transitions and append their events. */
async function advance(deps: GuildToolDeps, plan: Plan, store: LedgerStore, run: RunState): Promise<string> {
  const records = run.nodes;
  // Nodes already ready before this call are stall candidates via their
  // brief hand-out time; nodes becoming ready now just started.
  const readyBefore = new Set(
    Object.keys(records).filter((id) => records[id]!.state.state === 'ready'),
  );
  // Tier chains exhausted by provider failures settle their nodes without
  // consuming the remaining attempts (issue #7, docs/spec.md section 7).
  const failures = providerFailureCounts(store.readAll());
  const exhausted = new Set<string>();
  if (deps.guildhallConfig) {
    for (const spec of plan.nodes) {
      if (chainExhausted(deps.guildhallConfig.tiers[spec.tier], failures.get(spec.id) ?? 0)) {
        exhausted.add(spec.id);
      }
    }
  }
  const result = next(records, exhausted.size > 0 ? { exhausted } : undefined);
  for (const id of result.ready) store.append('node_ready', { id });
  for (const id of result.retry) store.append('node_ready', { id });
  for (const id of result.skipped) store.append('node_skipped', { id });
  applyTransitions(records, result);
  const stallLines = await applyStalls(deps, store, records, readyBefore);
  finishIfSettled(deps, store, run);
  store.maybeSnapshot();
  const lines: string[] = [];
  lines.push(`ready: ${result.ready.join(', ') || '-'}`);
  lines.push(`retry: ${result.retry.join(', ') || '-'}`);
  lines.push(`skipped: ${result.skipped.join(', ') || '-'}`);
  lines.push(...stallLines);
  if (exhausted.size > 0) lines.push(`exhausted: ${[...exhausted].sort().join(', ')}`);
  const dispatched = Object.keys(records)
    .sort()
    .filter((id) => records[id]!.state.state === 'ready');
  lines.push(`dispatchable: ${dispatched.join(', ') || '-'}`);
  if (run.finished) lines.push('run finished');
  return lines.join('\n');
}

/**
 * applyNext from core mutates states in place. Kept local so `next` in the
 * tool can share one fold across event appends and the returned summary.
 */
function applyTransitions(records: Record<string, NodeRecord>, result: ReturnType<typeof next>): void {
  for (const id of result.ready) records[id]!.state.state = 'ready';
  for (const id of result.retry) records[id]!.state.state = 'ready';
  for (const id of result.skipped) records[id]!.state.state = 'skipped';
}

async function briefFor(
  deps: GuildToolDeps,
  state: ToolsState,
  plan: Plan,
  nodeId: string,
  planName?: string,
): Promise<string> {
  const spec = plan.nodes.find((node) => node.id === nodeId);
  if (!spec) throw new Error(`node ${nodeId} is not in the plan`);
  // Tamper baseline: snapshot the changed paths as the brief is handed out,
  // i.e. when the worker starts. Re-briefing (a retry) re-baselines.
  const baselineKey = `${deps.runDir}:${nodeId}`;
  state.baselines.set(baselineKey, new Set(await state.changedNow()));
  const notes: BriefNote[] = [];
  for (const dep of spec.dependsOn) {
    const reportPath = join(deps.runDir, 'nodes', dep, 'report.md');
    if (existsSync(reportPath)) {
      notes.push({ source: `${dep}/report.md`, kind: 'report', text: readFileSync(reportPath, 'utf8') });
    }
  }
  const brief = composeBrief({ node: spec, workspaceRoot: deps.workspaceRoot, runDir: deps.runDir, notes });
  const briefPath = join(deps.runDir, 'nodes', nodeId, 'brief.md');
  mkdirSync(dirname(briefPath), { recursive: true });
  writeFileSync(briefPath, brief, 'utf8');
  // A named-plan run: the worker's report must target the same run.
  const planLine = planName ? `\nWhen you report, pass plan: "${planName}" to guild_report.` : '';
  return `${brief}${planLine}\n\n(saved to ${briefPath})`;
}

// ---------------------------------------------------------------------------

function reportTool(baseDeps: GuildToolDeps, state: ToolsState): GuildTool {
  return {
    name: 'guild_report',
    input: REPORT_INPUT,
    output: OUTPUT_SCHEMA,
    description:
      'Report a node result to the Guildhall orchestrator. The orchestrator runs the node done command, checks protected paths and the write set, and records the verdict in the ledger.',
    async execute(input, ctx) {
      const deps = resolveRunDeps(baseDeps, input);
      const nodeId = requiredString(input, 'nodeId');
      const status = input.status;
      if (status !== 'done' && status !== 'failed') throw new Error('status must be "done" or "failed"');
      const summary = requiredString(input, 'summary');
      // The worker reports from a child session that is never cue-marked,
      // so the run's own quest flag (recorded at seed) carries the refusal.
      const questRun = isQuestSession(deps, ctx.sessionID) || peekQuestRun(deps);
      const plan = loadPlan(deps, questRun);

      // Phase A (serialized): dispatch if needed, record the report.
      const phaseA = await state.serialize(async () => {
        const { store, run } = openRun(deps, plan, questRun);
        const record = run.nodes[nodeId];
        if (!record) throw new Error(`node ${nodeId} is not in the run`);
        const current = record.state.state;
        if (current === 'ready') {
          const sessionID = ctx.sessionID ?? 'local';
          const model = deps.modelForSession?.(sessionID);
          dispatch(run.nodes, nodeId, { sessionID, ...(model ? { model } : {}) });
          store.append('node_dispatched', {
            id: nodeId,
            sessionID,
            attempt: record.state.attempts,
            ...(model ? { model } : {}),
          });
        } else if (current !== 'running') {
          throw new Error(`node ${nodeId} is ${current}; only ready or running nodes can report`);
        }
        reportReceived(run.nodes, nodeId);
        store.append('node_reported', { id: nodeId });
        store.append('note_added', { nodeId, text: summary });
        // Dependents read this back as a capped data block (spec section 6).
        const reportPath = join(deps.runDir, 'nodes', nodeId, 'report.md');
        mkdirSync(dirname(reportPath), { recursive: true });
        writeFileSync(reportPath, redactText(summary, deps.env ?? process.env), 'utf8');
        return { spec: record.spec, quest: run.quest ?? questRun };
      });
      const { spec, quest: runQuest } = phaseA;

      // The done command runs unlocked so parallel reports overlap their
      // gates; only ledger writes serialize.
      const doneRun = await executeDone(deps, spec, ctx.sessionID, runQuest);
      const changedAll = await state.changedNow();
      const baselineKey = `${deps.runDir}:${nodeId}`;
      const baseline = state.baselines.get(baselineKey);
      const changed = baseline ? changedAll.filter((path) => !baseline.has(path)) : changedAll;

      // Phase B (serialized): fresh fold, gate evidence, verdict.
      const output = await state.serialize(async () => {
        const { store, run } = openRun(deps, plan);
        const record = run.nodes[nodeId]!;
        if (doneRun.notRunReason !== undefined) {
          store.append('note_added', { nodeId, text: `done command not run: ${doneRun.notRunReason}` });
        }
        if (doneRun.evidence) {
          store.append('gate_result', {
            id: nodeId,
            exitCode: doneRun.evidence.exitCode,
            tampered: false,
            evidencePath: doneRun.evidence.outputPath,
          });
        }
        const verdict = judgeReport({
          spec: record.spec,
          claim: { status, summary },
          ...(doneRun.evidence ? { done: doneRun.evidence } : {}),
          changedPaths: changed,
          // Only siblings already made dispatchable can legitimately own changed
          // paths; a pending sibling's territory is still this node's to respect.
          siblingWrites: plan.nodes
            .filter((node) => node.id !== nodeId)
            .filter((node) => {
              const siblingState = run.nodes[node.id]!.state.state;
              return (
                siblingState === 'ready' ||
                siblingState === 'running' ||
                siblingState === 'verifying' ||
                siblingState === 'done' ||
                siblingState === 'failed'
              );
            })
            .map((node) => node.writes),
          isolated: deps.isolated ?? false,
        });
        const verdictOutput = recordVerdict(store, run, nodeId, verdict);
        finishIfSettled(deps, store, run);
        store.maybeSnapshot();
        state.baselines.delete(baselineKey);
        return verdictOutput;
      });
      return { output };
    },
  };
}

/**
 * Record a provider failure for a dispatched node (issue #7): the child
 * session died before it could report, so the attempt is consumed here and
 * the node fails with reason 'provider'. The next `graph next` retries it on
 * the next model in its tier chain, unless the chain is exhausted. Serialized
 * with tool appends; a node that already reported (verifying) or settled is
 * left alone. Returns true when a failure was recorded.
 */
export async function markProviderFailure(
  deps: GuildToolDeps,
  serialize: Serializer,
  ref: { nodeId: string; sessionID: string; model?: string; message: string },
): Promise<boolean> {
  return serialize(async () => {
    const store = openStore(deps);
    const run = store.fold();
    const record = run.nodes[ref.nodeId];
    if (!record) return false;
    if (record.state.state === 'ready') {
      dispatch(run.nodes, ref.nodeId, {
        sessionID: ref.sessionID,
        ...(ref.model !== undefined ? { model: ref.model } : {}),
      });
      store.append('node_dispatched', {
        id: ref.nodeId,
        sessionID: ref.sessionID,
        attempt: record.state.attempts,
        ...(ref.model !== undefined ? { model: ref.model } : {}),
      });
    } else if (record.state.state !== 'running') {
      return false;
    }
    record.state.state = 'failed';
    record.state.reason = 'provider';
    store.append('node_failed', { id: ref.nodeId, reason: 'provider' });
    store.append('note_added', {
      nodeId: ref.nodeId,
      text: `provider error: ${redactText(ref.message, deps.env ?? process.env)}`,
    });
    store.maybeSnapshot();
    return true;
  });
}

interface DoneRun {
  evidence?: DoneEvidence;
  notRunReason?: string;
}

/** Execute the node's done command when policy allows it. No ledger writes. */
async function executeDone(
  deps: GuildToolDeps,
  spec: NodeSpec,
  sessionID: string | undefined,
  questRun = false,
): Promise<DoneRun> {
  const command = spec.done;
  if (!command) return {};
  const decision = decideDone(command, {
    ...(deps.doneAllowlist ? { allowlist: deps.doneAllowlist } : {}),
    sandboxed: deps.sandboxed ?? false,
    quest: isQuestSession(deps, sessionID) || questRun,
  });
  if (decision.kind !== 'allow') {
    return {
      notRunReason:
        decision.kind === 'refuse' ? decision.reason : 'the done command needs host approval, which is not available',
    };
  }
  const outputPath = doneOutputPath(deps.runDir, spec.id);
  mkdirSync(dirname(outputPath), { recursive: true });
  const exitCode = deps.runCommand
    ? await deps.runCommand(command, outputPath)
    : (
        await nullSandbox(deps.shell ? { shell: deps.shell } : {}).run(command, {
          cwd: deps.workspaceRoot,
          outputPath,
          timeoutMs: 30 * 60_000,
          env: stringEnv(deps.env ?? process.env),
        })
      ).exitCode;
  return { evidence: { command, exitCode, outputPath } };
}

/** Apply the verdict to the graph and the ledger. Returns the tool output. */
function recordVerdict(store: LedgerStore, run: RunState, nodeId: string, verdict: ReportVerdict): string {
  if (verdict.kind === 'done') {
    verify(run.nodes, nodeId, { ok: true });
    store.append('node_done', { id: nodeId });
    if (verdict.needsReview) {
      store.append('note_added', { nodeId, text: 'independent review required (high risk or no done command)' });
      return `node ${nodeId}: done - flagged for independent review`;
    }
    return `node ${nodeId}: done`;
  }
  if (verdict.kind === 'tampered') {
    verify(run.nodes, nodeId, { ok: false, reason: 'tampered' });
    store.append('node_failed', { id: nodeId, reason: 'tampered' });
    store.append('note_added', { nodeId, text: verdict.note });
    return `node ${nodeId}: failed (tampered) - ${verdict.note}`;
  }
  verify(run.nodes, nodeId, { ok: false, reason: verdict.reason });
  store.append('node_failed', { id: nodeId, reason: verdict.reason });
  if (verdict.note) store.append('note_added', { nodeId, text: verdict.note });
  return `node ${nodeId}: failed (${verdict.reason})${verdict.note ? ` - ${verdict.note}` : ''}`;
}

// ---------------------------------------------------------------------------

function loadPlan(deps: GuildToolDeps, quest = false): Plan {
  const limits: PlanLimits = {};
  if (deps.caps) {
    limits.maxNodes = deps.caps.maxNodes;
    limits.maxAttempts = deps.caps.maxAttempts;
  }
  // Quest runs cap at 12 nodes even when the configured cap is higher
  // (docs/spec.md section 8).
  if (quest) limits.maxNodes = Math.min(limits.maxNodes ?? QUEST_CAP, QUEST_CAP);
  return parsePlanFile(readFileSync(deps.planPath, 'utf8'), limits);
}

export function openStore(deps: GuildToolDeps): LedgerStore {
  return LedgerStore.open({
    dir: deps.runDir,
    runId: deps.runId,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.snapshotEvery !== undefined ? { snapshotEvery: deps.snapshotEvery } : {}),
    redact: (payload) => redactValue(payload, deps.env ?? process.env),
  });
}

/**
 * Open the ledger and seed a fresh run from the plan (run_started plus one
 * node_added per node with its fingerprint), mirroring the simulator.
 * Callers hold the serializer so seeding cannot race.
 */
function openRun(deps: GuildToolDeps, plan: Plan, quest = false): { store: LedgerStore; run: RunState } {
  const store = openStore(deps);
  let run = store.fold();
  if (Object.keys(run.nodes).length === 0) {
    store.append('run_started', { planPath: deps.planPath, ...(quest ? { quest: true } : {}) });
    for (const spec of plan.nodes) {
      store.append('node_added', { spec, fingerprint: fingerprintNode(spec, readBriefFile) });
    }
    // Null ports degrade honestly (docs/spec.md section 15): one degradation
    // event per missing capability, recorded once at seed time; the fold
    // deduplicates by kind, so a resumed run never re-records.
    if (!deps.sandboxed) store.append('degradation', { kind: 'no_sandbox' });
    if (!deps.isolated) store.append('degradation', { kind: 'no_workspace_isolation' });
    run = store.fold();
  }
  return { store, run };
}

function readBriefFile(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/** `git status --porcelain` as a list of changed paths. */
export function gitChangedPaths(root: string): string[] {
  const out = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  return out
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 3)
    .map((line) => {
      const entry = line.slice(3);
      const renamed = entry.split(' -> ');
      return renamed[renamed.length - 1]!;
    });
}

function requiredString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${key} is required`);
  return value;
}

function stringEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Quest flag already recorded on this run, if it was seeded. Read-only: an
 * unseeded run has no directory yet, and peeking must not create one (a
 * rejected plan load should leave no run behind).
 */
function peekQuestRun(deps: GuildToolDeps): boolean {
  if (!existsSync(deps.runDir)) return false;
  return openStore(deps).fold().quest ?? false;
}

/**
 * Apply stall actions for this advance: nudge idle nodes (ledger event plus
 * best-effort delivery to the bound worker session), or fail them with
 * 'timeout' once the nudge budget is spent (issue #6; core logic in
 * stall.ts). Workers sit in `ready` while working in the adapter flow, so
 * their activity time is the brief hand-out mtime.
 */
async function applyStalls(
  deps: GuildToolDeps,
  store: LedgerStore,
  records: Record<string, NodeRecord>,
  readyBefore: ReadonlySet<string>,
): Promise<string[]> {
  const nowMs = deps.now?.() ?? Date.now();
  const briefTimes = new Map<string, number>();
  for (const id of readyBefore) {
    const briefPath = join(deps.runDir, 'nodes', id, 'brief.md');
    if (existsSync(briefPath)) briefTimes.set(id, statSync(briefPath).mtimeMs);
  }
  const actions = stallActions(store.readAll(), records, nowMs, briefTimes);
  const lines: string[] = [];
  for (const action of actions) {
    const record = records[action.id]!;
    if (action.kind === 'nudge') {
      const sessionID = record.state.sessionID;
      if (deps.nudgeSession && sessionID && sessionID !== 'local') {
        try {
          await deps.nudgeSession(
            sessionID,
            `Guildhall stall nudge ${action.nudges}/${MAX_STALL_NUDGES}: node ${action.id} ` +
              'has been idle. Keep working, then report via guild_report.',
          );
        } catch {
          // Delivery is best-effort; the ledger still records the nudge and
          // the idle clock restarts from it.
        }
      }
      store.append('nudge_sent', { nodeId: action.id });
      lines.push(`nudged: ${action.id} (${action.nudges}/${MAX_STALL_NUDGES})`);
    } else {
      // The worker did run under its brief, so the timed-out attempt counts:
      // record the dispatch too, or a resumed fold would retry forever.
      record.state.attempts += 1;
      record.state.state = 'failed';
      record.state.reason = 'timeout';
      store.append('node_dispatched', {
        id: action.id,
        sessionID: record.state.sessionID ?? 'local',
        attempt: record.state.attempts,
      });
      store.append('node_failed', { id: action.id, reason: 'timeout' });
      lines.push(`failed: ${action.id} (timeout after ${MAX_STALL_NUDGES} nudges)`);
    }
  }
  return lines;
}

/**
 * When every node is terminal, close the run exactly once: `run_finished`
 * in the ledger plus `summary.json` beside it (final states, attempts,
 * tokens, degradations, result branch) for offline readers (spec s3).
 */
function finishIfSettled(deps: GuildToolDeps, store: LedgerStore, run: RunState): void {
  if (run.finished) return;
  const ids = Object.keys(run.nodes);
  if (ids.length === 0) return;
  if (!ids.every((id) => isTerminal(run.nodes[id]!.state.state))) return;
  store.append('run_finished', {});
  run.finished = true;
  const summary = {
    runId: run.runId,
    finishedAt: new Date(deps.now?.() ?? Date.now()).toISOString(),
    quest: run.quest ?? false,
    nodes: Object.fromEntries(
      ids.sort().map((id) => {
        const { state } = run.nodes[id]!;
        return [id, { state: state.state, attempts: state.attempts, ...(state.reason ? { reason: state.reason } : {}) }];
      }),
    ),
    tokens: run.usage.tokens,
    degradations: [...run.degradations],
    resultBranch: run.resultBranch ?? null,
  };
  writeFileSync(join(deps.runDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
}

function formatStatus(run: RunState): string {
  const lines: string[] = [`run ${run.runId}${run.finished ? ' (finished)' : ''}`, ''];
  for (const id of Object.keys(run.nodes).sort()) {
    const { state } = run.nodes[id]!;
    const retried = state.reason ? `, ${state.reason}` : '';
    lines.push(`${id.padEnd(20)} ${state.state.padEnd(10)} attempts=${state.attempts} model=${state.model ?? '-'}${retried}`);
  }
  lines.push('', `tokens: ${run.usage.tokens}`, `degradations: ${run.degradations.join(', ') || '-'}`);
  return lines.join('\n');
}
