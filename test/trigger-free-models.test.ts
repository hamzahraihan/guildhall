/**
 * Free-models-only gate on the unattended trigger path: a trigger-launched
 * quest is refused when the configured-model pricing report lists any paid or
 * unknown-cost ref, and proceeds unchanged when both lists are empty.
 * Fakes: create/inject/mark recorders over temp dirs; no host needed.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pollTriggerInbox, type TriggerIntakeDeps } from '../src/adapter/plugin.ts';
import type { ConfiguredModelReport } from '../src/core/free-models.ts';
import { signTriggerPayload, type TriggerPayload } from '../src/core/trigger.ts';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const SECRET = 'free-models-test-secret-value';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(overrides: Partial<TriggerIntakeDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'guild-trigger-free-'));
  dirs.push(root);
  const triggersDir = join(root, 'triggers');
  for (const sub of ['inbox', 'claimed', 'processed', 'rejected', 'duplicates']) {
    mkdirSync(join(triggersDir, sub), { recursive: true });
  }
  const calls = { create: [] as string[], mark: [] as string[], inject: [] as Array<[string, string, string, string]> };
  let sessionSeq = 0;
  const deps: TriggerIntakeDeps = {
    triggersDir,
    secret: SECRET,
    planPath: join(root, 'plans', 'current.md'),
    cue: 'quest',
    now: () => NOW,
    isRunActive: () => false,
    createSession: async (agent: string) => {
      calls.create.push(agent);
      return `ses_trigger${++sessionSeq}`;
    },
    markQuest: (sessionID: string) => {
      calls.mark.push(sessionID);
    },
    inject: async (sessionID: string, text: string, delivery: string, mode: string) => {
      calls.inject.push([sessionID, text, delivery, mode]);
      return true;
    },
    ...overrides,
  };
  const journal = (): Array<Record<string, unknown>> => {
    const path = join(triggersDir, 'journal.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  return { root, triggersDir, deps, calls, journal };
}

function drop(triggersDir: string, p: TriggerPayload, secret: string = SECRET): void {
  const envelope = { v: 1, signature: signTriggerPayload(p, secret), payload: p };
  writeFileSync(join(triggersDir, 'inbox', `${p.deliveryId}.json`), JSON.stringify(envelope));
}

function payload(overrides: Partial<TriggerPayload> = {}): TriggerPayload {
  return {
    deliveryId: 'del-1',
    source: 'cron',
    goal: 'run the nightly checks',
    issuedAt: '2026-12-14T11:59:00.000Z',
    ...overrides,
  };
}

const PAID: ConfiguredModelReport = {
  paid: [{ path: 'tiers.standard.models[0]', model: 'acme/expensive' }],
  unknown: [],
};
const UNKNOWN: ConfiguredModelReport = {
  paid: [],
  unknown: [{ path: 'agents.construct.model[0]', model: 'acme/unpriced' }],
};
const FREE: ConfiguredModelReport = { paid: [], unknown: [] };

describe('pollTriggerInbox free-models gate', () => {
  it('paid report refuses the trigger: rejected/paid-model-refused, zero sessions, no claimed line', async () => {
    const { triggersDir, deps, calls, journal } = setup({ modelPricing: () => PAID });
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    expect(calls.create).toEqual([]);
    expect(calls.mark).toEqual([]);
    expect(calls.inject).toEqual([]);
    expect(readdirSync(join(triggersDir, 'inbox'))).toEqual([]);
    expect(readdirSync(join(triggersDir, 'claimed'))).toEqual([]);
    expect(readdirSync(join(triggersDir, 'rejected'))).toEqual(['del-1.json']);
    expect(journal()).toHaveLength(1);
    expect(journal()[0]).toMatchObject({ deliveryId: 'del-1', outcome: 'rejected', reason: 'paid-model-refused' });
    expect(journal().some((e) => e['outcome'] === 'claimed')).toBe(false);
  });

  it('unknown-cost report refuses the trigger (fails closed): unknown-model-refused, zero sessions', async () => {
    const { triggersDir, deps, calls, journal } = setup({ modelPricing: () => UNKNOWN });
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    expect(calls.create).toEqual([]);
    expect(calls.mark).toEqual([]);
    expect(calls.inject).toEqual([]);
    expect(readdirSync(join(triggersDir, 'claimed'))).toEqual([]);
    expect(readdirSync(join(triggersDir, 'rejected'))).toEqual(['del-1.json']);
    expect(journal()).toHaveLength(1);
    expect(journal()[0]).toMatchObject({ outcome: 'rejected', reason: 'unknown-model-refused' });
  });

  it('paid wins over unknown when both lists are non-empty', async () => {
    const both: ConfiguredModelReport = { paid: PAID.paid, unknown: UNKNOWN.unknown };
    const { triggersDir, deps, calls, journal } = setup({ modelPricing: () => both });
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    expect(calls.create).toEqual([]);
    expect(journal()).toHaveLength(1);
    expect(journal()[0]).toMatchObject({ outcome: 'rejected', reason: 'paid-model-refused' });
    expect(readdirSync(join(triggersDir, 'rejected'))).toEqual(['del-1.json']);
  });

  it('free report (both lists empty) launches exactly one session: marked, injected, claimed then dispatched', async () => {
    const { triggersDir, deps, calls, journal } = setup({ modelPricing: () => FREE });
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    expect(calls.create).toEqual(['guildmaster']);
    expect(calls.mark).toEqual(['ses_trigger1']);
    expect(calls.inject).toHaveLength(1);
    expect(calls.inject[0]![0]).toBe('ses_trigger1');
    expect(journal().map((e) => e['outcome'])).toEqual(['claimed', 'dispatched']);
    expect(journal()[1]!['sessionID']).toBe('ses_trigger1');
    expect(readdirSync(join(triggersDir, 'processed'))).toEqual(['del-1.json']);
    expect(readdirSync(join(triggersDir, 'rejected'))).toEqual([]);
  });
});
