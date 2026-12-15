/**
 * Trust reporting and gate (backlog #3): per-bucket gate-proven one-shot
 * success rates derived purely from ledger event streams. Report-only by
 * default; the opt-in trust gate (`evaluateTrustGate`) withholds a brief
 * only when `trust.minOneShotRate` is configured (> 0) and the bucket has
 * at least `minSamples` settlements.
 *
 * A settlement enters the denominator only when it is gate-proven:
 * a `node_done` for a non-scout node with a `done` command, a passing
 * `gate_result` {exitCode: 0, tampered: false} for its latest attempt,
 * and provenance `direct` or `review-approved`. It enters the numerator
 * only when it is additionally one-shot within its segment: exactly one
 * dispatch and no `node_failed` before the settlement. Segments restart
 * at `run_epoch` boundaries and at `node_amended` fingerprint changes —
 * attempt numbers carry over both, so they are never used here.
 *
 * Arbiter-disabled settlements never count (circularity guard: a node
 * settled without independent review provides no evidence of trust).
 * Scouts and nodes without `done` have no deterministic gate evidence
 * and are excluded entirely, as are unsettled and failed nodes.
 *
 * Provenance comes from the optional structured `node_done` payload
 * field when present. Legacy ledgers without it fall back to the
 * settlement-window note texts the adapter has always written:
 * `review approved by …` (review-approved) and
 * `review unavailable (arbiter is disabled)…` (arbiter-disabled);
 * no matching note means a direct settlement.
 *
 * Pure and host-free, like tiers.ts `providerFailureCounts`.
 */
import type { LedgerEvent, NodeDoneProvenance } from './ledger/events.ts';
import type { NodeSpec, Risk, Role, Tier } from './types.ts';

export interface TrustBucketFields {
  /** Plan/run name: the bucket's plan component. */
  readonly plan: string;
  readonly nodeId: string;
  readonly fingerprint: string;
  readonly role: Role;
  readonly tier: Tier;
  readonly risk: Risk;
}

export interface OneShotRate {
  readonly oneShot: number;
  readonly settled: number;
}

export interface TrustRun {
  /** Plan/run name for the bucket (see deriveTrustPlanName). */
  readonly name: string;
  readonly events: readonly LedgerEvent[];
}

/** Stable bucket key over the full (plan, nodeId, fingerprint, role, tier, risk) tuple. */
export function trustBucketKey(fields: TrustBucketFields): string {
  return [fields.plan, fields.nodeId, fields.fingerprint, fields.role, fields.tier, fields.risk].join('\u001f');
}

/** Minimum eligible settlements before the trust gate makes a decision. */
export const DEFAULT_TRUST_MIN_SAMPLES = 5;

/** Opt-in trust-gate config (config `trust`); unset/`0` rate = gate off. */
export interface TrustGateConfig {
  readonly minOneShotRate?: number;
  readonly minSamples?: number;
}

export type TrustGateDecision = 'off' | 'insufficient' | 'pass' | 'breach';

/**
 * Pure trust-gate evaluator. `off` when no threshold is configured or it is
 * explicitly 0; `insufficient` (pass through, no decision) below
 * `minSamples` settlements; `breach` iff settled >= minSamples and
 * oneShot/settled is strictly below `minOneShotRate` (equality passes).
 */
export function evaluateTrustGate(
  rate: OneShotRate | undefined,
  cfg: TrustGateConfig | undefined,
): TrustGateDecision {
  const threshold = cfg?.minOneShotRate;
  if (threshold === undefined || threshold <= 0) return 'off';
  const minSamples = cfg?.minSamples ?? DEFAULT_TRUST_MIN_SAMPLES;
  if (!rate || rate.settled < minSamples) return 'insufficient';
  return rate.oneShot / rate.settled < threshold ? 'breach' : 'pass';
}

/** The one status line for a node: `trust <id>: one-shot <o>/<n> (n=<n>)`, `-` at n=0. */
export function formatTrustLine(nodeId: string, rate: OneShotRate | undefined): string {
  if (!rate || rate.settled === 0) return `trust ${nodeId}: one-shot - (n=0)`;
  return `trust ${nodeId}: one-shot ${rate.oneShot}/${rate.settled} (n=${rate.settled})`;
}

/**
 * Plan name from a plan file path: the basename minus a trailing `.md`.
 * Splits on both separators because ledgers may carry Windows paths.
 */
export function planNameFromPath(path: string): string | undefined {
  const segments = path.split(/[\\/]/).filter((segment) => segment !== '');
  const last = segments[segments.length - 1];
  if (last === undefined) return undefined;
  const name = last.endsWith('.md') ? last.slice(0, -'.md'.length) : last;
  return name === '' ? undefined : name;
}

/**
 * The plan/run name a run's events belong to: the planPath of its first
 * `run_started` (so sibling run directories for the same plan accumulate
 * into one bucket), else `fallback` (typically the run directory name).
 */
export function deriveTrustPlanName(events: readonly LedgerEvent[], fallback: string): string {
  for (const event of events) {
    if (event.type !== 'run_started') continue;
    const planPath = (event.payload as { planPath?: unknown } | undefined)?.planPath;
    if (typeof planPath === 'string') {
      const name = planNameFromPath(planPath);
      if (name !== undefined) return name;
    }
    break;
  }
  return fallback;
}

