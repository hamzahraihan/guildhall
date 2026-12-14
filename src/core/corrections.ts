/**
 * Correction detector (backlog #7, part B): DETECTOR ONLY. Pure replay
 * over ledger event streams surfacing nodes whose identical deterministic
 * verdict-format failure note repeats within one fingerprint segment.
 *
 * Promotion stays planner/human via `/plan`: this module never writes the
 * ledger, generates a script, or records a promotion event. The status
 * line only suggests "consider a script node".
 *
 * Which notes count: only the deterministic verdict formats the judge
 * writes in src/core/report.ts (protected-path, outside-write-set, and
 * the done-command verdicts). Variable parts are normalized into a
 * template bucket — touched paths collapse to `*`, and the done output
 * path collapses to `*` — but the exit code is kept in the bucket because
 * report.ts formats it into the note text, so `exited 1` and `exited 2`
 * are different buckets. Worker free-text summaries (the judge echoes the
 * claim summary verbatim for a failed claim) and review notes never
 * count: they are not deterministic verdict formats.
 *
 * Segments mirror trust.ts: they restart at `run_epoch` and at
 * fingerprint-changing `node_added`/`node_amended`, and buckets key by
 * the full trust tuple (plan, nodeId, fingerprint, role, tier, risk).
 * A candidate needs >= 2 identical notes in one segment. Across sibling
 * run directories (separate streams, same bucket) counts aggregate like
 * trust rates: one occurrence in each of two sibling runs also surfaces
 * a candidate (reported count is the cross-run total), while a single
 * run's segment reset still separates its own pre/post-reset notes.
 * When a candidate qualifies inside one segment, the reported count is
 * that segment's count (the maximum segment count seen).
 *
 * Pure and host-free, like trust.ts; replays raw `note_added` events
 * (the fold keeps only the latest failure note).
 */
import type { LedgerEvent } from './ledger/events.ts';
import { trustBucketKey } from './trust.ts';
import type { NodeSpec } from './types.ts';

const CORRECTION_THRESHOLD = 2;

export interface CorrectionCandidate {
  readonly bucketKey: string;
  readonly nodeId: string;
  readonly template: string;
  /** Occurrences backing the candidate (see module doc for aggregation). */
  readonly count: number;
}

export interface CorrectionRun {
  /** Plan/run name for the bucket (see deriveTrustPlanName). */
  readonly name: string;
  /** Distinct identity per run stream (sibling aggregation key). */
  readonly runKey?: string;
  readonly events: readonly LedgerEvent[];
}

/**
 * Template bucket for a deterministic verdict-format note, or undefined
 * when the text is not one (worker summaries, review notes, anything
 * free-form). Exit codes stay in the bucket; paths collapse to `*`.
 */
export function correctionTemplate(text: string): string | undefined {
  if (/^protected paths changed: .+$/.test(text)) return 'protected paths changed: *';
  if (/^changes outside the write set: .+$/.test(text)) return 'changes outside the write set: *';
  const exited = /^done command exited (-?\d+); output: .+$/.exec(text);
  if (exited) return `done command exited ${exited[1]}; output: *`;
  if (text === 'done command was not run') return 'done command was not run';
  if (/^done command did not match the plan: .+$/.test(text)) return 'done command did not match the plan: *';
  return undefined;
}

/** The status line for one candidate. */
export function formatCorrectionLine(candidate: CorrectionCandidate): string {
  return `correction candidate ${candidate.nodeId}: same failure ${candidate.count}x - consider a script node`;
}

interface Tracker {
  spec?: NodeSpec;
  fingerprint: string;
  /** template -> count within the current segment. */
  segment: Map<string, number>;
}

interface Aggregate {
  bucketKey: string;
  nodeId: string;
  template: string;
  total: number;
  maxSegment: number;
  runKeys: Set<string>;
}

function recordOf(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
}

function bucketKeyFor(plan: string, tracker: Tracker): string {
  const spec = tracker.spec!;
  return trustBucketKey({
    plan,
    nodeId: spec.id,
    fingerprint: tracker.fingerprint,
    role: spec.role,
    tier: spec.tier,
    risk: spec.risk,
  });
}

/**
 * Candidates across every run stream, sorted by nodeId then template.
 * Runs sharing a bucket `name` accumulate (sibling aggregation, as trust).
 */
