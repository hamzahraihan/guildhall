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
