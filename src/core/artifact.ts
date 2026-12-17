/**
 * Typed run artifact (backlog #2): the pure builder behind
 * `.guild/runs/<runId>/summary.json`, written at run finish.
 *
 * Versioning: `schemaVersion` is an integer major starting at 1. Within a
 * major, changes are additive-only (new optional fields; never remove,
 * rename, retype or narrow an existing field), so existing consumers keep
 * working. A summary with no `schemaVersion` is legacy v0. A higher,
 * unknown version is reported as-is by `runSummarySchemaVersion` - offline
 * readers treat it as opaque rather than crashing (mirrors the ledger's
 * accept-<=own rule, softened for files read offline).
 *
 * PR creation is deliberately not part of this shape yet (`pullRequest`
 * stays absent): there is no push/remote surface in the adapter, so
 * creating one is deferred rather than stubbed with an unused config key.
 */
import { classifyDoneCommand } from './done-policy.ts';
import { gateCounts, type GateLayerCounts } from './gate-report.ts';
import type { GateLayer, LedgerEvent } from './ledger/events.ts';
import type { TriggerSource } from './trigger.ts';
import type { FailureReason, NodeSpec, NodeStateName, Tier } from './types.ts';

export const SUMMARY_SCHEMA_VERSION = 1;

/** One node's final summary entry: the legacy v0 fields, unchanged. */
export interface RunSummaryNode {
  readonly state: NodeStateName;
  readonly attempts: number;
  readonly tokens: number;
  readonly reason?: FailureReason;
}

/** The last `gate_result` recorded for one node. */
export interface GatePerNodeResult {
  readonly exitCode: number;
  readonly tampered: boolean;
  readonly layer: GateLayer;
  readonly evidencePath?: string;
}

export interface RunSummaryGates {
  /** `gateCounts([{ name: runId, events }])` over this run's ledger. */
  readonly counts: GateLayerCounts;
  /** Last gate result per node id. */
  readonly perNode: Readonly<Record<string, GatePerNodeResult>>;
}

export interface RunSummary {
  readonly schemaVersion: typeof SUMMARY_SCHEMA_VERSION;
  readonly artifactId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly headSha: string | null;
  readonly finishedAt: string;
  readonly quest: boolean;
  readonly nodes: Readonly<Record<string, RunSummaryNode>>;
  readonly tokens: number;
  readonly degradations: readonly string[];
  readonly resultBranch: string | null;
  readonly branches: readonly string[];
  readonly gates: RunSummaryGates;
  /** Deferred (backlog #2): no push/remote surface exists yet, so absent. */
  readonly pullRequest?: string;
  /**
   * External-trigger provenance (backlog #2 remainder): the delivery values
   * the envelope requested, recorded at seed time. Absent for non-trigger
   * runs, so every existing summary keeps its exact shape.
   */
  readonly trigger?: RunSummaryTrigger;
}

/**
 * What a signed trigger delivery asked for: recorded, never applied. `tier`
 * and `label` appear only when the envelope carried them.
 */
export interface RunSummaryTrigger {
  readonly deliveryId: string;
  readonly source: TriggerSource;
  readonly tier?: Tier;
  readonly label?: string;
}

export interface ArtifactIdInput {
  readonly runId: string;
  /** Execution epoch; absent means 0 (a ledger that predates epochs). */
  readonly epoch?: number;
  readonly headSha?: string | null;
  readonly finishedAt: string | number | Date;
}

/**
 * `<runId>@e<epoch>#<headShaShort|nohead>#<finishedAtCompact>`, e.g.
 * `run1@e0#abc1234#20261214T120000Z`. Pure and deterministic.
 */
export function buildArtifactId(input: ArtifactIdInput): string {
  const epoch = Math.trunc(input.epoch ?? 0);
  const headShort = input.headSha ? input.headSha.slice(0, 7) : 'nohead';
  const date = input.finishedAt instanceof Date ? input.finishedAt : new Date(input.finishedAt);
  const compact = Number.isNaN(date.getTime())
    ? String(input.finishedAt).replace(/[^0-9A-Za-z]/g, '')
    : date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${input.runId}@e${epoch}#${headShort}#${compact}`;
}

/** Schema version of a parsed summary: absent (or unusable) means legacy v0. */
export function runSummarySchemaVersion(summary: unknown): number {
  if (summary === null || typeof summary !== 'object') return 0;
  const version = (summary as { schemaVersion?: unknown }).schemaVersion;
  return typeof version === 'number' && Number.isFinite(version) ? version : 0;
}

