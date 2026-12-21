/**
 * Agentbox Sandbox provider (issue #13; docs/spec.md section 15). Agentbox
 * is a bubblewrap/landlock command sandbox: it confines the filesystem to a
 * project root and can deny the network (`--net off`). It is Linux-only, so
 * on Windows the provider routes through WSL (`wsl.exe -d <distro> -- ...`).
 * Agentbox cannot chdir into drvfs `/mnt/<drive>` project paths (probed on
 * 0.1.0: bwrap fails under both bind and overlay modes), so the WSL route
 * first stages a throwaway native copy of the project under the distro's
 * $HOME and confines the command there. The copy is deleted afterwards and
 * gate writes inside the sandbox are NOT copied back — only the exit code
 * and output cross back to the host.
 *
 * Detection is capability-driven, never assumed: `confinesFs` comes from
 * `agentbox doctor` (bubblewrap ok / landlock enforced) and
 * `deniesNetwork` from the runner exposing `--net` (the implementation
 * always passes `--net off`). When agentbox is absent the caller keeps the
 * null sandbox and the run records its `no_sandbox` degradation as before.
 *
 * Exit codes: agentbox's own process exit does not reliably propagate the
 * confined command's status, so with `--json` the NDJSON stream is the
 * source of truth — the final `exited` event's `code` (124 on timeout).
 * With no `exited` event the sandbox did not prove the command ran, so the
 * result fails closed with a nonzero code.
 *
 * Denials: agentbox 0.1.0's violations log stayed empty for filesystem
 * denials in probes, so denials are read from the command's own stderr
 * (read-only filesystem, permission denied, ...). Writes that are silently
 * contained (the project overlay discards them and the command exits 0)
 * leave no trace to detect; that limitation is documented, not hidden.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { tokenize } from '../core/done-policy.ts';
import type { Sandbox, SandboxResult } from '../core/ports.ts';

export type AgentboxRoute =
  | { readonly kind: 'native'; readonly binary: string }
  | { readonly kind: 'wsl'; readonly distro: string; readonly binaryPath: string };

export interface AgentboxDetection {
  readonly route: AgentboxRoute;
  /** Filesystem confinement proven by `agentbox doctor`. */
  readonly confinesFs: boolean;
  /** Network denial available (`--net`); the runner always passes `off`. */
  readonly deniesNetwork: boolean;
  readonly version?: string;
}

export interface AgentboxProbeResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a short probe command; injectable for tests. Never throws. */
export type AgentboxProbe = (
  file: string,
  args: readonly string[],
) => AgentboxProbeResult | Promise<AgentboxProbeResult>;

export interface AgentboxRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** Runs the agentbox command line and collects its output; injectable for tests. */
export type AgentboxRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<AgentboxRunResult>;

const DENIAL_RE = /read-only file system|permission denied|operation not permitted|not permitted/i;

function defaultProbe(file: string, args: readonly string[]): Promise<AgentboxProbeResult> {
  // Async spawn (never spawnSync): detection runs inside plugin setup, and
  // blocking the event loop for seconds would stall the host's tool calls.
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, [...args], { windowsHide: true, shell: false });
    } catch {
      resolve({ status: null, stdout: '', stderr: '' });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), 10_000);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ status: null, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
  });
}

/** True when `doctor` output proves filesystem confinement. */
export function parseAgentboxDoctor(text: string): boolean {
  return /bubblewrap:\s*ok/i.test(text) || /landlock:.*enforced/i.test(text);
}

async function probeVersion(probe: AgentboxProbe, file: string, args: readonly string[]): Promise<string | undefined> {
  const result = await probe(file, args);
  if (result.status !== 0) return undefined;
  return /(\d+\.\d+\.\d+)/.exec(`${result.stdout}\n${result.stderr}`)?.[1];
}

async function probeConfinesFs(probe: AgentboxProbe, file: string, args: readonly string[]): Promise<boolean> {
  const doctor = await probe(file, args);
  return doctor.status === 0 && parseAgentboxDoctor(`${doctor.stdout}\n${doctor.stderr}`);
}

