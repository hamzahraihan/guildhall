/**
 * Gate layer report (backlog #7, part A): pure replay aggregating
 * `gate_result` counts by layer over ledger event streams.
 *
 * A gate's layer is its stored optional `layer` (stamped by producers via
 * `classifyDoneCommand` in done-policy.ts) when present and valid;
 * otherwise it is derived from the contemporaneous `spec.done` tracked
 * from `node_added`/`node_amended` events at that point in the stream, so
 * an amendment never reclassifies earlier gates. Anything else is
 * `unknown`. Pure and host-free, like trust.ts.
 */
import { classifyDoneCommand } from './done-policy.ts';
import type { GateLayer, LedgerEvent } from './ledger/events.ts';
import type { NodeSpec } from './types.ts';

export interface GateRun {
  readonly name: string;
  readonly events: readonly LedgerEvent[];
}

export type GateLayerCounts = Record<GateLayer, number> & { readonly total: number };

const GATE_LAYERS: readonly GateLayer[] = ['static-analysis', 'verification', 'script', 'unknown'];

function storedLayer(value: unknown): GateLayer | undefined {
  return typeof value === 'string' && (GATE_LAYERS as readonly string[]).includes(value)
    ? (value as GateLayer)
    : undefined;
}

function recordOf(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
}

export function gateCounts(runs: ReadonlyArray<GateRun>): GateLayerCounts {
  const counts: Record<GateLayer, number> = { 'static-analysis': 0, verification: 0, script: 0, unknown: 0 };
  let total = 0;

  for (const run of runs) {
    const doneByNode = new Map<string, string | undefined>();
    const events = [...run.events].sort((a, b) => a.seq - b.seq);
    for (const event of events) {
      const payload = recordOf(event.payload);
      switch (event.type) {
        case 'node_added':
        case 'node_amended': {
          const spec = payload.spec as NodeSpec | undefined;
          if (spec && typeof spec.id === 'string') doneByNode.set(spec.id, spec.done);
          break;
        }
        case 'node_removed':
          if (typeof payload.id === 'string') doneByNode.delete(payload.id);
          break;
        case 'gate_result': {
          if (typeof payload.id !== 'string') break;
          const layer = storedLayer(payload.layer) ?? classifyDoneCommand(doneByNode.get(payload.id) ?? '');
          counts[layer] += 1;
          total += 1;
          break;
        }
        default:
          break;
      }
    }
  }

  return { ...counts, total };
}

/** The one aggregate gate line for status, all four keys always present. */
export function formatGateLine(counts: GateLayerCounts): string {
  return `gates: static-analysis=${counts['static-analysis']} verification=${counts.verification} script=${counts.script} unknown=${counts.unknown}`;
}
