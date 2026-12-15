/**
 * External-trigger intake envelope: pure validation and HMAC-SHA256
 * authentication for signed deliveries dropped into the trigger inbox by
 * an operator-owned forwarder (webhook receiver, cron job, issue poller).
 * The host plugin API has no inbound HTTP/route surface (docs/m0-contract.md),
 * so the file inbox in the adapter is the transport; this module is the
 * contract every delivery must satisfy before it may start a quest run.
 *
 * Fail-closed: any bad field, stale/future timestamp, oversize goal or
 * bad signature rejects the delivery. The secret never enters payloads,
 * files or logs — it is read adapter-side from the env var named by the
 * `triggers.tokenEnv` config key and only ever feeds the HMAC here.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Tier } from './types.ts';

/** Max envelope file size (adapter enforces before parsing); core re-checks goal size. */
export const TRIGGER_MAX_FILE_BYTES = 64 * 1024;
/** Max goal length in characters. */
export const TRIGGER_MAX_GOAL_CHARS = 4000;
/** Max label length in characters. */
export const TRIGGER_MAX_LABEL_CHARS = 200;
/** A delivery stays fresh for 24h after issue (replay/staleness window). */
export const TRIGGER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Clock-skew allowance for deliveries stamped slightly ahead of now. */
export const TRIGGER_MAX_FUTURE_MS = 5 * 60 * 1000;

/** Delivery origins an external forwarder may claim. */
export type TriggerSource = 'webhook' | 'cron' | 'issue';

const TRIGGER_SOURCES: ReadonlySet<string> = new Set(['webhook', 'cron', 'issue']);
const TRIGGER_TIERS: ReadonlySet<string> = new Set(['fast', 'standard', 'deep']);
const DELIVERY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SIGNATURE_PATTERN = /^hmac-sha256=([0-9a-f]{64})$/;
const PAYLOAD_KEYS: ReadonlySet<string> = new Set(['deliveryId', 'source', 'goal', 'issuedAt', 'tier', 'label']);
const ENVELOPE_KEYS: ReadonlySet<string> = new Set(['v', 'signature', 'payload']);

/** The signed payload of one trigger delivery. `tier` is validated but ignored in v1. */
export interface TriggerPayload {
  readonly deliveryId: string;
  readonly source: TriggerSource;
  readonly goal: string;
  /** ISO timestamp; must be within [now-24h, now+5m] at validation. */
  readonly issuedAt: string;
  readonly tier?: Tier;
  readonly label?: string;
}

/** One signed trigger delivery as dropped in the inbox. */
export interface TriggerEnvelope {
  readonly v: 1;
  readonly signature: string;
  readonly payload: TriggerPayload;
}

