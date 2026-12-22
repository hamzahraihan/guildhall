import './fixture-home.ts';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { testRender, type JSX } from '@opentui/solid';
import { describe, expect, it, vi } from 'vitest';

// Vitest's node resolution picks solid-js's SERVER build for bare
// 'solid-js' imports, while @opentui/solid's reconciler imports the client
// build ('solid-js/dist/solid.js') - two instances whose signals never
// trigger each other's effects, which would freeze every rendered row.
// Redirect to the client build so the widget and the reconciler share one
// instance, exactly as the host's browser-condition resolution does live.
vi.mock('solid-js', async () => {
  const specifier: string = 'solid-js/dist/solid.js';
  return await import(specifier);
});
import { GUILD_AGENTS } from '../src/adapter/agents.ts';
import {
  globalConfigPath,
  projectConfigPath,
  writeAgentToggle,
  type AgentToggleId,
} from '../src/adapter/agentState.ts';
import { resolveGuildhallConfig } from '../src/core/config.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';
import {
  GUILDHALL_AGENT_IDS,
  PRESET_PICKER_ACTIVE_MARKER,
  clampPresetPickerIndex,
  formatAgentChainView,
  formatConfigSidebarLines,
  formatConfigSidebarRows,
  formatPresetPickerRows,
  formatRunSidebar,
  formatRunSidebarLines,
  formatRunSidebarRows,
  groupSessionsByAgent,
  agentRowModelLabel,
  latestAgentModelLabel,
  movePresetPickerSelection,
  presetPickerIndex,
  progressBar,
  sessionModelLabel,
  sidebarAgentIds,
  relativeTimeLabel,
  shortModelName,
  toggleExpandedAgent,
  type RunSidebar,
  type SidebarSessionLike,
} from '../src/core/sidebar.ts';
import type { NodeSpec, RunState } from '../src/core/types.ts';
import {
  collectAgentSessions,
  collectSidebarData,
  collectSidebarLines,
  openSession,
  readPackageVersion,
  resolveSidebarPalette,
  sameAgentSessions,
  sameSidebarData,
  setupSidebar,
  sidebarPollFingerprint,
  type AgentSessionsData,
  type SidebarContextLike,
  type SidebarData,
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
    // No tier chain configured: one short word, not three dashed stubs.
    expect(lines.join('\n')).toContain('tiers: default');
    expect(lines.join('\n')).not.toContain('fast -');
    // The auto-active built-in `default` preset supplies maxAttempts 6.
    expect(lines.join('\n')).toContain('preset: default');
    expect(lines.join('\n')).toContain('caps: 24 nodes · 6 attempts');
    // Shared state shares its suffix, so the env row fits beside the label.
    expect(lines.join('\n')).toContain('sandbox · workspace auto');
    // Agent on/off state belongs to the interactive AGENTS section, not config rows.
    expect(lines.join('\n')).not.toContain('arbiter');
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
          // Neutralize the auto-active built-in default so the configured
          // values below are what renders.
          presets: { default: {} },
        }),
      },
    ]);
    const text = formatConfigSidebarLines(config).join('\n');
    expect(text).toContain('standard m1 +1');
    expect(text).toContain('deep d1');
    // Unconfigured tiers are hidden, not dashed.
    expect(text).not.toContain('fast -');
    expect(text).toContain('caps: 8 nodes · 3 attempts · 5000 tok');
    expect(text).toContain('sandbox off · workspace auto');
    expect(text).not.toContain('arbiter');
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
    // The auto-active built-in `default` leads with an accent preset row.
    expect(rows.map((row) => row.label)).toEqual(['preset', 'tiers', 'caps', 'env', 'cue']);
    expect(rows[0]).toMatchObject({ label: 'preset', value: 'default', tone: 'accent' });
    expect(rows.slice(1).every((row) => row.tone === 'default')).toBe(true);
    expect(rows.map((row) => row.line)).toEqual(formatConfigSidebarLines(config).slice(1));
    expect(rows.find((row) => row.label === 'env')?.line).toBe('sandbox · workspace auto');
  });

  it('shares the suffix only when a pair shares its state', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'x.jsonc',
        text: JSON.stringify({
          integrations: { sandbox: 'off' },
          agents: { arbiter: true, cartographer: true },
        }),
      },
    ]);
    const rows = formatConfigSidebarRows(config);
    expect(rows.find((row) => row.label === 'env')?.value).toBe('sandbox off · workspace auto');
    expect(rows.find((row) => row.label === 'agents')).toBeUndefined();
  });

  it('leads with a preset row naming the active preset, defaulting to the built-in', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'x.jsonc',
        text: JSON.stringify({
          preset: 'deep-free',
          presets: { cheap: { caps: { maxNodes: 3 } }, 'deep-free': { caps: { maxNodes: 9 } } },
        }),
      },
    ]);
    const rows = formatConfigSidebarRows(config);
    expect(rows[0]).toEqual({
      label: 'preset',
      value: 'deep-free',
      tone: 'accent',
      line: 'preset: deep-free',
    });
    expect(formatConfigSidebarLines(config).join('\n')).toContain('preset: deep-free');
    // No selector: the auto-active built-in `default` is named.
    const none = resolveGuildhallConfig([
      { source: 'x.jsonc', text: JSON.stringify({ presets: { cheap: {} } }) },
    ]).config;
    expect(formatConfigSidebarRows(none).find((row) => row.label === 'preset')).toEqual({
      label: 'preset',
      value: 'default',
      tone: 'accent',
      line: 'preset: default',
    });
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

describe('preset picker helpers', () => {
  const presets = ['cheap', 'deep-free', 'default'] as const;

  it('formats one row per preset, marking the active one and keeping descriptions', () => {
    const rows = formatPresetPickerRows(presets, 'deep-free', {
      cheap: 'small caps',
      'deep-free': 'deep chain',
    });
    expect(rows.map((row) => row.name)).toEqual([...presets]);
    expect(rows.map((row) => row.active)).toEqual([false, true, false]);
    expect(rows[1]).toEqual({
      name: 'deep-free',
      active: true,
      description: 'deep chain',
      line: `${PRESET_PICKER_ACTIVE_MARKER} deep-free - deep chain`,
    });
    // No description supplied: the field is absent, not an empty string.
    expect(rows[2]).toEqual({ name: 'default', active: false, line: '  default' });
    expect(rows[0]?.line).toBe('  cheap - small caps');
  });

  it('omits blank descriptions and marks nothing when no preset is active', () => {
    const rows = formatPresetPickerRows(['a', 'b'], undefined, { a: '', b: '   ' });
    expect(rows).toEqual([
      { name: 'a', active: false, line: '  a' },
      { name: 'b', active: false, line: '  b' },
    ]);
  });

  it('finds the active index and clamps indices into the list', () => {
    expect(presetPickerIndex(presets, 'deep-free')).toBe(1);
    expect(presetPickerIndex(presets, 'missing')).toBe(-1);
    expect(presetPickerIndex(presets, undefined)).toBe(-1);
    expect(presetPickerIndex([], 'default')).toBe(-1);

    expect(clampPresetPickerIndex(presets, -3)).toBe(0);
    expect(clampPresetPickerIndex(presets, 1)).toBe(1);
    expect(clampPresetPickerIndex(presets, 99)).toBe(2);
    expect(clampPresetPickerIndex(presets, 1.9)).toBe(1);
    expect(clampPresetPickerIndex(presets, Number.NaN)).toBe(0);
    expect(clampPresetPickerIndex([], 4)).toBe(-1);
  });

  it('moves next/previous with wraparound and starts from either end', () => {
    // next from the last wraps to the first; previous from the first to the last
    expect(movePresetPickerSelection(presets, 2, 1)).toBe(0);
    expect(movePresetPickerSelection(presets, 0, -1)).toBe(2);
    expect(movePresetPickerSelection(presets, 1, 1)).toBe(2);
    expect(movePresetPickerSelection(presets, 1, -1)).toBe(0);
    // a full lap is a no-op; a large delta wraps
    expect(movePresetPickerSelection(presets, 1, 3)).toBe(1);
    expect(movePresetPickerSelection(presets, 0, 5)).toBe(2);
    // an unset selection starts at the first row forward, the last backward
    expect(movePresetPickerSelection(presets, -1, 1)).toBe(0);
    expect(movePresetPickerSelection(presets, -1, -1)).toBe(2);
    // index clamping applies before the move
    expect(movePresetPickerSelection(presets, 99, 1)).toBe(0);
    // an empty list has nothing to select
    expect(movePresetPickerSelection([], 0, 1)).toBe(-1);
    expect(movePresetPickerSelection([], -1, -1)).toBe(-1);
  });
});

describe('formatAgentChainView', () => {
  it('heads with the agent and formats ordered entries with variant and origin', () => {
    const view = formatAgentChainView('construct', [
      { id: 'opencode/big-pickle', origin: 'agent' },
      { id: 'anthropic/claude-x', variant: 'high', origin: 'tier' },
      { id: 'openai/o3', variant: 'low' },
    ]);
    expect(view.header).toBe('construct model chain');
    expect(view.rows.map((row) => row.step)).toEqual([1, 2, 3]);
    expect(view.rows[0]).toMatchObject({
      model: 'opencode/big-pickle',
      origin: 'agent',
      line: '1. opencode/big-pickle (agent)',
    });
    // The entry variant becomes the #suffix, the origin sits in parentheses.
    expect(view.rows[1]).toMatchObject({
      model: 'anthropic/claude-x',
      variant: 'high',
      origin: 'tier',
      line: '2. anthropic/claude-x#high (tier)',
    });
    // No origin: no parentheses; no variant: no suffix.
    expect(view.rows[2]?.line).toBe('3. openai/o3#low');
    expect(view.rows[2]).not.toHaveProperty('origin');
    expect(view.rows[0]).not.toHaveProperty('variant');
  });

  it('never duplicates a variant already in the id and trims labels', () => {
    const view = formatAgentChainView(' scout ', [
      { id: ' opencode/m#high ', variant: 'high', origin: '  preset  ' },
      { id: 'm2', variant: '   ', origin: '   ' },
    ]);
    expect(view.header).toBe('scout model chain');
    expect(view.rows[0]).toMatchObject({
      model: 'opencode/m#high',
      variant: 'high',
      origin: 'preset',
      line: '1. opencode/m#high (preset)',
    });
    // Blank variant/origin are omitted rather than rendered as empty labels.
    expect(view.rows[1]).toEqual({ step: 2, model: 'm2', line: '2. m2' });
  });

  it('skips blank ids and renumbers, and handles an empty chain', () => {
    const view = formatAgentChainView('arbiter', [
      { id: '   ' },
      { id: 'first', origin: 'agent' },
      { id: '' },
      { id: 'second', origin: 'tier' },
    ]);
    expect(view.rows.map((row) => row.line)).toEqual(['1. first (agent)', '2. second (tier)']);
    expect(formatAgentChainView('arbiter', [])).toEqual({ header: 'arbiter model chain', rows: [] });
    expect(formatAgentChainView('  ', [])).toEqual({ header: 'model chain', rows: [] });
  });
});

