import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveGuildhallConfig } from '../src/core/config.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import {
  formatConfigSidebarLines,
  formatConfigSidebarRows,
  formatRunSidebar,
  formatRunSidebarLines,
  formatRunSidebarRows,
  progressBar,
} from '../src/core/sidebar.ts';
import type { NodeSpec, RunState } from '../src/core/types.ts';
import {
  collectSidebarData,
  collectSidebarLines,
  readPackageVersion,
  resolveSidebarPalette,
  setupSidebar,
  type SidebarContextLike,
} from '../src/adapter/tui.tsx';

function spec(id: string): NodeSpec {
  return {
    id,
    role: 'construct',
    tier: 'standard',
    dependsOn: [],
    runWhen: 'all_ok',
    goal: `goal ${id}`,
    inputs: [],
    writes: [`${id}.txt`],
    protected: [],
    risk: 'low',
    maxAttempts: 2,
  };
}

function runState(partial: Partial<RunState>): RunState {
  return {
    runId: 'current',
    nodes: {},
    usage: { tokens: 0 },
    degradations: [],
    stopped: false,
    finished: false,
    ...partial,
  };
}

describe('formatConfigSidebarLines', () => {
  it('renders defaults', () => {
    const { config } = resolveGuildhallConfig([]);
    const lines = formatConfigSidebarLines(config);
    expect(lines[0]).toBe('Guildhall');
    expect(lines.join('\n')).toContain('fast - · standard - · deep -');
    expect(lines.join('\n')).toContain('caps: 24 nodes · 2 attempts');
    expect(lines.join('\n')).toContain('sandbox auto · workspace auto');
    expect(lines).toContain('arbiter off · cartographer off');
    expect(lines).toContain('cue: quest');
  });

  it('renders configured tiers, caps, integrations and toggles', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'x.jsonc',
        text: JSON.stringify({
          tiers: { standard: { models: ['m1', 'm2'] }, deep: ['d1'] },
          caps: { maxNodes: 8, maxAttempts: 3, maxTokens: 5000 },
          integrations: { sandbox: 'off' },
          agents: { arbiter: true },
          cue: 'gq',
        }),
      },
    ]);
    const text = formatConfigSidebarLines(config).join('\n');
    expect(text).toContain('standard m1 +1');
    expect(text).toContain('deep d1');
    expect(text).toContain('caps: 8 nodes · 3 attempts · 5000 tok');
    expect(text).toContain('sandbox off · workspace auto');
    expect(text).toContain('arbiter on · cartographer off');
    expect(text).toContain('cue: gq');
  });
});

describe('formatRunSidebarLines', () => {
  it('renders an active run with working count', () => {
    const lines = formatRunSidebarLines(
      runState({
        nodes: {
          a: { spec: spec('a'), state: { state: 'done', attempts: 1, tokens: 0 } },
          b: { spec: spec('b'), state: { state: 'running', attempts: 1, tokens: 0 } },
          c: { spec: spec('c'), state: { state: 'pending', attempts: 0, tokens: 0 } },
        },
      }),
    );
    expect(lines[0]).toBe('run current active');
    expect(lines[1]).toBe('1/3 done · 1 working');
  });

  it('renders finished with degradations and result branch', () => {
    const lines = formatRunSidebarLines(
      runState({
        finished: true,
        degradations: ['no_sandbox'],
        resultBranch: 'guild/current/result',
        nodes: {
          a: { spec: spec('a'), state: { state: 'done', attempts: 1, tokens: 0 } },
        },
      }),
    );
    expect(lines).toEqual([
      'run current finished',
      '1/1 done',
      'degraded: no_sandbox',
      'result: guild/current/result',
    ]);
  });

  it('renders a stopped run', () => {
    const lines = formatRunSidebarLines(runState({ stopped: true }));
    expect(lines[0]).toBe('run current stopped');
    expect(lines[1]).toBe('0/0 done');
  });
});

function tempWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-sidebar-'));
  mkdirSync(join(root, 'home'), { recursive: true });
  return root;
}

