/**
 * Structured status snapshot shared by `/status` and the CLI doctor. Pure:
 * callers gather the facts; this module only models and formats them (no fs,
 * no host imports, no environment reads).
 */
import { ONBOARDING_HINT_LINE } from './help.ts';

export interface StatusRun {
  readonly id: string;
  readonly state: string;
  readonly finished?: boolean;
  readonly stopped?: boolean;
}

export interface StatusPreset {
  readonly name: string;
  readonly source: string;
}

export interface StatusIntegrations {
  readonly sandbox: string;
  readonly workspace: string;
  readonly degraded: readonly string[];
}

export interface StatusInput {
  readonly run?: StatusRun;
  readonly preset?: StatusPreset;
  readonly configFiles: readonly string[];
  readonly integrations: StatusIntegrations;
  readonly version: string;
  readonly firstRun?: boolean;
}

export interface StatusReport {
  readonly run: StatusRun | null;
  readonly preset: StatusPreset | null;
  readonly configFiles: readonly string[];
  readonly integrations: StatusIntegrations;
  readonly version: string;
  readonly firstRun: boolean;
}

/** Build the typed report from what the caller observed. */
export function buildStatusReport(input: StatusInput): StatusReport {
  return {
    run: input.run ?? null,
    preset: input.preset ?? null,
    configFiles: [...input.configFiles],
    integrations: {
      sandbox: input.integrations.sandbox,
      workspace: input.integrations.workspace,
      degraded: [...input.integrations.degraded],
    },
    version: input.version,
    firstRun: input.firstRun === true,
  };
}

/** Render the report as stable, one-fact-per-line status lines. */
export function formatStatusLines(report: StatusReport): readonly string[] {
  const runLine = (() => {
    if (report.run === null) return 'Run: none';
    const tags = [report.run.state];
    if (report.run.finished === true && !tags.includes('finished')) tags.push('finished');
    if (report.run.stopped === true && !tags.includes('stopped')) tags.push('stopped');
    return `Run: ${report.run.id} (${tags.join(', ')})`;
  })();
  const presetLine =
    report.preset === null ? 'Preset: none' : `Preset: ${report.preset.name} (${report.preset.source})`;
  const filesLine =
    report.configFiles.length === 0 ? 'Config files: none' : `Config files: ${report.configFiles.join(', ')}`;
  const degraded = report.integrations.degraded;
  const integrationsLine =
    `Integrations: sandbox=${report.integrations.sandbox}, workspace=${report.integrations.workspace}` +
    (degraded.length > 0 ? `; degraded: ${degraded.join(', ')}` : '');
  const lines = [
    runLine,
    presetLine,
    filesLine,
    integrationsLine,
    `Version: ${report.version}`,
  ];
  if (report.firstRun) lines.push(ONBOARDING_HINT_LINE);
  return lines;
}
