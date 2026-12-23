/**
 * TUI sidebar widget (issue #15), styled on oh-my-opencode-slim's sidebar:
 * a separate TUI entry (`./tui` export) that claims the host's
 * `sidebar.content` slot and renders a Guildhall panel - a
 * collapsible header with an accent title chip and the plugin version, a
 * Run label/value row (plus degraded/result rows when present), one compact
 * clickable row per Guildhall agent (built-ins plus config-defined custom
 * agents, expanding a row lists that agent's
 * sessions in the current session family; clicking a session opens its
 * subagent view), and the config label/value rows (leading with the
 * active Preset row while a preset is selected). No section headers.
 *
 * Narrow-width rule: the muted label keeps a fixed width and never
 * truncates. Config values are shortened in core so the default panel fits
 * one line per row; longer configured values wrap (`wrapMode: 'word'`)
 * instead of ellipsizing mid-phrase. Only the run row's tail (after the
 * state word) still truncates.
 *
 * Data is gathered from disk on a 2 s poll, but the heavy collection
 * (config load, ledger fold, full session list/statuses) is gated by a
 * cheap fingerprint of the config files, the runs dir and the newest run
 * dir it selects, and paused while the panel is collapsed - see
 * `sidebarPollFingerprint`. The host re-renders
 * the slot reactively off the signal. A malformed config degrades to an
 * error row instead of throwing into the TUI.
 *
 * Theme: `Plugin.Context.theme` is a host-provided ResolvedTheme. Colors
 * are derived exactly as slim derives them (`hue.interactive[200]` accent,
 * `text.base ?? text.default`, feedback groups) and passed through
 * unfiltered - the host hands back non-string
 * color values (RGBA instances) that opentui accepts directly, so only
 * null/undefined are rejected. Unreadable roles stay undefined and the
 * host's default rendering applies.
 */
import type { ColorInput, KeyEvent } from '@opentui/core';
import * as opentuiSolid from '@opentui/solid';
import { Plugin } from '@opencode/plugin/tui';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { For, createSignal } from 'solid-js';
import { ConfigError, type GuildhallConfig } from '../core/config.ts';
import { LedgerStore } from '../core/ledger/store.ts';
import {
  GUILDHALL_AGENT_IDS,
  formatConfigSidebarRows,
  formatRunSidebar,
  groupSessionsByAgent,
  sidebarAgentIds,
  agentRowModelLabel,
  clampPresetPickerIndex,
  formatPresetPickerRows,
  movePresetPickerSelection,
  presetPickerIndex,
  relativeTimeLabel,
  toggleExpandedAgent,
  type RunSidebar,
  type SidebarModelRefLike,
  type SidebarRow,
  type SidebarSessionLike,
  type SidebarTone,
} from '../core/sidebar.ts';
import { writeAgentToggle, type AgentToggleId } from './agentState.ts';
import { writePreset } from './commands.ts';
import { loadGuildhallConfig } from './config.ts';

export interface CollectSidebarOptions {
  readonly workspaceRoot: string;
  readonly homeDir?: string;
}

/**
 * Optional seams for `setupSidebar`. `pollFingerprint` replaces the poll's
 * fingerprint computation (defaults to `sidebarPollFingerprint` over the
 * widget's workspace); tests inject a counting/hooking wrapper to prove the
 * poll computes it exactly once per tick. Omitting it preserves production
 * behavior exactly.
 */
export interface SetupSidebarOptions {
  readonly pollFingerprint?: () => string | undefined;
  /** Home directory for the global config reads/writes. Defaults to `os.homedir()`. */
  readonly homeDir?: string;
}

export type SidebarConfigData =
  | { readonly kind: 'ready'; readonly rows: readonly SidebarRow[] }
  | { readonly kind: 'error'; readonly message: string };

export type SidebarRunData =
  | { readonly kind: 'none' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'run'; readonly run: RunSidebar };

/** Structured sidebar payload the TUI renders (run section, then config). */
export interface SidebarData {
  readonly config: SidebarConfigData;
  readonly run: SidebarRunData;
  /**
   * Enabled state per toggleable agent, from the same resolved config the
   * rows above were formatted from (guildmaster/scout/construct/journeyman/
   * artificer/chronicler/arbiter/cartographer all default on;
   * those defaults again when the config failed to load).
   */
  readonly agents: Readonly<Record<string, boolean>>;
  /**
   * Configured `agents.<id>.model` pins from the same resolved config
   * (empty when the config failed to load). Fallback for the agent-row
   * model column behind the newest session's host model.
   */
  readonly agentModels: Readonly<Record<string, string>>;
  /**
   * Config-defined custom agent ids, in config order (built-in shadows,
   * blanks and repeats already removed via `sidebarAgentIds`). The AGENTS
   * section displays these after the built-ins, with enabled state in
   * `agents` and any definition model pin folded into `agentModels`, so
   * customs render/group/toggle exactly like built-ins. Empty when the
   * config defines none or failed to load.
   */
  readonly customAgentIds: readonly string[];
  /**
   * Defined preset names from the same resolved config, sorted (always
   * includes the built-in `default`). Empty when the config failed to load.
   * The clickable preset row cycles through these.
   */
  readonly presets: readonly string[];
  /** Active preset name, when one is selected (absent otherwise). */
  readonly preset?: string;
}

/**
 * Change-gate for the 2s poll: true when two payloads render identically.
 * `SidebarData` is plain JSON-able data from deterministic constructors
 * (fixed key order, no functions/class instances), so JSON equality is the
 * comparison. Without this gate every poll tick installed a fresh object,
 * which solid always notifies on, repainting the sidebar every 2s even
 * when nothing changed (the terminal flashing bug).
 */
export function sameSidebarData(a: SidebarData, b: SidebarData): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function sidebarAgentEnabled(config: GuildhallConfig | undefined): Record<string, boolean> {
  const enabled: Record<string, boolean> = {
    guildmaster: config?.agents.guildmaster ?? true,
    cartographer: config?.agents.cartographer ?? true,
    scout: config?.agents.scout ?? true,
    construct: config?.agents.construct ?? true,
    journeyman: config?.agents.journeyman ?? true,
    artificer: config?.agents.artificer ?? true,
    chronicler: config?.agents.chronicler ?? true,
    arbiter: config?.agents.arbiter ?? true,
  };
  // Customs carry their definition's resolved `enabled` (default true) in
  // the same map, so a disabled custom renders muted/off like a built-in.
  if (config !== undefined) {
    const customs = sidebarCustomDefinitions(config);
    for (const id of sidebarCustomAgentIds(customs)) {
      enabled[id] = customs.get(id)?.enabled ?? true;
    }
  }
  return enabled;
}

/** Custom definitions keyed by trimmed id (first wins), for display lookups. */
function sidebarCustomDefinitions(
  config: GuildhallConfig,
): Map<string, GuildhallConfig['customAgents'][string]> {
  const definitions = config.customAgents ?? {};
  const byTrimmedId = new Map<string, GuildhallConfig['customAgents'][string]>();
  for (const [id, definition] of Object.entries(definitions)) {
    const trimmed = id.trim();
    if (trimmed.length > 0 && !byTrimmedId.has(trimmed)) byTrimmedId.set(trimmed, definition);
  }
  return byTrimmedId;
}

/** Displayable custom ids of a config (trimmed, deduped, no built-in shadows). */
function sidebarCustomAgentIds(
  customs: ReadonlyMap<string, GuildhallConfig['customAgents'][string]>,
): string[] {
  return sidebarAgentIds([...customs.keys()]).slice(GUILDHALL_AGENT_IDS.length);
}

/**
 * Metadata-only probe of one run dir under the runs root: exactly the inputs
 * the newest-run selection needs (ledger presence, finished flag, directory
 * mtime), from one name listing plus, only for a ledger-bearing dir, one
 * directory stat. A non-ledger dir needs no mtime (it cannot win selection),
 * and file stats of a non-selected dir are deliberately NOT part of the
 * probe, so an append or an archive segment inside an older run dir cannot
 * move the poll fingerprint.
 */
interface RunDirProbe {
  readonly name: string;
  readonly dir: string;
  /** Directory mtime, or null when the dir holds no ledger yet. */
  readonly mtimeMs: number | null;
  readonly hasLedger: boolean;
  /** `summary.json` exists (the finished flag). */
  readonly finished: boolean;
}

