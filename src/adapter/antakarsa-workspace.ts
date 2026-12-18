/**
 * Antakarsa-backed Workspace provider (preferred under
 * `integrations.workspace: "auto"` when detected, forced by "antakarsa";
 * docs/spec.md s15).
 *
 * Runtime channel: the adapter spawns the Antakarsa CLI in `attach` mode —
 * never `launch` (that would start an agent), never in-process MCP (the
 * `antakarsa-mcp` binary refuses `create-task`), and never direct writes to
 * Antakarsa's private SQLite store. Antakarsa creates the worktree and an
 * `ak/<slug>` branch; Guildhall records the ACTUAL branch it returns
 * (Antakarsa hardcodes the `ak/` prefix and folds names to a slug, so the
 * plain-git `guild/<runId>/<nodeId>` branch naming is impossible through
 * `create-task`). Task names are `guild-<runId>-<nodeId>`, slugged the same
 * way Antakarsa slugs them, so pre-acquire `branchFor` guesses match unless
 * Antakarsa allocates a collision suffix (`-2`, `-3`, ...), which is then
 * recorded and reported.
 *
 * Everything after creation stays plain git, exactly like the plain-git
 * provider: commits inside the worktree (with any `.ak/` paths unstaged,
 * so an Antakarsa DB can never land on a node branch), merging the recorded
 * `ak/*` branches into the plain-git `guild/<runId>/result` worktree, and
 * release via `git worktree remove --force` only — Antakarsa's own task
 * removal also deletes the branch, which Guildhall never does (branches
 * stay listed in the run summary, retained Antakarsa rows aside).
 *
 * Spike-verified against the Antakarsa source: `--worktree-root` is honored
 * (per-call override wins, worktrees are `<root>/worktree-<slug>`), so callers
 * pass `<repo>/.guild/worktrees/<runId>` to keep one worktree home; an
 * inside-repo root is gitignored by Antakarsa (a rule is appended only when
 * the root is not already ignored). `create-task` branches from the current
 * branch and refuses a detached HEAD, so the plugin falls back to plain git
 * there instead of selecting this provider.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createGitWorkspace, runGit, type GitWorkspace } from './workspace.ts';

export interface AntakarsaDetection {
  readonly binary: string;
  readonly version?: string;
}

export interface AntakarsaProbeResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a short probe command; injectable for tests. Never throws. */
export type AntakarsaProbe = (
  file: string,
  args: readonly string[],
) => AntakarsaProbeResult | Promise<AntakarsaProbeResult>;

export interface AntakarsaRunResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the Antakarsa CLI (create-task); injectable for tests. Never throws on spawn failure. */
export type AntakarsaRunner = (
  file: string,
  args: readonly string[],
  cwd: string,
) => Promise<AntakarsaRunResult>;

function spawnCollect(
  file: string,
  args: readonly string[],
  cwd: string | undefined,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, [...args], { cwd, windowsHide: true, shell: false });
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

const defaultProbe: AntakarsaProbe = (file, args) => spawnCollect(file, args, undefined);

function defaultRunner(file: string, args: readonly string[], cwd: string): Promise<AntakarsaRunResult> {
  return spawnCollect(file, args, cwd).then((result) => ({
    status: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  }));
}

function parseVersion(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { binary_version?: unknown };
    if (typeof parsed.binary_version === 'string' && parsed.binary_version !== '') return parsed.binary_version;
  } catch {
    // Fall through to the plain-text shape.
  }
  return /(\d+\.\d+\.\d+)/.exec(text)?.[1];
}

let cachedDetection: AntakarsaDetection | undefined | null = null;

/**
 * Find a usable Antakarsa console binary: `<binary> --version --json` must
 * succeed AND `create-task --help` must answer (proving the console binary,
 * not the GUI/MCP sibling that refuses `create-task`, and creating nothing).
 * The default-probe result is cached per process; an injected probe bypasses
 * the cache. Never throws; undefined means the caller falls back to the
 * plain-git provider.
 */
export async function detectAntakarsa(
  options: { probe?: AntakarsaProbe; binary?: string } = {},
): Promise<AntakarsaDetection | undefined> {
  if (!options.probe && cachedDetection !== null) return cachedDetection;
  const detected = await detectAntakarsaUncached(options);
  if (!options.probe) cachedDetection = detected;
  return detected;
}

async function detectAntakarsaUncached(
  options: { probe?: AntakarsaProbe; binary?: string },
): Promise<AntakarsaDetection | undefined> {
  const probe = options.probe ?? defaultProbe;
  const binary = options.binary ?? 'antakarsa';
  try {
    const versionResult = await probe(binary, ['--version', '--json']);
    if (versionResult.status !== 0) return undefined;
    const version = parseVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
    if (!version) return undefined;
    const help = await probe(binary, ['create-task', '--help']);
    if (help.status !== 0) return undefined;
    if (!`${help.stdout}\n${help.stderr}`.includes('create-task')) return undefined;
    return { binary, version };
  } catch {
    return undefined;
  }
}

/**
 * True when HEAD is detached. Antakarsa branches from the current branch and
 * refuses detached HEAD, while the plain-git provider's HEAD-based worktree
 * add tolerates it — so the plugin must not select this provider there.
 */
export async function isDetachedHead(root: string): Promise<boolean> {
  return (await runGit(root, ['symbolic-ref', '-q', 'HEAD'])).status !== 0;
}

