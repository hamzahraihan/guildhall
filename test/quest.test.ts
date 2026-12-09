/**
 * Quest prompt template (docs/spec.md section 8): static instructions plus
 * the user's request, never graph state.
 */
import { describe, expect, it } from 'vitest';
import { QUEST_CAP, questPrompt } from '../src/core/quest.ts';

describe('quest prompt', () => {
  it('keeps the request and states the cap, plan path and cue', () => {
    const text = questPrompt('speed up the parser', { planPath: '.guild/plans/q.md' });
    expect(text).toContain('"quest"');
    expect(text).toContain(`${QUEST_CAP} nodes`);
    expect(text).toContain('.guild/plans/q.md');
    expect(text).toContain('guild_report');
    expect(text.endsWith('speed up the parser')).toBe(true);
  });

  it('covers ambiguity, stalls and the evidence report', () => {
    const text = questPrompt('speed up the parser', { planPath: '.guild/plans/q.md' });
    expect(text).toContain('ambiguous');
    expect(text).toContain('stop and ask before planning');
    expect(text).toContain('nudged:');
    expect(text).toContain('(timeout)');
    expect(text).toContain('evidence report');
    expect(text).toContain('done commands and their results');
  });

  it('honors a configured cue word', () => {
    const text = questPrompt('do it', { planPath: 'p.md', cue: 'mission' });
    expect(text).toContain('"mission"');
    expect(text).not.toContain('"quest"');
  });
});
