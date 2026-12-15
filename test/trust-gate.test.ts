/**
 * Trust gate (backlog #3): opt-in `trust.minOneShotRate` config gating
 * briefs on the per-bucket gate-proven one-shot rate. Unset preserves the
 * exact report-only behavior. See src/core/trust.ts evaluateTrustGate,
 * src/core/config.ts `trust`, and briefFor in src/adapter/tools.ts.
 */
import './fixture-home.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import { createGuildTools, type GuildTool, type GuildToolDeps } from '../src/adapter/tools.ts';
import { resolveGuildhallConfig } from '../src/core/config.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import { DEFAULT_TRUST_MIN_SAMPLES, evaluateTrustGate } from '../src/core/trust.ts';

describe('evaluateTrustGate', () => {
  it('defaults minSamples to 5', () => {
    expect(DEFAULT_TRUST_MIN_SAMPLES).toBe(5);
  });

  it('is off when the threshold is unset or explicitly 0', () => {
    expect(evaluateTrustGate(undefined, undefined)).toBe('off');
    expect(evaluateTrustGate({ oneShot: 0, settled: 100 }, undefined)).toBe('off');
    expect(evaluateTrustGate({ oneShot: 0, settled: 100 }, {})).toBe('off');
    expect(evaluateTrustGate({ oneShot: 0, settled: 100 }, { minOneShotRate: 0 })).toBe('off');
    expect(evaluateTrustGate(undefined, { minSamples: 2 })).toBe('off');
  });

  it('makes no decision below minSamples (0 or 1 samples at rate 0 pass through)', () => {
    expect(evaluateTrustGate(undefined, { minOneShotRate: 0.5 })).toBe('insufficient');
    expect(evaluateTrustGate({ oneShot: 0, settled: 0 }, { minOneShotRate: 0.5 })).toBe('insufficient');
    expect(evaluateTrustGate({ oneShot: 0, settled: 1 }, { minOneShotRate: 0.5 })).toBe('insufficient');
    expect(evaluateTrustGate({ oneShot: 0, settled: 4 }, { minOneShotRate: 0.5 })).toBe('insufficient');
    expect(
      evaluateTrustGate({ oneShot: 0, settled: 3 }, { minOneShotRate: 0.5, minSamples: 4 }),
    ).toBe('insufficient');
  });

  it('breaches strictly below the threshold once minSamples is met', () => {
    expect(evaluateTrustGate({ oneShot: 0, settled: 5 }, { minOneShotRate: 0.5 })).toBe('breach');
    expect(evaluateTrustGate({ oneShot: 2, settled: 5 }, { minOneShotRate: 0.5 })).toBe('breach');
    expect(
      evaluateTrustGate({ oneShot: 0, settled: 3 }, { minOneShotRate: 0.5, minSamples: 3 }),
    ).toBe('breach');
  });

  it('passes at or above the threshold (equality passes)', () => {
    expect(evaluateTrustGate({ oneShot: 1, settled: 2 }, { minOneShotRate: 0.5, minSamples: 2 })).toBe(
      'pass',
    );
    expect(evaluateTrustGate({ oneShot: 5, settled: 10 }, { minOneShotRate: 0.5 })).toBe('pass');
    expect(evaluateTrustGate({ oneShot: 4, settled: 5 }, { minOneShotRate: 0.5 })).toBe('pass');
    expect(evaluateTrustGate({ oneShot: 5, settled: 5 }, { minOneShotRate: 1 })).toBe('pass');
  });
});

