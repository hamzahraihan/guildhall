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
 * How many provider failures each node has had, from the ledger. The count
 * doubles as the chain index: after N provider failures the next dispatch
 * tries models[N] (docs/spec.md section 7).
 */
export function providerFailureCounts(events: readonly LedgerEvent[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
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
