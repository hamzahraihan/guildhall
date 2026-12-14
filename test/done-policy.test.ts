import { describe, expect, it } from 'vitest';
import {
  classifyDoneCommand,
  DONE_TIMEOUT_MS,
  decideDone,
  DEFAULT_DONE_ALLOWLIST,
  matchesAllowlist,
  scoutProbeAllowed,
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

describe('classifyDoneCommand (backlog #7 gate layers)', () => {
  it('classifies static-analysis runners', () => {
    expect(classifyDoneCommand('tsc --noEmit')).toBe('static-analysis');
    expect(classifyDoneCommand('eslint src')).toBe('static-analysis');
  });

  it('classifies verification runners', () => {
    expect(classifyDoneCommand('vitest run test/x.test.ts')).toBe('verification');
    expect(classifyDoneCommand('jest')).toBe('verification');
    expect(classifyDoneCommand('pytest -q')).toBe('verification');
    expect(classifyDoneCommand('py.test -q')).toBe('verification');
    expect(classifyDoneCommand('go test ./...')).toBe('verification');
    expect(classifyDoneCommand('cargo test --lib')).toBe('verification');
  });

  it('classifies package-runner commands coarsely as script', () => {
    expect(classifyDoneCommand('npm run eval-check')).toBe('script');
    // Coarse by decision: even a typecheck wrapped in a package script is
    // still 'script' — classification sees the runner, not the script body.
    expect(classifyDoneCommand('npm run check')).toBe('script');
    expect(classifyDoneCommand('pnpm run test')).toBe('script');
    expect(classifyDoneCommand('yarn run lint')).toBe('script');
    expect(classifyDoneCommand('bun run build')).toBe('script');
  });

  it('classifies direct script-file invocations as script', () => {
    expect(classifyDoneCommand('node eval/x.mjs')).toBe('script');
    expect(classifyDoneCommand('node scripts/check.js')).toBe('script');
    expect(classifyDoneCommand('bun eval/x.ts')).toBe('script');
  });

  it('classifies empty, unparseable and shell-meta commands as unknown', () => {
    expect(classifyDoneCommand('')).toBe('unknown');
    expect(classifyDoneCommand('   ')).toBe('unknown');
    expect(classifyDoneCommand('npm run test && rm -rf /')).toBe('unknown');
    expect(classifyDoneCommand('make test')).toBe('unknown');
    expect(classifyDoneCommand('go build ./...')).toBe('unknown');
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

  it('sees mutations of a custom allowlist array between calls', () => {
    const allowlist = ['make test'];
    expect(matchesAllowlist('make test', allowlist)).toBe(true);
    allowlist[0] = 'make build';
    expect(matchesAllowlist('make test', allowlist)).toBe(false);
    expect(matchesAllowlist('make build', allowlist)).toBe(true);
    allowlist.push('make lint');
    expect(matchesAllowlist('make lint', allowlist)).toBe(true);
    // The default allowlist is unaffected by custom-list churn.
    expect(matchesAllowlist('npm run test')).toBe(true);
  });

  it('stays correct after custom-allowlist cache churn beyond the bound (16 entries)', () => {
    for (let i = 0; i < 40; i++) {
      expect(matchesAllowlist(`tool${i} test`, [`tool${i} test`])).toBe(true);
      expect(matchesAllowlist(`tool${i} test`, [`tool${i} build`])).toBe(false);
    }
    // Evicted entries recompute to the same result as uncached.
    expect(matchesAllowlist('tool0 test', ['tool0 test'])).toBe(true);
    expect(matchesAllowlist('tool39 test', ['tool39 test'])).toBe(true);
    expect(matchesAllowlist('npm run test')).toBe(true);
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

describe('scoutProbeAllowed', () => {
  it('allows each listed read-only probe prefix', () => {
    for (const command of [
      'git status',
      'git status --porcelain',
      'git log --oneline -5',
      'git diff',
      'git diff HEAD -- src/core/done-policy.ts',
      'gh issue view 1',
      'gh issue list --limit 5',
      'opencode plugin list',
      'opencode debug agents',
    ]) {
      expect(scoutProbeAllowed(command), command).toBe(true);
    }
  });

  it('refuses metacharacter chaining', () => {
    expect(scoutProbeAllowed('git status; rm x')).toBe(false);
    expect(scoutProbeAllowed('git status $(x)')).toBe(false);
    expect(scoutProbeAllowed('git status && rm x')).toBe(false);
    expect(scoutProbeAllowed('git log | tee out.txt')).toBe(false);
  });

  it('refuses escape flags', () => {
    expect(scoutProbeAllowed('git diff --output=x')).toBe(false);
    expect(scoutProbeAllowed('git diff --output x')).toBe(false);
    expect(scoutProbeAllowed('git -c core.fsmonitor=x status')).toBe(false);
    expect(scoutProbeAllowed('git status -c core.fsmonitor=x')).toBe(false);
    expect(scoutProbeAllowed('git log --ext-diff')).toBe(false);
    expect(scoutProbeAllowed('gh issue view 1 --web')).toBe(false);
    expect(scoutProbeAllowed('gh issue view 1 --comment hi')).toBe(false);
  });

  it('refuses non-listed commands', () => {
    expect(scoutProbeAllowed('gh issue create')).toBe(false);
    expect(scoutProbeAllowed('git push')).toBe(false);
    expect(scoutProbeAllowed('cat x')).toBe(false);
    expect(scoutProbeAllowed('opencode debug config')).toBe(false);
    expect(scoutProbeAllowed('')).toBe(false);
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

  it('keeps toolchain location variables, including CARGO_TARGET_DIR with mixed-case keys', () => {
    expect(
      scrubEnv({
        PATH: '/bin',
        CARGO_TARGET_DIR: 'G:\\Temp\\rust\\target',
        Cargo_Target_Dir: 'x',
        GOCACHE: '/cache/go',
        GOMODCACHE: '/cache/gomod',
        GOROOT: '/usr/local/go',
        JAVA_HOME: '/jdk',
        PNPM_HOME: '/pnpm',
        BUN_INSTALL: '/bun',
        GRADLE_USER_HOME: '/gradle',
        DOTNET_ROOT: '/dotnet',
        NUGET_PACKAGES: '/nuget',
        PIP_CACHE_DIR: '/pip',
        UV_CACHE_DIR: '/uv',
        CONDA_PREFIX: '/conda',
        VIRTUAL_ENV: '/venv',
        PYENV_ROOT: '/pyenv',
        NVM_DIR: '/nvm',
        VOLTA_HOME: '/volta',
        MISE_DATA_DIR: '/mise',
        ASDF_DATA_DIR: '/asdf',
        XDG_CACHE_HOME: '/xdg-cache',
        XDG_DATA_HOME: '/xdg-data',
        XDG_CONFIG_HOME: '/xdg-config',
      }),
    ).toEqual(
      expect.objectContaining({
        CARGO_TARGET_DIR: 'G:\\Temp\\rust\\target',
        Cargo_Target_Dir: 'x',
        GOCACHE: '/cache/go',
        JAVA_HOME: '/jdk',
      }),
    );
  });

  it('keeps a custom variable only via the passthrough list, case-insensitively', () => {
    expect(scrubEnv({ PATH: '/bin', MY_CUSTOM_DIR: '/x' })).toEqual({ PATH: '/bin' });
    expect(scrubEnv({ PATH: '/bin', my_custom_dir: '/x' }, ['MY_CUSTOM_DIR'])).toEqual({ PATH: '/bin', my_custom_dir: '/x' });
  });

  it('hard-denies secret-named and loader/code-exec variables even via passthrough', () => {
    expect(
      scrubEnv(
        {
          PATH: '/bin',
          MY_API_KEY: 'k',
          GITHUB_TOKEN: 't',
          APP_SECRET: 's',
          DB_PASSWORD: 'p',
          RUSTFLAGS: '-C link-arg=-x',
          GOFLAGS: '-mod=mod',
          LD_LIBRARY_PATH: '/evil',
          LD_PRELOAD: '/evil.so',
          DYLD_INSERT_LIBRARIES: '/evil.dylib',
          NODE_OPTIONS: '--require evil',
          NODE_PATH: '/evil',
          PYTHONPATH: '/evil',
          PYTHONHOME: '/evil',
          RUBYOPT: '-require evil',
          JAVA_TOOL_OPTIONS: '-javaagent:/evil.jar',
        },
        ['MY_API_KEY', 'GITHUB_TOKEN', 'APP_SECRET', 'DB_PASSWORD', 'RUSTFLAGS', 'GOFLAGS', 'LD_LIBRARY_PATH', 'NODE_OPTIONS'],
      ),
    ).toEqual({ PATH: '/bin' });
  });

  it('drops undefined values', () => {
    expect(scrubEnv({ PATH: '/bin', HOME: undefined })).toEqual({ PATH: '/bin' });
  });

  it('re-reads a mutated env object between calls', () => {
    const env: Record<string, string | undefined> = { PATH: '/bin', SECRET_KEY: 's' };
    expect(scrubEnv(env)).toEqual({ PATH: '/bin' });
    env.PATH = '/usr/bin';
    env.HOME = '/home/x';
    env.SECRET_KEY = 'rotated';
    expect(scrubEnv(env)).toEqual({ PATH: '/usr/bin', HOME: '/home/x' });
    env.HOME = undefined;
    expect(scrubEnv(env)).toEqual({ PATH: '/usr/bin' });
  });

  it('exports the 300 second done timeout', () => {
    expect(DONE_TIMEOUT_MS).toBe(300_000);
  });
});