async function probeDeniesNetwork(probe: AgentboxProbe, file: string, args: readonly string[]): Promise<boolean> {
  const help = await probe(file, args);
  return help.status === 0 && /--net\b/.test(`${help.stdout}\n${help.stderr}`);
}

async function detectVia(
  probe: AgentboxProbe,
  route: AgentboxRoute,
  invoke: (binaryArgs: readonly string[]) => readonly string[],
): Promise<AgentboxDetection | undefined> {
  const versionArgs = invoke(['--version']);
  const version = await probeVersion(probe, versionArgs[0]!, versionArgs.slice(1));
  if (!version) return undefined;
  const doctorArgs = invoke(['doctor']);
  if (!(await probeConfinesFs(probe, doctorArgs[0]!, doctorArgs.slice(1)))) return undefined;
  const helpArgs = invoke(['run', '--help']);
  const deniesNetwork = await probeDeniesNetwork(probe, helpArgs[0]!, helpArgs.slice(1));
  return { route, confinesFs: true, deniesNetwork, version };
}

let cachedDetection: AgentboxDetection | undefined | null = null;

/**
 * Find a usable agentbox: natively first, then (on Windows) through each
 * installed WSL distro. Returns undefined when none is usable. The default
 * probe path is cached per process; an injected probe bypasses the cache.
 * Never throws.
 */
export async function detectAgentbox(options: { probe?: AgentboxProbe; platform?: string } = {}): Promise<AgentboxDetection | undefined> {
  if (!options.probe && cachedDetection !== null) return cachedDetection;
  const detected = await detectAgentboxUncached(options);
  if (!options.probe) cachedDetection = detected;
  return detected;
}

async function detectAgentboxUncached(options: { probe?: AgentboxProbe; platform?: string }): Promise<AgentboxDetection | undefined> {
  const probe = options.probe ?? defaultProbe;
  const platform = options.platform ?? process.platform;
  try {
    const native = await detectVia(probe, { kind: 'native', binary: 'agentbox' }, (args) => ['agentbox', ...args]);
    if (native) return native;
    if (platform !== 'win32') return undefined;
    const listing = await probe('wsl.exe', ['-l', '-q']);
    if (listing.status !== 0) return undefined;
    // `wsl -l -q` may arrive UTF-16LE with NULs on some builds.
    const distros = listing.stdout
      .replace(/\0/g, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const distro of distros) {
      const resolved = await probe('wsl.exe', ['-d', distro, '--', 'bash', '-lc', 'command -v agentbox']);
      if (resolved.status !== 0) continue;
      const binaryPath = resolved.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.startsWith('/'));
      if (!binaryPath) continue;
      const viaWsl = await detectVia(
        probe,
        { kind: 'wsl', distro, binaryPath },
        (args) => ['wsl.exe', '-d', distro, '--', binaryPath, ...args],
      );
      if (viaWsl) return viaWsl;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Map `integrations.sandbox` to startup behavior: off, try agentbox, or warn+null. `on` is an explicit alias for trying agentbox; when it is unavailable the null sandbox runs and the run records `no_sandbox` (fallback off, never an error). */
export function resolveSandboxSetting(setting: string): 'off' | 'detect' | 'unknown' {
  if (setting === 'off') return 'off';
  if (setting === 'auto' || setting === 'agentbox' || setting === 'on') return 'detect';
  return 'unknown';
}

/** Windows drive path -> WSL `/mnt/<drive>/...` path; undefined when unmappable. */
export function toWslPath(windowsPath: string): string | undefined {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(windowsPath) ?? /^([A-Za-z]):$/.exec(windowsPath);
  if (!match) return undefined;
  const drive = match[1]!.toLowerCase();
  const rest = (match[2] ?? '').replace(/\\/g, '/');
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

function defaultRunner(file: string, args: readonly string[], timeoutMs: number): Promise<AgentboxRunResult> {
  return new Promise((resolve) => {
    const child = spawn(file, [...args], { windowsHide: true, shell: false });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: null, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), timedOut });
    });
  });
}

