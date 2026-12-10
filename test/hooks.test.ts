/**
 * Launch hooks (issue #11): the injection gate around internal prompts,
 * oversized tool-output truncation, and the one-line post-compaction
 * pointer. Driven with a mock host and fake sessions; the stall nudge
 * hook itself is covered in test/adapter.test.ts (issue #6).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import { createInjector, type PromptFn } from '../src/adapter/inject.ts';
import { InjectionGate } from '../src/core/gate.ts';
import { TOOL_OUTPUT_LIMIT_BYTES, truncateOversizedOutput } from '../src/core/notes.ts';
import type { GuildTool } from '../src/adapter/tools.ts';

const byteLength = (text: string) => new TextEncoder().encode(text).length;

describe('injection gate (launch hook 2)', () => {
  it('delivers through a reserved slot and releases it', async () => {
    const gate = new InjectionGate();
    const calls: Array<{ sessionID: string; text: string }> = [];
    const promptFn: PromptFn = async (input) => {
      calls.push({ sessionID: input.sessionID, text: input.text });
    };
    const inject = createInjector(gate, promptFn);
    await expect(inject('s1', 'hello', 'steer', 'skip')).resolves.toBe(true);
    expect(calls).toEqual([{ sessionID: 's1', text: 'hello' }]);
    expect(gate.isReserved('s1')).toBe(false);
  });

  it('skip mode drops the prompt while the slot is taken', async () => {
    const gate = new InjectionGate();
    const held = gate.reserve('s1')!;
    let called = 0;
    const inject = createInjector(gate, async () => {
      called += 1;
    });
    await expect(inject('s1', 'nudge', 'steer', 'skip')).resolves.toBe(false);
    expect(called).toBe(0);
    held.release();
    await expect(inject('s1', 'nudge', 'steer', 'skip')).resolves.toBe(true);
    expect(called).toBe(1);
  });

  it('wait mode delivers once the slot frees', async () => {
    const gate = new InjectionGate();
    const held = gate.reserve('s1')!;
    setTimeout(() => held.release(), 30);
    let called = 0;
    const inject = createInjector(
      gate,
      async () => {
        called += 1;
      },
      { waitMs: 500, pollMs: 5 },
    );
    await expect(inject('s1', 'template', 'queue', 'wait')).resolves.toBe(true);
    expect(called).toBe(1);
  });

  it('wait mode delivers anyway after the timeout (user commands are never swallowed)', async () => {
    const gate = new InjectionGate();
    gate.reserve('s1');
    let called = 0;
    const inject = createInjector(
      gate,
      async () => {
        called += 1;
      },
      { waitMs: 40, pollMs: 5 },
    );
    await expect(inject('s1', 'template', 'queue', 'wait')).resolves.toBe(true);
    expect(called).toBe(1);
  });

  it('releases the slot when the prompt throws', async () => {
    const gate = new InjectionGate();
    const inject = createInjector(gate, async () => {
      throw new Error('host down');
    });
    await expect(inject('s1', 'x', 'steer', 'skip')).rejects.toThrow('host down');
    expect(gate.isReserved('s1')).toBe(false);
  });
});

describe('oversized output truncation (launch hook 4)', () => {
  it('leaves output under the limit unchanged', () => {
    const text = 'x'.repeat(1024);
    expect(truncateOversizedOutput(text, '/some/path.log')).toBe(text);
  });

  it('truncates over the limit with a pointer to the saved full text', () => {
    const text = 'a'.repeat(TOOL_OUTPUT_LIMIT_BYTES * 2);
    const out = truncateOversizedOutput(text, '/run/nodes/a/artifacts/shell-c1.log');
    expect(byteLength(out)).toBeLessThanOrEqual(TOOL_OUTPUT_LIMIT_BYTES);
    expect(out).toContain('output truncated at 32 KB');
    expect(out).toContain('/run/nodes/a/artifacts/shell-c1.log');
    expect(out.startsWith('aaaa')).toBe(true);
  });
});

const PLAN = `# Plan

\`\`\`guild-graph
nodes:
  - id: a
    role: construct
    goal: Create alpha.txt
    writes: [alpha.txt]
    done: npm run test
\`\`\`
`;

type HookFn = (event: never) => unknown;

async function setupHost() {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-hooks-'));
  execFileSync('git', ['init'], { cwd: root });
  mkdirSync(join(root, '.guild', 'plans'), { recursive: true });
  // Pin the sandbox off: detection is machine-dependent (agentbox may be
  // installed) and these tests exercise the null-sandbox done path.
  mkdirSync(join(root, '.opencode'), { recursive: true });
  writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{ "integrations": { "sandbox": "off" } }', 'utf8');
  writeFileSync(join(root, '.guild', 'plans', 'current.md'), PLAN, 'utf8');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e ""' } }), 'utf8');

  const toolHooks = new Map<string, HookFn>();
  const sessionHookLists = new Map<string, HookFn[]>();
  const added = new Map<string, GuildTool>();
  const commands = new Map<string, { name: string; execute: (invocation: never) => Promise<void> }>();
  const prompts: Array<{ sessionID: string; text: string; delivery: string }> = [];
  async function* eventStream(): AsyncGenerator<unknown> {
    yield* [];
  }
  const context = {
    app: { version: '2.4.3' },
    options: {},
    location: { directory: root },
    agent: { transform: () => ({ dispose() {} }) },
    command: {
      transform: (callback: (editor: { add(entry: never): void }) => void) => {
        callback({
          add: (entry: { name: string; execute: (invocation: never) => Promise<void> }) => {
            commands.set(entry.name, entry);
          },
        });
        return { dispose() {} };
      },
    },
    session: {
      hook: (name: string, callback: HookFn) => {
        const list = sessionHookLists.get(name) ?? [];
        list.push(callback);
        sessionHookLists.set(name, list);
        return { dispose() {} };
      },
      prompt: async (input: { sessionID: string; text: string; delivery: string }) => {
        prompts.push(input);
      },
      interrupt: async () => undefined,
    },
    tool: {
      transform: (callback: (editor: { add(entry: GuildTool): void }) => void) => {
        callback({
          add: (entry) => {
            added.set(entry.name, entry);
          },
        });
        return { dispose() {} };
      },
      hook: (name: string, callback: HookFn) => {
        toolHooks.set(name, callback);
        return { dispose() {} };
      },
    },
    shell: { hook: () => ({ dispose() {} }) },
    event: { subscribe: () => eventStream() },
  };
  await plugin.setup(context as never);

  const graph = added.get('guild_graph')!;
  const before = toolHooks.get('execute.before')!;
  const after = toolHooks.get('execute.after')!;
  const runDir = join(root, '.guild', 'runs', 'current');
  const runSessionHooks = async (name: string, event: unknown) => {
    for (const callback of sessionHookLists.get(name) ?? []) await callback(event as never);
  };
  const dispatchWorker = async (childSessionID: string) => {
    const brief = await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    const input: Record<string, unknown> = { prompt: brief.output };
    await before({
      tool: 'subagent',
      id: 'c1',
      sessionID: 'gm',
      agent: 'guildmaster',
      messageID: 'm1',
      input,
    } as never);
    await after({
      tool: 'subagent',
      id: 'c1',
      sessionID: 'gm',
      agent: 'guildmaster',
      messageID: 'm1',
      input,
      status: 'completed',
      result: { output: `child ${childSessionID} started` },
    } as never);
  };

  return { root, graph, before, after, commands, prompts, runDir, runSessionHooks, dispatchWorker };
}

describe('launch hooks through the plugin (issue #11)', () => {
  it('prompts command templates through the gate into the host session', { timeout: 30_000 }, async () => {
    const host = await setupHost();
    const execute = host.commands.get('execute')!;
    expect(execute).toBeDefined();
    await execute.execute({ sessionID: 'gm', prompt: { text: 'demo' }, delivery: 'queue' } as never);
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]!.sessionID).toBe('gm');
    expect(host.prompts[0]!.text).toContain('demo');
  });

  it('truncates oversized shell output in place and keeps the full text in artifacts', { timeout: 30_000 }, async () => {
    const host = await setupHost();
    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await host.dispatchWorker('ses_worker');

    const big = 'b'.repeat(40 * 1024);
    const result: Record<string, unknown> = { output: big };
    await host.after({
      tool: 'shell',
      id: 'call1',
      sessionID: 'ses_worker',
      agent: 'construct',
      messageID: 'm1',
      status: 'completed',
      result,
    } as never);
    const shown = result.output as string;
    expect(byteLength(shown)).toBeLessThanOrEqual(TOOL_OUTPUT_LIMIT_BYTES);
    expect(shown).toContain('full output saved to');
    const logPath = join(host.runDir, 'nodes', 'a', 'artifacts', 'shell-call1.log');
    expect(existsSync(logPath)).toBe(true);
    expect(readFileSync(logPath, 'utf8')).toBe(big);
  });

  it('truncates oversized output from other attributed tools and persists it', { timeout: 30_000 }, async () => {
    const host = await setupHost();
    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await host.dispatchWorker('ses_worker');

    const big = 'c'.repeat(40 * 1024);
    const result: Record<string, unknown> = { output: big };
    await host.after({
      tool: 'read',
      id: 'r1',
      sessionID: 'ses_worker',
      agent: 'construct',
      messageID: 'm1',
      status: 'completed',
      result,
    } as never);
    expect(byteLength(result.output as string)).toBeLessThanOrEqual(TOOL_OUTPUT_LIMIT_BYTES);
    const logPath = join(host.runDir, 'nodes', 'a', 'artifacts', 'tool-r1.log');
    expect(readFileSync(logPath, 'utf8')).toBe(big);
  });

  it('leaves small outputs and unattributed sessions untouched', { timeout: 30_000 }, async () => {
    const host = await setupHost();
    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await host.dispatchWorker('ses_worker');

    const small: Record<string, unknown> = { output: 'tiny' };
    await host.after({
      tool: 'read',
      id: 'r2',
      sessionID: 'ses_worker',
      agent: 'construct',
      messageID: 'm1',
      status: 'completed',
      result: small,
    } as never);
    expect(small.output).toBe('tiny');
    expect(existsSync(join(host.runDir, 'nodes', 'a', 'artifacts', 'tool-r2.log'))).toBe(false);

    const big = 'd'.repeat(40 * 1024);
    const stranger: Record<string, unknown> = { output: big };
    await host.after({
      tool: 'read',
      id: 'r3',
      sessionID: 'ses_stranger',
      agent: 'build',
      messageID: 'm1',
      status: 'completed',
      result: stranger,
    } as never);
    expect(stranger.output).toBe(big);
  });

  it('appends exactly one pointer line after compaction, only for an active run', { timeout: 30_000 }, async () => {
    const host = await setupHost();
    const promptEvent = (text: string) => ({ sessionID: 'gm', prompt: { text }, delivery: 'queue' });

    // No active run yet: compaction alone adds nothing.
    await host.runSessionHooks('model.request', { kind: 'compaction', sessionID: 'gm', agent: 'guildmaster' });
    const before = promptEvent('continue');
    await host.runSessionHooks('prompt', before);
    expect(before.prompt.text).toBe('continue');

    // Active run: a primary request does not arm the pointer.
    await host.graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await host.runSessionHooks('model.request', { kind: 'primary', sessionID: 'gm', agent: 'guildmaster' });
    const plain = promptEvent('keep going');
    await host.runSessionHooks('prompt', plain);
    expect(plain.prompt.text).toBe('keep going');

    // Compaction arms exactly one pointer line, spent by the next prompt.
    await host.runSessionHooks('model.request', { kind: 'compaction', sessionID: 'gm', agent: 'guildmaster' });
    const pointed = promptEvent('where was I');
    await host.runSessionHooks('prompt', pointed);
    expect(pointed.prompt.text).toContain('Guildhall pointer:');
    expect(pointed.prompt.text).toContain('guild_graph');
    expect(pointed.prompt.text).toContain('action "status"');
    expect(pointed.prompt.text.split('\n')).toHaveLength(2);

    const again = promptEvent('and now?');
    await host.runSessionHooks('prompt', again);
    expect(again.prompt.text).toBe('and now?');
  });
});
