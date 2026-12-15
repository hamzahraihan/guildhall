/**
 * Plain `git worktree` Workspace provider (issue #12, docs/spec.md s15).
 *
 * The adapter detects a git repo at startup (config `integrations.workspace`
 * `auto`, the default) and injects this provider instead of the null
 * workspace: every write node gets its own worktree on branch
 * `guild/<runId>/<nodeId>`, so parallel constructs edit in isolation.
 * `integrate` nodes merge their dependencies' branches (plugin-side,
 * deterministic - the shell policy would refuse `git merge` anyway) into
 * `guild/<runId>/<nodeId>`'s sibling result branch `guild/<runId>/result`;
 * the result is never merged into the user's branch automatically.
 *
 * Worker changes are uncommitted in the worktree, so the tools layer commits
 * them onto the node branch at report time (`prepareBranch`); only then can
 * a merge see them. Branches are never deleted by Guildhall - worktrees are
 * removed on release/run finish and the branch names are listed in the run
 * summary, so a human finishes the job explicitly.
 *
 * Worktree dirs live under `<root>/.guild/worktrees/<runId>/`, which the
 * change tracking already filters out of the shared-tree status.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Plan } from '../core/types.ts';
import type { Workspace, WorkspaceHandle } from '../core/ports.ts';

export interface GitWorkspace extends Workspace {
  /** Branch for a node (`guild/<runId>/<nodeId>`; integrate nodes use the result branch). */
  branchFor(nodeId: string): string;
  /** The run's combined-result branch. */
  resultBranch(): string;
  /** Branches created so far (node branches acquired + the result branch once made). */
  branchNames(): readonly string[];
  /**
   * Commit sha of `branch` (default: the workspace HEAD), falling back to
   * HEAD when the named branch does not resolve yet. Null outside a git
   * repo or on an unborn HEAD. Optional on the interface so minimal fake
   * providers in tests stay valid; the real provider always implements it.
   */
  headSha?(branch?: string): Promise<string | null>;
  /** The result worktree, created on first use. */
  acquireResult(): Promise<WorkspaceHandle>;
  /**
   * Commit any uncommitted worker changes in the node's worktree onto its
   * branch, so `integrate` merges can see them. No-op when nothing changed
   * or the node has no worktree. `message` overrides the default commit
   * message (used for salvage commits on terminal failure); existing
   * callers pass none and are unchanged.
   */
  commitNodeWorktree(nodeId: string, message?: string): Promise<void>;
  /**
   * Merge `branches` (in the given order) into the result branch. On
   * conflict the merge is aborted, the result branch is left untouched, and
   * the conflicting paths are returned. A missing branch ref, or any other
   * merge failure with no conflicting paths, is a loud failure instead:
   * after the same abort/reset the returned promise rejects naming the
   * branch, because an empty conflict list would silently drop the merge.
   */
  mergeIntoResult(branches: readonly string[]): Promise<{ conflicts: string[] }>;
  /** Remove every worktree this provider created in this process. Branches stay. */
  releaseAll(): Promise<void>;
}

interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs one git invocation without blocking the event loop (the sandbox.ts
 * async-spawn pattern), keeping the old spawnSync semantics exactly:
 * utf8-decoded stdout/stderr, `status ?? 1`, and on spawn error
 * `{ status: 1, stdout: '', stderr: String(error) }`. No timeout is
 * imposed (the sync version had none either); `windowsHide: true` keeps
 * git's console window suppressed on Windows.
 */
