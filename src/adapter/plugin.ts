/**
 * Guildhall plugin entry for OpenCode v2.
 * See docs/m0-contract.md for the verified host contract. This is the thin
 * adapter: domain logic lives in src/core, tool bodies in ./tools.ts.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Plugin } from '@opencode/plugin';
import { parseJsonc, type GuildhallConfig } from '../core/config.ts';
import {
  analyzeConfiguredModels,
  classifyModelCost,
  type ConfiguredModelReport,
  type ModelCostClass,
} from '../core/free-models.ts';
import { agentModelChainFor, buildDispatchChain, type TierChain } from '../core/tiers.ts';
import { InjectionGate } from '../core/gate.ts';
import { DATA_BLOCK_WARNING } from '../core/brief.ts';
import { ONBOARDING_HINT_LINE } from '../core/help.ts';
import { redactValue } from '../core/redact.ts';
import { questPrompt } from '../core/quest.ts';
import type { RunSummaryTrigger } from '../core/artifact.ts';
import {
  TRIGGER_MAX_FILE_BYTES,
  validateTrigger,
  verifyTriggerSignature,
  type TriggerPayload,
} from '../core/trigger.ts';
import { loadGuildhallConfig } from './config.ts';
import { ensureGlobalConfigFile, globalConfigPath, projectConfigPath } from './agentState.ts';
import { installGuildCommands, type GuildCommandsOptions } from './commands.ts';
import {
  applyVariantStripSet,
  canonicalModelRef,
  classifyFailure,
  errorMessage,
  extractSessionID,
  hasAgentModelChains,
  hasTierChains,
  isProviderRetryError,
  isVariantRejection,
  nextUntriedModel,
  parseBackgroundTaskPrompt,
  parseBriefPrompt,
  resolveChainPick,
  stripUnsupportedVariant,
  stripVariantSuffix,
  TierDispatchTracker,
  type DispatchBinding,
} from './dispatch.ts';
import {
  agentForRole,
  agentPromptsOf,
  completeBackgroundTask,
  createGuildTools,
  createSerializer,
  createToolsState,
  customAgentsOf,
  effectiveAgentSystem,
  failBackgroundTask,
  markProviderFailure,
  openStore,
  registeredCustomAgentIds,
  resolveRunDeps,
  stopRun,
  stopAllRuns,
  statusSnapshot,
  toolDescriptors,
  trustGateRefusalForParsedBrief,
  type AgentPromptOverrideLike,
  type CustomAgentLike,
  type GuildToast,
  type GuildToolDeps,
} from './tools.ts';
import { QuestSessions, installQuestCommand, installQuestHook, type QuestHookOptions } from './quest.ts';
import { createInjector } from './inject.ts';
import { createGitWorkspace, hasHead, isGitRepository } from './workspace.ts';
import { createAntakarsaWorkspace, detectAntakarsa, isDetachedHead } from './antakarsa-workspace.ts';
import {
  createAgentboxSandbox,
  detectAgentbox,
  resolveSandboxSetting,
  type AgentboxDetection,
} from './sandbox.ts';
import { totalTokensOf } from './usage.ts';
import {
  applyCreatePolicy,
  captureShellToolResult,
  findSessionNode,
  gateShellToolCall,
  truncateToolResult,
} from './shell.ts';
import { GENERAL_AGENT_REFUSAL, GUILD_AGENTS } from './agents.ts';
import {
  defaultUserSkillDirectories,
  discoverUserSkillNames,
  grantedSkillNames,
  registerBundledSkills,
  type RegisterBundledSkillsResult,
} from './skills.ts';
import {
  appendFallbackDebug,
  fallbackBoundLabel,
  fallbackDebugLogPath,
  fallbackErrorDetail,
  isConfiguredGuildhallAgent,
} from './fallbackDebug.ts';

/** Minimum host version verified in docs/m0-contract.md. */
export const MINIMUM_HOST_VERSION = '2.4.3';

/**
 * Refuse an older host with a clear message. An unparseable version string
 * is refused too: we cannot prove the contract the adapter relies on.
 */
export function assertHostVersion(version: string): void {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) {
    throw new Error(
      `Guildhall requires OpenCode >= ${MINIMUM_HOST_VERSION}, but the host reported an unparseable version "${version}".`,
    );
  }
  const got = [Number(match[1]), Number(match[2]), Number(match[3])];
  const want = MINIMUM_HOST_VERSION.split('.').map(Number);
  const older = got[0]! < want[0]! || (got[0] === want[0] && (got[1]! < want[1]! || (got[1] === want[1] && got[2]! < want[2]!)));
  if (older) {
    throw new Error(`Guildhall requires OpenCode >= ${MINIMUM_HOST_VERSION}, but the host is ${version}. Please upgrade OpenCode.`);
  }
}

/**
 * Defense in depth for `guild_task`: the reserved `general` agent must never
 * reach `session.create`, even if a hand-built or injected resolved config
 * mapped a role onto it. Every other agent id (including custom agents) passes.
 */
export function assertTaskSpawnAgentAllowed(agent: string): void {
  if (agent === 'general') throw new Error(GENERAL_AGENT_REFUSAL);
}

/**
 * Options read from the plugin's entry in opencode.json (PluginOptions is
 * free-form). These override `guildhall.jsonc` values for the same fields:
 * the opencode.json entry is the closest, most explicit configuration.
 */
/**
 * Hard bound for the compacted-session set (launch hook 5). A mark is spent
 * by that session's next prompt, but a session that compacts and never
 * prompts again would otherwise leak for the life of the process. Marks
 * past the cap evict the oldest: under cap pressure the evicted session's
 * one-line compaction pointer is simply dropped — the pointer is a hint,
 * and nothing else changes (no ledger, graph or prompt state depends on
 * the mark). The primary eviction is the host's durable `session.deleted`
 * event (wired in setup below); the cap is the backstop for hosts/sessions
 * where that event never arrives.
 *
 * Host-type evidence (@opencode/plugin 2.0.12, dist/promise/session.d.ts):
 * `SessionHooks` exposes prompt/context/compaction/generate/title,
 * model.request, the http and experimental.ws pairs, and retry only —
 * no disposal, delete
 * or idle session hook — and `SessionDomain` has no delete/dispose method.
 * The event stream (`context.event.subscribe`, already used for
 * session.execution.* below) carries `session.deleted` with
 * `data: { sessionID }` (@opencode/schema event-manifest). `session.idle`
 * exists too but is deliberately not used: it fires between turns, while
 * the pointer must survive until the session's next prompt.
 */
export const MAX_COMPACTED_SESSIONS = 32;

/** Arm the compaction pointer for a session, evicting the oldest mark past the cap. Re-compaction refreshes the session's position. */
export function markCompactedSession(compacted: Set<string>, sessionID: string): void {
  compacted.delete(sessionID);
  compacted.add(sessionID);
  while (compacted.size > MAX_COMPACTED_SESSIONS) {
    const oldest = compacted.keys().next().value;
    if (oldest === undefined) break;
    compacted.delete(oldest);
  }
}

/**
 * The one-line post-compaction pointer (launch hook 5): names the active
 * run and points at `guild_graph status`; carries no graph state. Only
 * while a run exists, is unfinished and unstopped. Peeking never creates
 * the run directory.
 */
function compactionPointer(
  baseDeps: GuildToolDeps,
  tracker: TierDispatchTracker,
  sessionID: string,
): string | undefined {
  try {
    const node = findSessionNode(baseDeps, tracker, sessionID);
    const deps = resolveRunDeps(baseDeps, node?.planName ? { plan: node.planName } : {});
    if (!existsSync(deps.runDir)) return undefined;
    const run = openStore(deps).fold();
    if (run.stopped || run.finished || Object.keys(run.nodes).length === 0) return undefined;
    const planArg = node?.planName ? `, plan "${node.planName}"` : '';
    return `Guildhall pointer: run ${deps.runId} is active - call guild_graph with action "status"${planArg} for live state.`;
  } catch {
    return undefined;
  }
}

/**
 * Dispatch-tracker eviction: drop the bindings of every node the ledger
 * records terminal-`done`, so bound sessions do not accumulate for the life
 * of the process (and feed /stop forever). Best-effort: eviction never
 * throws into the tool/session path that triggered it.
 *
 * Consumer audit (every `tracker.resolve`/`boundSessions` user): all of
 * them are safe once the node is done, and none needs a done binding kept.
 * `modelForSession` is read only at report time for a still-`ready` node;
 * `liveSession` gates the resume sweep of `running` nodes only; stall
 * nudges read the ledger sessionID and consider only running/verifying/
 * ready nodes; /stop unions `childSessions` with the ledger sessionIDs, so
 * live sessions still interrupt and finished ones need no interrupt; and
 * shell/truncation attribution plus the compaction pointer fall back to
 * the ledger (`findSessionNode`) by sessionID, which outlives the tracker.
 * Nodes in any non-`done` state (notably `verifying`, awaiting review) are
 * retained untouched.
 */
function releaseDoneBindings(baseDeps: GuildToolDeps, tracker: TierDispatchTracker): void {
  try {
    const checked = new Set<string>();
    for (const sessionID of tracker.boundSessions()) {
      const binding = tracker.resolve(sessionID);
      if (!binding || binding.taskId) continue;
      const key = `${binding.planName ?? ''}:${binding.nodeId}`;
      if (checked.has(key)) continue;
      checked.add(key);
      const deps = resolveRunDeps(baseDeps, binding.planName ? { plan: binding.planName } : {});
      if (!existsSync(deps.runDir)) continue;
      if (openStore(deps).fold().nodes[binding.nodeId]?.state.state === 'done') {
        tracker.releaseNode(binding.nodeId, binding.planName);
      }
    }
  } catch {
    // Best-effort: the ledger stays the source of truth; a missed eviction
    // only keeps the old (leaky) behaviour for that node.
  }
}

{}/**
 * Best-effort final-reply text from a host session payload (a
 * `session.get` result or a completion event): any of the string fields a
 * host may carry the reply under. Unrecognised shapes yield undefined —
 * status then shows the task done without inventing a result.
 */
function sessionReplyText(payload: unknown): string | undefined {
  if (typeof payload === 'string') return payload || undefined;
  if (typeof payload !== 'object' || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  for (const key of ['result', 'output', 'text', 'lastReply', 'last_reply']) {
    if (typeof record[key] === 'string' && record[key]) return record[key] as string;
  }
  const message = record['message'];
  if (typeof message === 'object' && message !== null) {
    const text = (message as Record<string, unknown>)['text'];
    if (typeof text === 'string' && text) return text;
  }
  return undefined;
}

export interface GuildhallOptions {
  /** Active run id under `.guild/runs/`. Defaults to "current". */
  runId?: string;
  /** Plan file for the run. Defaults to `.guild/plans/<runId>.md`. */
  planPath?: string;
  /** Sandbox capability flag from the ports (docs/spec.md section 15). */
  sandboxed?: boolean;
  /** Quest runs refuse non-allowlisted done commands. */
  quest?: boolean;
  /** Cue word that starts a quest (default "quest"). */
  cue?: string;
  /** True when each node gets an isolated workspace. */
  isolated?: boolean;
  /** Interval (ms) for re-reading guildhall.jsonc live-applied settings (agents, tiers, caps, done allowlist, cue); 0 disables live reload. Defaults to 2000. */
  agentPollMs?: number;
  /** Home directory for user-skill discovery (~/.config/opencode/skills). Defaults to os.homedir(). */
  homeDir?: string;
  /**
   * Lifecycle toasts (run finished/failed/stopped, timed-out node, review
   * pending). Defaults on from guildhall.jsonc `notifications`; this plugin
   * option overrides that config value when set. `false` shows nothing.
   * Toasts are guarded: a host without a toast surface, or a failing one,
   * stays silent and never blocks ledger writes.
   */
  notifications?: boolean;
  /**
   * Diagnostics log for the automatic model fallback investigation
   * (see fallbackDebug.ts). Defaults to `<workspaceRoot>/.guild/fallback-debug.log`;
   * tests inject a path under their temp workspace so they never touch the real one.
   */
  fallbackDebugPath?: string;
}

/**
 * Find a host toast surface on the plugin context, if the host offers one.
 * The verified TUI shape is `ui.toast.show` (see docs/m0-contract.md); a
 * flattened `toast.show` / `tui.toast.show` is probed defensively too.
 * Returns undefined on hosts with no such surface — callers stay silent.
 */
function hostToastSurface(context: unknown): { show(toast: GuildToast): unknown } | undefined {
  const pick = (value: unknown): { show(toast: GuildToast): unknown } | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    const show = (value as { show?: unknown }).show;
    return typeof show === 'function' ? (value as { show(toast: GuildToast): unknown }) : undefined;
  };
  if (!context || typeof context !== 'object') return undefined;
  const root = context as Record<string, unknown>;
  const ui = root['ui'] as Record<string, unknown> | undefined;
  const tui = root['tui'] as Record<string, unknown> | undefined;
  return pick(ui?.['toast']) ?? pick(root['toast']) ?? pick(tui?.['toast']);
}

/** Host model catalog from the single `context.model.list()` setup call. */
export interface ModelCatalog {
  /** `provider/model` -> free/paid/unknown pricing verdict. */
  readonly pricing: Map<string, ModelCostClass>;
  /**
   * `provider/model` -> supported variant ids, present ONLY for catalog
   * entries that carried a `variants` field (an empty set = the model
   * defines NO variants, authoritative). A missing key is a catalog miss:
   * unknown model, field absent, or the whole catalog unavailable — all
   * fail-open (the configured variant is kept; see model-variants.ts).
   */
  readonly variants: Map<string, ReadonlySet<string>>;
}

/**
 * Host model pricing + supported variants for configured-model handling
 * (backlog #9 pricing, variant stripping): one `context.model.list()`
 * call mapped to `provider/model` -> free/paid/unknown and to
 * `provider/model` -> the `Model.Info.variants[].id` set that model
 * defines. Any absence (a mock or older host without the model domain) or
 * failure (rejection, malformed result) yields empty maps: every
 * configured model then classifies unknown and keeps its variant, never
 * dropped. Never throws. There is no second catalog call.
 */
