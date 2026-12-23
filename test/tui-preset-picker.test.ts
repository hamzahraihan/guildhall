import './fixture-home.ts';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { testRender, type JSX } from '@opentui/solid';
import { describe, expect, it, vi } from 'vitest';

// Same solid-js instance rule as test/sidebar.test.ts: the widget and the
// @opentui/solid reconciler must share the client build, or signals never
// trigger each other's effects and every rendered row freezes.
vi.mock('solid-js', async () => {
  const specifier: string = 'solid-js/dist/solid.js';
  return await import(specifier);
});
import { globalConfigPath } from '../src/adapter/agentState.ts';
import { setupSidebar, type SidebarContextLike } from '../src/adapter/tui.tsx';

type ToastCall = {
  readonly title?: string;
  readonly message: string;
  readonly variant?: string;
};

type Claim = {
  readonly append: string;
  readonly render: (input: { readonly sessionID: string }) => unknown;
};

function tempWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'guildhall-preset-picker-'));
  mkdirSync(join(root, 'home'), { recursive: true });
  return root;
}

/**
 * Minimal sidebar context. `mouse` controls the renderer slice the picker
 * probes: true = mouse-capable host (picker), false = renderer without mouse
 * delivery (cycle fallback), omitted = no renderer exposed at all. `keyboard`
 * adds the renderer's key-handler slice (`keyInput`) the keyboard navigation
 * probes; omitted means the renderer exposes no key input.
 */
function makeCtx(options: { readonly mouse?: boolean; readonly keyboard?: boolean } = {}): {
  ctx: SidebarContextLike;
  toasts: ToastCall[];
  claim: () => Claim | undefined;
} {
  let captured: Claim | undefined;
  const toasts: ToastCall[] = [];
  const renderer = {
    ...(options.mouse !== undefined ? { useMouse: options.mouse } : {}),
    ...(options.keyboard === true
      ? {
          keyInput: {
            on: () => undefined,
            off: () => undefined,
          },
        }
      : {}),
  };
  const ctx = {
    data: {
      session: {
        list: () => [{ id: 'ses_root', agent: 'guildmaster', title: 'root' }],
        family: () => ['ses_root'],
      },
    },
    ui: {
      slot: (claim: Claim) => {
        captured = claim;
        return () => undefined;
      },
      toast: {
        show: (options: ToastCall) => {
          toasts.push(options);
        },
      },
    },
    ...(options.mouse !== undefined || options.keyboard !== undefined ? { renderer } : {}),
  } as unknown as SidebarContextLike;
  return { ctx, toasts, claim: () => captured };
}

/** Render the claimed slot, skipping (like the existing TUI tests) when the native renderer is missing. */
async function renderOrSkip(
  claim: () => Claim | undefined,
): Promise<Awaited<ReturnType<typeof testRender>> | undefined> {
  try {
    return await testRender(() => claim()!.render({ sessionID: 'ses_root' }) as JSX.Element, {
      width: 40,
      height: 40,
    });
  } catch (error) {
    if (/ffi|native|zig|dlopen|shared library/i.test(String(error))) {
      console.warn('preset picker test skipped: native renderer unavailable', error);
      return undefined;
    }
    throw error;
  }
}

type Setup = Awaited<ReturnType<typeof testRender>>;

async function settle(setup: Setup): Promise<void> {
  await setup.flush();
  await setup.renderOnce();
  await setup.flush();
}

/**
 * Settle the initial mount and the first 2s poll. That poll is the only one
 * that changes the payload (the current session gets grouped into its agent
 * row, `▸1`), and its re-render must finish before a click or the click's
 * down/up pair can land on a renderable that is replaced mid-click. Later
 * polls are no-ops (the payload change-gate skips them).
 */
async function ready(setup: Setup): Promise<void> {
  await settle(setup);
  await setup.waitForFrame((frame) => frame.includes('▸1'));
  await settle(setup);
}

/**
 * Settle until `predicate` holds on the captured frame. Key-driven signal
 * changes flush on the renderer's frame clock rather than synchronously, so a
 * single settle can capture a stale frame; small real-time waits between
 * passes let the queue drain (bounded, then the assertion reports the frame).
 */
