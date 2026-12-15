/**
 * Core external-trigger envelope validation (config triggers.*): pure
 * envelope checks, freshness window and HMAC verification. Transport
 * (file inbox) lives in test/trigger-intake.test.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  TRIGGER_MAX_GOAL_CHARS,
  canonicalTriggerPayload,
  payloadHashOf,
  signTriggerPayload,
  validateTrigger,
  verifyTriggerSignature,
  type TriggerPayload,
} from '../src/core/trigger.ts';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const SECRET = 'test-trigger-secret';

function payload(overrides: Partial<TriggerPayload> = {}): TriggerPayload {
  return {
    deliveryId: 'del-1',
    source: 'webhook',
    goal: 'fix the flaky test',
    issuedAt: '2026-12-14T11:59:00.000Z',
    ...overrides,
  };
}

function envelope(p: TriggerPayload = payload(), secret: string = SECRET) {
  return { v: 1, signature: signTriggerPayload(p, secret), payload: p };
}

describe('validateTrigger', () => {
  it('accepts a valid envelope and hashes its canonical payload', () => {
    const result = validateTrigger(envelope(), NOW);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.payload?.deliveryId).toBe('del-1');
    expect(result.payloadHash).toBe(payloadHashOf(payload()));
    // Key order in the source object must not change the hash.
    const reordered = JSON.parse(
      '{"label":"x","issuedAt":"2026-12-14T11:59:00.000Z","goal":"fix the flaky test","source":"webhook","deliveryId":"del-1"}',
    ) as TriggerPayload;
    expect(payloadHashOf(reordered)).toBe(payloadHashOf({ ...payload(), label: 'x' }));
    expect(canonicalTriggerPayload(payload())).toContain('"deliveryId":"del-1"');
  });

  it('names every bad field: version, signature, source, deliveryId, goal', () => {
    const result = validateTrigger(
      { v: 2, signature: 'nope', payload: { deliveryId: 'bad id!', source: 'pigeon', goal: '', issuedAt: 'not-a-date' } },
      NOW,
    );
    expect(result.ok).toBe(false);
    const joined = result.issues.join(' ');
    for (const field of ['v', 'signature', 'payload.deliveryId', 'payload.source', 'payload.goal', 'payload.issuedAt']) {
      expect(joined).toContain(field);
    }
  });

  it('rejects missing envelope/payload sections and unknown payload keys', () => {
    expect(validateTrigger(null, NOW).ok).toBe(false);
    expect(validateTrigger({}, NOW).issues.join(' ')).toContain('payload');
    const extra = validateTrigger({ ...envelope(), payload: { ...payload(), admin: true } }, NOW);
    expect(extra.ok).toBe(false);
    expect(extra.issues.join(' ')).toContain('payload.admin');
  });

  it('rejects oversize goals and accepts the boundary', () => {
    const atMax = validateTrigger(envelope(payload({ goal: 'x'.repeat(TRIGGER_MAX_GOAL_CHARS) })), NOW);
    expect(atMax.ok).toBe(true);
    const over = validateTrigger(envelope(payload({ goal: 'x'.repeat(TRIGGER_MAX_GOAL_CHARS + 1) })), NOW);
    expect(over.ok).toBe(false);
    expect(over.issues.join(' ')).toContain('payload.goal');
  });

  it('rejects expired (24h) and far-future (5m) issuedAt, accepts inside the window', () => {
    const expired = envelope(payload({ issuedAt: '2026-12-13T11:59:59.000Z' }));
    expect(validateTrigger(expired, NOW).issues.join(' ')).toContain('payload.issuedAt');
    const future = envelope(payload({ issuedAt: '2026-12-14T12:05:01.000Z' }));
    expect(validateTrigger(future, NOW).issues.join(' ')).toContain('payload.issuedAt');
    const edge = envelope(payload({ issuedAt: '2026-12-14T12:05:00.000Z' }));
    expect(validateTrigger(edge, NOW).ok).toBe(true);
  });

  it('validates optional tier and label when present', () => {
    expect(validateTrigger(envelope(payload({ tier: 'deep', label: 'nightly' })), NOW).ok).toBe(true);
    const badTier = validateTrigger(envelope(payload({ tier: 'ludicrous' as never })), NOW);
    expect(badTier.issues.join(' ')).toContain('payload.tier');
  });
});

describe('trigger HMAC', () => {
  it('verifies a correctly signed payload and rejects wrong secret / tampering', () => {
    const p = payload();
    const signature = signTriggerPayload(p, SECRET);
    expect(signature).toMatch(/^hmac-sha256=[0-9a-f]{64}$/);
    expect(verifyTriggerSignature(p, signature, SECRET)).toBe(true);
    expect(verifyTriggerSignature(p, signature, 'other-secret')).toBe(false);
    expect(verifyTriggerSignature(payload({ goal: 'tampered goal' }), signature, SECRET)).toBe(false);
  });

  it('fails closed (false, never throws) on malformed signatures and missing secrets', () => {
    const p = payload();
    const signature = signTriggerPayload(p, SECRET);
    expect(verifyTriggerSignature(p, 'hmac-sha256=zz', SECRET)).toBe(false);
    expect(verifyTriggerSignature(p, '', SECRET)).toBe(false);
    expect(verifyTriggerSignature(p, signature, '')).toBe(false);
    expect(verifyTriggerSignature(p, signature, undefined)).toBe(false);
  });
});
