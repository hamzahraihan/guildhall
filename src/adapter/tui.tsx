/**
 * TUI sidebar widget (issue #15), styled on oh-my-opencode-slim's sidebar:
 * a separate TUI entry (`./tui` export) that claims the host's
 * `sidebar.content` slot and renders a Guildhall panel - a
 * collapsible header with an accent title chip and the plugin version, a
 * Run label/value row (plus degraded/result rows when present), one compact
 * clickable row per Guildhall agent (expanding a row lists that agent's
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
 * Data is gathered from disk on a 2 s poll; the host re-renders the slot
 * reactively off the signal. A malformed config degrades to an error row
 * instead of throwing into the TUI.
 *
 * Theme: `Plugin.Context.theme` is a host-provided ResolvedTheme. Colors
 * are derived exactly as slim derives them (`hue.interactive[200]` accent,
 * `text.base ?? text.default`, feedback groups) and passed through
 * unfiltered - the host hands back non-string
 * color values (RGBA instances) that opentui accepts directly, so only
 * null/undefined are rejected. Unreadable roles stay undefined and the
 * host's default rendering applies.
 */
import type { ColorInput } from '@opentui/core';
import { Plugin } from '@opencode/plugin/tui';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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
  agentRowModelLabel,
  relativeTimeLabel,
  toggleExpandedAgent,
  type RunSidebar,
  type SidebarModelRefLike,
  type SidebarRow,
  type SidebarSessionLike,
  type SidebarTone,
} from '../core/sidebar.ts';
import { writeAgentToggle, type AgentToggleId } from './agentState.ts';
import { loadGuildhallConfig } from './config.ts';

export interface CollectSidebarOptions {
  readonly workspaceRoot: string;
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
   * rows above were formatted from (guildmaster/scout/construct/designer/
   * observer/reviewer default on, arbiter/cartographer off;
   * those defaults again when the config failed to load).
   */
  readonly agents: Readonly<Record<string, boolean>>;
  /**
   * Configured `agents.<id>.model` pins from the same resolved config
   * (empty when the config failed to load). Fallback for the agent-row
   * model column behind the newest session's host model.
   */
  readonly agentModels: Readonly<Record<string, string>>;
}

function sidebarAgentEnabled(config: GuildhallConfig | undefined): Record<string, boolean> {
  return {
    guildmaster: config?.agents.guildmaster ?? true,
    cartographer: config?.agents.cartographer ?? false,
    scout: config?.agents.scout ?? true,
    construct: config?.agents.construct ?? true,
    designer: config?.agents.designer ?? true,
    observer: config?.agents.observer ?? true,
    reviewer: config?.agents.reviewer ?? true,
    arbiter: config?.agents.arbiter ?? false,
  };
}