/**
 * Portable env pairs forwarded into the confined command through an inner
 * `/usr/bin/env` argv prefix (agentbox scrubs the ambient environment).
 * Windows-path values and HOME are dropped: agentbox constructs the inner
 * PATH/HOME itself, and Windows values are meaningless inside WSL. Values
 * outside a safe charset are dropped too: wsl.exe re-joins its argv into a
 * command line the Linux side re-splits, so a spaced value (USERNAME
 * "Asep Saepuloh") or a semicolon list (PATHEXT ".COM;.EXE") shifts the
 * inner argv and `env` ends up running with no utility - printing the
 * environment and exiting 0 without ever running the command (a false
 * gate pass, seen live).
 */
function portableEnvPairs(env: Readonly<Record<string, string>>): string[] {
  const pairs: string[] = [];
  for (const key of Object.keys(env).sort()) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (key.toUpperCase() === 'HOME') continue;
    const value = env[key]!;
    if (!/^[A-Za-z0-9_@%+=:,.\/-]+$/.test(value)) continue;
    pairs.push(`${key}=${value}`);
  }
  return pairs;
}

interface ParsedNdjson {
  readonly output: string;
  readonly exitCode: number | undefined;
  readonly deniedLines: readonly string[];
}

function parseNdjson(stdout: string, processStderr: string): ParsedNdjson {
  const parts: string[] = [];
  const stderrLines: string[] = [];
  let exitCode: number | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      parts.push(`${line}\n`);
      continue;
    }
    if (typeof event !== 'object' || event === null) continue;
    const record = event as { type?: unknown; text?: unknown; code?: unknown; timed_out?: unknown };
    if (record.type === 'stdout' && typeof record.text === 'string') {
      parts.push(record.text);
    } else if (record.type === 'stderr' && typeof record.text === 'string') {
      parts.push(record.text);
      stderrLines.push(record.text);
    } else if (record.type === 'exited') {
      if (record.timed_out === true) exitCode = 124;
      else if (typeof record.code === 'number') exitCode = record.code;
    }
  }
  if (processStderr) {
    parts.push(processStderr);
    stderrLines.push(...processStderr.split(/\r?\n/));
  }
  const deniedLines = stderrLines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && DENIAL_RE.test(line));
  return { output: parts.join(''), exitCode, deniedLines };
}

export interface AgentboxSandboxOptions {
  readonly detection: AgentboxDetection;
  /** Test seam: replaces the real agentbox spawn. */
  readonly runner?: AgentboxRunner;
}

/** Single-quote a value for a `bash -lc` script string. */
function wslQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Stage a copy of the project at WSL-native storage: agentbox cannot chdir
 * into drvfs mounts. Excludes `.git` and build `target/` dirs. Returns
 * false when the copy did not complete cleanly (caller fails closed).
 */
async function stageProjectWsl(
  runner: AgentboxRunner,
  distro: string,
  wslCwd: string,
  stagePath: string,
  timeoutMs: number,
): Promise<boolean> {
  const script =
    `set -o pipefail; mkdir -p ${wslQuote(stagePath)} && ` +
    `tar --exclude=.git --exclude=target -cf - -C ${wslQuote(wslCwd)} . | tar -xf - -C ${wslQuote(stagePath)}`;
  try {
    const res = await runner('wsl.exe', ['-d', distro, '--', 'bash', '-lc', script], Math.max(timeoutMs, 300_000));
    return res.code === 0 && !res.timedOut;
  } catch {
    return false;
  }
}

/**
 * The confined Sandbox: runs the tokenized done command inside agentbox
 * with `--net off` and the node root as the project. No shell ever sees the
 * command string; agentbox receives an argv vector. On the WSL route the
 * project is first staged to native storage (see the file header).
 */
