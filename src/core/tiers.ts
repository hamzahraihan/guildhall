/**
 * Tier chains: an ordered model list per tier with backoff.
 * See docs/spec.md sections 7 and 9.
 */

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
