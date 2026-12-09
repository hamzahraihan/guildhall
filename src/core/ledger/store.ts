/**
 * Filesystem ledger: append-only log, snapshots with gzip archive, lease.
 * See docs/spec.md section 3. Uses only node: builtins shared by Node and Bun.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { RunState } from '../types.ts';
import { LEDGER_VERSION, type LedgerEvent, type LedgerEventType, type LedgerPayloadByType } from './events.ts';
import { emptyRunState, fold } from './fold.ts';

export interface LedgerStoreOptions {
  /** Run directory, `.guild/runs/<runId>`. */
  dir: string;
  runId: string;
  /** Snapshot cadence in events. Default 500. */
  snapshotEvery?: number;
  /** Millisecond clock, injected for tests. */
  now?: () => number;
  /** Applied to every payload before writing. Default identity. */
  redact?: (payload: unknown) => unknown;
}

interface SnapshotFile {
  seq: number;
  state: RunState;
}

export class LedgerStore {
  readonly dir: string;
  readonly runId: string;
  private readonly logPath: string;
  private readonly archiveDir: string;
  private readonly snapshotPath: string;
  private readonly snapshotEvery: number;
  private readonly now: () => number;
  private readonly redact: (payload: unknown) => unknown;
  private lastSeq: number;
  private liveCount: number;

  private constructor(options: LedgerStoreOptions) {
    this.dir = options.dir;
    this.runId = options.runId;
    this.logPath = join(this.dir, 'events.jsonl');
    this.archiveDir = join(this.dir, 'archive');
    this.snapshotPath = join(this.dir, 'snapshot.json');
    this.snapshotEvery = options.snapshotEvery ?? 500;
    this.now = options.now ?? Date.now;
    this.redact = options.redact ?? ((payload) => payload);
    mkdirSync(this.archiveDir, { recursive: true });
    const events = this.readAll();
    this.lastSeq = events.length === 0 ? 0 : events[events.length - 1]!.seq;
    this.liveCount = this.countLive(events);
  }

  /** Open (or create) the run directory. */
  static open(options: LedgerStoreOptions): LedgerStore {
    mkdirSync(options.dir, { recursive: true });
    return new LedgerStore(options);
  }

  /** Append one event and return it as written. */
  append<T extends LedgerEventType>(type: T, payload: LedgerPayloadByType[T]): LedgerEvent<LedgerPayloadByType[T]> {
    const event: LedgerEvent<LedgerPayloadByType[T]> = {
      v: LEDGER_VERSION,
      seq: this.lastSeq + 1,
      ts: new Date(this.now()).toISOString(),
      runId: this.runId,
      type,
      payload: this.redact(payload) as LedgerPayloadByType[T],
    };
    appendFileSync(this.logPath, `${JSON.stringify(event)}\n`, 'utf8');
    this.lastSeq = event.seq;
    this.liveCount += 1;
    return event;
  }

  /** All events in seq order: archived segments first, then the live log. */
  readAll(): LedgerEvent[] {
    const events: LedgerEvent[] = [];
    for (const file of this.archiveFiles()) {
      const text = gunzipSync(readFileSync(join(this.archiveDir, file))).toString('utf8');
      events.push(...parseLines(text, file));
    }
    if (existsSync(this.logPath)) {
      events.push(...parseLines(readFileSync(this.logPath, 'utf8'), this.logPath));
    }
    events.sort((a, b) => a.seq - b.seq);
    for (let i = 1; i < events.length; i += 1) {
      if (events[i]!.seq <= events[i - 1]!.seq) {
        throw new Error(`ledger out of order at seq ${events[i]!.seq} (after ${events[i - 1]!.seq})`);
      }
    }
    return events;
  }

  /** Fold the on-disk ledger, starting from the last snapshot. */
  fold(): RunState {
    const snapshot = this.readSnapshot();
    const events = this.readAll().filter((event) => event.seq > (snapshot?.seq ?? 0));
    return fold(events, snapshot?.state ?? emptyRunState(this.runId));
  }

  /** Snapshot when the live log has reached the cadence. */
  maybeSnapshot(): boolean {
    if (this.liveCount < this.snapshotEvery) return false;
    this.snapshot();
    return true;
  }

