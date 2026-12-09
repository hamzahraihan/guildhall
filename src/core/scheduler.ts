/**
 * Write-set scheduling for the shared tree (Workspace.isolated is false).
 * See docs/spec.md section 15. Core branches on capability flags, never tool names.
 */
import { anyOverlap } from './globs.ts';

export interface WritableNode {
  id: string;
  /** Scouts are read-only and always run in parallel. */
  readOnly: boolean;
  writes: readonly string[];
}

/**
 * Pick which ready nodes may be dispatched now, in id order.
 * In an isolated workspace everything may run. In a shared tree, two writers
 * with overlapping write sets never run at the same time - including two that
 * are both ready in this same batch.
 */
export function pickDispatchable(
  ready: readonly WritableNode[],
  running: readonly WritableNode[],
  isolated: boolean,
): string[] {
  const ordered = [...ready].sort((a, b) => a.id.localeCompare(b.id));
  if (isolated) return ordered.map((node) => node.id);

  const activeWriters: WritableNode[] = running.filter((node) => !node.readOnly);
  const picked: string[] = [];
  for (const node of ordered) {
    if (node.readOnly) {
      picked.push(node.id);
      continue;
    }
    const conflicts =
      activeWriters.some((other) => anyOverlap(node.writes, other.writes)) ||
      picked.some((id) => {
        const other = ordered.find((candidate) => candidate.id === id);
        return other !== undefined && anyOverlap(node.writes, other.writes);
      });
    if (!conflicts) picked.push(node.id);
  }
  return picked;
}
