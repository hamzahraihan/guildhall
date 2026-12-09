import { describe, expect, it } from 'vitest';
import { globsOverlap, matchesGlob } from '../src/core/globs.ts';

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