/** Probe one entry of the runs dir, or undefined when it is not a run dir. */
function probeRunDir(runsDir: string, entry: string): RunDirProbe | undefined {
  const dir = join(runsDir, entry);
  let names: string[];
  try {
    // A plain file throws ENOTDIR here, so this doubles as the isDirectory
    // check without a stat of every entry.
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const hasLedger = names.includes('events.jsonl') || names.includes('snapshot.json');
  let mtimeMs: number | null = null;
  if (hasLedger) {
    try {
      mtimeMs = statSync(dir).mtimeMs;
    } catch {
      // Raced deletion between listing and stat: like the old probe, the
      // dir simply contributes no selection input this tick.
      return undefined;
    }
  }
  return { name: entry, dir, mtimeMs, hasLedger, finished: names.includes('summary.json') };
}

/**
 * Metadata-only listing of the run dirs under `runsDir`, in name order: the
 * fingerprint must not move just because the filesystem reorders entries, and
 * name order keeps the equal-mtime tie-break deterministic across polls.
 */
function probeRunDirs(runsDir: string): RunDirProbe[] {
  const probes: RunDirProbe[] = [];
  for (const entry of readdirSync(runsDir).sort()) {
    const probe = probeRunDir(runsDir, entry);
    if (probe !== undefined) probes.push(probe);
  }
  return probes;
}

/**
 * Newest ledger-bearing probe: unfinished before finished, then newest
 * directory mtime. Ties keep name order, matching the stable sort this
 * replaces.
 */
function newestRunProbe(probes: readonly RunDirProbe[]): RunDirProbe | undefined {
  let newest: RunDirProbe | undefined;
  for (const probe of probes) {
    if (!probe.hasLedger) continue;
    if (newest === undefined) {
      newest = probe;
      continue;
    }
    if (probe.finished !== newest.finished) {
      if (!probe.finished) newest = probe;
      continue;
    }
    // Only ledger-bearing probes reach here, and those always carry a statted
    // mtime (see `probeRunDir`); the null case is unreachable defensively.
    const probeMtime = probe.mtimeMs ?? Number.NEGATIVE_INFINITY;
    const newestMtime = newest.mtimeMs ?? Number.NEGATIVE_INFINITY;
    if (probeMtime > newestMtime) newest = probe;
  }
  return newest;
}

/** Newest run directory under `runsDir` (unfinished first), or undefined. */
function newestRunDir(runsDir: string): string | undefined {
  if (!existsSync(runsDir)) return undefined;
  return newestRunProbe(probeRunDirs(runsDir))?.dir;
}

/** Runs directory for a resolved config (the fallback when it failed to load). */
function sidebarRunsDir(workspaceRoot: string, config: GuildhallConfig | undefined): string {
  return config !== undefined
    ? isAbsolute(config.paths.runsDir)
      ? config.paths.runsDir
      : join(workspaceRoot, config.paths.runsDir)
    : join(workspaceRoot, '.guild', 'runs');
}

/** `[mtimeMs, size]` for a file, or null when it cannot be statted. */
function fileStatFingerprint(path: string): readonly [number, number] | null {
  try {
    const stat = statSync(path);
    return [stat.mtimeMs, stat.size];
  } catch {
    return null;
  }
}

/**
 * Cheap fingerprint of everything the heavy sidebar collection reads: the two
 * candidate config files (mtime+size), the runs dir mtime, every run dir's
 * name, ledger presence and finished flag (the newest-run selection inputs,
 * from one `readdirSync` per dir plus one `statSync` only for ledger-bearing
 * dirs), and, for the selected newest run dir only, the mtime+size of
 * `events.jsonl`, `snapshot.json` and `summary.json` and its archive segment
 * names/stats. Statting/listings only - no file is read, parsed or folded, and
 * no new ledger-store API is needed.
 *
 * Soundness: anything that can move the folded payload - newest-run
 * selection, the selected dir's ledger/summary/archive, runs-dir membership,
 * a config file - changes the fingerprint, while an append or an archive
 * segment inside an older, non-selected run dir does not (an append leaves
 * that directory's mtime alone, a new archive segment lands in its `archive/`
 * child, and the fold never reads that dir).
 *
 * Returns undefined when there is no run ledger to fold (no runs dir, or
 * no dir holding a ledger file): folding then costs nothing and the host
 * session list is the only freshness signal, so the poll must not gate on
 * it. Never throws; any failure degrades to undefined (collect heavily).
 */
export function sidebarPollFingerprint(options: CollectSidebarOptions): string | undefined {
  try {
    let config: GuildhallConfig | undefined;
    try {
      config = loadGuildhallConfig({
        workspaceRoot: options.workspaceRoot,
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      }).config;
    } catch {
      config = undefined;
    }
    const runsDir = sidebarRunsDir(options.workspaceRoot, config);
    let runsDirMtimeMs: number;
    try {
      runsDirMtimeMs = statSync(runsDir).mtimeMs;
    } catch {
      return undefined;
    }
    const home = options.homeDir ?? homedir();
    const configStats = [
      fileStatFingerprint(join(home, '.config', 'opencode', 'guildhall.jsonc')),
      fileStatFingerprint(join(options.workspaceRoot, '.opencode', 'guildhall.jsonc')),
    ];
    const entries = probeRunDirs(runsDir);
    const selected = newestRunProbe(entries);
    if (selected === undefined) return undefined;
    const archiveDir = join(selected.dir, 'archive');
    let archive: unknown[] = [];
    try {
      archive = readdirSync(archiveDir)
        .sort()
        .map((name) => [name, fileStatFingerprint(join(archiveDir, name))]);
    } catch {
      archive = [];
    }
    return JSON.stringify([
      configStats,
      runsDirMtimeMs,
      entries.map((entry) => [entry.name, entry.mtimeMs, entry.hasLedger, entry.finished]),
      [
        selected.name,
        fileStatFingerprint(join(selected.dir, 'events.jsonl')),
        fileStatFingerprint(join(selected.dir, 'snapshot.json')),
        fileStatFingerprint(join(selected.dir, 'summary.json')),
        archive,
      ],
    ]);
  } catch {
    return undefined;
  }
}

/** Gather the structured sidebar payload from disk. Never throws. */
export function collectSidebarData(options: CollectSidebarOptions): SidebarData {
  const { workspaceRoot } = options;
  let config: GuildhallConfig | undefined;
  let configData: SidebarConfigData;
  try {
    config = loadGuildhallConfig({
      workspaceRoot,
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    }).config;
    configData = { kind: 'ready', rows: formatConfigSidebarRows(config) };
  } catch (error) {
    const detail =
      error instanceof ConfigError
        ? (error.issues[0] ?? 'invalid config')
        : error instanceof Error
          ? error.message
          : String(error);
    configData = { kind: 'error', message: detail };
  }

  const runsDir = sidebarRunsDir(workspaceRoot, config);
  const agents = sidebarAgentEnabled(config);
  const customs: Map<string, GuildhallConfig['customAgents'][string]> =
    config !== undefined ? sidebarCustomDefinitions(config) : new Map();
  const customAgentIds = sidebarCustomAgentIds(customs);
  // Right-column model fallback: built-in pins, then each custom
  // definition's `model` pin, folded into the same map the rows read, so
  // precedence stays newest session model > pin > nothing.
  const agentModels: Record<string, string> = { ...(config?.agentModels ?? {}) };
  for (const id of customAgentIds) {
    const pin = customs.get(id)?.model;
    if (pin !== undefined && pin.length > 0) agentModels[id] = pin;
  }
  // Preset cycle inputs for the clickable preset row, from the same
  // resolved config as the rows above (empty/absent when it failed to load).
  const presets = config?.presets ?? [];
  const presetMeta = config?.preset !== undefined ? { preset: config.preset } : {};
  const runDir = newestRunDir(runsDir);
  if (runDir === undefined) {
    return {
      config: configData,
      run: { kind: 'none' },
      agents,
      agentModels,
      customAgentIds,
      presets,
      ...presetMeta,
    };
  }
  try {
    const run = LedgerStore.open({ dir: runDir, runId: basename(runDir) }).fold();
    if (Object.keys(run.nodes).length === 0) {
      return {
        config: configData,
        run: { kind: 'none' },
        agents,
        agentModels,
        customAgentIds,
        presets,
        ...presetMeta,
      };
    }
    return {
      config: configData,
      run: { kind: 'run', run: formatRunSidebar(run) },
      agents,
      agentModels,
      customAgentIds,
      presets,
      ...presetMeta,
    };
  } catch {
    return {
      config: configData,
      run: { kind: 'unreadable' },
      agents,
      agentModels,
      customAgentIds,
      presets,
      ...presetMeta,
    };
  }
}

/**
 * Gather the sidebar block lines from disk (legacy flat rendering, config
 * first). Never throws.
 */
export function collectSidebarLines(options: CollectSidebarOptions): string[] {
  const data = collectSidebarData(options);
  const lines: string[] = ['Guildhall'];
  if (data.config.kind === 'ready') {
    lines.push(...data.config.rows.map((row) => row.line));
  } else {
    lines.push(`config error: ${data.config.message}`);
  }
  if (data.run.kind === 'none') {
    lines.push('no active run');
  } else if (data.run.kind === 'unreadable') {
    lines.push('run state unreadable');
  } else {
    lines.push(...runSidebarLines(data.run.run));
  }
  return lines;
}

/** Legacy flat run lines from the structured summary (via a minimal RunState shim). */
function runSidebarLines(run: RunSidebar): string[] {
  // formatRunSidebarLines derives from RunState; rebuild the same lines from
  // the summary fields so the structured shape stays the single source.
  const lines = [
    `run ${run.runId} ${run.state}`,
    `${run.done}/${run.total} done` + (run.working > 0 ? ` · ${run.working} working` : ''),
  ];
  if (run.degradations.length > 0) lines.push(`degraded: ${run.degradations.join(', ')}`);
  if (run.resultBranch !== undefined) lines.push(`result: ${run.resultBranch}`);
  return lines;
}

/** Plugin version from the nearest package.json, or undefined when unreadable. */
export function readPackageVersion(): string | undefined {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(join(here, '..', '..', 'package.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      typeof parsed.version === 'string' &&
      parsed.version.length > 0
    ) {
      return parsed.version;
    }
  } catch {
    // Version is decorative; omit it rather than fail the widget.
  }
  return undefined;
}

// --- Theme palette (derived exactly as slim's v2ThemeView derives it) ---

/**
 * A host theme color, passed straight through to opentui. The host may hand
 * back a hex string or an RGBA instance/value; both are valid `ColorInput`s,
 * so values are never filtered down to strings.
 */
export type SidebarColor = ColorInput;

export interface SidebarPalette {
  readonly accent?: SidebarColor;
  readonly background?: SidebarColor;
  readonly text?: SidebarColor;
  readonly textMuted?: SidebarColor;
  readonly success?: SidebarColor;
  readonly warning?: SidebarColor;
  readonly error?: SidebarColor;
  readonly info?: SidebarColor;
  /** Interactive-row hover paint (see `resolveHoverColor`); absent = no paint. */
  readonly hover?: SidebarColor;
  /** Readable foreground on the accent chip (see `getContrastForeground`). */
  readonly onAccent?: SidebarColor;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** Walk a dotted path (`text.feedback.success.base`, `hue.interactive.200`). */
function dig(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const segment of path.split('.')) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isInteger(index) ? current[index] : undefined;
    } else if (isRecord(current)) {
      current = current[segment];
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}

/** First value that is neither null nor undefined (slim's `??` chains). */
function firstDefined(...values: readonly unknown[]): unknown {
  for (const value of values) {
    if (value !== null && value !== undefined) return value;
  }
  return undefined;
}

function asSidebarColor(value: unknown): SidebarColor | undefined {
  return value === null || value === undefined ? undefined : (value as SidebarColor);
}

interface ParsedColor {
  /** 0-1 float channels. */
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** 0-1 alpha; 1 when the value carries none. */
  readonly a: number;
}

/**
 * Parse a hex/rgb()/RGBA-ish host color into normalized 0-1 channels (alpha
 * defaulting to 1); undefined when the value is not safely parseable. RGBA
 * instances expose numeric r/g/b (and optional a) getters - channels are
 * 0-1 floats or 0-255 ints, told apart by magnitude, as before.
 */
function parseColorComponents(value: unknown): ParsedColor | undefined {
  try {
    let r: number | undefined;
    let g: number | undefined;
    let b: number | undefined;
    let a = 1;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      const hex8 = /^#([0-9a-fA-F]{8})$/.exec(trimmed);
      const hex6 = hex8 === null ? /^#([0-9a-fA-F]{6})$/.exec(trimmed) : null;
      const hex3 =
        hex8 === null && hex6 === null ? /^#([0-9a-fA-F]{3})$/.exec(trimmed) : null;
      const rgb =
        hex8 === null && hex6 === null && hex3 === null
          ? /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)(?:\s*[,/]\s*([\d.]+)\s*)?\)?$/.exec(
              trimmed,
            )
          : null;
      if (hex8 !== null) {
        r = Number.parseInt(hex8[1]!.slice(0, 2), 16);
        g = Number.parseInt(hex8[1]!.slice(2, 4), 16);
        b = Number.parseInt(hex8[1]!.slice(4, 6), 16);
        a = Number.parseInt(hex8[1]!.slice(6, 8), 16) / 255;
      } else if (hex6 !== null) {
        r = Number.parseInt(hex6[1]!.slice(0, 2), 16);
        g = Number.parseInt(hex6[1]!.slice(2, 4), 16);
        b = Number.parseInt(hex6[1]!.slice(4, 6), 16);
      } else if (hex3 !== null) {
        r = Number.parseInt(hex3[1]![0]!.repeat(2), 16);
        g = Number.parseInt(hex3[1]![1]!.repeat(2), 16);
        b = Number.parseInt(hex3[1]![2]!.repeat(2), 16);
      } else if (rgb !== null) {
        r = Number(rgb[1]);
        g = Number(rgb[2]);
        b = Number(rgb[3]);
        if (rgb[4] !== undefined) {
          const alpha = Number(rgb[4]);
          a = alpha > 1 ? alpha / 255 : alpha;
        }
      }
    } else if (Array.isArray(value) && value.length >= 3) {
      if (value.slice(0, 4).every((cell) => typeof cell === 'number')) {
        [r, g, b] = value as [number, number, number];
        const alphaCell = value[3];
        if (typeof alphaCell === 'number') a = alphaCell > 1 ? alphaCell / 255 : alphaCell;
      }
    } else if (isRecord(value)) {
      if (typeof value['r'] === 'number' && typeof value['g'] === 'number' && typeof value['b'] === 'number') {
        r = value['r'];
        g = value['g'];
        b = value['b'];
        const alphaCell = value['a'];
        if (typeof alphaCell === 'number') a = alphaCell > 1 ? alphaCell / 255 : alphaCell;
      }
    }
    if (r === undefined || g === undefined || b === undefined) return undefined;
    const scale = Math.max(r, g, b) > 1 ? 255 : 1;
    const clamp01 = (channel: number): number => Math.min(1, Math.max(0, channel / scale));
    return { r: clamp01(r), g: clamp01(g), b: clamp01(b), a: Math.min(1, Math.max(0, a)) };
  } catch {
    return undefined;
  }
}

