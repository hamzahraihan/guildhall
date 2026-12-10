/**
 * Host token-usage reading (issue #6 follow-up): `session.get` is the only
 * verified per-session usage source. `Session.Info.tokens` is a
 * `TokenUsageInfo` ({input, output, reasoning, cache:{read,write}}) whose
 * host-side total sums every component, cache reads/writes included — the
 * ledger records that same total so ceilings compare against what the host
 * itself reports. The parser is deliberately tolerant: any shape it does
 * not recognize yields `undefined` (no usage recorded) rather than a guess.
 */
export function totalTokensOf(info: unknown): number | undefined {
  if (typeof info !== 'object' || info === null) return undefined;
  const tokens = (info as { tokens?: unknown }).tokens;
  if (typeof tokens !== 'object' || tokens === null) return undefined;
  const parts = tokens as Record<string, unknown>;
  let total = 0;
  let seen = false;
  const add = (value: unknown): void => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      total += value;
      seen = true;
    }
  };
  add(parts['input']);
  add(parts['output']);
  add(parts['reasoning']);
  const cache = parts['cache'];
  if (typeof cache === 'object' && cache !== null) {
    const cacheParts = cache as Record<string, unknown>;
    add(cacheParts['read']);
    add(cacheParts['write']);
  }
  return seen ? Math.round(total) : undefined;
}
