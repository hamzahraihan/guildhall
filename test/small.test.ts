import { describe, expect, it } from 'vitest';
import { detectQuestCue } from '../src/core/cue.ts';
import { capNote, estimateTokens } from '../src/core/notes.ts';
import { nextInChain, type TierChain } from '../src/core/tiers.ts';

describe('cue detection', () => {
  it('triggers only on the leading cue word', () => {
    expect(detectQuestCue('quest build a parser')).toBe(true);
    expect(detectQuestCue('Quest build a parser')).toBe(true);
    expect(detectQuestCue('/quest build a parser')).toBe(true);
    expect(detectQuestCue('please quest later')).toBe(false);
    expect(detectQuestCue('questing is not a cue')).toBe(false);
    expect(detectQuestCue('  quest')).toBe(true);
    expect(detectQuestCue('build it', 'build')).toBe(true);
  });
});

describe('field note cap', () => {
  it('estimates tokens conservatively', () => {
    expect(estimateTokens('12345678')).toBe(2);
    expect(estimateTokens('')).toBe(0);
  });

  it('caps long notes with a marker', () => {
    const long = 'x'.repeat(5000);
    const capped = capNote(long, 300);
    expect(estimateTokens(capped)).toBeLessThanOrEqual(300);
    expect(capped.endsWith('[truncated]')).toBe(true);
  });

  it('leaves short notes alone', () => {
    expect(capNote('short note', 300)).toBe('short note');
  });
});

describe('tier chains', () => {
  const chain: TierChain = { models: ['m1', 'm2', 'm3'], backoffMs: [1000, 5000], exhaustedBackoffMs: 30000 };

  it('walks the chain in order with backoff', () => {
    expect(nextInChain(chain)).toEqual({ model: 'm1', delayMs: 0, exhausted: false });
    expect(nextInChain(chain, 'm1')).toEqual({ model: 'm2', delayMs: 1000, exhausted: false });
    expect(nextInChain(chain, 'm2')).toEqual({ model: 'm3', delayMs: 5000, exhausted: false });
  });

  it('reports exhaustion', () => {
    expect(nextInChain(chain, 'm3')).toEqual({ delayMs: 30000, exhausted: true });
  });
});