/** Weighted 0-1 luminance of a hex/rgb()/RGBA-ish color; undefined when unparseable. */
function colorLuminance(value: unknown): number | undefined {
  const parsed = parseColorComponents(value);
  return parsed === undefined ? undefined : 0.299 * parsed.r + 0.587 * parsed.g + 0.114 * parsed.b;
}

function channelToHex(channel: number): string {
  const scaled = Math.min(255, Math.max(0, Math.round(channel * 255)));
  return scaled.toString(16).padStart(2, '0');
}

/**
 * Interactive-row hover background, mirroring slim's
 * `resolveHoverBackground`: the theme's own `hover` color when it is usable
 * (parseable with alpha > 0), else the background/text blend
 * (`bg * 0.82 + text * 0.18`, alpha 1, rendered as hex). Unlike slim's
 * `#111111`/`#ffffff` defaults, a blend whose inputs are not both parseable
 * degrades to undefined - no paint - rather than a guessed color. The
 * `hover` value itself passes through unfiltered when usable. Never throws.
 */
function resolveHoverColor(
  rawHover: unknown,
  background: SidebarColor | undefined,
  text: SidebarColor | undefined,
): SidebarColor | undefined {
  try {
    if (rawHover !== null && rawHover !== undefined) {
      const parsedHover = parseColorComponents(rawHover);
      if (parsedHover !== undefined && parsedHover.a > 0) return asSidebarColor(rawHover);
    }
    const bg = background !== undefined ? parseColorComponents(background) : undefined;
    const fg = text !== undefined ? parseColorComponents(text) : undefined;
    if (bg === undefined || fg === undefined) return undefined;
    const blend = (bgChannel: number, fgChannel: number): string =>
      channelToHex(bgChannel * 0.82 + fgChannel * 0.18);
    return `#${blend(bg.r, fg.r)}${blend(bg.g, fg.g)}${blend(bg.b, fg.b)}`;
  } catch {
    return undefined;
  }
}

/**
 * Readable foreground on the accent chip, mirroring slim's
 * `getContrastForeground`: on a light accent prefer a dark theme background,
 * else black; on a dark accent prefer a light theme text, else white. Any
 * color that cannot be parsed falls back to the theme text color.
 */
function getContrastForeground(
  accent: unknown,
  themeText: unknown,
  themeBackground: unknown,
): SidebarColor | undefined {
  const text = asSidebarColor(themeText);
  if (accent === null || accent === undefined) return text;
  const accentLuminance = colorLuminance(accent);
  if (accentLuminance === undefined) return text;
  if (accentLuminance > 0.5) {
    const backgroundLuminance =
      themeBackground === null || themeBackground === undefined
        ? undefined
        : colorLuminance(themeBackground);
    if (backgroundLuminance !== undefined && backgroundLuminance < 0.5) {
      return asSidebarColor(themeBackground);
    }
    return '#000000';
  }
  const textLuminance =
    themeText === null || themeText === undefined ? undefined : colorLuminance(themeText);
  if (textLuminance !== undefined && textLuminance > 0.5) return text;
  return '#ffffff';
}

/**
 * Resolve theme colors exactly as slim's `v2ThemeView` does - the chip
 * background is `theme.accent`, i.e. `hue.interactive[200]` (verified in
 * slim's `renderSidebar`/`v2ThemeView`). Color values pass through
 * unfiltered (the host's `hue.interactive[200]` may be an RGBA value
 * opentui accepts directly - filtering to strings dropped the accent chip
 * entirely); only null/undefined are rejected. Unreadable roles stay
 * undefined so the host default rendering applies. Callers re-resolve on
 * every render (as slim does via `adapter.theme()`), never capture the
 * palette once at setup: a theme applied after setup would otherwise
 * leave the chip showing the pre-theme hue.
 */
