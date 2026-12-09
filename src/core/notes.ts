/**
 * Field notes: small carry-over messages between nodes, capped before they
 * enter any brief. See docs/spec.md section 6.
 */

/**
 * Approximate tokens. Guildhall ships no tokenizer; this conservative
 * estimate (one token per four characters) is what the cap uses outside M6a's
 * fixed-tokenizer budget check.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Cap a note at a token budget, appending a marker when truncated. */
export function capNote(text: string, maxTokens = 300): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const maxChars = maxTokens * 4;
  const marker = '…[truncated]';
  return text.slice(0, Math.max(0, maxChars - marker.length)) + marker;
}
