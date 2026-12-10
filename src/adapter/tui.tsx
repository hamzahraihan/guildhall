/**
 * TUI sidebar widget (issue #15), modeled on oh-my-opencode-slim's sidebar:
 * a separate TUI entry (`./tui` export) that claims the host's
 * `sidebar.content` slot and renders a bordered Guildhall panel - a RUN
 * section (status dot, progress bar, degradations, result branch) above a
 * CONFIG section of muted label/value rows, under a collapsible header with
 * an accent title chip and the plugin version.
 *
 * Data is gathered from disk on a 2 s poll; the host re-renders the slot
 * reactively off the signal. A malformed config degrades to an error row
 * instead of throwing into the TUI.
 *
 * Theme: `Plugin.Context.theme` is a host-provided ResolvedTheme whose exact
 * field names are not part of the installed type surface here, so colors are
 * probed defensively across the shapes slim-style hosts expose (nested
 * `text.base` / `border.base`, flat `textMuted` / `borderSubtle`, feedback
 * groups). Any color that cannot be read stays undefined and the host's
 * default rendering applies - the panel never invents a color.
 */
import { Plugin } from '@opencode/plugin/tui';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Show, createSignal } from 'solid-js';
import { ConfigError, type GuildhallConfig } from '../core/config.ts';
import { LedgerStore } from '../core/ledger/store.ts';
import {
  formatConfigSidebarRows,
  formatRunSidebar,
  type RunSidebar,
  type SidebarRow,
  type SidebarTone,
} from '../core/sidebar.ts';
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
  const runDir = newestRunDir(runsDir);
  if (runDir === undefined) {
    return { config: configData, run: { kind: 'none' } };
  }
  try {
    const run = LedgerStore.open({ dir: runDir, runId: basename(runDir) }).fold();
    if (Object.keys(run.nodes).length === 0) {
      return { config: configData, run: { kind: 'none' } };
    }
    return { config: configData, run: { kind: 'run', run: formatRunSidebar(run) } };
  } catch {
    return { config: configData, run: { kind: 'unreadable' } };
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

// --- Theme probing (host ResolvedTheme shape is not locally verifiable) ---

export interface SidebarPalette {
  readonly text?: string;
  readonly muted?: string;
  readonly accent?: string;
  readonly onAccent?: string;
  readonly border?: string;
  readonly success?: string;
  readonly warning?: string;
  readonly error?: string;
  readonly info?: string;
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

function asColor(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function probe(root: unknown, paths: readonly string[]): string | undefined {
  for (const path of paths) {
    const color = asColor(dig(root, path));
    if (color !== undefined) return color;
  }
  return undefined;
}

/** Readable-on-accent fallback for a `#rrggbb` accent (dark on light, light on dark). */
function contrastOn(hex: string): string | undefined {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return undefined;
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? '#111111' : '#ffffff';
}

/**
 * Resolve theme colors defensively. Every role probes several known shapes
 * (slim's nested text/border/feedback groups, flat oh-my-openagent names,
 * `theme.current` nesting); unreadable roles stay undefined so the host
 * default rendering applies.
 */
export function resolveSidebarPalette(rawTheme: unknown): SidebarPalette {
  const root =
    isRecord(rawTheme) && 'current' in rawTheme ? rawTheme.current : rawTheme;
  const accent = probe(root, ['accent', 'accent.base', 'hue.interactive.200', 'hue.interactive.500']);
  const onAccent =
    probe(root, ['text.onAccent', 'onAccent', 'background', 'bg.base', 'bg']) ??
    (accent !== undefined ? contrastOn(accent) : undefined);
  const text = probe(root, ['text.base', 'text']);
  const muted = probe(root, ['text.muted', 'textMuted', 'muted']);
  const border = probe(root, ['borderActive', 'border.base', 'border', 'borderSubtle', 'border.subtle']);
  const success = probe(root, ['text.feedback.success.base', 'success.base', 'success', 'feedback.success.base']);
  const warning = probe(root, ['text.feedback.warning.base', 'warning.base', 'warning', 'feedback.warning.base']);
  const error = probe(root, ['text.feedback.error.base', 'error.base', 'error', 'feedback.error.base']);
  const info = probe(root, ['text.feedback.info.base', 'info.base', 'info', 'feedback.info.base', 'text.info']);
  const palette: SidebarPalette = {
    ...(text !== undefined ? { text } : {}),
    ...(muted !== undefined ? { muted } : {}),
    ...(accent !== undefined ? { accent } : {}),
    ...(onAccent !== undefined ? { onAccent } : {}),
    ...(border !== undefined ? { border } : {}),
    ...(success !== undefined ? { success } : {}),
    ...(warning !== undefined ? { warning } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(info !== undefined ? { info } : {}),
  };
  return palette;
}

/** Minimal structural view of the TUI context the widget needs. */
export interface SidebarContextLike {
  readonly location?: { readonly directory?: string } | undefined;
  /** Host ResolvedTheme (or any shape); colors are probed defensively. */
  readonly theme?: unknown;
  readonly ui: {
    readonly slot: (claim: {
      readonly append: 'sidebar.content';
      readonly render: (input: { readonly sessionID: string }) => unknown;
    }) => () => void;
  };
}

const LABEL_WIDTH = 9;

export function setupSidebar(ctx: SidebarContextLike): () => void {
  const workspaceRoot = ctx.location?.directory ?? process.cwd();
  const palette = resolveSidebarPalette(ctx.theme);
  const version = readPackageVersion();
  const [data, setData] = createSignal<SidebarData>(collectSidebarData({ workspaceRoot }));
  const [open, setOpen] = createSignal(true);
  const refresh = (): void => {
    try {
      setData(collectSidebarData({ workspaceRoot }));
    } catch {
      // collectSidebarData never throws by contract; stay silent regardless.
    }
  };
  const timer = setInterval(refresh, 2000);

  const fgFor = (tone: SidebarTone): string | undefined => {
    switch (tone) {
      case 'muted':
        return palette.muted;
      case 'success':
        return palette.success;
      case 'warning':
        return palette.warning;
      case 'error':
        return palette.error;
      case 'accent':
        return palette.accent;
      case 'info':
        return palette.info ?? palette.muted;
      default:
        return palette.text;
    }
  };
  const fgProp = (tone: SidebarTone): { fg: string } | Record<string, never> => {
    const fg = fgFor(tone);
    return fg !== undefined ? { fg } : {};
  };
  const fgColor = (color: string | undefined): { fg: string } | Record<string, never> =>
    color !== undefined ? { fg: color } : {};
  const sectionFg: { fg: string } | Record<string, never> = fgProp('info');

  const LabelValueRow = (row: SidebarRow) => (
    <box flexDirection="row">
      <text {...fgProp('muted')} width={LABEL_WIDTH} flexShrink={0} wrapMode="none" truncate={true}>
        {row.label}
      </text>
      <text {...fgProp(row.tone)} flexShrink={1} wrapMode="none" truncate={true}>
        {row.value}
      </text>
    </box>
  );

  const RunSection = () => {
    const runData = data().run;
    if (runData.kind === 'none') {
      return <text {...fgProp('muted')}>{'no active run'}</text>;
    }
    if (runData.kind === 'unreadable') {
      return <text {...fgProp('warning')}>{'run state unreadable'}</text>;
    }
    const { run } = runData;
    const dot =
      run.state === 'active' ? palette.success : run.state === 'stopped' ? palette.error : palette.muted;
    const barTone: SidebarTone =
      run.state === 'active' ? 'success' : run.state === 'stopped' ? 'error' : 'muted';
    const counts =
      `${run.done}/${run.total} done` + (run.working > 0 ? ` · ${run.working} working` : '');
    return (
      <box flexDirection="column">
        <text {...sectionFg}>{'RUN'}</text>
        <box flexDirection="row">
          <text {...fgColor(dot)} width={2} flexShrink={0}>
            {'●'}
          </text>
          <text {...fgProp('default')} flexShrink={1} wrapMode="none" truncate={true}>
            {`run ${run.runId}`}
          </text>
          <text {...fgProp('muted')} marginLeft={1}>
            {run.state}
          </text>
        </box>
        <box flexDirection="row">
          <text {...fgProp('muted')} width={LABEL_WIDTH} flexShrink={0} wrapMode="none" truncate={true}>
            {'progress'}
          </text>
          <text {...fgProp(barTone)} flexShrink={1} wrapMode="none" truncate={true}>
            {run.bar}
          </text>
        </box>
        <box flexDirection="row">
          <text {...fgProp('muted')} width={LABEL_WIDTH} flexShrink={0} wrapMode="none" truncate={true}>
            {'done'}
          </text>
          <text {...fgProp('muted')} flexShrink={1} wrapMode="none" truncate={true}>
            {counts}
          </text>
        </box>
        {run.degradations.length > 0 ? (
          <LabelValueRow
            label="degraded"
            value={run.degradations.join(', ')}
            tone="warning"
            line={`degraded: ${run.degradations.join(', ')}`}
          />
        ) : null}
        {run.resultBranch !== undefined ? (
          <LabelValueRow
            label="result"
            value={run.resultBranch}
            tone="accent"
            line={`result: ${run.resultBranch}`}
          />
        ) : null}
      </box>
    );
  };

  const ConfigSection = () => {
    const config = data().config;
    return (
      <box flexDirection="column" marginTop={1}>
        <text {...sectionFg}>{'CONFIG'}</text>
        {config.kind === 'error' ? (
          <text {...fgProp('error')} wrapMode="none" truncate={true}>
            {`config error: ${config.message}`}
          </text>
        ) : (
          config.rows.map((row) => <LabelValueRow {...row} />)
        )}
      </box>
    );
  };

  const disposeSlot = ctx.ui.slot({
    append: 'sidebar.content',
    render: () => (
      <box
        border={true}
        borderStyle="single"
        {...(palette.border !== undefined ? { borderColor: palette.border } : {})}
        flexDirection="column"
        width="100%"
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={1}
        paddingRight={1}
      >
        <box flexDirection="row" justifyContent="space-between" width="100%">
          <box flexDirection="row" alignItems="center">
            <text
              {...fgProp('muted')}
              width={2}
              flexShrink={0}
              onMouseDown={() => setOpen((value) => !value)}
            >
              {open() ? '▼' : '▶'}
            </text>
            {palette.accent !== undefined ? (
              <box backgroundColor={palette.accent} paddingLeft={1} paddingRight={1}>
                <text {...fgColor(palette.onAccent)}>{'Guildhall'}</text>
              </box>
            ) : (
              <text {...fgProp('default')}>{'Guildhall'}</text>
            )}
          </box>
          {version !== undefined ? (
            <text {...fgProp('muted')}>{`v${version}`}</text>
          ) : null}
        </box>
        <Show when={open()}>
          <box flexDirection="column" marginTop={1}>
            <RunSection />
            <ConfigSection />
          </box>
        </Show>
      </box>
    ),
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