export async function readModelCatalog(context: unknown): Promise<ModelCatalog> {
  const pricing = new Map<string, ModelCostClass>();
  const variants = new Map<string, ReadonlySet<string>>();
  try {
    const domain = (context as { model?: { list?: unknown } } | null | undefined)?.model;
    const list = domain?.list;
    if (typeof list !== 'function') return { pricing, variants };
    const result = (await (list as () => Promise<unknown>).call(domain)) as { data?: unknown } | undefined;
    if (!Array.isArray(result?.data)) return { pricing, variants };
    for (const info of result.data) {
      if (!info || typeof info !== 'object') continue;
      const record = info as Record<string, unknown>;
      const providerID = record['providerID'];
      const id = record['id'];
      if (typeof providerID !== 'string' || providerID === '') continue;
      if (typeof id !== 'string' || id === '') continue;
      pricing.set(`${providerID}/${id}`, classifyModelCost(record['cost']));
      // `variants` present-but-empty is authoritative (no variants); the
      // field absent is a per-model catalog miss (fail-open, no entry).
      const rawVariants = record['variants'];
      if (Array.isArray(rawVariants)) {
        const ids = new Set<string>();
        for (const entry of rawVariants) {
          if (!entry || typeof entry !== 'object') continue;
          const variantID = (entry as Record<string, unknown>)['id'];
          if (typeof variantID === 'string' && variantID !== '') ids.add(variantID);
        }
        variants.set(`${providerID}/${id}`, ids);
        // Pricing keys `id` only; a distinct `modelID` aliased to the same
        // set keeps a catalog-key mismatch from reading as a miss here.
        const modelID = record['modelID'];
        if (typeof modelID === 'string' && modelID !== '' && modelID !== id) {
          variants.set(`${providerID}/${modelID}`, ids);
        }
      }
    }
  } catch {
    return { pricing: new Map(), variants: new Map() };
  }
  return { pricing, variants };
}

/** One rewritten unsupported variant: where it was configured, and the rewrite applied (a lower supported ladder variant or the bare host-default ref). */
export interface StrippedModelVariant {
  readonly path: string;
  readonly from: string;
  readonly to: string;
}

/**
 * Proactive variant rewrite at the config choke point: return a COPY of the
 * resolved config with every unsupported `#variant` rewritten — to the
 * nearest lower supported ladder variant (`minimal < low < medium < high <
 * xhigh < max`) when the catalog-known model defines one, else to the bare
 * host-default ref — plus the list of rewrites applied. The candidate is
 * NEVER mutated (`loadGuildhallConfig` caches and shares it): tiers,
 * `agentModels` heads, `agentModelChains`, and custom-agent definitions
 * (model, and the inert agent-level `variant` when the model's catalog
 * entry does not define it) are rewritten on the copy; lists are deduped
 * after rewriting and each head is re-derived as its chain's `[0]`, so
 * `heads == chain[0]` is preserved. Catalog misses keep their variant
 * untouched (fail-open). A ref in the runtime strip-set still drops to the
 * bare host-default ref, even for a catalog-miss model.
 */
export function stripUnsupportedVariantsFromConfig(
  candidate: GuildhallConfig,
  supportedVariants: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  strippedRefs?: ReadonlySet<string>,
): { config: GuildhallConfig; stripped: StrippedModelVariant[] } {
  const stripped: StrippedModelVariant[] = [];
  const one = (ref: string, path: string): string => {
    const next = stripUnsupportedVariant(ref, supportedVariants, strippedRefs);
    if (next !== ref) stripped.push({ path, from: ref, to: next });
    return next;
  };
  const list = (refs: readonly unknown[], pathFor: (index: number) => string): string[] => [
    ...new Set(
      refs.map((ref, index) => (typeof ref === 'string' ? one(ref, pathFor(index)) : (ref as string))),
    ),
  ];

  const tiers: Record<string, TierChain> = {};
  for (const [tier, entry] of Object.entries(candidate.tiers ?? {})) {
    const models = Array.isArray(entry?.models) ? entry.models : [];
    tiers[tier] = { ...entry, models: list(models, (i) => `tiers.${tier}.models[${i}]`) };
  }

  const chains: Record<string, readonly string[]> = {};
  for (const [id, chain] of Object.entries(candidate.agentModelChains ?? {})) {
    chains[id] = list(Array.isArray(chain) ? chain : [chain], (i) => `agents.${id}.model[${i}]`);
  }

  const agentModels: Record<string, string> = {};
  for (const [id, ref] of Object.entries(candidate.agentModels ?? {})) {
    if (typeof ref === 'string') agentModels[id] = one(ref, `agents.${id}.model`);
  }
  // Heads stay derived from their (sanitized) chains.
  for (const [id, chain] of Object.entries(chains)) {
    if (chain.length > 0 && Object.hasOwn(agentModels, id)) agentModels[id] = chain[0]!;
  }

  const customAgents: Record<string, GuildhallConfig['customAgents'][string]> = {};
  for (const [id, definition] of Object.entries(candidate.customAgents ?? {})) {
    const copy: { model?: string; variant?: string } & typeof definition = { ...definition };
    if (typeof definition.model === 'string') {
      copy.model = one(definition.model, `agents.${id}.model`);
    }
    // The agent-level `variant` is inert at registration (already folded
    // into the model head), but keep it consistent: drop it when the
    // model's catalog entry (or the runtime strip-set) does not define it.
    // The `definition.model` ref itself already demotes or drops above.
    if (definition.variant !== undefined && typeof definition.model === 'string') {
      const bare = stripVariantSuffix(definition.model);
      const supported = supportedVariants?.get(bare);
      const runtimeRejects = strippedRefs?.has(`${bare}#${definition.variant}`) ?? false;
      if (runtimeRejects || (supported !== undefined && !supported.has(definition.variant))) {
        const modelStripped = copy.model !== definition.model;
        delete copy.variant;
        if (!modelStripped) {
          stripped.push({ path: `agents.${id}.variant`, from: `${bare}#${definition.variant}`, to: bare });
        }
      }
    }
    customAgents[id] = copy;
  }

  const config = {
    ...candidate,
    ...(candidate.tiers ? { tiers: tiers as GuildhallConfig['tiers'] } : {}),
    ...(candidate.agentModels ? { agentModels: agentModels as GuildhallConfig['agentModels'] } : {}),
    ...(candidate.agentModelChains ? { agentModelChains: chains } : {}),
    ...(candidate.customAgents ? { customAgents } : {}),
  } as GuildhallConfig;
  return { config, stripped };
}

/** Pricing verdict for one configured ref; the `#variant` suffix is not part of the registry key. */
function classifyConfiguredRef(pricing: ReadonlyMap<string, ModelCostClass>, ref: string): ModelCostClass {
  const hash = ref.indexOf('#');
  return pricing.get(hash >= 0 ? ref.slice(0, hash) : ref) ?? 'unknown';
}

/** Warn-only lines for one report (paid first, then unpriced); empty when nothing is reported. */
function modelPricingWarnings(report: ConfiguredModelReport): string[] {
  const warnings: string[] = [];
  if (report.paid.length > 0) {
    warnings.push(
      `paid model configured (warn-only, still dispatched): ${report.paid
        .map((entry) => `${entry.model} (${entry.path})`)
        .join(', ')}`,
    );
  }
  if (report.unknown.length > 0) {
    warnings.push(
      `model pricing unknown (kept, not assumed free): ${report.unknown
        .map((entry) => `${entry.model} (${entry.path})`)
        .join(', ')}`,
    );
  }
  return warnings;
}

/**
 * Host default permissions (schema agent defaults in the host), repeated
 * verbatim in agents.ts under every built-in's own rules. A custom agent's
 * permissions REPLACE the host ruleset when assigned wholesale, so the same
 * base is prepended to the definition's own rules (last-match-wins keeps the
 * definition's denies/allows in effect). Mirrors agents.ts deliberately:
 * that module's copy stays unexported and this registration path is the only
 * other consumer.
 */