const GATE_LAYERS: readonly GateLayer[] = ['static-analysis', 'verification', 'script', 'unknown'];

function storedLayer(value: unknown): GateLayer | undefined {
  return typeof value === 'string' && (GATE_LAYERS as readonly string[]).includes(value)
    ? (value as GateLayer)
    : undefined;
}

function recordOf(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
}

/** Last `gate_result` per node, replayed in seq order like `gateCounts`. */
function lastGateByNode(events: readonly LedgerEvent[]): Record<string, GatePerNodeResult> {
  const doneByNode = new Map<string, string | undefined>();
  const perNode: Record<string, GatePerNodeResult> = {};
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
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
        const layer =
          storedLayer(payload.layer) ?? classifyDoneCommand(doneByNode.get(payload.id) ?? '');
        perNode[payload.id] = {
          exitCode: typeof payload.exitCode === 'number' ? payload.exitCode : 0,
          tampered: payload.tampered === true,
          layer,
          ...(typeof payload.evidencePath === 'string' ? { evidencePath: payload.evidencePath } : {}),
        };
        break;
      }
      default:
        break;
    }
  }
  return perNode;
}

const TRIGGER_SOURCES: readonly string[] = ['webhook', 'cron', 'issue'];
const TRIGGER_TIERS: readonly string[] = ['fast', 'standard', 'deep'];

/** Stored trigger source, or undefined when absent/unrecognised (like `storedLayer`). */
function storedSource(value: unknown): TriggerSource | undefined {
  return typeof value === 'string' && TRIGGER_SOURCES.includes(value) ? (value as TriggerSource) : undefined;
}

function storedTier(value: unknown): Tier | undefined {
  return typeof value === 'string' && TRIGGER_TIERS.includes(value) ? (value as Tier) : undefined;
}

/**
 * Trigger provenance from the first `run_started` that carries a usable one.
 * Defensive like `storedLayer`: an absent or malformed value degrades to no
 * trigger (or a trigger without the malformed optional) instead of throwing.
 */
function triggerFromEvents(events: readonly LedgerEvent[]): RunSummaryTrigger | undefined {
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.type !== 'run_started') continue;
    const trigger = recordOf(recordOf(event.payload)['trigger']);
    const deliveryId = trigger['deliveryId'];
    const source = storedSource(trigger['source']);
    if (typeof deliveryId !== 'string' || deliveryId === '' || source === undefined) continue;
    const tier = storedTier(trigger['tier']);
    const label = trigger['label'];
    return {
      deliveryId,
      source,
      ...(tier ? { tier } : {}),
      ...(typeof label === 'string' ? { label } : {}),
    };
  }
  return undefined;
}

export interface BuildRunSummaryInput {
  readonly runId: string;
  readonly finishedAt: string;
  readonly quest?: boolean;
  readonly epoch?: number;
  readonly headSha?: string | null;
  readonly tokens: number;
  readonly degradations: readonly string[];
  readonly resultBranch?: string | null;
  readonly branches: readonly string[];
  readonly nodes: Readonly<Record<string, RunSummaryNode>>;
  /** This run's ledger events (for the gates aggregate); absent = no gates. */
  readonly events?: readonly LedgerEvent[];
}

/**
 * Build the v1 summary. Legacy fields keep their exact names and types;
 * `schemaVersion`, `artifactId`, `epoch`, `headSha` and `gates` are the
 * additive v1 fields.
 */
export function buildRunSummary(input: BuildRunSummaryInput): RunSummary {
  const epoch = Math.trunc(input.epoch ?? 0);
  const headSha = input.headSha ?? null;
  const events = input.events ?? [];
  const trigger = triggerFromEvents(events);
  const nodes: Record<string, RunSummaryNode> = {};
  for (const id of Object.keys(input.nodes).sort()) {
    const node = input.nodes[id]!;
    nodes[id] = {
      state: node.state,
      attempts: node.attempts,
      tokens: node.tokens,
      ...(node.reason ? { reason: node.reason } : {}),
    };
  }
  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    artifactId: buildArtifactId({ runId: input.runId, epoch, headSha, finishedAt: input.finishedAt }),
    runId: input.runId,
    epoch,
    headSha,
    finishedAt: input.finishedAt,
    quest: input.quest ?? false,
    nodes,
    tokens: input.tokens,
    degradations: [...input.degradations],
    resultBranch: input.resultBranch ?? null,
    branches: [...input.branches],
    gates: {
      counts: gateCounts([{ name: input.runId, events: [...events] }]),
      perNode: lastGateByNode(events),
    },
    ...(trigger ? { trigger } : {}),
  };
}
