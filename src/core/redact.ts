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

/**
 * Bounded cache of env-derived secret values, keyed by a fingerprint of the
 * env entries (names, values and order, JSON-encoded). The fingerprint is
 * rebuilt from the live env on every top-level call, so mutating env between
 * calls (e.g. `process.env` in tests) changes the key and can never hit a
 * stale matcher. Cap 16, oldest evicted first: env snapshots in play are few
 * and stable, and the small bound limits retention of rotated-out values
 * that the fingerprint keys necessarily hold. Entry order is preserved, so
 * overlapping secrets redact exactly as the uncached scan did.
 */
const SECRET_CACHE_MAX = 16;
const secretCache = new Map<string, readonly string[]>();

function secretValuesForEnv(env: Record<string, string | undefined>): readonly string[] {
  const entries = Object.entries(env);
  const key = JSON.stringify(entries);
  const cached = secretCache.get(key);
  if (cached !== undefined) return cached;
  const secrets: string[] = [];
  for (const [name, value] of entries) {
    if (value !== undefined && value.length >= MIN_SECRET_LENGTH && SECRET_NAME.test(name)) {
      secrets.push(value);
    }
  }
  if (secretCache.size >= SECRET_CACHE_MAX) {
    const oldest = secretCache.keys().next().value;
    if (oldest !== undefined) secretCache.delete(oldest);
  }
  secretCache.set(key, secrets);
  return secrets;
}

function redactTextWithSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const value of secrets) {
    out = out.split(value).join(REDACTED);
  }
  for (const pattern of CREDENTIAL_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/** Redact secrets from one string. */
export function redactText(text: string, env: Record<string, string | undefined> = {}): string {
  return redactTextWithSecrets(text, secretValuesForEnv(env));
}

/** Deep-redact every string in a JSON-like value. */
export function redactValue(value: unknown, env: Record<string, string | undefined> = {}): unknown {
  // Derived lazily on the first string and reused for every later string, so
  // the env scan/fingerprint runs once per top-level call, not per string —
  // and non-string inputs never touch env, exactly as before.
  let secrets: readonly string[] | undefined;
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') {
      secrets ??= secretValuesForEnv(env);
      return redactTextWithSecrets(item, secrets);
    }
    if (Array.isArray(item)) return item.map(walk);
    if (item !== null && typeof item === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, sub] of Object.entries(item)) out[key] = walk(sub);
      return out;
    }
    return item;
  };
  return walk(value);
}