export function resolveSidebarPalette(rawTheme: unknown): SidebarPalette {
  const accent = asSidebarColor(dig(rawTheme, 'hue.interactive.200'));
  const background = asSidebarColor(
    firstDefined(dig(rawTheme, 'background.base'), dig(rawTheme, 'background.default')),
  );
  const text = asSidebarColor(
    firstDefined(dig(rawTheme, 'text.base'), dig(rawTheme, 'text.default')),
  );
  const textMuted = asSidebarColor(
    firstDefined(dig(rawTheme, 'text.muted'), dig(rawTheme, 'text.subdued')),
  );
  const success = asSidebarColor(
    firstDefined(dig(rawTheme, 'text.feedback.success.base'), dig(rawTheme, 'success')),
  );
  const warning = asSidebarColor(
    firstDefined(dig(rawTheme, 'text.feedback.warning.base'), dig(rawTheme, 'warning')),
  );
  const error = asSidebarColor(dig(rawTheme, 'text.feedback.error.base'));
  const info = asSidebarColor(dig(rawTheme, 'text.feedback.info.base'));
  const onAccent =
    accent !== undefined ? getContrastForeground(accent, text, background) : undefined;
  const hover = resolveHoverColor(dig(rawTheme, 'hover'), background, text);
  const palette: SidebarPalette = {
    ...(accent !== undefined ? { accent } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(textMuted !== undefined ? { textMuted } : {}),
    ...(success !== undefined ? { success } : {}),
    ...(warning !== undefined ? { warning } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(info !== undefined ? { info } : {}),
    ...(hover !== undefined ? { hover } : {}),
    ...(onAccent !== undefined ? { onAccent } : {}),
  };
  return palette;
}

/**
 * Minimal structural view of the TUI context the widget needs. The `data`
 * and `ui.router`/`ui.tabs` members are optional: on a host without them the
 * AGENTS section degrades to plain rows (no counts, no clicks) instead of
 * throwing. Verified against the installed host types
 * (`@opencode/plugin` tui context: `data.session.list/family/status`,
 * `ui.router.navigate({ type: 'session', sessionID })`).
 */
export interface SidebarContextLike {
  readonly location?: { readonly directory?: string } | undefined;
  /** Host ResolvedTheme (or any shape); colors are probed defensively. */
  readonly theme?: unknown;
  /**
   * Renderer slice the widget probes for interaction capabilities: mouse
   * delivery (`useMouse`) gates the inline preset picker, and the keyboard
   * event source (`keyInput`, structural slice of the host renderer's
   * `on`/`off` handler) gates keyboard navigation of an open picker. Optional
   * because a host may not hand the renderer to plugins; without it the picker
   * degrades to the preset row's original mouse-only/cycle-on-click behavior.
   */
  readonly renderer?: {
    readonly useMouse?: boolean;
    readonly keyInput?: {
      readonly on?: unknown;
      readonly off?: unknown;
    };
  };
  readonly data?: {
    /**
     * Host event stream (structural slice of `Data.on`): subscribed to the
     * model-selection event so a fallback switch refreshes the agent-row
     * model labels at once. Returns an unsubscribe function; optional
     * because a host without it keeps the poll-only behavior.
     */
    readonly on?: (
      type: 'session.model.selected',
      handler: (event: unknown) => void,
    ) => () => void;
    readonly session?: {
      readonly list?: () => readonly unknown[] | unknown;
      readonly family?: (sessionID: string) => readonly string[] | string[];
      readonly status?: (sessionID: string) => string;
    };
  };
  readonly ui: {
    readonly slot: (claim: {
      readonly append: 'sidebar.content';
      readonly render: (input: { readonly sessionID: string }) => unknown;
    }) => () => void;
    readonly router?: {
      readonly navigate?: (destination: {
        readonly type: 'session';
        readonly sessionID: string;
      }) => void;
    };
    readonly toast?: {
      readonly show?: (options: {
        readonly title?: string;
        readonly message: string;
        readonly variant?: 'info' | 'success' | 'warning' | 'error';
      }) => void;
    };
    readonly tabs?: {
      readonly focus?: (sessionID: string) => boolean;
    };
  };
}

/** Agent sessions grouped for the AGENTS section, plus the running set. */
export interface AgentSessionsData {
  /** False when the host exposes no session data; rows render without counts/clicks. */
  readonly available: boolean;
  readonly groups: ReadonlyMap<string, readonly SidebarSessionLike[]>;
  readonly runningIDs: ReadonlySet<string>;
}

function unavailableAgentSessions(displayedIds: readonly string[]): AgentSessionsData {
  return {
    available: false,
    groups: groupSessionsByAgent([], displayedIds),
    runningIDs: new Set<string>(),
  };
}

/**
 * The rendering-relevant fields of one session row, serialized with a
 * fixed field order: identity, the title text (falling back to the id when
 * blank), the host model behind the agent-row right column, and the
 * created/updated timestamps behind the age label and newest-first order.
 * `agent` is captured by the group key and `parentID` is never rendered,
 * so neither belongs in the signature.
 */
function sidebarSessionSignature(session: SidebarSessionLike): string {
  return JSON.stringify([
    session.id,
    session.title ?? '',
    session.model ?? null,
    session.time?.created ?? null,
    session.time?.updated ?? null,
  ]);
}

/**
 * Change-gate for the sessions poll: true when two payloads render
 * identically. Map/Set identity and iteration order must not matter -
 * running ids compare as sets and groups by key - while the order inside
 * each group stays significant (rows render newest-first and the model
 * column takes the newest session carrying a model).
 */
export function sameAgentSessions(a: AgentSessionsData, b: AgentSessionsData): boolean {
  if (a === b) return true;
  if (a.available !== b.available) return false;
  if (a.runningIDs.size !== b.runningIDs.size) return false;
  for (const id of a.runningIDs) {
    if (!b.runningIDs.has(id)) return false;
  }
  if (a.groups.size !== b.groups.size) return false;
  for (const [agentId, groupA] of a.groups) {
    const groupB = b.groups.get(agentId);
    if (groupB === undefined || groupA.length !== groupB.length) return false;
    for (let index = 0; index < groupA.length; index += 1) {
      if (sidebarSessionSignature(groupA[index]!) !== sidebarSessionSignature(groupB[index]!)) {
        return false;
      }
    }
  }
  return true;
}

/** Options form of the displayed-id argument to `collectAgentSessions`. */
export interface CollectAgentSessionsOptions {
  readonly sessionID?: string;
  readonly currentSessionID?: string;
  /** Full displayed list (built-ins + customs, e.g. from `sidebarAgentIds`). */
  readonly agentIds?: readonly string[];
  readonly displayedAgentIds?: readonly string[];
  /** Custom ids only; the full displayed list is derived via `sidebarAgentIds`. */
  readonly customAgentIds?: readonly string[] | Readonly<Record<string, unknown>>;
}

function displayedIdsFromList(list: readonly string[]): string[] {
  // A list naming any built-in is already a displayed list (or a deliberate
  // subset, as in `groupSessionsByAgent` scoping): use it as given, deduped.
  // A customs-only list expands to the full displayed list so customs group
  // alongside built-ins instead of replacing them.
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const id of list) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    seen.add(id);
    deduped.push(id);
  }
  return deduped.some((id) => (GUILDHALL_AGENT_IDS as readonly string[]).includes(id))
    ? deduped
    : sidebarAgentIds(deduped);
}

