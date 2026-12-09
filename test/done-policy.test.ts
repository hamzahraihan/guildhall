import { describe, expect, it } from 'vitest';
import {
  DONE_TIMEOUT_MS,
  decideDone,
  DEFAULT_DONE_ALLOWLIST,
  matchesAllowlist,
  scrubEnv,
  tokenize,
} from '../src/core/done-policy.ts';

describe('tokenize', () => {
  it('rejects shell metacharacters', () => {
    expect(tokenize('npm run test && rm -rf /')).toBeUndefined();
    expect(tokenize('npm run test; whoami')).toBeUndefined();
    expect(tokenize('npm run test | tee out.txt')).toBeUndefined();
    expect(tokenize('npm run $(whoami)')).toBeUndefined();
    expect(tokenize('   ')).toBeUndefined();
    expect(tokenize('npm run test')).toEqual(['npm', 'run', 'test']);
  });
});

describe('matchesAllowlist', () => {
  it('matches the default allowlist', () => {
    for (const command of [
      'npm run test',
      'pnpm run build',
      'bun run lint:fix',
      'vitest',
      'vitest run test/plan.test.ts',
      'tsc --noEmit',
      'eslint src',
      'pytest -q',
      'go test ./...',
      'cargo test --lib',
    ]) {
      expect(matchesAllowlist(command), command).toBe(true);
    }
  });

  it('rejects everything else', () => {
    expect(matchesAllowlist('rm -rf dist')).toBe(false);
    expect(matchesAllowlist('npm install left-pad')).toBe(false);
    expect(matchesAllowlist('node -e "process.exit(0)"')).toBe(false);
  });

  it('accepts a custom allowlist', () => {
    expect(matchesAllowlist('make test', ['make test'])).toBe(true);
    expect(matchesAllowlist('make test', DEFAULT_DONE_ALLOWLIST)).toBe(false);
  });
});

describe('decideDone', () => {
  it('allows allowlisted commands anywhere', () => {
    expect(decideDone('npm run test', { sandboxed: false, quest: true })).toEqual({ kind: 'allow' });
  });

  it('asks with a sandbox outside quest mode', () => {
    expect(decideDone('rm -rf dist', { sandboxed: true, quest: false })).toEqual({ kind: 'approve' });
  });

  it('refuses without a sandbox', () => {
    const decision = decideDone('rm -rf dist', { sandboxed: false, quest: false });
    expect(decision.kind).toBe('refuse');
  });

  it('refuses in quest mode even with a sandbox', () => {
    const decision = decideDone('rm -rf dist', { sandboxed: true, quest: true });
    expect(decision.kind).toBe('refuse');
  });
});

describe('scrubEnv', () => {
  it('keeps allowlisted variables, preserving key casing', () => {
    expect(scrubEnv({ Path: 'C:\\tools', HOME: '/home/x', ComSpec: 'cmd.exe' })).toEqual({
      Path: 'C:\\tools',
      HOME: '/home/x',
      ComSpec: 'cmd.exe',
    });
  });

  it('drops everything else, including loader hooks and secrets', () => {
    expect(
      scrubEnv({
        PATH: '/bin',
        NODE_OPTIONS: '--require evil',
        LD_PRELOAD: '/x.so',
        AWS_SECRET_ACCESS_KEY: 's',
        GITHUB_TOKEN: 't',
      }),
    ).toEqual({ PATH: '/bin' });
  });

  it('drops undefined values', () => {
    expect(scrubEnv({ PATH: '/bin', HOME: undefined })).toEqual({ PATH: '/bin' });
  });

  it('exports the 300 second done timeout', () => {
    expect(DONE_TIMEOUT_MS).toBe(300_000);
  });
});