export function runGit(cwd: string, args: readonly string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', [...args], { cwd, windowsHide: true, shell: false });
    } catch (error) {
      resolve({ status: 1, stdout: '', stderr: String(error) });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const settle = (result: GitResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: Error) => {
      settle({ status: 1, stdout: '', stderr: String(error) });
    });
    child.on('close', (code: number | null) => {
      settle({
        status: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

async function gitOrThrow(root: string, args: readonly string[]): Promise<GitResult> {
  const result = await runGit(root, args);
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed (${result.status}): ${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

/**
 * Synchronous one-shot probe kept ONLY for the plugin's setup-time
 * detection (`isGitRepository`/`hasHead` below): plugin.ts calls those
 * synchronously at startup and cannot await here, so they stay sync while
 * every operation path (`runGit`, acquire/commit/merge/release) is async.
 * One startup round-trip per process; never used inside tool calls.
 */
function runGitSyncProbe(cwd: string, args: readonly string[]): number {
  const result = spawnSync('git', [...args], { cwd, encoding: 'utf8', windowsHide: true });
  return result.status ?? 1;
}

/** True when `root` is inside a git work tree (provider auto-detection). */
export function isGitRepository(root: string): boolean {
  return runGitSyncProbe(root, ['rev-parse', '--is-inside-work-tree']) === 0;
}

/**
 * True when the repo has at least one commit. A freshly initialized repo
 * has an unborn HEAD - there is no base to branch worktrees from, so the
 * plugin keeps the shared-tree behavior there (issue #12 edge).
 */
export function hasHead(root: string): boolean {
  return runGitSyncProbe(root, ['rev-parse', '--verify', '-q', 'HEAD']) === 0;
}

/**
 * Resolve a commit sha in `root`: `branch` (`refs/heads/<branch>`) first,
 * then HEAD. Null when neither resolves (non-git root or unborn HEAD).
 */
export async function resolveHeadSha(root: string, branch?: string): Promise<string | null> {
  const refs = branch ? [`refs/heads/${branch}`, 'HEAD'] : ['HEAD'];
  for (const ref of refs) {
    const result = await runGit(root, ['rev-parse', '--verify', '-q', ref]);
    const sha = result.stdout.trim();
    if (result.status === 0 && sha) return sha;
  }
  return null;
}

/**
 * Merge `branches` (in the given order) into the worktree at `resultDir`,
 * which must already be checked out on `resultBranch`. The extracted body
 * of `GitWorkspace.mergeIntoResult` (same atomic-rollback semantics: on
 * conflict, or on a missing/non-conflicting failure, the result worktree
 * is reset to its pre-call HEAD) so the Antakarsa-backed provider can
 * merge its recorded `ak/*` branches through the identical code path.
 */
export async function mergeBranchesIntoWorktree(options: {
  resultDir: string;
  branches: readonly string[];
  resultBranch: string;
}): Promise<{ conflicts: string[] }> {
  const { resultDir, branches, resultBranch } = options;
  // Atomic per call: remember the pre-merge HEAD so a conflict resets
  // the result branch instead of leaving earlier merges half-applied.
  const startHead = (await runGit(resultDir, ['rev-parse', 'HEAD'])).stdout.trim();
  const seen = new Set<string>();
  for (const branch of branches) {
    if (branch === resultBranch || seen.has(branch)) continue;
    seen.add(branch);
    const exists = (await runGit(resultDir, ['rev-parse', '--verify', '-q', `${branch}^{commit}`])).status === 0;
    if (!exists) {
      if (startHead) await runGit(resultDir, ['reset', '--hard', '-q', startHead]);
      throw new Error(`integrate merge failed: branch ${branch} does not exist (missing branch ref)`);
    }
    const merged = await runGit(resultDir, ['merge', '--no-edit', branch]);
    if (merged.status !== 0) {
      const conflicts = (await runGit(resultDir, ['diff', '--name-only', '--diff-filter=U']))
        .stdout.split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .sort();
      await runGit(resultDir, ['merge', '--abort']);
      if (startHead) await runGit(resultDir, ['reset', '--hard', '-q', startHead]);
      if (conflicts.length === 0) {
        const detail = (merged.stderr || merged.stdout).trim();
        throw new Error(`integrate merge failed for branch ${branch}${detail ? `: ${detail}` : ''}`);
      }
      return { conflicts };
    }
  }
  return { conflicts: [] };
}

export function createGitWorkspace(options: { root: string; runId: string }): GitWorkspace {
  const { root, runId } = options;
  const worktreesDir = join(root, '.guild', 'worktrees', runId);
  const acquired = new Map<string, string>(); // nodeId (or 'result') -> dir
  const madeBranches = new Set<string>();

  const dirFor = (key: string): string => join(worktreesDir, key);

  const branchForNode = (nodeId: string): string => `guild/${runId}/${nodeId}`;
  const resultBranch = (): string => `guild/${runId}/result`;

  async function addWorktree(key: string, branch: string): Promise<string> {
    const dir = dirFor(key);
    if (existsSync(dir)) {
      acquired.set(key, dir);
      return dir;
    }
    mkdirSync(worktreesDir, { recursive: true });
    const branchExists = (await runGit(root, ['rev-parse', '--verify', `refs/heads/${branch}`])).status === 0;
    if (branchExists) {
      await gitOrThrow(root, ['worktree', 'add', dir, branch]);
    } else {
      await gitOrThrow(root, ['worktree', 'add', '-b', branch, dir, 'HEAD']);
    }
    madeBranches.add(branch);
    acquired.set(key, dir);
    return dir;
  }

  const workspace: GitWorkspace = {
    isolated: true,

    branchFor: branchForNode,
    resultBranch,
    branchNames: () => [...madeBranches].sort(),
    headSha: (branch) => resolveHeadSha(root, branch),

    async acquire(nodeId) {
      return { root: await addWorktree(nodeId, branchForNode(nodeId)) };
    },

    async acquireResult() {
      return { root: await addWorktree('result', resultBranch()) };
    },

    async commitNodeWorktree(nodeId, message) {
      const dir = nodeId === 'result' ? acquired.get('result') : acquired.get(nodeId);
      if (!dir || !existsSync(dir)) return;
      await runGit(dir, ['add', '-A']);
      const staged = await runGit(dir, ['diff', '--cached', '--quiet']);
      if (staged.status === 0) return; // nothing to commit
      await gitOrThrow(dir, ['commit', '-q', '-m', message ?? `guildhall(${runId}): node ${nodeId}`]);
    },

    async mergeIntoResult(branches) {
      const resultDir = await addWorktree('result', resultBranch());
      return mergeBranchesIntoWorktree({ resultDir, branches, resultBranch: resultBranch() });
    },

    async release(nodeId) {
      const dir = acquired.get(nodeId);
      if (!dir) return;
      acquired.delete(nodeId);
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

/**
 * Roles that never acquire a worktree, so no `guild/<run>/<node>` branch
 * ever exists for them. Plan roles are scout/construct/integrate; scout is
 * the read-only one. Chronicler is included defensively as the other
 * read-only agent id even though it cannot appear as a plan role.
 */
const READ_ONLY_ROLES: ReadonlySet<string> = new Set(['scout', 'chronicler']);

/**
 * Branches an `integrate` node must merge, in topological order: every
 * construct ancestor's branch (dependencies first), then the result branch
 * itself stands in for nested integrate ancestors. Read-only ancestors
 * (scout/chronicler) are excluded - they never acquire a worktree, so their
 * branch does not exist - but traversal still passes through them, so a
 * writing ancestor behind a scout is still merged. Acyclic by plan
 * validation; unknown ids are ignored defensively.
 */
export function mergeBranchOrder(plan: Plan, integrateId: string): string[] {
  const byId = new Map(plan.nodes.map((node) => [node.id, node]));
  const done = new Set<string>();
  const visiting = new Set<string>();
  const order: string[] = [];
  const visit = (id: string): void => {
    if (done.has(id) || visiting.has(id)) return;
    const node = byId.get(id);
    if (!node) return;
    visiting.add(id);
    for (const dep of node.dependsOn) visit(dep);
    visiting.delete(id);
    done.add(id);
    if (id !== integrateId && !READ_ONLY_ROLES.has(node.role)) order.push(id);
  };
  const root = byId.get(integrateId);
  if (root) {
    for (const dep of root.dependsOn) visit(dep);
  }
  return order;
}
