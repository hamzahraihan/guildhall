/**
 * Sidebar formatting for the TUI widget (src/adapter/tui.tsx).
 *
 * Pure formatting over the resolved GuildhallConfig and a folded RunState:
 * no I/O, no clock. Each formatter has two faces:
 * - structured rows ({@link SidebarRow} / {@link RunSidebar}) for the TUI,
 *   which colors labels, values and the run status dot per segment;
 * - flat lines (`formatConfigSidebarLines` / `formatRunSidebarLines`) kept
 *   for plain-text contexts; `line` on each row is that legacy rendering.
 */
import type { GuildhallConfig } from './config.ts';
import type { Tier } from './types.ts';
import type { RunState } from './types.ts';

const TIER_ORDER: readonly Tier[] = ['fast', 'standard', 'deep'];

/** Semantic tone the TUI maps onto theme colors. */
export type SidebarTone = 'default' | 'muted' | 'success' | 'warning' | 'error' | 'accent' | 'info';

/** One label/value line of the sidebar, plus its legacy flat rendering. */
export interface SidebarRow {
  readonly label: string;
  readonly value: string;
  readonly tone: SidebarTone;
  /** Flat `label: value` (or bare value) rendering, as shown pre-redesign. */
  readonly line: string;
}

export type RunStateWord = 'active' | 'finished' | 'stopped';

/** Structured run summary for the TUI's RUN section. */
export interface RunSidebar {
  readonly runId: string;
  readonly state: RunStateWord;
  readonly done: number;
  readonly total: number;
  readonly working: number;
  /** done/total clamped to [0, 1]; 0 when the run has no nodes. */
  readonly progress: number;
  /** `cells`-wide block bar: filled cells with FILLED, the rest with EMPTY. */
  readonly bar: string;
  readonly degradations: string[];
  readonly resultBranch?: string;
}

export const PROGRESS_BAR_FILLED = '▓';
export const PROGRESS_BAR_EMPTY = '░';
export const PROGRESS_BAR_CELLS = 10;

/** Block bar of `cells` cells for done/total (total 0 renders all empty). */
export function progressBar(done: number, total: number, cells: number = PROGRESS_BAR_CELLS): string {
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const filled = Math.round(ratio * cells);
  return PROGRESS_BAR_FILLED.repeat(filled) + PROGRESS_BAR_EMPTY.repeat(cells - filled);
}

function tierBit(config: GuildhallConfig, tier: Tier): string {
  const models = config.tiers[tier].models;
  if (models.length === 0) return `${tier} -`;
  const first = models[0]!;
  return models.length > 1 ? `${tier} ${first} +${models.length - 1}` : `${tier} ${first}`;
}

function onOff(value: boolean): string {
  return value ? 'on' : 'off';
}

/** Structured config rows for the sidebar widget (tiers, caps, integrations, agents, cue). */
export function formatConfigSidebarRows(config: GuildhallConfig): SidebarRow[] {
  const caps = config.caps;
  const capsValue =
    `${caps.maxNodes} nodes · ${caps.maxAttempts} attempts` +
    (caps.maxTokens !== undefined ? ` · ${caps.maxTokens} tok` : '');
  const tiersValue = TIER_ORDER.map((tier) => tierBit(config, tier)).join(' · ');
  const envValue = `sandbox ${config.integrations.sandbox} · workspace ${config.integrations.workspace}`;
  const agentsValue =
    `arbiter ${onOff(config.agents.arbiter)} · cartographer ${onOff(config.agents.cartographer)}`;
  return [
    { label: 'tiers', value: tiersValue, tone: 'default', line: `tiers: ${tiersValue}` },
    { label: 'caps', value: capsValue, tone: 'default', line: `caps: ${capsValue}` },
    { label: 'env', value: envValue, tone: 'default', line: envValue },
    { label: 'agents', value: agentsValue, tone: 'default', line: agentsValue },
    { label: 'cue', value: config.cue, tone: 'default', line: `cue: ${config.cue}` },
  ];
}

/** Structured run summary (state word, counts, progress bar, degradations, result branch). */
export function formatRunSidebar(run: RunState): RunSidebar {
  const records = Object.values(run.nodes);
  const total = records.length;
  const count = (state: string): number =>
    records.filter((record) => record.state.state === state).length;
  const done = count('done');
  const working = count('running') + count('verifying');
  const state: RunStateWord = run.finished ? 'finished' : run.stopped ? 'stopped' : 'active';
  return {
    runId: run.runId,
    state,
    done,
    total,
    working,
    progress: total > 0 ? Math.min(1, done / total) : 0,
    bar: progressBar(done, total),
    degradations: [...run.degradations],
    ...(run.resultBranch !== undefined ? { resultBranch: run.resultBranch } : {}),
  };
}

/** Run rows for the TUI RUN section, derived from the structured summary. */
export function formatRunSidebarRows(run: RunState): SidebarRow[] {
  const summary = formatRunSidebar(run);
  const rows: SidebarRow[] = [
    {
      label: 'run',
      value: `${summary.runId} ${summary.state}`,
      tone: 'default',
      line: `run ${summary.runId} ${summary.state}`,
    },
    {
      label: 'progress',
      value: summary.bar,
      tone: summary.state === 'active' ? 'success' : summary.state === 'stopped' ? 'error' : 'muted',
      line: `${summary.done}/${summary.total} done` + (summary.working > 0 ? ` · ${summary.working} working` : ''),
    },
  ];
  if (summary.degradations.length > 0) {
    const value = summary.degradations.join(', ');
    rows.push({ label: 'degraded', value, tone: 'warning', line: `degraded: ${value}` });
  }
  if (summary.resultBranch !== undefined) {
    rows.push({ label: 'result', value: summary.resultBranch, tone: 'accent', line: `result: ${summary.resultBranch}` });
  }
  return rows;
}

/** Compact config block lines for plain-text contexts (legacy rendering). */
export function formatConfigSidebarLines(config: GuildhallConfig): string[] {
  return ['Guildhall', ...formatConfigSidebarRows(config).map((row) => row.line)];
}

/** Compact run block lines for plain-text contexts (legacy rendering). */
export function formatRunSidebarLines(run: RunState): string[] {
  return formatRunSidebarRows(run).map((row) => row.line);
}
