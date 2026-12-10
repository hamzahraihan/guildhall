/**
 * Sidebar line formatting for the TUI widget (src/adapter/tui.tsx).
 *
 * Pure formatting over the resolved GuildhallConfig and a folded RunState:
 * no I/O, no clock. The adapter gathers config + ledger state and renders
 * these lines into the host's `sidebar.content` slot.
 */
import type { GuildhallConfig } from './config.ts';
import type { Tier } from './types.ts';
import type { RunState } from './types.ts';

const TIER_ORDER: readonly Tier[] = ['fast', 'standard', 'deep'];

function tierBit(config: GuildhallConfig, tier: Tier): string {
  const models = config.tiers[tier].models;
  if (models.length === 0) return `${tier} -`;
  const first = models[0]!;
  return models.length > 1 ? `${tier} ${first} +${models.length - 1}` : `${tier} ${first}`;
}

function onOff(value: boolean): string {
  return value ? 'on' : 'off';
}

/** Compact config block lines for the sidebar widget. */
export function formatConfigSidebarLines(config: GuildhallConfig): string[] {
  const caps = config.caps;
  const capsLine =
    `caps: ${caps.maxNodes} nodes · ${caps.maxAttempts} attempts` +
    (caps.maxTokens !== undefined ? ` · ${caps.maxTokens} tok` : '');
  return [
    'Guildhall',
    `tiers: ${TIER_ORDER.map((tier) => tierBit(config, tier)).join(' · ')}`,
    capsLine,
    `sandbox ${config.integrations.sandbox} · workspace ${config.integrations.workspace}`,
    `arbiter ${onOff(config.agents.arbiter)} · cartographer ${onOff(config.agents.cartographer)} · cue ${config.cue}`,
  ];
}

/** Compact run block lines for the sidebar widget. */
export function formatRunSidebarLines(run: RunState): string[] {
  const records = Object.values(run.nodes);
  const total = records.length;
  const count = (state: string): number =>
    records.filter((record) => record.state.state === state).length;
  const done = count('done');
  const running = count('running') + count('verifying');
  const head = run.finished
    ? `run ${run.runId} finished`
    : run.stopped
      ? `run ${run.runId} stopped`
      : `run ${run.runId} active`;
  const progress = `${done}/${total} done` + (running > 0 ? ` · ${running} working` : '');
  const lines = [`${head} · ${progress}`];
  if (run.degradations.length > 0) {
    lines.push(`degraded: ${run.degradations.join(', ')}`);
  }
  if (run.resultBranch !== undefined) {
    lines.push(`result: ${run.resultBranch}`);
  }
  return lines;
}