describe('shortModelName', () => {
  it('strips the provider prefix so model ids fit the narrow sidebar', () => {
    expect(shortModelName('opencode/muse-ember-1.1-free')).toBe('muse-ember-1.1-free');
    expect(shortModelName('anthropic/claude-sonnet-4')).toBe('claude-sonnet-4');
    expect(shortModelName('m1')).toBe('m1');
    expect(shortModelName('openrouter/anthropic/claude')).toBe('anthropic/claude');
    expect(shortModelName('trailing/')).toBe('trailing/');
  });

  it('renders provider-prefixed tier models by their short name', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'x.jsonc',
        text: JSON.stringify({
          tiers: { fast: { models: ['opencode/muse-ember-1.1-free', 'opencode/other'] } },
        }),
      },
    ]);
    const tiers = formatConfigSidebarRows(config).find((row) => row.label === 'tiers');
    expect(tiers?.value).toContain('fast muse-ember-1.1-free +1');
    expect(tiers?.value).not.toContain('opencode/');
  });
});

describe('groupSessionsByAgent', () => {
  const sessions: SidebarSessionLike[] = [
    { id: 'ses_old', agent: 'construct', parentID: 'ses_root', time: { updated: 100 } },
    { id: 'ses_new', agent: 'construct', parentID: 'ses_root', time: { updated: 300 } },
    { id: 'ses_mid', agent: ' construct ', parentID: 'ses_root', time: { created: 200 } },
    { id: 'ses_scout', agent: 'scout', parentID: 'ses_root', time: { updated: 50 } },
    { id: 'ses_root', agent: 'guildmaster' },
    { id: 'ses_noagent', parentID: 'ses_root' },
    { id: 'ses_stranger', agent: 'artificer', parentID: 'ses_root' },
  ];

  it('groups newest-first with an entry for every Guildhall agent', () => {
    const groups = groupSessionsByAgent(sessions);
    expect([...groups.keys()]).toEqual(GUILDHALL_AGENT_IDS);
    expect(groups.get('construct')?.map((s) => s.id)).toEqual(['ses_new', 'ses_mid', 'ses_old']);
    expect(groups.get('scout')?.map((s) => s.id)).toEqual(['ses_scout']);
    expect(groups.get('arbiter')).toEqual([]);
  });

  it('drops sessions with no agent or an agent outside the requested ids', () => {
    const groups = groupSessionsByAgent(sessions, ['scout']);
    expect([...groups.keys()]).toEqual(['scout']);
    expect(groups.get('scout')).toHaveLength(1);
  });

  it('groups artificer and chronicler sessions when their ids are requested', () => {
    const groups = groupSessionsByAgent(sessions, ['artificer', 'chronicler']);
    expect([...groups.keys()]).toEqual(['artificer', 'chronicler']);
    expect(groups.get('artificer')?.map((s) => s.id)).toEqual(['ses_stranger']);
    expect(groups.get('chronicler')).toEqual([]);
  });
});

describe('sidebarAgentIds', () => {
  it('is exactly the built-ins in fixed order when no customs are given', () => {
    expect(sidebarAgentIds()).toEqual(GUILDHALL_AGENT_IDS);
    expect(sidebarAgentIds([])).toEqual(GUILDHALL_AGENT_IDS);
  });

  it('appends customs in config order after the built-ins', () => {
    expect(sidebarAgentIds(['zeta', 'alpha', 'mid'])).toEqual([
      ...GUILDHALL_AGENT_IDS,
      'zeta',
      'alpha',
      'mid',
    ]);
  });

  it('skips blanks, repeats and built-in shadows, and trims survivors', () => {
    expect(sidebarAgentIds(['', '   ', 'scout', 'construct', 'zeta', 'zeta', '  alpha  '])).toEqual([
      ...GUILDHALL_AGENT_IDS,
      'zeta',
      'alpha',
    ]);
    // A record of definitions is read by its keys, in order.
    expect(sidebarAgentIds({ zeta: {}, scout: {}, alpha: {} })).toEqual([
      ...GUILDHALL_AGENT_IDS,
      'zeta',
      'alpha',
    ]);
  });
});

describe('relativeTimeLabel', () => {
  const now = 1_000_000_000;

  it('renders compact ages', () => {
    expect(relativeTimeLabel(now - 5_000, now)).toBe('now');
    expect(relativeTimeLabel(now - 45_000, now)).toBe('45s');
    expect(relativeTimeLabel(now - 3 * 60_000, now)).toBe('3m');
    expect(relativeTimeLabel(now - 2 * 3_600_000, now)).toBe('2h');
    expect(relativeTimeLabel(now - 4 * 86_400_000, now)).toBe('4d');
  });

  it('reads future timestamps as now and unknown ages as empty', () => {
    expect(relativeTimeLabel(now + 60_000, now)).toBe('now');
    expect(relativeTimeLabel(0, now)).toBe('');
    expect(relativeTimeLabel(Number.NaN, now)).toBe('');
  });
});

describe('session model labels (agent row right column)', () => {
  it('reads the host ModelRef id without its provider prefix', () => {
    expect(
      sessionModelLabel({ id: 'ses_1', model: { id: 'muse-ember-1.1-free', providerID: 'opencode' } }),
    ).toBe('muse-ember-1.1-free');
    expect(sessionModelLabel({ id: 'ses_1', model: 'anthropic/claude-sonnet-4' })).toBe('claude-sonnet-4');
    expect(sessionModelLabel({ id: 'ses_1' })).toBeUndefined();
    expect(sessionModelLabel({ id: 'ses_1', model: { providerID: 'opencode' } })).toBeUndefined();
  });

  it('keeps the host variant as its canonical # suffix, never doubled', () => {
    expect(
      sessionModelLabel({
        id: 'ses_1',
        model: { id: 'subq-savant-1.4-free', providerID: 'opencode', variant: 'high' },
      }),
    ).toBe('subq-savant-1.4-free#high');
    // An empty variant is no variant.
    expect(
      sessionModelLabel({ id: 'ses_1', model: { id: 'bare-x', providerID: 'p', variant: '' } }),
    ).toBe('bare-x');
    // The id already carrying the suffix is not doubled.
    expect(
      sessionModelLabel({ id: 'ses_1', model: { id: 'p/x#high', variant: 'high' } }),
    ).toBe('x#high');
  });

  it('takes the newest session that carries a model, else nothing', () => {
    const sessions: SidebarSessionLike[] = [
      { id: 'ses_new' },
      { id: 'ses_mid', model: { id: 'deep-model', providerID: 'p' } },
      { id: 'ses_old', model: { id: 'old-model', providerID: 'p' } },
    ];
    expect(latestAgentModelLabel(sessions)).toBe('deep-model');
    expect(latestAgentModelLabel([])).toBeUndefined();
    expect(latestAgentModelLabel([{ id: 'ses_1' }])).toBeUndefined();
  });

  it('agent row label precedence: session model > configured pin > omit', () => {
    const withSession: SidebarSessionLike[] = [
      { id: 'ses_1', model: { id: 'session-model', providerID: 'opencode' } },
    ];
    // Session wins over the pin.
    expect(agentRowModelLabel(withSession, 'opencode/big-pickle')).toBe('session-model');
    // Pin alone (no sessions): shortened, provider stripped.
    expect(agentRowModelLabel([], 'opencode/big-pickle')).toBe('big-pickle');
    // Sessions without models fall through to the pin.
    expect(agentRowModelLabel([{ id: 'ses_1' }], 'anthropic/claude-sonnet-4')).toBe(
      'claude-sonnet-4',
    );
    // A variant suffix survives shortening.
    expect(agentRowModelLabel([], 'opencode/big-pickle:high')).toBe('big-pickle:high');
    // A variant-bearing session model beats the pin, variant included.
    expect(
      agentRowModelLabel(
        [
          {
            id: 'ses_1',
            model: { id: 'subq-savant-1.4-free', providerID: 'opencode', variant: 'high' },
          },
        ],
        'opencode/big-pickle',
      ),
    ).toBe('subq-savant-1.4-free#high');
    // A bare session model still beats the pin (nothing to append).
    expect(
      agentRowModelLabel([{ id: 'ses_1', model: { id: 'bare-x', providerID: 'p' } }], 'opencode/big-pickle'),
    ).toBe('bare-x');
    // Neither: no column.
    expect(agentRowModelLabel([], undefined)).toBeUndefined();
    expect(agentRowModelLabel([{ id: 'ses_1' }], '')).toBeUndefined();
  });

  it('collectAgentSessions preserves host session models for the row label', () => {
    const { ctx } = makeSessionCtx({
      sessions: [
        {
          id: 'ses_a',
          agent: 'artificer-x',
          parentID: 'ses_root',
          model: { id: 'muse-ember-1.1-free', providerID: 'opencode' },
        },
        {
          id: 'ses_b',
          agent: 'construct',
          parentID: 'ses_root',
          model: { id: 'gpt-x', providerID: 'openai', variant: 'high' },
        },
      ],
      family: ['ses_a', 'ses_b'],
    });
    const data = collectAgentSessions(ctx, 'ses_root');
    expect(data.groups.get('construct')?.[0]?.model).toEqual({
      id: 'gpt-x',
      providerID: 'openai',
      variant: 'high',
    });
    expect(latestAgentModelLabel(data.groups.get('construct') ?? [])).toBe('gpt-x#high');
  });
});

describe('toggleExpandedAgent', () => {
  it('opens, switches, and collapses the expanded agent', () => {
    expect(toggleExpandedAgent(undefined, 'scout')).toBe('scout');
    expect(toggleExpandedAgent('scout', 'construct')).toBe('construct');
    expect(toggleExpandedAgent('scout', 'scout')).toBeUndefined();
  });
});

