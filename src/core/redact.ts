/**
 * Secret redaction before anything hits disk. See docs/spec.md section 3.
 * Env values whose names look secret, plus known credential formats.
 */

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/i;

/** Minimum env value length to redact, so short values cannot nuke all text. */
const MIN_SECRET_LENGTH = 4;

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xoxb-[A-Za-z0-9-]+/g,
  /(?<=Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
];

export const REDACTED = '[redacted]';

/** Redact secrets from one string. */
export function redactText(text: string, env: Record<string, string | undefined> = {}): string {
  let out = text;
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && value.length >= MIN_SECRET_LENGTH && SECRET_NAME.test(name)) {
      out = out.split(value).join(REDACTED);
    }
  }
  for (const pattern of CREDENTIAL_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/** Deep-redact every string in a JSON-like value. */
export function redactValue(value: unknown, env: Record<string, string | undefined> = {}): unknown {
  if (typeof value === 'string') return redactText(value, env);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, env));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactValue(item, env);
    return out;
  }
  return value;
}