export interface TriggerValidation {
  readonly ok: boolean;
  /** Every bad field, named (`payload.goal`, `signature`, …); empty when ok. */
  readonly issues: readonly string[];
  readonly payload?: TriggerPayload;
  /** SHA-256 of the canonical payload JSON; present only when ok. */
  readonly payloadHash?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

/**
 * Canonical payload bytes: fields in a fixed order, optionals omitted when
 * absent. Signers (the external forwarder) and this verifier must agree on
 * exactly this encoding; key order in the delivered JSON is irrelevant.
 */
export function canonicalTriggerPayload(payload: TriggerPayload): string {
  const ordered: Record<string, unknown> = {
    deliveryId: payload.deliveryId,
    source: payload.source,
    goal: payload.goal,
    issuedAt: payload.issuedAt,
  };
  if (payload.tier !== undefined) ordered['tier'] = payload.tier;
  if (payload.label !== undefined) ordered['label'] = payload.label;
  return JSON.stringify(ordered);
}

/** SHA-256 hex of the canonical payload — the idempotency/conflict fingerprint. */
export function payloadHashOf(payload: TriggerPayload): string {
  return createHash('sha256').update(canonicalTriggerPayload(payload), 'utf8').digest('hex');
}

/** Sign a payload with the shared secret: `hmac-sha256=<hex>` over the canonical bytes. */
export function signTriggerPayload(payload: TriggerPayload, secret: string): string {
  const mac = createHmac('sha256', secret).update(canonicalTriggerPayload(payload), 'utf8').digest('hex');
  return `hmac-sha256=${mac}`;
}

/**
 * Timing-safe signature verification. Fail-closed: a missing/empty secret,
 * a malformed signature, or any mismatch returns false — never throws.
 */
export function verifyTriggerSignature(
  payload: TriggerPayload,
  signature: string,
  secret: string | undefined,
): boolean {
  if (!secret) return false;
  const match = SIGNATURE_PATTERN.exec(signature);
  if (!match) return false;
  try {
    const expected = createHmac('sha256', secret)
      .update(canonicalTriggerPayload(payload), 'utf8')
      .digest();
    const actual = Buffer.from(match[1]!, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * Validate one parsed envelope against the schema and freshness window.
 * Names every bad field; payload/payloadHash are set only when ok.
 */
export function validateTrigger(raw: unknown, now: Date | number): TriggerValidation {
  const issues: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, issues: [`envelope: expected an object, got ${describe(raw)}`] };
  }
  for (const key of Object.keys(raw)) {
    if (!ENVELOPE_KEYS.has(key)) issues.push(`envelope.${key}: unknown field`);
  }
  if (raw['v'] !== 1) {
    issues.push(`v: expected 1, got ${JSON.stringify(raw['v'])}`);
  }
  const signature = raw['signature'];
  if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) {
    issues.push('signature: expected "hmac-sha256=<64 hex chars>"');
  }
  const body = raw['payload'];
  if (!isRecord(body)) {
    issues.push(`payload: expected an object, got ${describe(body)}`);
    return { ok: false, issues };
  }
  for (const key of Object.keys(body)) {
    if (!PAYLOAD_KEYS.has(key)) issues.push(`payload.${key}: unknown field`);
  }

  const deliveryId = body['deliveryId'];
  if (typeof deliveryId !== 'string' || !DELIVERY_ID_PATTERN.test(deliveryId)) {
    issues.push('payload.deliveryId: expected /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/');
  }
  const source = body['source'];
  if (typeof source !== 'string' || !TRIGGER_SOURCES.has(source)) {
    issues.push(`payload.source: expected "webhook", "cron" or "issue", got ${JSON.stringify(source)}`);
  }
  const goal = body['goal'];
  if (typeof goal !== 'string' || goal.trim() === '' || goal.length > TRIGGER_MAX_GOAL_CHARS) {
    issues.push(
      `payload.goal: expected a string of 1..${TRIGGER_MAX_GOAL_CHARS} characters, got ${
        typeof goal === 'string' ? `${goal.length} chars` : describe(goal)
      }`,
    );
  }
  const issuedAt = body['issuedAt'];
  const issuedMs = typeof issuedAt === 'string' ? Date.parse(issuedAt) : Number.NaN;
  if (!Number.isFinite(issuedMs)) {
    issues.push(`payload.issuedAt: expected an ISO timestamp, got ${JSON.stringify(issuedAt)}`);
  } else {
    const nowMs = now instanceof Date ? now.getTime() : now;
    if (issuedMs < nowMs - TRIGGER_MAX_AGE_MS || issuedMs > nowMs + TRIGGER_MAX_FUTURE_MS) {
      issues.push('payload.issuedAt: outside the [now-24h, now+5m] freshness window');
    }
  }
  const tier = body['tier'];
  if (tier !== undefined && (typeof tier !== 'string' || !TRIGGER_TIERS.has(tier))) {
    issues.push(`payload.tier: expected "fast", "standard" or "deep", got ${JSON.stringify(tier)}`);
  }
  const label = body['label'];
  if (label !== undefined && (typeof label !== 'string' || label.length > TRIGGER_MAX_LABEL_CHARS)) {
    issues.push(`payload.label: expected a string of at most ${TRIGGER_MAX_LABEL_CHARS} characters`);
  }

  if (issues.length > 0) return { ok: false, issues };
  const payload: TriggerPayload = {
    deliveryId: deliveryId as string,
    source: source as TriggerSource,
    goal: goal as string,
    issuedAt: issuedAt as string,
    ...(tier !== undefined ? { tier: tier as Tier } : {}),
    ...(label !== undefined ? { label: label as string } : {}),
  };
  return { ok: true, issues, payload, payloadHash: payloadHashOf(payload) };
}