function parseCollectAgentSessionsArgs(
  first: unknown,
  second: unknown,
): { readonly sessionID: string | undefined; readonly displayedIds: readonly string[] } {
  let sessionID: string | undefined;
  let displayedIds: readonly string[] = GUILDHALL_AGENT_IDS;
  const consider = (value: unknown): void => {
    if (typeof value === 'string') {
      sessionID = value;
    } else if (Array.isArray(value)) {
      displayedIds = displayedIdsFromList(value as string[]);
    } else if (isRecord(value)) {
      const optionSession = value['sessionID'] ?? value['currentSessionID'];
      if (typeof optionSession === 'string') sessionID = optionSession;
      const list =
        value['agentIds'] ??
        value['displayedAgentIds'] ??
        value['displayedIds'] ??
        (value['customAgentIds'] !== undefined
          ? sidebarAgentIds(value['customAgentIds'] as readonly string[])
          : undefined);
      if (Array.isArray(list)) {
        displayedIds = displayedIdsFromList(list as string[]);
      } else if (list !== undefined && isRecord(list)) {
        displayedIds = displayedIdsFromList(Object.keys(list));
      } else if (
        value['agentIds'] === undefined &&
        value['displayedAgentIds'] === undefined &&
        value['displayedIds'] === undefined &&
        value['customAgentIds'] === undefined &&
        typeof optionSession !== 'string'
      ) {
        // A bare definitions record passed as the id list.
        displayedIds = displayedIdsFromList(Object.keys(value));
      }
    }
  };
  consider(first);
  consider(second);
  return { sessionID, displayedIds };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Narrow an unknown host session record to the sidebar's structural shape. */
function toSidebarSession(raw: unknown): SidebarSessionLike | undefined {
  if (!isRecord(raw)) return undefined;
  const id = asString(raw['id']);
  if (id === undefined) return undefined;
  const agent = asString(raw['agent']);
  const parentID = asString(raw['parentID']);
  const title = asString(raw['title']);
  const timeRaw = raw['time'];
  const created =
    isRecord(timeRaw) && typeof timeRaw['created'] === 'number' ? timeRaw['created'] : undefined;
  const updated =
    isRecord(timeRaw) && typeof timeRaw['updated'] === 'number' ? timeRaw['updated'] : undefined;
  // Host `SessionInfo.model` is a ModelRef ({ id, providerID, variant? });
  // a bare string model is accepted defensively.
  const modelRaw = raw['model'];
  let model: SidebarModelRefLike | string | undefined;
  if (typeof modelRaw === 'string' && modelRaw.length > 0) {
    model = modelRaw;
  } else if (isRecord(modelRaw)) {
    const modelId = asString(modelRaw['id']);
    const providerID = asString(modelRaw['providerID']);
    const variant = asString(modelRaw['variant']);
    if (modelId !== undefined || providerID !== undefined) {
      model = {
        ...(modelId !== undefined ? { id: modelId } : {}),
        ...(providerID !== undefined ? { providerID } : {}),
        ...(variant !== undefined ? { variant } : {}),
      };
    }
  }
  return {
    id,
    ...(agent !== undefined ? { agent } : {}),
    ...(parentID !== undefined ? { parentID } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(created !== undefined || updated !== undefined
      ? {
          time: {
            ...(created !== undefined ? { created } : {}),
            ...(updated !== undefined ? { updated } : {}),
          },
        }
      : {}),
  };
}

function familySessionIDs(
  sessionApi: NonNullable<SidebarContextLike['data']>['session'],
  currentSessionID: string | undefined,
): ReadonlySet<string> | undefined {
  if (currentSessionID === undefined || typeof sessionApi?.family !== 'function') return undefined;
  try {
    const family = sessionApi.family(currentSessionID);
    if (!Array.isArray(family)) return undefined;
    const ids = new Set<string>();
    for (const entry of family) {
      const id = asString(entry);
      if (id !== undefined) ids.add(id);
    }
    return ids.size > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Collect this family's Guildhall-agent sessions for the AGENTS section.
 * Scoping: the current session's family when the host can name it, otherwise
 * every listed subagent session (those with a parent). Never throws; a host
 * without session data yields `available: false`.
 *
 * The displayed id list (built-ins plus customs, see `sidebarAgentIds`)
 * may be passed as the third argument alongside the current session id -
 * the long-standing two-argument form groups the built-ins only - or as
 * the second argument, or in an options object. Customs in the list
 * group, count and navigate exactly like built-ins.
 */
export function collectAgentSessions(
  ctx: SidebarContextLike,
  currentSessionID?: string,
  displayedIds?: readonly string[] | CollectAgentSessionsOptions,
): AgentSessionsData;
export function collectAgentSessions(
  ctx: SidebarContextLike,
  displayedIds?: readonly string[] | CollectAgentSessionsOptions,
  currentSessionID?: string,
): AgentSessionsData;
export function collectAgentSessions(
  ctx: SidebarContextLike,
  currentSessionIDOrDisplayedIds?: string | readonly string[] | CollectAgentSessionsOptions,
  displayedIdsOrCurrentSessionID?: string | readonly string[] | CollectAgentSessionsOptions,
): AgentSessionsData {
  let displayedIds: readonly string[] = GUILDHALL_AGENT_IDS;
  let currentSessionID: string | undefined;
  try {
    ({ sessionID: currentSessionID, displayedIds } = parseCollectAgentSessionsArgs(
      currentSessionIDOrDisplayedIds,
      displayedIdsOrCurrentSessionID,
    ));
  } catch {
    // Fall through with the built-in defaults below.
  }
  try {
    const sessionApi = ctx.data?.session;
    if (sessionApi === undefined || typeof sessionApi.list !== 'function') {
      return unavailableAgentSessions(displayedIds);
    }
    const rawList = sessionApi.list();
    if (!Array.isArray(rawList)) return unavailableAgentSessions(displayedIds);
    const sessions: SidebarSessionLike[] = [];
    for (const raw of rawList) {
      const session = toSidebarSession(raw);
      if (session !== undefined) sessions.push(session);
    }
    const familyIDs = familySessionIDs(sessionApi, currentSessionID);
    const scoped =
      familyIDs !== undefined
        ? sessions.filter((session) => familyIDs.has(session.id))
        : sessions.filter((session) => session.parentID !== undefined);
    const groups = groupSessionsByAgent(scoped, displayedIds);
    const runningIDs = new Set<string>();
    if (typeof sessionApi.status === 'function') {
      for (const group of groups.values()) {
        for (const session of group) {
          try {
            if (sessionApi.status(session.id) === 'running') runningIDs.add(session.id);
          } catch {
            // One session's status failing must not blank the whole section.
          }
        }
      }
    }
    return { available: true, groups, runningIDs };
  } catch {
    return unavailableAgentSessions(displayedIds);
  }
}

/**
 * Open a session's subagent view from a session-row click: router navigation
 * first, tab focus as the fallback. Returns false when neither is available
 * (or navigation threw); never throws.
 */
export function openSession(ctx: SidebarContextLike, sessionID: string): boolean {
  if (sessionID.length === 0) return false;
  try {
    const navigate = ctx.ui?.router?.navigate;
    if (typeof navigate === 'function') {
      navigate({ type: 'session', sessionID });
      return true;
    }
  } catch {
    // Fall through to tab focus.
  }
  try {
    const focus = ctx.ui?.tabs?.focus;
    if (typeof focus === 'function') return focus(sessionID);
  } catch {
    // Degrade silently: the row simply does not navigate.
  }
  return false;
}

/** Runtime shape of `@opentui/solid`'s `useKeyboard` hook. */
type SidebarKeyboardHook = (callback: (event: KeyEvent) => void) => void;

/**
 * `useKeyboard` from the installed `@opentui/solid`, or undefined when the
 * host's copy does not export it. Accessed through the module namespace so a
 * missing export stays a runtime absence instead of a module-load failure.
 */
function sidebarKeyboardHook(): SidebarKeyboardHook | undefined {
  const candidate = (opentuiSolid as { readonly useKeyboard?: unknown }).useKeyboard;
  return typeof candidate === 'function' ? (candidate as SidebarKeyboardHook) : undefined;
}

/**
 * True only when the host supports keyboard delivery to this widget: the
 * `@opentui/solid` `useKeyboard` hook is exported and the host renderer
 * exposes a key handler (`keyInput` with `on`/`off`). Structural probe
 * mirroring the `useMouse` guard; any absent slice keeps the existing
 * mouse-only behavior.
 */
function sidebarKeyboardSupported(ctx: SidebarContextLike): boolean {
  if (sidebarKeyboardHook() === undefined) return false;
  const keyInput = ctx.renderer?.keyInput;
  return typeof keyInput?.on === 'function' && typeof keyInput?.off === 'function';
}

const MAX_SESSION_ROWS = 8;

export function setupSidebar(
  ctx: SidebarContextLike,
  options?: SetupSidebarOptions,
): () => void {
  const workspaceRoot = ctx.location?.directory ?? process.cwd();
  const homeDir = options?.homeDir;
  const homeOption = { ...(homeDir !== undefined ? { homeDir } : {}) };
  const pollFingerprint =
    options?.pollFingerprint ??
    ((): string | undefined => sidebarPollFingerprint({ workspaceRoot, ...homeOption }));
  // Re-resolved on every render, mirroring slim's per-render `adapter.theme()`:
  // capturing it once at setup can freeze a pre-theme hue (the pale chip).
  const palette = (): SidebarPalette => {
    try {
      return resolveSidebarPalette(ctx.theme);
    } catch {
      return {};
    }
  };
  const version = readPackageVersion();
  const [data, setData] = createSignal<SidebarData>(
    collectSidebarData({ workspaceRoot, ...homeOption }),
  );
  // Displayed AGENTS ids (built-ins, then customs in config order), read
  // from the polled payload. Invoked at event/poll time and inside JSX
  // accessor children only - never captured into a plain const snapshot.
  const displayedAgentIds = (): string[] => sidebarAgentIds(data().customAgentIds);
  const [open, setOpen] = createSignal(true);
  const [agentSessions, setAgentSessions] = createSignal<AgentSessionsData>(
    collectAgentSessions(ctx, undefined, displayedAgentIds()),
  );
  const [expandedAgent, setExpandedAgent] = createSignal<string | undefined>(undefined);
  // Hover paint key for interactive rows (`agent:<id>` / `session:<id>`),
  // slim's decorated-row hover in signal form: mouse-over sets the row's
  // key, mouse-out clears it only while it still names that row. The
  // header row is deliberately excluded (slim's `paintHover: false`).
  const [hovered, setHovered] = createSignal<string | undefined>(undefined);
  // Latest session the slot rendered for; the poll scopes sessions to its family.
  let currentSessionID: string | undefined;
  // Poll change-gate: a fresh-but-equal payload must not be installed, or
  // solid notifies and the slot repaints every 2s even when nothing changed
  // (terminal flashing). The current signal value is read at poll time -
  // never a captured snapshot - and compared before setting. The one
  // exception is a bounded heartbeat: session age labels derive from
  // `Date.now()` at render, so an unchanged payload still needs a re-set
  // at most once a minute for ages to advance while idle (~30x fewer
  // repaints than the raw 2s poll). Real changes (including the immediate
  // refresh after a State toggle) always pass the gate instantly.
  const HEARTBEAT_MS = 60_000;
  let lastDataSetAt = Date.now();
  let lastSessionsSetAt = Date.now();
  // Adaptive-poll gate state: fingerprint captured BEFORE the last heavy
  // collect (the capture-before-read pattern used by the run cache in
  // tools.ts). While it is unchanged (and the 60s heartbeat has not expired,
  // which bounds staleness for session-only changes and still advances the
  // age labels) the poll skips both the ledger fold and the session
  // collection instead of only skipping the repaint.
  let lastHeavyCollectAt = Date.now();
  let lastPollFingerprint: string | undefined = pollFingerprint();
  const refreshSessions = (): void => {
    try {
      const next = collectAgentSessions(ctx, currentSessionID, displayedAgentIds());
      const now = Date.now();
      if (!sameAgentSessions(agentSessions(), next) || now - lastSessionsSetAt > HEARTBEAT_MS) {
        setAgentSessions(next);
        lastSessionsSetAt = now;
      }
    } catch {
      // collectAgentSessions never throws by contract; stay silent regardless.
    }
  };
  const refresh = (force = false): void => {
    // Collapsed panels are hidden: pause the heavy collection entirely
    // (the 2s timer still fires but returns immediately, no fs or host
    // session calls). Expanding forces a refresh - see the header handler
    // - so the panel shows current state immediately on expand.
    if (!force && !open()) return;
    const fingerprintBefore = pollFingerprint();
    if (
      !force &&
      fingerprintBefore !== undefined &&
      fingerprintBefore === lastPollFingerprint &&
      Date.now() - lastHeavyCollectAt <= HEARTBEAT_MS
    ) {
      return;
    }
    try {
      const next = collectSidebarData({ workspaceRoot, ...homeOption });
      const now = Date.now();
      if (!sameSidebarData(data(), next) || now - lastDataSetAt > HEARTBEAT_MS) {
        setData(next);
        lastDataSetAt = now;
      }
    } catch {
      // collectSidebarData never throws by contract; stay silent regardless.
    }
    refreshSessions();
    lastHeavyCollectAt = Date.now();
    // Store the before-value as-is (computed exactly once per tick): a
    // change landing during the collect then differs on the next tick and
    // recollects - self-healing, the same soundness argument as the
    // fingerprint-before-read keying of the run cache in tools.ts.
    lastPollFingerprint = fingerprintBefore;
  };
  // A model selection (including a fallback switch) changes the agent-row
  // model label immediately instead of waiting for the next fingerprint
  // change or the 60s heartbeat. Collapsed panels stay paused, like the poll
  // (expanding forces a refresh anyway). Best-effort: a host without the
  // event stream, or a throwing subscribe, keeps the poll-only behavior.
  let offModelSelected: (() => void) | undefined;
  try {
    offModelSelected = ctx.data?.on?.('session.model.selected', () => {
      if (open()) refreshSessions();
    });
  } catch {
    // Event subscription is optional; the heartbeat still refreshes.
  }
  const timer = setInterval(refresh, 2000);

  const fgFor = (tone: SidebarTone): SidebarColor | undefined => {
    const current = palette();
    switch (tone) {
      case 'muted':
        return current.textMuted;
      case 'success':
        return current.success;
      case 'warning':
        return current.warning;
      case 'error':
        return current.error;
      case 'accent':
        return current.accent;
      case 'info':
        return current.info ?? current.textMuted;
      default:
        return current.text;
    }
  };
  const fgProp = (tone: SidebarTone): { fg: SidebarColor } | Record<string, never> => {
    const fg = fgFor(tone);
    return fg !== undefined ? { fg } : {};
  };
  const fgColor = (color: SidebarColor | undefined): { fg: SidebarColor } | Record<string, never> =>
    color !== undefined ? { fg: color } : {};

  // Slim's `shouldActivateRow` button guard (its selection guard needs a
  // renderer selection API this widget does not hold): activate only on a
  // primary-button release - an event with no button, or button 0. Right
  // and middle clicks do nothing.
  const isPrimaryActivation = (event: unknown): boolean => {
    const button = isRecord(event) ? event['button'] : undefined;
    return button === undefined || button === 0;
  };

  // Hover paint for an interactive row, read at render/accessor time:
  // the palette hover color while this row's key is hovered, else no prop.
  const hoverPaint = (
    active: boolean,
  ): { backgroundColor: SidebarColor } | Record<string, never> => {
    const hover = palette().hover;
    return active && hover !== undefined ? { backgroundColor: hover } : {};
  };
  const enterHover = (key: string): void => {
    setHovered(key);
  };
  const leaveHover = (key: string): void => {
    if (hovered() === key) setHovered(undefined);
  };

  // Host toasts are best-effort: the surface may be absent, and a throwing
  // toast must never take the sidebar down with it. Errors from interactive
  // writes (agent toggles, preset switches) surface here; otherwise they are
  // swallowed and rendering stays intact.
  const showToast = (message: string, variant: 'success' | 'error'): void => {
    try {
      ctx.ui.toast?.show?.({ title: 'Guildhall', message, variant });
    } catch {
      // A failing toast must never take the sidebar down with it.
    }
  };
  const showWriteError = (subject: string, error: unknown): void => {
    const detail = error instanceof Error ? error.message : String(error);
    showToast(`Could not update ${subject}: ${detail}`, 'error');
  };

  // Slim's preset-row pattern: the muted label keeps a fixed width and never
  // truncates. Values wrap at word boundaries so a long configured value
  // stays fully readable instead of ellipsizing mid-phrase. Labels longer
  // than the 6-cell column (Degraded) widen the column rather than clipping.
  // Rhythm (slim's): rows sit tight (`marginTop` 0) with no blank lines
  // between sections; the single gap is the first row's, under the header.
  const LabelValueRow = (props: {
    label: string;
    value: string;
    tone?: SidebarTone;
    marginTop?: number;
  }) => (
    <box width="100%" flexDirection="row" marginTop={props.marginTop ?? 0} columnGap={1}>
      <text
        {...fgProp('muted')}
        width={Math.max(6, props.label.length)}
        flexShrink={0}
        wrapMode="none"
      >
        {props.label}
      </text>
      <text {...fgProp(props.tone ?? 'default')} wrapMode="word" flexShrink={1}>
        {props.value}
      </text>
    </box>
  );
  const capitalized = (label: string): string =>
    label.length > 0 ? `${label.charAt(0).toUpperCase()}${label.slice(1)}` : label;

  // Reactivity rule for every section below: component bodies run ONCE
  // (solid `createComponent` via @opentui/solid), so no signal is read into
  // a plain const in a body - that snapshot would freeze at first render
  // (empty session list, misses every later poll). Accessors live in helper
  // functions invoked only inside JSX expressions (accessor-function
  // children, `<For>` items, text children, intrinsic props) and inside
  // event handlers at fire time, where the expressions re-evaluate when
  // the signal moves. Conditionals use accessor-function children rather
  // than `<Show>`: this reconciler inserts a stray empty text node (and
  // throws) for a `<Show>` accessor inside a `<box>` child array, while a
  // function child is re-evaluated by the reconciler's own effect.
  const RunSection = () => {
    const runOf = () => {
      const runData = data().run;
      return runData.kind === 'run' ? runData.run : undefined;
    };
    // The state word leads the value (semantic tone: active success, stopped
    // error, finished settled muted) and never truncates; a long run id or
    // counts ellipsize at the end instead of eating the state word.
    const stateTone = (): SidebarTone => {
      const state = runOf()?.state;
      return state === 'active' ? 'success' : state === 'stopped' ? 'error' : 'muted';
    };
    const counts = (): string => {
      const run = runOf();
      return run === undefined
        ? ''
        : `${run.done}/${run.total} done` + (run.working > 0 ? ` · ${run.working} working` : '');
    };
    return (
      <box flexDirection="column">
        {() =>
          data().run.kind === 'none' ? (
            <LabelValueRow label="Run" value="no active run" tone="muted" marginTop={1} />
          ) : null
        }
        {() =>
          data().run.kind === 'unreadable' ? (
            <LabelValueRow label="Run" value="run state unreadable" tone="warning" marginTop={1} />
          ) : null
        }
        {() =>
          runOf() !== undefined ? (
          <box flexDirection="column">
            <box width="100%" flexDirection="row" marginTop={1} columnGap={1}>
              <text {...fgProp('muted')} width={6} flexShrink={0} wrapMode="none">
                Run
              </text>
              <box flexDirection="row" flexShrink={1}>
                <text {...fgProp(stateTone())} wrapMode="none" flexShrink={0}>
                  {runOf()?.state ?? ''}
                </text>
                <text {...fgProp('muted')} wrapMode="none" flexShrink={0}>
                  {' · '}
                </text>
                <text {...fgProp('default')} wrapMode="none" truncate={true} flexShrink={1}>
                  {`${runOf()?.runId ?? ''} · ${counts()}`}
                </text>
              </box>
            </box>
            {() =>
              (runOf()?.degradations.length ?? 0) > 0 ? (
                <LabelValueRow
                  label="Degraded"
                  value={runOf()?.degradations.join(', ') ?? ''}
                  tone="warning"
                />
              ) : null
            }
            {() =>
              runOf()?.resultBranch !== undefined ? (
                <LabelValueRow label="Result" value={runOf()?.resultBranch ?? ''} tone="muted" />
              ) : null
            }
          </box>
          ) : null
        }
      </box>
    );
  };

  // Slim's compact agent row: small status dot, name + count at left, the
  // model's short name right-aligned. Dot semantics follow slim's
  // `statusDot`: running in the success color, has-history (sessions exist
  // but none running) as `✦` in info blue (slim's `#60a5fa`, via the theme
  // info role), otherwise a muted `•`. The right column is the newest
  // session's host model (`SessionInfo.model`); with no session model it is
  // omitted, never fabricated from a tier chain. Every value below is read
  // inside a JSX expression or at event time (see the reactivity rule on
  // RunSection); the click handler re-reads `agentSessions()` and
  // `expandedAgent()` when fired, never a captured snapshot.
  const SessionRow = (props: { readonly session: SidebarSessionLike }) => {
    const sessionAge = (): string =>
      relativeTimeLabel(
        props.session.time?.updated ?? props.session.time?.created ?? 0,
        Date.now(),
      );
    const sessionDot = (): SidebarColor | undefined =>
      agentSessions().runningIDs.has(props.session.id)
        ? palette().success
        : palette().textMuted;
    const hoverKey = `session:${props.session.id}`;
    const isHovered = (): boolean => hovered() === hoverKey;
    // The row box is created by an accessor so a hover change recreates it
    // with (or without) the paint prop - a plain prop expression would be
    // evaluated once under the plain jsx runtime.
    return (
      <box flexDirection="column">
        {() => (
          <box
            width="100%"
            flexDirection="row"
            paddingLeft={2}
            {...hoverPaint(isHovered())}
            onMouseOver={() => enterHover(hoverKey)}
            onMouseOut={() => leaveHover(hoverKey)}
            onMouseUp={(event: unknown) => {
              if (!isPrimaryActivation(event)) return;
              openSession(ctx, props.session.id);
            }}
          >
            <text {...fgColor(sessionDot())} width={2} flexShrink={0} wrapMode="none">
              {'● '}
            </text>
            <text {...fgProp('default')} wrapMode="none" truncate={true} flexShrink={1}>
              {props.session.title?.trim() ? props.session.title : props.session.id}
            </text>
            {() =>
              sessionAge().length > 0 ? (
                <text {...fgProp('muted')} marginLeft={1} flexShrink={0} wrapMode="none">
                  {sessionAge()}
                </text>
              ) : null
            }
          </box>
        )}
      </box>
    );
  };

  // Expanded-view State toggle (slim label/value pattern): muted `State`
  // label at the fixed 6-cell width, value `on`/`off`. Clicking writes the
  // flipped toggle to the global config via `writeAgentToggle` and runs
  // the normal refresh so the row (and the agent's muted rendering) update
  // immediately; the 2s poll would catch up regardless. The flipped value
  // is read from the current signal at fire time, never captured.
  const StateRow = (props: { readonly agentId: string }) => {
    const enabled = (): boolean => data().agents[props.agentId] ?? true;
    const hoverKey = `state:${props.agentId}`;
    const isHovered = (): boolean => hovered() === hoverKey;
    const toggle = (): void => {
      try {
        // Any displayed agent toggles: built-ins and config customs alike.
        // `writeAgentToggle` preserves a custom's full object definition
        // (it spreads the existing `agents.<id>` record and flips only
        // `enabled`), so description/system/model survive the write.
        if (!displayedAgentIds().includes(props.agentId)) return;
        const agentId = props.agentId as AgentToggleId;
        const flipped = !enabled();
        void writeAgentToggle(workspaceRoot, agentId, flipped, homeOption)
          .then(() => refresh(true))
          .catch((error: unknown) => showWriteError(agentId, error));
      } catch (error) {
        showWriteError(props.agentId, error);
      }
    };
    return (
      <box flexDirection="column">
        {() => (
          <box
            width="100%"
            flexDirection="row"
            paddingLeft={2}
            columnGap={1}
            {...hoverPaint(isHovered())}
            onMouseOver={() => enterHover(hoverKey)}
            onMouseOut={() => leaveHover(hoverKey)}
            onMouseUp={(event: unknown) => {
              if (!isPrimaryActivation(event)) return;
              toggle();
            }}
          >
            <text {...fgProp('muted')} width={6} flexShrink={0} wrapMode="none">
              {'State'}
            </text>
            <text
              {...fgProp(enabled() ? 'success' : 'muted')}
              wrapMode="none"
              flexShrink={1}
            >
              {enabled() ? 'on' : 'off'}
            </text>
          </box>
        )}
      </box>
    );
  };

  // Preset row (config): with a mouse-capable host renderer this is a picker -
  // clicking the row expands one line per configured preset (active marked via
  // the pure formatter), clicking a listed preset switches to it, and clicking
  // the header again collapses. A host without mouse delivery keeps the
  // original cycle-on-click behavior. Either path persists through
  // `writePreset` - the same read-modify-write path as `/preset` and the agent
  // toggles - then refreshes so the row updates immediately; the 2s poll would
  // catch up regardless. Inputs are read from the polled payload at fire time,
  // never captured, and an in-flight guard stops a double click from
  // computing (and writing) the same target twice while the first write runs.
  // All formatting and selection math lives in the pure sidebar helpers; this
  // component only renders rows and forwards clicks.
  const PresetRow = () => {
    const hoverKey = 'preset';
    const isHovered = (): boolean => hovered() === hoverKey;
    const [switching, setSwitching] = createSignal(false);
    // Ephemeral picker state: open flag plus the selected row index (seeded
    // from the active preset on open, moved by hover/click). Kept out of the
    // polled payload and the sameSidebarData change-gate, so they are pure
    // local UI state.
    const [pickerOpen, setPickerOpen] = createSignal(false);
    const [selected, setSelected] = createSignal(-1);
    // Click delivery is a host-renderer capability: only a renderer that
    // reports mouse support gets the picker; otherwise the row degrades to
    // cycling, exactly like the guarded `ctx.ui.*` calls above.
    const canPick = (): boolean => ctx.renderer?.useMouse === true;
    const switchTo = (name: string): void => {
      if (switching()) return;
      setSwitching(true);
      void writePreset(workspaceRoot, name, homeOption)
        .then(() => {
          showToast(`Preset switched to "${name}"`, 'success');
          refresh(true);
        })
        .catch((error: unknown) => showWriteError('preset', error))
        .finally(() => setSwitching(false));
    };
    const cycle = (): void => {
      const presets = data().presets;
      const active = data().preset;
      if (presets.length < 2) return;
      const index = active === undefined ? -1 : presets.indexOf(active);
      const next = presets[(index + 1) % presets.length];
      if (next === undefined || next === active) return;
      switchTo(next);
    };
    const togglePicker = (): void => {
      if (!canPick()) {
        cycle();
        return;
      }
      if (pickerOpen()) {
        setPickerOpen(false);
        return;
      }
      const presets = data().presets;
      if (presets.length === 0) return;
      setSelected(clampPresetPickerIndex(presets, presetPickerIndex(presets, data().preset)));
      setPickerOpen(true);
    };
    const choose = (name: string): void => {
      if (switching()) return;
      if (name === data().preset) {
        setPickerOpen(false);
        return;
      }
      switchTo(name);
    };
    // Keyboard navigation for the open picker (only while open, so keys meant
    // for the host's input are never hijacked when closed): ArrowUp/ArrowDown
    // move the selection with the pure helpers, Enter switches through
    // `choose` (the same writePreset path, in-flight guard, toast and refresh
    // as a click), Escape closes the picker. Capability is probed structurally
    // and the hook is registered only when both slices exist; any absence
    // keeps the picker exactly mouse-only. A host rendering the slot outside
    // the opentui renderer context throws on the hook call and degrades the
    // same way. There is no focus mechanism for slot content, so the picker
    // still opens by mouse only.
    const handleKey = (event: KeyEvent): void => {
      if (!pickerOpen()) return;
      if (event.ctrl || event.meta || event.option) return;
      const keyName = event.name;
      const presets = data().presets;
      if (keyName === 'up' || keyName === 'down') {
        event.preventDefault();
        event.stopPropagation();
        const delta = keyName === 'up' ? -1 : 1;
        setSelected((current) =>
          clampPresetPickerIndex(presets, movePresetPickerSelection(presets, current, delta)),
        );
        return;
      }
      if (keyName === 'return' || keyName === 'enter') {
        event.preventDefault();
        event.stopPropagation();
        const index = clampPresetPickerIndex(presets, selected());
        const target = presets[index];
        if (target === undefined) return;
        setSelected(index);
        choose(target);
        return;
      }
      if (keyName === 'escape') {
        event.preventDefault();
        event.stopPropagation();
        setPickerOpen(false);
      }
    };
    if (sidebarKeyboardSupported(ctx)) {
      const hook = sidebarKeyboardHook();
      try {
        hook?.(handleKey);
      } catch {
        // No renderer context in the slot tree: keep the mouse-only behavior.
      }
    }
    return (
      <box flexDirection="column">
        {() => (
          <box
            width="100%"
            flexDirection="row"
            columnGap={1}
            {...hoverPaint(isHovered())}
            onMouseOver={() => enterHover(hoverKey)}
            onMouseOut={() => leaveHover(hoverKey)}
            onMouseUp={(event: unknown) => {
              if (!isPrimaryActivation(event)) return;
              togglePicker();
            }}
          >
            <text {...fgProp('muted')} width={6} flexShrink={0} wrapMode="none">
              {'Preset'}
            </text>
            <text {...fgProp('accent')} wrapMode="word" flexShrink={1}>
              {data().preset ?? ''}
            </text>
          </box>
        )}
        {() =>
          pickerOpen() ? (
            <For each={formatPresetPickerRows(data().presets, data().preset)}>
              {(row, index) => {
                const rowHoverKey = `preset:${row.name}`;
                const rowHovered = (): boolean => hovered() === rowHoverKey;
                return (
                  <box
                    width="100%"
                    flexDirection="row"
                    paddingLeft={2}
                    columnGap={1}
                    {...hoverPaint(rowHovered() || index() === selected())}
                    onMouseOver={() => {
                      enterHover(rowHoverKey);
                      setSelected(index());
                    }}
                    onMouseOut={() => leaveHover(rowHoverKey)}
                    onMouseUp={(event: unknown) => {
                      if (!isPrimaryActivation(event)) return;
                      setSelected(index());
                      choose(row.name);
                    }}
                  >
                    <text
                      {...fgProp(row.active ? 'accent' : 'default')}
                      wrapMode="word"
                      flexShrink={1}
                    >
                      {row.line}
                    </text>
                  </box>
                );
              }}
            </For>
          ) : null
        }
      </box>
    );
  };

  const AgentRow = (props: { readonly agentId: string }) => {
    const group = (): readonly SidebarSessionLike[] =>
      agentSessions().groups.get(props.agentId) ?? [];
    const count = (): number => (agentSessions().available ? group().length : 0);
    const isOpen = (): boolean => expandedAgent() === props.agentId;
    const running = (): boolean =>
      group().some((session) => agentSessions().runningIDs.has(session.id));
    const hasHistory = (): boolean => !running() && group().length > 0;
    // Disabled agents stay listed (and expandable, so they can be
    // re-enabled from their State row) but render muted: plain dot, faded
    // name. Enabled state comes from the polled config payload.
    const enabled = (): boolean => data().agents[props.agentId] ?? true;
    const dotGlyph = (): string =>
      !enabled() ? '• ' : running() ? '● ' : hasHistory() ? '✦ ' : '• ';
    const dotColor = (): SidebarColor | undefined => {
      const current = palette();
      if (!enabled()) return current.textMuted;
      return running()
        ? current.success
        : hasHistory()
          ? (current.info ?? '#60a5fa')
          : current.textMuted;
    };
    // Precedence: newest session's host model > configured agents.<id>.model
    // pin > no column. Both signals are read fresh through this accessor.
    const modelLabel = (): string | undefined =>
      agentRowModelLabel(group(), data().agentModels[props.agentId]);
    const hoverKey = `agent:${props.agentId}`;
    const isHovered = (): boolean => hovered() === hoverKey;
    return (
      <box flexDirection="column">
        {() => (
        <box
          width="100%"
          flexDirection="row"
          justifyContent="space-between"
          {...hoverPaint(isHovered())}
          onMouseOver={() => enterHover(hoverKey)}
          onMouseOut={() => leaveHover(hoverKey)}
          onMouseUp={(event: unknown) => {
            if (!isPrimaryActivation(event)) return;
            if (agentSessions().available) {
              setExpandedAgent(toggleExpandedAgent(expandedAgent(), props.agentId));
            }
          }}
        >
          <box width={count() > 0 ? 24 : 16} flexShrink={0} flexDirection="row">
            <text {...fgColor(dotColor())} width={2} flexShrink={0} wrapMode="none">
              {dotGlyph()}
            </text>
            <text
              {...fgProp(enabled() ? 'default' : 'muted')}
              wrapMode="none"
              truncate={true}
              flexShrink={1}
            >
              {props.agentId}
            </text>
            {() =>
              count() > 0 ? (
                <text {...fgProp('muted')} wrapMode="none" flexShrink={0}>
                  {isOpen() ? ` ▾${count()}` : ` ▸${count()}`}
                </text>
              ) : null
            }
          </box>
          <box flexDirection="row" flexGrow={1} />
          {() =>
            modelLabel() !== undefined ? (
              <text
                {...fgProp('muted')}
                wrapMode="none"
                truncate={true}
                flexShrink={1}
                marginLeft={1}
              >
                {modelLabel()}
              </text>
            ) : null
          }
        </box>
        )}
        {() =>
          isOpen() ? (
          <box flexDirection="column">
            <StateRow agentId={props.agentId} />
            {() =>
              group().length === 0 ? (
                <box flexDirection="row" paddingLeft={2}>
                  <text {...fgProp('muted')} wrapMode="none" truncate={true} flexShrink={1}>
                    {'no sessions'}
                  </text>
                </box>
              ) : null
            }
            <For each={group().slice(0, MAX_SESSION_ROWS)}>
              {(session) => <SessionRow session={session} />}
            </For>
            {() =>
              group().length > MAX_SESSION_ROWS ? (
                <box flexDirection="row" paddingLeft={2}>
                  <text {...fgProp('muted')} wrapMode="none" truncate={true} flexShrink={1}>
                    {`+${group().length - MAX_SESSION_ROWS} more`}
                  </text>
                </box>
              ) : null
            }
          </box>
          ) : null
        }
      </box>
    );
  };

  // Built-ins in fixed order, then customs in config order. The list is
  // read inside an accessor-function child (see the reactivity rule on
  // RunSection) so a poll that adds/removes a custom re-renders the
  // section in place.
  const AgentsSection = () => (
    <box flexDirection="column">
      {() => (
        <For each={displayedAgentIds()}>
          {(agentId) => <AgentRow agentId={agentId} />}
        </For>
      )}
    </box>
  );

  const ConfigSection = () => {
    const configRows = (): readonly SidebarRow[] => {
      const config = data().config;
      return config.kind === 'ready' ? config.rows : [];
    };
    const configMessage = (): string => {
      const config = data().config;
      return config.kind === 'error' ? config.message : '';
    };
    return (
      <box flexDirection="column">
        {() =>
          data().config.kind === 'error' ? (
            <LabelValueRow label="Config" value={configMessage()} tone="error" />
          ) : (
            <For each={configRows()}>
              {(row) =>
                row.label === 'preset' ? (
                  <PresetRow />
                ) : (
                  <LabelValueRow label={capitalized(row.label)} value={row.value} tone={row.tone} />
                )
              }
            </For>
          )
        }
      </box>
    );
  };

  const disposeSlot = ctx.ui.slot({
    append: 'sidebar.content',
    render: (input) => {
      if (input.sessionID !== currentSessionID) {
        currentSessionID = input.sessionID;
        refreshSessions();
      }
      const current = palette();
      return (
        <box
          width="100%"
          flexDirection="column"
          paddingTop={1}
          paddingBottom={1}
          paddingRight={1}
        >
          <box
            width="100%"
            flexDirection="row"
            justifyContent="space-between"
            alignItems="center"
            onMouseUp={(event: unknown) => {
              if (!isPrimaryActivation(event)) return;
              const nextOpen = !open();
              setOpen(nextOpen);
              // Expanding after a quiet/collapsed period shows current
              // state immediately instead of waiting for the next poll.
              if (nextOpen) refresh(true);
            }}
          >
            <box flexDirection="row" alignItems="center">
              <text {...fgColor(current.text)} width={2} flexShrink={0} wrapMode="none">
                {open() ? '▼ ' : '▶ '}
              </text>
              <box
                paddingRight={1}
                {...(current.accent !== undefined
                  ? { backgroundColor: current.accent }
                  : {})}
              >
                <text {...fgColor(current.onAccent)}>{'Guildhall'}</text>
              </box>
            </box>
            {version !== undefined ? (
              <text {...fgProp('muted')}>{`v${version}`}</text>
            ) : null}
          </box>
          {() =>
            open() ? (
              <box flexDirection="column">
                <RunSection />
                <AgentsSection />
                <ConfigSection />
              </box>
            ) : null
          }
        </box>
      );
    },
  });
  return () => {
    clearInterval(timer);
    offModelSelected?.();
    disposeSlot();
  };
}

export default Plugin.define({
  id: 'guildhall:tui',
  setup(context: Plugin.Context) {
    return setupSidebar(context);
  },
});
