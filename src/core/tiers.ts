/**
 * Tier chains: an ordered model list per tier with backoff.
 * See docs/spec.md sections 7 and 9.
 */
import type { LedgerEvent } from './ledger/events.ts';

export interface TierChain {
  /** Ordered model ids, first choice first. */
  models: readonly string[];
  /** Delay before each fallback step, ms. Index i applies to the step from models[i] to models[i+1]. */
  backoffMs?: readonly number[];
  /** Delay applied when the chain is exhausted, ms (retry policy). */
  exhaustedBackoffMs?: number;
}

export type TierChains = Record<'fast' | 'standard' | 'deep', TierChain>;

export interface ChainStep {
  /** Model to use next, undefined when the chain is exhausted. */
  model?: string;
  /** Delay to wait before using it, ms. */
  delayMs: number;
  exhausted: boolean;
}

/**
 * How many provider failures each node has had in the LATEST execution
 * epoch, from the ledger. The count doubles as the chain index: after N
 * provider failures the next dispatch tries models[N] (docs/spec.md
 * section 7). A `run_epoch` boundary starts a new execution on a reused run
 * directory, so failures before it belong to the finished execution and no
 * longer count; a ledger without any epoch is one execution (epoch 0) and
 * keeps the plain whole-run count.
 */
export function providerFailureCounts(events: readonly LedgerEvent[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.type === 'run_epoch') {
      counts.clear();
      continue;
    }
    if (event.type !== 'node_failed') continue;
    const payload = event.payload as { id?: unknown; reason?: unknown };
    if (payload.reason !== 'provider' || typeof payload.id !== 'string') continue;
    counts.set(payload.id, (counts.get(payload.id) ?? 0) + 1);
  }
  return counts;
}

/** True when a non-empty chain has been used up by provider failures. */
export function chainExhausted(chain: TierChain, failures: number): boolean {
  return chain.models.length > 0 && failures >= chain.models.length;
}

/**
 * Pick the model for a dispatch after `failures` provider failures on the
 * node: models[failures], delayed by backoffMs[failures - 1] when falling
 * back. An exhausted chain reports exhaustedBackoffMs for the retry policy.
 */
export function pickForFailureCount(chain: TierChain, failures: number): ChainStep {
  if (failures >= chain.models.length) {
    return { delayMs: chain.exhaustedBackoffMs ?? 0, exhausted: true };
  }
  const model = chain.models[failures]!;
  const delayMs = failures === 0 ? 0 : (chain.backoffMs?.[failures - 1] ?? 0);
  return { model, delayMs, exhausted: false };
}

/**
 * Structural view of the resolved-config fields an agent model chain can be
 * read from. Kept deliberately loose (values are normalized at runtime, not
 * trusted): the resolver carries the chain in `agentModelChains` — including
 * a one-element entry for a scalar `model` — and older or alternate shapes
 * may carry an array directly in `agentModels` / a custom definition's
 * `model`. Those legacy fallback fields alone never synthesize a chain from
 * a plain string; the resolved `agentModelChains` entry is authoritative.
 */
export interface AgentModelChainConfigLike {
  readonly agentModelChains?: Readonly<Record<string, unknown>>;
  readonly agentModels?: Readonly<Record<string, unknown>>;
  readonly customAgents?: Readonly<Record<string, { readonly model?: unknown } | undefined>>;
}

function stringChain(value: unknown, allowString: boolean): readonly string[] | undefined {
  if (typeof value === 'string') return allowString && value !== '' ? [value] : undefined;
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    if ('models' in record) return stringChain(record['models'], false);
    if ('model' in record) return stringChain(record['model'], allowString);
  }
  return undefined;
}

/**
 * The per-agent model fallback chain for `agentId` from a resolved config:
 * the `agentModelChains` entry when present (built-ins and customs alike;
 * a scalar model resolves there to a one-element chain, picked at
 * failures=0 exactly like the registration pin), else an array-valued
 * custom definition model or built-in pin. Undefined for unknown agents.
 */
export function agentModelChainFor(
  config: AgentModelChainConfigLike | null | undefined,
  agentId: string,
): readonly string[] | undefined {
  if (!config || !agentId) return undefined;
  const chains = config.agentModelChains;
  if (chains && typeof chains === 'object' && Object.hasOwn(chains, agentId)) {
    return stringChain(chains[agentId], true);
  }
  const custom = config.customAgents?.[agentId];
  const customChain = custom ? stringChain(custom.model, false) : undefined;
  if (customChain !== undefined) return customChain;
  return stringChain(config.agentModels?.[agentId], false);
}

/**
 * Combined dispatch chain for one dispatch: the agent's own model chain
 * first, then the tier chain's models, deduped preserving order.
 *
 * Combined indexing: `backoffMs` and `exhaustedBackoffMs` pass through from
 * the tier chain unchanged, so `backoffMs[j]` applies to the step INTO
 * combined index j+1 — with a non-empty agent chain that step may land on
 * a tier model whose tier-local index differs from j. The array is NOT
 * shifted by the agent chain's length.
 */
export function buildDispatchChain(
  agentChain: readonly string[] | undefined,
  tierChain: TierChain | undefined,
): TierChain {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const model of [...(agentChain ?? []), ...(tierChain?.models ?? [])]) {
    if (!model || seen.has(model)) continue;
    seen.add(model);
    models.push(model);
  }
  const chain: { models: string[]; backoffMs?: readonly number[]; exhaustedBackoffMs?: number } = { models };
  if (tierChain?.backoffMs !== undefined) chain.backoffMs = tierChain.backoffMs;
  if (tierChain?.exhaustedBackoffMs !== undefined) chain.exhaustedBackoffMs = tierChain.exhaustedBackoffMs;
  return chain;
}

/** Pick the model after `current` (undefined = first) in a tier chain. */
export function nextInChain(chain: TierChain, current?: string): ChainStep {
  const index = current === undefined ? -1 : chain.models.indexOf(current);
  const nextIndex = index + 1;
  if (nextIndex >= chain.models.length) {
    return { delayMs: chain.exhaustedBackoffMs ?? 0, exhausted: true };
  }
  const model = chain.models[nextIndex]!;
  const delayMs = nextIndex === 0 ? 0 : (chain.backoffMs?.[nextIndex - 1] ?? 0);
  return { model, delayMs, exhausted: false };
}