export function correctionCandidates(runs: ReadonlyArray<CorrectionRun>): CorrectionCandidate[] {
  const aggregates = new Map<string, Aggregate>();

  runs.forEach((run, runIndex) => {
    const runKey = run.runKey ?? run.name + '\u001f' + runIndex;
    const trackers = new Map<string, Tracker>();
    const trackerFor = (id: string): Tracker => {
      let tracker = trackers.get(id);
      if (!tracker) {
        tracker = { fingerprint: '', segment: new Map() };
        trackers.set(id, tracker);
      }
      return tracker;
    };

    // Fold the current segment's counts into the cross-run aggregate,
    // then start a fresh segment. Called at resets and at stream end so
    // a qualified segment is never lost, while its counts never merge
    // with the next segment inside this run (see module doc).
    const flush = (tracker: Tracker): void => {
      if (tracker.spec === undefined) {
        tracker.segment.clear();
        return;
      }
      const bucketKey = bucketKeyFor(run.name, tracker);
      for (const [template, count] of tracker.segment) {
        const key = bucketKey + '\u001f' + template;
        let aggregate = aggregates.get(key);
        if (!aggregate) {
          aggregate = { bucketKey, nodeId: tracker.spec.id, template, total: 0, maxSegment: 0, runKeys: new Set() };
          aggregates.set(key, aggregate);
        }
        aggregate.total += count;
        aggregate.maxSegment = Math.max(aggregate.maxSegment, count);
        aggregate.runKeys.add(runKey);
      }
      tracker.segment.clear();
    };
    const flushAll = (): void => {
      for (const tracker of trackers.values()) flush(tracker);
    };

    const events = [...run.events].sort((a, b) => a.seq - b.seq);
    for (const event of events) {
      const payload = recordOf(event.payload);
      switch (event.type) {
        case 'run_epoch':
          flushAll();
          break;
        case 'node_added':
        case 'node_amended': {
          const spec = payload.spec as NodeSpec | undefined;
          if (!spec || typeof spec.id !== 'string') break;
          const fingerprint = typeof payload.fingerprint === 'string' ? payload.fingerprint : '';
          const tracker = trackerFor(spec.id);
          // A fingerprint change starts a new segment (amendment
          // semantics, mirroring trust.ts); a re-add with the same
          // fingerprint does not.
          if (tracker.spec !== undefined && fingerprint !== tracker.fingerprint) flush(tracker);
          tracker.spec = spec;
          tracker.fingerprint = fingerprint;
          break;
        }
        case 'node_removed':
          if (typeof payload.id === 'string') {
            const tracker = trackers.get(payload.id);
            if (tracker) flush(tracker);
            trackers.delete(payload.id);
          }
          break;
        case 'note_added': {
          if (typeof payload.nodeId !== 'string' || typeof payload.text !== 'string') break;
          const template = correctionTemplate(payload.text);
          if (template === undefined) break;
          const tracker = trackerFor(payload.nodeId);
          tracker.segment.set(template, (tracker.segment.get(template) ?? 0) + 1);
          break;
        }
        default:
          break;
      }
    }
    flushAll();
  });

  const candidates: CorrectionCandidate[] = [];
  for (const aggregate of aggregates.values()) {
    const inOneSegment = aggregate.maxSegment >= CORRECTION_THRESHOLD;
    const acrossSiblings =
      aggregate.runKeys.size >= 2 && aggregate.total >= CORRECTION_THRESHOLD;
    if (!inOneSegment && !acrossSiblings) continue;
    candidates.push({
      bucketKey: aggregate.bucketKey,
      nodeId: aggregate.nodeId,
      template: aggregate.template,
      count: inOneSegment ? aggregate.maxSegment : aggregate.total,
    });
  }
  candidates.sort(
    (a, b) =>
      a.nodeId.localeCompare(b.nodeId) || a.template.localeCompare(b.template) || a.bucketKey.localeCompare(b.bucketKey),
  );
  return candidates;
}

/** Candidates grouped by trust bucket key, for status lookup per node. */
export function correctionCandidatesByBucket(
  runs: ReadonlyArray<CorrectionRun>,
): Map<string, CorrectionCandidate[]> {
  const byBucket = new Map<string, CorrectionCandidate[]>();
  for (const candidate of correctionCandidates(runs)) {
    const list = byBucket.get(candidate.bucketKey) ?? [];
    list.push(candidate);
    byBucket.set(candidate.bucketKey, list);
  }
  return byBucket;
}
