/**
 * Doctor check evaluation (issue #21): the pure half of `guildhall doctor`.
 *
 * The CLI (src/cli/run.ts) gathers the facts that need the outside world (the
 * host version probe, host config paths and text, the loaded guildhall config)
 * and hands them here. This module only decides pass/fail and formats the
 * output: the shared status block comes from src/core/status.ts, the same
 * report `/status` renders, so both surfaces tell the same truth; the
 * doctor-only detail lines (host, registration, config validity) sit above it.
 *
 * Pure: no filesystem, no process and no host imports.
 */
import {
  buildStatusReport,
  formatStatusLines,
  type StatusIntegrations,
  type StatusPreset,
  type StatusReport,
} from '../core/status.ts';

/** Plugin registration state in the host OpenCode config. */
export interface DoctorRegistration {
  /** Host config file the check looked at. */
  readonly path: string;
  readonly registered: boolean;
  /** Why the host config cannot be read or edited safely, when it cannot. */
  readonly issue?: string;
}

/** The loaded guildhall config, or the error that made it invalid. */
export type DoctorConfigInput =
  | {
      readonly kind: 'valid';
      readonly sources: readonly string[];
      readonly warnings: readonly string[];
      /** Active preset and its source ('built-in' or 'user'). */
      readonly preset?: StatusPreset;
    }
  | {
      readonly kind: 'invalid';
      readonly message: string;
      /** Config files that exist, when the caller could still name them. */
      readonly sources?: readonly string[];
    };

/** Everything the doctor checks need, already gathered by the CLI. */
export interface DoctorInput {
  /** `opencode --version` output; undefined when the host is not on PATH. */
  readonly hostVersion: string | undefined;
  readonly registration: DoctorRegistration;
  readonly config: DoctorConfigInput;
  /** Integration modes and degradations, in the shape `/status` reports. */
  readonly integrations: StatusIntegrations;
  /** Guildhall package version. */
  readonly version: string;
}

/** The normalized config check carried by a {@link DoctorResult}. */
export interface DoctorConfigCheck {
  readonly valid: boolean;
  readonly sources: readonly string[];
  readonly warnings: readonly string[];
  readonly preset: StatusPreset | undefined;
  /** The load error message, when the config is invalid. */
  readonly error: string | undefined;
}

/** Structured doctor verdict plus the report `/status` would show. */
export interface DoctorResult {
  /** True when the plugin is registered and the guildhall config is valid. */
  readonly ok: boolean;
  readonly hostVersion: string | undefined;
  readonly registration: DoctorRegistration;
  readonly config: DoctorConfigCheck;
  readonly report: StatusReport;
}

/** Evaluate the doctor checks from already-gathered inputs (pure). */
export function evaluateDoctor(input: DoctorInput): DoctorResult {
  const config: DoctorConfigCheck =
    input.config.kind === 'valid'
      ? {
          valid: true,
          sources: [...input.config.sources],
          warnings: [...input.config.warnings],
          preset: input.config.preset,
          error: undefined,
        }
      : {
          valid: false,
          sources: [...(input.config.sources ?? [])],
          warnings: [],
          preset: undefined,
          error: input.config.message,
        };
  const report = buildStatusReport({
    ...(config.preset !== undefined ? { preset: config.preset } : {}),
    configFiles: config.sources,
    integrations: input.integrations,
    version: input.version,
  });
  return {
    ok: input.registration.registered && config.valid,
    hostVersion: input.hostVersion,
    registration: input.registration,
    config,
    report,
  };
}

/**
 * Render a result as doctor lines: the doctor-only checks first (host version,
 * registration, config validity and warnings, active preset name), then the
 * shared status block.
 */
export function formatDoctorLines(result: DoctorResult): readonly string[] {
  const lines: string[] = ['guildhall doctor'];
  lines.push(
    result.hostVersion === undefined
      ? 'host: opencode not found on PATH (version unknown)'
      : `host: opencode ${result.hostVersion}`,
  );
  const registration = result.registration;
  lines.push(`host config: ${registration.path} (${registration.registered ? 'registered' : 'not registered'})`);
  if (registration.issue !== undefined) lines.push(`host config problem: ${registration.issue}`);

  const config = result.config;
  if (config.valid) {
    const files =
      config.sources.length > 0 ? config.sources.join(', ') : 'no guildhall.jsonc found (defaults apply)';
    lines.push(`guildhall config: valid (${files})`);
    for (const warning of config.warnings) lines.push(`warning: ${warning}`);
  } else {
    lines.push(`guildhall config: invalid: ${config.error}`);
  }
  // The active preset name is a doctor check; the status block below adds its
  // source. Kept in the historic lowercase form so the CLI output stays stable.
  lines.push(`preset: ${config.preset?.name ?? '(none)'}`);

  lines.push(...formatStatusLines(result.report));
  return lines;
}