interface SegmentTracker {
  spec?: NodeSpec;
  fingerprint: string;
  dispatches: number;
  failed: boolean;
  /** Passing gate_result seen since the latest dispatch in this segment. */
  gatePassed: boolean;
  /** Note texts since the latest dispatch in this segment (legacy provenance). */
  notes: string[];
}

function freshTracker(): SegmentTracker {
  return { fingerprint: '', dispatches: 0, failed: false, gatePassed: false, notes: [] };
}

function resetSegment(tracker: SegmentTracker): void {
  tracker.dispatches = 0;
  tracker.failed = false;
  tracker.gatePassed = false;
  tracker.notes = [];
}

function recordOf(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
}

function legacyProvenance(notes: readonly string[]): NodeDoneProvenance {
  let provenance: NodeDoneProvenance = 'direct';
  for (const text of notes) {
    if (text.startsWith('review unavailable (arbiter is disabled)')) {
      provenance = 'arbiter-disabled';
    } else if (text.startsWith('review approved by ')) {
      provenance = 'review-approved';
    }
  }
  return provenance;
}

function structuredProvenance(value: unknown): NodeDoneProvenance | undefined {
  return value === 'direct' || value === 'review-approved' || value === 'arbiter-disabled' ? value : undefined;
}

/**
 * Aggregate one-shot rates over every run stream, keyed by trustBucketKey.
 * Runs sharing a bucket `name` accumulate into one rate.
 */
export function oneShotRates(runs: ReadonlyArray<TrustRun>): Map<string, OneShotRate> {
  const rates = new Map<string, { oneShot: number; settled: number }>();

  for (const run of runs) {
    const events = [...run.events].sort((a, b) => a.seq - b.seq);
    const trackers = new Map<string, SegmentTracker>();
    const trackerFor = (id: string): SegmentTracker => {
      let tracker = trackers.get(id);
      if (!tracker) {
        tracker = freshTracker();
        trackers.set(id, tracker);
      }
      return tracker;
    };

    for (const event of events) {
      const payload = recordOf(event.payload);
      switch (event.type) {
        case 'run_epoch':
          for (const tracker of trackers.values()) resetSegment(tracker);
          break;
        case 'node_added':
        case 'node_amended': {
          const spec = payload.spec as NodeSpec | undefined;
          if (!spec || typeof spec.id !== 'string') break;
          const fingerprint = typeof payload.fingerprint === 'string' ? payload.fingerprint : '';
          const tracker = trackerFor(spec.id);
          // A fingerprint change starts a new segment (amendment semantics);
          // a re-add with the same fingerprint does not.
          if (tracker.spec !== undefined && fingerprint !== tracker.fingerprint) resetSegment(tracker);
          tracker.spec = spec;
          tracker.fingerprint = fingerprint;
          break;
        }
        case 'node_removed':
          if (typeof payload.id === 'string') trackers.delete(payload.id);
          break;
        case 'node_dispatched': {
          if (typeof payload.id !== 'string') break;
          const tracker = trackerFor(payload.id);
          tracker.dispatches += 1;
          // A new attempt needs its own gate evidence and provenance window.
          tracker.gatePassed = false;
          tracker.notes = [];
          break;
        }
        case 'node_failed': {
          if (typeof payload.id !== 'string') break;
          trackerFor(payload.id).failed = true;
          break;
        }
        case 'gate_result': {
          if (typeof payload.id !== 'string') break;
          const tracker = trackerFor(payload.id);
          // Only gate evidence for the current attempt counts: the report
          // that produced it followed the latest dispatch.
          if (tracker.dispatches > 0) {
            tracker.gatePassed = payload.exitCode === 0 && payload.tampered === false;
          }
          break;
        }
        case 'note_added': {
          if (typeof payload.nodeId !== 'string' || typeof payload.text !== 'string') break;
          trackerFor(payload.nodeId).notes.push(payload.text);
          break;
        }
        case 'node_done': {
          if (typeof payload.id !== 'string') break;
          const tracker = trackers.get(payload.id);
          if (!tracker) break;
          const spec = tracker.spec;
          // Structured provenance wins; legacy streams fall back to notes.
          const provenance =
            structuredProvenance(payload.provenance) ?? legacyProvenance(tracker.notes);
          const eligible =
            spec !== undefined &&
            spec.role !== 'scout' &&
            spec.done !== undefined &&
            spec.done !== '' &&
            tracker.gatePassed &&
            (provenance === 'direct' || provenance === 'review-approved');
          if (eligible && spec) {
            const key = trustBucketKey({
              plan: run.name,
              nodeId: spec.id,
              fingerprint: tracker.fingerprint,
              role: spec.role,
              tier: spec.tier,
              risk: spec.risk,
            });
            const rate = rates.get(key) ?? { oneShot: 0, settled: 0 };
            rate.settled += 1;
            if (tracker.dispatches === 1 && !tracker.failed) rate.oneShot += 1;
            rates.set(key, rate);
          }
          // A settlement ends its segment's accounting: a duplicate or
          // post-settlement dispatch starts from zero gate evidence.
          resetSegment(tracker);
          break;
        }
        default:
          break;
      }
    }
  }

  return rates;
}