export function createAgentboxSandbox(options: AgentboxSandboxOptions): Sandbox {
  const { detection } = options;
  const runner = options.runner ?? defaultRunner;
  const { route } = detection;
  // Resolved lazily on the WSL route (staging root); cached per instance.
  let wslHome: string | undefined;
  async function resolveWslHome(): Promise<string | undefined> {
    if (route.kind !== 'wsl') return undefined;
    if (wslHome) return wslHome;
    try {
      const res = await runner('wsl.exe', ['-d', route.distro, '--', 'bash', '-lc', 'printf %s "$HOME"'], 30_000);
      const home = res.stdout.trim();
      if (res.code === 0 && home.startsWith('/')) wslHome = home;
    } catch {
      // Fall through: staging fails closed below.
    }
    return wslHome;
  }
  return {
    confinesFs: detection.confinesFs,
    deniesNetwork: detection.deniesNetwork,
    async run(command, runOptions): Promise<SandboxResult> {
      mkdirSync(dirname(runOptions.outputPath), { recursive: true });
      const tokens = tokenize(command);
      if (!tokens) {
        writeFileSync(
          runOptions.outputPath,
          `refused: not a plain invocation (shell metacharacters): ${command}\n`,
        );
        return { exitCode: 1, outputPath: runOptions.outputPath };
      }
      const timeoutSec = Math.max(1, Math.ceil(runOptions.timeoutMs / 1000));
      const pairs = portableEnvPairs(runOptions.env);
      const inner = pairs.length > 0 ? ['/usr/bin/env', ...pairs, ...tokens] : [...tokens];

      let file: string;
      let args: string[];
      let cleanup: (() => Promise<void>) | undefined;
      if (route.kind === 'native') {
        file = route.binary;
        args = ['run', '--json', '--project', runOptions.cwd, '--net', 'off', '--timeout', String(timeoutSec), '--', ...inner];
      } else {
        const wslCwd = toWslPath(runOptions.cwd);
        if (!wslCwd) {
          writeFileSync(
            runOptions.outputPath,
            `refused: cwd is not a Windows drive path and cannot be mapped into WSL: ${runOptions.cwd}\n`,
          );
          return { exitCode: 1, outputPath: runOptions.outputPath };
        }
        // Agentbox cannot chdir into drvfs mounts; stage a native copy.
        const home = await resolveWslHome();
        const stagePath = home
          ? `${home}/.guildhall-stage/${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
          : undefined;
        const staged = stagePath
          ? await stageProjectWsl(runner, route.distro, wslCwd, stagePath, runOptions.timeoutMs)
          : false;
        if (!stagePath || !staged) {
          writeFileSync(
            runOptions.outputPath,
            `refused: could not stage a WSL-native copy of the project for the confined run (agentbox cannot chdir into drvfs paths); cwd: ${runOptions.cwd}\n`,
          );
          if (stagePath) {
            await runner('wsl.exe', ['-d', route.distro, '--', 'bash', '-lc', `rm -rf ${wslQuote(stagePath)}`], 30_000)
              .catch(() => undefined);
          }
          return { exitCode: 1, outputPath: runOptions.outputPath };
        }
        file = 'wsl.exe';
        args = [
          '-d', route.distro, '--', route.binaryPath,
          'run', '--json', '--project', stagePath, '--net', 'off', '--timeout', String(timeoutSec), '--', ...inner,
        ];
        cleanup = async () => {
          await runner('wsl.exe', ['-d', route.distro, '--', 'bash', '-lc', `rm -rf ${wslQuote(stagePath)}`], 30_000)
            .catch(() => undefined);
        };
      }

      // Runner owns the child process; an already-aborted signal refuses
      // before spawning. Mid-run aborts land via the runner's backstop
      // timeout (the caller races its own deadline the same way).
      let outcome: AgentboxRunResult;
      try {
        runOptions.signal?.throwIfAborted();
        outcome = await runner(file, args, runOptions.timeoutMs + 5_000);
      } finally {
        if (cleanup) await cleanup();
      }
      const parsed = parseNdjson(outcome.stdout, outcome.stderr);
      let exitCode: number;
      if (parsed.exitCode !== undefined) exitCode = parsed.exitCode;
      else if (outcome.timedOut) exitCode = 124;
      else if (outcome.code !== null && outcome.code !== 0) exitCode = outcome.code;
      else exitCode = 1; // No `exited` event: confinement unproven, fail closed.
      writeFileSync(runOptions.outputPath, parsed.output);
      const denied = parsed.deniedLines[0];
      return {
        exitCode,
        outputPath: runOptions.outputPath,
        ...(denied ? { denied: denied.slice(0, 300) } : {}),
      };
    },
  };
}