describe('collectSidebarLines', () => {
  it('defaults with no config file and no runs', () => {
    const root = tempWorkspace();
    const lines = collectSidebarLines({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(lines[0]).toBe('Guildhall');
    expect(lines.join('\n')).toContain('cue: quest');
    expect(lines).toContain('no active run');
  });

  it('reads project guildhall.jsonc', () => {
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      JSON.stringify({ cue: 'gq', caps: { maxNodes: 8 } }),
    );
    const lines = collectSidebarLines({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(lines.join('\n')).toContain('cue: gq');
    expect(lines.join('\n')).toContain('8 nodes');
  });

  it('surfaces a malformed config as an error line, not a throw', () => {
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{invalid json');
    const lines = collectSidebarLines({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(lines[0]).toBe('Guildhall');
    expect(lines[1]).toMatch(/^config error:/);
  });

  it('folds the newest run from the ledger', () => {
    const root = tempWorkspace();
    const runDir = join(root, '.guild', 'runs', 'current');
    const store = LedgerStore.open({ dir: runDir, runId: 'current' });
    store.append('run_started', { planPath: '.guild/plans/current.md' });
    store.append('node_added', { spec: spec('a'), fingerprint: 'fp-a' });
    store.append('node_ready', { id: 'a' });
    store.append('node_dispatched', { id: 'a', sessionID: 'ses_1', attempt: 1 });
    const lines = collectSidebarLines({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(lines).toContain('run current active');
    expect(lines).toContain('0/1 done · 1 working');
  });
});

describe('progressBar', () => {
  it('renders filled and empty cells', () => {
    expect(progressBar(1, 3)).toBe('▓▓▓░░░░░░░');
    expect(progressBar(1, 1)).toBe('▓▓▓▓▓▓▓▓▓▓');
    expect(progressBar(0, 4)).toBe('░░░░░░░░░░');
  });

  it('renders all empty for an empty run and clamps overflow', () => {
    expect(progressBar(0, 0)).toBe('░░░░░░░░░░');
    expect(progressBar(9, 4)).toBe('▓▓▓▓▓▓▓▓▓▓');
  });
});

describe('structured sidebar rows', () => {
  it('exposes config label/value rows with tones and legacy lines', () => {
    const { config } = resolveGuildhallConfig([]);
    const rows = formatConfigSidebarRows(config);
    expect(rows.map((row) => row.label)).toEqual(['tiers', 'caps', 'env', 'agents', 'cue']);
    expect(rows.every((row) => row.tone === 'default')).toBe(true);
    expect(rows.map((row) => row.line)).toEqual(formatConfigSidebarLines(config).slice(1));
    expect(rows[2]?.line).toBe('sandbox auto · workspace auto');
  });

  it('summarizes a run with state, counts, progress, degradations and branch', () => {
    const summary = formatRunSidebar(
      runState({
        finished: true,
        degradations: ['no_sandbox'],
        resultBranch: 'guild/current/result',
        nodes: {
          a: { spec: spec('a'), state: { state: 'done', attempts: 1, tokens: 0 } },
          b: { spec: spec('b'), state: { state: 'running', attempts: 1, tokens: 0 } },
        },
      }),
    );
    expect(summary).toMatchObject({
      runId: 'current',
      state: 'finished',
      done: 1,
      total: 2,
      working: 1,
      progress: 0.5,
      bar: '▓▓▓▓▓░░░░░',
      degradations: ['no_sandbox'],
      resultBranch: 'guild/current/result',
    });
    const rows = formatRunSidebarRows(runState({ stopped: true }));
    expect(rows[0]).toMatchObject({ label: 'run', value: 'current stopped', line: 'run current stopped' });
    expect(rows[1]?.tone).toBe('error');
  });
});

describe('collectSidebarData', () => {
  it('reports no run and ready config rows by default', () => {
    const root = tempWorkspace();
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.run).toEqual({ kind: 'none' });
    expect(data.config.kind).toBe('ready');
  });

  it('surfaces a malformed config as an error payload, not a throw', () => {
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{invalid json');
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.config.kind).toBe('error');
    if (data.config.kind === 'error') expect(data.config.message).toBeTruthy();
  });

  it('folds the newest run into the structured summary', () => {
    const root = tempWorkspace();
    const runDir = join(root, '.guild', 'runs', 'current');
    const store = LedgerStore.open({ dir: runDir, runId: 'current' });
    store.append('run_started', { planPath: '.guild/plans/current.md' });
    store.append('node_added', { spec: spec('a'), fingerprint: 'fp-a' });
    store.append('node_ready', { id: 'a' });
    store.append('node_dispatched', { id: 'a', sessionID: 'ses_1', attempt: 1 });
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.run.kind).toBe('run');
    if (data.run.kind === 'run') {
      expect(data.run.run).toMatchObject({ runId: 'current', state: 'active', done: 0, total: 1, working: 1 });
    }
  });
});

describe('resolveSidebarPalette', () => {
  it('reads the nested slim theme shape', () => {
    const palette = resolveSidebarPalette({
      text: { base: '#eeeeee', muted: '#888888', feedback: { success: { base: '#22cc66' } } },
      border: { base: '#333333' },
      hue: { interactive: { 200: '#aabbcc' } },
    });
    expect(palette.text).toBe('#eeeeee');
    expect(palette.muted).toBe('#888888');
    expect(palette.success).toBe('#22cc66');
    expect(palette.border).toBe('#333333');
    expect(palette.accent).toBe('#aabbcc');
    expect(palette.onAccent).toBe('#111111');
  });

  it('reads flat oh-my-openagent style names and theme.current nesting', () => {
    const palette = resolveSidebarPalette({
      current: { textMuted: '#888888', borderSubtle: '#222222', success: '#00aa00', accent: '#112233' },
    });
    expect(palette.muted).toBe('#888888');
    expect(palette.border).toBe('#222222');
    expect(palette.success).toBe('#00aa00');
    expect(palette.onAccent).toBe('#ffffff');
  });

  it('degrades to no colors for missing or non-string values', () => {
    expect(resolveSidebarPalette(undefined)).toEqual({});
    expect(resolveSidebarPalette({ text: { base: 42 }, border: null })).toEqual({});
    expect(resolveSidebarPalette('nope')).toEqual({});
  });
});

describe('readPackageVersion', () => {
  it('reads a semver-looking version from package.json', () => {
    expect(readPackageVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('setupSidebar', () => {
  it('claims sidebar.content and releases on dispose', () => {
    const root = tempWorkspace();
    let captured: { append?: string; render?: unknown } | undefined;
    let disposed = false;
    const ctx = {
      location: { directory: root },
      ui: {
        slot: (claim: { append: string; render: unknown }) => {
          captured = claim;
          return () => {
            disposed = true;
          };
        },
      },
    } as unknown as SidebarContextLike;
    const cleanup = setupSidebar(ctx);
    expect(captured?.append).toBe('sidebar.content');
    expect(typeof captured?.render).toBe('function');
    cleanup();
    expect(disposed).toBe(true);
  });
});