describe('trust config', () => {
  it('leaves trust absent (observably undefined) when unset', () => {
    const { config } = resolveGuildhallConfig([{ source: 'c.jsonc', text: '{}' }]);
    expect(config.trust).toBeUndefined();
  });

  it('resolves minOneShotRate and minSamples, preserving an explicit 0 (off)', () => {
    const a = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "trust": { "minOneShotRate": 0.5 } }' },
    ]).config;
    expect(a.trust).toEqual({ minOneShotRate: 0.5 });
    const b = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "trust": { "minOneShotRate": 0, "minSamples": 3 } }' },
    ]).config;
    expect(b.trust).toEqual({ minOneShotRate: 0, minSamples: 3 });
  });

  it('rejects out-of-range or mistyped minOneShotRate naming trust.minOneShotRate', () => {
    for (const bad of ['1.5', '-0.1', '"0.5"', 'null']) {
      expect(() =>
        resolveGuildhallConfig([
          { source: 'c.jsonc', text: `{ "trust": { "minOneShotRate": ${bad} } }` },
        ]),
      ).toThrow(/trust\.minOneShotRate/);
    }
  });

  it('rejects non-positive-integer minSamples naming trust.minSamples', () => {
    for (const bad of ['0', '-1', '2.5', '"5"']) {
      expect(() =>
        resolveGuildhallConfig([
          { source: 'c.jsonc', text: `{ "trust": { "minSamples": ${bad} } }` },
        ]),
      ).toThrow(/trust\.minSamples/);
    }
  });

  it('warns on unknown trust keys', () => {
    const { warnings } = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "trust": { "bogus": 1 } }' },
    ]);
    expect(warnings.some((w) => w.includes('"trust.bogus"'))).toBe(true);
  });

  it('a preset entry can set the trust gate', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "preset": "strict", "presets": { "strict": { "trust": { "minOneShotRate": 0.8, "minSamples": 7 } } } }',
      },
    ]);
    expect(config.trust).toEqual({ minOneShotRate: 0.8, minSamples: 7 });
    expect(config.preset).toBe('strict');
  });
});

const PLAN = `# Trust gate plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Build the thing.
    writes: [src/**]
    done: npm run test
\`\`\`
`;

function fixture(overrides: Partial<GuildToolDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-trust-gate-'));
  const planPath = join(root, 'plan.md');
  writeFileSync(planPath, PLAN, 'utf8');
  const deps: GuildToolDeps = {
    workspaceRoot: root,
    runId: 'gate-run',
    runDir: join(root, '.guild', 'runs', 'gate-run'),
    planPath,
    now: () => 1_700_000_000_000,
    sandboxed: false,
    // Probe-aware (backlog #6): baseline probe (probe.log) fails, report gate passes.
    runCommand: async (_command, outputPath) => (outputPath.endsWith('probe.log') ? 1 : 0),
    changedPaths: async () => [],
    env: {},
    ...overrides,
  };
  return { deps, root };
}

function tools(deps: GuildToolDeps) {
  const pair = createGuildTools(deps);
  return { graph: pair.find((t) => t.name === 'guild_graph')! };
}

function fold(deps: GuildToolDeps) {
  return LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 }).fold();
}

function trustConfig(trust: Record<string, number>) {
  return resolveGuildhallConfig([{ source: 'c.jsonc', text: JSON.stringify({ trust }) }]).config;
}

/** Seed a sibling run (same planPath/spec/fingerprint) with settled/oneShot history. */
async function seedSibling(deps: GuildToolDeps, root: string, settled: number, oneShot: number) {
  await tools(deps).graph.execute({ action: 'next' }, { sessionID: 'gm' });
  const seeded = fold(deps).nodes.a!;
  expect(seeded.state.fingerprint).toBeDefined();
  const sibling = LedgerStore.open({
    dir: join(root, '.guild', 'runs', 'sibling-1'),
    runId: 'sibling-1',
    now: () => 0,
  });
  sibling.append('run_started', { planPath: deps.planPath });
  sibling.append('node_added', { spec: seeded.spec, fingerprint: seeded.state.fingerprint! });
  for (let i = 0; i < settled; i += 1) {
    const attempt = i * 2 + 1;
    sibling.append('node_dispatched', { id: 'a', sessionID: `ses_sib_${attempt}`, attempt });
    if (i >= oneShot) {
      sibling.append('node_failed', { id: 'a', reason: 'provider' });
      sibling.append('node_dispatched', { id: 'a', sessionID: `ses_sib_${attempt + 1}`, attempt: attempt + 1 });
    }
    sibling.append('gate_result', { id: 'a', exitCode: 0, tampered: false });
    sibling.append('node_done', { id: 'a', provenance: 'direct' });
  }
}

function trustNotes(deps: GuildToolDeps): string[] {
  return LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 })
    .readAll()
    .filter((e) => e.type === 'note_added')
    .map((e) => (e.payload as { text?: string }).text ?? '')
    .filter((text) => text.startsWith('trust gate:'));
}

