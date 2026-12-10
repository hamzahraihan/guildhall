/**
 * TUI sidebar widget (issue #15), modeled on oh-my-opencode-slim's preset row:
 * a separate TUI entry (`./tui` export) that claims the host's
 * `sidebar.content` slot and renders a compact Guildhall block - resolved
 * `guildhall.jsonc` summary plus the newest run's folded ledger state.
 *
 * Data is gathered from disk on a 2 s poll; the host re-renders the slot
 * reactively off the signal. A malformed config degrades to an error line
 * instead of throwing into the TUI.
 */
import { Plugin } from '@opencode/plugin/tui';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { createSignal } from 'solid-js';
import { ConfigError, type GuildhallConfig } from '../core/config.ts';
import { LedgerStore } from '../core/ledger/store.ts';
import { formatConfigSidebarLines, formatRunSidebarLines } from '../core/sidebar.ts';
import { loadGuildhallConfig } from './config.ts';

export interface CollectSidebarOptions {
  readonly workspaceRoot: string;
  readonly homeDir?: string;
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

/** Gather the sidebar block lines from disk. Never throws. */
export function collectSidebarLines(options: CollectSidebarOptions): string[] {
  const { workspaceRoot } = options;
  let config: GuildhallConfig | undefined;
  const lines: string[] = ['Guildhall'];
  try {
    config = loadGuildhallConfig({
      workspaceRoot,
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    }).config;
    lines.push(...formatConfigSidebarLines(config).slice(1));
  } catch (error) {
    const detail =
      error instanceof ConfigError
        ? (error.issues[0] ?? 'invalid config')
        : error instanceof Error
          ? error.message
          : String(error);
    lines.push(`config error: ${detail}`);
  }

  const runsDir =
    config !== undefined
      ? isAbsolute(config.paths.runsDir)
        ? config.paths.runsDir
        : join(workspaceRoot, config.paths.runsDir)
      : join(workspaceRoot, '.guild', 'runs');
  const runDir = newestRunDir(runsDir);
  if (runDir === undefined) {
    lines.push('no active run');
    return lines;
  }
  try {
    const run = LedgerStore.open({ dir: runDir, runId: basename(runDir) }).fold();
    if (Object.keys(run.nodes).length === 0) {
      lines.push('no active run');
      return lines;
    }
    lines.push(...formatRunSidebarLines(run));
  } catch {
    lines.push('run state unreadable');
  }
  return lines;
}

/** Minimal structural view of the TUI context the widget needs. */
export interface SidebarContextLike {
  readonly location?: { readonly directory?: string } | undefined;
  readonly ui: {
    readonly slot: (claim: {
      readonly append: 'sidebar.content';
      readonly render: (input: { readonly sessionID: string }) => unknown;
    }) => () => void;
  };
}

export function setupSidebar(ctx: SidebarContextLike): () => void {
  const workspaceRoot = ctx.location?.directory ?? process.cwd();
  const [lines, setLines] = createSignal<string[]>(collectSidebarLines({ workspaceRoot }));
  const refresh = (): void => {
    try {
      setLines(collectSidebarLines({ workspaceRoot }));
    } catch {
      // collectSidebarLines never throws by contract; stay silent regardless.
    }
  };
  const timer = setInterval(refresh, 2000);
  const disposeSlot = ctx.ui.slot({
    append: 'sidebar.content',
    render: () => (
      <box flexDirection="column">
        <text>{lines().join('\n')}</text>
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
