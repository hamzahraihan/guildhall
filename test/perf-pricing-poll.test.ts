/**
 * Pricing poll regression (audit-lag culprit 2): the 2s config tick must not
 * call the host `model.list()` when nothing that can change the pricing
 * report (exactly `tiers`, `agentModelChains`, `customAgents`, the fields
 * `analyzeConfiguredModels` reads) has changed, and must re-read it as soon
 * as one of those does. The setup read stays unconditional, so the first
 * report still lands.
 *
 * Modeled on the `free-model visibility (warn-only)` describe and its
 * `pricingHost` mock in test/adapter.test.ts (that file is read-only here).
 */
import './fixture-home.ts';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import type { GuildToast } from '../src/adapter/tools.ts';

function fixture(): { root: string; configPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-pricing-poll-'));
  mkdirSync(join(root, '.opencode'), { recursive: true });
  const configPath = join(root, '.opencode', 'guildhall.jsonc');
  writeFileSync(configPath, '{ "integrations": { "sandbox": "off" }, "presets": { "default": {} } }', 'utf8');
  return { root, configPath };
}

/** Mock host shaped like `pricingHost` in adapter.test.ts. */
function pollHost(root: string, model: unknown, agentPollMs: number) {
  const drafts = new Map<string, Record<string, unknown>>();
  const toasts: GuildToast[] = [];
  let transformCallback:
    | ((editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void)
    | undefined;
  const context = {
    app: { version: '2.4.3' },
    options: { runId: 'pricing-poll', planPath: join(root, 'plan.md'), agentPollMs },
    location: { directory: root },
    model,
    ui: {
      toast: {
        show: (toast: GuildToast) => {
          toasts.push(toast);
        },
      },
    },
    agent: {
      transform: (callback: (editor: { update(id: string, fn: (agent: Record<string, unknown>) => void): void }) => void) => {
        transformCallback = callback;
        callback({
          update: (id, fn) => {
            const agent = drafts.get(id) ?? {};
            fn(agent);
            drafts.set(id, agent);
          },
        });
        return { dispose() {} };
      },
      // The host re-applies registered transforms on reload, exactly as in
      // the existing live-reload tests (adapter.test.ts).
      reload: async () => {
        transformCallback?.({
          update: (id, fn) => {
            const agent = drafts.get(id) ?? {};
            fn(agent);
            drafts.set(id, agent);
          },
        });
      },
    },
    command: { transform: () => ({ dispose() {} }) },
    session: { hook: () => ({ dispose() {} }) },
    tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
    shell: { hook: () => ({ dispose() {} }) },
  };
  return { context, drafts, toasts };
}

const zeroCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];

describe('pricing poll gating', () => {
  it('reads model.list once across ticks with an unchanged config', async () => {
    const { root, configPath } = fixture();
    writeFileSync(
      configPath,
      JSON.stringify({
        integrations: { sandbox: 'off' },
        agents: { construct: { model: 'acme/cheap' } },
        presets: { default: {} },
      }),
      'utf8',
    );
    let listCalls = 0;
    const model = {
      list: async () => {
        listCalls += 1;
        return {
          data: [
            { providerID: 'acme', id: 'cheap', cost: zeroCost },
            { providerID: 'acme', id: 'expensive', cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }] },
          ],
        };
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const host = pollHost(root, model, 15);
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    try {
      // The setup read is unconditional: the first report always lands.
      expect(listCalls).toBe(1);
      // ~10 ticks with an unchanged pricing signature: at most one extra
      // read is allowed (nothing here can legitimately invalidate it).
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(listCalls).toBeLessThanOrEqual(2);
      // The free head is still classified free and never warned about.
      expect(host.drafts.get('construct')?.['model']).toEqual({ providerID: 'acme', id: 'cheap' });
      expect(warn.mock.calls.filter(([line]) => String(line).includes('paid model'))).toHaveLength(0);
    } finally {
      cleanup?.();
      warn.mockRestore();
    }
  }, 30_000);

  it('re-applies the pricing report when a configured model ref changes', async () => {
    const { root, configPath } = fixture();
    writeFileSync(
      configPath,
      JSON.stringify({
        integrations: { sandbox: 'off' },
        agents: { construct: { model: 'acme/cheap' } },
        presets: { default: {} },
      }),
      'utf8',
    );
    let listCalls = 0;
    const model = {
      list: async () => {
        listCalls += 1;
        return {
          data: [
            { providerID: 'acme', id: 'cheap', cost: zeroCost },
            { providerID: 'acme', id: 'expensive', cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }] },
          ],
        };
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const host = pollHost(root, model, 15);
    const cleanup = (await plugin.setup(host.context as never)) as (() => void) | undefined;
    try {
      expect(listCalls).toBe(1);
      expect(host.toasts.some((toast) => toast.message.includes('paid model'))).toBe(false);
      // A configured-model ref change is part of the pricing signature, so
      // the next tick must read the catalog again and report the paid head.
      writeFileSync(
        configPath,
        JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: { construct: { model: 'acme/expensive' } },
          presets: { default: {} },
        }),
        'utf8',
      );
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !host.toasts.some((toast) => toast.message.includes('paid model'))) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(listCalls).toBeGreaterThanOrEqual(2);
      expect(warn.mock.calls.filter(([line]) => String(line).includes('paid model'))).toHaveLength(1);
      expect(host.toasts.filter((toast) => toast.message.includes('paid model'))).toHaveLength(1);
      // Warn-only: the paid ref is still the registered pin.
      expect(host.drafts.get('construct')?.['model']).toEqual({ providerID: 'acme', id: 'expensive' });
    } finally {
      cleanup?.();
      warn.mockRestore();
    }
  }, 30_000);
});