/** Antakarsa's slug folding for the `guild-<runId>-<nodeId>` task name. */
function slugFor(runId: string, nodeId: string): string {
  const slug = `guild-${runId}-${nodeId}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) throw new Error(`antakarsa workspace: node id ${nodeId} produces an empty task slug`);
  return slug;
}

export interface AntakarsaWorkspaceOptions {
  readonly root: string;
  readonly runId: string;
  /** Antakarsa binary name/path (default `antakarsa`, resolved via PATH). */
  readonly binary?: string;
  /** Test seam: replaces the real CLI spawn. */
  readonly runner?: AntakarsaRunner;
}

export function createAntakarsaWorkspace(options: AntakarsaWorkspaceOptions): GitWorkspace {
  const { root, runId } = options;
  const binary = options.binary ?? 'antakarsa';
  const runner = options.runner ?? defaultRunner;
  const worktreesDir = join(root, '.guild', 'worktrees', runId);
  // The result worktree/branch stay plain-git (basename `result` is the
  // salvage keying invariant in tools.ts); only node worktrees are Antakarsa's.
  const resultWorkspace = createGitWorkspace({ root, runId });
  const acquired = new Map<string, string>(); // nodeId (or 'result') -> dir
  const branchesByNode = new Map<string, string>(); // nodeId -> actual ak/* branch (kept after release)
  const madeBranches = new Set<string>();

  const guessBranchFor = (nodeId: string): string => `ak/${slugFor(runId, nodeId)}`;

  const workspace: GitWorkspace = {
    isolated: true,

    branchFor(nodeId) {
      if (nodeId === 'result') return resultWorkspace.resultBranch();
      return branchesByNode.get(nodeId) ?? guessBranchFor(nodeId);
    },
    resultBranch: () => resultWorkspace.resultBranch(),
    branchNames: () => [...madeBranches].sort(),

    async acquire(nodeId) {
      const existing = acquired.get(nodeId);
      if (existing) return { root: existing };
      const slug = slugFor(runId, nodeId);
      const args = [
        'create-task',
        '--repo', root,
        '--name', slug,
        '--mode', 'attach',
        '--json',
        '--worktree-root', worktreesDir,
        '--prompt', `guildhall(${runId}): node ${nodeId}`,
      ];
      const result = await runner(binary, args, root);
      if (result.status !== 0) {
        const detail = (result.stderr || result.stdout).trim();
        throw new Error(
          `antakarsa create-task failed for node ${nodeId} (${result.status})${detail ? `: ${detail}` : ''}`,
        );
      }
      let parsed: { task_id?: unknown; worktree_path?: unknown; branch?: unknown };
      try {
        parsed = JSON.parse(result.stdout) as typeof parsed;
      } catch {
        throw new Error(`antakarsa create-task for node ${nodeId} returned unparseable output: ${result.stdout.trim()}`);
      }
      const worktreePath = parsed.worktree_path;
      const branch = parsed.branch;
      if (typeof worktreePath !== 'string' || worktreePath === '' || typeof branch !== 'string' || branch === '') {
        throw new Error(`antakarsa create-task for node ${nodeId} returned no worktree_path/branch: ${result.stdout.trim()}`);
      }
      acquired.set(nodeId, worktreePath);
      branchesByNode.set(nodeId, branch);
      madeBranches.add(branch);
      return { root: worktreePath };
    },

    async acquireResult() {
      const handle = await resultWorkspace.acquireResult();
      acquired.set('result', handle.root);
      madeBranches.add(resultWorkspace.resultBranch());
      return handle;
    },

    async commitNodeWorktree(nodeId, message) {
      if (nodeId === 'result') {
        await resultWorkspace.commitNodeWorktree('result', message);
        return;
      }
      const dir = acquired.get(nodeId);
      if (!dir || !existsSync(dir)) return;
      await runGit(dir, ['add', '-A']);
      // Exclude every `.ak/` path component from the commit: Antakarsa's DB
      // must never be staged onto a node branch. Unstage (index back to
      // HEAD for those paths, working tree untouched), never delete files.
      const staged = await runGit(dir, ['diff', '--cached', '--name-only', '-z']);
      const akPaths = staged.stdout.split('\0').filter((p) => p !== '' && p.split('/').includes('.ak'));
      if (akPaths.length > 0) {
        await runGit(dir, ['restore', '--staged', '--', ...akPaths]);
      }
      const quiet = await runGit(dir, ['diff', '--cached', '--quiet']);
      if (quiet.status === 0) return; // nothing to commit
      const committed = await runGit(dir, ['commit', '-q', '-m', message ?? `guildhall(${runId}): node ${nodeId}`]);
      if (committed.status !== 0) {
        throw new Error(
          `git commit failed (${committed.status}): ${(committed.stderr || committed.stdout).trim()}`,
        );
      }
    },

    async mergeIntoResult(branches) {
      const result = await resultWorkspace.mergeIntoResult(branches);
      madeBranches.add(resultWorkspace.resultBranch());
      return result;
    },

    async release(nodeId) {
      if (nodeId === 'result') {
        acquired.delete('result');
        await resultWorkspace.release('result');
        return;
      }
      const dir = acquired.get(nodeId);
      if (!dir) return;
      acquired.delete(nodeId);
      // Plain-git removal only: branches stay, and Antakarsa's attached task
      // row is left as-is (read-side reconciliation is not our business).
      if (existsSync(dir)) await runGit(root, ['worktree', 'remove', '--force', dir]);
    },

    async releaseAll() {
      for (const key of [...acquired.keys()]) {
        await workspace.release(key);
      }
    },
  };
  return workspace;
}