describe('trust gate at brief', () => {
  it('breach withholds the brief, keeps the node ready with 0 attempts, and writes exactly one ledger note', async () => {
    const { deps, root } = fixture({ guildhallConfig: trustConfig({ minOneShotRate: 0.5 }) });
    await seedSibling(deps, root, 5, 0);
    const { graph } = tools(deps);
    const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    expect(brief.output).toContain('trust gate');
    expect(brief.output).toContain('one-shot 0/5');
    expect(existsSync(join(deps.runDir, 'nodes', 'a', 'brief.md'))).toBe(false);
    const node = fold(deps).nodes.a!;
    expect(node.state.attempts).toBe(0);
    expect(node.state.state).toBe('ready');
    expect(trustNotes(deps)).toHaveLength(1);
    expect(trustNotes(deps)[0]).toContain('one-shot 0/5 is below the configured minimum at n=5 samples');

    // Repeat brief: identical refusal, no duplicate ledger note.
    const again = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    expect(again.output).toBe(brief.output);
    expect(trustNotes(deps)).toHaveLength(1);
    expect(fold(deps).nodes.a!.state.attempts).toBe(0);
  });

  it('insufficient samples pass through to a normal brief', async () => {
    const { deps, root } = fixture({ guildhallConfig: trustConfig({ minOneShotRate: 0.5 }) });
    await seedSibling(deps, root, 2, 0);
    const brief = await tools(deps).graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    expect(brief.output).not.toContain('trust gate');
    expect(existsSync(join(deps.runDir, 'nodes', 'a', 'brief.md'))).toBe(true);
    expect(trustNotes(deps)).toHaveLength(0);
  });

  it('an exactly-at-threshold rate passes (equality is not a breach)', async () => {
    const { deps, root } = fixture({
      guildhallConfig: trustConfig({ minOneShotRate: 0.5, minSamples: 2 }),
    });
    await seedSibling(deps, root, 2, 1);
    const brief = await tools(deps).graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    expect(brief.output).not.toContain('trust gate');
    expect(existsSync(join(deps.runDir, 'nodes', 'a', 'brief.md'))).toBe(true);
  });

  it('unset config preserves report-only behavior and the status line byte-identically', async () => {
    const { deps, root } = fixture();
    await seedSibling(deps, root, 5, 0);
    const { graph } = tools(deps);
    const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    expect(brief.output).not.toContain('trust gate');
    expect(existsSync(join(deps.runDir, 'nodes', 'a', 'brief.md'))).toBe(true);
    expect(trustNotes(deps)).toHaveLength(0);
    const status = await graph.execute({ action: 'status' }, { sessionID: 'gm' });
    expect(status.output).toContain('trust a: one-shot 0/5 (n=5)');
    expect(status.output).not.toContain('gate=breach');
  });

  it('explicit threshold 0 disables the gate', async () => {
    const { deps, root } = fixture({ guildhallConfig: trustConfig({ minOneShotRate: 0 }) });
    await seedSibling(deps, root, 5, 0);
    const brief = await tools(deps).graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    expect(brief.output).not.toContain('trust gate');
    expect(existsSync(join(deps.runDir, 'nodes', 'a', 'brief.md'))).toBe(true);
  });

  it('status appends gate=breach when the gate is configured and breached', async () => {
    const { deps, root } = fixture({ guildhallConfig: trustConfig({ minOneShotRate: 0.5 }) });
    await seedSibling(deps, root, 5, 0);
    const status = await tools(deps).graph.execute({ action: 'status' }, { sessionID: 'gm' });
    expect(status.output).toContain('trust a: one-shot 0/5 (n=5) gate=breach');
  });
});

