/**
 * Tier-chain dispatch support (docs/spec.md sections 7 and 9; issue #7).
 *
 * The adapter learns a dispatch is a Guildhall node by reading the brief the
 * Guildmaster hands to the host `subagent` tool: composeBrief's head line
 * (`# Task <id> (<role>, <tier> tier)`) plus the named-plan line appended for
 * `/execute <name>` runs. The tracker binds subagent tool calls to the child
 * session they return, so a later `session.execution.failed` event can be
 * attributed to the node that session was running. Model fallback itself is
 * one line in the execute.before hook: set the tool input's `model` from the
 * node's combined chain at the index its provider-failure count points to.
 * classifyFailure decides whether a failed execution advances that chain:
 * only provider failures do; worker/user errors retry on the same entry.
 */
import { existsSync } from 'node:fs';
import {
  agentModelChainFor,
  buildDispatchChain,
  pickForFailureCount,
  providerFailureCounts,
  type AgentModelChainConfigLike,
  type ChainStep,
  type TierChains,
} from '../core/tiers.ts';
import type { Tier } from '../core/types.ts';
import { stripVariantSuffix } from './model-variants.ts';
import {
  agentForRole,
  openStore,
  registeredCustomAgentIds,
  resolveRunDeps,
  type GuildToolDeps,
} from './tools.ts';

export { agentForRole };
export {
  applyVariantStripSet,
  isVariantRejection,
  stripUnsupportedVariant,
  stripVariantSuffix,
} from './model-variants.ts';

export interface ParsedBrief {
  nodeId: string;
  tier: Tier;
  /** Role from the brief head (`# Task|Review <id> (<role>, <tier> tier)`), when parsed from one. */
  role?: string;
  /** Named plan/run when the brief carries the pass-plan line. */
  planName?: string;
}

const BRIEF_HEAD = /^# (?:Task|Review) (\S+) \((\w+), (fast|standard|deep) tier\)/m;
// Case-insensitive: worker briefs say `pass plan:` while review briefs
// capitalize it (`Pass plan:`), and both must target the same run.
const PLAN_LINE = /pass plan: "([^"]+)"/i;

/** Extract node id, tier and plan name from a brief handed to a subagent. */
export function parseBriefPrompt(prompt: string): ParsedBrief | undefined {
  const head = BRIEF_HEAD.exec(prompt);
  if (!head) return undefined;
  const plan = PLAN_LINE.exec(prompt);
  return {
    nodeId: head[1]!,
    role: head[2]!,
    tier: head[3] as Tier,
    ...(plan ? { planName: plan[1]! } : {}),
  };
}

export interface ParsedBackgroundTask extends ParsedBrief {
  taskId: string;
}

const BACKGROUND_TASK_MARKER = 'Ad-hoc background task outside any run graph';

/**
 * Parse a `guild_task` brief handed to a subagent: same head shape as a
 * node brief (so the tier hooks apply unchanged), recognised as a task by
 * the ad-hoc marker line taskPromptText carries.
 */
export function parseBackgroundTaskPrompt(prompt: string): ParsedBackgroundTask | undefined {
  if (!prompt.includes(BACKGROUND_TASK_MARKER)) return undefined;
  const parsed = parseBriefPrompt(prompt);
  if (!parsed) return undefined;
  return { ...parsed, taskId: parsed.nodeId };
}

/** True when any tier chain names at least one model. */
export function hasTierChains(chains: TierChains): boolean {
  return Object.values(chains).some((chain) => chain.models.length > 0);
}

/** True when any agent (built-in or custom) carries a non-empty model chain. */
export function hasAgentModelChains(config: AgentModelChainConfigLike | null | undefined): boolean {
  if (!config) return false;
  const ids = new Set<string>();
  for (const source of [config.agentModelChains, config.customAgents, config.agentModels]) {
    if (source && typeof source === 'object') {
      for (const id of Object.keys(source)) ids.add(id);
    }
  }
  return [...ids].some((id) => (agentModelChainFor(config, id)?.length ?? 0) > 0);
}