async function settleUntil(setup: Setup, predicate: () => boolean, attempts = 50): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await settle(setup);
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function lines(setup: Setup): string[] {
  return setup.captureCharFrame().split('\n');
}

function lineIndex(setup: Setup, predicate: (line: string) => boolean): number {
  return lines(setup).findIndex(predicate);
}

function readConfig(configPath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function writeGlobalConfig(home: string): string {
  const configPath = globalConfigPath(home);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({ preset: 'cheap', presets: { cheap: {}, 'deep-free': {} } }),
    'utf8',
  );
  return configPath;
}

describe('TUI preset picker', () => {
  it('opens the preset list on the row click and collapses it on a second click', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    writeGlobalConfig(home);
    const { ctx, claim } = makeCtx({ mouse: true });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Setup | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      setup = await renderOrSkip(claim);
      if (setup === undefined) return;
      await ready(setup);

      const presetHeader = (): number => lineIndex(setup!, (line) => line.includes('Preset'));
      expect(presetHeader()).toBeGreaterThanOrEqual(0);
      // Closed: only the single Preset row, no list entries.
      expect(lines(setup).some((line) => line.includes('deep-free'))).toBe(false);

      await setup.mockMouse.moveTo(2, presetHeader());
      await settle(setup);
      await setup.mockMouse.click(2, presetHeader());
      await settle(setup);
      // Open: one row per preset, the active one carrying the marker.
      expect(lines(setup).some((line) => line.includes('deep-free'))).toBe(true);
      expect(lines(setup).some((line) => line.trim() === '▸ cheap')).toBe(true);
      expect(lines(setup).some((line) => line.trim() === 'default')).toBe(true);

      await setup.mockMouse.moveTo(2, presetHeader());
      await settle(setup);
      await setup.mockMouse.click(2, presetHeader());
      await settle(setup);
      // Collapsed again: the list rows are gone.
      expect(lines(setup).some((line) => line.includes('deep-free'))).toBe(false);
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  it('switches to the clicked preset from the list and shows the success toast', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = writeGlobalConfig(home);
    const { ctx, toasts, claim } = makeCtx({ mouse: true });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Setup | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      setup = await renderOrSkip(claim);
      if (setup === undefined) return;
      await ready(setup);

      const headerY = lineIndex(setup, (line) => line.includes('Preset'));
      await setup.mockMouse.moveTo(2, headerY);
      await settle(setup);
      await setup.mockMouse.click(2, headerY);
      await settle(setup);
      const target = lineIndex(setup, (line) => line.includes('deep-free'));
      expect(target).toBeGreaterThanOrEqual(0);
      await setup.mockMouse.moveTo(2, target);
      await settle(setup);
      await setup.mockMouse.click(2, target);
      // The predicate reads only the file: capturing the frame while the
      // renderer holds its buffer lease would fail with OutputBusy.
      await setup.waitFor(() => readConfig(configPath)?.['preset'] === 'deep-free', { maxPasses: 50 });
      await settle(setup);
      expect(readConfig(configPath)?.['preset']).toBe('deep-free');
      expect(
        toasts.some((toast) => toast.variant === 'success' && toast.message.includes('deep-free')),
      ).toBe(true);
      expect(lines(setup)[lineIndex(setup, (line) => line.includes('Preset'))]).toContain('deep-free');
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  it('keeps the cycle-on-click fallback when the host renderer lacks mouse support', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = writeGlobalConfig(home);
    const { ctx, claim } = makeCtx({ mouse: false });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Setup | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      setup = await renderOrSkip(claim);
      if (setup === undefined) return;
      await ready(setup);

      const presetY = lineIndex(setup, (line) => line.includes('Preset'));
      await setup.mockMouse.moveTo(2, presetY);
      await settle(setup);
      await setup.mockMouse.click(2, presetY);
      await setup.waitFor(() => readConfig(configPath)?.['preset'] === 'deep-free', { maxPasses: 50 });
      await settle(setup);
      // The old behavior: one click cycles to the next preset, no list opens.
      expect(readConfig(configPath)?.['preset']).toBe('deep-free');
      expect(lines(setup).some((line) => line.trim() === 'default')).toBe(false);
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  it('navigates the open picker with arrow keys and switches on Enter', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = writeGlobalConfig(home);
    const { ctx, toasts, claim } = makeCtx({ mouse: true, keyboard: true });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Setup | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      setup = await renderOrSkip(claim);
      if (setup === undefined) return;
      await ready(setup);

      const headerY = lineIndex(setup, (line) => line.includes('Preset'));
      await setup.mockMouse.moveTo(2, headerY);
      await settle(setup);
      await setup.mockMouse.click(2, headerY);
      await settle(setup);
      expect(lines(setup).some((line) => line.includes('deep-free'))).toBe(true);

      // Sorted presets are cheap (active), deep-free, default. ArrowUp from
      // the active row wraps to the last one, ArrowDown wraps back and moves
      // one further, landing on deep-free.
      setup.mockInput.pressArrow('up');
      await settle(setup);
      setup.mockInput.pressArrow('down');
      await settle(setup);
      setup.mockInput.pressArrow('down');
      await settle(setup);
      setup.mockInput.pressEnter();
      await setup.waitFor(() => readConfig(configPath)?.['preset'] === 'deep-free', { maxPasses: 50 });
      await settle(setup);
      expect(readConfig(configPath)?.['preset']).toBe('deep-free');
      expect(
        toasts.some((toast) => toast.variant === 'success' && toast.message.includes('deep-free')),
      ).toBe(true);
      expect(lines(setup)[lineIndex(setup, (line) => line.includes('Preset'))]).toContain('deep-free');
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  it('closes the open picker on Escape without writing the preset', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = writeGlobalConfig(home);
    const { ctx, toasts, claim } = makeCtx({ mouse: true, keyboard: true });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Setup | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      setup = await renderOrSkip(claim);
      if (setup === undefined) return;
      await ready(setup);

      const headerY = lineIndex(setup, (line) => line.includes('Preset'));
      await setup.mockMouse.moveTo(2, headerY);
      await settle(setup);
      await setup.mockMouse.click(2, headerY);
      await settle(setup);
      expect(lines(setup).some((line) => line.includes('deep-free'))).toBe(true);

      setup.mockInput.pressEscape();
      const view = setup;
      await settleUntil(view, () => !lines(view).some((line) => line.includes('deep-free')));
      expect(lines(view).some((line) => line.includes('deep-free'))).toBe(false);
      expect(readConfig(configPath)?.['preset']).toBe('cheap');
      expect(toasts.length).toBe(0);
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);

  it('ignores keyboard navigation when the renderer exposes no key handler', async () => {
    const root = tempWorkspace();
    const home = join(root, 'home');
    const configPath = writeGlobalConfig(home);
    // Mouse-capable host without the keyInput slice: the picker opens by
    // click, but no keyboard handler is attached, so keys change nothing.
    const { ctx, toasts, claim } = makeCtx({ mouse: true });
    (ctx as unknown as { location: unknown }).location = { directory: root };
    let cleanup: (() => void) | undefined;
    let setup: Setup | undefined;
    try {
      cleanup = setupSidebar(ctx, { homeDir: home });
      setup = await renderOrSkip(claim);
      if (setup === undefined) return;
      await ready(setup);

      const headerY = lineIndex(setup, (line) => line.includes('Preset'));
      await setup.mockMouse.moveTo(2, headerY);
      await settle(setup);
      await setup.mockMouse.click(2, headerY);
      await settle(setup);
      expect(lines(setup).some((line) => line.includes('deep-free'))).toBe(true);

      setup.mockInput.pressArrow('down');
      setup.mockInput.pressEnter();
      setup.mockInput.pressEscape();
      // Drain any pending frame work without expecting a change.
      await settleUntil(setup, () => false, 5);
      // Still open and unchanged: no write, no toast, picker rows still shown.
      expect(readConfig(configPath)?.['preset']).toBe('cheap');
      expect(toasts.length).toBe(0);
      expect(lines(setup).some((line) => line.includes('deep-free'))).toBe(true);
    } finally {
      if (setup !== undefined) await setup.dispose().catch(() => undefined);
      cleanup?.();
    }
  }, 30_000);
});