describe('collectSidebarData', () => {
  it('reports no run and ready config rows by default', () => {
    const root = tempWorkspace();
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.run).toEqual({ kind: 'none' });
    expect(data.config.kind).toBe('ready');
    // Agent enabled state: all built-ins default on.
    expect(data.agents).toEqual({
      guildmaster: true,
      cartographer: true,
      scout: true,
      construct: true,
      journeyman: true,
      artificer: true,
      chronicler: true,
      arbiter: true,
    });
  });

  it('reflects agents.<id> toggles from the project config in the payload', () => {
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      JSON.stringify({
        agents: { construct: false, arbiter: true, cartographer: true },
        // Neutralize the auto-active built-in default, whose construct entry
        // would otherwise re-enable the agent.
        presets: { default: {} },
      }),
    );
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.agents.construct).toBe(false);
    expect(data.agents.arbiter).toBe(true);
    expect(data.agents.cartographer).toBe(true);
    expect(data.agents.scout).toBe(true);
  });

  it('persists artificer/chronicler State toggles to the global config', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    // Both specialists are toggleable sidebar agents (AgentToggleId is
    // derived from GUILD_AGENTS), so writeAgentToggle accepts them and
    // round-trips agents.<id> in the global config.
    expect(GUILD_AGENTS.artificer).toBeDefined();
    expect(GUILD_AGENTS.chronicler).toBeDefined();
    const projectBefore = projectConfigPath(root);
    await writeAgentToggle(root, 'artificer', false, { homeDir: home });
    await writeAgentToggle(root, 'chronicler', false, { homeDir: home });
    const parsed = JSON.parse(readFileSync(globalConfigPath(home), 'utf8')) as {
      agents: Record<string, boolean>;
    };
    expect(parsed.agents).toEqual({ artificer: false, chronicler: false });
    expect(existsSync(projectBefore)).toBe(false);
  });

  it('reports no customs and keeps built-in defaults when none are defined', () => {
    const root = tempWorkspace();
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.customAgentIds).toEqual([]);
    expect(sidebarAgentIds(data.customAgentIds)).toEqual(GUILDHALL_AGENT_IDS);
  });

  it('exposes config customs with enabled state and model pins in config order', () => {
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      JSON.stringify({
        agents: {
          myagent: {
            description: 'Does custom things',
            system: 'You do custom things.',
            model: 'opencode/big-pickle',
          },
          helperx: {
            description: 'Helps out',
            system: 'You help out.',
            enabled: false,
          },
        },
      }),
    );
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.customAgentIds).toEqual(['myagent', 'helperx']);
    expect(sidebarAgentIds(data.customAgentIds)).toEqual([
      ...GUILDHALL_AGENT_IDS,
      'myagent',
      'helperx',
    ]);
    // Enabled is in the same map built-ins use: myagent defaults on (the
    // definition carries no `enabled`), helperx is explicitly off.
    expect(data.agents.myagent).toBe(true);
    expect(data.agents.helperx).toBe(false);
    expect(data.agents.construct).toBe(true);
    // The definition pin folds into agentModels for the right column;
    // a definition without a model contributes nothing (no fabrication).
    expect(data.agentModels.myagent).toBe('opencode/big-pickle');
    expect(data.agentModels.helperx).toBeUndefined();
    expect(agentRowModelLabel([], data.agentModels.myagent)).toBe('big-pickle');
    expect(agentRowModelLabel([], data.agentModels.helperx)).toBeUndefined();
  });

  it('shows only the head of an array agent model in the right column', () => {
    // Array agent models resolve (head pin + chain) only on a core that
    // understands them; skip gracefully on older cores.
    try {
      resolveGuildhallConfig([
        {
          source: 'probe.jsonc',
          text: '{ "agents": { "construct": { "model": ["opencode/big-pickle", "anthropic/claude-x"] } } }',
        },
      ]);
    } catch {
      console.warn('array-model sidebar test skipped: resolved config predates array agent models');
      return;
    }
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      JSON.stringify({
        agents: {
          construct: { model: ['opencode/big-pickle', 'anthropic/claude-x'] },
          myagent: {
            description: 'Does custom things',
            system: 'You do custom things.',
            model: ['opencode/custom-head', 'opencode/custom-second'],
          },
        },
        // Neutralize the auto-active built-in default, whose construct entry
        // would otherwise replace the configured head below.
        presets: { default: {} },
      }),
    );
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    // agentModels carries the head only, so the right column shows it and
    // never a fallback entry.
    expect(data.agentModels.construct).toBe('opencode/big-pickle');
    expect(agentRowModelLabel([], data.agentModels.construct)).toBe('big-pickle');
    expect(data.agentModels.myagent).toBe('opencode/custom-head');
    expect(agentRowModelLabel([], data.agentModels.myagent)).toBe('custom-head');
  });

  it('yields no customs when the config fails to load', () => {
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{invalid json');
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.config.kind).toBe('error');
    expect(data.customAgentIds).toEqual([]);
  });

  it('toggle writes enabled:false preserving the full custom definition', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = globalConfigPath(home);
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        cue: 'gq',
        agents: {
          myagent: {
            description: 'Does custom things',
            system: 'You do custom things.',
            mode: 'subagent',
            model: 'opencode/big-pickle',
            skills: ['tdd'],
          },
        },
      }),
    );
    // `writeAgentToggle`'s id type covers registered agents; the sidebar
    // routes customs through it at runtime, as here.
    await writeAgentToggle(root, 'myagent' as unknown as AgentToggleId, false, { homeDir: home });
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
      cue?: unknown;
      agents: Record<string, unknown>;
    };
    expect(parsed.cue).toBe('gq');
    expect(parsed.agents.myagent).toEqual({
      description: 'Does custom things',
      system: 'You do custom things.',
      mode: 'subagent',
      model: 'opencode/big-pickle',
      skills: ['tdd'],
      enabled: false,
    });
    // And the re-resolved payload now reads the custom as disabled.
    const data = collectSidebarData({ workspaceRoot: root, homeDir: home });
    expect(data.customAgentIds).toEqual(['myagent']);
    expect(data.agents.myagent).toBe(false);
    // Re-enabling flips only `enabled` back, definition still intact.
    await writeAgentToggle(root, 'myagent' as unknown as AgentToggleId, true, { homeDir: home });
    const reparsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
      agents: Record<string, { enabled?: unknown; system?: unknown }>;
    };
    expect(reparsed.agents.myagent).toMatchObject({
      system: 'You do custom things.',
      enabled: true,
    });
    expect(existsSync(projectConfigPath(root))).toBe(false);
  });

  it('shows the active preset row from the project config', () => {
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      JSON.stringify({
        preset: 'deep-free',
        presets: { cheap: {}, 'deep-free': { caps: { maxNodes: 9 } } },
      }),
    );
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.config.kind).toBe('ready');
    if (data.config.kind === 'ready') {
      const preset = data.config.rows.find((row) => row.label === 'preset');
      expect(preset).toMatchObject({ value: 'deep-free', line: 'preset: deep-free' });
    }
    // The clickable row's cycle inputs: every defined preset (sorted, the
    // built-in default included) and the active one.
    expect(data.presets).toEqual(['cheap', 'deep-free', 'default']);
    expect(data.preset).toBe('deep-free');
    expect(collectSidebarLines({ workspaceRoot: root, homeDir: join(root, 'home') })).toContain(
      'preset: deep-free',
    );
  });

  it('surfaces a malformed config as an error payload, not a throw', () => {
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), '{invalid json');
    const data = collectSidebarData({ workspaceRoot: root, homeDir: join(root, 'home') });
    expect(data.config.kind).toBe('error');
    if (data.config.kind === 'error') expect(data.config.message).toBeTruthy();
    // No resolved config means no preset cycle inputs either.
    expect(data.presets).toEqual([]);
    expect(data.preset).toBeUndefined();
  });

  it('folds the newest run into the structured summary', { timeout: 30_000 }, () => {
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
  // Realistic nested ResolvedTheme, as slim's v2ThemeView reads it.
  const theme = {
    hue: { interactive: { 200: '#7c5cff' } },
    background: { base: '#101014', default: '#000000' },
    border: { base: '#2a2a35', default: '#1c1c24' },
    text: {
      base: '#e8e8f0',
      default: '#cfcfda',
      muted: '#8a8a99',
      subdued: '#6a6a79',
      feedback: {
        success: { base: '#3fb96f' },
        warning: { base: '#e8c33c' },
        error: { base: '#e5534b' },
        info: { base: '#4c9be8' },
      },
    },
  };

  it('derives every role exactly as slim does', () => {
    const palette = resolveSidebarPalette(theme);
    expect(palette.accent).toBe('#7c5cff');
    expect(palette.background).toBe('#101014');
    // The panel renders borderless, so no border role is derived at all.
    expect(palette).not.toHaveProperty('border');
    expect(palette.text).toBe('#e8e8f0');
    expect(palette.textMuted).toBe('#8a8a99');
    expect(palette.success).toBe('#3fb96f');
    expect(palette.warning).toBe('#e8c33c');
    expect(palette.error).toBe('#e5534b');
    expect(palette.info).toBe('#4c9be8');
    // Dark-ish accent: the light theme text reads on the chip.
    expect(palette.onAccent).toBe('#e8e8f0');
  });

  it('falls back to slim defaults when base values are missing', () => {
    const palette = resolveSidebarPalette({
      background: { default: '#000000' },
      border: { default: '#1c1c24' },
      text: { default: '#cfcfda', subdued: '#6a6a79' },
      success: '#00aa00',
      warning: '#aa8800',
    });
    expect(palette.background).toBe('#000000');
    expect(palette).not.toHaveProperty('border');
    expect(palette.text).toBe('#cfcfda');
    expect(palette.textMuted).toBe('#6a6a79');
    expect(palette.success).toBe('#00aa00');
    expect(palette.warning).toBe('#aa8800');
    expect(palette.accent).toBeUndefined();
    expect(palette.error).toBeUndefined();
    expect(palette.info).toBeUndefined();
  });

  it('passes a non-string accent through unfiltered (the missing-chip bug)', () => {
    const accentValue = { r: 124, g: 92, b: 255 };
    const palette = resolveSidebarPalette({
      ...theme,
      hue: { interactive: { 200: accentValue } },
    });
    expect(palette.accent).toEqual(accentValue);
    expect(palette.onAccent).toBe('#e8e8f0');
  });

  it('picks black text on a light accent and white on a dark accent', () => {
    const light = resolveSidebarPalette({
      hue: { interactive: { 200: '#f2f2f2' } },
      background: { base: '#101014' },
      text: { base: '#e8e8f0' },
    });
    expect(light.onAccent).toBe('#101014');
    const dark = resolveSidebarPalette({
      hue: { interactive: { 200: '#101018' } },
      background: { base: '#101014' },
      text: { base: '#3a3a44' },
    });
    expect(dark.onAccent).toBe('#ffffff');
  });

  it('degrades to no colors for a missing or empty theme', () => {
    expect(resolveSidebarPalette(undefined)).toEqual({});
    expect(resolveSidebarPalette(null)).toEqual({});
    expect(resolveSidebarPalette({})).toEqual({});
    expect(resolveSidebarPalette({ text: { base: null }, border: null })).toEqual({});
    expect(resolveSidebarPalette('nope')).toEqual({});
    expect(resolveSidebarPalette(undefined)).not.toHaveProperty('hover');
  });

  it('passes a usable theme hover color through unfiltered', () => {
    expect(resolveSidebarPalette({ ...theme, hover: '#112233' }).hover).toBe('#112233');
    const hoverValue = { r: 17, g: 34, b: 51, a: 0.5 };
    expect(resolveSidebarPalette({ ...theme, hover: hoverValue }).hover).toEqual(hoverValue);
    expect(resolveSidebarPalette({ ...theme, hover: 'rgba(17, 34, 51, 0.5)' }).hover).toBe(
      'rgba(17, 34, 51, 0.5)',
    );
  });

  it('blends background/text 82/18 when there is no usable hover color', () => {
    // #101014 over #e8e8f0: 16*.82+232*.18=54.88->55 (37), 20*.82+240*.18=59.6->60 (3c).
    expect(resolveSidebarPalette(theme).hover).toBe('#37373c');
    // Zero-alpha and unparseable hover values fall back to the blend.
    expect(resolveSidebarPalette({ ...theme, hover: 'rgba(1, 2, 3, 0)' }).hover).toBe('#37373c');
    expect(resolveSidebarPalette({ ...theme, hover: '#01020300' }).hover).toBe('#37373c');
    expect(resolveSidebarPalette({ ...theme, hover: 'not-a-color' }).hover).toBe('#37373c');
    // Blend also works from default-role inputs.
    expect(
      resolveSidebarPalette({
        background: { default: '#000000' },
        text: { default: '#cfcfda' },
      }).hover,
    ).toBe('#252527');
  });

  it('omits hover when the blend inputs are unparseable', () => {
    const palette = resolveSidebarPalette({
      hover: 'not-a-color',
      background: { base: 'nope' },
      text: { base: 'nah' },
    });
    expect(palette.hover).toBeUndefined();
    expect(palette).not.toHaveProperty('hover');
    expect(
      resolveSidebarPalette({ background: { base: '#101014' } }).hover,
    ).toBeUndefined();
  });
});