  /**
   * Persist a snapshot and gzip the live log into the archive.
   * Order is archive first, then snapshot: a crash between the two leaves a
   * superset of events on disk, and fold skips by seq, so replay stays correct.
   */
  snapshot(): void {
    const events = this.readAll();
    const state = this.fold();
    const lastSeq = events.length === 0 ? 0 : events[events.length - 1]!.seq;
    if (existsSync(this.logPath)) {
      const live = readFileSync(this.logPath);
      if (live.length > 0) {
        writeFileSync(join(this.archiveDir, `events-${lastSeq}.jsonl.gz`), gzipSync(live));
      }
      writeFileSync(this.logPath, '', 'utf8');
    }
    const snapshot: SnapshotFile = { seq: lastSeq, state };
    writeFileSync(`${this.snapshotPath}.tmp`, JSON.stringify(snapshot), 'utf8');
    renameSync(`${this.snapshotPath}.tmp`, this.snapshotPath);
    this.liveCount = 0;
  }

  private readSnapshot(): SnapshotFile | undefined {
    if (!existsSync(this.snapshotPath)) return undefined;
    return JSON.parse(readFileSync(this.snapshotPath, 'utf8')) as SnapshotFile;
  }

  private archiveFiles(): string[] {
    if (!existsSync(this.archiveDir)) return [];
    return readdirSync(this.archiveDir)
      .filter((name) => /^events-\d+\.jsonl\.gz$/.test(name))
      .sort((a, b) => seqOf(a) - seqOf(b));
  }

  private countLive(events: readonly LedgerEvent[]): number {
    const snapshot = this.readSnapshot();
    const from = snapshot?.seq ?? 0;
    return events.filter((event) => event.seq > from).length;
  }
}

function seqOf(file: string): number {
  return Number(/^events-(\d+)\.jsonl\.gz$/.exec(file)?.[1] ?? 0);
}

function parseLines(text: string, source: string): LedgerEvent[] {
  const events: LedgerEvent[] = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    try {
      events.push(JSON.parse(line) as LedgerEvent);
    } catch {
      throw new Error(`corrupt ledger line ${index + 1} in ${source}`);
    }
  });
  return events;
}

// ---------------------------------------------------------------------------
// Lease: one writer per run, liveness by heartbeat timestamp (never OS locks).
// ---------------------------------------------------------------------------

export interface LeaseInfo {
  sessionID: string;
  pid: number;
  /** Epoch ms of the last heartbeat. */
  heartbeatAt: number;
}

export const LEASE_STALE_MS = 60_000;
export const LEASE_HEARTBEAT_MS = 15_000;

export class Lease {
  private readonly path: string;
  private readonly now: () => number;
  private readonly sessionID: string;
  private readonly pid: number;

  constructor(runDir: string, sessionID: string, options: { now?: () => number; pid?: number } = {}) {
    this.path = join(runDir, 'lock.json');
    this.now = options.now ?? Date.now;
    this.sessionID = sessionID;
    this.pid = options.pid ?? process.pid;
  }

  /** Is another writer's lease still live? */
  heldByOther(): boolean {
    const current = this.read();
    if (!current) return false;
    if (current.sessionID === this.sessionID) return false;
    return this.now() - current.heartbeatAt < LEASE_STALE_MS;
  }

  /** Acquire or take over a stale lease. Returns false when another writer is live. */
  acquire(): boolean {
    if (this.heldByOther()) return false;
    this.write();
    return true;
  }

  /** Refresh the heartbeat timestamp. */
  heartbeat(): void {
    const current = this.read();
    if (current && current.sessionID !== this.sessionID) return;
    this.write();
  }

  release(): void {
    const current = this.read();
    if (current && current.sessionID === this.sessionID && existsSync(this.path)) unlinkSync(this.path);
  }

  read(): LeaseInfo | undefined {
    if (!existsSync(this.path)) return undefined;
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as LeaseInfo;
    } catch {
      return undefined;
    }
  }

  private write(): void {
    const info: LeaseInfo = { sessionID: this.sessionID, pid: this.pid, heartbeatAt: this.now() };
    writeFileSync(this.path, JSON.stringify(info), 'utf8');
  }
}
