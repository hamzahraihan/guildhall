/**
 * Done-command enforcement at the host shell (docs/spec.md section 5;
 * issue #8).
 *
 * The host's `create.before` shell hook carries no session id, so it cannot
 * tell which node is running a command. Enforcement therefore sits at the
 * tool boundary, where execute.before/after events carry the calling
 * session: a shell call from a session bound to a node (via the
 * tier-dispatch tracker, or a `node_dispatched` record in the ledger) must
 * pass the same done policy the report gate applies. Refusals are written
 * to the ledger as notes before the call is rejected, so the audit trail
 * survives even though the command never ran.
 *
 * create.before remains as a backstop for commands executed inside
 * Guildhall's own trees (run directories here, node worktrees once #12
 * lands): timeout and environment scrub apply, attribution cannot.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { decideDone, DONE_TIMEOUT_MS, scoutProbeAllowed, scrubEnv } from '../core/done-policy.ts';
import type { LedgerStore } from '../core/ledger/store.ts';
import { truncateOversizedOutput } from '../core/notes.ts';
import { redactText } from '../core/redact.ts';
import type { RunState } from '../core/types.ts';
import type { TierDispatchTracker } from './dispatch.ts';
import { errorMessage } from './dispatch.ts';
import { isQuestSession, openStore, resolveRunDeps, type GuildToolDeps } from './tools.ts';

/** Serializes ledger writes with tool execution, same chain as the tools. */
export type Serialize = <T>(fn: () => Promise<T>) => Promise<T>;

export interface SessionNode {
  nodeId: string;
  planName?: string;
}

/** The mutable fields of the host's create.before input we tighten. */
export interface ShellCreateInput {
  cwd?: string;
  timeout?: number;
  env?: Record<string, string | undefined>;
}

/**
 * One runDir's folded state, reused while the ledger tail is unchanged.
 * `fingerprint` is the tail fingerprint captured BEFORE the fold that
 * produced `run` (and `sessionNodes`), so any later append, snapshot or
 * archive makes the next comparison differ and forces a fresh fold.
 */
interface RunFoldMemo {
  store: LedgerStore;
  fingerprint: string;
  run: RunState;
  sessionNodes: Map<string, string>;
}

/** Bound on memoized runDirs (each holds one folded state). */
const RUN_FOLD_MEMO_MAX = 16;
const runFoldMemos = new Map<string, RunFoldMemo>();

/**
 * Fold one ledger and index the node each session is bound to (first match
 * by node order, as the linear scan did).
 */
function createRunFoldMemo(store: LedgerStore): RunFoldMemo {
  // Fingerprint BEFORE the read: an append landing during/after `fold()`
  // then differs from the next lookup's fingerprint, so the memo refolds
  // instead of serving a fold that missed it.
  const fingerprint = store.tailFingerprint();
  const run = store.fold();
  const sessionNodes = new Map<string, string>();
  for (const [id, record] of Object.entries(run.nodes)) {
    const sessionID = record.state.sessionID;
    if (sessionID !== undefined && !sessionNodes.has(sessionID)) sessionNodes.set(sessionID, id);
  }
  return { store, fingerprint, run, sessionNodes };
}

/**
 * Folded state for one runDir, memoized by the ledger's tail fingerprint
 * (perf: a shell tool call used to fold the whole ledger up to three times,
 * and every `openStore` also re-parses the live log, so unbound calls paid
 * ~6 parses). One `LedgerStore` per runDir is reused for reads; the
 * fingerprint is re-read on EVERY lookup, so any append (this gate's own
 * refusal note included), snapshot or archive forces a fresh fold. A fold
 * whose captured fingerprint no longer matches is never served.
 *
 * The memo store is read-only: refusal notes go through `appendNote`, which
 * opens a fresh store so its constructor tail scan keeps seq assignment
 * correct when other writers appended since.
 */
function runFoldMemo(deps: GuildToolDeps): RunFoldMemo {
  const key = `${deps.runDir}\n${deps.runId}`;
  const cached = runFoldMemos.get(key);
  if (cached) {
    if (cached.store.tailFingerprint() === cached.fingerprint) return cached;
    const refreshed = createRunFoldMemo(cached.store);
    runFoldMemos.set(key, refreshed);
    return refreshed;
  }
  if (runFoldMemos.size >= RUN_FOLD_MEMO_MAX) {
    const oldest = runFoldMemos.keys().next().value;
    if (oldest !== undefined) runFoldMemos.delete(oldest);
  }
  const created = createRunFoldMemo(openStore(deps));
  runFoldMemos.set(key, created);
  return created;
}

