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
import { spawnSync } from 'node:child_process';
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
  /** The result worktree, created on first use. */
  acquireResult(): Promise<WorkspaceHandle>;
  /**
   * Commit any uncommitted worker changes in the node's worktree onto its
   * branch, so `integrate` merges can see them. No-op when nothing changed
   * or the node has no worktree. `message` overrides the default commit
   * message (used for salvage commits on terminal failure); existing
   * callers pass none and are unchanged.
   */
  commitNodeWorktree(nodeId: string, message?: string): void;
  /**
   * Merge `branches` (in the given order) into the result branch. On
   * conflict the merge is aborted, the result branch is left untouched, and
   * the conflicting paths are returned.
   */
  mergeIntoResult(branches: readonly string[]): { conflicts: string[] };
  /** Remove every worktree this provider created in this process. Branches stay. */
  releaseAll(): Promise<void>;
}

interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

export function runGit(cwd: string, args: readonly string[]): GitResult {
  const result = spawnSync('git', [...args], { cwd, encoding: 'utf8' });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error ? String(result.error) : ''),
  };
}

function gitOrThrow(root: string, args: readonly string[]): GitResult {
  const result = runGit(root, args);
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed (${result.status}): ${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

/** True when `root` is inside a git work tree (provider auto-detection). */
export function isGitRepository(root: string): boolean {
  return runGit(root, ['rev-parse', '--is-inside-work-tree']).status === 0;
}

/**
 * True when the repo has at least one commit. A freshly initialized repo
 * has an unborn HEAD - there is no base to branch worktrees from, so the
 * plugin keeps the shared-tree behavior there (issue #12 edge).
 */
export function hasHead(root: string): boolean {
  return runGit(root, ['rev-parse', '--verify', '-q', 'HEAD']).status === 0;
}

export function createGitWorkspace(options: { root: string; runId: string }): GitWorkspace {
  const { root, runId } = options;
  const worktreesDir = join(root, '.guild', 'worktrees', runId);
  const acquired = new Map<string, string>(); // nodeId (or 'result') -> dir
  const madeBranches = new Set<string>();

  const dirFor = (key: string): string => join(worktreesDir, key);

  const branchForNode = (nodeId: string): string => `guild/${runId}/${nodeId}`;
  const resultBranch = (): string => `guild/${runId}/result`;

  function addWorktree(key: string, branch: string): string {
    const dir = dirFor(key);
    if (existsSync(dir)) {
      acquired.set(key, dir);
      return dir;
    }
    mkdirSync(worktreesDir, { recursive: true });
    const branchExists = runGit(root, ['rev-parse', '--verify', `refs/heads/${branch}`]).status === 0;
    if (branchExists) {
      gitOrThrow(root, ['worktree', 'add', dir, branch]);
    } else {
      gitOrThrow(root, ['worktree', 'add', '-b', branch, dir, 'HEAD']);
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

    async acquire(nodeId) {
      return { root: addWorktree(nodeId, branchForNode(nodeId)) };
    },

    async acquireResult() {
      return { root: addWorktree('result', resultBranch()) };
    },

    commitNodeWorktree(nodeId, message) {
      const dir = nodeId === 'result' ? acquired.get('result') : acquired.get(nodeId);
      if (!dir || !existsSync(dir)) return;
      runGit(dir, ['add', '-A']);
      const staged = runGit(dir, ['diff', '--cached', '--quiet']);
      if (staged.status === 0) return; // nothing to commit
      gitOrThrow(dir, ['commit', '-q', '-m', message ?? `guildhall(${runId}): node ${nodeId}`]);
    },

    mergeIntoResult(branches) {
      const resultDir = addWorktree('result', resultBranch());
      // Atomic per call: remember the pre-merge HEAD so a conflict resets
      // the result branch instead of leaving earlier merges half-applied.
      const startHead = runGit(resultDir, ['rev-parse', 'HEAD']).stdout.trim();
      const seen = new Set<string>();
      for (const branch of branches) {
        if (branch === resultBranch() || seen.has(branch)) continue;
        seen.add(branch);
        const merged = runGit(resultDir, ['merge', '--no-edit', branch]);
        if (merged.status !== 0) {
          const conflicts = runGit(resultDir, ['diff', '--name-only', '--diff-filter=U'])
            .stdout.split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .sort();
          runGit(resultDir, ['merge', '--abort']);
          if (startHead) runGit(resultDir, ['reset', '--hard', '-q', startHead]);
          return { conflicts };
        }
      }
      return { conflicts: [] };
    },

    async release(nodeId) {
      const dir = acquired.get(nodeId);
      if (!dir) return;
      acquired.delete(nodeId);
      if (existsSync(dir)) runGit(root, ['worktree', 'remove', '--force', dir]);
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
 * Branches an `integrate` node must merge, in topological order: every
 * construct ancestor's branch (dependencies first), then the result branch
 * itself stands in for nested integrate ancestors. Acyclic by plan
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
    if (id !== integrateId) order.push(id);
  };
  const root = byId.get(integrateId);
  if (root) {
    for (const dep of root.dependsOn) visit(dep);
  }
  return order;
}
