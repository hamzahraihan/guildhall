/**
 * Adapter external-trigger intake: signed file inbox -> one quest session.
 * Fakes: create/inject/mark recorders over temp dirs; no host needed.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pollTriggerInbox, type TriggerIntakeDeps } from '../src/adapter/plugin.ts';
import { signTriggerPayload, type TriggerPayload } from '../src/core/trigger.ts';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const SECRET = 'intake-test-secret-value';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(overrides: Partial<TriggerIntakeDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'guild-trigger-'));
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

describe('pollTriggerInbox', () => {
  it('valid file -> one guildmaster session, marked + quest prompt injected, claimed->dispatched, file processed', async () => {
    const { triggersDir, deps, calls, journal } = setup();
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    expect(calls.create).toEqual(['guildmaster']);
    expect(calls.mark).toEqual(['ses_trigger1']);
    expect(calls.inject).toHaveLength(1);
    const [sessionID, text, delivery, mode] = calls.inject[0]!;
    expect(sessionID).toBe('ses_trigger1');
    expect(delivery).toBe('queue');
    expect(mode).toBe('wait');
    expect(text).toContain('Quest (cue "quest")');
    expect(text).toContain('run the nightly checks');
    expect(text).toContain('data written by another node');
    expect(readdirSync(join(triggersDir, 'processed'))).toEqual(['del-1.json']);
    expect(readdirSync(join(triggersDir, 'inbox'))).toEqual([]);
    expect(journal().map((e) => e['outcome'])).toEqual(['claimed', 'dispatched']);
    expect(journal()[1]!['sessionID']).toBe('ses_trigger1');
    // Secret and signature never reach the journal.
    const journalText = readFileSync(join(triggersDir, 'journal.jsonl'), 'utf8');
    expect(journalText).not.toContain(SECRET);
    expect(journalText).not.toContain('hmac-sha256=');
  });

  it('replay of same deliveryId+payload is idempotent: duplicate drop, no second launch', async () => {
    const { triggersDir, deps, calls, journal } = setup();
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    expect(calls.create).toHaveLength(1);
    expect(readdirSync(join(triggersDir, 'duplicates'))).toEqual(['del-1.json']);
    expect(journal().map((e) => e['outcome'])).toEqual(['claimed', 'dispatched', 'duplicate']);
  });

  it('same deliveryId with different payload is a conflict: rejected, no launch', async () => {
    const { triggersDir, deps, calls, journal } = setup();
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    drop(triggersDir, payload({ goal: 'a different, signed goal' }));
    await pollTriggerInbox(deps);
    expect(calls.create).toHaveLength(1);
    expect(readdirSync(join(triggersDir, 'rejected'))).toEqual(['del-1.json']);
    expect(journal().at(-1)).toMatchObject({ outcome: 'conflict' });
  });

  it('bad HMAC, missing secret, malformed JSON and expired envelopes fail closed: rejected + journaled, zero launches', async () => {
    const { triggersDir, deps, calls, journal } = setup();
    drop(triggersDir, payload({ deliveryId: 'bad-hmac' }), 'wrong-secret');
    drop(triggersDir, payload({ deliveryId: 'expired', issuedAt: '2026-12-12T00:00:00.000Z' }));
    writeFileSync(join(triggersDir, 'inbox', 'broken.json'), '{ not json');
    await pollTriggerInbox(deps);
    expect(calls.create).toEqual([]);
    expect(calls.inject).toEqual([]);
    expect(readdirSync(join(triggersDir, 'rejected')).sort()).toEqual(['bad-hmac.json', 'broken.json', 'expired.json']);
    const outcomes = journal().map((e) => `${e['deliveryId']}:${e['outcome']}:${String(e['reason'] ?? '')}`);
    expect(outcomes.some((o) => o.startsWith('bad-hmac:rejected:bad-signature'))).toBe(true);
    expect(outcomes.some((o) => o.startsWith('expired:rejected'))).toBe(true);
    expect(outcomes.some((o) => o.startsWith('broken:rejected:invalid-json'))).toBe(true);

    const noSecret = setup({ secret: undefined });
    drop(noSecret.triggersDir, payload());
    await pollTriggerInbox(noSecret.deps);
    expect(noSecret.calls.create).toEqual([]);
    expect(noSecret.journal().at(-1)).toMatchObject({ outcome: 'rejected', reason: 'no-secret-configured' });
    expect(readdirSync(join(noSecret.triggersDir, 'rejected'))).toEqual(['del-1.json']);
  });

  it('active run defers: file stays in inbox, no journal line, no launch', async () => {
    const { triggersDir, deps, calls, journal } = setup({ isRunActive: () => true });
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    expect(calls.create).toEqual([]);
    expect(journal()).toEqual([]);
    expect(readdirSync(join(triggersDir, 'inbox'))).toEqual(['del-1.json']);
  });

  it('crash-after-claim: startup sweep rejects claimed-without-dispatched and never launches it', async () => {
    const { triggersDir, deps, calls, journal } = setup();
    const p = payload();
    const envelope = { v: 1, signature: signTriggerPayload(p, SECRET), payload: p };
    writeFileSync(join(triggersDir, 'claimed', 'del-1.json'), JSON.stringify(envelope));
    writeFileSync(
      join(triggersDir, 'journal.jsonl'),
      `${JSON.stringify({ ts: NOW.toISOString(), deliveryId: 'del-1', source: 'cron', outcome: 'claimed', payloadHash: 'x' })}\n`,
    );
    await pollTriggerInbox(deps);
    expect(calls.create).toEqual([]);
    expect(readdirSync(join(triggersDir, 'claimed'))).toEqual([]);
    expect(readdirSync(join(triggersDir, 'rejected'))).toEqual(['del-1.json']);
    expect(journal().at(-1)).toMatchObject({ outcome: 'rejected', reason: 'crashed-after-claim' });
  });

  it('single-flight: two concurrent polls launch exactly once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { triggersDir, deps, calls } = setup({
      createSession: async (agent: string) => {
        calls.create.push(agent);
        await gate;
        return 'ses_trigger1';
      },
    });
    drop(triggersDir, payload());
    const first = pollTriggerInbox(deps);
    const second = pollTriggerInbox(deps);
    release();
    await Promise.all([first, second]);
    expect(calls.create).toEqual(['guildmaster']);
    expect(calls.inject).toHaveLength(1);
  });

  it('missing spawner capability fails closed without claiming a launch', async () => {
    const { triggersDir, deps, calls, journal } = setup({ createSession: undefined });
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    expect(calls.inject).toEqual([]);
    expect(journal().at(-1)).toMatchObject({ outcome: 'rejected', reason: 'no-spawner-capability' });
    expect(readdirSync(join(triggersDir, 'rejected'))).toEqual(['del-1.json']);
  });

  it('launch failure after claim is journaled rejected and the file lands in rejected/', async () => {
    const { triggersDir, deps, journal } = setup({
      createSession: async () => {
        throw new Error('host unavailable');
      },
    });
    drop(triggersDir, payload());
    await pollTriggerInbox(deps);
    expect(journal().map((e) => e['outcome'])).toEqual(['claimed', 'rejected']);
    expect(journal().at(-1)).toMatchObject({ reason: 'launch-failed' });
    expect(readdirSync(join(triggersDir, 'rejected'))).toEqual(['del-1.json']);
  });
});
