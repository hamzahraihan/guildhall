/**
 * The done policy: model-written done commands are a privilege boundary.
 * A command must be a plain invocation (no shell metacharacters) matching a
 * configured allowlist. Outside the allowlist: ask the host only when a
 * sandbox is present and this is not quest mode, otherwise refuse.
 * See docs/spec.md section 5 and docs/adr/0003-done-commands-as-privilege-boundary.md.
 */
import type { GateLayer } from './ledger/events.ts';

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

/**
 * Tokenized default allowlist, split once at module load instead of per call.
 * Assumes the readonly {@link DEFAULT_DONE_ALLOWLIST} constant is not mutated.
 */
const DEFAULT_ALLOWLIST_PATTERNS: readonly (readonly string[])[] = DEFAULT_DONE_ALLOWLIST.map((entry) =>
  entry.trim().split(/\s+/),
);

/**
 * Bounded cache for caller-supplied allowlists, keyed by their joined
 * contents (JSON), never by array identity — so mutating a caller's array
 * between calls yields a new key and fresh patterns. Cap 16 (oldest evicted
 * first): allowlist sets in play are few, and the bound caps memory.
 */
const ALLOWLIST_CACHE_MAX = 16;
const allowlistCache = new Map<string, readonly (readonly string[])[]>();

function tokenizedAllowlist(allowlist: readonly string[]): readonly (readonly string[])[] {
  if (allowlist === DEFAULT_DONE_ALLOWLIST) return DEFAULT_ALLOWLIST_PATTERNS;
  const key = JSON.stringify(allowlist);
  const cached = allowlistCache.get(key);
  if (cached !== undefined) return cached;
  const patterns = allowlist.map((entry) => entry.trim().split(/\s+/));
  if (allowlistCache.size >= ALLOWLIST_CACHE_MAX) {
    const oldest = allowlistCache.keys().next().value;
    if (oldest !== undefined) allowlistCache.delete(oldest);
  }
  allowlistCache.set(key, patterns);
  return patterns;
}

/** Characters that turn a plain invocation into a shell program. */
const SHELL_META = /[;&|<>$`"'()\n\r%^]/;

/**
 * Classify a done command into a gate layer (backlog #7). Coarse and
 * deterministic: package runners (`npm|pnpm|yarn|bun run *`) are always
 * `script`, even when the script body is a typecheck — classification sees
 * the runner, not what it wraps. Empty, shell-meta and otherwise
 * unclassifiable commands are `unknown`.
 */
export function classifyDoneCommand(command: string): GateLayer {
  const tokens = tokenize(command);
  if (!tokens) return 'unknown';
  const [head, second] = tokens;
  if (head === 'tsc' || head === 'eslint') return 'static-analysis';
  if (head === 'vitest' || head === 'jest' || head === 'pytest' || head === 'py.test') return 'verification';
  if ((head === 'go' || head === 'cargo') && second === 'test') return 'verification';
  if ((head === 'npm' || head === 'pnpm' || head === 'yarn' || head === 'bun') && second === 'run') return 'script';
  if (
    (head === 'node' || head === 'bun') &&
    tokens.slice(1).some((token) => /\.(?:mjs|js|cjs|ts)$/i.test(token))
  ) {
    return 'script';
  }
  return 'unknown';
}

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
  return tokenizedAllowlist(allowlist).some((pattern) => matchesPattern(tokens, pattern));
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
  // Toolchain location/cache roots (where, never what runs): the user's
  // configured homes and caches, so a scrubbed done command builds and
  // resolves exactly as the user's shell would. CARGO_TARGET_DIR's
  // per-node isolation in worktrees is handled at the executeDone call
  // site (src/adapter/tools.ts); here it only passes through.
  'CARGO_TARGET_DIR',
  'GOMODCACHE',
  'GOCACHE',
  'GOROOT',
  'PNPM_HOME',
  'BUN_INSTALL',
  'JAVA_HOME',
  'GRADLE_USER_HOME',
  'DOTNET_ROOT',
  'NUGET_PACKAGES',
  'PIP_CACHE_DIR',
  'UV_CACHE_DIR',
  'CONDA_PREFIX',
  'VIRTUAL_ENV',
  'PYENV_ROOT',
  'NVM_DIR',
  'VOLTA_HOME',
  'MISE_DATA_DIR',
  'ASDF_DATA_DIR',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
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

/**
 * Uppercased env allowlist as a Set, built once at module load instead of per
 * call. Assumes the readonly {@link ENV_ALLOWLIST} constant is not mutated;
 * the `env` argument itself is re-read on every call.
 */
const ENV_ALLOWLIST_SET: ReadonlySet<string> = new Set(ENV_ALLOWLIST.map((name) => name.toUpperCase()));

/**
 * Variables hard-denied even when named in {@link ENV_ALLOWLIST} or the
 * config `envPassthrough` escape hatch (ADR 0003 rationale: a done command
 * is model-written, so its environment must never carry code-loading
 * hooks). Two classes: (i) secret-named variables — matched by the same
 * name pattern family as `src/core/redact.ts` (`SECRET_NAME`, mirrored
 * here as {@link SECRET_ENV_NAME} because redact.ts does not export it) —
 * and (ii) loader/code-exec hooks below, plus any `LD_*`/`DYLD_*` prefixed
 * name. Erring on deny for debatable hooks (PYTHONHOME, RUBYOPT, ...) is
 * deliberate: a location variable mis-denied costs a config workaround,
 * a hook passed through costs the host.
 */
export const ENV_DENYLIST: readonly string[] = [
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'PYTHONPATH',
  'PYTHONHOME',
  'RUBYOPT',
  'RUSTFLAGS',
  'GOFLAGS',
  'JAVA_TOOL_OPTIONS',
  'NODE_PATH',
];

const ENV_DENYLIST_SET: ReadonlySet<string> = new Set(ENV_DENYLIST.map((name) => name.toUpperCase()));

/** Prefixes of loader-hook variables, denied whatever follows. */
const ENV_DENY_PREFIXES: readonly string[] = ['LD_', 'DYLD_'];

/** Secret-name pattern; mirrors `SECRET_NAME` in src/core/redact.ts. */
const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD/i;

function envHardDenied(key: string): boolean {
  if (SECRET_ENV_NAME.test(key)) return true;
  const upper = key.toUpperCase();
  if (ENV_DENYLIST_SET.has(upper)) return true;
  return ENV_DENY_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Keep only allowlisted variables from `env`; undefined values are dropped.
 * `extraPassthrough` (config `envPassthrough`) widens the allowlist per
 * call — matching stays case-insensitive with original key casing
 * preserved — but the hard denylist above always wins.
 */
export function scrubEnv(
  env: Record<string, string | undefined>,
  extraPassthrough?: readonly string[],
): Record<string, string> {
  const extra =
    extraPassthrough !== undefined && extraPassthrough.length > 0
      ? new Set(extraPassthrough.map((name) => name.toUpperCase()))
      : undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (envHardDenied(key)) continue;
    const upper = key.toUpperCase();
    if (!ENV_ALLOWLIST_SET.has(upper) && !extra?.has(upper)) continue;
    out[key] = value;
  }
  return out;
}
