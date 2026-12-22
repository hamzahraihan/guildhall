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

/**
 * Model id as shown in the narrow sidebar: the provider prefix is noise at
 * sidebar width, so `opencode/muse-ember-1.1-free` reads `muse-ember-1.1-free`.
 * Only the first segment (the provider) is stripped; ids without a slash are
 * returned unchanged.
 */
export function shortModelName(model: string): string {
  const slash = model.indexOf('/');
  return slash >= 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
}

function tierBit(config: GuildhallConfig, tier: Tier): string {
  const models = config.tiers[tier].models;
  if (models.length === 0) return `${tier} -`;
  const first = shortModelName(models[0]!);
  return models.length > 1 ? `${tier} ${first} +${models.length - 1}` : `${tier} ${first}`;
}

/**
 * Structured config rows for the sidebar widget (tiers, caps, integrations, cue).
 *
 * Values are shortened at the source so the default configuration fits the
 * ~34-cell sidebar on one line (label 6 + gap 1 leaves ~27 cells): tiers
 * with no chain model are hidden (`default` when none are configured), and
 * pairs sharing one state share the suffix (`sandbox · workspace auto`).
 * Longer configured values wrap in the TUI rather than ellipsizing
 * mid-phrase. Agent on/off state lives in the interactive AGENTS section,
 * so the config rows carry no agents row. When a preset is active the
 * block leads with a `preset` row naming it; with none selected the rows
 * are exactly as before presets existed.
 */
