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

/** Launch hook 4 (docs/spec.md section 10): tool output shown to a session is truncated at 32 KB. */
export const TOOL_OUTPUT_LIMIT_BYTES = 32 * 1024;

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Truncate oversized tool output to the byte limit, appending a one-line
 * pointer to the saved full text. Returns the input unchanged when it
 * already fits.
 */
export function truncateOversizedOutput(text: string, savedPath: string): string {
  if (byteLength(text) <= TOOL_OUTPUT_LIMIT_BYTES) return text;
  const pointer = `\n[guildhall: output truncated at 32 KB; full output saved to ${savedPath}]`;
  const budget = TOOL_OUTPUT_LIMIT_BYTES - byteLength(pointer);
  if (budget <= 0) return pointer.trimStart();
  const head = new TextDecoder().decode(new TextEncoder().encode(text).subarray(0, budget));
  return head + pointer;
}

/** Cap a note at a token budget, appending a marker when truncated. */
export function capNote(text: string, maxTokens = 300): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const maxChars = maxTokens * 4;
  const marker = '…[truncated]';
  return text.slice(0, Math.max(0, maxChars - marker.length)) + marker;
}
