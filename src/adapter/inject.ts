/**
 * The injection gate wiring (launch hook 2, docs/spec.md section 10):
 * every internal prompt into a live session reserves the session's slot in
 * the core InjectionGate first, so two injections can never race into the
 * same session. This module is the one path the plugin's own prompts take:
 * command templates (/plan, /execute, /quest, /stop outcomes) and stall
 * nudges. In-place prompt-hook rewrites (quest cue expansion, the
 * post-compaction pointer) are mutations of a prompt already in flight,
 * not injections, and do not take the gate.
 */
import { InjectionGate } from '../core/gate.ts';

export type PromptDelivery = 'steer' | 'queue';

export type PromptFn = (input: { sessionID: string; text: string; delivery: PromptDelivery }) => Promise<unknown>;

/** 'skip': drop when busy. 'wait': poll briefly, then deliver anyway. */
export type InjectMode = 'skip' | 'wait';

export type Injector = (
  sessionID: string,
  text: string,
  delivery: PromptDelivery,
  mode: InjectMode,
) => Promise<boolean>;

export interface InjectorOptions {
  /** How long 'wait' mode polls for the slot before delivering anyway. */
  waitMs?: number;
  pollMs?: number;
}

/**
 * Create the gated injector over a host prompt function.
 *
 * 'skip' is for stall nudges: when the session's slot is busy the prompt
 * is dropped and false returned; the ledger `nudge_sent` event remains the
 * durable record and the next advance re-evaluates the stall.
 *
 * 'wait' is for explicit user commands: poll for the slot, and past the
 * timeout deliver anyway without a reservation — a user's /plan or /stop
 * must never be silently swallowed.
 */
export function createInjector(
  gate: InjectionGate,
  promptFn: PromptFn,
  options: InjectorOptions = {},
): Injector {
  const waitMs = options.waitMs ?? 2000;
  const pollMs = options.pollMs ?? 25;
  const deliver = async (sessionID: string, text: string, delivery: PromptDelivery): Promise<boolean> => {
    await promptFn({ sessionID, text, delivery });
    return true;
  };
  return async (sessionID, text, delivery, mode) => {
    const reservation = gate.reserve(sessionID);
    if (reservation) {
      try {
        return await deliver(sessionID, text, delivery);
      } finally {
        reservation.release();
      }
    }
    if (mode === 'skip') return false;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      const retry = gate.reserve(sessionID);
      if (retry) {
        try {
          return await deliver(sessionID, text, delivery);
        } finally {
          retry.release();
        }
      }
    }
    return deliver(sessionID, text, delivery);
  };
}