describe('trust gate execute.before backstop', () => {
  /** Mock-host plugin setup (mirrors test/dispatch.test.ts) over a temp repo. */
  async function pluginFixture(configText: string) {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-trust-backstop-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.opencode'), { recursive: true });
    mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
    writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), configText, 'utf8');
    writeFileSync(join(root, '.guild', 'plans', 'current.md'), PLAN, 'utf8');
    const hooks = new Map<string, (event: never) => unknown>();
    const queue: unknown[] = [];
    let wake: (() => void) | undefined;
    const pushEvent = (event: unknown) => {
      queue.push(event);
      wake?.();
    };
    async function* eventStream() {
      for (;;) {
        if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
        const nextEvent = queue.shift();
        if (nextEvent === null) return;
        yield nextEvent;
      }
    }
    const added = new Map<string, GuildTool>();
    const context = {
      app: { version: '2.4.3' },
      options: {},
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      command: {
        transform: (callback: (editor: { add(entry: unknown): void }) => void) => {
          callback({ add: () => undefined });
          return { dispose() {} };
        },
      },
      session: { hook: () => ({ dispose() {} }), prompt: async () => undefined },
      tool: {
        transform: (callback: (editor: { add(entry: GuildTool): void }) => void) => {
          callback({
            add: (entry) => {
              added.set(entry.name, entry);
            },
          });
          return { dispose() {} };
        },
        hook: (name: string, callback: (event: never) => unknown) => {
          hooks.set(name, callback);
          return { dispose() {} };
        },
      },
      shell: { hook: () => ({ dispose() {} }) },
      event: { subscribe: () => eventStream() },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    const runDir = join(root, '.guild', 'runs', 'current');
    const foldRun = () => LedgerStore.open({ dir: runDir, runId: 'current', now: () => 0 }).fold();
    const graph = added.get('guild_graph')!;
    // Start the current run, then seed a sibling run with 5 settled / 0 one-shot.
    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    const seeded = foldRun().nodes.a!;
    const sibling = LedgerStore.open({
      dir: join(root, '.guild', 'runs', 'sibling-1'),
      runId: 'sibling-1',
      now: () => 0,
    });
    sibling.append('run_started', { planPath: join(root, '.guild', 'plans', 'current.md') });
    sibling.append('node_added', { spec: seeded.spec, fingerprint: seeded.state.fingerprint! });
    for (let i = 0; i < 5; i += 1) {
      const attempt = i * 2 + 1;
      sibling.append('node_dispatched', { id: 'a', sessionID: `ses_sib_${attempt}`, attempt });
      sibling.append('node_failed', { id: 'a', reason: 'provider' });
      sibling.append('node_dispatched', { id: 'a', sessionID: `ses_sib_${attempt + 1}`, attempt: attempt + 1 });
      sibling.append('gate_result', { id: 'a', exitCode: 0, tampered: false });
      sibling.append('node_done', { id: 'a', provenance: 'direct' });
    }
    const before = hooks.get('execute.before')!;
    const handCopiedBrief =
      '# Task a (construct, standard tier)\n\nHand-copied brief that never went through guild_graph brief.';
    const callBefore = (id: string) =>
      before({
        tool: 'subagent',
        id,
        sessionID: 'gm',
        agent: 'guildmaster',
        messageID: 'm1',
        input: { prompt: handCopiedBrief },
      } as never);
    const trustNotesInRun = () =>
      LedgerStore.open({ dir: runDir, runId: 'current', now: () => 0 })
        .readAll()
        .filter((e) => e.type === 'note_added')
        .map((e) => (e.payload as { text?: string }).text ?? '')
        .filter((text) => text.startsWith('trust gate:'));
    return {
      callBefore,
      foldRun,
      trustNotesInRun,
      cleanup: () => {
        cleanup?.();
        pushEvent(null);
      },
    };
  }

  it('refuses a hand-copied brief that bypassed briefFor, before any dispatch binding', async () => {
    const fx = await pluginFixture(
      '{ "trust": { "minOneShotRate": 0.5 }, "integrations": { "sandbox": "off" } }',
    );
    try {
      await expect(fx.callBefore('call-breach')).rejects.toThrow(/trust gate: brief withheld; one-shot 0\/5/);
      const node = fx.foldRun().nodes.a!;
      expect(node.state.state).toBe('ready');
      expect(node.state.attempts).toBe(0);
      expect(fx.trustNotesInRun()).toHaveLength(1);
      // Repeat attempt: same refusal, no duplicate ledger note.
      await expect(fx.callBefore('call-breach-2')).rejects.toThrow(/trust gate/);
      expect(fx.trustNotesInRun()).toHaveLength(1);
      expect(fx.foldRun().nodes.a!.state.attempts).toBe(0);
    } finally {
      fx.cleanup();
    }
  });

  it('passes a hand-copied brief through when the trust gate is unset (report-only)', async () => {
    const fx = await pluginFixture('{ "integrations": { "sandbox": "off" } }');
    try {
      await expect(fx.callBefore('call-open')).resolves.toBeUndefined();
      expect(fx.trustNotesInRun()).toHaveLength(0);
    } finally {
      fx.cleanup();
    }
  });
});