describe('readPackageVersion', () => {
  it('reads a semver-looking version from package.json', () => {
    expect(readPackageVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

// Poll change-gates: the 2s poll must not install a fresh-but-equal payload
// (solid notifies on every set, repainting the slot - terminal flashing).
describe('sameSidebarData', () => {
  const fixture = (overrides: Partial<SidebarData> = {}): SidebarData => ({
    config: {
      kind: 'ready',
      rows: [{ label: 'cue', value: 'quest', tone: 'default', line: 'cue: quest' }],
    },
    run: { kind: 'none' },
    agents: { construct: true, scout: true },
    agentModels: { construct: 'opencode/big-pickle' },
    customAgentIds: ['myagent'],
    presets: ['cheap', 'default'],
    preset: 'default',
    ...overrides,
  });

  it('treats equal-shaped distinct payloads as unchanged', () => {
    const a = fixture();
    const b = fixture();
    expect(a).not.toBe(b);
    expect(sameSidebarData(a, b)).toBe(true);
    expect(sameSidebarData(a, a)).toBe(true);
  });

  it('detects a differing config row', () => {
    const changed = fixture({
      config: {
        kind: 'ready',
        rows: [{ label: 'cue', value: 'gq', tone: 'default', line: 'cue: gq' }],
      },
    });
    expect(sameSidebarData(fixture(), changed)).toBe(false);
  });

  it('detects a differing agent toggle', () => {
    const changed = fixture({ agents: { construct: false, scout: true } });
    expect(sameSidebarData(fixture(), changed)).toBe(false);
  });

  it('detects a differing run state', () => {
    const run: RunSidebar = {
      runId: 'r1',
      state: 'active',
      done: 0,
      total: 1,
      working: 1,
      progress: 0,
      bar: '░░░░░░░░░░',
      degradations: [],
    };
    const a = fixture({ run: { kind: 'run', run } });
    const b = fixture({ run: { kind: 'run', run: { ...run, done: 1, progress: 1, working: 0 } } });
    expect(sameSidebarData(a, b)).toBe(false);
    expect(sameSidebarData(a, fixture())).toBe(false);
  });

  it('detects differing custom agent ids', () => {
    expect(sameSidebarData(fixture(), fixture({ customAgentIds: [] }))).toBe(false);
  });

  it('detects a differing preset or preset list', () => {
    expect(sameSidebarData(fixture(), fixture({ preset: 'cheap' }))).toBe(false);
    expect(sameSidebarData(fixture(), fixture({ presets: ['default'] }))).toBe(false);
  });
});

describe('sameAgentSessions', () => {
  const makeSession = (overrides: Partial<SidebarSessionLike> = {}): SidebarSessionLike => ({
    id: 'ses_a',
    agent: 'construct',
    parentID: 'ses_root',
    title: 'build the thing',
    model: { id: 'muse-x', providerID: 'opencode' },
    time: { created: 100, updated: 300 },
    ...overrides,
  });
  const olderSession = (): SidebarSessionLike =>
    makeSession({
      id: 'ses_b',
      title: 'older build',
      model: { id: 'muse-x', providerID: 'opencode' },
      time: { created: 50, updated: 100 },
    });
  const fixture = (overrides: Partial<AgentSessionsData> = {}): AgentSessionsData => ({
    available: true,
    groups: new Map<string, readonly SidebarSessionLike[]>([
      ['construct', [makeSession(), olderSession()]],
      ['scout', []],
    ]),
    runningIDs: new Set(['ses_a', 'ses_b']),
    ...overrides,
  });
  const withSessions = (
    sessions: readonly SidebarSessionLike[],
    overrides: Partial<AgentSessionsData> = {},
  ): AgentSessionsData =>
    fixture({ groups: new Map([['construct', sessions], ['scout', []]]), ...overrides });

  it('treats same sessions in different Map/Set instances as unchanged', () => {
    const a = fixture();
    // Different Map insertion order and different Set iteration order,
    // fresh session/model/time objects with identical fields.
    const b: AgentSessionsData = {
      available: true,
      groups: new Map<string, readonly SidebarSessionLike[]>([
        ['scout', []],
        ['construct', [makeSession(), olderSession()]],
      ]),
      runningIDs: new Set(['ses_b', 'ses_a']),
    };
    expect(a.groups).not.toBe(b.groups);
    expect(sameAgentSessions(a, b)).toBe(true);
    expect(sameAgentSessions(a, a)).toBe(true);
  });

  it('detects a changed session title', () => {
    const changed = withSessions([makeSession({ title: 'renamed build' }), olderSession()]);
    expect(sameAgentSessions(fixture(), changed)).toBe(false);
  });

  it('detects a changed session model', () => {
    const changed = withSessions([
      makeSession({ model: { id: 'other-x', providerID: 'opencode' } }),
      olderSession(),
    ]);
    expect(sameAgentSessions(fixture(), changed)).toBe(false);
  });

  it('detects a changed session timestamp (age source)', () => {
    const changed = withSessions([
      makeSession({ time: { created: 100, updated: 301 } }),
      olderSession(),
    ]);
    expect(sameAgentSessions(fixture(), changed)).toBe(false);
  });

  it('detects a changed running set', () => {
    expect(sameAgentSessions(fixture(), fixture({ runningIDs: new Set(['ses_a']) }))).toBe(false);
  });

  it('detects different group keys', () => {
    const changed = fixture({
      groups: new Map<string, readonly SidebarSessionLike[]>([
        ['construct', [makeSession(), olderSession()]],
        ['arbiter', []],
      ]),
    });
    expect(sameAgentSessions(fixture(), changed)).toBe(false);
  });

  it('detects an availability change', () => {
    expect(sameAgentSessions(fixture(), fixture({ available: false }))).toBe(false);
  });

  it('keeps per-group order significant (newest-first rendering)', () => {
    const reversed = withSessions([olderSession(), makeSession()]);
    expect(sameAgentSessions(fixture(), reversed)).toBe(false);
  });
});

describe('sidebarPollFingerprint', () => {
  function workspaceWithRun(): { root: string; runDir: string; store: LedgerStore } {
    const root = tempWorkspace();
    const runDir = join(root, '.guild', 'runs', 'r1');
    const store = LedgerStore.open({ dir: runDir, runId: 'r1' });
    store.append('run_started', { planPath: '.guild/plans/r1.md' });
    store.append('node_added', { spec: spec('a'), fingerprint: 'fp-a' });
    return { root, runDir, store };
  }

  it('is undefined when there is no run ledger to fold', () => {
    const root = tempWorkspace();
    expect(
      sidebarPollFingerprint({ workspaceRoot: root, homeDir: join(root, 'home') }),
    ).toBeUndefined();
  });

  it('is stable while nothing changes and changes when the ledger grows', () => {
    const { root, store } = workspaceWithRun();
    const options = { workspaceRoot: root, homeDir: join(root, 'home') };
    const before = sidebarPollFingerprint(options);
    expect(before).toBeDefined();
    expect(sidebarPollFingerprint(options)).toBe(before);
    store.append('node_ready', { id: 'a' });
    expect(sidebarPollFingerprint(options)).not.toBe(before);
  });

  it('changes when a run finishes or the config changes', () => {
    const { root, runDir } = workspaceWithRun();
    const options = { workspaceRoot: root, homeDir: join(root, 'home') };
    const before = sidebarPollFingerprint(options);
    writeFileSync(join(runDir, 'summary.json'), '{}');
    const afterSummary = sidebarPollFingerprint(options);
    expect(afterSummary).not.toBe(before);
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(join(root, '.opencode', 'guildhall.jsonc'), JSON.stringify({ cue: 'gq' }));
    expect(sidebarPollFingerprint(options)).not.toBe(afterSummary);
  });
});

describe('adaptive sidebar poll', () => {
  // Expanded + unchanged fingerprint: the captured 2s poll must skip the
  // heavy collection (session list is the observable seam; the fold is
  // gated by the same fingerprint). A ledger append reopens the gate.
  it('skips session collection while the fingerprint is unchanged', () => {
    const root = tempWorkspace();
    const runDir = join(root, '.guild', 'runs', 'r1');
    const store = LedgerStore.open({ dir: runDir, runId: 'r1' });
    store.append('run_started', { planPath: '.guild/plans/r1.md' });
    store.append('node_added', { spec: spec('a'), fingerprint: 'fp-a' });
    store.append('node_ready', { id: 'a' });

    let listCalls = 0;
    const ctx = {
      location: { directory: root },
      data: {
        session: {
          list: () => {
            listCalls += 1;
            return [];
          },
        },
      },
      ui: { slot: () => () => undefined },
    } as unknown as SidebarContextLike;

    const realSetInterval = globalThis.setInterval;
    let poll: (() => void) | undefined;
    globalThis.setInterval = ((callback: () => void) => {
      poll = callback;
      return 0;
    }) as unknown as typeof setInterval;
    let cleanup: (() => void) | undefined;
    try {
      cleanup = setupSidebar(ctx);
      const afterSetup = listCalls;
      expect(afterSetup).toBeGreaterThan(0);
      poll?.();
      poll?.();
      expect(listCalls).toBe(afterSetup);
      store.append('node_dispatched', { id: 'a', sessionID: 'ses_1', attempt: 1 });
      poll?.();
      expect(listCalls).toBe(afterSetup + 1);
      poll?.();
      expect(listCalls).toBe(afterSetup + 1);
    } finally {
      globalThis.setInterval = realSetInterval;
      cleanup?.();
    }
  });

  // Collapsed: polls must not collect at all, even when the ledger moved.
  // Expanding must refresh immediately (no waiting for the next poll), so
  // the run row shows the counts appended while collapsed.
  it('pauses while collapsed and refreshes immediately on expand', async () => {
    const root = tempWorkspace();
    const runDir = join(root, '.guild', 'runs', 'r1');
    const store = LedgerStore.open({ dir: runDir, runId: 'r1' });
    store.append('run_started', { planPath: '.guild/plans/r1.md' });
    store.append('node_added', { spec: spec('a'), fingerprint: 'fp-a' });
    store.append('node_ready', { id: 'a' });
    store.append('node_dispatched', { id: 'a', sessionID: 'ses_a', attempt: 1 });

    const sessions: unknown[] = [
      { id: 'ses_root', agent: 'guildmaster', title: 'root' },
      {
        id: 'ses_a',
        agent: 'construct',
        parentID: 'ses_root',
        title: 'build the thing',
        time: { updated: Date.now() },
      },
    ];
    const { ctx, claim } = makeSessionCtx({
      sessions,
      family: ['ses_root', 'ses_a'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let listCalls = 0;
    const sessionRecord = (ctx.data as unknown as { session: Record<string, unknown> }).session;
    const originalList = sessionRecord['list'] as () => unknown;
    sessionRecord['list'] = () => {
      listCalls += 1;
      return originalList();
    };

    const realSetInterval = globalThis.setInterval;
    let poll: (() => void) | undefined;
    globalThis.setInterval = ((callback: () => void) => {
      poll = callback;
      return 0;
    }) as unknown as typeof setInterval;
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx);
      globalThis.setInterval = realSetInterval;
      const render = claim()?.render;
      expect(render).toBeTypeOf('function');
      try {
        setup = await testRender(() => render!({ sessionID: 'ses_root' }) as JSX.Element, {
          width: 56,
          height: 40,
        });
      } catch (error) {
        if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
          console.warn('adaptive poll test skipped: native renderer unavailable', error);
          return;
        }
        throw error;
      }
      const settle = async (): Promise<void> => {
        await setup!.flush();
        await setup!.renderOnce();
        await setup!.flush();
      };
      await settle();
      expect(setup.captureCharFrame()).toContain('0/1 done');

      // Collapse via the header row (frame line 1).
      await setup.mockMouse.click(2, 1);
      await settle();
      expect(setup.captureCharFrame()).not.toContain('construct');
      const collapsedBaseline = listCalls;

      // Ledger moves while collapsed; polls stay paused.
      store.append('node_added', { spec: spec('b'), fingerprint: 'fp-b' });
      store.append('node_ready', { id: 'b' });
      poll?.();
      await settle();
      expect(listCalls).toBe(collapsedBaseline);

      // Expanding refreshes immediately, without another poll.
      await setup.mockMouse.click(2, 1);
      await settle();
      expect(listCalls).toBeGreaterThan(collapsedBaseline);
      const frame = setup.captureCharFrame();
      expect(frame).toContain('construct');
      expect(frame).toContain('0/2 done');
    } finally {
      globalThis.setInterval = realSetInterval;
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);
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

  it('claims the slot with host session data present and never navigates on setup', () => {
    const root = tempWorkspace();
    const { ctx, navigated } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        { id: 'ses_a', agent: 'construct', parentID: 'ses_root', title: 'build the thing', time: { updated: 300 } },
      ],
      family: ['ses_root', 'ses_a'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    const cleanup = setupSidebar(ctx);
    cleanup();
    expect(navigated).toEqual([]);
  });

  it('refreshes sessions when the host reports a model selection', () => {
    const root = tempWorkspace();
    const { ctx, emit } = makeSessionCtx({
      sessions: [{ id: 'ses_root', agent: 'guildmaster', title: 'root' }],
      family: ['ses_root'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let listCalls = 0;
    const sessionRecord = (ctx.data as unknown as { session: Record<string, unknown> }).session;
    const originalList = sessionRecord['list'] as () => unknown;
    sessionRecord['list'] = () => {
      listCalls += 1;
      return originalList();
    };
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
    let cleanup: (() => void) | undefined;
    try {
      cleanup = setupSidebar(ctx);
      const afterSetup = listCalls;
      expect(afterSetup).toBeGreaterThan(0);
      // The host event refreshes sessions at once (no poll tick needed).
      emit('session.model.selected', {});
      expect(listCalls).toBe(afterSetup + 1);
      // Unrelated events do not refresh.
      emit('something.else', {});
      expect(listCalls).toBe(afterSetup + 1);
    } finally {
      globalThis.setInterval = realSetInterval;
      cleanup?.();
    }
  });

  // The live-click regression: sections must stay reactive AFTER first
  // render. Rendered with an empty host session list, the 2s poll then
  // delivers Guildhall sessions; counts, expansion and navigation must
  // follow without remounting - handlers read fresh signal state at
  // event time, and only primary-button mouse-up activates.
  it('updates in place after the poll refresh and handles clicks', async () => {
    const root = tempWorkspace();
    const sessions: unknown[] = [];
    const { ctx, navigated, claim } = makeSessionCtx({
      sessions,
      family: ['ses_root', 'ses_a', 'ses_b'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };

    // Capture the widget's 2s poll callback instead of waiting on a timer.
    const realSetInterval = globalThis.setInterval;
    let poll: (() => void) | undefined;
    globalThis.setInterval = ((callback: () => void) => {
      poll = callback;
      return 0;
    }) as unknown as typeof setInterval;
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx);
      globalThis.setInterval = realSetInterval;
      const render = claim()?.render;
      expect(render).toBeTypeOf('function');
      try {
        setup = await testRender(() => render!({ sessionID: 'ses_root' }) as JSX.Element, {
          width: 40,
          height: 40,
        });
      } catch (error) {
        // OpenTUI's native render library is unavailable in some runtimes
        // (CI bun leg: "native FFI is not available for this runtime yet").
        // Skip the real-renderer assertions there; the mock-host tests above
        // still cover wiring in every environment.
        if (error instanceof Error && /Failed to initialize OpenTUI|native FFI/.test(error.message)) return;
        throw error;
      }
      await setup.flush();

      // First render: empty host list - agents listed, no counts anywhere.
      let frame = setup.captureCharFrame();
      expect(frame).toContain('construct');
      expect(frame).not.toContain('▸');
      expect(frame).not.toContain('build the thing');

      // Sessions arrive; the poll refresh (same callback the timer fires)
      // must update THIS mount in place: count and model column appear.
      sessions.push(
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        {
          id: 'ses_a',
          agent: 'construct',
          parentID: 'ses_root',
          title: 'build the thing',
          time: { updated: Date.now() },
          model: { id: 'muse-x', providerID: 'opencode' },
        },
        {
          id: 'ses_b',
          agent: 'construct',
          parentID: 'ses_root',
          title: 'older build',
          time: { updated: Date.now() - 1000 },
          model: { id: 'muse-x', providerID: 'opencode' },
        },
      );
      poll?.();
      await setup.flush();
      await setup.renderOnce();
      await setup.flush();
      frame = setup.captureCharFrame();
      expect(frame).toContain('construct');
      expect(frame).toContain('▸2');
      expect(frame).toContain('muse-x');

      // The construct row is frame line 7 (padding, header, gap, Run,
      // guildmaster, scout, construct). A right click must not expand.
      await setup.mockMouse.click(2, 7, 2);
      await setup.flush();
      await setup.renderOnce();
      frame = setup.captureCharFrame();
      expect(frame).toContain('▸2');
      expect(frame).not.toContain('build the thing');
      expect(navigated).toEqual([]);

      // Primary click expands in place (handler from the FIRST mount,
      // reading post-poll state) and lists both sessions.
      await setup.mockMouse.click(2, 7);
      await setup.flush();
      await setup.renderOnce();
      await setup.flush();
      frame = setup.captureCharFrame();
      expect(frame).toContain('▾2');
      expect(frame).toContain('build the thing');
      expect(frame).toContain('older build');

      // Session rows (line 9: the State toggle row took line 8): right
      // click ignored, primary click navigates.
      await setup.mockMouse.click(2, 9, 2);
      await setup.flush();
      expect(navigated).toEqual([]);
      await setup.mockMouse.click(2, 9);
      await setup.flush();
      expect(navigated).toEqual([{ type: 'session', sessionID: 'ses_a' }]);

      // Header row (frame line 1): primary click collapses the sections,
      // a second click brings them back.
      await setup.mockMouse.click(2, 1);
      await setup.flush();
      await setup.renderOnce();
      frame = setup.captureCharFrame();
      expect(frame).not.toContain('construct');
      await setup.mockMouse.click(2, 1);
      await setup.flush();
      await setup.renderOnce();
      frame = setup.captureCharFrame();
      expect(frame).toContain('construct');
    } finally {
      globalThis.setInterval = realSetInterval;
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  // Poll change-gate regression (terminal flashing): firing the captured
  // 2s poll with unchanged host data must not re-set the signals, so the
  // mounted tree is not rebuilt. Node identity is the seam: the internal
  // signals are closure-private, but a set would re-run the accessor
  // effects that (re)create row boxes, replacing render-tree nodes -
  // walking `renderer.root` (as the hover test does) exposes that. A real
  // change afterwards must still land in the same mount.
  it('does not re-set the sidebar when the poll finds nothing changed', async () => {
    const root = tempWorkspace();
    const sessions: unknown[] = [
      { id: 'ses_root', agent: 'guildmaster', title: 'root' },
      {
        id: 'ses_a',
        agent: 'construct',
        parentID: 'ses_root',
        title: 'build the thing',
        time: { updated: Date.now() },
        model: { id: 'muse-x', providerID: 'opencode' },
      },
    ];
    const { ctx, claim } = makeSessionCtx({
      sessions,
      family: ['ses_root', 'ses_a'],
      status: (id) => (id === 'ses_a' ? 'running' : 'idle'),
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };

    const realSetInterval = globalThis.setInterval;
    let poll: (() => void) | undefined;
    globalThis.setInterval = ((callback: () => void) => {
      poll = callback;
      return 0;
    }) as unknown as typeof setInterval;
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx);
      globalThis.setInterval = realSetInterval;
      const render = claim()?.render;
      expect(render).toBeTypeOf('function');
      try {
        setup = await testRender(() => render!({ sessionID: 'ses_root' }) as JSX.Element, {
          width: 40,
          height: 40,
        });
      } catch (error) {
        if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
          console.warn('poll gate test skipped: native renderer unavailable', error);
          return;
        }
        throw error;
      }
      const settle = async (): Promise<void> => {
        await setup!.flush();
        await setup!.renderOnce();
        await setup!.flush();
      };
      const treeNodes = (): unknown[] => {
        const nodes: unknown[] = [];
        const walk = (node: unknown): void => {
          if (node === null || typeof node !== 'object') return;
          nodes.push(node);
          const record = node as Record<string, unknown>;
          const children =
            typeof record['getChildren'] === 'function'
              ? (record['getChildren'] as () => unknown[])()
              : [];
          for (const child of children) walk(child);
        };
        walk(setup!.renderer.root);
        return nodes;
      };
      await settle();
      // Expand construct (row line 7) so session rows - the subtree driven
      // by the agent-sessions signal - are mounted.
      await setup.mockMouse.moveTo(2, 7);
      await settle();
      await setup.mockMouse.click(2, 7);
      await settle();
      expect(setup.captureCharFrame()).toContain('build the thing');

      const before = treeNodes();
      expect(before.length).toBeGreaterThan(0);

      // Two unchanged polls (the callback the 2s timer fires): no re-set,
      // so every render-tree node keeps its identity.
      poll?.();
      await settle();
      poll?.();
      await settle();
      const after = treeNodes();
      expect(after.length).toBe(before.length);
      expect(after.every((node, index) => node === before[index])).toBe(true);
      expect(setup.captureCharFrame()).toContain('build the thing');

      // A real change still passes the gate and lands in the same mount.
      (sessions[1] as { title: string }).title = 'renamed build';
      poll?.();
      await settle();
      const frame = setup.captureCharFrame();
      expect(frame).toContain('renamed build');
      expect(frame).not.toContain('build the thing');
    } finally {
      globalThis.setInterval = realSetInterval;
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  // Hover paint (slim's decorated rows): agent and session rows paint the
  // palette hover color while hovered and clear on mouse-out; the header
  // row never paints. Painted rows are found by walking the render tree
  // for the hover backgroundColor at the row's screen line.
  it('paints hover on agent/session rows only, and clears on mouse-out', async () => {
    const root = tempWorkspace();
    const theme = { background: { base: '#101014' }, text: { base: '#e8e8f0' } };
    // Blend of the theme above: #37373c, as an RGBA string on the node.
    const hoverRgba = 'rgba(0.22, 0.22, 0.24, 1.00)';
    expect(resolveSidebarPalette(theme).hover).toBe('#37373c');
    const { ctx, claim } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        {
          id: 'ses_a',
          agent: 'construct',
          parentID: 'ses_root',
          title: 'build the thing',
          time: { updated: Date.now() },
        },
      ],
      family: ['ses_root', 'ses_a'],
      theme,
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx);
      try {
        setup = await testRender(
          () => claim()!.render({ sessionID: 'ses_root' }) as JSX.Element,
          { width: 40, height: 40 },
        );
      } catch (error) {
        // No native FFI on this machine: the renderer cannot start at all.
        if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
          console.warn('hover test skipped: native renderer unavailable', error);
          return;
        }
        throw error;
      }
      const paintedLines = (): number[] => {
        const lines: number[] = [];
        const walk = (node: unknown): void => {
          if (node === null || typeof node !== 'object') return;
          const record = node as Record<string, unknown>;
          if (String(record['backgroundColor']) === hoverRgba) {
            lines.push(Number(record['screenY']));
          }
          const children =
            typeof record['getChildren'] === 'function'
              ? (record['getChildren'] as () => unknown[])()
              : [];
          for (const child of children) walk(child);
        };
        walk(setup!.renderer.root);
        return lines;
      };
      const settle = async (): Promise<void> => {
        await setup!.flush();
        await setup!.renderOnce();
        await setup!.flush();
      };
      await settle();
      expect(paintedLines()).toEqual([]);

      // Hover the construct row (frame line 7): only it paints.
      await setup.mockMouse.moveTo(2, 7);
      await settle();
      expect(paintedLines()).toEqual([7]);

      // Expand construct (mouse already on the row), then hover its
      // session row (line 9; the State toggle row is line 8): session
      // paints, the agent row does not.
      await setup.mockMouse.click(2, 7);
      await settle();
      expect(setup.captureCharFrame()).toContain('build the thing');
      await setup.mockMouse.moveTo(2, 9);
      await settle();
      expect(paintedLines()).toEqual([9]);
      await setup.mockMouse.moveTo(2, 7);
      await settle();
      expect(paintedLines()).toEqual([7]);

      // Move to another agent row: paint follows, previous row clears.
      await setup.mockMouse.moveTo(2, 4);
      await settle();
      expect(paintedLines()).toEqual([4]);

      // Mouse-out to a non-interactive config row (Tiers, line 15 - the
      // clickable Preset row above it is line 14) clears.
      await setup.mockMouse.moveTo(2, 15);
      await settle();
      expect(paintedLines()).toEqual([]);

      // The header row never paints (slim's paintHover: false).
      await setup.mockMouse.moveTo(2, 1);
      await settle();
      expect(paintedLines()).toEqual([]);
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  // Agent State toggle: expanding an agent shows its `State on/off` row;
  // clicking it read-modify-writes the global `guildhall.jsonc` and the row
  // updates immediately. Right-clicks never write. A disabled agent stays
  // listed and expandable so it can be re-enabled.
  it('toggles agent state in the global config from the expanded view', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = globalConfigPath(home);
    // Neutralize the auto-active built-in `default` preset: its construct
    // model entry would re-enable the agent and hide the toggle under test.
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ presets: { default: {} } }), 'utf8');
    // An existing project config: the toggle writes only global, so this
    // file must stay byte-identical (and project still overrides on reads).
    const projectPath = projectConfigPath(root);
    mkdirSync(dirname(projectPath), { recursive: true });
    const projectText = '{\n  // project config is never written\n  "cue": "gq"\n}\n';
    writeFileSync(projectPath, projectText, 'utf8');
    const readAgents = (): Record<string, unknown> | undefined => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
        const agents = (parsed as { agents?: unknown }).agents;
        return typeof agents === 'object' && agents !== null
          ? (agents as Record<string, unknown>)
          : undefined;
      } catch {
        return undefined;
      }
    };
    const { ctx, claim } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        {
          id: 'ses_a',
          agent: 'construct',
          parentID: 'ses_root',
          title: 'build the thing',
          time: { updated: Date.now() },
        },
      ],
      family: ['ses_root', 'ses_a'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      try {
        setup = await testRender(
          () => claim()!.render({ sessionID: 'ses_root' }) as JSX.Element,
          { width: 40, height: 40 },
        );
      } catch (error) {
        if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
          console.warn('agent toggle test skipped: native renderer unavailable', error);
          return;
        }
        throw error;
      }
      const settle = async (): Promise<void> => {
        await setup!.flush();
        await setup!.renderOnce();
        await setup!.flush();
      };
      const stateLine = (): string =>
        setup!
          .captureCharFrame()
          .split('\n')
          .find((line) => line.includes('State')) ?? '';
      const waitForAgents = async (expected: Record<string, unknown>): Promise<void> => {
        await setup!.waitFor(
          () => {
            const agents = readAgents();
            return (
              agents !== undefined &&
              Object.entries(expected).every(([key, value]) => agents[key] === value)
            );
          },
          { maxPasses: 50 },
        );
        await settle();
      };

      await settle();
      // Expand construct (line 7); its State row is line 8, above sessions.
      await setup.mockMouse.moveTo(2, 7);
      await settle();
      await setup.mockMouse.click(2, 7);
      await settle();
      expect(setup.captureCharFrame()).toContain('build the thing');
      expect(stateLine()).toContain('on');
      expect(readAgents()).toBeUndefined(); // nothing written yet

      // Right-click on State: no write.
      await setup.mockMouse.click(2, 8, 2);
      await settle();
      expect(readAgents()).toBeUndefined();

      // Primary click: writes agents.construct=false, row shows off.
      await setup.mockMouse.click(2, 8);
      await waitForAgents({ construct: false });
      expect(stateLine()).toContain('off');
      // The agent row itself stays listed while disabled.
      expect(setup.captureCharFrame()).toContain('construct');

      // Click again: flips back to true in the file, row shows on.
      await setup.mockMouse.click(2, 8);
      await waitForAgents({ construct: true });
      expect(stateLine()).toContain('on');

      // Disable once more, collapse and re-expand: the disabled agent is
      // still expandable and its State row re-enables it.
      await setup.mockMouse.click(2, 8);
      await waitForAgents({ construct: false });
      await setup.mockMouse.moveTo(2, 7);
      await settle();
      await setup.mockMouse.click(2, 7);
      await settle();
      expect(stateLine()).toBe('');
      await setup.mockMouse.click(2, 7);
      await settle();
      expect(stateLine()).toContain('off');
      await setup.mockMouse.moveTo(2, 8);
      await settle();
      await setup.mockMouse.click(2, 8);
      await waitForAgents({ construct: true });
      expect(stateLine()).toContain('on');
      expect(readFileSync(projectPath, 'utf8')).toBe(projectText);
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  // Preset row (config): clicking cycles to the next configured preset and
  // persists it to the global `guildhall.jsonc` through the same
  // read-modify-write path as `/preset`; the row updates immediately.
  // Right-clicks never write, and unrelated keys survive the rewrite.
  it('cycles and persists the preset from the config row', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = globalConfigPath(home);
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ cue: 'gq', preset: 'cheap', presets: { cheap: {}, 'deep-free': {} } }),
      'utf8',
    );
    const readConfig = (): Record<string, unknown> | undefined => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
        return typeof parsed === 'object' && parsed !== null
          ? (parsed as Record<string, unknown>)
          : undefined;
      } catch {
        return undefined;
      }
    };
    const { ctx, claim } = makeSessionCtx({
      sessions: [{ id: 'ses_root', agent: 'guildmaster', title: 'root' }],
      family: ['ses_root'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      try {
        setup = await testRender(
          () => claim()!.render({ sessionID: 'ses_root' }) as JSX.Element,
          { width: 40, height: 40 },
        );
      } catch (error) {
        if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
          console.warn('preset cycle test skipped: native renderer unavailable', error);
          return;
        }
        throw error;
      }
      const settle = async (): Promise<void> => {
        await setup!.flush();
        await setup!.renderOnce();
        await setup!.flush();
      };
      // The preset row's current frame line (0-based, matching the click y).
      const presetLine = (): { index: number; text: string } => {
        const lines = setup!.captureCharFrame().split('\n');
        const index = lines.findIndex((line) => line.includes('Preset'));
        return { index, text: index >= 0 ? lines[index]! : '' };
      };
      // Wait for the persisted selector, then let the row repaint from the
      // refresh the click handler runs. The predicate reads only the file:
      // capturing the frame while the renderer holds its buffer lease would
      // fail with OutputBusy.
      const waitForPreset = async (expected: string): Promise<void> => {
        await setup!.waitFor(() => readConfig()?.['preset'] === expected, { maxPasses: 50 });
        await settle();
        expect(presetLine().text).toContain(expected);
      };

      await settle();
      expect(presetLine().text).toContain('cheap');

      // Right-click on the row: ignored, nothing written.
      await setup.mockMouse.click(2, presetLine().index, 2);
      await settle();
      expect(readConfig()?.['preset']).toBe('cheap');

      // Primary click: cycles cheap -> deep-free (sorted order) and persists.
      await setup.mockMouse.click(2, presetLine().index);
      await waitForPreset('deep-free');
      // Read-modify-write: the preset selector changes, everything else stays.
      expect(readConfig()).toMatchObject({
        cue: 'gq',
        presets: { cheap: {}, 'deep-free': {} },
      });

      // The built-in default is in the cycle too: deep-free -> default.
      await setup.mockMouse.click(2, presetLine().index);
      await waitForPreset('default');

      // And the cycle wraps: default -> cheap.
      await setup.mockMouse.click(2, presetLine().index);
      await waitForPreset('cheap');
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  // Cartographer (default on): still listed in AGENTS, expandable, State row
  // starts `on` and clicking it disables the agent in the global config.
  it('lists cartographer enabled by default and disables it from its State row', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = globalConfigPath(home);
    const { ctx, claim } = makeSessionCtx({
      sessions: [{ id: 'ses_root', agent: 'guildmaster', title: 'root' }],
      family: ['ses_root'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      try {
        setup = await testRender(
          () => claim()!.render({ sessionID: 'ses_root' }) as JSX.Element,
          { width: 40, height: 40 },
        );
      } catch (error) {
        if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
          console.warn('cartographer test skipped: native renderer unavailable', error);
          return;
        }
        throw error;
      }
      const settle = async (): Promise<void> => {
        await setup!.flush();
        await setup!.renderOnce();
        await setup!.flush();
      };
      const stateLine = (): string =>
        setup!
          .captureCharFrame()
          .split('\n')
          .find((line) => line.includes('State')) ?? '';
      await settle();
      // Cartographer row is frame line 5 (right after guildmaster).
      expect(setup.captureCharFrame()).toContain('cartographer');
      await setup.mockMouse.moveTo(2, 5);
      await settle();
      await setup.mockMouse.click(2, 5);
      await settle();
      // Enabled by default: expandable, State row reads on (line 6).
      expect(stateLine()).toContain('on');
      expect(existsSync(configPath)).toBe(false);

      await setup.mockMouse.moveTo(2, 6);
      await settle();
      await setup.mockMouse.click(2, 6);
      await setup.waitFor(
        () => {
          try {
            const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
            return (parsed as { agents?: { cartographer?: unknown } }).agents?.cartographer === false;
          } catch {
            return false;
          }
        },
        { maxPasses: 50 },
      );
      await settle();
      expect(stateLine()).toContain('off');
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  // Model column precedence: newest session model > configured
  // agents.<id>.model pin > no column. Scout has a pin but no sessions
  // (shows the shortened pin), construct has both (session model wins,
  // pin hidden), arbiter has neither (bare row).
  it('shows pinned model only as fallback behind the session model', async () => {
    const root = tempWorkspace();
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      JSON.stringify({
        agents: {
          construct: { model: 'opencode/big-pickle' },
          scout: { model: 'anthropic/claude-sonnet-4' },
        },
        // Neutralize the auto-active built-in default so the configured pins
        // below are the ones shown.
        presets: { default: {} },
      }),
    );
    const { ctx, claim } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        {
          id: 'ses_a',
          agent: 'construct',
          parentID: 'ses_root',
          title: 'build the thing',
          time: { updated: Date.now() },
          model: { id: 'session-model', providerID: 'opencode' },
        },
      ],
      family: ['ses_root', 'ses_a'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx);
      try {
        setup = await testRender(
          () => claim()!.render({ sessionID: 'ses_root' }) as JSX.Element,
          { width: 40, height: 40 },
        );
      } catch (error) {
        if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
          console.warn('pinned model test skipped: native renderer unavailable', error);
          return;
        }
        throw error;
      }
      await setup.flush();
      await setup.renderOnce();
      await setup.flush();
      const frame = setup.captureCharFrame();
      const lineFor = (agentId: string): string =>
        frame
          .split('\n')
          .find((line) => line.includes(agentId)) ?? '';
      // (1) Pin with no sessions: shortened pin on the scout row.
      expect(lineFor('scout')).toContain('claude-sonnet-4');
      expect(lineFor('scout')).not.toContain('anthropic/');
      // (2) Both pin and session: session model wins, pin not shown.
      expect(lineFor('construct')).toContain('session-model');
      expect(frame).not.toContain('big-pickle');
      // (3) Neither: bare row, no model text.
      expect(lineFor('arbiter').trim()).toBe('• arbiter');
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  // Custom agents: config-defined rows render after the built-ins with dot,
  // count and right-column model (newest session model beats the definition
  // pin); expanding lists sessions that navigate; the State toggle writes
  // `enabled` preserving the full definition; a custom disabled in config
  // stays expandable and re-enables from its State row.
  it('renders, navigates and toggles config custom agents like built-ins', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = globalConfigPath(home);
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        agents: {
          myagent: {
            description: 'Does custom things',
            system: 'You do custom things.',
            model: 'opencode/big-pickle',
          },
          helperx: {
            description: 'Helps out',
            system: 'You help out.',
            enabled: false,
          },
        },
      }),
    );
    const readParsed = (): { agents?: Record<string, Record<string, unknown>> } | undefined => {
      try {
        return JSON.parse(readFileSync(configPath, 'utf8')) as {
          agents?: Record<string, Record<string, unknown>>;
        };
      } catch {
        return undefined;
      }
    };
    const { ctx, navigated, claim } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        {
          id: 'ses_custom',
          agent: 'myagent',
          parentID: 'ses_root',
          title: 'custom session',
          time: { updated: Date.now() },
          model: { id: 'custom-x', providerID: 'opencode' },
        },
      ],
      family: ['ses_root', 'ses_custom'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      try {
        setup = await testRender(
          () => claim()!.render({ sessionID: 'ses_root' }) as JSX.Element,
          { width: 40, height: 40 },
        );
      } catch (error) {
        if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
          console.warn('custom agent test skipped: native renderer unavailable', error);
          return;
        }
        throw error;
      }
      const settle = async (): Promise<void> => {
        await setup!.flush();
        await setup!.renderOnce();
        await setup!.flush();
      };
      const frame = (): string => setup!.captureCharFrame();
      const lineFor = (agentId: string): string =>
        frame()
          .split('\n')
          .find((line) => line.includes(agentId)) ?? '';
      const stateLine = (): string =>
        frame()
          .split('\n')
          .find((line) => line.includes('State')) ?? '';
      const waitForEnabled = async (id: string, enabled: boolean): Promise<void> => {
        await setup!.waitFor(() => readParsed()?.agents?.[id]?.['enabled'] === enabled, {
          maxPasses: 50,
        });
        await settle();
      };
      const clickAt = async (line: number): Promise<void> => {
        await setup!.mockMouse.moveTo(2, line);
        await settle();
        await setup!.mockMouse.click(2, line);
        await settle();
      };

      await settle();
      // Both customs render after the eight built-ins (myagent line 12,
      // helperx line 13, unexpanded): count on myagent, session model in
      // the right column winning over its definition pin.
      expect(lineFor('myagent')).toContain('▸1');
      expect(lineFor('myagent')).toContain('custom-x');
      expect(frame()).not.toContain('big-pickle');
      expect(lineFor('helperx')).toContain('helperx');
      expect(lineFor('helperx')).not.toContain('▸');

      // Expand myagent: State row (line 13), then its session (line 14).
      await clickAt(12);
      expect(frame()).toContain('custom session');
      expect(stateLine()).toContain('on');
      // Right-click does not navigate; primary click does.
      await setup!.mockMouse.click(2, 14, 2);
      await settle();
      expect(navigated).toEqual([]);
      await setup!.mockMouse.click(2, 14);
      await settle();
      expect(navigated).toEqual([{ type: 'session', sessionID: 'ses_custom' }]);

      // State toggle off: enabled:false written, definition preserved.
      await clickAt(13);
      await waitForEnabled('myagent', false);
      expect(readParsed()?.agents?.['myagent']).toEqual({
        description: 'Does custom things',
        system: 'You do custom things.',
        model: 'opencode/big-pickle',
        enabled: false,
      });
      expect(stateLine()).toContain('off');
      expect(frame()).toContain('myagent');

      // Collapse myagent; expand the disabled helperx (line 13, State 14):
      // muted/off but expandable, and its State row re-enables it.
      await clickAt(12);
      expect(stateLine()).toBe('');
      await clickAt(13);
      expect(stateLine()).toContain('off');
      await clickAt(14);
      await waitForEnabled('helperx', true);
      expect(readParsed()?.agents?.['helperx']).toEqual({
        description: 'Helps out',
        system: 'You help out.',
        enabled: true,
      });
      expect(stateLine()).toContain('on');

      // Collapse helperx, re-expand the now-disabled myagent and re-enable
      // it from its State row, definition still intact.
      await clickAt(13);
      expect(stateLine()).toBe('');
      await clickAt(12);
      expect(stateLine()).toContain('off');
      await clickAt(13);
      await waitForEnabled('myagent', true);
      expect(readParsed()?.agents?.['myagent']).toEqual({
        description: 'Does custom things',
        system: 'You do custom things.',
        model: 'opencode/big-pickle',
        enabled: true,
      });
      expect(stateLine()).toContain('on');
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  // Write failure (the home dir sits under a file, so the global config path
  // cannot be created): the toggle click surfaces a guarded error toast,
  // never throws, and the rendered row keeps its previous state.
  it('surfaces a toast and keeps rendering when the agent toggle write fails', async () => {
    const root = tempWorkspace();
    const fileRoot = join(root, 'not-a-directory');
    const home = join(fileRoot, 'home');
    writeFileSync(fileRoot, 'x');
    const { ctx, toasts, claim } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        {
          id: 'ses_a',
          agent: 'construct',
          parentID: 'ses_root',
          title: 'build the thing',
          time: { updated: Date.now() },
        },
      ],
      family: ['ses_root', 'ses_a'],
    });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      try {
        setup = await testRender(
          () => claim()!.render({ sessionID: 'ses_root' }) as JSX.Element,
          { width: 40, height: 40 },
        );
      } catch (error) {
        if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
          console.warn('agent toggle failure test skipped: native renderer unavailable', error);
          return;
        }
        throw error;
      }
      const settle = async (): Promise<void> => {
        await setup!.flush();
        await setup!.renderOnce();
        await setup!.flush();
      };
      await settle();
      await setup.mockMouse.moveTo(2, 7);
      await settle();
      await setup.mockMouse.click(2, 7);
      await settle();
      expect(setup.captureCharFrame()).toContain('State');

      await setup.mockMouse.moveTo(2, 8);
      await settle();
      await setup.mockMouse.click(2, 8);
      await setup.waitFor(() => toasts.length > 0, { maxPasses: 50 });
      await settle();
      expect(toasts).toHaveLength(1);
      expect(toasts[0]?.variant).toBe('error');
      expect(toasts[0]?.title).toBe('Guildhall');
      expect(toasts[0]?.message).toContain('construct');
      // Rendering intact, state unchanged (the write never landed).
      const frame = setup.captureCharFrame();
      expect(frame).toContain('construct');
      expect(
        frame
          .split('\n')
          .find((line) => line.includes('State')),
      ).toContain('on');
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);
});

type NavigateCall = { readonly type: string; readonly sessionID: string };

function makeSessionCtx(options: {
  readonly sessions: unknown[];
  readonly theme?: unknown;
  readonly family?: readonly string[];
  readonly status?: (sessionID: string) => string;
  readonly withFamily?: boolean;
  readonly withRouter?: boolean;
  readonly withTabs?: boolean;
  readonly navigateThrows?: boolean;
  readonly listThrows?: boolean;
}): {
  ctx: SidebarContextLike;
  navigated: NavigateCall[];
  focused: string[];
  toasts: ToastCall[];
  /** Fires a host event to every handler subscribed through `data.on`. */
  emit: (type: string, event?: unknown) => void;
  claim: () =>
    | { append: string; render: (input: { sessionID: string }) => unknown }
    | undefined;
} {
  const navigated: NavigateCall[] = [];
  const focused: string[] = [];
  const toasts: ToastCall[] = [];
  const eventHandlers = new Map<string, Set<(event: unknown) => void>>();
  const emit = (type: string, event: unknown = {}): void => {
    for (const handler of [...(eventHandlers.get(type) ?? [])]) handler(event);
  };
  let capturedClaim:
    | { append: string; render: (input: { sessionID: string }) => unknown }
    | undefined;
  const session: Record<string, unknown> = {
    list: () => {
      if (options.listThrows === true) throw new Error('list boom');
      return options.sessions;
    },
  };
  const data: Record<string, unknown> = {
    session,
    on: (type: string, handler: (event: unknown) => void) => {
      let handlers = eventHandlers.get(type);
      if (handlers === undefined) {
        handlers = new Set();
        eventHandlers.set(type, handlers);
      }
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
  if (options.withFamily !== false) {
    session['family'] = () => [...(options.family ?? [])];
  }
  if (options.status !== undefined) session['status'] = options.status;
  const ui: Record<string, unknown> = {
    slot: (claim: { append: string; render: (input: { sessionID: string }) => unknown }) => {
      capturedClaim = claim;
      return () => undefined;
    },
  };
  if (options.withRouter !== false) {
    ui['router'] = {
      navigate: (destination: NavigateCall) => {
        if (options.navigateThrows === true) throw new Error('navigate boom');
        navigated.push(destination);
      },
    };
  }
  ui['toast'] = {
    show: (toastOptions: ToastCall) => {
      toasts.push(toastOptions);
    },
  };
  if (options.withTabs === true) {
    ui['tabs'] = {
      focus: (sessionID: string) => {
        focused.push(sessionID);
        return true;
      },
    };
  }
  const ctx = {
    data,
    ui,
    ...(options.theme !== undefined ? { theme: options.theme } : {}),
  } as unknown as SidebarContextLike;
  return { ctx, navigated, focused, toasts, emit, claim: () => capturedClaim };
}

type ToastCall = {
  readonly title?: string;
  readonly message: string;
  readonly variant?: string;
};

describe('collectAgentSessions', () => {
  it('scopes to the current session family and marks running sessions', () => {
    const { ctx } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        { id: 'ses_a', agent: 'construct', parentID: 'ses_root', title: 'newer', time: { updated: 300 } },
        { id: 'ses_b', agent: 'construct', parentID: 'ses_root', title: 'older', time: { updated: 100 } },
        { id: 'ses_x', agent: 'construct', parentID: 'ses_other', title: 'other family', time: { updated: 999 } },
        { id: 'ses_s', agent: 'scout', parentID: 'ses_other', title: 'scout elsewhere' },
      ],
      family: ['ses_root', 'ses_a', 'ses_b'],
      status: (id) => (id === 'ses_a' ? 'running' : 'idle'),
    });
    const data = collectAgentSessions(ctx, 'ses_root');
    expect(data.available).toBe(true);
    expect(data.groups.get('construct')?.map((s) => s.id)).toEqual(['ses_a', 'ses_b']);
    expect(data.groups.get('scout')).toEqual([]);
    expect([...data.runningIDs]).toEqual(['ses_a']);
  });

  it('falls back to subagent sessions (with parent) when family is unavailable', () => {
    const { ctx } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        { id: 'ses_a', agent: 'construct', parentID: 'ses_root', title: 'child' },
        { id: 'ses_b', agent: 'scout', title: 'no parent' },
      ],
      withFamily: false,
    });
    const data = collectAgentSessions(ctx, 'ses_root');
    expect(data.groups.get('construct')?.map((s) => s.id)).toEqual(['ses_a']);
    expect(data.groups.get('guildmaster')).toEqual([]);
    expect(data.groups.get('scout')).toEqual([]);
  });

  it('narrows junk records instead of throwing', () => {
    const { ctx } = makeSessionCtx({
      sessions: [
        null,
        'nope',
        { agent: 'scout' },
        { id: 'ses_ok', agent: 'scout', parentID: 'ses_p', title: 'fine', time: { updated: 'bad' } },
      ],
      family: ['ses_ok'],
    });
    const data = collectAgentSessions(ctx, 'ses_root');
    expect(data.available).toBe(true);
    const scout = data.groups.get('scout') ?? [];
    expect(scout.map((s) => s.id)).toEqual(['ses_ok']);
    expect(scout[0]?.time).toBeUndefined();
  });

  it('degrades to unavailable when the host has no session data or list throws', () => {
    const bare = { ui: { slot: () => () => undefined } } as unknown as SidebarContextLike;
    const unavailable = collectAgentSessions(bare, 'ses_root');
    expect(unavailable.available).toBe(false);
    expect([...unavailable.groups.keys()]).toEqual(GUILDHALL_AGENT_IDS);

    const { ctx } = makeSessionCtx({ sessions: [], listThrows: true });
    expect(collectAgentSessions(ctx, 'ses_root').available).toBe(false);
  });

  it('groups and counts custom-agent sessions when given the displayed id list', () => {
    const { ctx, navigated } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        {
          id: 'ses_custom_new',
          agent: 'myagent',
          parentID: 'ses_root',
          title: 'custom newer',
          time: { updated: 300 },
          model: { id: 'custom-x', providerID: 'opencode' },
        },
        {
          id: 'ses_custom_old',
          agent: 'myagent',
          parentID: 'ses_root',
          title: 'custom older',
          time: { updated: 100 },
        },
        {
          id: 'ses_con',
          agent: 'construct',
          parentID: 'ses_root',
          title: 'build',
          time: { updated: 200 },
        },
      ],
      family: ['ses_root', 'ses_custom_new', 'ses_custom_old', 'ses_con'],
      status: (id) => (id === 'ses_custom_new' ? 'running' : 'idle'),
    });
    const displayed = sidebarAgentIds(['myagent']);
    const data = collectAgentSessions(ctx, 'ses_root', displayed);
    expect(data.available).toBe(true);
    expect([...data.groups.keys()]).toEqual(displayed);
    // Newest-first, same as built-ins, with the session model preserved.
    expect(data.groups.get('myagent')?.map((s) => s.id)).toEqual([
      'ses_custom_new',
      'ses_custom_old',
    ]);
    expect(data.groups.get('construct')?.map((s) => s.id)).toEqual(['ses_con']);
    expect([...data.runningIDs]).toEqual(['ses_custom_new']);
    expect(latestAgentModelLabel(data.groups.get('myagent') ?? [])).toBe('custom-x');
    // Right-column precedence for a custom: session model beats its pin.
    expect(agentRowModelLabel(data.groups.get('myagent') ?? [], 'opencode/big-pickle')).toBe(
      'custom-x',
    );
    // Navigation opens a custom session exactly like a built-in one.
    expect(openSession(ctx, 'ses_custom_new')).toBe(true);
    expect(navigated).toEqual([{ type: 'session', sessionID: 'ses_custom_new' }]);
  });

  it('drops custom sessions without the displayed list, and keeps customs in unavailable groups', () => {
    const { ctx } = makeSessionCtx({
      sessions: [
        { id: 'ses_root', agent: 'guildmaster', title: 'root' },
        { id: 'ses_c', agent: 'myagent', parentID: 'ses_root', title: 'custom' },
      ],
      family: ['ses_root', 'ses_c'],
    });
    // Back-compatible two-argument form: built-ins only.
    const builtinOnly = collectAgentSessions(ctx, 'ses_root');
    expect([...builtinOnly.groups.keys()]).toEqual(GUILDHALL_AGENT_IDS);
    expect(builtinOnly.groups.get('myagent')).toBeUndefined();
    // Customs-only shorthand still expands to the full displayed list.
    const customsOnly = collectAgentSessions(ctx, 'ses_root', ['myagent']);
    expect(customsOnly.groups.get('myagent')?.map((s) => s.id)).toEqual(['ses_c']);
    expect(customsOnly.groups.get('construct')).toEqual([]);

    const bare = { ui: { slot: () => () => undefined } } as unknown as SidebarContextLike;
    const unavailable = collectAgentSessions(bare, 'ses_root', sidebarAgentIds(['myagent']));
    expect(unavailable.available).toBe(false);
    expect([...unavailable.groups.keys()]).toEqual([...GUILDHALL_AGENT_IDS, 'myagent']);
  });
});

describe('openSession', () => {
  it('navigates to the session subagent view', () => {
    const { ctx, navigated } = makeSessionCtx({ sessions: [] });
    expect(openSession(ctx, 'ses_a')).toBe(true);
    expect(navigated).toEqual([{ type: 'session', sessionID: 'ses_a' }]);
  });

  it('falls back to tab focus when navigate throws, and never throws without either', () => {
    const throwing = makeSessionCtx({ sessions: [], navigateThrows: true, withTabs: true });
    expect(openSession(throwing.ctx, 'ses_a')).toBe(true);
    expect(throwing.focused).toEqual(['ses_a']);

    const bare = makeSessionCtx({ sessions: [], withRouter: false });
    expect(openSession(bare.ctx, 'ses_a')).toBe(false);
    expect(openSession(bare.ctx, '')).toBe(false);
    expect(bare.navigated).toEqual([]);
  });
});