export function formatConfigSidebarRows(config: GuildhallConfig): SidebarRow[] {
  const caps = config.caps;
  const capsValue =
    `${caps.maxNodes} nodes · ${caps.maxAttempts} attempts` +
    (caps.maxTokens !== undefined ? ` · ${caps.maxTokens} tok` : '');
  const configuredTiers = TIER_ORDER.filter((tier) => config.tiers[tier].models.length > 0);
  const tiersValue =
    configuredTiers.length === 0
      ? 'default'
      : configuredTiers.map((tier) => tierBit(config, tier)).join(' · ');
  const { sandbox, workspace } = config.integrations;
  const envValue =
    sandbox === workspace
      ? `sandbox · workspace ${sandbox}`
      : `sandbox ${sandbox} · workspace ${workspace}`;
  const rows: SidebarRow[] = [
    { label: 'tiers', value: tiersValue, tone: 'default', line: `tiers: ${tiersValue}` },
    { label: 'caps', value: capsValue, tone: 'default', line: `caps: ${capsValue}` },
    { label: 'env', value: envValue, tone: 'default', line: envValue },
    { label: 'cue', value: config.cue, tone: 'default', line: `cue: ${config.cue}` },
  ];
  if (config.preset !== undefined) {
    rows.unshift({
      label: 'preset',
      value: config.preset,
      tone: 'accent',
      line: `preset: ${config.preset}`,
    });
  }
  return rows;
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
    rows.push({ label: 'result', value: summary.resultBranch, tone: 'muted', line: `result: ${summary.resultBranch}` });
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

// --- Agent sessions (TUI AGENTS section) ---

/**
 * The structural slice of a host session the sidebar reads. Mirrors the
 * installed `SessionInfo` (id, agent?, parentID?, title?, time{created,
 * updated}) but stays structural so core never imports host types: the
 * adapter narrows whatever the host hands it into this shape.
 */
export interface SidebarSessionLike {
  readonly id: string;
  readonly agent?: string;
  readonly parentID?: string;
  readonly title?: string;
  /** Host `SessionInfo.model` (`ModelRef`): the model the session ran on. */
  readonly model?: SidebarModelRefLike | string;
  readonly time?: {
    readonly created?: number;
    readonly updated?: number;
  };
}

/** Structural slice of a host `ModelRef` (`{ id, providerID, variant? }`). */
export interface SidebarModelRefLike {
  readonly id?: string;
  readonly providerID?: string;
  /** Variant the session ran on (host `ModelRef.variant`, e.g. `high`). */
  readonly variant?: string;
}

/**
 * Short model label for one session, for the agent row's right column:
 * the host model's id without its provider prefix (`muse-ember-1.1-free`),
 * with the host variant kept as its canonical `#suffix`
 * (`subq-savant-1.4-free#high`) unless the id already carries one.
 * Undefined when the host gave the session no model - the row then shows
 * no model rather than a fabricated one.
 */
export function sessionModelLabel(session: SidebarSessionLike): string | undefined {
  const model = session.model;
  if (typeof model === 'string') {
    return model.length > 0 ? shortModelName(model) : undefined;
  }
  if (model !== undefined && typeof model.id === 'string' && model.id.length > 0) {
    const short = shortModelName(model.id);
    const variant = model.variant;
    return typeof variant === 'string' && variant.length > 0 && !short.includes('#')
      ? `${short}#${variant}`
      : short;
  }
  return undefined;
}

/**
 * Model label from the newest session (groups are sorted newest-first) that
 * carries one; sessions without a host model are skipped, never guessed.
 */
export function latestAgentModelLabel(
  sessions: readonly SidebarSessionLike[],
): string | undefined {
  for (const session of sessions) {
    const label = sessionModelLabel(session);
    if (label !== undefined) return label;
  }
  return undefined;
}

/**
 * Right-column model label for an agent row, by precedence: the newest
 * session's host model (truth of what actually ran), else the configured
 * `agents.<id>.model` pin shortened exactly like a session model
 * (provider prefix stripped, any variant suffix kept), else undefined so
 * the column is omitted rather than fabricated.
 */
export function agentRowModelLabel(
  sessions: readonly SidebarSessionLike[],
  pinnedModel: string | undefined,
): string | undefined {
  const sessionLabel = latestAgentModelLabel(sessions);
  if (sessionLabel !== undefined) return sessionLabel;
  return pinnedModel !== undefined && pinnedModel.length > 0
    ? shortModelName(pinnedModel)
    : undefined;
}

/** Guildhall agent ids, in AGENTS-section display order (adapter/agents.ts). */
export const GUILDHALL_AGENT_IDS: readonly string[] = [
  'guildmaster',
  'cartographer',
  'scout',
  'construct',
  'journeyman',
  'artificer',
  'chronicler',
  'arbiter',
];

/**
 * AGENTS-section ids to display: the built-ins in their fixed order, then
 * config-defined custom agents in config order. Blank ids (empty or
 * whitespace-only), repeats, and ids shadowing a built-in are skipped;
 * surviving custom ids are trimmed. Accepts the custom ids as a list
 * (`Object.keys(config.customAgents)`) or, defensively, as the
 * definitions record itself.
 */
export function sidebarAgentIds(
  customIds: readonly string[] | Readonly<Record<string, unknown>> = [],
): string[] {
  const customList: readonly string[] = Array.isArray(customIds)
    ? customIds
    : Object.keys(customIds);
  const seen = new Set<string>(GUILDHALL_AGENT_IDS);
  const ids: string[] = [...GUILDHALL_AGENT_IDS];
  for (const raw of customList) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function sessionActivity(session: SidebarSessionLike): number {
  const updated = session.time?.updated;
  if (typeof updated === 'number' && Number.isFinite(updated)) return updated;
  const created = session.time?.created;
  return typeof created === 'number' && Number.isFinite(created) ? created : 0;
}

/**
 * Group sessions by agent id: one entry per id in `agentIds` (insertion order
 * preserved, empty groups included so the TUI renders every agent row), each
 * group sorted newest-first by last activity. Sessions with no agent, or an
 * agent outside `agentIds`, are dropped - the AGENTS section only ever lists
 * Guildhall's own subagents. Agent matching is exact after trimming.
 */
export function groupSessionsByAgent(
  sessions: readonly SidebarSessionLike[],
  agentIds: readonly string[] = GUILDHALL_AGENT_IDS,
): Map<string, SidebarSessionLike[]> {
  const groups = new Map<string, SidebarSessionLike[]>();
  for (const agentId of agentIds) groups.set(agentId, []);
  for (const session of sessions) {
    const agent = session.agent?.trim();
    if (agent === undefined || agent.length === 0) continue;
    groups.get(agent)?.push(session);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => sessionActivity(b) - sessionActivity(a));
  }
  return groups;
}

/**
 * Compact age label for a session row (`now`, `45s`, `3m`, `2h`, `4d`).
 * Future or invalid timestamps read `now`; a non-positive timestamp (unknown
 * age) reads '' so the row can omit the label entirely.
 */
export function relativeTimeLabel(timestampMs: number, nowMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const elapsed = nowMs - timestampMs;
  if (!Number.isFinite(elapsed) || elapsed < 10_000) return 'now';
  const seconds = Math.floor(elapsed / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Next expanded agent for the AGENTS section: clicking the open agent collapses it; only one stays open. */
export function toggleExpandedAgent(
  current: string | undefined,
  agentId: string,
): string | undefined {
  return current === agentId ? undefined : agentId;
}

// --- Preset picker (TUI preset row expanded into a list) ---

/** Marker prefixed to the active preset row (`▸ `). */
export const PRESET_PICKER_ACTIVE_MARKER = '▸';

/** One row of the preset picker list. */
export interface PresetPickerRow {
  readonly name: string;
  readonly active: boolean;
  /** Description for the preset, present only when the caller supplied a non-empty one. */
  readonly description?: string;
  /** Flat rendering: marker, name, then ` - description` when there is one. */
  readonly line: string;
}

/**
 * Rows for the preset picker, one per name in the given order (the resolved
 * config's sorted preset names). The active name carries the `▸` marker and
 * a description from `descriptions[name]` (empty descriptions are omitted)
 * follows the name. Pure: the TUI expands its preset row into these instead
 * of cycling, and falls back to the existing single row when it does not.
 */
export function formatPresetPickerRows(
  presets: readonly string[],
  active: string | undefined,
  descriptions: Readonly<Record<string, string>> = {},
): PresetPickerRow[] {
  return presets.map((name) => {
    const isActive = name === active;
    const description = descriptions[name];
    const hasDescription = description !== undefined && description.trim().length > 0;
    const marker = isActive ? PRESET_PICKER_ACTIVE_MARKER : ' ';
    return {
      name,
      active: isActive,
      ...(hasDescription ? { description } : {}),
      line: `${marker} ${name}${hasDescription ? ` - ${description}` : ''}`,
    };
  });
}

/** Index of the active preset in the picker list, or -1 when it is absent (or unnamed). */
export function presetPickerIndex(
  presets: readonly string[],
  active: string | undefined,
): number {
  return active === undefined ? -1 : presets.indexOf(active);
}

/**
 * Clamp a picker index into the list: -1 for an empty list, otherwise the
 * truncated index limited to [0, length - 1] (a non-finite index reads 0).
 */
export function clampPresetPickerIndex(presets: readonly string[], index: number): number {
  if (presets.length === 0) return -1;
  if (!Number.isFinite(index)) return 0;
  return Math.min(presets.length - 1, Math.max(0, Math.trunc(index)));
}

/**
 * Move the picker selection by `delta` rows with wraparound, so next
 * (`delta` 1) after the last row lands on the first and previous (`delta`
 * -1) before the first lands on the last. An unset selection (-1) starts
 * at the first row for a forward move and the last for a backward one; an
 * empty list stays -1.
 */
export function movePresetPickerSelection(
  presets: readonly string[],
  index: number,
  delta: number,
): number {
  const length = presets.length;
  if (length === 0) return -1;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  if (index < 0) return step < 0 ? length - 1 : 0;
  const base = clampPresetPickerIndex(presets, index);
  return ((base + step) % length + length) % length;
}

// --- Per-agent model chain view (issue #20 user story 15) ---

/** One ordered fallback entry of an agent's model chain. */
export interface AgentChainEntryLike {
  readonly id: string;
  /** Variant applied to this entry (entry variant wins over the agent/head variant). */
  readonly variant?: string;
  /** Where the entry came from (`agent`, `tier`, `preset`, ...), as a display label. */
  readonly origin?: string;
}

/** One formatted chain row: position, model label and provenance. */
export interface AgentChainRow {
  /** 1-based position among the displayed entries. */
  readonly step: number;
  /** Model id, trimmed, exactly as given (provider prefix kept for debugging). */
  readonly model: string;
  readonly variant?: string;
  readonly origin?: string;
  /** Flat rendering: `1. model#variant (origin)`. */
  readonly line: string;
}

/** Formatted per-agent chain: the agent header line plus one row per entry. */
export interface AgentChainView {
  readonly header: string;
  readonly rows: readonly AgentChainRow[];
}

/** Model label with the entry variant as a `#suffix`, unless the id already carries one. */
function chainModelLabel(id: string, variant: string | undefined): string {
  return variant !== undefined && variant.length > 0 && !id.includes('#')
    ? `${id}#${variant}`
    : id;
}

/**
 * Per-agent chain view: `header` names the agent, and each row carries the
 * ordered fallback entry's model id, its variant as a `#suffix` (never
 * duplicated when the id already has one) and its origin label in
 * parentheses. Entries with a blank id are skipped and the remaining rows
 * renumber from 1; a blank variant or origin is omitted rather than shown.
 */
export function formatAgentChainView(
  agentId: string,
  entries: readonly AgentChainEntryLike[],
): AgentChainView {
  const agent = agentId.trim();
  const rows: AgentChainRow[] = [];
  for (const entry of entries) {
    const model = entry.id.trim();
    if (model.length === 0) continue;
    const variant = entry.variant?.trim();
    const origin = entry.origin?.trim();
    const step = rows.length + 1;
    const label = chainModelLabel(model, variant);
    const line = `${step}. ${label}${origin !== undefined && origin.length > 0 ? ` (${origin})` : ''}`;
    rows.push({
      step,
      model,
      ...(variant !== undefined && variant.length > 0 ? { variant } : {}),
      ...(origin !== undefined && origin.length > 0 ? { origin } : {}),
      line,
    });
  }
  return { header: agent.length > 0 ? `${agent} model chain` : 'model chain', rows };
}
