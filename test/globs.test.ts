import { describe, expect, it } from 'vitest';
import { globToRegExp, globsOverlap, matchesGlob } from '../src/core/globs.ts';

describe('matchesGlob', () => {
  it('matches ** across segments', () => {
    expect(matchesGlob('src/**/*.ts', 'src/a/b/c.ts')).toBe(true);
    expect(matchesGlob('src/**/*.ts', 'src/c.ts')).toBe(true);
    expect(matchesGlob('src/**/*.ts', 'src/a/b/c.js')).toBe(false);
    expect(matchesGlob('**', 'anything/at/all.txt')).toBe(true);
  });

  it('matches single-segment wildcards and braces', () => {
    expect(matchesGlob('src/*.ts', 'src/a.ts')).toBe(true);
    expect(matchesGlob('src/*.ts', 'src/a/b.ts')).toBe(false);
    expect(matchesGlob('*.{ts,tsx}', 'x.tsx')).toBe(true);
    expect(matchesGlob('*.{ts,tsx}', 'x.js')).toBe(false);
    expect(matchesGlob('a?c.txt', 'abc.txt')).toBe(true);
  });

  it('normalizes backslashes', () => {
    expect(matchesGlob('src/**', 'src\\nested\\file.ts')).toBe(true);
  });

  it('reuses cached compilation without changing results', () => {
    const first = globToRegExp('src/*.ts');
    const second = globToRegExp('src/*.ts');
    expect(second.source).toBe(first.source);
    // Repeat matches (cache hits) agree with the first, uncached result.
    for (let i = 0; i < 5; i++) {
      expect(matchesGlob('src/*.ts', 'src/a.ts')).toBe(true);
      expect(matchesGlob('src/*.ts', 'src/a.js')).toBe(false);
    }
  });

  it('stays correct after cache churn beyond the bound (256 entries)', () => {
    // Distinct patterns far beyond the cap force eviction of the oldest.
    for (let i = 0; i < 600; i++) {
      expect(matchesGlob(`src/file${i}.ts`, `src/file${i}.ts`)).toBe(true);
      expect(matchesGlob(`src/file${i}.ts`, `src/other${i}.ts`)).toBe(false);
    }
    // Early and late patterns alike still match exactly as uncached.
    expect(matchesGlob('src/**/*.ts', 'src/a/b/c.ts')).toBe(true);
    expect(matchesGlob('src/file0.ts', 'src/file0.ts')).toBe(true);
    expect(matchesGlob('src/file599.ts', 'src/file599.ts')).toBe(true);
    expect(matchesGlob('src/file599.ts', 'src/file0.ts')).toBe(false);
  });
});

describe('globsOverlap', () => {
  it('detects obvious overlaps', () => {
    expect(globsOverlap('**', 'src/a.ts')).toBe(true);
    expect(globsOverlap('src/**', 'src/lib/x.ts')).toBe(true);
    expect(globsOverlap('src/*.ts', 'src/a.ts')).toBe(true);
    expect(globsOverlap('**/*.ts', 'src/a.ts')).toBe(true);
  });

  it('separates disjoint trees', () => {
    expect(globsOverlap('docs/**', 'src/**')).toBe(false);
    expect(globsOverlap('src/a.ts', 'src/b.ts')).toBe(false);
  });

  it('is conservative with wildcards', () => {
    // Could in principle be disjoint, but safety wins: report overlap.
    expect(globsOverlap('src/*.ts', 'src/*.js')).toBe(true);
  });
});