export interface DispatchBinding {
  nodeId: string;
  tier: Tier;
  planName?: string;
  /** Chain model handed to the tool input for this dispatch. */
  model?: string;
  /** Child session the dispatch returned, once known. */
  sessionID?: string;
  /**
   * Ad-hoc background task id (`guild_task`), when this binding is a task
   * session rather than a run-graph node. `nodeId` mirrors it so existing
   * model/session lookups keep working.
   */
  taskId?: string;
  /** Host agent the dispatch targeted, when known. */
  agent?: string;
  /**
   * Session that issued the subagent tool call (the Guildmaster, or any
   * other dispatcher). A provider failure is reported back to it so the
   * orchestrator can call `graph next` and re-dispatch the retried node.
   */
  dispatcherSessionID?: string;
}

/**
 * Correlates subagent tool calls with child sessions. execute.before stashes
 * the binding under the tool call id; execute.after swaps it to the returned
 * session id, which is what failure events carry.
 */
export class TierDispatchTracker {
  private readonly pending = new Map<string, DispatchBinding>();
  private readonly bound = new Map<string, DispatchBinding>();

  remember(callID: string, binding: DispatchBinding): void {
    this.pending.set(callID, binding);
  }

  bind(callID: string, sessionID: string): DispatchBinding | undefined {
    const binding = this.pending.get(callID);
    this.pending.delete(callID);
    if (!binding) return undefined;
    binding.sessionID = sessionID;
    this.bound.set(sessionID, binding);
    return binding;
  }

  /** Drop a pending binding, returning it so callers can act on it. */
  forget(callID: string): DispatchBinding | undefined {
    const binding = this.pending.get(callID);
    this.pending.delete(callID);
    return binding;
  }

  resolve(sessionID: string): DispatchBinding | undefined {
    return this.bound.get(sessionID);
  }

  /**
   * Bind a session directly, for dispatches that never pass through a
   * subagent tool call (`guild_task` spawns via session.create, so the
   * session id is known before any prompt is delivered).
   */
  bindSession(binding: DispatchBinding & { sessionID: string }): DispatchBinding {
    this.bound.set(binding.sessionID, binding);
    return binding;
  }

  release(sessionID: string): void {
    this.bound.delete(sessionID);
  }

  /**
   * Drop every session bound to one node in one run (worker and reviewer
   * sessions alike), returning the released session ids. Task bindings and
   * other nodes/runs are untouched, so callers can evict a node once its
   * outcome is terminal without disturbing work still in flight.
   */
  releaseNode(nodeId: string, planName?: string): string[] {
    const released: string[] = [];
    for (const [sessionID, binding] of this.bound) {
      if (binding.taskId === undefined && binding.nodeId === nodeId && binding.planName === planName) {
        this.bound.delete(sessionID);
        released.push(sessionID);
      }
    }
    return released;
  }

  /** Child session ids currently bound to a dispatch (issue #9: /stop). */
  boundSessions(): string[] {
    return [...this.bound.keys()];
  }
}

/** Find a child session id in a subagent tool result, whatever its shape. */
export function extractSessionID(result: unknown): string | undefined {
  if (typeof result === 'string') return /ses_[A-Za-z0-9]+/.exec(result)?.[0];
  if (typeof result !== 'object' || result === null) return undefined;
  const record = result as { sessionID?: unknown; metadata?: { sessionID?: unknown } };
  if (typeof record.sessionID === 'string') return record.sessionID;
  if (typeof record.metadata?.sessionID === 'string') return record.metadata.sessionID;
  try {
    return /ses_[A-Za-z0-9]+/.exec(JSON.stringify(result))?.[0];
  } catch {
    return undefined;
  }
}

/** Best-effort message text from a tool-hook error value. */
export function errorMessage(error: unknown): string {
  if (typeof error === 'string' && error) return error;
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return 'provider error';
}

