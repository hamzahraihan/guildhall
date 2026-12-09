import { describe, expect, it } from 'vitest';
import { InjectionGate } from '../src/core/gate.ts';

describe('InjectionGate', () => {
  it('allows one reservation per session', () => {
    const gate = new InjectionGate();
    const first = gate.reserve('ses_a');
    expect(first).toBeDefined();
    expect(gate.reserve('ses_a')).toBeUndefined();
    expect(gate.reserve('ses_b')).toBeDefined();
    expect(gate.size).toBe(2);
  });

  it('releases idempotently and reopens the slot', () => {
    const gate = new InjectionGate();
    const reservation = gate.reserve('ses_a');
    expect(reservation).toBeDefined();
    reservation?.release();
    reservation?.release();
    expect(gate.isReserved('ses_a')).toBe(false);
    expect(gate.reserve('ses_a')).toBeDefined();
  });
});
