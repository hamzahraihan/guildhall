/**
 * Agentbox Sandbox provider (issue #13): detection parses real capability
 * evidence (doctor/--help), the runner trusts the NDJSON `exited` event
 * over the agentbox process exit code, denials surface from stderr, and
 * the tools route done commands through the injected Sandbox port with
 * the denial logged in the ledger.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createAgentboxSandbox,
  detectAgentbox,
  parseAgentboxDoctor,
  resolveSandboxSetting,
  toWslPath,
  type AgentboxProbe,
  type AgentboxRunner,
} from '../src/adapter/sandbox.ts';
import { createGuildTools, type GuildToolDeps } from '../src/adapter/tools.ts';
import type { Sandbox } from '../src/core/ports.ts';
import { LedgerStore } from '../src/core/ledger/store.ts';

const out = (path: string) => join(path, 'done.log');

function fakeRunner(result: { code: number | null; stdout: string; stderr?: string }): {
  runner: AgentboxRunner;
  calls: Array<{ file: string; args: readonly string[] }>;
} {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const runner: AgentboxRunner = async (file, args) => {
    calls.push({ file, args });
    return { code: result.code, stdout: result.stdout, stderr: result.stderr ?? '', timedOut: false };
  };
  return { runner, calls };
}

const ndjson = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join('\n') + '\n';

describe('agentbox detection', () => {
  it('parses doctor output into the confinement capability', () => {
    expect(parseAgentboxDoctor('bubblewrap: ok (bubblewrap 0.9.0)\nlandlock: ABI 1 enforced\n')).toBe(true);
    expect(parseAgentboxDoctor('bubblewrap: missing\nlandlock: not available\n')).toBe(false);
  });

  it('detects a native agentbox and reads version + capabilities', async () => {
    const probe: AgentboxProbe = (file, args) => {
      if (file !== 'agentbox') return { status: null, stdout: '', stderr: '' };
      if (args[0] === '--version') return { status: 0, stdout: 'agentbox 0.1.0\n', stderr: '' };
      if (args[0] === 'doctor') return { status: 0, stdout: 'bubblewrap: ok (0.9.0)\nlandlock: ABI 1 enforced\n', stderr: '' };
      if (args[0] === 'run') return { status: 0, stdout: 'Usage: agentbox run [OPTIONS] --net <MODE>\n', stderr: '' };
      return { status: 1, stdout: '', stderr: '' };
    };
    const detection = await detectAgentbox({ probe, platform: 'linux' });
    expect(detection).toEqual({
      route: { kind: 'native', binary: 'agentbox' },
      confinesFs: true,
      deniesNetwork: true,
      version: '0.1.0',
    });
  });

  it('returns undefined when doctor cannot prove confinement', async () => {
    const probe: AgentboxProbe = (file, args) => {
      if (file !== 'agentbox') return { status: null, stdout: '', stderr: '' };
      if (args[0] === '--version') return { status: 0, stdout: 'agentbox 0.1.0\n', stderr: '' };
      if (args[0] === 'doctor') return { status: 1, stdout: 'bubblewrap: missing\n', stderr: '' };
      return { status: 1, stdout: '', stderr: '' };
    };
    expect(await detectAgentbox({ probe, platform: 'linux' })).toBeUndefined();
  });

  it('falls back to WSL on Windows and resolves the in-distro binary', async () => {
    const probe: AgentboxProbe = (file, args) => {
      if (file === 'agentbox') return { status: null, stdout: '', stderr: '' };
      if (file !== 'wsl.exe') return { status: 1, stdout: '', stderr: '' };
      if (args[0] === '-l') return { status: 0, stdout: 'Ubuntu-24.04\n', stderr: '' };
      const rest = args.slice(3); // after -d <distro> --
      if (rest[0] === 'bash') return { status: 0, stdout: '/home/hamzah_raihan/.cargo/bin/agentbox\n', stderr: '' };
      if (rest[0]?.endsWith('/agentbox') && rest[1] === '--version') return { status: 0, stdout: 'agentbox 0.1.0\n', stderr: '' };
      if (rest[0]?.endsWith('/agentbox') && rest[1] === 'doctor') {
        return { status: 0, stdout: 'bubblewrap: ok (0.9.0)\nwsl: detected\n', stderr: '' };
      }
      if (rest[0]?.endsWith('/agentbox') && rest[1] === 'run') return { status: 0, stdout: '--net <MODE>\n', stderr: '' };
      return { status: 1, stdout: '', stderr: '' };
    };
    const detection = await detectAgentbox({ probe, platform: 'win32' });
    expect(detection?.route).toEqual({
      kind: 'wsl',
      distro: 'Ubuntu-24.04',
      binaryPath: '/home/hamzah_raihan/.cargo/bin/agentbox',
    });
    expect(detection?.confinesFs).toBe(true);
    expect(detection?.deniesNetwork).toBe(true);
  });
});

describe('toWslPath', () => {
  it('maps Windows drive paths and refuses unmappable ones', () => {
    expect(toWslPath('C:\\work\\proj')).toBe('/mnt/c/work/proj');
    expect(toWslPath('G:\\Temp\\x')).toBe('/mnt/g/Temp/x');
    expect(toWslPath('C:')).toBe('/mnt/c');
    expect(toWslPath('relative/path')).toBeUndefined();
    expect(toWslPath('\\\\server\\share')).toBeUndefined();
  });
});

describe('sandbox setting', () => {
  it('maps off, provider values and on to startup behavior', () => {
    expect(resolveSandboxSetting('off')).toBe('off');
    expect(resolveSandboxSetting('auto')).toBe('detect');
    expect(resolveSandboxSetting('agentbox')).toBe('detect');
    expect(resolveSandboxSetting('on')).toBe('detect');
    expect(resolveSandboxSetting('bogus')).toBe('unknown');
  });
});

describe('agentbox sandbox runner', () => {
  const native = { kind: 'native' as const, binary: 'agentbox' };

  it('runs confined, assembling stdout/stderr text and trusting the exited code', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-sandbox-'));
    const { runner, calls } = fakeRunner({
      // The agentbox process exit (1) disagrees with the command (0): the
      // NDJSON `exited` event is the truth.
      code: 1,
      stdout: ndjson(
        { version: 1, type: 'started', command: ['npm', 'run', 'test'] },
        { version: 1, type: 'stdout', text: 'hello\n' },
        { version: 1, type: 'exited', code: 0, timed_out: false },
      ),
    });
    const sandbox = createAgentboxSandbox({
      detection: { route: native, confinesFs: true, deniesNetwork: true },
      runner,
    });
    const result = await sandbox.run('npm run test-a', {
      cwd: root,
      outputPath: out(root),
      timeoutMs: 3000,
      env: { FOO: 'bar', SECRET_TOKEN: 'nope', CARGO_TARGET_DIR: '/home/x/cargo-target' },
    });
    expect(result.exitCode).toBe(0);
    expect(result.denied).toBeUndefined();
    expect(readFileSync(out(root), 'utf8')).toContain('hello');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe('agentbox');
    expect(calls[0]!.args).toContain('--project');
    expect(calls[0]!.args).toContain(root);
    expect(calls[0]!.args).toContain('--net');
    expect(calls[0]!.args).toContain('off');
    // Portable env forwarded as an inner /usr/bin/env prefix.
    expect(calls[0]!.args).toContain('/usr/bin/env');
    expect(calls[0]!.args).toContain('CARGO_TARGET_DIR=/home/x/cargo-target');
    expect(calls[0]!.args).toContain('FOO=bar');
    expect(calls[0]!.args).toContain('SECRET_TOKEN=nope');
    expect(calls[0]!.args.slice(-3)).toEqual(['npm', 'run', 'test-a']);
  });

  it('routes through WSL via a staged native copy and drops Windows env', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-sandbox-'));
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const runner: AgentboxRunner = async (file, args) => {
      calls.push({ file, args });
      const joined = args.join(' ');
      if (joined.includes('printf %s')) return { code: 0, stdout: '/home/tester', stderr: '', timedOut: false };
      if (joined.includes('tar --exclude')) return { code: 0, stdout: '', stderr: '', timedOut: false };
      if (joined.includes('rm -rf')) return { code: 0, stdout: '', stderr: '', timedOut: false };
      return {
        code: 0,
        stdout: ndjson({ version: 1, type: 'exited', code: 0, timed_out: false }),
        stderr: '',
        timedOut: false,
      };
    };
    const sandbox = createAgentboxSandbox({
      detection: {
        route: { kind: 'wsl', distro: 'Ubuntu-24.04', binaryPath: '/home/x/.cargo/bin/agentbox' },
        confinesFs: true,
        deniesNetwork: true,
      },
      runner,
    });
    const result = await sandbox.run('cargo test', {
      cwd: 'C:\\work\\proj',
      outputPath: out(root),
      timeoutMs: 2000,
      env: { PATH: 'C:\\Windows\\system32', HOME: 'C:\\Users\\x', CARGO_HOME: '/home/x/.cargo', USERNAME: 'Asep Saepuloh', PATHEXT: '.COM;.EXE;.BAT' },
    });
    expect(result.exitCode).toBe(0);
    // Order: resolve $HOME, stage the project, run agentbox, remove the stage.
    expect(calls).toHaveLength(4);
    expect(calls[1]!.args.join(' ')).toContain('/mnt/c/work/proj');
    const runCall = calls[2]!;
    expect(runCall.file).toBe('wsl.exe');
    expect(runCall.args.slice(0, 4)).toEqual(['-d', 'Ubuntu-24.04', '--', '/home/x/.cargo/bin/agentbox']);
    const project = runCall.args[runCall.args.indexOf('--project') + 1]!;
    expect(project.startsWith('/home/tester/.guildhall-stage/')).toBe(true);
    expect(runCall.args.some((arg) => arg.startsWith('/mnt/c'))).toBe(false);
    expect(runCall.args).toContain('CARGO_HOME=/home/x/.cargo');
    // Spaced/semicolon values would corrupt wsl.exe argv joining (bare `env` false pass).
    expect(runCall.args.some((arg) => arg.includes('Saepuloh') || arg.includes('.COM'))).toBe(false);
    expect(runCall.args.some((arg) => arg.startsWith('PATH='))).toBe(false);
    expect(runCall.args.some((arg) => arg.startsWith('HOME='))).toBe(false);
    expect(runCall.args.slice(-2)).toEqual(['cargo', 'test']);
    expect(calls[3]!.args.join(' ')).toContain('rm -rf');
    expect(calls[3]!.args.join(' ')).toContain(project);
  });

  it('fails closed when WSL staging fails and never invokes agentbox', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-sandbox-'));
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const runner: AgentboxRunner = async (file, args) => {
      calls.push({ file, args });
      const joined = args.join(' ');
      if (joined.includes('printf %s')) return { code: 0, stdout: '/home/tester', stderr: '', timedOut: false };
      if (joined.includes('tar --exclude')) return { code: 1, stdout: '', stderr: 'tar: failed', timedOut: false };
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    };
    const sandbox = createAgentboxSandbox({
      detection: {
        route: { kind: 'wsl', distro: 'Ubuntu-24.04', binaryPath: '/home/x/.cargo/bin/agentbox' },
        confinesFs: true,
        deniesNetwork: true,
      },
      runner,
    });
    const result = await sandbox.run('cargo test', {
      cwd: 'C:\\work\\proj',
      outputPath: out(root),
      timeoutMs: 2000,
      env: {},
    });
    expect(result.exitCode).toBe(1);
    expect(readFileSync(out(root), 'utf8')).toContain('could not stage');
    expect(calls.some((call) => call.args.includes('/home/x/.cargo/bin/agentbox'))).toBe(false);
    // The partial stage is cleaned up.
    expect(calls.some((call) => call.args.join(' ').includes('rm -rf'))).toBe(true);
  });

  it('surfaces a confinement denial from stderr with the denied line', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-sandbox-'));
    const deniedLine = "touch: cannot touch '/etc/guildhall-probe-x': Read-only file system";
    const { runner } = fakeRunner({
      code: 0,
      stdout: ndjson(
        { version: 1, type: 'stderr', text: `${deniedLine}\n` },
        { version: 1, type: 'exited', code: 1, timed_out: false },
      ),
    });
    const sandbox = createAgentboxSandbox({
      detection: { route: native, confinesFs: true, deniesNetwork: true },
      runner,
    });
    const result = await sandbox.run('cargo test', {
      cwd: root,
      outputPath: out(root),
      timeoutMs: 2000,
      env: {},
    });
    expect(result.exitCode).toBe(1);
    expect(result.denied).toContain('Read-only file system');
    expect(result.denied).toContain('/etc/guildhall-probe-x');
  });

  it('maps a timed-out run to 124 and a missing exited event fails closed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-sandbox-'));
    const detection = { route: native, confinesFs: true, deniesNetwork: true } as const;
    const timedOut = createAgentboxSandbox({
      detection,
      runner: fakeRunner({
        code: 0,
        stdout: ndjson({ version: 1, type: 'exited', code: 0, timed_out: true }),
      }).runner,
    });
    expect(
      (await timedOut.run('cargo test', { cwd: root, outputPath: out(root), timeoutMs: 1000, env: {} })).exitCode,
    ).toBe(124);

    const noExit = createAgentboxSandbox({
      detection,
      runner: fakeRunner({
        code: 0,
        stdout: ndjson({ version: 1, type: 'started', command: ['cargo'] }),
      }).runner,
    });
    expect(
      (await noExit.run('cargo test', { cwd: root, outputPath: out(root), timeoutMs: 1000, env: {} })).exitCode,
    ).toBe(1);
  });

  it('refuses metacharacter commands and unmappable WSL cwds without spawning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-sandbox-'));
    const { runner, calls } = fakeRunner({ code: 0, stdout: '' });
    const sandbox = createAgentboxSandbox({
      detection: { route: native, confinesFs: true, deniesNetwork: true },
      runner,
    });
    const refused = await sandbox.run('npm run test; rm -rf /', {
      cwd: root,
      outputPath: out(root),
      timeoutMs: 1000,
      env: {},
    });
    expect(refused.exitCode).toBe(1);
    expect(readFileSync(out(root), 'utf8')).toContain('refused');
    expect(calls).toHaveLength(0);

    const wslSandbox = createAgentboxSandbox({
      detection: {
        route: { kind: 'wsl', distro: 'Ubuntu-24.04', binaryPath: '/home/x/.cargo/bin/agentbox' },
        confinesFs: true,
        deniesNetwork: true,
      },
      runner,
    });
    const unmappable = await wslSandbox.run('cargo test', {
      cwd: 'relative/path',
      outputPath: out(root),
      timeoutMs: 1000,
      env: {},
    });
    expect(unmappable.exitCode).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

describe('sandbox through the guild tools', () => {
  it('routes the done command through the injected Sandbox and logs the denial', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-sandbox-tools-'));
    const planPath = join(root, 'plan.md');
    writeFileSync(
      planPath,
      `# Plan\n\n\`\`\`guild-graph\nnodes:\n  - id: a\n    role: construct\n    goal: Create alpha.txt.\n    writes: [alpha.txt]\n    done: npm run test-a\n\`\`\`\n`,
      'utf8',
    );
    const seen: string[] = [];
    const sandbox: Sandbox = {
      confinesFs: true,
      deniesNetwork: true,
      async run(command, options) {
        // Baseline probe (backlog #6): fail so the brief is handed out; only
        // the report-time done routing is recorded/asserted below.
        if (options.outputPath.endsWith('probe.log')) return { exitCode: 1, outputPath: options.outputPath };
        seen.push(`${command} @ ${options.cwd}`);
        writeFileSync(options.outputPath, 'confined output\n', 'utf8');
        return {
          exitCode: 0,
          outputPath: options.outputPath,
          denied: "touch: cannot touch '/etc/guildhall-probe': Read-only file system",
        };
      },
    };
    const deps: GuildToolDeps = {
      workspaceRoot: root,
      runId: 'test-run',
      runDir: join(root, '.guild', 'runs', 'test-run'),
      planPath,
      sandboxed: true,
      sandbox,
      sandboxName: 'agentbox',
      changedPaths: async () => [],
      env: {},
    };
    const tools = createGuildTools(deps);
    const graph = tools.find((tool) => tool.name === 'guild_graph')!;
    const report = tools.find((tool) => tool.name === 'guild_report')!;

    await graph.execute({ action: 'next' }, { sessionID: 'gm' });
    await graph.execute({ action: 'brief', nodeId: 'a' }, { sessionID: 'gm' });
    const reported = await report.execute(
      { nodeId: 'a', status: 'done', summary: 'created alpha.txt' },
      { sessionID: 'ses_worker' },
    );
    expect(reported.output).toContain('node a: done');

    expect(seen).toEqual([`npm run test-a @ ${root}`]);
    const store = LedgerStore.open({ dir: deps.runDir, runId: deps.runId, now: () => 0 });
    const events = store.readAll();
    const gate = events.find((event) => event.type === 'gate_result');
    expect(gate?.payload).toMatchObject({ id: 'a', exitCode: 0 });
    const notes = events
      .filter((event) => event.type === 'note_added')
      .map((event) => (event.payload as { text?: string }).text ?? '');
    expect(notes.some((text) => text.includes('sandbox denied done command'))).toBe(true);
    const denialNote = notes.find((text) => text.includes('sandbox denied'))!;
    expect(denialNote).toContain('npm run test-a');
    expect(denialNote).toContain('Read-only file system');

    const status = await graph.execute({ action: 'status' }, { sessionID: 'gm' });
    expect(status.output).toContain('sandbox=agentbox');
    expect(status.output).not.toContain('no_sandbox');
    expect(store.fold().nodes.a?.state.state).toBe('done');
  });
});
