/**
 * Judging a node's report. The model's claim is never trusted: the done
 * command's exit status, the protected paths and the write set decide.
 * Pure; the adapter gathers the evidence and runs the command.
 * See docs/spec.md sections 5-7.
 */
import { matchesGlob } from './globs.ts';
import type { FailureReason, NodeSpec } from './types.ts';

export interface DoneEvidence {
  readonly command: string;
  readonly exitCode: number;
  /** Path to the stored output tail. */
  readonly outputPath: string;
}

export interface ReportClaim {
  readonly status: 'done' | 'failed';
  readonly summary: string;
}

export interface ReportInput {
  readonly spec: NodeSpec;
  readonly claim: ReportClaim;
  readonly done?: DoneEvidence;
  /** Paths changed in the workspace since dispatch. */
  readonly changedPaths: readonly string[];
  /**
   * Write sets of sibling nodes in the same run. In a shared tree a sibling
   * running in parallel legitimately changes its own files; those paths are
   * not this node's tampering. Protected paths still count regardless.
   */
  readonly siblingWrites?: readonly (readonly string[])[];
  /** True when the node ran in an isolated worktree. */
  readonly isolated: boolean;
  /**
   * True when the run executes inside a Sandbox port. Unsandboxed runs
   * always require independent review of a passing report (docs/spec.md
   * section 5): the deterministic gate is the only boundary, so a separate
   * read-only session must judge the result. Omitted means unsandboxed.
   */
  readonly sandboxed?: boolean;
}

export type ReportVerdict =
  | { readonly kind: 'done'; readonly needsReview: boolean }
  | { readonly kind: 'failed'; readonly reason: FailureReason; readonly note: string }
  | { readonly kind: 'tampered'; readonly note: string };

export function judgeReport(input: ReportInput): ReportVerdict {
  const { spec, claim } = input;

  const touchedProtected = input.changedPaths.filter((path) =>
    spec.protected.some((glob) => matchesGlob(glob, path)),
  );
  if (touchedProtected.length > 0) {
    return { kind: 'tampered', note: `protected paths changed: ${touchedProtected.join(', ')}` };
  }

  if (!input.isolated) {
    const sibling = input.siblingWrites ?? [];
    const outside = input.changedPaths.filter(
      (path) =>
        !spec.writes.some((glob) => matchesGlob(glob, path)) &&
        !sibling.some((writes) => writes.some((glob) => matchesGlob(glob, path))),
    );
    if (outside.length > 0) {
      return { kind: 'tampered', note: `changes outside the write set: ${outside.join(', ')}` };
    }
  }

  if (claim.status === 'failed') {
    return { kind: 'failed', reason: 'failed', note: claim.summary };
  }

  if (spec.done) {
    const done = input.done;
    if (!done) {
      return { kind: 'failed', reason: 'failed', note: 'done command was not run' };
    }
    if (done.command !== spec.done) {
      return { kind: 'failed', reason: 'failed', note: `done command did not match the plan: ${done.command}` };
    }
    if (done.exitCode !== 0) {
      return {
        kind: 'failed',
        reason: 'failed',
        note: `done command exited ${done.exitCode}; output: ${done.outputPath}`,
      };
    }
  }

  return {
    kind: 'done',
    needsReview: spec.risk === 'high' || spec.done === undefined || input.sandboxed !== true,
  };
}
