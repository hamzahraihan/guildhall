/**
 * Ports with null implementations. See docs/spec.md section 15 and the ADR
 * 0001-two-ports-with-capability-flags. Core branches on capability flags,
 * never on tool names, and names no optional integration.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tokenize } from './done-policy.ts';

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
  /**
   * First confinement denial observed while the command ran (issue #13):
   * a line naming the denied path or operation, when the sandbox reports
   * one. Absent when nothing was denied — and always absent from the null
   * sandbox, which cannot observe denials.
   */
  denied?: string;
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

/**
 * Runs commands in place; no confinement, no network guarantee.
 *
 * Commands are spawned as a tokenized argument vector, never as a
 * concatenated shell string (docs/spec.md section 5): tokenize() refuses
 * shell metacharacters, so argv entries are plain words. On Windows the
 * vector goes to cmd.exe (`/d /s /c ...`); with a declared shell option the
 * vector goes to that shell with its standard non-interactive prefix. A
 * non-plain command is refused without spawning anything.
 */
export function nullSandbox(options: { shell?: string } = {}): Sandbox {
  return {
    confinesFs: false,
    deniesNetwork: false,
    async run(command, runOptions) {
      mkdirSync(dirname(runOptions.outputPath), { recursive: true });
      const tokens = tokenize(command);
      if (!tokens) {
        // Defense in depth: the done policy refuses non-plain commands
        // before they reach the sandbox, but a direct caller must never
        // get shell interpretation of metacharacters.
        writeFileSync(
          runOptions.outputPath,
          `refused: not a plain invocation (shell metacharacters): ${command}\n`,
        );
        return { exitCode: 1, outputPath: runOptions.outputPath };
      }
      const [file, args] = argvForCommand(tokens, options.shell);
      const chunks: Buffer[] = [];
      const child = spawn(file, args, {
        cwd: runOptions.cwd,
        env: runOptions.env,
        shell: false,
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

function argvForCommand(tokens: readonly string[], shell: string | undefined): [string, string[]] {
  if (shell) return wrapShell(shell, tokens);
  if (process.platform === 'win32') return wrapShell(process.env.ComSpec ?? 'cmd.exe', tokens);
  return [tokens[0]!, tokens.slice(1)];
}

/** Hand the token vector to a shell binary with its non-interactive prefix. */
function wrapShell(shell: string, tokens: readonly string[]): [string, string[]] {
  const base = basename(shell).toLowerCase();
  if (base.includes('cmd')) return [shell, ['/d', '/s', '/c', ...tokens]];
  if (base.includes('pwsh') || base.includes('powershell')) {
    return [shell, ['-NoProfile', '-NonInteractive', '-Command', ...tokens]];
  }
  // sh/bash take the command as one -c operand; tokens are metachar-free
  // (tokenize refused anything else), so the join cannot inject syntax.
  return [shell, ['-c', tokens.join(' ')]];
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
