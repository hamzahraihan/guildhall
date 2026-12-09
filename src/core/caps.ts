/**
 * Run caps: node count, attempts and token ceiling. See docs/spec.md sections 7-8.
 */

export interface Caps {
  /** Max nodes in a run. 24 for /plan + /execute, 12 for a quest. */
  maxNodes: number;
  /** Token ceiling for the whole run, from config. */
  maxTokens?: number;
  /** Attempts per node, already on each spec as maxAttempts. */
  maxAttempts: number;
}

export const DEFAULT_CAPS: Caps = { maxNodes: 24, maxAttempts: 2 };

export type CapHit = 'nodes' | 'tokens';

export interface CapCheck {
  /** Undefined when dispatching may continue. */
  hit?: CapHit;
  detail: string;
}

/** Check the run-level caps before dispatching more work. */
export function checkCaps(caps: Caps, run: { nodeCount: number; tokens: number }): CapCheck {
  if (run.nodeCount > caps.maxNodes) {
    return { hit: 'nodes', detail: `node cap: ${run.nodeCount} nodes > ${caps.maxNodes}` };
  }
  if (caps.maxTokens !== undefined && run.tokens >= caps.maxTokens) {
    return { hit: 'tokens', detail: `token cap: ${run.tokens} >= ${caps.maxTokens}` };
  }
  return { detail: 'within caps' };
}
