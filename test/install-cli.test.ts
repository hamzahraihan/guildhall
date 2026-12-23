/**
 * Installer CLI integration tests (issue #19): `guildhall install` (default),
 * `doctor` and `uninstall`, run in-process against temp home/workspace
 * directories so the developer's real OpenCode and Guildhall configs are
 * never read or written (the fixture-home pattern, scoped per test).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureGlobalConfigFile, globalConfigPath } from '../src/adapter/agentState.ts';
import { evaluateDoctor, formatDoctorLines, type DoctorInput } from '../src/cli/doctor.ts';
import { packageVersion, runCli, type CliContext } from '../src/cli/run.ts';
import { parseJsonc } from '../src/core/config.ts';
import { GUILDHALL_PLUGIN_ENTRY } from '../src/core/install-planner.ts';

const tempRoots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface RunOptions {
  readonly cwd: string;
  readonly home?: string;
  readonly hostVersion?: () => string | undefined;
}

interface RunResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

function run(argv: readonly string[], options: RunOptions): RunResult {
  const out: string[] = [];
  const err: string[] = [];
  const context: CliContext = {
    cwd: options.cwd,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    ...(options.home !== undefined ? { homeDir: options.home } : {}),
    ...(options.hostVersion !== undefined ? { hostVersion: options.hostVersion } : {}),
  };
  const code = runCli(argv, context);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function hostConfigPath(home: string): string {
  return join(home, '.config', 'opencode', 'opencode.jsonc');
}

function projectHostConfigPath(workspace: string): string {
  return join(workspace, 'opencode.jsonc');
}

function pluginsOf(text: string): unknown {
  const parsed = parseJsonc(text, 'host-config') as { plugins?: unknown };
  return parsed.plugins;
}

describe('guildhall install', () => {
  it('creates the host config and guildhall.jsonc on a fresh home', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run([], { home, cwd });

    expect(result.code).toBe(0);
    expect(pluginsOf(readFileSync(hostConfigPath(home), 'utf8'))).toEqual([GUILDHALL_PLUGIN_ENTRY]);
    expect(readFileSync(globalConfigPath(home), 'utf8')).toBe('{\n  "preset": "default"\n}\n');
  });

  it('is idempotent: a second run changes nothing', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    run([], { home, cwd });
    const hostBefore = readFileSync(hostConfigPath(home), 'utf8');
    const guildhallBefore = readFileSync(globalConfigPath(home), 'utf8');

    const second = run([], { home, cwd });

    expect(second.code).toBe(0);
    expect(second.out).toContain('already registered');
    expect(second.out).toContain('already exists');
    expect(readFileSync(hostConfigPath(home), 'utf8')).toBe(hostBefore);
    expect(readFileSync(globalConfigPath(home), 'utf8')).toBe(guildhallBefore);
    expect(pluginsOf(hostBefore)).toEqual([GUILDHALL_PLUGIN_ENTRY]);
  });

  it('never overwrites an edited guildhall.jsonc (byte-identical)', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    const path = globalConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const edited = '{\n  // my pins\n  "preset": "cheap"\n}\n';
    writeFileSync(path, edited, 'utf8');

    const result = run([], { home, cwd });

    expect(result.code).toBe(0);
    expect(result.out).toContain('already exists');
    expect(readFileSync(path, 'utf8')).toBe(edited);
  });

  it('--dry-run writes nothing', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run(['--dry-run'], { home, cwd });

    expect(result.code).toBe(0);
    expect(result.out).toContain('[dry-run]');
    expect(result.out).toContain(GUILDHALL_PLUGIN_ENTRY);
    expect(existsSync(hostConfigPath(home))).toBe(false);
    expect(existsSync(globalConfigPath(home))).toBe(false);
  });

  it('--preset writes the chosen preset selector', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run(['--preset', 'custom'], { home, cwd });

    expect(result.code).toBe(0);
    expect(readFileSync(globalConfigPath(home), 'utf8')).toBe('{\n  "preset": "custom"\n}\n');
  });

  it('--project targets the project host config', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run(['--project'], { home, cwd });

    expect(result.code).toBe(0);
    expect(result.out).toContain('(project)');
    expect(pluginsOf(readFileSync(projectHostConfigPath(cwd), 'utf8'))).toEqual([GUILDHALL_PLUGIN_ENTRY]);
    expect(existsSync(hostConfigPath(home))).toBe(false);
    // guildhall.jsonc is still the global one the plugin reads.
    expect(existsSync(globalConfigPath(home))).toBe(true);
  });

  it('appends to an existing plugins array and preserves comments', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    const path = hostConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{\n  // keep this comment\n  "plugins": ["other-plugin"]\n}\n', 'utf8');

    const result = run([], { home, cwd });

    expect(result.code).toBe(0);
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('// keep this comment');
    expect(pluginsOf(text)).toEqual(['other-plugin', GUILDHALL_PLUGIN_ENTRY]);
  });

  it('creates guildhall.jsonc when the plugin is already registered', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    const path = hostConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `{ "plugins": ["${GUILDHALL_PLUGIN_ENTRY}"] }\n`, 'utf8');

    const result = run([], { home, cwd });

    expect(result.code).toBe(0);
    expect(result.out).toContain('already registered');
    expect(existsSync(globalConfigPath(home))).toBe(true);
  });

  it('exits non-zero with the snippet and writes nothing on malformed host config', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    const path = hostConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const malformed = '{\n  "plugins": [\n';
    writeFileSync(path, malformed, 'utf8');

    const result = run([], { home, cwd });

    expect(result.code).toBe(1);
    expect(result.err).toContain('"plugins": ["@hamzahraihan/guildhall"]');
    expect(readFileSync(path, 'utf8')).toBe(malformed);
    expect(existsSync(globalConfigPath(home))).toBe(false);
  });

  it('leaves guildhall.jsonc alone when --dry-run would have created it', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');

    run(['--dry-run', '--preset', 'custom'], { home, cwd });

    expect(existsSync(globalConfigPath(home))).toBe(false);
  });
});

describe('guildhall uninstall', () => {
  it('removes the plugin entry but keeps guildhall.jsonc', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    run([], { home, cwd });

    const result = run(['uninstall'], { home, cwd });

    expect(result.code).toBe(0);
    expect(pluginsOf(readFileSync(hostConfigPath(home), 'utf8'))).toEqual([]);
    expect(existsSync(globalConfigPath(home))).toBe(true);
  });

  it('--purge also removes guildhall.jsonc', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    run([], { home, cwd });

    const result = run(['uninstall', '--purge'], { home, cwd });

    expect(result.code).toBe(0);
    expect(existsSync(globalConfigPath(home))).toBe(false);
  });

  it('keeps other entries and comments', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    const path = hostConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `{\n  // keep\n  "plugins": ["other-plugin", "${GUILDHALL_PLUGIN_ENTRY}"]\n}\n`,
      'utf8',
    );

    const result = run(['uninstall'], { home, cwd });

    expect(result.code).toBe(0);
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('// keep');
    expect(pluginsOf(text)).toEqual(['other-plugin']);
  });

  it('is a no-op when the entry is absent', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run(['uninstall'], { home, cwd });

    expect(result.code).toBe(0);
    expect(result.out).toContain('no Guildhall plugin entry found');
  });

  it('--dry-run removes nothing', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    run([], { home, cwd });
    const before = readFileSync(hostConfigPath(home), 'utf8');

    const result = run(['uninstall', '--dry-run', '--purge'], { home, cwd });

    expect(result.code).toBe(0);
    expect(readFileSync(hostConfigPath(home), 'utf8')).toBe(before);
    expect(existsSync(globalConfigPath(home))).toBe(true);
  });
});

describe('guildhall doctor', () => {
  it('reports host version, registration and active preset', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    run([], { home, cwd });

    const result = run(['doctor'], { home, cwd, hostVersion: () => '9.9.9' });

    expect(result.code).toBe(0);
    expect(result.out).toContain('opencode 9.9.9');
    expect(result.out).toContain('(registered)');
    expect(result.out).toContain('preset: default');
    expect(result.out).toContain('guildhall config: valid');
  });

  it('exits non-zero when the plugin is not registered', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run(['doctor'], { home, cwd, hostVersion: () => undefined });

    expect(result.code).toBe(1);
    expect(result.out).toContain('not registered');
    expect(result.out).toContain('version unknown');
  });

  it('exits non-zero on an invalid guildhall.jsonc', () => {
    const home = join(tempDir('guildhall-cli-'), 'home');
    const cwd = tempDir('guildhall-cli-ws-');
    run([], { home, cwd });
    writeFileSync(globalConfigPath(home), '{ "preset": ', 'utf8');

    const result = run(['doctor'], { home, cwd, hostVersion: () => '9.9.9' });

    expect(result.code).toBe(1);
    expect(result.out).toContain('guildhall config: invalid');
  });
});

describe('doctor check evaluation', () => {
  const hostConfig = 'C:/home/.config/opencode/opencode.jsonc';
  const guildhallConfig = 'C:/home/.config/opencode/guildhall.jsonc';
  const baseInput: DoctorInput = {
    hostVersion: '9.9.9',
    registration: { path: hostConfig, registered: true },
    config: { kind: 'valid', sources: [guildhallConfig], warnings: [] },
    integrations: { sandbox: 'off (null)', workspace: 'off (null)', degraded: [] },
    version: '1.3.5',
  };

  function linesFor(input: DoctorInput): string {
    return formatDoctorLines(evaluateDoctor(input)).join('\n');
  }

  it('passes when the plugin is registered and the config is valid', () => {
    const result = evaluateDoctor(baseInput);

    expect(result.ok).toBe(true);
    expect(result.report.configFiles).toEqual([guildhallConfig]);
    const lines = linesFor(baseInput);
    expect(lines).toContain('host: opencode 9.9.9');
    expect(lines).toContain(`host config: ${hostConfig} (registered)`);
    expect(lines).toContain(`guildhall config: valid (${guildhallConfig})`);
    expect(lines).toContain('Version: 1.3.5');
  });

  it('fails when the plugin is not registered', () => {
    const result = evaluateDoctor({ ...baseInput, registration: { path: hostConfig, registered: false } });

    expect(result.ok).toBe(false);
    expect(linesFor({ ...baseInput, registration: { path: hostConfig, registered: false } })).toContain(
      'not registered',
    );
  });

  it('shows an unsafe host config problem without claiming registration', () => {
    const lines = linesFor({
      ...baseInput,
      registration: { path: hostConfig, registered: false, issue: `${hostConfig}: malformed JSONC` },
    });

    expect(lines).toContain(`host config problem: ${hostConfig}: malformed JSONC`);
  });

  it('fails on an invalid guildhall config and still names the config files', () => {
    const input: DoctorInput = {
      ...baseInput,
      config: { kind: 'invalid', message: 'preset: expected a non-empty preset name', sources: [guildhallConfig] },
    };
    const result = evaluateDoctor(input);

    expect(result.ok).toBe(false);
    expect(result.config.valid).toBe(false);
    expect(result.config.error).toBe('preset: expected a non-empty preset name');
    const lines = linesFor(input);
    expect(lines).toContain('guildhall config: invalid: preset: expected a non-empty preset name');
    expect(lines).toContain(`Config files: ${guildhallConfig}`);
    expect(lines).toContain('Preset: none');
  });

  it('carries the preset and its source into the shared status line', () => {
    const input: DoctorInput = {
      ...baseInput,
      config: { kind: 'valid', sources: [], warnings: [], preset: { name: 'custom', source: 'user' } },
    };

    expect(evaluateDoctor(input).report.preset).toEqual({ name: 'custom', source: 'user' });
    const lines = linesFor(input);
    expect(lines).toContain('Preset: custom (user)');
    expect(lines).toContain('preset: custom');
  });

  it('says the host version is unknown when the probe found nothing', () => {
    const lines = linesFor({ ...baseInput, hostVersion: undefined });

    expect(lines).toContain('host: opencode not found on PATH (version unknown)');
  });

  it('reports configured integration modes and degradations truthfully', () => {
    const lines = linesFor({
      ...baseInput,
      integrations: {
        sandbox: 'agentbox',
        workspace: 'antakarsa',
        degraded: ['sandbox-fallback', 'workspace-unavailable'],
      },
    });

    expect(lines).toContain(
      'Integrations: sandbox=agentbox, workspace=antakarsa; degraded: sandbox-fallback, workspace-unavailable',
    );
  });

  it('shows config warnings and defaults when no config file is loaded', () => {
    const lines = linesFor({
      ...baseInput,
      config: { kind: 'valid', sources: [], warnings: ['unknown key "bogus"'] },
    });

    expect(lines).toContain('guildhall config: valid (no guildhall.jsonc found (defaults apply))');
    expect(lines).toContain('warning: unknown key "bogus"');
    expect(lines).toContain('Config files: none');
  });
});

describe('guildhall top-level flags', () => {
  it('--version prints the package version', () => {
    const cwd = tempDir('guildhall-cli-ws-');
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as { version: string };

    const result = run(['--version'], { cwd });

    expect(result.code).toBe(0);
    expect(result.out.trim()).toBe(manifest.version);
    expect(packageVersion()).toBe(manifest.version);
  });

  it('-h prints usage with every command and flag', () => {
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run(['-h'], { cwd });

    expect(result.code).toBe(0);
    for (const token of ['install', 'doctor', 'uninstall', '--yes', '--dry-run', '--project', '--preset', '--purge', '--version']) {
      expect(result.out).toContain(token);
    }
  });

  it('rejects an unknown flag with exit code 2', () => {
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run(['--bogus'], { cwd });

    expect(result.code).toBe(2);
    expect(result.err).toContain('unknown flag');
  });

  it('rejects an unknown command with exit code 2', () => {
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run(['frobnicate'], { cwd });

    expect(result.code).toBe(2);
    expect(result.err).toContain('unknown command');
  });

  it('requires a value for --preset', () => {
    const cwd = tempDir('guildhall-cli-ws-');

    const result = run(['--preset'], { cwd });

    expect(result.code).toBe(2);
    expect(result.err).toContain('--preset requires');
  });
});

describe('ensureGlobalConfigFile preset parameter', () => {
  it('writes the requested preset and keeps the default byte-identical', () => {
    const home = tempDir('guildhall-cli-home-');
    expect(ensureGlobalConfigFile(home, 'cheap')).toBe(true);
    expect(readFileSync(globalConfigPath(home), 'utf8')).toBe('{\n  "preset": "cheap"\n}\n');
  });
});

describe('home resolution', () => {
  it('falls back to os.homedir() exactly like the plugin', () => {
    const home = tempDir('guildhall-cli-home-');
    const cwd = tempDir('guildhall-cli-ws-');
    const savedProfile = process.env['USERPROFILE'];
    const savedHome = process.env['HOME'];
    process.env['USERPROFILE'] = home;
    process.env['HOME'] = home;
    try {
      const result = run([], { cwd });
      expect(result.code).toBe(0);
      expect(existsSync(hostConfigPath(home))).toBe(true);
      expect(existsSync(globalConfigPath(home))).toBe(true);
    } finally {
      if (savedProfile === undefined) delete process.env['USERPROFILE'];
      else process.env['USERPROFILE'] = savedProfile;
      if (savedHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = savedHome;
    }
  });
});