/** Ledger one refusal note (fresh store: its tail scan assigns the next seq). */
function appendNote(deps: GuildToolDeps, nodeId: string, text: string): void {
  openStore(deps).append('note_added', { nodeId, text });
}

/**
 * Which node a session is working on: the dispatch tracker first (brief
 * handed out, session bound at the subagent call), then the ledger fold
 * (node_dispatched binds the reporting session). Read-only: an unseeded
 * run has no directory and peeking must not create one.
 */
export function findSessionNode(
  baseDeps: GuildToolDeps,
  tracker: TierDispatchTracker,
  sessionID: string,
): SessionNode | undefined {
  const binding = tracker.resolve(sessionID);
  if (binding) {
    return { nodeId: binding.nodeId, ...(binding.planName ? { planName: binding.planName } : {}) };
  }
  if (!existsSync(baseDeps.runDir)) return undefined;
  try {
    const nodeId = runFoldMemo(baseDeps).sessionNodes.get(sessionID);
    if (nodeId !== undefined) return { nodeId };
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Gate one host `shell` tool call. Unattributed calls (no node bound to the
 * session) pass through untouched, except scout calls, which fail closed:
 * a scout (by the call's `agent`, by tracker binding `agent`, or by the
 * attributed node's `spec.role`) may run only read-only probes
 * (`scoutProbeAllowed`). Attributed non-scout calls must pass the done
 * policy; a refusal is ledgered, then thrown so the command never runs.
 * Allowed calls get the done timeout, and any env the tool input carries
 * is scrubbed to the allowlist in place.
 */
export async function gateShellToolCall(
  baseDeps: GuildToolDeps,
  tracker: TierDispatchTracker,
  serialize: Serialize,
  sessionID: string,
  input: unknown,
  agent?: string,
): Promise<SessionNode | undefined> {
  if (typeof input !== 'object' || input === null) return undefined;
  const record = input as Record<string, unknown>;
  const command = typeof record.command === 'string' ? record.command : undefined;
  if (!command) return undefined;
  const node = findSessionNode(baseDeps, tracker, sessionID);
  const scoutByCaller = agent === 'scout' || tracker.resolve(sessionID)?.agent === 'scout';
  if (!node) {
    if (!scoutByCaller) return undefined;
    if (!scoutProbeAllowed(command)) {
      throw new Error(`Guildhall scout policy refused this shell command: ${command}`);
    }
    record.timeout = DONE_TIMEOUT_MS;
    if ('env' in record && typeof record.env === 'object' && record.env !== null) {
      scrubEnvInPlace(record.env as Record<string, string | undefined>);
    }
    return undefined;
  }
  const deps = resolveRunDeps(baseDeps, node.planName ? { plan: node.planName } : {});
  return serialize(async () => {
    const run = runFoldMemo(deps).run;
    const nodeRecord = run.nodes[node.nodeId];
    if (!nodeRecord) return undefined;
    if (scoutByCaller || nodeRecord.spec.role === 'scout') {
      if (!scoutProbeAllowed(command)) {
        // A fresh store for the append (tail scan assigns the next seq); the
        // resulting tail change invalidates the memo for the caller's
        // following capture/truncate lookups (fingerprint re-read each time).
        appendNote(deps, node.nodeId, `shell command refused by scout policy: ${command}`);
        throw new Error(`Guildhall scout policy refused this shell command: ${command}`);
      }
      record.timeout = DONE_TIMEOUT_MS;
      const nodeRoot = baseDeps.nodeRootForSession?.(sessionID);
      if (nodeRoot) record.workdir = nodeRoot;
      if ('env' in record && typeof record.env === 'object' && record.env !== null) {
        scrubEnvInPlace(record.env as Record<string, string | undefined>);
      }
      return node;
    }
    const decision = decideDone(command, {
      ...(deps.doneAllowlist ? { allowlist: deps.doneAllowlist } : {}),
      sandboxed: deps.sandboxed ?? false,
      quest: isQuestSession(deps, sessionID) || run.quest === true,
    });
    if (decision.kind === 'refuse') {
      appendNote(deps, node.nodeId, `shell command refused by done policy (${decision.reason}): ${command}`);
      throw new Error(`Guildhall done policy refused this shell command (${decision.reason}): ${command}`);
    }
    record.timeout = DONE_TIMEOUT_MS;
    // Isolated workspaces (issue #12): run the node's shell calls in its
    // worktree so edits land on the node branch, not the shared tree.
    const nodeRoot = baseDeps.nodeRootForSession?.(sessionID);
    if (nodeRoot) record.workdir = nodeRoot;
    if ('env' in record && typeof record.env === 'object' && record.env !== null) {
      scrubEnvInPlace(record.env as Record<string, string | undefined>);
    }
    return node;
  });
}

/**
 * Persist a node shell call's output under its artifacts (redacted), so
 * evidence survives the tool result that the worker saw. Unattributed
 * calls are not captured.
 */
export function captureShellToolResult(
  baseDeps: GuildToolDeps,
  tracker: TierDispatchTracker,
  sessionID: string,
  callID: string,
  event: { status?: unknown; result?: unknown; error?: unknown },
): string | undefined {
  const node = findSessionNode(baseDeps, tracker, sessionID);
  if (!node) return undefined;
  const deps = resolveRunDeps(baseDeps, node.planName ? { plan: node.planName } : {});
  const safe = callID.replace(/[^A-Za-z0-9_-]/g, '-');
  const dir = join(deps.runDir, 'nodes', node.nodeId, 'artifacts');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `shell-${safe}.log`);
  writeFileSync(path, redactText(resultText(event), deps.env ?? process.env), 'utf8');
  return path;
}

/**
 * Launch hook 4 (issue #11): when a node-attributed tool call's output
 * exceeds 32 KB, replace the result the session sees with the truncated
 * head plus a pointer line; the full text lives under the node's
 * artifacts. Shell calls pass the path captureShellToolResult just wrote;
 * other tools persist here, and only when oversized. Returns true when
 * the result was truncated. Errors are never truncated.
 */
export function truncateToolResult(
  baseDeps: GuildToolDeps,
  tracker: TierDispatchTracker,
  sessionID: string,
  callID: string,
  event: { status?: unknown; result?: unknown; error?: unknown },
  savedPath?: string,
): boolean {
  if (event.status !== 'completed') return false;
  const node = findSessionNode(baseDeps, tracker, sessionID);
  if (!node) return false;
  const deps = resolveRunDeps(baseDeps, node.planName ? { plan: node.planName } : {});
  const text = resultText(event);
  let path = savedPath;
  if (!path) {
    if (truncateOversizedOutput(text, '') === text) return false;
    const safe = callID.replace(/[^A-Za-z0-9_-]/g, '-');
    const dir = join(deps.runDir, 'nodes', node.nodeId, 'artifacts');
    mkdirSync(dir, { recursive: true });
    path = join(dir, `tool-${safe}.log`);
    writeFileSync(path, redactText(text, deps.env ?? process.env), 'utf8');
  }
  const truncated = truncateOversizedOutput(text, path);
  if (truncated === text) return false;
  applyTruncatedText(event, truncated);
  return true;
}

/** Rewrite a completed tool result in place to carry the truncated text. */
function applyTruncatedText(event: { result?: unknown }, text: string): void {
  const result = event.result;
  if (typeof result === 'string') {
    event.result = text;
    return;
  }
  if (typeof result !== 'object' || result === null) return;
  const record = result as Record<string, unknown>;
  record.output = text;
  if (Array.isArray(record.content)) {
    record.content =
      record.content.length > 0 && record.content.every((part) => typeof part === 'string')
        ? [text]
        : [{ type: 'text', text }];
  }
}

function resultText(event: { status?: unknown; result?: unknown; error?: unknown }): string {
  if (event.status !== 'completed') return errorMessage(event.error);
  const result = event.result;
  if (typeof result === 'string') return result;
  if (typeof result !== 'object' || result === null) return '';
  const record = result as Record<string, unknown>;
  if (typeof record.output === 'string') return record.output;
  if (Array.isArray(record.content)) {
    const parts = record.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter((part) => part.length > 0);
    if (parts.length > 0) return parts.join('\n');
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

/**
 * create.before backstop: tighten only commands whose cwd is inside a
 * Guildhall run tree. Returns true when the input was modified. The hook
 * input has no session, so node policy (allowlist/quest) cannot apply
 * here — only the timeout and the environment scrub.
 */
export function applyCreatePolicy(baseDeps: GuildToolDeps, input: ShellCreateInput): boolean {
  const root = resolve(baseDeps.runsDir ?? dirname(baseDeps.runDir));
  const cwd = resolve(input.cwd ?? baseDeps.workspaceRoot);
  if (cwd !== root && !cwd.startsWith(root + sep)) return false;
  input.timeout = DONE_TIMEOUT_MS;
  if (input.env && typeof input.env === 'object') scrubEnvInPlace(input.env);
  return true;
}

function scrubEnvInPlace(env: Record<string, string | undefined>): void {
  const scrubbed = scrubEnv(env);
  for (const key of Object.keys(env)) {
    if (!(key in scrubbed)) delete env[key];
  }
  Object.assign(env, scrubbed);
}