/** How a failed child execution maps onto the model fallback chain. */
export type FailureKind = 'provider' | 'other';

interface FailureDetail {
  type?: string;
  message?: string;
  status?: number;
}

/** Read type/message/status out of the host's error shapes, best effort. */
function failureDetail(error: unknown): FailureDetail {
  if (typeof error === 'string') return error ? { message: error } : {};
  if (error instanceof Error) {
    const detail: FailureDetail = { type: error.name, message: error.message };
    const status = (error as Error & { status?: unknown; statusCode?: unknown }).status ??
      (error as Error & { statusCode?: unknown }).statusCode;
    if (typeof status === 'number') detail.status = status;
    return detail;
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    const detail: FailureDetail = {};
    const type = record['type'] ?? record['name'];
    if (typeof type === 'string' && type) detail.type = type;
    if (typeof record['message'] === 'string' && record['message']) detail.message = record['message'];
    const status = record['status'] ?? record['statusCode'];
    if (typeof status === 'number') detail.status = status;
    return detail;
  }
  return {};
}

/**
 * Abort/cancel/interrupt markers win over everything else: those are the
 * user's or the host's decision, never a reason to spend a fallback model.
 */
const ABORTED_FAILURE = /(abort|cancel|interrupt)/i;
/** Positively provider-side markers (HTTP/network/auth/quota/model availability). */
const PROVIDER_FAILURE =
  /(provider|api.{0,8}(error|key)|rate.?limit|quota|usage.{0,8}limit|too many requests|overload|capacity|unavailable|not available|no such model|model.{0,40}(not found|unavailable|error)|timeout|timed out|network|socket|econn|etimedout|enotfound|fetch failed|billing|payment|insufficient|auth|credential|429|401|402|403|5\d\d)/i;
/** Worker-side markers (output/context limits, invalid request, bad output). */
const WORKER_FAILURE =
  /(user|output.{0,12}length|context.{0,24}(overflow|length|window)|structured.{0,8}output|content.{0,8}filter|invalid.{0,12}(request|argument|prompt|tool)|400|422)/i;

/**
 * Classify a failed child execution (docs/spec.md section 7). Only a
 * positively identified provider failure advances the model chain: a
 * worker/user error retries on the same entry in a fresh session. The
 * host's error taxonomy is not verified live, so the default when nothing
 * matches is 'other' — a misclassified provider error costs a same-model
 * retry (bounded by maxAttempts), while a misclassified worker error would
 * burn a fallback entry and be recorded as a provider failure.
 */
export function classifyFailure(error: unknown): FailureKind {
  const detail = failureDetail(error);
  const status = detail.status;
  const text = `${detail.type ?? ''} ${detail.message ?? ''}`.trim();
  // Hard provider signals first: HTTP throttling/server errors and aborts.
  if (status !== undefined && (status === 429 || status >= 500)) return 'provider';
  if (text && ABORTED_FAILURE.test(text)) return 'other';
  // Retryable/auth/model-missing statuses are provider-side: falling back is
  // exactly the remedy. Other 4xx responses are request/worker problems.
  if (status !== undefined && [401, 402, 403, 404, 408, 409, 425].includes(status)) return 'provider';
  if (text && PROVIDER_FAILURE.test(text)) return 'provider';
  if (status !== undefined && status >= 400) return 'other';
  if (text && WORKER_FAILURE.test(text)) return 'other';
  return 'other';
}

/**
 * A host variant rejection (`Model "..." has no variants. Omit the
 * variant.`) matches no provider token above and so classifies 'other' —
 * deliberately NOT reclassified as provider here: the remedy is the same
 * model at its bare ref, so callers check {@link isVariantRejection}
 * (model-variants.ts, re-exported above) BEFORE classifyFailure and strip
 * to bare without consuming a chain entry.
 */

/** Host model reference (`Model.Ref`) as carried on a retry event. */
export interface ModelRefLike {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string | undefined;
}

