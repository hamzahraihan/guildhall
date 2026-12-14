/**
 * Temporary bounded diagnostics for the automatic model fallback investigation.
 *
 * Appends one JSON line per retry-hook / execution-failed event to
 * `<workspaceRoot>/.guild/fallback-debug.log` so a live run can distinguish:
 * the hook never fired, the binding did not resolve, the chain was empty or
 * exhausted, `switchModel` failed/timed out, or the host ignored the flipped
 * decision. Delete this module and its call sites when the investigation
 * closes; nothing else depends on it.
 *
 * Bounded and fail-silent: directories are created on demand, appending stops
 * once the file exceeds 1 MiB, and every filesystem error is swallowed so
 * logging can never throw into the host retry/event loops.
 */
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type FallbackDebugWhere = 'retry-hook' | 'exec-failed';

export interface FallbackDebugEntry {
  ts: string;
  where: FallbackDebugWhere;
  sessionID: string;
  agent: string | null;
  model: string | null;
  errorType: string | null;
  errorMessage: string;
  decision: unknown;
  bound: string | null;
  chainLen: number;
  tried: readonly string[];
  nextModel: string | null;
  switch: string;
  decisionAfter: unknown;
}

/** Stop appending once the debug log exceeds this size (1 MiB). */
export const FALLBACK_DEBUG_MAX_BYTES = 1_048_576;

/** Default diagnostics path for a workspace root. */
export function fallbackDebugLogPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.guild', 'fallback-debug.log');
}

/** `'node:<id>'` / `'task:<id>'` label for a dispatch binding, or null when unbound. */
export function fallbackBoundLabel(
  binding: { readonly nodeId: string; readonly taskId?: string } | undefined | null,
): string | null {
  if (!binding) return null;
  return binding.taskId ? `task:${binding.taskId}` : `node:${binding.nodeId}`;
}

/** Best-effort `{errorType, errorMessage}` for a host error value; the message is capped at 200 chars. */
export function fallbackErrorDetail(error: unknown): { errorType: string | null; errorMessage: string } {
  let errorType: string | null = null;
  let message = '';
  if (typeof error === 'string') {
    message = error;
  } else if (error instanceof Error) {
    errorType = error.name || null;
    message = error.message;
  } else if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    const type = record['type'] ?? record['name'];
    if (typeof type === 'string' && type) errorType = type;
    if (typeof record['message'] === 'string') message = record['message'];
  }
  return { errorType, errorMessage: message.slice(0, 200) };
}

/** Structural view of the resolved-config fields that name Guildhall agents. */
export interface GuildhallAgentConfigLike {
  readonly agents?: Readonly<Record<string, unknown>> | null;
  readonly agentModels?: Readonly<Record<string, unknown>> | null;
  readonly agentModelChains?: Readonly<Record<string, unknown>> | null;
  readonly customAgents?: Readonly<Record<string, unknown>> | null;
}

/**
 * True when `agentId` names a configured Guildhall agent: a custom agent id
 * in `customAgents`, an id carrying a model pin/chain in
 * `agentModels`/`agentModelChains`, or a built-in id in `agents` that is not
 * explicitly disabled (`false`). Resolved configs always carry every built-in
 * in `agents` (defaulting on), so a built-in with no model chain still counts
 * here and simply yields an empty chain downstream.
 */
export function isConfiguredGuildhallAgent(
  config: GuildhallAgentConfigLike | null | undefined,
  agentId: string | undefined | null,
): boolean {
  if (!config || !agentId) return false;
  if (config.customAgents && Object.hasOwn(config.customAgents, agentId)) return true;
  if (config.agentModelChains && Object.hasOwn(config.agentModelChains, agentId)) return true;
  if (config.agentModels && Object.hasOwn(config.agentModels, agentId)) return true;
  if (config.agents && Object.hasOwn(config.agents, agentId)) {
    return config.agents[agentId] !== false;
  }
  return false;
}

/**
 * Append one entry as a JSON line to `logPath`. Creates parent directories,
 * stops appending once the file exceeds {@link FALLBACK_DEBUG_MAX_BYTES}, and
 * never throws.
 */
export function appendFallbackDebug(logPath: string, entry: FallbackDebugEntry): void {
  try {
    try {
      if (statSync(logPath).size > FALLBACK_DEBUG_MAX_BYTES) return;
    } catch {
      // Missing file: fall through and create it below.
    }
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Diagnostics are best-effort: never throw into the host loops.
  }
}
