/**
 * Minimal glob algebra used for write-set scheduling and protected/writes
 * disjointness checks. Deliberately conservative: when two patterns *could*
 * match a common path we say yes, because both callers err on the safe side
 * (serialize more, reject ambiguous plans).
 */

/**
 * Bounded cache of compiled patterns. Patterns are few and repeat across
 * paths in overlap/judge checks, so reuse avoids recompiling per match.
 * Cap 256: comfortably covers a plan's pattern set while bounding memory;
 * the oldest inserted pattern is evicted first (FIFO). Cached regexes carry
 * no flags, so sharing one across `test` calls is stateless. A pattern that
 * fails to compile throws before caching, exactly as uncached.
 */
const GLOB_CACHE_MAX = 256;
const globCache = new Map<string, RegExp>();

/** Compile a glob to a RegExp over forward-slash paths. Supports *, **, ?, [...] and {a,b}. */
export function globToRegExp(glob: string): RegExp {
  const cached = globCache.get(glob);
  if (cached !== undefined) return cached;
  const compiled = new RegExp(`^${globSegmentSource(glob)}$`);
  if (globCache.size >= GLOB_CACHE_MAX) {
    const oldest = globCache.keys().next().value;
    if (oldest !== undefined) globCache.delete(oldest);
  }
  globCache.set(glob, compiled);
  return compiled;
}

function globSegmentSource(glob: string): string {
  let out = '';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // ** matches any number of segments (and may be empty)
        out += '.*';
        i += 2;
        if (glob[i] === '/') i += 1;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end === -1) {
        out += '\\[';
        i += 1;
        continue;
      }
      out += glob.slice(i, end + 1).replace(/^\[!/, '[^');
      i = end + 1;
      continue;
    }
    if (ch === '{') {
      const end = glob.indexOf('}', i + 1);
      if (end === -1) {
        out += '\\{';
        i += 1;
        continue;
      }
      const options = glob.slice(i + 1, end).split(',');
      out += `(?:${options.map(globSegmentSource).join('|')})`;
      i = end + 1;
      continue;
    }
    out += ch.replace(/[.+^$()|\\]/g, '\\$&');
    i += 1;
  }
  return out;
}

export function matchesGlob(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path.replace(/\\/g, '/'));
}

function splitSegments(pattern: string): string[] {
  return pattern.replace(/\\/g, '/').split('/').filter((s) => s !== '');
}

function segmentCouldOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const aWild = /[*?[{]/.test(a);
  const bWild = /[*?[{]/.test(b);
  if (!aWild && !bWild) return false;
  // Conservative: a wildcard segment may match anything the other could name,
  // except that two differently-suffixed literal tails are trivially disjoint.
  // Keep it simple and safe: wildcard vs anything overlaps.
  return true;
}

/**
 * True when some path could match both globs.
 * Conservative: may return true for disjoint patterns, never false for overlapping ones.
 */
export function globsOverlap(a: string, b: string): boolean {
  const as = splitSegments(a);
  const bs = splitSegments(b);
  let i = 0;
  let j = 0;
  while (i < as.length && j < bs.length) {
    const sa = as[i]!;
    const sb = bs[j]!;
    if (sa === '**' || sb === '**') return true;
    if (!segmentCouldOverlap(sa, sb)) return false;
    i += 1;
    j += 1;
  }
  // One pattern ended: the other must end too, or its remainder must be **
  if (i === as.length && j === bs.length) return true;
  if (i < as.length) return as.slice(i).every((s) => s === '**');
  return bs.slice(j).every((s) => s === '**');
}

/** True when any pattern in `left` overlaps any pattern in `right`. */
export function anyOverlap(left: readonly string[], right: readonly string[]): boolean {
  for (const a of left) for (const b of right) if (globsOverlap(a, b)) return true;
  return false;
}