/** Newest run directory under `runsDir` (unfinished first), or undefined. */
function newestRunDir(runsDir: string): string | undefined {
  if (!existsSync(runsDir)) return undefined;
  const candidates: Array<{ dir: string; finished: boolean; mtimeMs: number }> = [];
  for (const entry of readdirSync(runsDir)) {
    const dir = join(runsDir, entry);
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    if (!existsSync(join(dir, 'events.jsonl')) && !existsSync(join(dir, 'snapshot.json'))) continue;
    candidates.push({
      dir,
      finished: existsSync(join(dir, 'summary.json')),
      mtimeMs: statSync(dir).mtimeMs,
    });
  }
  candidates.sort((a, b) => {
    if (a.finished !== b.finished) return a.finished ? 1 : -1;
    return b.mtimeMs - a.mtimeMs;
  });
  return candidates[0]?.dir;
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

  const runsDir =
    config !== undefined
      ? isAbsolute(config.paths.runsDir)
        ? config.paths.runsDir
        : join(workspaceRoot, config.paths.runsDir)
      : join(workspaceRoot, '.guild', 'runs');
  const agents = sidebarAgentEnabled(config);
  const agentModels: Readonly<Record<string, string>> = config?.agentModels ?? {};
  const runDir = newestRunDir(runsDir);
  if (runDir === undefined) {
    return { config: configData, run: { kind: 'none' }, agents, agentModels };
  }
  try {
    const run = LedgerStore.open({ dir: runDir, runId: basename(runDir) }).fold();
    if (Object.keys(run.nodes).length === 0) {
      return { config: configData, run: { kind: 'none' }, agents, agentModels };
    }
    return { config: configData, run: { kind: 'run', run: formatRunSidebar(run) }, agents, agentModels };
  } catch {
    return { config: configData, run: { kind: 'unreadable' }, agents, agentModels };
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
  readonly data?: {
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

const UNAVAILABLE_AGENT_SESSIONS: AgentSessionsData = {
  available: false,
  groups: groupSessionsByAgent([]),
  runningIDs: new Set<string>(),
};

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
    if (modelId !== undefined || providerID !== undefined) {
      model = {
        ...(modelId !== undefined ? { id: modelId } : {}),
        ...(providerID !== undefined ? { providerID } : {}),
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
 */
export function collectAgentSessions(
  ctx: SidebarContextLike,
  currentSessionID?: string,
): AgentSessionsData {
  try {
    const sessionApi = ctx.data?.session;
    if (sessionApi === undefined || typeof sessionApi.list !== 'function') {
      return UNAVAILABLE_AGENT_SESSIONS;
    }
    const rawList = sessionApi.list();
    if (!Array.isArray(rawList)) return UNAVAILABLE_AGENT_SESSIONS;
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
    const groups = groupSessionsByAgent(scoped);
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
    return UNAVAILABLE_AGENT_SESSIONS;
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

const MAX_SESSION_ROWS = 8;

export function setupSidebar(ctx: SidebarContextLike): () => void {
  const workspaceRoot = ctx.location?.directory ?? process.cwd();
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
  const [data, setData] = createSignal<SidebarData>(collectSidebarData({ workspaceRoot }));
  const [open, setOpen] = createSignal(true);
  const [agentSessions, setAgentSessions] = createSignal<AgentSessionsData>(
    collectAgentSessions(ctx),
  );
  const [expandedAgent, setExpandedAgent] = createSignal<string | undefined>(undefined);
  // Hover paint key for interactive rows (`agent:<id>` / `session:<id>`),
  // slim's decorated-row hover in signal form: mouse-over sets the row's
  // key, mouse-out clears it only while it still names that row. The
  // header row is deliberately excluded (slim's `paintHover: false`).
  const [hovered, setHovered] = createSignal<string | undefined>(undefined);
  // Latest session the slot rendered for; the poll scopes sessions to its family.
  let currentSessionID: string | undefined;
  const refreshSessions = (): void => {
    try {
      setAgentSessions(collectAgentSessions(ctx, currentSessionID));
    } catch {
      // collectAgentSessions never throws by contract; stay silent regardless.
    }
  };
  const refresh = (): void => {
    try {
      setData(collectSidebarData({ workspaceRoot }));
    } catch {
      // collectSidebarData never throws by contract; stay silent regardless.
    }
    refreshSessions();
  };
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

  // Agent-toggle write failures surface as a toast when the host offers
  // one; otherwise they are swallowed. Either way rendering never breaks.
  const showToggleError = (agentId: string, error: unknown): void => {
    try {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.ui.toast?.show?.({
        title: 'Guildhall',
        message: `Could not update ${agentId}: ${detail}`,
        variant: 'error',
      });
    } catch {
      // A failing toast must never take the sidebar down with it.
    }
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
  // flipped toggle to the project config via `writeAgentToggle` and runs
  // the normal refresh so the row (and the agent's muted rendering) update
  // immediately; the 2s poll would catch up regardless. The flipped value
  // is read from the current signal at fire time, never captured.
  const StateRow = (props: { readonly agentId: string }) => {
    const enabled = (): boolean =>
      data().agents[props.agentId] ?? (props.agentId !== 'arbiter' && props.agentId !== 'cartographer');
    const hoverKey = `state:${props.agentId}`;
    const isHovered = (): boolean => hovered() === hoverKey;
    const toggle = (): void => {
      try {
        if (!GUILDHALL_AGENT_IDS.includes(props.agentId)) return;
        const agentId = props.agentId as AgentToggleId;
        const flipped = !enabled();
        void writeAgentToggle(workspaceRoot, agentId, flipped)
          .then(() => refresh())
          .catch((error: unknown) => showToggleError(agentId, error));
      } catch (error) {
        showToggleError(props.agentId, error);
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
    const enabled = (): boolean =>
      data().agents[props.agentId] ?? (props.agentId !== 'arbiter' && props.agentId !== 'cartographer');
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

  const AgentsSection = () => (
    <box flexDirection="column">
      <For each={GUILDHALL_AGENT_IDS}>
        {(agentId) => <AgentRow agentId={agentId} />}
      </For>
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
              {(row) => (
                <LabelValueRow label={capitalized(row.label)} value={row.value} tone={row.tone} />
              )}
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
              setOpen((value) => !value);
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
    disposeSlot();
  };
}

export default Plugin.define({
  id: 'guildhall:tui',
  setup(context: Plugin.Context) {
    return setupSidebar(context);
  },
});