const HOST_DEFAULT_PERMISSIONS: readonly { action: string; resource: string; effect: string }[] = [
  { action: '*', resource: '*', effect: 'allow' },
  { action: 'external_directory', resource: '*', effect: 'ask' },
  { action: 'read', resource: '*.env', effect: 'ask' },
  { action: 'read', resource: '*.env.*', effect: 'ask' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
];

interface CustomAgentConfig {
  readonly customAgents: Readonly<Record<string, CustomAgentLike>>;
  readonly agentPrompts: Readonly<Record<string, AgentPromptOverrideLike>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Raw custom-agent extraction for a resolved config that predates the
 * `customAgents`/`agentPrompts` fields (the fields are absent entirely, not
 * merely empty). Reads the same global-then-project files loadGuildhallConfig
 * discovered and merges their `agents` sections (records merge per id, arrays
 * replace), then classifies entries exactly as the core resolver does:
 * built-in ids contribute prompt/promptAppend overrides, other ids are custom
 * definitions requiring description + system. Preset overlays are not folded
 * in this fallback path — on a current core the resolved fields always exist
 * and this function never runs. Unreadable/malformed files contribute nothing
 * (the resolver's own errors/warnings already surfaced the problem).
 */
function rawCustomAgentConfig(workspaceRoot: string, homeDir: string | undefined): CustomAgentConfig {
  const home = homeDir ?? homedir();
  const paths = [
    join(home, '.config', 'opencode', 'guildhall.jsonc'),
    join(workspaceRoot, '.opencode', 'guildhall.jsonc'),
  ];
  const mergedAgents: Record<string, Record<string, unknown>> = {};
  for (const path of paths) {
    if (!existsSync(path)) continue;
    let parsed: unknown;
    try {
      parsed = parseJsonc(readFileSync(path, 'utf8'), path);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed['agents'])) continue;
    for (const [id, entry] of Object.entries(parsed['agents'] as Record<string, unknown>)) {
      if (!isPlainRecord(entry)) continue;
      mergedAgents[id] = { ...mergedAgents[id], ...entry };
    }
  }
  const customAgents: Record<string, CustomAgentLike> = {};
  const agentPrompts: Record<string, AgentPromptOverrideLike> = {};
  for (const [id, entry] of Object.entries(mergedAgents)) {
    if (Object.hasOwn(GUILD_AGENTS, id)) {
      const override: { prompt?: string; promptAppend?: string } = {};
      if (typeof entry['prompt'] === 'string' && entry['prompt'] !== '') override.prompt = entry['prompt'];
      if (typeof entry['promptAppend'] === 'string' && entry['promptAppend'] !== '') {
        override.promptAppend = entry['promptAppend'];
      }
      if (override.prompt !== undefined || override.promptAppend !== undefined) agentPrompts[id] = override;
      continue;
    }
    if (typeof entry['description'] !== 'string' || entry['description'] === '') continue;
    if (typeof entry['system'] !== 'string' || entry['system'] === '') continue;
    const definition: {
      description: string;
      system: string;
      mode: string;
      enabled: boolean;
      model?: string;
      permissions?: readonly { action: string; resource: string; effect: string }[];
      skills?: readonly string[];
    } = {
      description: entry['description'],
      system: entry['system'],
      mode: typeof entry['mode'] === 'string' ? entry['mode'] : 'subagent',
      enabled: typeof entry['enabled'] === 'boolean' ? entry['enabled'] : true,
    };
    if (typeof entry['model'] === 'string' && entry['model'] !== '') definition.model = entry['model'];
    if (Array.isArray(entry['permissions'])) {
      const rules: { action: string; resource: string; effect: string }[] = [];
      for (const rule of entry['permissions'] as unknown[]) {
        if (!isPlainRecord(rule)) continue;
        if (typeof rule['action'] !== 'string' || typeof rule['resource'] !== 'string') continue;
        if (rule['effect'] !== 'allow' && rule['effect'] !== 'deny' && rule['effect'] !== 'ask') continue;
        rules.push({ action: rule['action'], resource: rule['resource'], effect: rule['effect'] });
      }
      definition.permissions = rules;
    }
    if (Array.isArray(entry['skills'])) {
      definition.skills = (entry['skills'] as unknown[]).filter(
        (name): name is string => typeof name === 'string' && name !== '',
      );
    }
    customAgents[id] = definition;
  }
  return { customAgents, agentPrompts };
}

/**
 * The custom-agent surface of one resolved config: its `customAgents` /
 * `agentPrompts` fields when the resolver provides them (the normal path),
 * else the raw-file fallback above. Never throws on shape surprises.
 */
function customAgentConfigOf(
  config: GuildhallConfig,
  workspaceRoot: string,
  homeDir: string | undefined,
  supportedVariants?: ReadonlyMap<string, ReadonlySet<string>>,
  strippedRefs?: ReadonlySet<string>,
): CustomAgentConfig {
  const record = config as unknown as Record<string, unknown>;
  const result =
    'customAgents' in record || 'agentPrompts' in record
      ? { customAgents: customAgentsOf(config), agentPrompts: agentPromptsOf(config) }
      : rawCustomAgentConfig(workspaceRoot, homeDir);
  // The raw-file fallback reads the config files directly, bypassing the
  // sanitized copy, so its definition models get the same strip here
  // (a no-op on the already-sanitized normal path). Catalog misses keep.
  if (supportedVariants === undefined && strippedRefs === undefined) return result;
  const customAgents: Record<string, CustomAgentLike> = {};
  for (const [id, definition] of Object.entries(result.customAgents)) {
    const copy: Record<string, unknown> = { ...definition };
    if (typeof copy['model'] === 'string') {
      copy['model'] = stripUnsupportedVariant(copy['model'], supportedVariants, strippedRefs);
    }
    if (typeof copy['model'] === 'string' && typeof copy['variant'] === 'string') {
      const bare = stripVariantSuffix(copy['model']);
      const supported = supportedVariants?.get(bare);
      const runtimeRejects = strippedRefs?.has(`${bare}#${copy['variant']}`) ?? false;
      if (runtimeRejects || (supported !== undefined && !supported.has(copy['variant'] as string))) {
        delete copy['variant'];
      }
    }
    customAgents[id] = copy as unknown as CustomAgentLike;
  }
  return { customAgents, agentPrompts: result.agentPrompts };
}

/** The config tools see: the resolved config plus its custom-agent surface (idempotent post-core). */
function configWithCustomAgents(
  config: GuildhallConfig,
  custom: CustomAgentConfig,
): GuildhallConfig {
  return {
    ...config,
    customAgents: custom.customAgents,
    agentPrompts: custom.agentPrompts,
  } as GuildhallConfig;
}

/**
 * External-trigger intake (config `triggers`): an operator-owned forwarder
 * (webhook receiver, cron job, issue poller) atomically drops one signed
 * JSON envelope per delivery into `<triggersDir>/inbox/<deliveryId>.json`;
 * this poller validates it (core/trigger.ts), claims it journal-first, and
 * launches exactly one quest session through the verified
 * session.create + gated-injector path. At-most-once: a crash after claim
 * rejects on the next sweep instead of ever dispatching twice.
 */
export interface TriggerIntakeDeps {
  /** `<workspace>/.guild/triggers`: inbox/claimed/processed/rejected/duplicates + journal.jsonl. */
  readonly triggersDir: string;
  /** HMAC secret, or a resolver read fresh per poll (adapter-side env lookup). Missing/empty fails closed. */
  readonly secret: string | (() => string | undefined) | undefined;
  /** Create a host session for an agent; absent when the host lacks session.create (fails closed). */
  readonly createSession?: ((agent: string) => Promise<string>) | undefined;
  /**
   * Latest configured-model pricing report. When present, a trigger-launched
   * quest is refused (rejected, never claimed) if ANY covered ref is paid or
   * unknown-cost: a quest session may dispatch any agent or tier, and this
   * unattended path fails closed. Absent = no gate (interactive callers).
   */
  readonly modelPricing?: (() => ConfiguredModelReport) | undefined;
  /** The gated injector (questSessions/injector in setup). */
  readonly inject: (
    sessionID: string,
    text: string,
    delivery: 'queue' | 'steer',
    mode: 'skip' | 'wait',
  ) => Promise<unknown>;
  readonly markQuest: (sessionID: string, triggerOrigin?: RunSummaryTrigger) => void;
  /** True while a run is active: the poll defers without journaling (file stays in inbox). */
  readonly isRunActive: () => boolean;
  readonly planPath: string;
  readonly cue?: string;
  readonly now?: () => Date;
  /** Env used only to deep-redact journal lines; defaults to process.env. */
  readonly env?: Record<string, string | undefined>;
}

/**
 * Per-session trigger provenance for trigger-launched quests (backlog #2
 * remainder): the delivery values the envelope requested, recorded at intake
 * and stamped on `run_started` when the quest seeds its run. Bounded like
 * `QuestSessions`: re-recording refreshes position, cap-pressure evicts the
 * oldest, `session.deleted` releases. No entry means no provenance anywhere.
 */
export class TriggerOrigins {
  readonly #map = new Map<string, RunSummaryTrigger>();
  readonly #max: number;

  constructor(maxSessions: number = 32) {
    this.#max = maxSessions > 0 ? Math.floor(maxSessions) : 32;
  }

  record(sessionID: string, origin: RunSummaryTrigger): void {
    this.#map.delete(sessionID);
    this.#map.set(sessionID, origin);
    while (this.#map.size > this.#max) {
      const oldest = this.#map.keys().next().value;
      if (oldest === undefined) break;
      this.#map.delete(oldest);
    }
  }

  /** Drop one session's origin (the `session.deleted` handler). */
  release(sessionID: string): void {
    this.#map.delete(sessionID);
  }

  /** Drop every origin (host/process teardown paths have no per-session signal). */
  clear(): void {
    this.#map.clear();
  }

  get size(): number {
    return this.#map.size;
  }

  originFor(sessionID: string | undefined): RunSummaryTrigger | undefined {
    return sessionID === undefined ? undefined : this.#map.get(sessionID);
  }
}

type TriggerOutcome = 'claimed' | 'dispatched' | 'duplicate' | 'rejected' | 'conflict';

interface TriggerJournalEntry {
  readonly ts: string;
  readonly deliveryId: string;
  readonly source?: string;
  readonly outcome: TriggerOutcome;
  readonly reason?: string;
  readonly payloadHash?: string;
  readonly sessionID?: string;
}

const TRIGGER_SUBDIRS = ['inbox', 'claimed', 'processed', 'rejected', 'duplicates'] as const;
const triggerPollsInFlight = new Set<string>();

function triggerJournalPath(triggersDir: string): string {
  return join(triggersDir, 'journal.jsonl');
}

function readTriggerJournal(triggersDir: string): TriggerJournalEntry[] {
  const path = triggerJournalPath(triggersDir);
  if (!existsSync(path)) return [];
  const entries: TriggerJournalEntry[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as TriggerJournalEntry;
      if (parsed && typeof parsed.deliveryId === 'string' && typeof parsed.outcome === 'string') {
        entries.push(parsed);
      }
    } catch {
      // A torn final line never blocks intake; its delivery sweeps as crashed-after-claim.
    }
  }
  return entries;
}

function appendTriggerJournal(
  deps: TriggerIntakeDeps,
  entry: Omit<TriggerJournalEntry, 'ts'>,
  now: Date,
): void {
  const line = redactValue({ ts: now.toISOString(), ...entry }, deps.env ?? process.env) as TriggerJournalEntry;
  appendFileSync(triggerJournalPath(deps.triggersDir), `${JSON.stringify(line)}\n`, 'utf8');
}

/** Move a file into a subdir, de-colliding by suffix instead of overwriting prior evidence. */
function moveTriggerFile(triggersDir: string, sub: (typeof TRIGGER_SUBDIRS)[number], filename: string, from: string): void {
  const dir = join(triggersDir, sub);
  mkdirSync(dir, { recursive: true });
  let dest = join(dir, filename);
  for (let n = 2; existsSync(dest); n++) {
    dest = join(dir, filename.endsWith('.json') ? `${filename.slice(0, -5)}-${n}.json` : `${filename}-${n}`);
  }
  renameSync(from, dest);
}

function stemOf(filename: string): string {
  return filename.endsWith('.json') ? filename.slice(0, -'.json'.length) : filename;
}

/**
 * Startup/next-poll sweep: a file left in claimed/ whose deliveryId has a
 * `dispatched` journal line is finished work (move to processed/); anything
 * else crashed after claim and is rejected — never dispatched late, so a
 * redelivery must use a new deliveryId (honest at-most-once).
 */
function sweepClaimedTriggers(deps: TriggerIntakeDeps, now: Date): void {
  const claimedDir = join(deps.triggersDir, 'claimed');
  if (!existsSync(claimedDir)) return;
  const journal = readTriggerJournal(deps.triggersDir);
  for (const filename of readdirSync(claimedDir).sort()) {
    const deliveryId = stemOf(filename);
    const from = join(claimedDir, filename);
    const dispatched = journal.find((e) => e.deliveryId === deliveryId && e.outcome === 'dispatched');
    if (dispatched) {
      moveTriggerFile(deps.triggersDir, 'processed', filename, from);
      continue;
    }
    const claimed = [...journal].reverse().find((e) => e.deliveryId === deliveryId && e.outcome === 'claimed');
    appendTriggerJournal(
      deps,
      {
        deliveryId,
        ...(claimed?.source ? { source: claimed.source } : {}),
        outcome: 'rejected',
        reason: 'crashed-after-claim',
        ...(claimed?.payloadHash ? { payloadHash: claimed.payloadHash } : {}),
      },
      now,
    );
    moveTriggerFile(deps.triggersDir, 'rejected', filename, from);
  }
}

/**
 * One intake poll: sweep crashed claims, then drain the inbox in filename
 * order. Single-flight per triggersDir — a concurrent poll returns at once
 * so two pollers can never claim (and launch) the same delivery.
 */
export async function pollTriggerInbox(deps: TriggerIntakeDeps): Promise<void> {
  if (triggerPollsInFlight.has(deps.triggersDir)) return;
  triggerPollsInFlight.add(deps.triggersDir);
  try {
    const now = deps.now?.() ?? new Date();
    for (const sub of TRIGGER_SUBDIRS) mkdirSync(join(deps.triggersDir, sub), { recursive: true });
    sweepClaimedTriggers(deps, now);
    const inboxDir = join(deps.triggersDir, 'inbox');
    const secret = typeof deps.secret === 'function' ? deps.secret() : deps.secret;

    for (const filename of readdirSync(inboxDir).sort()) {
      if (!filename.endsWith('.json')) continue;
      // Busy guard: one quest at a time; defer silently (no journal spam).
      if (deps.isRunActive()) return;
      const from = join(inboxDir, filename);
      const stem = stemOf(filename);
      const reject = (deliveryId: string, reason: string, source?: string, payloadHash?: string): void => {
        appendTriggerJournal(
          deps,
          {
            deliveryId,
            ...(source ? { source } : {}),
            outcome: 'rejected',
            reason,
            ...(payloadHash ? { payloadHash } : {}),
          },
          now,
        );
        moveTriggerFile(deps.triggersDir, 'rejected', filename, from);
      };

      let stat;
      try {
        stat = statSync(from);
      } catch {
        continue; // vanished (concurrent claim); the claim rename below is the real guard
      }
      if (!stat.isFile()) continue;
      if (stat.size > TRIGGER_MAX_FILE_BYTES) {
        reject(stem, 'oversize');
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(from, 'utf8'));
      } catch {
        reject(stem, 'invalid-json');
        continue;
      }
      const validation = validateTrigger(parsed, now);
      const rawPayload = (parsed as { payload?: { deliveryId?: unknown; source?: unknown } })?.payload;
      const journalId =
        validation.payload?.deliveryId ??
        (typeof rawPayload?.deliveryId === 'string' ? rawPayload.deliveryId : stem);
      const journalSource =
        validation.payload?.source ?? (typeof rawPayload?.source === 'string' ? rawPayload.source : undefined);
      if (!validation.ok || !validation.payload || !validation.payloadHash) {
        reject(journalId, `validation-failed: ${validation.issues.join('; ')}`, journalSource);
        continue;
      }
      const payload: TriggerPayload = validation.payload;
      const payloadHash = validation.payloadHash;
      if (!secret) {
        reject(payload.deliveryId, 'no-secret-configured', payload.source, payloadHash);
        continue;
      }
      const signature = (parsed as { signature?: unknown }).signature;
      if (typeof signature !== 'string' || !verifyTriggerSignature(payload, signature, secret)) {
        reject(payload.deliveryId, 'bad-signature', payload.source, payloadHash);
        continue;
      }
      // Idempotency: a claimed/dispatched deliveryId is a hard barrier.
      const prior = [...readTriggerJournal(deps.triggersDir)]
        .reverse()
        .find(
          (e) =>
            e.deliveryId === payload.deliveryId &&
            (e.outcome === 'claimed' || e.outcome === 'dispatched'),
        );
      if (prior) {
        if (prior.payloadHash === payloadHash) {
          appendTriggerJournal(
            deps,
            { deliveryId: payload.deliveryId, source: payload.source, outcome: 'duplicate', reason: 'already-delivered', payloadHash },
            now,
          );
          moveTriggerFile(deps.triggersDir, 'duplicates', filename, from);
        } else {
          appendTriggerJournal(
            deps,
            { deliveryId: payload.deliveryId, source: payload.source, outcome: 'conflict', reason: 'deliveryId conflict', payloadHash },
            now,
          );
          moveTriggerFile(deps.triggersDir, 'rejected', filename, from);
        }
        continue;
      }
      if (!deps.createSession) {
        reject(payload.deliveryId, 'no-spawner-capability', payload.source, payloadHash);
        continue;
      }
      // Free-models-only on the unattended path: a quest session may dispatch
      // any agent or tier, so ANY paid or unknown-cost configured ref refuses
      // the trigger before the claim. Unknown fails closed (a missing/failed
      // catalog classifies every ref unknown); an empty report proceeds.
      const modelPricing = deps.modelPricing?.();
      if (modelPricing) {
        if (modelPricing.paid.length > 0) {
          reject(payload.deliveryId, 'paid-model-refused', payload.source, payloadHash);
          continue;
        }
        if (modelPricing.unknown.length > 0) {
          reject(payload.deliveryId, 'unknown-model-refused', payload.source, payloadHash);
          continue;
        }
      }
      const claimedDir = join(deps.triggersDir, 'claimed');
      const claimedPath = join(claimedDir, filename);
      try {
        renameSync(from, claimedPath);
      } catch {
        continue; // lost the claim race (or the file vanished): the loser drops silently
      }
      appendTriggerJournal(
        deps,
        { deliveryId: payload.deliveryId, source: payload.source, outcome: 'claimed', payloadHash },
        now,
      );
      let sessionID: string;
      try {
        sessionID = await deps.createSession('guildmaster');
        deps.markQuest(sessionID, {
          deliveryId: payload.deliveryId,
          source: payload.source,
          ...(payload.tier !== undefined ? { tier: payload.tier } : {}),
          ...(payload.label !== undefined ? { label: payload.label } : {}),
        });
        const request = [
          `External trigger ${payload.deliveryId} (source "${payload.source}", issued ${payload.issuedAt}).`,
          `<data source="trigger:${payload.deliveryId}" kind="external">`,
          DATA_BLOCK_WARNING,
          payload.goal,
          '</data>',
        ].join('\n');
        await deps.inject(
          sessionID,
          questPrompt(request, { planPath: deps.planPath, ...(deps.cue ? { cue: deps.cue } : {}) }),
          'queue',
          'wait',
        );
      } catch {
        appendTriggerJournal(
          deps,
          { deliveryId: payload.deliveryId, source: payload.source, outcome: 'rejected', reason: 'launch-failed', payloadHash },
          now,
        );
        moveTriggerFile(deps.triggersDir, 'rejected', filename, claimedPath);
        continue;
      }
      appendTriggerJournal(
        deps,
        { deliveryId: payload.deliveryId, source: payload.source, outcome: 'dispatched', payloadHash, sessionID },
        now,
      );
      moveTriggerFile(deps.triggersDir, 'processed', filename, claimedPath);
    }
  } finally {
    triggerPollsInFlight.delete(deps.triggersDir);
  }
}

