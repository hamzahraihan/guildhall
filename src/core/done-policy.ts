/**
 * The done policy: model-written done commands are a privilege boundary.
 * A command must be a plain invocation (no shell metacharacters) matching a
 * configured allowlist. Outside the allowlist: ask the host only when a
 * sandbox is present and this is not quest mode, otherwise refuse.
 * See docs/spec.md section 5 and docs/adr/0003-done-commands-as-privilege-boundary.md.
 */

export const DEFAULT_DONE_ALLOWLIST: readonly string[] = [
  'npm run *',
  'pnpm run *',
  'yarn run *',
  'bun run *',
  'vitest',
  'vitest *',
  'jest',
  'jest *',
  'tsc',
  'tsc *',
  'eslint',
  'eslint *',
  'pytest',
  'pytest *',
  'go test',
  'go test *',
  'cargo test',
  'cargo test *',
];

/** Characters that turn a plain invocation into a shell program. */
const SHELL_META = /[;&|<>$`"'()\n\r%^]/;

export function tokenize(command: string): string[] | undefined {
  if (SHELL_META.test(command)) return undefined;
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

/**
 * Match a command against an allowlist entry. `*` as the last token matches
 * any remaining tokens (zero or more); elsewhere it matches exactly one token.
 */
export function matchesAllowlist(command: string, allowlist: readonly string[] = DEFAULT_DONE_ALLOWLIST): boolean {
  const tokens = tokenize(command);
  if (!tokens) return false;
  return allowlist.some((entry) => matchesPattern(tokens, entry.trim().split(/\s+/)));
}

function matchesPattern(tokens: readonly string[], pattern: readonly string[]): boolean {
  for (let i = 0; i < pattern.length; i++) {
    const part = pattern[i];
    if (part === '*') {
      // A trailing * matches the remaining tokens, zero or more.
      if (i === pattern.length - 1) return true;
      if (i >= tokens.length) return false;
      return matchesPattern(tokens.slice(i + 1), pattern.slice(i + 1));
    }
    if (tokens[i] !== part) return false;
  }
  return tokens.length === pattern.length;
}

export interface DonePolicy {
  readonly allowlist?: readonly string[];
  /** True when the Sandbox port actually confines execution. */
  readonly sandboxed: boolean;
  /** Quest mode refuses instead of asking, sandbox or not. */
  readonly quest: boolean;
}

export type DoneDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'approve' }
  | { readonly kind: 'refuse'; readonly reason: string };

/** Leading-token prefixes a read-only scout probe may use. */
const SCOUT_PROBE_PREFIXES: readonly (readonly string[])[] = [
  ['git', 'status'],
  ['git', 'log'],
  ['git', 'diff'],
  ['gh', 'issue', 'view'],
  ['gh', 'issue', 'list'],
  ['opencode', 'plugin', 'list'],
  ['opencode', 'debug', 'agents'],
];

/**
 * Flags that turn an otherwise read-only probe into a write, pager, editor,
 * or config escape, so a scout probe carrying any of them is refused.
 */
const SCOUT_PROBE_REFUSED_FLAGS: ReadonlySet<string> = new Set([
  '--output',
  '--ext-diff',
  '--textconv',
  '-c',
  '--config-env',
  '--web',
  '--comment',
  '--edit',
]);

/**
 * True only for a plain (metacharacter-free) scout recon probe: an exact
 * leading-token prefix from {@link SCOUT_PROBE_PREFIXES} and no refused flag
 * anywhere in the command. The adapter hook is the authority for scouts;
 * host permissions only make these probes reachable.
 */
export function scoutProbeAllowed(command: string): boolean {
  const tokens = tokenize(command);
  if (!tokens) return false;
  if (
    tokens.some(
      (token) => SCOUT_PROBE_REFUSED_FLAGS.has(token) || token.startsWith('--output='),
    )
  ) {
    return false;
  }
  return SCOUT_PROBE_PREFIXES.some(
    (prefix) =>
      tokens.length >= prefix.length && prefix.every((token, index) => tokens[index] === token),
  );
}

export function decideDone(command: string, policy: DonePolicy): DoneDecision {
  const allowlist = policy.allowlist ?? DEFAULT_DONE_ALLOWLIST;
  if (matchesAllowlist(command, allowlist)) return { kind: 'allow' };
  if (policy.quest) {
    return { kind: 'refuse', reason: 'quest mode runs only allowlisted done commands' };
  }
  if (!policy.sandboxed) {
    return { kind: 'refuse', reason: 'no sandbox: only allowlisted done commands may run' };
  }
  return { kind: 'approve' };
}

/** Default timeout for done commands and node shell commands (docs/spec.md section 5). */
export const DONE_TIMEOUT_MS = 300_000;

/**
 * Environment variables a done or node shell command may inherit. Everything
 * else — credentials, tokens, loader hooks such as NODE_OPTIONS or
 * LD_PRELOAD — is dropped: the environment is an allowlist, never inherited
 * wholesale (docs/spec.md section 5). Matching is case-insensitive (Windows
 * env keys are); the original key casing is preserved.
 */
export const ENV_ALLOWLIST: readonly string[] = [
  // Executable resolution.
  'PATH',
  'PATHEXT',
  // Home roots toolchains use for config and caches.
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  // Identity and locale.
  'USER',
  'USERNAME',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LANGUAGE',
  'TERM',
  // Temp directories.
  'TMP',
  'TEMP',
  'TMPDIR',
  // Windows process launch.
  'SystemRoot',
  'windir',
  'ComSpec',
  // App mode selection (not a code-loading hook like NODE_OPTIONS).
  'NODE_ENV',
];

/** Keep only allowlisted variables from `env`; undefined values are dropped. */
export function scrubEnv(env: Record<string, string | undefined>): Record<string, string> {
  const allowed = new Set(ENV_ALLOWLIST.map((name) => name.toUpperCase()));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!allowed.has(key.toUpperCase())) continue;
    out[key] = value;
  }
  return out;
}
