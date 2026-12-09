/**
 * The injection gate: every internal prompt into a live session goes through
 * one gate, with a per-session reservation so two injections can never race
 * into the same session. Pure, no I/O. See AGENTS.md ("one injection gate").
 */

export interface Reservation {
  readonly sessionID: string;
  /** Idempotent. */
  release(): void;
}

export class InjectionGate {
  private readonly reserved = new Set<string>();

  /** Take the session's slot, or undefined when it is already reserved. */
  reserve(sessionID: string): Reservation | undefined {
    if (this.reserved.has(sessionID)) return undefined;
    this.reserved.add(sessionID);
    let released = false;
    return {
      sessionID,
      release: () => {
        if (released) return;
        released = true;
        this.reserved.delete(sessionID);
      },
    };
  }

  isReserved(sessionID: string): boolean {
    return this.reserved.has(sessionID);
  }

  get size(): number {
    return this.reserved.size;
  }
}
