/**
 * Ports with null implementations. See docs/spec.md section 15 and the ADR
 * 0001-two-ports-with-capability-flags. Core branches on capability flags,
 * never on tool names, and names no optional integration.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface SandboxRunOptions {
  cwd: string;
  /** Output file path for the combined stdout/stderr tail. */
  outputPath: string;
  timeoutMs: number;
  env: Record<string, string>;
  signal?: AbortSignal;
}

export interface SandboxResult {
  exitCode: number;
  outputPath: string;
}

export interface Sandbox {
  /** True when the sandbox confines filesystem access. */
  readonly confinesFs: boolean;
  /** True when the sandbox denies network access. */
  readonly deniesNetwork: boolean;
  run(command: string, options: SandboxRunOptions): Promise<SandboxResult>;
}

export interface WorkspaceHandle {
  /** Root the node works in (a worktree when isolated, else the shared tree). */
  root: string;
}

export interface Workspace {
  /** True when each node gets its own isolated root. */
  readonly isolated: boolean;
  acquire(nodeId: string): Promise<WorkspaceHandle>;
  release(nodeId: string): Promise<void>;
}

/** Runs commands in place; no confinement, no network guarantee. */
export function nullSandbox(options: { shell?: string } = {}): Sandbox {
  return {
    confinesFs: false,
    deniesNetwork: false,
    async run(command, runOptions) {
      mkdirSync(dirname(runOptions.outputPath), { recursive: true });
      const chunks: Buffer[] = [];
      const child = spawn(command, {
        cwd: runOptions.cwd,
        env: runOptions.env,
        shell: options.shell ?? true,
        windowsHide: true,
        signal: runOptions.signal,
      });
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
      const timer = setTimeout(() => child.kill(), runOptions.timeoutMs);
      const exitCode = await new Promise<number>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => resolve(code ?? 1));
      });
      clearTimeout(timer);
      writeFileSync(runOptions.outputPath, Buffer.concat(chunks));
      return { exitCode, outputPath: runOptions.outputPath };
    },
  };
}

/** Every node shares the repo root; no isolation. */
export function nullWorkspace(root: string): Workspace {
  return {
    isolated: false,
    async acquire() {
      return { root };
    },
    async release() {},
  };
}

/** Default output path for a node's done command inside its artifacts dir. */
export function doneOutputPath(runDir: string, nodeId: string): string {
  return join(runDir, 'nodes', nodeId, 'done.log');
}