/**
 * Canonical `provider/model[#variant]` string for a host model ref — the
 * form chain entries are stored in, so a ref and its chain entry compare
 * equal in a tried set. A ref with no provider id canonicalizes to the
 * bare model id (chain entries in some configs are bare ids).
 */
export function canonicalModelRef(model: ModelRefLike): string {
  const bare = model.providerID ? `${model.providerID}/${model.id}` : model.id;
  return model.variant ? `${bare}#${model.variant}` : bare;
}

/** First chain model not in `tried`, or undefined when none remains untried. */
export function nextUntriedModel(models: readonly string[], tried: ReadonlySet<string>): string | undefined {
  return models.find((model) => !tried.has(model));
}

/**
 * True when a retry-event error is provider-side: classifyFailure's verdict,
 * or a v2 error `type` under the `provider.` namespace (`SessionError.Error`
 * carries `type`/`message`, and a namespaced provider type may carry no
 * other provider signal). Request/content errors are never provider-side
 * here unless classifyFailure already says so.
 */
export function isProviderRetryError(error: unknown): boolean {
  if (classifyFailure(error) === 'provider') return true;
  if (typeof error === 'object' && error !== null) {
    const type = (error as { type?: unknown }).type;
    if (typeof type === 'string' && type.startsWith('provider.')) return true;
  }
  return false;
}

export type Sleep = (ms: number) => Promise<void>;

export const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Pick the chain model for the next dispatch of this node: models[N] where N
 * is the node's provider-failure count in its run ledger, after the chain's
 * backoff for that step. The chain is the combined dispatch chain (the
 * dispatching agent's model chain first, then the tier chain — see
 * buildDispatchChain); `agentId` names that agent, falling back to the
 * brief's role via agentForRole when omitted. Chains with no models
 * configured (neither agent nor tier) pass through exactly as before.
 *
 * Chain entries are normalized refs (`provider/model#variant`): the suffix
 * is part of the step's model string and survives buildDispatchChain's
 * dedupe (keyed on the full ref, so one model at two variants stays two
 * steps). Evidence for putting the suffix on subagent `input.model`
 * verbatim: the installed host schema's `Model.Ref.parse` splits
 * `provider/model#variant` into `{providerID, id, variant}`
 * (node_modules/@opencode/schema/dist/model.js:18-32), and
 * oh-my-opencode-slim's v2 bridge sets the same `id#variant` form in
 * subagent input.model on this host (variant-host-support scout,
 * agent-variants run). What the driver does with a variant a model does
 * not define is unverified live — hence shipped presets assign variants
 * only where the model defines them (see guildhall.example.jsonc).
 */
export async function resolveChainPick(
  baseDeps: GuildToolDeps,
  parsed: ParsedBrief,
  sleep: Sleep = defaultSleep,
  agentId?: string,
): Promise<ChainStep> {
  const effectiveAgent =
    agentId ??
    (parsed.role ? agentForRole(parsed.role, registeredCustomAgentIds(baseDeps.guildhallConfig)) : undefined);
  const chain = buildDispatchChain(
    effectiveAgent ? agentModelChainFor(baseDeps.guildhallConfig, effectiveAgent) : undefined,
    baseDeps.guildhallConfig?.tiers?.[parsed.tier],
  );
  if (chain.models.length === 0) return { delayMs: 0, exhausted: false };
  const deps = resolveRunDeps(baseDeps, parsed.planName ? { plan: parsed.planName } : {});
  let failures = 0;
  if (existsSync(deps.runDir)) {
    failures = providerFailureCounts(openStore(deps).readAll()).get(parsed.nodeId) ?? 0;
  }
  let step = pickForFailureCount(chain, failures);
  // Runtime strip-set (reactive backstop): a ref the host already rejected
  // for its variant dispatches at the bare host-default ref, same entry.
  if (step.model !== undefined && baseDeps.variantStripSet?.has(step.model)) {
    step = { ...step, model: stripVariantSuffix(step.model) };
  }
  if (step.delayMs > 0) await sleep(step.delayMs);
  return step;
}
