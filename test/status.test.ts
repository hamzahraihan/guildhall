/**
 * Status snapshot tests: structured report plus stable lines for /status and
 * the CLI doctor, built without reading the environment.
 */
import { describe, expect, it } from 'vitest';
import { ONBOARDING_HINT_LINE } from '../src/core/help.ts';
import {
  buildStatusReport,
  formatStatusLines,
  type StatusInput,
  type StatusReport,
} from '../src/core/status.ts';

const baseInput: StatusInput = {
  configFiles: [],
  integrations: { sandbox: 'off (null)', workspace: 'off (null)', degraded: [] },
  version: '1.3.5',
};

function linesFor(input: StatusInput): readonly string[] {
  return formatStatusLines(buildStatusReport(input));
}

describe('status report', () => {
  it('reports an active run with id, state and flags', () => {
    const input: StatusInput = {
      ...baseInput,
      run: { id: 'demo', state: 'running', stopped: false },
    };
    const report = buildStatusReport(input);
    expect(report.run).toEqual({ id: 'demo', state: 'running', stopped: false });
    expect(linesFor(input)).toContain('Run: demo (running)');

    expect(linesFor({ ...baseInput, run: { id: 'demo', state: 'running', stopped: true } })).toContain(
      'Run: demo (running, stopped)',
    );
    expect(linesFor({ ...baseInput, run: { id: 'demo', state: 'complete', finished: true } })).toContain(
      'Run: demo (complete, finished)',
    );
  });

  it('reports no run when none is given', () => {
    const report = buildStatusReport(baseInput);
    expect(report.run).toBeNull();
    expect(linesFor(baseInput)[0]).toBe('Run: none');
  });

  it('distinguishes built-in, user and absent presets', () => {
    expect(linesFor({ ...baseInput, preset: { name: 'default', source: 'built-in' } })).toContain(
      'Preset: default (built-in)',
    );
    expect(linesFor({ ...baseInput, preset: { name: 'custom', source: 'user' } })).toContain(
      'Preset: custom (user)',
    );
    expect(buildStatusReport(baseInput).preset).toBeNull();
    expect(linesFor(baseInput)).toContain('Preset: none');
  });

  it('reports config files or none', () => {
    expect(linesFor(baseInput)).toContain('Config files: none');
    expect(
      linesFor({
        ...baseInput,
        configFiles: ['C:/Users/me/.config/opencode/guildhall.jsonc', 'project/.opencode/guildhall.jsonc'],
      }),
    ).toContain(
      'Config files: C:/Users/me/.config/opencode/guildhall.jsonc, project/.opencode/guildhall.jsonc',
    );
  });

  it('reports integration modes and degraded events truthfully', () => {
    expect(linesFor(baseInput)).toContain('Integrations: sandbox=off (null), workspace=off (null)');
    expect(linesFor(baseInput).join('\n')).not.toContain('degraded:');
    expect(
      linesFor({
        ...baseInput,
        integrations: {
          sandbox: 'agentbox',
          workspace: 'antakarsa',
          degraded: ['sandbox-fallback', 'workspace-unavailable'],
        },
      }),
    ).toContain(
      'Integrations: sandbox=agentbox, workspace=antakarsa; degraded: sandbox-fallback, workspace-unavailable',
    );
  });

  it('reports the version and appends the onboarding hint only on first run', () => {
    const lines = linesFor(baseInput);
    expect(lines).toContain('Version: 1.3.5');
    expect(lines).not.toContain(ONBOARDING_HINT_LINE);

    const firstRun = linesFor({ ...baseInput, firstRun: true });
    expect(firstRun.at(-1)).toBe(ONBOARDING_HINT_LINE);
    expect(firstRun.slice(0, -1)).toEqual([...lines]);
  });

  it('keeps a stable line order and copies input arrays into the report', () => {
    const configFiles = ['a.jsonc'];
    const degraded = ['sandbox-fallback'];
    const report: StatusReport = buildStatusReport({
      run: { id: 'r', state: 'ready' },
      preset: { name: 'default', source: 'built-in' },
      configFiles,
      integrations: { sandbox: 'off', workspace: 'off', degraded },
      version: '9.9.9',
      firstRun: false,
    });
    configFiles.push('mutated.jsonc');
    degraded.push('mutated-degradation');
    expect(report.configFiles).toEqual(['a.jsonc']);
    expect(report.integrations.degraded).toEqual(['sandbox-fallback']);
    expect(formatStatusLines(report)).toEqual([
      'Run: r (ready)',
      'Preset: default (built-in)',
      'Config files: a.jsonc',
      'Integrations: sandbox=off, workspace=off; degraded: sandbox-fallback',
      'Version: 9.9.9',
    ]);
  });
});
