import { describe, expect, it } from 'vitest';
import { COLDSTART_BUDGET_TOKENS, measureColdstart } from '../src/adapter/coldstart.ts';

describe('cold-start token budget', () => {
  const breakdown = measureColdstart();

  it('counts all three agents and both tools', () => {
    expect(Object.keys(breakdown.agents).sort()).toEqual(['construct', 'guildmaster', 'scout']);
    expect(Object.keys(breakdown.tools).sort()).toEqual(['guild_graph', 'guild_report']);
  });

  it('breakdown sums to the total', () => {
    const sum =
      Object.values(breakdown.agents).reduce((a, n) => a + n, 0) +
      Object.values(breakdown.tools).reduce((a, n) => a + n, 0) +
      breakdown.skills;
    expect(breakdown.total).toBe(sum);
    expect(breakdown.total).toBeGreaterThan(0);
  });

  it('stays within the 3,000-token budget', () => {
    expect(breakdown.total).toBeLessThanOrEqual(COLDSTART_BUDGET_TOKENS);
  });
});
