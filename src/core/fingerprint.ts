/**
 * Node fingerprints: a hash of the semantic fields only.
 * Changing tier, risk, maxAttempts or maxTokens never invalidates work.
 * See docs/spec.md section 4.
 */
import { createHash } from 'node:crypto';
import type { NodeSpec, RunWhen } from './types.ts';

export interface FingerprintFields {
  goal: string;
  briefContent: string;
  inputs: readonly string[];
  done: string;
  writes: readonly string[];
  protected: readonly string[];
  runWhen: RunWhen;
  dependsOn: readonly string[];
  /** Advisory measurable-goal fields (backlog #5); omitted from the hash when absent. */
  metric?: string;
  target?: string;
  threshold?: string;
}

/** Hash the semantic fields of a node. Content, not paths, for the brief. */
export function fingerprint(fields: FingerprintFields): string {
  const canonical = JSON.stringify({
    goal: fields.goal,
    briefContent: fields.briefContent,
    inputs: [...fields.inputs].sort(),
    done: fields.done,
    writes: [...fields.writes].sort(),
    protected: [...fields.protected].sort(),
    runWhen: fields.runWhen,
    dependsOn: [...fields.dependsOn].sort(),
    ...(fields.metric !== undefined ? { metric: fields.metric } : {}),
    ...(fields.target !== undefined ? { target: fields.target } : {}),
    ...(fields.threshold !== undefined ? { threshold: fields.threshold } : {}),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Fingerprint a spec, reading its brief file through the injected reader. */
export function fingerprintNode(spec: NodeSpec, readBrief: (path: string) => string | undefined): string {
  const briefContent = spec.brief === undefined ? '' : (readBrief(spec.brief) ?? '');
  return fingerprint({
    goal: spec.goal,
    briefContent,
    inputs: spec.inputs,
    done: spec.done ?? '',
    writes: spec.writes,
    protected: spec.protected,
    runWhen: spec.runWhen,
    dependsOn: spec.dependsOn,
    ...(spec.metric !== undefined ? { metric: spec.metric } : {}),
    ...(spec.target !== undefined ? { target: spec.target } : {}),
    ...(spec.threshold !== undefined ? { threshold: spec.threshold } : {}),
  });
}
