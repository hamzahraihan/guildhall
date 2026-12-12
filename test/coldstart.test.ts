import { describe, expect, it } from 'vitest';
import { COLDSTART_BUDGET_TOKENS, measureColdstart } from '../src/adapter/coldstart.ts';
import {
  countSkillDescriptionTokens,
  grantedSkillNames,
  loadBundledSkills,
  measureColdstartWithSkills,
  skillDescriptionTokens,
} from '../src/adapter/skills.ts';
import { resolveGuildhallConfig } from '../src/core/config.ts';

describe('cold-start token budget', () => {
  const breakdown = measureColdstart();

  it('counts all registered agents and both tools', () => {
    // Includes the opt-in Arbiter and Cartographer: the counter charges
    // every registered agent conservatively, whether or not this config
    // enables it.
    expect(Object.keys(breakdown.agents).sort()).toEqual([
      'arbiter',
      'cartographer',
      'construct',
      'designer',
      'guildmaster',
      'observer',
      'reviewer',
      'scout',
    ]);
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

  it('charges all six bundled skill descriptions (incl. tdd/verify/debug) within budget', () => {
    // measureColdstart() still charges skills 0 by design; the honest
    // gate is measureColdstartWithSkills(), which adds name+description
    // tokens for exactly the bundled skills that would register.
    const bundled = loadBundledSkills();
    expect(bundled.map((skill) => skill.name).sort()).toEqual([
      'debug',
      'handoff',
      'interview',
      'tdd',
      'to-graph',
      'verify',
    ]);
    const withSkills = measureColdstartWithSkills();
    expect(Object.keys(withSkills.skills).sort()).toEqual([
      'debug',
      'handoff',
      'interview',
      'tdd',
      'to-graph',
      'verify',
    ]);
    for (const skill of bundled) {
      expect(withSkills.skills[skill.name]).toBe(skillDescriptionTokens(skill));
      expect(withSkills.skills[skill.name]).toBeGreaterThan(0);
    }
    expect(withSkills.skillsTotal).toBe(countSkillDescriptionTokens(bundled));
    expect(withSkills.skillsTotal).toBeGreaterThan(0);
    expect(withSkills.total).toBe(breakdown.total + withSkills.skillsTotal);
    expect(withSkills.total).toBeLessThanOrEqual(COLDSTART_BUDGET_TOKENS);
    expect(withSkills.withinBudget).toBe(true);

    // Under the default per-agent grants, `debug` is granted to no agent
    // and is not charged; the five granted skills still fit the budget.
    const defaultGranted = measureColdstartWithSkills({
      grantedSkillNames: grantedSkillNames(resolveGuildhallConfig([]).config.skills),
    });
    expect(Object.keys(defaultGranted.skills).sort()).toEqual([
      'handoff',
      'interview',
      'tdd',
      'to-graph',
      'verify',
    ]);
    expect(defaultGranted.skillsTotal).toBeLessThan(withSkills.skillsTotal);
    expect(defaultGranted.total).toBeLessThanOrEqual(COLDSTART_BUDGET_TOKENS);
    expect(defaultGranted.withinBudget).toBe(true);
  });
});