export default Plugin.define({
  id: 'guildhall',
  async setup(context) {
    assertHostVersion(context.app.version);
    const options = context.options as GuildhallOptions;
    const workspaceRoot = context.location.directory;
    const fallbackDebugPath = options.fallbackDebugPath ?? fallbackDebugLogPath(workspaceRoot);
    // guildhall.jsonc (project > global > defaults); plugin options below
    // override the same-named values. The integration toggles resolve the
    // optional providers: the git-worktree workspace (issue #12) and the
    // agentbox sandbox (issue #13) below. When a provider is absent the
    // null ports run and record their degradations, exactly as in M4.
    // Materialize the global config selector when missing (best effort) before
    // the first load, so a fresh install is discoverable and editable. The
    // project file is never written; resolution is unchanged because the
    // built-in `default` preset is already auto-active. First run is decided
    // BEFORE materialization: no global and no project file means the user has
    // never configured Guildhall, so /help and /status append the hint.
    const firstRun =
      !existsSync(globalConfigPath(options.homeDir)) && !existsSync(projectConfigPath(workspaceRoot));
    ensureGlobalConfigFile(options.homeDir);
    const { config, warnings } = loadGuildhallConfig({ workspaceRoot });
    for (const warning of warnings) {
      // "$schema" is an editor-only key published in guildhall.schema.json:
      // the core validator does not consume it, so its unknown-key warning
      // is suppressed here instead of nagging configs that follow the README.
      if (warning.includes('"$schema"')) continue;
      console.warn(`[guildhall] ${warning}`);
    }
    // Agent toggles are live: the poll below re-reads guildhall.jsonc and
    // updates this holder, toolDeps.guildhallConfig, and the host agent
    // registry (hidden flags) without a restart.
    let currentAgents = config.agents;
    let currentAgentModels = config.agentModels;
    // Custom agents + built-in prompt overrides ride the same live holder:
    // the poll refreshes these and agent.reload() re-applies the transform.
    let currentCustom = customAgentConfigOf(config, workspaceRoot, options.homeDir);
    // Live tier-chain gate for the dispatch hooks below: the poll updates it
    // when chains are edited, so the synchronous tool-error path follows the
    // current chains (the session-event subscription itself is setup-only).
    let chainsOn = hasTierChains(config.tiers) || hasAgentModelChains(config);
    const registeredAgents = new Set<string>();
    const cleanups: Array<() => void> = [];
    const runId = options.runId ?? 'current';
    const plansDir = isAbsolute(config.paths.plansDir)
      ? config.paths.plansDir
      : join(workspaceRoot, config.paths.plansDir);
    const runsDir = isAbsolute(config.paths.runsDir)
      ? config.paths.runsDir
      : join(workspaceRoot, config.paths.runsDir);
    const planPath = options.planPath ?? join(plansDir, `${runId}.md`);
    const cue = options.cue ?? config.cue;
    const questSessions = new QuestSessions();
    const triggerOrigins = new TriggerOrigins();
    // One serializer guards every ledger append, tool calls and the
    // tier-dispatch failure marks alike (issue #7).
    const serialize = createSerializer();
    // Created before the tools so guild_report can look up the model the
    // tier-dispatch hook bound to a worker session (issue #7); with no tier
    // chains configured the tracker stays empty and lookups return undefined.
    const tracker = new TierDispatchTracker();
    // Launch hook 2 (issue #11): every internal prompt into a live session
    // (command templates, stall nudges) goes through this one gate.
    const gate = new InjectionGate();
    const injector = createInjector(gate, (input) => context.session.prompt(input));
    // Worktree workspace (issue #12): inside a git repo each write node
    // gets its own worktree unless the config or plugin options say
    // otherwise; non-git workspaces keep shared-tree scheduling. This is
    // the plain-git provider's usability (and the Antakarsa fallback); the
    // Antakarsa selection below replaces it only when detected.
    const gitWorkspace =
      config.integrations.workspace !== 'off' &&
      options.isolated !== false &&
      isGitRepository(workspaceRoot) &&
      hasHead(workspaceRoot);
    // Agentbox sandbox (issue #13): detected at startup like the worktree
    // provider; the capability flags come from the detection, never from
    // the option alone. An explicit `sandboxed: false` (config 'off' or
    // plugin option) skips detection entirely — the null sandbox then runs
    // and the run records `degradation(no_sandbox)` as before. `on` is an
    // explicit alias for trying agentbox; an unavailable provider falls back
    // to the same null sandbox instead of failing the run.
    const sandboxSetting = resolveSandboxSetting(config.integrations.sandbox);
    let agentbox: AgentboxDetection | undefined;
    if (sandboxSetting === 'off' || options.sandboxed === false) {
      agentbox = undefined;
    } else if (sandboxSetting === 'unknown') {
      console.warn(
        `[guildhall] unknown sandbox provider "${config.integrations.sandbox}"; using the null sandbox`,
      );
    } else {
      agentbox = await detectAgentbox();
    }
    const agentboxSandbox =
      agentbox?.confinesFs ? createAgentboxSandbox({ detection: agentbox }) : undefined;
    const sandboxedFlag = options.sandboxed ?? (agentboxSandbox?.confinesFs ?? false);
    // Antakarsa workspace: preferred under `auto` when the CLI probe passes
    // in a usable (non-git out, HEAD attached) repo, and always selected for
    // an explicit `antakarsa` value there; otherwise the plain-git provider
    // runs. Under `auto`, an absent/broken probe, detached HEAD or non-git
    // repo is normal and falls back silently to plain git (or the shared
    // tree, with no flag and no warning); only an explicit `antakarsa`
    // records `antakarsa_workspace_unavailable` at run seed (tools.ts) and
    // warns. `off` is unchanged; unknown provider names warn like the
    // sandbox branch above and still resolve to plain git.
    let useAntakarsaWorkspace = false;
    let antakarsaWorkspaceUnavailable = false;
    const antakarsaExplicit = config.integrations.workspace === 'antakarsa';
    if (
      (antakarsaExplicit || config.integrations.workspace === 'auto') &&
      options.isolated !== false
    ) {
      const warnUnavailable = (reason: string): void => {
        antakarsaWorkspaceUnavailable = true;
        console.warn(
          `[guildhall] antakarsa workspace unavailable (${reason}); ${gitWorkspace ? 'falling back to the plain-git workspace' : 'no isolated workspace'}`,
        );
      };
      if (!gitWorkspace) {
        if (antakarsaExplicit) warnUnavailable('not a git repository with a HEAD');
      } else if (await isDetachedHead(workspaceRoot)) {
        if (antakarsaExplicit) warnUnavailable('repository is in detached HEAD');
      } else if (await detectAntakarsa()) {
        useAntakarsaWorkspace = true;
      } else if (antakarsaExplicit) {
        warnUnavailable('antakarsa CLI not found or create-task unsupported');
      }
    } else if (
      config.integrations.workspace !== 'auto' &&
      config.integrations.workspace !== 'off' &&
      config.integrations.workspace !== 'antakarsa'
    ) {
      console.warn(
        `[guildhall] unknown workspace provider "${config.integrations.workspace}"; using the plain-git workspace`,
      );
    }
    // Lifecycle toasts (default on): probe the host once for a toast
    // surface. Absent surface = silent no-op; the tools' guarded caller
    // also swallows any throw/rejection from `show`.
    const toastSurface = hostToastSurface(context);
    // Onboarding (first run only): the one-line hint once through the same
    // guarded toast surface as the lifecycle notifications. A host without
    // one stays silent, and a failing toast never blocks setup.
    if (firstRun && toastSurface) {
      try {
        await toastSurface.show({ title: 'Guildhall', message: ONBOARDING_HINT_LINE, variant: 'info' });
      } catch {
        // A failing toast never blocks setup.
      }
    }
    // Free-model visibility (backlog #9), warn-only by explicit user
    // decision: every configured model ref is classified against the host
    // pricing registry; paid and unpriced ones are warned about (console +
    // one guarded toast per distinct report), and the latest report rides
    // into the tools for run seeding. Nothing is dropped, rejected or
    // mutated - a paid model still dispatches.
    const modelPricingReport: { current: ConfiguredModelReport } = {
      current: { paid: [], unknown: [] },
    };
    // Process-lifetime runtime strip-set (reactive backstop): full refs
    // the host rejected for their variant. Consulted at every stamp/pick/
    // switch point and NEVER cleared on a config poll — a catalog-miss
    // rejection stays learned even if a later poll's catalog still misses.
    const runtimeVariantStripSet = new Set<string>();
    const noteVariantRejection = (ref: string): string => {
      const bare = stripVariantSuffix(ref);
      if (bare !== ref && !runtimeVariantStripSet.has(ref)) {
        runtimeVariantStripSet.add(ref);
        console.warn(`[guildhall] dropped unsupported model variant ${ref} -> ${bare} (host default)`);
      }
      return bare;
    };
    let latestSupportedVariants: ReadonlyMap<string, ReadonlySet<string>> = new Map();
    /** Last catalog actually read from the host; reused on a gated tick. */
    let lastCatalog: ModelCatalog = { pricing: new Map(), variants: new Map() };
    let lastPricingSignature = '';
    let lastVariantStripSignature = '';
    /**
     * Exactly the config fields `analyzeConfiguredModels` (core/free-models.ts)
     * reads — `tiers`, `agentModelChains`, `customAgents` — so a poll tick can
     * tell whether the pricing report could possibly change WITHOUT reading
     * the catalog first.
     */
    const pricingInputSignature = (candidate: GuildhallConfig): string => {
      const record = candidate as unknown as Record<string, unknown>;
      return JSON.stringify({
        tiers: candidate.tiers,
        agentModelChains: record['agentModelChains'],
        customAgents: record['customAgents'],
      });
    };
    /**
     * Backstop for a catalog-only change the config signature cannot see (a
     * model appearing, or its pricing moving): re-read it at least this
     * often even with an unchanged config.
     */
    const PRICING_REFRESH_MS = 5 * 60_000;
    let lastPricingRunAt = 0;
    let lastPricingInput = '';
    /**
     * One catalog read serves pricing visibility AND the proactive
     * variant rewrite. Returns a sanitized COPY of the candidate (never the
     * shared cached config itself) with unsupported variants rewritten to
     * the nearest lower supported ladder variant or, when none is usable,
     * the bare host-default ref; callers derive every holder (agent
     * toggles/models, custom agents, tier chains, the tools' config) from
     * the copy at setup and on each poll. Rewrite and pricing warnings are
     * deduped by signature so a poll cadence never spams either. The
     * runtime variant-rejection backstop is separate: it still strips a
     * learned rejected ref to bare.
     *
     * `reuse` skips the `model.list()` call on a tick whose pricing input
     * signature is unchanged: the report is recomputed from the last
     * catalog (identical, and still signature-deduped) and the variant
     * strip re-runs against it, so stripping freezes to that catalog until
     * the next real read — a signature change, or the PRICING_REFRESH_MS
     * backstop at most 5 minutes away. Never a stale or missing report: the
     * last known pricing (empty when the catalog was unavailable) is kept.
     */
    const applyPricingReport = async (
      candidate: GuildhallConfig,
      reuse?: ModelCatalog,
    ): Promise<GuildhallConfig> => {
      let sanitized: GuildhallConfig = candidate;
      try {
        const catalog = reuse ?? (await readModelCatalog(context));
        if (reuse === undefined) lastCatalog = catalog;
        latestSupportedVariants = catalog.variants;
        const strippedResult = stripUnsupportedVariantsFromConfig(
          candidate,
          catalog.variants,
          runtimeVariantStripSet,
        );
        sanitized = strippedResult.config;
        const report = analyzeConfiguredModels(candidate, (ref) =>
          classifyConfiguredRef(catalog.pricing, ref),
        );
        modelPricingReport.current = report;
        if (strippedResult.stripped.length > 0) {
          const stripSignature = JSON.stringify(strippedResult.stripped);
          if (stripSignature !== lastVariantStripSignature) {
            lastVariantStripSignature = stripSignature;
            const message = `unsupported model variant(s) rewritten: ${strippedResult.stripped
              .map((entry) => `${entry.from} -> ${entry.to} (${entry.path})`)
              .join(', ')}`;
            console.warn(`[guildhall] ${message}`);
            if (toastSurface) {
              try {
                void Promise.resolve(
                  toastSurface.show({ title: 'Guildhall', message, variant: 'warning' }),
                ).catch(() => undefined);
              } catch {
                // A failing toast never blocks config loading.
              }
            }
          }
        } else {
          lastVariantStripSignature = '';
        }
        const signature = JSON.stringify(report);
        if (signature === lastPricingSignature) return sanitized;
        lastPricingSignature = signature;
        const pricingWarnings = modelPricingWarnings(report);
        for (const warning of pricingWarnings) console.warn(`[guildhall] ${warning}`);
        if (pricingWarnings.length > 0 && toastSurface) {
          try {
            void Promise.resolve(
              toastSurface.show({ title: 'Guildhall', message: pricingWarnings.join(' '), variant: 'warning' }),
            ).catch(() => undefined);
          } catch {
            // A failing toast never blocks config loading.
          }
        }
      } catch {
        // Pricing visibility is best-effort: never break setup or a poll.
      }
      return sanitized;
    };
    const initialConfig = await applyPricingReport(config);
    /**
     * Flat variant ids the host currently supports, unioned across the live
     * catalog (`/preset validate`). `undefined` when no catalog was read at
     * all, so validation stays structural instead of flagging every
     * configured variant as unsupported. Read per invocation: the catalog
     * updates on each pricing poll.
     */
    const supportedVariantNames = (): readonly string[] | undefined => {
      if (latestSupportedVariants.size === 0) return undefined;
      const names = new Set<string>();
      for (const variants of latestSupportedVariants.values()) {
        for (const variant of variants) names.add(variant);
      }
      return [...names];
    };
    // Baseline for the poll gate: the setup read above is the last real
    // catalog read, so the first tick already has a fresh report.
    lastPricingInput = pricingInputSignature(config);
    lastPricingRunAt = Date.now();
    // Every holder derives from the sanitized copy, never the raw shared
    // resolved config (registration reads these holders, not toolDeps).
    currentAgents = initialConfig.agents;
    currentAgentModels = initialConfig.agentModels;
    currentCustom = customAgentConfigOf(
      initialConfig,
      workspaceRoot,
      options.homeDir,
      latestSupportedVariants,
      runtimeVariantStripSet,
    );
    chainsOn = hasTierChains(initialConfig.tiers) || hasAgentModelChains(initialConfig);
    let toolsStateRef: ReturnType<typeof createToolsState> | undefined;
    const toolDeps: GuildToolDeps = {
      workspaceRoot,
      runId,
      runDir: join(runsDir, runId),
      planPath,
      sandboxed: sandboxedFlag,
      ...(agentboxSandbox ? { sandbox: agentboxSandbox, sandboxName: 'agentbox' } : {}),
      quest: (sessionID) => (options.quest ?? false) || questSessions.isQuest(sessionID),
      // Trigger provenance (backlog #2 remainder): a trigger-launched quest
      // session resolves its recorded delivery origin here, so the run seed
      // stamps it on `run_started`. No entry = no provenance anywhere.
      triggerOriginFor: (sessionID) => triggerOrigins.originFor(sessionID),
      // Stall nudges ride the host session prompt (steer delivery) through
      // the injection gate in skip mode; the ledger `nudge_sent` event
      // stays the durable record (issues #6/#11).
      nudgeSession: async (sessionID, text) => {
        await injector(sessionID, text, 'steer', 'skip');
      },
      isolated: options.isolated ?? (useAntakarsaWorkspace || gitWorkspace),
      ...(antakarsaWorkspaceUnavailable ? { antakarsaWorkspaceUnavailable: true } : {}),
      env: process.env,
      doneAllowlist: config.doneAllowlist,
      envPassthrough: config.envPassthrough,
      caps: config.caps,
      // Token accounting (issue #6 follow-up): host session totals via
      // session.get, the only verified per-session usage source. Absent on
      // hosts without it, the tools simply emit no usage events.
      ...(typeof context.session.get === 'function'
        ? {
            tokensForSession: async (sessionID: string) => {
              try {
                return totalTokensOf(await context.session.get({ sessionID }));
              } catch {
                return undefined;
              }
            },
          }
        : {}),
      snapshotEvery: config.ledger.snapshotEvery,
      guildhallConfig: configWithCustomAgents(initialConfig, currentCustom),
      modelPricingReport,
      variantStripSet: runtimeVariantStripSet,
      notifications: options.notifications ?? config.notifications,
      ...(toastSurface
        ? {
            notify: async (toast: GuildToast) => {
              await toastSurface.show(toast);
            },
          }
        : {}),
      plansDir,
      runsDir,
      serialize,
      modelForSession: (sessionID) => tracker.resolve(sessionID)?.model,
      // Run lifecycle (issue #9): /stop interrupts bound child sessions via
      // the host interrupt; resume liveness rides the dispatch tracker.
      interruptSession: async (sessionID) => {
        await context.session.interrupt({ sessionID });
      },
      // Ad-hoc background tasks (`guild_task`): a fresh child session per
      // try via the verified session.create + session.prompt surface. The
      // spawner is wired only when both exist; without them the tool is
      // not registered (capability-gated, like token accounting above).
      // Tier picking stays in tools.ts; each retry lands here as a new
      // session.create, so every try is a fresh child session.
      ...(() => {
        const session = context.session as unknown as Record<string, unknown>;
        if (typeof session['create'] !== 'function' || typeof session['prompt'] !== 'function') return {};
        const create = session['create'] as (input: Record<string, unknown>) => Promise<unknown>;
        const prompt = session['prompt'] as (input: Record<string, unknown>) => Promise<unknown>;
        // Normalized ref "provider/model[#variant]" -> host session.create
        // model struct {providerID, id, variant?} (same split as parseModelRef).
        const parseModel = (value: string): Record<string, unknown> => {
          const hash = value.indexOf('#');
          const bare = hash >= 0 ? value.slice(0, hash) : value;
          const variant = hash >= 0 ? value.slice(hash + 1) : undefined;
          const slash = bare.indexOf('/');
          return {
            providerID: slash >= 0 ? bare.slice(0, slash) : '',
            id: slash >= 0 ? bare.slice(slash + 1) : bare,
            ...(variant ? { variant } : {}),
          };
        };
        return {
          spawnTaskSession: async (input: {
            agent: string;
            model?: string;
            prompt: string;
            parentSessionID?: string;
          }) => {
            assertTaskSpawnAgentAllowed(input.agent);
            const info = await create({
              ...(input.parentSessionID ? { parentID: input.parentSessionID } : {}),
              agent: input.agent,
              ...(input.model !== undefined ? { model: parseModel(input.model) } : {}),
            });
            // Prefer the explicit id fields: extractSessionID's ses_ regex
            // would truncate an id containing characters outside [A-Za-z0-9].
            const directID =
              typeof info === 'object' && info !== null
                ? ((info as { sessionID?: unknown }).sessionID ?? (info as { id?: unknown }).id)
                : undefined;
            const sessionID =
              (typeof directID === 'string' && directID ? directID : undefined) ?? extractSessionID(info);
            if (!sessionID) throw new Error('host session.create returned no session id');
            await prompt({ sessionID, text: input.prompt, delivery: 'queue' });
            return { sessionID };
          },
        };
      })(),
      promptTaskSession: async (sessionID, text) => {
        await injector(sessionID, text, 'steer', 'wait');
      },
      bindTaskSession: (binding) => {
        tracker.bindSession({
          nodeId: binding.taskId,
          taskId: binding.taskId,
          tier: binding.tier,
          agent: binding.agent,
          sessionID: binding.sessionID,
          ...(binding.model !== undefined ? { model: binding.model } : {}),
        });
      },
      releaseTaskSession: (sessionID) => {
        tracker.release(sessionID);
      },
      ...(typeof context.session.get === 'function'
        ? {
            taskSessionResult: async (sessionID: string) => {
              try {
                return sessionReplyText(await context.session.get({ sessionID }));
              } catch {
                return undefined;
              }
            },
          }
        : {}),
      liveSession: (sessionID) => tracker.resolve(sessionID) !== undefined,
      childSessions: () => tracker.boundSessions(),
      ...(useAntakarsaWorkspace || gitWorkspace
        ? {
            workspaceFor: (id: string) =>
              useAntakarsaWorkspace
                ? createAntakarsaWorkspace({ root: workspaceRoot, runId: id })
                : createGitWorkspace({ root: workspaceRoot, runId: id }),
          }
        : {}),
      // Shell calls from a node worker run in its worktree (issue #12);
      // resolved lazily through the tracker/ledger like other bindings.
      nodeRootForSession: (sessionID) => {
        if (!toolsStateRef) return undefined;
        const found = findSessionNode(toolDeps, tracker, sessionID);
        if (!found) return undefined;
        const runDeps = resolveRunDeps(toolDeps, found.planName ? { plan: found.planName } : {});
        return toolsStateRef.nodeRoots.get(`${runDeps.runDir}:${found.nodeId}`);
      },
      ...(config.shell ? { shell: config.shell } : {}),
    };
    const toolsState = createToolsState(toolDeps);
    toolsStateRef = toolsState;
    const tools = createGuildTools(toolDeps, toolsState);
    context.tool.transform((editor) => {
      for (const tool of tools) {
        // Our structural GuildTool mirrors Tool.Info; the host's generic
        // ValueSchema is satisfied by the plain JSON Schema inputs.
        editor.add(tool as Parameters<typeof editor.add>[0]);
      }
    });
    // The agent editor's update() creates the agent when the id is absent
    // (docs/build/plugins/server), so the default agents register with the
    // plugin instead of needing an opencode.json agents map. The Arbiter is
    // the sole, default-on reviewer named on review lines (issue #10).
    // Declarative registration: the callback reads the CURRENT toggle
    // holder, so agent.reload() after a config flip re-applies it —
    // enabled agents register visible, disabled ones hide (never removed,
    // so re-enabling is a flag flip).
    // Parse "provider/model[#variant]" into the Agent.Info.model struct the
    // host draft expects ({id, providerID, variant?} — the Model.Ref struct
    // in node_modules/@opencode/schema/dist/model.js:11-16; parse at :18-32).
    const parseModelRef = (value: string | undefined) => {
      if (!value) return undefined;
      const hash = value.indexOf('#');
      const bare = hash >= 0 ? value.slice(0, hash) : value;
      const variant = hash >= 0 ? value.slice(hash + 1) : undefined;
      const slash = bare.indexOf('/');
      const providerID = slash >= 0 ? bare.slice(0, slash) : '';
      const id = slash >= 0 ? bare.slice(slash + 1) : bare;
      return { providerID, id, ...(variant ? { variant } : {}) };
    };
    await context.agent.transform((editor) => {
      for (const [id, agentConfig] of Object.entries(GUILD_AGENTS)) {
        const enabled = (currentAgents as Record<string, boolean>)[id] ?? false;
        if (!enabled) {
          if (!registeredAgents.has(id)) continue;
          editor.update(id, (agent) => {
            agent.hidden = true;
          });
          continue;
        }
        registeredAgents.add(id);
        const modelRef = parseModelRef(currentAgentModels[id as keyof typeof currentAgentModels]);
        // Prompt overrides (agents.<id>.prompt/promptAppend): prompt replaces
        // the built-in system, promptAppend is appended after it.
        const effectiveSystem = effectiveAgentSystem(agentConfig.system, currentCustom.agentPrompts[id]);
        editor.update(id, (agent) => {
          agent.description = agentConfig.description;
          agent.mode = agentConfig.mode;
          agent.system = effectiveSystem;
          agent.hidden = false;
          if (modelRef) {
            agent.model = modelRef as never;
          } else {
            delete agent.model;
          }
          if (agentConfig.permissions) {
            agent.permissions = agentConfig.permissions.map((permission) => ({ ...permission }));
          }
        });
      }
      // Custom agents from config (agents.<id> for non-built-in ids): each
      // enabled definition registers with its own description/mode/system and
      // model pin, permissions = host-default base prepended to the
      // definition's optional rules. Disable hides (never removes, so
      // re-enabling is a flag flip), and a definition deleted from config
      // hides too — the sweep below covers ids no longer defined.
      for (const [id, definition] of Object.entries(currentCustom.customAgents)) {
        if (definition.enabled === false) {
          if (!registeredAgents.has(id)) continue;
          editor.update(id, (agent) => {
            agent.hidden = true;
          });
          continue;
        }
        registeredAgents.add(id);
        const modelRef = parseModelRef(definition.model);
        editor.update(id, (agent) => {
          agent.description = definition.description;
          agent.mode = (definition.mode ?? 'subagent') as never;
          agent.system = definition.system;
          agent.hidden = false;
          if (modelRef) {
            agent.model = modelRef as never;
          } else {
            delete agent.model;
          }
          agent.permissions = [
            ...HOST_DEFAULT_PERMISSIONS.map((permission) => ({ ...permission })),
            ...(definition.permissions ?? []).map((permission) => ({ ...permission })),
          ] as never;
        });
      }
      for (const id of [...registeredAgents]) {
        if (Object.hasOwn(GUILD_AGENTS, id) || Object.hasOwn(currentCustom.customAgents, id)) continue;
        editor.update(id, (agent) => {
          agent.hidden = true;
        });
      }
      // While Guildhall is active the host's built-in general agent is removed:
      // Guildmaster replaces it for primary work and Journeyman for ad-hoc
      // subagents. Guard get(): older hosts/mocks implement only update, and
      // update() would create a missing agent if called blindly. When the
      // editor cannot remove, append a trailing catch-all deny (last-match-wins)
      // so general stays unusable while preserving its existing rules.
      if (typeof editor.get === 'function' && editor.get('general')) {
        if (typeof editor.remove === 'function') {
          editor.remove('general');
        } else {
          editor.update('general', (agent) => {
            const permissions = Array.isArray(agent.permissions)
              ? (agent.permissions as { action: string; resource: string; effect: string }[])
              : [];
            const last = permissions.at(-1);
            const hasCatchAll =
              last?.action === '*' && last?.resource === '*' && last?.effect === 'deny';
            agent.permissions = [
              ...permissions,
              ...(hasCatchAll ? [] : [{ action: '*', resource: '*', effect: 'deny' }]),
            ] as never;
          });
        }
      }
      // Guildmaster is enforced as the host's default agent while it is
      // enabled: the transform sets editor.default('guildmaster') (guarded for
      // older hosts/mocks without default()), and transform replay/reload
      // re-applies it so the default stays in place. Disabled Guildmaster
      // leaves the host default untouched; host built-ins stay available.
      if (((currentAgents as Record<string, boolean>)['guildmaster'] ?? false) && typeof editor.default === 'function') {
        editor.default('guildmaster');
      }
    });
    // Bundled skills (interview/to-graph/handoff) register with the host
    // skill domain so agents can load them on demand. User skills shadow
    // bundled ones by name: names already in the host registry and names
    // found in ~/.config/opencode/skills or <root>/.opencode/skills win,
    // and the bundled copy is skipped. Grants (config.skills) decide which
    // bundled skills may register at all: a skill granted to no enabled
    // agent stays unregistered. Hosts without a skill domain (older mock
    // contexts) degrade honestly with a warning, like the null ports.
    if (typeof context.skill?.transform === 'function') {
      const enabledAgents = Object.entries(currentAgents)
        .filter(([, enabled]) => enabled)
        .map(([id]) => id);
      const userSkillNames = discoverUserSkillNames({
        directories: defaultUserSkillDirectories({
          workspaceRoot,
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        }),
      });
      // Custom agents name their own skill grants in their definition; those
      // names join the same granted set through the existing registration
      // path (a custom naming no skills grants none). Disabled customs grant
      // nothing, like disabled built-ins.
      const grantedSkills = grantedSkillNames(config.skills, enabledAgents);
      for (const definition of Object.values(currentCustom.customAgents)) {
        if (definition.enabled === false) continue;
        for (const name of definition.skills ?? []) grantedSkills.add(name);
      }
      let skillResult: RegisterBundledSkillsResult | undefined;
      await context.skill.transform((editor) => {
        skillResult = registerBundledSkills(editor as never, {
          existingSkillNames: userSkillNames,
          grantedSkillNames: grantedSkills,
        });
      });
      if (skillResult && skillResult.shadowed.length > 0) {
        console.warn(
          `[guildhall] bundled skill(s) shadowed by user skills: ${skillResult.shadowed.join(', ')}`,
        );
      }
    } else {
      console.warn(
        '[guildhall] host skill domain unavailable; bundled skills (interview, to-graph, handoff, tdd, verify, debug) not registered',
      );
    }
    // Live config: guildhall.jsonc changes (e.g. written by the TUI sidebar
    // or /preset) re-apply on the next poll tick. Applied live, to subsequent
    // dispatches/verifications/prompts only (never retroactively): agent
    // toggles and model pins (via agent.reload()), the preset selector, tier
    // chains, caps, the done allowlist, and the quest cue. The command and
    // quest installs below capture these option objects by reference and read
    // them per invocation, so mutating them here reaches the installed hooks.
    // Anything bound at setup stays deferred to the next run start (plugin
    // reload): paths/planPath, shell, integration provider detection (sandbox
    // and workspace), the external-trigger poller, ledger snapshot interval,
    // skills registration/grants,
    // the notifications toggle, and the session-event subscription that
    // tier-chain enabling after startup would need. A cue set through plugin
    // options overrides the file and stays fixed. Malformed config keeps the
    // last good config and warns once per distinct error.
    const guildCommandsOptions: GuildCommandsOptions = {
      plansDir,
      maxNodes: config.caps.maxNodes,
      stopRun: async (planName) => stopRun(toolDeps, toolsState, planName ? { plan: planName } : {}),
      stopAllRuns: async () => stopAllRuns(toolDeps, toolsState),
      inject: injector,
      workspaceRoot,
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      // /preset always registers now (the built-in `default` is always in
      // the list); its toast rides the same guarded host surface as the
      // lifecycle toasts (the command swallows any failure itself).
      presets: config.presets,
      supportedVariants: supportedVariantNames,
      ...(toolDeps.notify ? { notify: toolDeps.notify } : {}),
      // /help lists exactly the tools this host registered, and /status reads
      // the same folded ledger state the graph status does. Both are live
      // closures so later config polls and run progress are reflected.
      tools: toolDescriptors(tools),
      firstRun,
      statusSnapshot: () => statusSnapshot(toolDeps),
    };
    const questHookOptions: QuestHookOptions = {
      sessions: questSessions,
      planPath,
      ...(cue ? { cue } : {}),
      inject: injector,
    };
    // External triggers (config `triggers`, setup-bound like the integration
    // providers above): when enabled at setup, poll the signed file inbox
    // and launch a quest per valid delivery. The live config poll below
    // never starts/stops this — enabling it takes a plugin reload. Disabled
    // (the default) starts nothing and touches no files.
    if (config.triggers?.enabled) {
      const triggerSession = context.session as unknown as Record<string, unknown>;
      const triggerCreate =
        typeof triggerSession['create'] === 'function'
          ? (triggerSession['create'] as (input: Record<string, unknown>) => Promise<unknown>)
          : undefined;
      const triggerDeps: TriggerIntakeDeps = {
        triggersDir: join(workspaceRoot, '.guild', 'triggers'),
        secret: () => process.env[config.triggers!.tokenEnv],
        planPath,
        cue,
        // Always gated live: the report is warn-only interactively, but a
        // trigger-launched quest must never run on a paid or unknown-cost ref.
        modelPricing: () => modelPricingReport.current,
        isRunActive: () => {
          try {
            const deps = resolveRunDeps(toolDeps, {});
            if (!existsSync(deps.runDir)) return false;
            const run = openStore(deps).fold();
            return !run.stopped && !run.finished && Object.keys(run.nodes).length > 0;
          } catch {
            return false;
          }
        },
        markQuest: (sessionID, triggerOrigin) => {
          questSessions.mark(sessionID);
          if (triggerOrigin) triggerOrigins.record(sessionID, triggerOrigin);
        },
        inject: async (sessionID, text, delivery, mode) => injector(sessionID, text, delivery, mode),
        ...(triggerCreate
          ? {
              createSession: async (agent: string) => {
                const info = await triggerCreate({ agent });
                // Same id extraction as the guild_task spawner above.
                const directID =
                  typeof info === 'object' && info !== null
                    ? ((info as { sessionID?: unknown }).sessionID ?? (info as { id?: unknown }).id)
                    : undefined;
                const sessionID =
                  (typeof directID === 'string' && directID ? directID : undefined) ?? extractSessionID(info);
                if (!sessionID) throw new Error('host session.create returned no session id');
                return sessionID;
              },
            }
          : {}),
      };
      const triggerPoll = () => {
        void pollTriggerInbox(triggerDeps).catch((error: unknown) => {
          console.warn(
            `[guildhall] trigger intake poll skipped: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      };
      triggerPoll();
      const triggerTimer = setInterval(triggerPoll, config.triggers.pollMs);
      triggerTimer.unref?.();
      cleanups.push(() => clearInterval(triggerTimer));
    }
    const agentPollMs = options.agentPollMs ?? 2000;
    if (agentPollMs > 0) {
      // Custom definitions and prompt overrides are part of the signature: an
      // edit to either (or a disable/enable flip) re-applies live through the
      // holder + agent.reload() below, exactly like built-in toggles.
      const liveConfigSignature = (
        candidate: ReturnType<typeof loadGuildhallConfig>['config'],
        custom: CustomAgentConfig,
      ): string =>
        JSON.stringify({
          agents: candidate.agents,
          agentModels: candidate.agentModels,
          // Fallback-only edits (chain tails beyond the registered head pin)
          // leave agentModels unchanged; this field makes them apply live.
          agentModelChains: (candidate as unknown as Record<string, unknown>)['agentModelChains'],
          customAgents: custom.customAgents,
          agentPrompts: custom.agentPrompts,
          preset: candidate.preset,
          presets: candidate.presets,
          tiers: candidate.tiers,
          caps: candidate.caps,
          doneAllowlist: candidate.doneAllowlist,
          envPassthrough: candidate.envPassthrough,
          cue: options.cue ?? candidate.cue,
        });
      let lastSignature = liveConfigSignature(initialConfig, currentCustom);
      let lastWarning = '';
      const timer = setInterval(() => {
        void (async () => {
          try {
            const fresh = loadGuildhallConfig({ workspaceRoot });
            // Pricing gate (audit-lag): the pricing report is derived from
            // EXACTLY {tiers, agentModelChains, customAgents}, so compute
            // that signature from the already-loaded candidate BEFORE any
            // catalog read. Unchanged signature + within the throttle =
            // reuse the last catalog instead of `model.list()` every tick.
            // The throttle is the backstop for a catalog-only change (a
            // model appearing or repriced) the config cannot show. A
            // signature change or an expired throttle reads for real, so
            // the strip/report can never lag by more than PRICING_REFRESH_MS.
            const pricingInput = pricingInputSignature(fresh.config);
            const pricingAge = Date.now() - lastPricingRunAt;
            const pricingChanged = pricingInput !== lastPricingInput || pricingAge >= PRICING_REFRESH_MS;
            if (pricingChanged) {
              lastPricingInput = pricingInput;
              lastPricingRunAt = Date.now();
            }
            // Sanitize BEFORE deriving any holder or the poll signature:
            // a catalog change alone (variants now known/unknown) changes
            // the sanitized signature and applies live. The runtime
            // strip-set is not cleared here — learned rejections persist.
            const sanitizedFresh = await applyPricingReport(
              fresh.config,
              pricingChanged ? undefined : lastCatalog,
            );
            const freshCustom = customAgentConfigOf(
              sanitizedFresh,
              workspaceRoot,
              options.homeDir,
              latestSupportedVariants,
              runtimeVariantStripSet,
            );
            const signature = liveConfigSignature(sanitizedFresh, freshCustom);
            if (signature === lastSignature) return;
            lastSignature = signature;
            currentAgents = sanitizedFresh.agents;
            currentAgentModels = sanitizedFresh.agentModels;
            currentCustom = freshCustom;
            toolDeps.guildhallConfig = configWithCustomAgents(sanitizedFresh, freshCustom);
            toolDeps.caps = sanitizedFresh.caps;
            toolDeps.doneAllowlist = sanitizedFresh.doneAllowlist;
            toolDeps.envPassthrough = sanitizedFresh.envPassthrough;
            chainsOn = hasTierChains(sanitizedFresh.tiers) || hasAgentModelChains(sanitizedFresh);
            guildCommandsOptions.maxNodes = fresh.config.caps.maxNodes;
            guildCommandsOptions.presets = fresh.config.presets;
            if (options.cue === undefined) questHookOptions.cue = fresh.config.cue;
            const reload = (context.agent as { reload?: unknown }).reload;
            if (typeof reload === 'function') {
              await reload.call(context.agent);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message !== lastWarning) {
              lastWarning = message;
              console.warn(`[guildhall] live config reload skipped: ${message}`);
            }
          }
        })();
      }, agentPollMs);
      timer.unref?.();
      cleanups.push(() => clearInterval(timer));
    }
    await installGuildCommands(context, guildCommandsOptions);
    await installQuestHook(context, questHookOptions);
    await installQuestCommand(context, questHookOptions);
    // Launch hook 5 (issue #11): one pointer line after compaction. The
    // model.request hook names compaction requests; the marker is spent
    // by the next prompt hook for that session, which appends the line
    // to the prompt in flight. Never graph state, never the system
    // prompt, and only while a run is actually active.
    const compactedSessions = new Set<string>();
    await context.session.hook('model.request', (event) => {
      if (event.kind === 'compaction') markCompactedSession(compactedSessions, event.sessionID);
    });
    // Automatic in-session fallback via the host retry hook: while the host
    // retries a provider failure on the SAME model, steer it onto the next
    // entry of the bound node's combined agent ++ tier chain with
    // `session.switchModel`, so the chain fails over in-session instead of
    // waiting for the terminal-failure nudge below. Bound node/task sessions
    // use agent ++ tier; an UNBOUND session whose `retry.agent` names a
    // configured Guildhall agent is a foreground retry and uses the agent
    // chain only (no tier is known). Non-Guildhall/unknown agents return
    // untouched, and only provider-side errors advance: request/content
    // errors retry (or not) exactly as the host decided. The per-session
    // tried set bounds the steering to at most chain-length switches per
    // session and is seeded from the model the session is already on, so a
    // retry only ever moves forward. After the execution succeeds the
    // session is switched back to its chain head and the tried set is
    // dropped, so the NEXT prompt starts on the main model again; a failed
    // restore keeps both (monotonic continuity) and is logged. The graph
    // nudge path stays the fallback for terminal failures. Assumption,
    // unverified live: `switchModel` takes effect for the host's imminent
    // retry in the same session (the SDK types promise the call, not the
    // timing); a rejection or a ~2s timeout is swallowed, never thrown into
    // the host's retry loop. Bounded diagnostics (fallbackDebug.ts) log one
    // JSON line per hook invocation so a live run can tell a hook that never
    // fired from one that skipped or failed.
    const MAX_RETRY_TRIED_SESSIONS = 128;
    const RETRY_SWITCH_TIMEOUT_MS = 2000;
    const retryTriedModels = new Map<string, Set<string>>();
    // Session -> chain head to restore once its execution succeeds. Recorded
    // only after a successful switch; `agent` feeds the debug line.
    const retryRestoreModels = new Map<string, { head: string; agent: string | null }>();
    interface SwitchModelDomain {
      switchModel?: (input: {
        sessionID: string;
        model: { providerID: string; id: string; variant?: string };
      }) => Promise<unknown>;
    }
    /**
     * Bounded `switchModel`: never hangs or throws into the host loops.
     * Returns 'ok' or a debug outcome string; callers decide what an outcome
     * means for their bookkeeping.
     */
    const switchModelBounded = async (
      sessionDomain: SwitchModelDomain,
      sessionID: string,
      model: string,
    ): Promise<string> => {
      // Strip-set consulted at the switch point itself: a host-rejected
      // variant ref switches to its bare host-default form.
      const ref = parseModelRef(applyVariantStripSet(model, runtimeVariantStripSet));
      if (!ref || !ref.providerID || !ref.id) return 'skip:invalid-model-ref';
      if (typeof sessionDomain.switchModel !== 'function') return 'skip:no-switch-model';
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          sessionDomain.switchModel({ sessionID, model: ref }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('switchModel timed out')), RETRY_SWITCH_TIMEOUT_MS);
          }),
        ]);
        return 'ok';
      } catch (switchError) {
        return `error:${switchError instanceof Error ? switchError.message : String(switchError)}`;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    await context.session.hook('retry', async (retry) => {
      const initialDecision: unknown = (() => {
        try {
          return JSON.parse(JSON.stringify(retry.decision ?? null)) as unknown;
        } catch {
          return retry.decision ?? null;
        }
      })();
      let boundLabel: string | null = null;
      let agentForLog: string | null = null;
      let modelForLog: string | null = null;
      let chainLenForLog = 0;
      let nextModelForLog: string | null = null;
      let triedForLog: Set<string> | undefined;
      let switchOutcome = 'skip:unhandled';
      let logged = false;
      const logRetry = (): void => {
        if (logged) return;
        logged = true;
        const detail = fallbackErrorDetail(retry.error);
        const triedSet = triedForLog ?? retryTriedModels.get(retry.sessionID);
        appendFallbackDebug(fallbackDebugPath, {
          ts: new Date().toISOString(),
          where: 'retry-hook',
          sessionID: retry.sessionID,
          agent: agentForLog,
          model: modelForLog,
          errorType: detail.errorType,
          errorMessage: detail.errorMessage,
          decision: initialDecision,
          bound: boundLabel,
          chainLen: chainLenForLog,
          tried: triedSet ? [...triedSet] : [],
          nextModel: nextModelForLog,
          switch: switchOutcome,
          decisionAfter: (() => {
            try {
              return JSON.parse(JSON.stringify(retry.decision ?? null)) as unknown;
            } catch {
              return retry.decision ?? null;
            }
          })(),
        });
      };
      try {
        const binding = tracker.resolve(retry.sessionID);
        boundLabel = fallbackBoundLabel(binding);
        agentForLog = binding?.agent ?? (retry.agent ? String(retry.agent) : null);
        try {
          modelForLog = retry.model ? canonicalModelRef(retry.model) : null;
        } catch {
          modelForLog = null;
        }
        // Variant-rejection backstop BEFORE the provider gate: the host
        // refused this ref's variant (not the model), so switch the SAME
        // model to its bare host-default ref and retry there — no chain
        // entry is consumed. The rejected variant ref is recorded in this
        // session's tried set so a later provider fallback never re-picks
        // it, and in the process strip-set so every later stamp/pick/
        // switch dispatches bare (never cleared on a config poll).
        const currentRef = ((): string | undefined => {
          try {
            return retry.model ? canonicalModelRef(retry.model) : binding?.model;
          } catch {
            return binding?.model;
          }
        })();
        if (currentRef !== undefined && isVariantRejection(retry.error, currentRef)) {
          const bareRef = noteVariantRejection(currentRef);
          nextModelForLog = bareRef;
          const switched = await switchModelBounded(
            context.session as unknown as SwitchModelDomain,
            retry.sessionID,
            bareRef,
          );
          if (switched !== 'ok') {
            switchOutcome = switched;
            logRetry();
            return;
          }
          switchOutcome = 'ok';
          let tried = retryTriedModels.get(retry.sessionID);
          if (tried) {
            retryTriedModels.delete(retry.sessionID);
          } else {
            tried = new Set<string>();
          }
          retryTriedModels.set(retry.sessionID, tried);
          triedForLog = tried;
          tried.add(currentRef);
          while (retryTriedModels.size > MAX_RETRY_TRIED_SESSIONS) {
            const oldest = retryTriedModels.keys().next().value;
            if (oldest === undefined) break;
            retryTriedModels.delete(oldest);
            retryRestoreModels.delete(oldest);
          }
          if (binding) binding.model = bareRef;
          const restore = retryRestoreModels.get(retry.sessionID);
          if (restore && restore.head === currentRef) {
            retryRestoreModels.set(retry.sessionID, { ...restore, head: bareRef });
          }
          retry.decision = {
            retry: true,
            delay: retry.decision.retry ? Math.min(retry.decision.delay, 500) : 500,
          };
          logRetry();
          return;
        }
        if (!isProviderRetryError(retry.error)) {
          switchOutcome = 'skip:non-provider-error';
          logRetry();
          return;
        }
        // Live config, the same holder execute.before resolves chains from
        // (toolDeps.guildhallConfig is refreshed by the config poll), never
        // the setup-time snapshot.
        const liveConfig = toolDeps.guildhallConfig;
        if (!liveConfig) {
          switchOutcome = 'skip:no-config';
          logRetry();
          return;
        }
        let chain: ReturnType<typeof buildDispatchChain>;
        if (binding) {
          const agentChain = binding.agent ? agentModelChainFor(liveConfig, binding.agent) : undefined;
          chain = buildDispatchChain(agentChain, liveConfig.tiers?.[binding.tier]);
        } else {
          const retryAgent = retry.agent ? String(retry.agent) : undefined;
          if (!isConfiguredGuildhallAgent(liveConfig, retryAgent)) {
            switchOutcome = 'skip:unbound-unknown-agent';
            logRetry();
            return;
          }
          const agentChain = retryAgent ? agentModelChainFor(liveConfig, retryAgent) : undefined;
          chain = buildDispatchChain(agentChain, undefined);
        }
        // Strip-set consulted at the pick: host-rejected variant refs in
        // the live chain read as their bare forms (deduped) for seeding,
        // switching, binding and restore-head bookkeeping alike.
        {
          const strippedModels = [
            ...new Set(chain.models.map((model) => applyVariantStripSet(model, runtimeVariantStripSet))),
          ];
          if (strippedModels.some((model, index) => model !== chain.models[index])) {
            chain = { ...chain, models: strippedModels };
          }
        }
        chainLenForLog = chain.models.length;
        if (chain.models.length === 0) {
          switchOutcome = 'skip:empty-chain';
          logRetry();
          return;
        }
        let tried = retryTriedModels.get(retry.sessionID);
        if (tried) {
          // Refresh the eviction position: least-recently-steered evicts first.
          retryTriedModels.delete(retry.sessionID);
        } else {
          tried = new Set<string>();
        }
        retryTriedModels.set(retry.sessionID, tried);
        triedForLog = tried;
        while (retryTriedModels.size > MAX_RETRY_TRIED_SESSIONS) {
          const oldest = retryTriedModels.keys().next().value;
          if (oldest === undefined) break;
          retryTriedModels.delete(oldest);
          retryRestoreModels.delete(oldest);
        }
        // Seed every chain entry up to the model this session is already on
        // (the binding's or the event's, whichever is furthest along): a
        // retry that started mid-chain only ever advances, never switches
        // BACKWARDS to an earlier entry.
        const currentModel = canonicalModelRef(retry.model);
        let furthest = -1;
        for (const candidate of [binding?.model, currentModel]) {
          if (!candidate) continue;
          const index = chain.models.indexOf(candidate);
          if (index > furthest) furthest = index;
        }
        for (let index = 0; index <= furthest; index += 1) tried.add(chain.models[index]!);
        tried.add(currentModel);
        const next = nextUntriedModel(chain.models, tried);
        if (!next) {
          switchOutcome = 'skip:exhausted-chain';
          logRetry();
          return;
        }
        nextModelForLog = next;
        const sessionDomain = context.session as unknown as SwitchModelDomain;
        const switched = await switchModelBounded(sessionDomain, retry.sessionID, next);
        if (switched !== 'ok') {
          // A failed/slow switch must never hang or throw into the retry
          // hook, and it does NOT burn the entry: the host's own decision
          // (kept untouched) still applies and the same entry is tried again
          // on the next retry event.
          switchOutcome = switched;
          logRetry();
          return;
        }
        switchOutcome = 'ok';
        tried.add(next);
        // Remember the chain head: the next successful execution restores it,
        // so a fallback model never leaks into the following prompt episode.
        retryRestoreModels.set(retry.sessionID, {
          head: chain.models[0]!,
          agent: binding?.agent ?? (retry.agent ? String(retry.agent) : null),
        });
        if (binding) binding.model = next;
        // Steered onto a fresh model: retry once on it. The host's retryAfter
        // can be multi-hour for quota errors and is stale after the switch
        // (the new model has its own limits), so cap it instead of leaving
        // it untouched; a shorter host delay is kept.
        retry.decision = {
          retry: true,
          delay: retry.decision.retry ? Math.min(retry.decision.delay, 500) : 500,
        };
        logRetry();
      } catch (error) {
        if (switchOutcome === 'skip:unhandled') {
          switchOutcome = `error:${error instanceof Error ? error.message : String(error)}`;
        }
        try {
          logRetry();
        } catch {
          // Never throw into the host retry loop.
        }
      }
    });
    /**
     * Undo a retry-hook fallback once its execution succeeded: switch the
     * session back to the chain head and drop its tried set, so the next
     * prompt episode starts from the main model again. A failed restore keeps
     * both for monotonic continuity and is logged; the bounded switch never
     * throws into the event loop.
     */
    const restoreRetryModel = async (sessionID: string): Promise<void> => {
      const record = retryRestoreModels.get(sessionID);
      if (!record) return;
      // A head the host rejected for its variant restores at the bare ref.
      const effectiveHead = applyVariantStripSet(record.head, runtimeVariantStripSet);
      const switched = await switchModelBounded(
        context.session as unknown as SwitchModelDomain,
        sessionID,
        effectiveHead,
      );
      if (switched === 'ok') {
        // The session is back on the head: mirror that on the binding so the
        // next retry seeds from the head, not the abandoned fallback entry.
        const binding = tracker.resolve(sessionID);
        if (binding) binding.model = effectiveHead;
        retryRestoreModels.delete(sessionID);
        retryTriedModels.delete(sessionID);
        return;
      }
      appendFallbackDebug(fallbackDebugPath, {
        ts: new Date().toISOString(),
        where: 'retry-hook',
        sessionID,
        agent: record.agent,
        model: record.head,
        errorType: null,
        errorMessage: '',
        decision: null,
        bound: null,
        chainLen: 0,
        tried: [...(retryTriedModels.get(sessionID) ?? [])],
        nextModel: record.head,
        switch: `restore:${switched}`,
        decisionAfter: null,
      });
    };
    await context.session.hook('prompt', (input) => {
      if (!compactedSessions.delete(input.sessionID)) return;
      const pointer = compactionPointer(toolDeps, tracker, input.sessionID);
      if (pointer) input.prompt.text = `${input.prompt.text}\n${pointer}`;
    });
    // Session-set eviction on disposal: the host type surface has no
    // session.dispose/delete hook (see markCompactedSession above), but
    // the durable `session.deleted` event names the gone session. Both
    // session-scoped sets drop it here: a deleted session can never prompt
    // (so no compaction pointer is owed) and can never cue, dispatch or
    // report again (so no quest refusal decision can read its mark).
    // This subscription is separate from the tier/task one below because
    // that one stays gated on chains/tasks; this one only needs the event
    // stream to exist. Absent stream = the caps remain the backstop.
    const subscribeForDeletion = (context.event as { subscribe?: unknown } | undefined)?.subscribe;
    if (typeof subscribeForDeletion === 'function') {
      const controller = new AbortController();
      void (async () => {
        try {
          for await (const hostEvent of context.event.subscribe({ signal: controller.signal })) {
            const event = hostEvent as { type?: string; data?: { sessionID?: unknown } };
            if (event.type !== 'session.deleted') continue;
            const sessionID = event.data?.sessionID;
            if (typeof sessionID !== 'string' || sessionID === '') continue;
            compactedSessions.delete(sessionID);
            questSessions.release(sessionID);
            triggerOrigins.release(sessionID);
            retryTriedModels.delete(sessionID);
            retryRestoreModels.delete(sessionID);
          }
        } catch {
          // Stream ended or the host is shutting down; the caps bound both
          // sets without the disposal signal.
        }
      })();
      cleanups.push(() => {
        controller.abort();
      });
    }
    // Fallback advance helpers (diagnose-fallback). A provider failure on a
    // dispatched node is recorded in the ledger by markProviderFailure; the
    // dispatch itself belongs to the host, so the plugin deterministically
    // nudges the dispatching session (through the injection gate) to call
    // `graph next` and re-dispatch the node. The chain length bounds it:
    // `graph next` refuses an exhausted chain, and execute.before throws on
    // an exhausted dispatch. A worker/user failure is recorded as
    // failed(not_run) and retries the SAME chain entry; it never advances.
    const nudgeFallback = async (binding: DispatchBinding, detail?: string): Promise<void> => {
      const dispatcher = binding.dispatcherSessionID;
      if (!dispatcher || dispatcher === 'local') return;
      const planArg = binding.planName ? ` with plan "${binding.planName}"` : '';
      const model = binding.model ? ` on ${binding.model}` : '';
      try {
        await injector(
          dispatcher,
          `Guildhall fallback: node ${binding.nodeId} failed${model} with ${detail ?? 'a provider error'}. ` +
            `Call guild_graph with action "next"${planArg}, then re-dispatch the node from its brief ` +
            'if it is listed under retry; an exhausted chain is settled by that call.',
          'steer',
          'skip',
        );
      } catch {
        // Best effort: the ledger failure mark is the durable record.
      }
    };
    // Bounded diagnostics for a terminal execution failure (fallbackDebug.ts):
    // one `exec-failed` line per `session.execution.failed` event. The orphan
    // branch in the event loop logs with `skip:orphan-buffered` and the replay
    // on bind passes `skipDebug`, so each event still yields exactly one line.
    const logExecutionFailureDebug = (
      sessionID: string,
      error: unknown,
      binding: DispatchBinding | undefined,
      switchOutcome: string,
    ): void => {
      try {
        const detail = fallbackErrorDetail(error);
        let chainLen = 0;
        if (binding) {
          try {
            const liveConfig = toolDeps.guildhallConfig;
            if (liveConfig) {
              const agentChain = binding.agent ? agentModelChainFor(liveConfig, binding.agent) : undefined;
              chainLen = buildDispatchChain(agentChain, liveConfig.tiers?.[binding.tier]).models.length;
            }
          } catch {
            chainLen = 0;
          }
        }
        appendFallbackDebug(fallbackDebugPath, {
          ts: new Date().toISOString(),
          where: 'exec-failed',
          sessionID,
          agent: binding?.agent ?? null,
          model: binding?.model ?? null,
          errorType: detail.errorType,
          errorMessage: detail.errorMessage,
          decision: null,
          bound: fallbackBoundLabel(binding),
          chainLen,
          tried: [...(retryTriedModels.get(sessionID) ?? [])],
          nextModel: null,
          switch: switchOutcome,
          decisionAfter: null,
        });
      } catch {
        // appendFallbackDebug never throws; this guards the chain computation.
      }
    };
    const handleExecutionFailure = async (
      sessionID: string,
      error: unknown,
      opts?: { skipDebug?: boolean },
    ): Promise<void> => {
      const binding = tracker.resolve(sessionID);
      if (!opts?.skipDebug) {
        logExecutionFailureDebug(sessionID, error, binding, binding ? 'skip:exec-failed' : 'skip:unbound');
      }
      if (!binding) return;
      // Variant-rejection pre-check (async twin of execute.after): strip
      // to the bare host-default ref and learn it in the strip-set BEFORE
      // classify/mark, so the failure records not_run on the same entry
      // (never a chain advance) and the redispatch stamps bare.
      const variantRejected = binding.model !== undefined && isVariantRejection(error, binding.model);
      if (variantRejected && binding.model !== undefined) {
        binding.model = noteVariantRejection(binding.model);
      }
      const kind = classifyFailure(error);
      if (binding.taskId) {
        await failBackgroundTask(toolDeps, toolsState, {
          sessionID,
          message: errorMessage(error),
          provider: variantRejected ? false : kind === 'provider',
        });
        return;
      }
      const deps = resolveRunDeps(toolDeps, binding.planName ? { plan: binding.planName } : {});
      const marked = await markProviderFailure(deps, serialize, {
        nodeId: binding.nodeId,
        sessionID,
        ...(binding.model !== undefined ? { model: binding.model } : {}),
        message: errorMessage(error),
        ...(kind === 'provider' && !variantRejected ? {} : { reason: 'not_run' as const }),
      });
      if (!marked) return;
      tracker.release(sessionID);
      if (kind === 'provider' || variantRejected) {
        await nudgeFallback(binding, variantRejected ? 'an unsupported variant' : undefined);
      }
    };
    // Bounded orphan-failure buffer: an instant provider error can emit
    // session.execution.failed BEFORE execute.after binds the child session,
    // and the event loop would drop it forever (node stuck, chain never
    // advances). Keep the latest failure per unbound session and replay it on
    // bind. The cap bounds memory; an evicted entry only loses that mark (the
    // stall timeout remains the backstop).
    const MAX_ORPHAN_FAILURES = 32;
    const orphanFailures = new Map<string, unknown>();
    const bufferOrphanFailure = (sessionID: string, error: unknown): void => {
      orphanFailures.delete(sessionID);
      orphanFailures.set(sessionID, error);
      while (orphanFailures.size > MAX_ORPHAN_FAILURES) {
        const oldest = orphanFailures.keys().next().value;
        if (oldest === undefined) break;
        orphanFailures.delete(oldest);
      }
    };
    const replayOrphanFailure = async (sessionID: string): Promise<void> => {
      if (!orphanFailures.has(sessionID)) return;
      const error = orphanFailures.get(sessionID);
      orphanFailures.delete(sessionID);
      // Already logged as `skip:orphan-buffered` when the event arrived.
      await handleExecutionFailure(sessionID, error, { skipDebug: true });
    };
    // Tier-chain fallback (issue #7) and done-command shell enforcement
    // (issue #8). The tracker hooks install unconditionally: binding a
    // subagent call to its child session is also what attributes shell
    // calls to nodes. Chain fallback itself stays inert without configured
    // models — resolveChainPick passes through and input.model is only set
    // when a chain names one. `chainsOn` is the live holder declared at
    // setup, so chains edited after startup gate the sync-error path too.
    {
      await context.tool.hook('execute.before', async (event) => {
        if (event.tool === 'shell') {
          await gateShellToolCall(
            toolDeps,
            tracker,
            serialize,
            event.sessionID,
            event.input,
            typeof event.agent === 'string' ? event.agent : undefined,
          );
          return;
        }
        if (event.tool !== 'subagent') return;
        const input = event.input as Record<string, unknown> | null;
        if (!input) return;
        // The host's built-in general agent is replaced by the Guildhall
        // roster while the plugin is active: refuse it from any parent agent.
        if (input.agent === 'general') throw new Error(GENERAL_AGENT_REFUSAL);
        if (typeof input.prompt !== 'string') return;
        // A `guild_task` brief handed to the subagent tool by hand takes the
        // same path: parseBackgroundTaskPrompt recognises the ad-hoc marker
        // and otherwise the prompt is a run-graph node brief.
        const taskParsed = parseBackgroundTaskPrompt(input.prompt);
        const parsed = taskParsed ?? parseBriefPrompt(input.prompt);
        if (!parsed) {
          // An ad-hoc prompt carries no brief to resolve a chain from, but a
          // configured Guildhall agent must still start on its MAIN model:
          // the dispatcher session may have inherited a model from an earlier
          // failover switch. Stamp the agent chain head only when the caller
          // supplied no model; explicit models and unknown agents stay
          // untouched.
          const adHocAgent =
            typeof input.agent === 'string' && input.agent !== '' ? input.agent : undefined;
          const liveConfig = toolDeps.guildhallConfig;
          if (
            adHocAgent &&
            (input.model === undefined || input.model === null) &&
            isConfiguredGuildhallAgent(liveConfig, adHocAgent)
          ) {
            const head = agentModelChainFor(liveConfig, adHocAgent)?.[0];
            // The tool input takes the string ref verbatim (the host
            // Model.Ref.parse splits `#variant`), exactly like the
            // parsed-brief path below: the object form is only for
            // Agent.Info.model at registration.
            if (head) input.model = applyVariantStripSet(head, runtimeVariantStripSet);
          }
          return;
        }
        // The dispatching host agent picks the agent chain half of the
        // combined chain: the tool input's agent when the host named one
        // (review dispatches target the arbiter), else the brief role's
        // host agent (custom ids from the live resolved config).
        const dispatchAgent =
          typeof input.agent === 'string' && input.agent !== ''
            ? input.agent
            : agentForRole(parsed.role ?? '', registeredCustomAgentIds(toolDeps.guildhallConfig));
        const step = await resolveChainPick(toolDeps, parsed, undefined, dispatchAgent);
        if (step.exhausted) {
          throw new Error(`model chain exhausted for node ${parsed.nodeId}; refusing to dispatch again`);
        }
        // Trust-gate backstop (backlog #3): a hand-copied brief never went
        // through briefFor, so re-evaluate the opt-in gate here and refuse
        // like chain-exhausted, before tracker.remember binds the call.
        // guild_task briefs run outside run graphs and are exempt.
        if (!taskParsed) {
          const trustRefusal = trustGateRefusalForParsedBrief(toolDeps, toolsState, parsed);
          if (trustRefusal !== undefined) throw new Error(trustRefusal);
        }
        // The normalized ref goes on the tool input verbatim — the
        // installed host schema's `Model.Ref.parse` splits `#variant`
        // (node_modules/@opencode/schema/dist/model.js:18-32) and slim's
        // v2 bridge uses the same form in this input on this host
        // (variant-host-support scout) — EXCEPT a ref in the runtime
        // strip-set, which the host already rejected for its variant and
        // which therefore stamps at the bare host-default ref.
        const stampedModel =
          step.model !== undefined ? applyVariantStripSet(step.model, runtimeVariantStripSet) : undefined;
        if (stampedModel !== undefined) input.model = stampedModel;
        tracker.remember(event.id, {
          nodeId: parsed.nodeId,
          tier: parsed.tier,
          ...(taskParsed ? { taskId: taskParsed.taskId } : {}),
          ...(dispatchAgent ? { agent: dispatchAgent } : {}),
          ...(parsed.planName ? { planName: parsed.planName } : {}),
          ...(stampedModel !== undefined ? { model: stampedModel } : {}),
          ...(typeof event.sessionID === 'string' && event.sessionID !== ''
            ? { dispatcherSessionID: event.sessionID }
            : {}),
        });
      });
      await context.tool.hook('execute.after', async (event) => {
        if (event.tool === 'shell') {
          const saved = captureShellToolResult(toolDeps, tracker, event.sessionID, event.id, event);
          truncateToolResult(toolDeps, tracker, event.sessionID, event.id, event, saved);
          return;
        }
        if (event.tool !== 'subagent') {
          // Launch hook 4 for the other tools a node worker uses: only
          // attributed, oversized results are truncated (and persisted).
          truncateToolResult(toolDeps, tracker, event.sessionID, event.id, event);
          // Tracker eviction, after truncation so this call's own attribution
          // stands: a completed report/review from a bound session is where
          // terminal-done becomes known (direct verdict here, review
          // approval via guild_graph). Unbound callers (the Guildmaster's
          // own status/next polls) skip the scan; the succeeded backstop
          // below covers reviewers/workers whose after-hook never fires.
          if (
            event.status === 'completed' &&
            (event.tool === 'guild_report' || event.tool === 'guild_graph') &&
            tracker.resolve(event.sessionID)
          ) {
            releaseDoneBindings(toolDeps, tracker);
          }
          // No quest-mark release on a completed guild_graph call: the
          // call's run being finished/stopped says nothing about a mark
          // this session took by cueing a NEW quest that has not seeded
          // yet (peekQuestRun cannot distinguish that mark). Quest marks
          // leave only via session.deleted (below) or the QuestSessions
          // cap, both of which bound the set finitely.
          return;
        }
        if (event.status === 'completed') {
          const sessionID = extractSessionID(event.result);
          if (sessionID) {
            tracker.bind(event.id, sessionID);
            // A failure event may have raced ahead of this bind; replay it now.
            await replayOrphanFailure(sessionID);
          }
          return;
        }
        // Synchronous tool error (e.g. the host rejects an unavailable model
        // before any child session starts): no session.execution.failed
        // event will ever arrive for this call, so record the failure from
        // the pending binding here or the chain never advances (issue #7
        // live demo). Only a provider failure advances the chain; a worker
        // error is recorded as not_run and retries the same entry.
        const binding = tracker.forget(event.id);
        if (!binding) return;
        // Variant-rejection pre-check BEFORE classify/mark: this is the
        // sync path where the host rejects before any session exists, so
        // no execution-failed event/retry hook ever arrives. Strip to the
        // bare host-default ref, learn it in the strip-set, mark not_run
        // (same chain entry — no entry consumed) and nudge the dispatcher
        // to redispatch, which now stamps the bare ref.
        const variantRejected =
          binding.model !== undefined && isVariantRejection(event.error, binding.model);
        if (variantRejected && binding.model !== undefined) {
          binding.model = noteVariantRejection(binding.model);
        }
        if (binding.taskId) {
          await failBackgroundTask(toolDeps, toolsState, {
            taskId: binding.taskId,
            message: errorMessage(event.error),
            provider: variantRejected ? false : classifyFailure(event.error) === 'provider',
          });
          return;
        }
        if (!chainsOn) return;
        const kind = classifyFailure(event.error);
        const deps = resolveRunDeps(toolDeps, binding.planName ? { plan: binding.planName } : {});
        const marked = await markProviderFailure(deps, serialize, {
          nodeId: binding.nodeId,
          sessionID: 'tool-error',
          ...(binding.model !== undefined ? { model: binding.model } : {}),
          message: errorMessage(event.error),
          ...(kind === 'provider' && !variantRejected ? {} : { reason: 'not_run' as const }),
        });
        if (marked && (kind === 'provider' || variantRejected)) {
          await nudgeFallback(binding, variantRejected ? 'an unsupported variant' : undefined);
        }
      });
      // Shell-domain backstop (issue #8): create.before carries no session,
      // so it can only tighten commands run inside Guildhall's own trees.
      await context.shell.hook('create.before', (input) => {
        applyCreatePolicy(toolDeps, input);
      });
      // Subscribe when tier chains can fail a node OR background tasks can
      // run: both need provider-failure/completion routing by session.
      const subscribe = (context.event as { subscribe?: unknown } | undefined)?.subscribe;
      if ((chainsOn || typeof toolDeps.spawnTaskSession === 'function') && typeof subscribe === 'function') {
        const controller = new AbortController();
        void (async () => {
        try {
          for await (const hostEvent of context.event.subscribe({ signal: controller.signal })) {
            const event = hostEvent as {
              type?: string;
              sessionID?: string;
              error?: unknown;
              data?: { sessionID?: string; error?: unknown; result?: unknown; output?: unknown };
            };
            // Envelope fallback: the verified schema carries the fields under
            // `data`, but a flattened event is accepted too rather than
            // dropping a failure on an unverified envelope shape.
            const sessionID = event.data?.sessionID ?? event.sessionID;
            if (!sessionID) continue;
            if (event.type === 'session.execution.succeeded') {
              // A retry-hook fallback ends with this execution: restore the
              // session's chain head first so the next prompt starts on the
              // main model. Runs for bound and unbound sessions alike.
              await restoreRetryModel(sessionID);
              const binding = tracker.resolve(sessionID);
              if (!binding) continue;
              // Only background tasks settle here; node completion stays the
              // report/review path, exactly as before. For node bindings this
              // is only the latest-safe eviction backstop: the execution has
              // ended, so no further tool calls can arrive from the session,
              // and releaseDoneBindings still retains the binding unless the
              // ledger already records the node terminal-done (e.g. a
              // reviewer whose approval settled it).
              if (binding.taskId) {
                const result = sessionReplyText(event.data);
                await completeBackgroundTask(toolDeps, toolsState, {
                  sessionID,
                  ...(result !== undefined ? { result } : {}),
                });
              } else {
                releaseDoneBindings(toolDeps, tracker);
              }
              continue;
            }
            if (event.type !== 'session.execution.failed') continue;
            const error = event.data?.error ?? event.error;
            if (!tracker.resolve(sessionID)) {
              logExecutionFailureDebug(sessionID, error, undefined, 'skip:orphan-buffered');
              bufferOrphanFailure(sessionID, error);
              continue;
            }
            await handleExecutionFailure(sessionID, error);
          }
        } catch {
          // Stream ended or the host is shutting down; failure marks are
          // re-derivable from the ledger on the next dispatch.
        }
        })();
        cleanups.push(() => {
          controller.abort();
        });
      }
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  },
});
