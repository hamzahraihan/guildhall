import { countTokens } from 'gpt-tokenizer';
import { beforeAll, describe, expect, it } from 'vitest';
import { GUILD_AGENTS } from '../src/adapter/agents.ts';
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
  let breakdown: Awaited<ReturnType<typeof measureColdstart>>;
  beforeAll(async () => {
    breakdown = await measureColdstart();
  });

  it('counts all registered agents and both tools', () => {
    // Includes the default-on Cartographer: the counter charges every
    // registered agent conservatively, whether or not this config
    // enables it.
    expect(Object.keys(breakdown.agents).sort()).toEqual([
      'arbiter',
      'artificer',
      'cartographer',
      'chronicler',
      'construct',
      'guildmaster',
      'journeyman',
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

  it('charges all seven bundled skill descriptions (incl. tdd/verify/debug/craft) within budget', async () => {
    // measureColdstart() still charges skills 0 by design; the honest
    // gate is measureColdstartWithSkills(), which adds name+description
    // tokens for exactly the bundled skills that would register.
    const bundled = loadBundledSkills();
    expect(bundled.map((skill) => skill.name).sort()).toEqual([
      'craft',
      'debug',
      'handoff',
      'interview',
      'tdd',
      'to-graph',
      'verify',
    ]);
    const withSkills = await measureColdstartWithSkills();
    expect(Object.keys(withSkills.skills).sort()).toEqual([
      'craft',
      'debug',
      'handoff',
      'interview',
      'tdd',
      'to-graph',
      'verify',
    ]);
    for (const skill of bundled) {
      expect(withSkills.skills[skill.name]).toBe(await skillDescriptionTokens(skill));
      expect(withSkills.skills[skill.name]).toBeGreaterThan(0);
    }
    expect(withSkills.skillsTotal).toBe(await countSkillDescriptionTokens(bundled));
    expect(withSkills.skillsTotal).toBeGreaterThan(0);
    expect(withSkills.total).toBe(breakdown.total + withSkills.skillsTotal);
    expect(withSkills.total).toBeLessThanOrEqual(COLDSTART_BUDGET_TOKENS);
    expect(withSkills.withinBudget).toBe(true);

    // Under the default per-agent grants, `debug` is granted to no agent
    // and is not charged; the six granted skills still fit the budget.
    const defaultGranted = await measureColdstartWithSkills({
      grantedSkillNames: grantedSkillNames(resolveGuildhallConfig([]).config.skills),
    });
    expect(Object.keys(defaultGranted.skills).sort()).toEqual([
      'craft',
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

  it('charges custom definitions and prompt overrides when a config provides them, within budget', async () => {
    const customAgents = {
      'docs-scout': {
        description: 'Docs scout: summarizes documentation.',
        system: 'You are Docs Scout. Summarize docs only.',
        mode: 'subagent',
        enabled: true,
      },
    };
    const agentPrompts = {
      scout: { prompt: 'Replacement scout system.' },
      construct: { promptAppend: 'Always run the narrow test first.' },
    };
    const charged = await measureColdstart({ customAgents, agentPrompts });

    // Custom definition: description + system, like a built-in.
    expect(charged.agents['docs-scout']).toBe(
      countTokens(customAgents['docs-scout'].description) + countTokens(customAgents['docs-scout'].system),
    );
    // prompt replaces scout's system; promptAppend extends construct's.
    expect(charged.agents['scout']).toBe(
      countTokens(GUILD_AGENTS.scout!.description) + countTokens('Replacement scout system.'),
    );
    expect(charged.agents['construct']).toBe(
      countTokens(GUILD_AGENTS.construct!.description) +
        countTokens(`${GUILD_AGENTS.construct!.system} Always run the narrow test first.`),
    );
    // Untouched built-ins keep the default charge.
    expect(charged.agents['guildmaster']).toBe(breakdown.agents['guildmaster']);

    const delta =
      charged.total -
      breakdown.total -
      (charged.agents['docs-scout']! +
        (charged.agents['scout']! - breakdown.agents['scout']!) +
        (charged.agents['construct']! - breakdown.agents['construct']!));
    expect(delta).toBe(0);

    // The same surface arriving via a resolved config object charges identically.
    const viaConfig = await measureColdstart({
      config: {
        ...resolveGuildhallConfig([]).config,
        customAgents,
        agentPrompts,
      } as never,
    });
    expect(viaConfig).toEqual(charged);

    // Honest total with skills charged on top still fits the 3,000 budget,
    // and the default (no-custom) measurement is unchanged.
    const skillsTotal = (await measureColdstartWithSkills()).skillsTotal;
    expect(charged.total + skillsTotal).toBeLessThanOrEqual(COLDSTART_BUDGET_TOKENS);
    expect((await measureColdstart()).total).toBe(breakdown.total);
    expect((await measureColdstartWithSkills()).total).toBe(breakdown.total + skillsTotal);
  });
});
