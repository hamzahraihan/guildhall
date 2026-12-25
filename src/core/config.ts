/**
 * Guildhall configuration: `guildhall.jsonc` parsing, validation, merging
 * and defaults. See docs/spec.md section 9.
 *
 * Pure module: file discovery and reading live in the adapter. Callers pass
 * the texts of the global and project files (in increasing precedence
 * order); the closer file wins on scalar values, sections merge deeply,
 * and arrays replace wholesale.
 *
 * Malformed JSONC, wrong types and out-of-range values are ConfigErrors
 * naming the file and key. Unknown keys are warnings, never failures.
 *
 * Presets: a top-level `presets` map of named partial configs plus a
 * top-level `preset` selector naming the active one (a programmatic
 * override may be passed to resolveGuildhallConfig instead). A preset
 * entry follows the same sections as the base config and may carry
 * `extends: "<other preset>"`. Resolution order, lowest first: code
 * defaults, global file, project file, the active preset's extends
 * ancestors (root first), then the active preset itself — merged with
 * the same deep-merge rule as files (records merge, scalars and arrays
 * replace). The preset map always includes the built-in presets
 * (src/core/defaultPresets.ts): with no preset selected, `default` is
 * active (a user-defined `default` replaces it; `"default": {}` neutralizes
 * it). A preset entry may carry an optional `description` (metadata only,
 * never part of the effective config). Resolution exposes per-preset
 * `presetMetadata` (description, source built-in/user, extends), and the
 * pure `inspectPreset`, `validatePresets` and `formatPresetJsonc` helpers
 * reuse the same resolver for the preset surfaces.
 *
 * Custom agents: an `agents.<id>` entry whose id is not a built-in defines
 * a custom agent ({description, system, mode?, model?, variant?, permissions?,
 * skills?, enabled?}; defaults mode `subagent`, enabled true). Built-in
 * entries additionally accept `prompt` (replaces the system prompt) and
 * `promptAppend` (appended after it); the custom-definition keys `system`,
 * `description` and `mode` on a built-in id are errors steering to those.
 * The resolved config exposes `customAgents` and `agentPrompts` (both empty
 * when nothing is configured, so no-custom configs resolve as before).
 *
 * Agent model variants: an agent entry may carry `variant` (a non-empty
 * string), and a `model` array entry may be a `{id, variant?}` object as
 * well as a string. Resolution normalizes every entry to
 * `"provider/model#variant"` when a variant applies, with precedence
 * entry variant (`{id, variant}` variant, else a `#suffix` already in the
 * id) over the agent-level `variant`; a fallback entry still without a
 * variant then inherits the chain head's variant. Dedupe runs after all of
 * that. The normalized strings ride in `agentModelChains`/`agentModels`
 * (and a custom definition's `model` head), which the adapter already
 * parses; `agentModelChainDetails` carries the same chains as ordered
 * entries with each entry's effective variant and origin (entry, agent,
 * inherited, or none). A custom definition also exposes the agent-level
 * `variant` itself.
 */
import { DEFAULT_CAPS, type Caps } from './caps.ts';
import { BUILT_IN_PRESETS } from './defaultPresets.ts';
import { DEFAULT_DONE_ALLOWLIST } from './done-policy.ts';
import type { TierChain, TierChains } from './tiers.ts';
import type { Tier } from './types.ts';

/** Default ledger snapshot interval (events); mirrors the store default. */
const DEFAULT_SNAPSHOT_EVERY = 500;

const TIER_NAMES: readonly Tier[] = ['fast', 'standard', 'deep'];

/** Built-in agent ids registered by Guildhall itself (config `agents.<id>`). */
export type BuiltInAgentId =
  | 'guildmaster'
  | 'scout'
  | 'construct'
  | 'journeyman'
  | 'artificer'
  | 'chronicler'
  | 'cartographer'
  | 'arbiter';

/** Agent modes accepted for a custom agent definition (config `agents.<id>.mode`). */
export type CustomAgentMode = 'subagent' | 'primary' | 'all';

/** One permission rule of a custom agent definition; effects follow the host vocabulary. */
export interface CustomAgentPermission {
  readonly action: string;
  readonly resource: string;
  readonly effect: 'allow' | 'deny' | 'ask';
}

/**
 * A config-defined custom agent (config `agents.<id>` for a non-built-in id).
 * `mode` defaults to `subagent` and `enabled` to true at resolution.
 */
export interface CustomAgentDefinition {
  readonly description: string;
  readonly system: string;
  readonly mode: CustomAgentMode;
  readonly model?: string;
  /** Agent-level model variant (config `agents.<id>.variant`); also folded into `model`/the chain as a `#variant` suffix when a model is set. */
  readonly variant?: string;
  readonly permissions?: readonly CustomAgentPermission[];
  readonly skills?: readonly string[];
  readonly enabled: boolean;
}

/**
 * Graduation thresholds under `trust.graduation`: a trigger source graduates
 * once it has `minRuns` settled runs at a successful share of at least
 * `minSuccessRate`. Absent keys keep the consuming default.
 */
export interface TrustGraduationConfig {
  /** Settled trigger-launched runs a source needs (a positive integer). */
  readonly minRuns?: number;
  /** Minimum share of successful runs, 0..1; defaults to 1 (fail-closed). */
  readonly minSuccessRate?: number;
}

/** Opt-in trust gate (config `trust`): see `GuildhallConfig.trust`. */
export interface TrustConfig {
  readonly minOneShotRate?: number;
  readonly minSamples?: number;
  /** Per-source graduation thresholds (config `trust.graduation`). */
  readonly graduation?: TrustGraduationConfig;
}

/** Prompt overrides for a built-in agent: `prompt` replaces its system prompt, `promptAppend` is appended after it. */
export interface BuiltInAgentPromptOverride {
  readonly prompt?: string;
  readonly promptAppend?: string;
}

/** Where a defined preset came from: shipped with Guildhall or declared in a config file. */
export type PresetSource = 'built-in' | 'user';

/**
 * Metadata for one defined preset (`GuildhallConfig.presetMetadata`): its
 * declared description, where it came from, and what it extends. A user
 * preset that overrides a built-in name counts as `user`.
 */
export interface PresetMetadata {
  readonly name: string;
  readonly description?: string;
  readonly source: PresetSource;
  readonly extends?: string;
}

/** Where a resolved model entry's variant came from (see `AgentModelChainEntry`). */
export type ModelVariantOrigin = 'entry' | 'agent' | 'inherited' | 'none';

/** One resolved fallback entry of an agent model chain, with variant provenance. */
export interface AgentModelChainEntry {
  /** `"provider/model"` without any `#variant` suffix. */
  readonly model: string;
  /** Normalized ref, `"provider/model#variant"` when a variant applies (matches `agentModelChains`). */
  readonly ref: string;
  /** Effective variant, absent when none applies. */
  readonly variant?: string;
  /** The entry's own variant, else the agent-level variant, else chain-head inheritance, else none. */
  readonly origin: ModelVariantOrigin;
}

/** One preset's resolved inspection (`inspectPreset`). */
export interface ResolvedPreset {
  readonly name: string;
  /** The preset's own declared description (not inherited through `extends`). */
  readonly description?: string;
  readonly source: PresetSource;
  /** Extends chain, root first, ending with `name`. */
  readonly chain: readonly string[];
  /** The preset entry with its ancestors folded in and `extends` removed. */
  readonly body: Readonly<Record<string, unknown>>;
  /** The effective config with this preset active (the existing resolver's output). */
  readonly config: GuildhallConfig;
}

/** Kind of one `validatePresets` issue. */
export type PresetIssueKind =
  | 'unknown-preset'
  | 'unknown-extends'
  | 'extends-cycle'
  | 'invalid-extends'
  | 'unsupported-variant'
  | 'invalid-config';

/** One structured preset-validation issue (`validatePresets`). */
export interface PresetIssue {
  readonly kind: PresetIssueKind;
  /** Config key path the issue names (e.g. `presets.cheap.extends`). */
  readonly path: string;
  /** Human-readable detail, without the path prefix. */
  readonly message: string;
}

/** Options for `validatePresets`. */
export interface ValidatePresetsOptions {
  /**
   * Variant names the host accepts. When given, every preset's effective
   * agent chains are checked for a variant outside this set; absent, only
   * structural issues are reported.
   */
  readonly supportedVariants?: readonly string[];
}


export interface GuildhallConfig {
  /** Resolved tier chains; a tier with no models configured is an empty chain. */
  readonly tiers: TierChains;
  /** Declared shell for done commands (config `shell`). */
  readonly shell?: string;
  /** Cue word that starts a quest. */
  readonly cue: string;
  /** Lifecycle toasts toggle (config `notifications`); defaults on. */
  readonly notifications: boolean;
  readonly caps: Caps;
  readonly doneAllowlist: readonly string[];
  /** Extra env names passed through to done commands (config `envPassthrough`); defaults to []. Hard-denied secret/loader names still never pass (src/core/done-policy.ts). */
  readonly envPassthrough: readonly string[];
  /** Agent toggles. All built-ins (guildmaster/scout/construct/journeyman/artificer/chronicler/arbiter/cartographer) default on (spec section 9). */
  readonly agents: {
    readonly guildmaster: boolean;
    readonly scout: boolean;
    readonly construct: boolean;
    readonly journeyman: boolean;
    readonly artificer: boolean;
    readonly chronicler: boolean;
    readonly arbiter: boolean;
    readonly cartographer: boolean;
  };
  /** Per-agent model pins (`"provider/model"` or `"provider/model#variant"`) from the `{enabled, model}` object form under `agents.<id>`. Absent = host/default model. For an array `model` this is the chain head. */
  readonly agentModels: Partial<Record<BuiltInAgentId, string>>;
  /**
   * Per-agent model fallback chains (`agents.<id>.model` as a string or a
   * non-empty array of strings / `{id, variant?}` objects): built-in and
   * custom agents with a model set only, scalar = one-element chain. Entries
   * are normalized to `"provider/model#variant"` when a variant applies
   * (entry variant over agent-level `variant`, see the header) and deduped
   * after normalization. Optional on the interface so hand-built fixtures
   * keep compiling; resolution always populates it (`{}` when nothing is set).
   */
  readonly agentModelChains?: Readonly<Record<string, readonly string[]>>;
  /** Config-defined custom agents by id (config `agents.<id>` for non-built-in ids); empty when none are defined. */
  readonly customAgents: Readonly<Record<string, CustomAgentDefinition>>;
  /** Per-built-in prompt overrides (`prompt`/`promptAppend` under `agents.<id>`); an id appears only when it sets at least one. */
  readonly agentPrompts: Partial<Record<BuiltInAgentId, BuiltInAgentPromptOverride>>;
  /** Per-agent skill grants (config `skills`): which skill names each agent may load. */
  readonly skills: SkillGrants;
  /** Plan and run directories, relative to the workspace root unless absolute. */
  readonly paths: { readonly plansDir: string; readonly runsDir: string };
  readonly ledger: { readonly snapshotEvery: number };
  /**
   * Opt-in trust gate (config `trust`, backlog #3): withhold briefs whose
   * bucket one-shot rate is strictly below `minOneShotRate` once at least
   * `minSamples` (default 5) settlements exist. Absent, or a rate of 0,
   * preserves exact report-only behavior. Optional on the interface so
   * hand-built fixtures keep compiling; absent stays observably absent.
   */
  readonly trust?: TrustConfig;
  /** `auto`, `off`, or a provider name. Providers land in issues #12/#13. */
  readonly integrations: { readonly sandbox: string; readonly workspace: string };
  /**
   * External-trigger intake (config `triggers`): signed file-delivered
   * envelopes under `<workspace>/.guild/triggers/inbox/` may start a quest
   * run from outside a session (core/trigger.ts). Setup-bound like the
   * integration providers — enabling it live never starts the poller.
   * Optional on the interface so hand-built fixtures keep compiling;
   * resolution always populates it (disabled unless configured).
   */
  readonly triggers?: { readonly enabled: boolean; readonly tokenEnv: string; readonly pollMs: number };
  /** Active preset name (top-level `preset` or a programmatic override); absent when none is selected. */
  readonly preset?: string;
  /** Defined preset names (the `presets` map keys plus built-ins), sorted; always includes `default`. */
  readonly presets: readonly string[];
  /**
   * Per-preset metadata keyed by name (description, source, extends), one
   * entry per name in `presets`. Optional on the interface so hand-built
   * fixtures keep compiling; resolution always populates it.
   */
  readonly presetMetadata?: Readonly<Record<string, PresetMetadata>>;
  /**
   * Per-agent chain detail: the same keys and order as `agentModelChains`,
   * one entry per resolved fallback with its effective variant and where it
   * came from (entry variant over agent variant over chain-head
   * inheritance). `agentModelChains` itself is unchanged. Optional on the
   * interface so hand-built fixtures keep compiling; resolution always
   * populates it.
   */
  readonly agentModelChainDetails?: Readonly<Record<string, readonly AgentModelChainEntry[]>>;
}

/** Agents that can carry skill grants (config `skills.<agent>`). */
export type SkillGrantAgent =
  | 'guildmaster'
  | 'scout'
  | 'construct'
  | 'journeyman'
  | 'arbiter'
  | 'cartographer';

export const SKILL_GRANT_AGENTS: readonly SkillGrantAgent[] = [
  'guildmaster',
  'scout',
  'construct',
  'journeyman',
  'arbiter',
  'cartographer',
];

/** Per-agent skill grants: skill names each agent is allowed to load. */
export interface SkillGrants {
  readonly guildmaster: readonly string[];
  readonly scout: readonly string[];
  readonly construct: readonly string[];
  readonly journeyman: readonly string[];
  readonly arbiter: readonly string[];
  readonly cartographer: readonly string[];
}

/**
 * Defaults matching the agent skill table (AGENTS.md): the Guildmaster gets
 * the bundled interview/to-graph/handoff skills, the Cartographer
 * interview/to-graph, Construct keeps tdd/verify, Journeyman gets craft and
 * the Arbiter verify; Scout gets none.
 */
export const DEFAULT_SKILL_GRANTS: SkillGrants = {
  guildmaster: ['interview', 'to-graph', 'handoff'],
  scout: [],
  construct: ['tdd', 'verify'],
  journeyman: ['craft'],
  arbiter: ['verify'],
  cartographer: ['interview', 'to-graph'],
};

export class ConfigError extends Error {
  readonly source: string;
  readonly issues: readonly string[];

  constructor(source: string, issues: readonly string[]) {
    super(`${source}: ${issues.join('; ')}`);
    this.name = 'ConfigError';
    this.source = source;
    this.issues = issues;
  }
}

export interface ConfigSource {
  /** File path (or label) used in errors and warnings. */
  readonly source: string;
  /** Raw JSONC text. */
  readonly text: string;
}

export interface ResolveGuildhallConfigOptions {
  /**
   * Name of the preset to activate, overriding any top-level `preset`
   * selector in the files. Unknown names are ConfigErrors naming `preset`.
   */
  readonly preset?: string;
}

const TOP_LEVEL_KEYS = new Set([
  'tiers',
  'shell',
  'cue',
  'notifications',
  'caps',
  'doneAllowlist',
  'envPassthrough',
  'agents',
  'skills',
  'paths',
  'ledger',
  'trust',
  'integrations',
  'triggers',
  'preset',
  'presets',
]);

/** Keys allowed inside one `presets.<name>` entry: the base sections plus `description` and `extends`. */
const PRESET_ENTRY_KEYS = new Set([
  'tiers',
  'shell',
  'cue',
  'notifications',
  'caps',
  'doneAllowlist',
  'envPassthrough',
  'agents',
  'skills',
  'paths',
  'ledger',
  'trust',
  'integrations',
  'triggers',
  'description',
  'extends',
]);

/** Built-in agent ids; any other `agents.<id>` defines a custom agent. */
const BUILT_IN_AGENT_ID_SET = new Set(['guildmaster', 'scout', 'construct', 'journeyman', 'artificer', 'chronicler', 'cartographer', 'arbiter']);

/**
 * Reserved agent id: the host's built-in general agent is disabled while
 * Guildhall is installed, so no config layer may register it (neither as
 * built-in nor custom). Users are steered to the Guildhall agents instead.
 */
const RESERVED_AGENT_ID = 'general';

const RESERVED_AGENT_ID_GUIDANCE =
  'the built-in general agent is disabled while Guildhall is installed; use guildmaster for planning and dispatch or the journeyman subagent for general-purpose work';

/**
 * Deprecated pre-rename agent ids and their replacements. Back-compat rule
 * for `agents.<old-id>` entries: a boolean or `{enabled, model, variant,
 * prompt, promptAppend}` object maps onto the new id (the new key wins when both are
 * present in the effective config) and validation emits a deprecation
 * warning naming the old key; an object containing `system` is instead a
 * custom-agent definition and registers as a legacy custom agent under the
 * old id (also with a deprecation warning).
 */
const LEGACY_AGENT_ID_ALIASES: Readonly<Record<string, BuiltInAgentId>> = {
  designer: 'artificer',
  observer: 'chronicler',
  reviewer: 'arbiter',
};

/** Keys allowed inside one built-in `agents.<id>` object entry. */
const BUILTIN_AGENT_ENTRY_KEYS = new Set(['enabled', 'model', 'variant', 'prompt', 'promptAppend']);

/** Keys allowed inside one custom `agents.<id>` definition. */
const CUSTOM_AGENT_ENTRY_KEYS = new Set(['description', 'system', 'mode', 'model', 'variant', 'permissions', 'skills', 'enabled']);

/** Keys allowed inside one `{id, variant?}` model array entry; anything else is an error naming the key. */
const MODEL_ENTRY_KEYS = new Set(['id', 'variant']);

/** Keys allowed inside one custom-agent permission rule. */
const CUSTOM_PERMISSION_KEYS = new Set(['action', 'resource', 'effect']);

/** Custom-definition keys a built-in entry must not carry; built-ins take `prompt`/`promptAppend` instead. */
const BUILT_IN_COLLISION_KEYS: readonly string[] = ['system', 'description', 'mode'];

const CUSTOM_AGENT_MODES: ReadonlySet<string> = new Set(['subagent', 'primary', 'all']);

const CUSTOM_PERMISSION_EFFECTS: ReadonlySet<string> = new Set(['allow', 'deny', 'ask']);

/** Custom agent ids: a letter, then letters, digits, underscores or hyphens. */
const CUSTOM_AGENT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

type Raw = Record<string, unknown>;

function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lineCol(text: string, index: number): string {
  let line = 1;
  let column = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return `line ${line}, column ${column}`;
}

/** Replace comments with spaces (newlines preserved, so positions survive). */
function stripComments(text: string, source: string): string {
  let out = '';
  let inString = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i;
      out += '  ';
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          out += '  ';
          i += 2;
          closed = true;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (!closed) {
        throw new ConfigError(source, [`unterminated block comment at ${lineCol(text, start)}`]);
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Blank trailing commas (outside strings) so JSON.parse accepts them. */
function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[++i]!;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === '}' || text[j] === ']') {
        out += ' ';
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function errorLocation(text: string, message: string): string {
  const lineColMatch = /line (\d+) column (\d+)/.exec(message);
  if (lineColMatch) return `line ${lineColMatch[1]}, column ${lineColMatch[2]}`;
  const positionMatch = /position (\d+)/.exec(message) ?? /character (\d+)/.exec(message);
  if (positionMatch) return lineCol(text, Number(positionMatch[1]));
  return 'line 1, column 1';
}

/** Parse JSONC text (comments and trailing commas allowed). */
export function parseJsonc(text: string, source: string): unknown {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const stripped = stripTrailingCommas(stripComments(withoutBom, source));
  try {
    return JSON.parse(stripped) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(source, [`invalid JSONC at ${errorLocation(stripped, message)}: ${message}`]);
  }
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

function warnUnknownKeys(raw: Raw, allowed: ReadonlySet<string>, path: string, source: string, warnings: string[]): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${path ? `${path}.` : ''}${key}" in ${source}`);
    }
  }
}

function positiveInt(raw: Raw, key: string, path: string, issues: string[]): number | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    issues.push(`${path}: expected a positive integer, got ${JSON.stringify(value)}`);
    return undefined;
  }
  return value;
}

function nonNegativeNumber(value: unknown, path: string, issues: string[]): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    issues.push(`${path}: expected a non-negative number, got ${JSON.stringify(value)}`);
    return undefined;
  }
  return value;
}

function expectString(raw: Raw, key: string, path: string, issues: string[], allowEmpty = false): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '')) {
    issues.push(`${path}: expected a non-empty string, got ${describe(value)}`);
    return undefined;
  }
  return value;
}

function expectBoolean(raw: Raw, key: string, path: string, issues: string[]): boolean | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    issues.push(`${path}: expected a boolean, got ${describe(value)}`);
    return undefined;
  }
  return value;
}

function expectSection(raw: Raw, key: string, path: string, issues: string[]): Raw | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    issues.push(`${path}: expected an object, got ${describe(value)}`);
    return undefined;
  }
  return value;
}

function stringArray(value: unknown, path: string, issues: string[], allowEmpty: boolean): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(`${path}: expected an array of strings, got ${describe(value)}`);
    return undefined;
  }
  if (!allowEmpty && value.length === 0) {
    issues.push(`${path}: must not be empty`);
    return undefined;
  }
  const out: string[] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      issues.push(`${path}[${index}]: expected a non-empty string, got ${describe(entry)}`);
    } else {
      out.push(entry);
    }
  });
  return out.length === value.length ? out : undefined;
}

/** One validated `model` array entry, before variant normalization at resolution. */
type AgentModelEntry = string | { readonly id: string; readonly variant?: string };

/**
 * Validate an `agents.<id>.model` value: a non-empty string (unchanged,
 * `#variant` suffix included) or a non-empty array whose entries are
 * non-empty strings or `{id, variant?}` objects (`id` a non-empty model
 * string, possibly already carrying a `#variant` suffix; `variant` a
 * non-empty string when present; unknown object keys are errors). Entries
 * are kept as written here — variant normalization and dedupe happen at
 * resolution, once the merged agent-level `variant` is known. Errors name
 * `path`; bad array entries also name their index as `<path>[<index>]` and
 * bad object fields the full entry key path (e.g. `<path>[0].variant`).
 */
function validateAgentModel(
  value: unknown,
  path: string,
  issues: string[],
): string | AgentModelEntry[] | undefined {
  if (typeof value === 'string') {
    if (value.trim() === '') {
      issues.push(`${path}: expected a non-empty model string or a non-empty array of model entries`);
      return undefined;
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      issues.push(`${path}: expected a non-empty model string or a non-empty array of model entries`);
      return undefined;
    }
    const out: AgentModelEntry[] = [];
    let ok = true;
    value.forEach((entry, index) => {
      const entryPath = `${path}[${index}]`;
      if (typeof entry === 'string' && entry.trim() !== '') {
        out.push(entry);
        return;
      }
      if (isRecord(entry)) {
        let entryOk = true;
        for (const key of Object.keys(entry)) {
          if (!MODEL_ENTRY_KEYS.has(key)) {
            issues.push(`${entryPath}.${key}: unknown model entry key "${key}" (expected "id" or "variant")`);
            entryOk = false;
          }
        }
        const id = entry['id'];
        if (typeof id !== 'string' || id.trim() === '') {
          issues.push(`${entryPath}.id: expected a non-empty model string, got ${describe(id)}`);
          entryOk = false;
        }
        if (entry['variant'] !== undefined) {
          if (typeof entry['variant'] !== 'string' || entry['variant'].trim() === '') {
            issues.push(`${entryPath}.variant: expected a non-empty string, got ${describe(entry['variant'])}`);
            entryOk = false;
          }
        }
        if (entryOk) {
          // Construction goes through the shared entry projection (below);
          // the per-key checks above stay detailed so issues name each bad key.
          const parts = modelEntryPartsOf(entry);
          if (parts !== undefined) out.push(parts);
          else ok = false;
        } else {
          ok = false;
        }
        return;
      }
      issues.push(
        `${entryPath}: expected a non-empty model string or an {id, variant?} object, got ${describe(entry)}`,
      );
      ok = false;
    });
    return ok ? out : undefined;
  }
  issues.push(`${path}: expected a non-empty model string or a non-empty array of model entries`);
  return undefined;
}

/** Agent-level `variant` of a cleaned agent entry, when it carries a usable one. */
function agentVariantOf(entry: unknown): string | undefined {
  if (!isRecord(entry)) return undefined;
  const variant = entry['variant'];
  return typeof variant === 'string' && variant.trim() !== '' ? variant : undefined;
}

/**
 * Project one raw model entry to its `{id, variant?}` parts: a non-blank
 * string entry is `{id}`; an object entry contributes a non-blank string
 * `id` and, when usable, a non-blank string `variant`. Anything else is
 * `undefined` (validation already named those shapes — see
 * validateAgentModel, which keeps its own detailed per-key checks and
 * uses this only to build accepted entries, because resolution needs a
 * silent projection while validation must name every bad key).
 */
function modelEntryPartsOf(entry: unknown): { readonly id: string; readonly variant?: string } | undefined {
  if (typeof entry === 'string') {
    return entry.trim() === '' ? undefined : { id: entry };
  }
  if (isRecord(entry) && typeof entry['id'] === 'string' && entry['id'].trim() !== '') {
    const variant =
      typeof entry['variant'] === 'string' && entry['variant'].trim() !== '' ? entry['variant'] : undefined;
    return { id: entry['id'], ...(variant !== undefined ? { variant } : {}) };
  }
  return undefined;
}

/**
 * One resolved chain entry: the base model ref, the normalized ref (what
 * `agentModelChains` carries), the effective variant and its origin (the
 * entry's own variant over the agent-level one; head inheritance is
 * applied afterwards by `modelChainEntries`).
 */
function modelChainEntry(
  parts: { readonly id: string; readonly variant?: string },
  agentVariant: string | undefined,
): AgentModelChainEntry {
  const hash = parts.id.indexOf('#');
  const base = hash >= 0 ? parts.id.slice(0, hash) : parts.id;
  const suffix = hash >= 0 ? parts.id.slice(hash + 1) : undefined;
  const ownVariant = parts.variant ?? (suffix !== undefined && suffix !== '' ? suffix : undefined);
  const variant = ownVariant ?? agentVariant;
  const origin: ModelVariantOrigin =
    ownVariant !== undefined ? 'entry' : agentVariant !== undefined ? 'agent' : 'none';
  return {
    model: base,
    ref: variant !== undefined ? `${base}#${variant}` : parts.id,
    ...(variant !== undefined ? { variant } : {}),
    origin,
  };
}

/**
 * Resolved chain entries under an optional agent-level `variant`: every
 * entry normalized (entry variant over agent variant), then every entry
 * after the head that is still bare inherits the head's variant, then
 * deduped by ref. Mirrors `modelChain`, which projects `ref` from it.
 */
function modelChainEntries(value: unknown, agentVariant?: string): readonly AgentModelChainEntry[] | undefined {
  if (typeof value === 'string') {
    return value.trim() === '' ? undefined : [modelChainEntry({ id: value }, agentVariant)];
  }
  if (!Array.isArray(value)) return undefined;
  const entries: AgentModelChainEntry[] = [];
  for (const entry of value) {
    const parts = modelEntryPartsOf(entry);
    if (parts !== undefined) entries.push(modelChainEntry(parts, agentVariant));
    // Shapes validation rejected are dropped here; validation already named them.
  }
  const head = entries[0];
  if (head === undefined) return undefined;
  const headVariant = head.variant;
  const inherited =
    headVariant === undefined
      ? entries
      : entries.map((entry, index) =>
          index === 0 || entry.variant !== undefined
            ? entry
            : { model: entry.model, ref: `${entry.model}#${headVariant}`, variant: headVariant, origin: 'inherited' as const },
        );
  const seen = new Set<string>();
  const out: AgentModelChainEntry[] = [];
  for (const entry of inherited) {
    if (seen.has(entry.ref)) continue;
    seen.add(entry.ref);
    out.push(entry);
  }
  return out;
}

/**
 * Resolved chain for a validated model value under the entry's agent-level
 * `variant`: every entry normalized (entry variant over agent variant), then
 * every entry after the head that is still bare inherits the head's variant,
 * then deduped. Dedupe is last, so `["p/a#high", "p/a"]` collapses to
 * `["p/a#high"]` while the same model with different variants stays
 * distinct. A scalar is a one-element chain, so inheritance never applies.
 */
function modelChain(value: unknown, agentVariant?: string): readonly string[] | undefined {
  return modelChainEntries(value, agentVariant)?.map((entry) => entry.ref);
}

/** Resolved chain for one raw agent entry, bundling its `model` with its agent-level `variant`. */
function resolvedModelChainOf(entry: unknown): readonly string[] | undefined {
  if (!isRecord(entry)) return undefined;
  return modelChain(entry['model'], agentVariantOf(entry));
}

/** Chain detail for one raw agent entry (same normalization as resolvedModelChainOf). */
function resolvedModelChainDetailsOf(entry: unknown): readonly AgentModelChainEntry[] | undefined {
  if (!isRecord(entry)) return undefined;
  return modelChainEntries(entry['model'], agentVariantOf(entry));
}

/**
 * Read one raw agent entry's agent-level `variant` (built-in and custom
 * entries alike) into its cleaned form, naming `<basePath>.variant` on a
 * bad value. Shared by the built-in and custom validation blocks.
 */
function readAgentVariant(entry: Raw, basePath: string, issues: string[], clean: Raw): void {
  const variant = expectString(entry, 'variant', `${basePath}.variant`, issues);
  if (variant !== undefined) clean['variant'] = variant;
}

type RawTier = string[] | { models: string[]; backoffMs?: number[]; exhaustedBackoffMs?: number };

function validateTier(
  value: unknown,
  path: string,
  source: string,
  issues: string[],
  warnings: string[],
): RawTier | undefined {
  if (Array.isArray(value)) {
    return stringArray(value, path, issues, false);
  }
  if (!isRecord(value)) {
    issues.push(`${path}: expected a model array or an object with models, got ${describe(value)}`);
    return undefined;
  }
  warnUnknownKeys(value, new Set(['models', 'backoffMs', 'exhaustedBackoffMs']), path, source, warnings);
  if (value['models'] === undefined) {
    issues.push(`${path}.models: required when a tier chain object is used`);
    return undefined;
  }
  const models = stringArray(value['models'], `${path}.models`, issues, false);
  if (models === undefined) return undefined;
  const tier: { models: string[]; backoffMs?: number[]; exhaustedBackoffMs?: number } = { models };
  if (value['backoffMs'] !== undefined) {
    if (!Array.isArray(value['backoffMs'])) {
      issues.push(`${path}.backoffMs: expected an array of numbers, got ${describe(value['backoffMs'])}`);
    } else {
      const backoff: number[] = [];
      value['backoffMs'].forEach((entry, index) => {
        const parsed = nonNegativeNumber(entry, `${path}.backoffMs[${index}]`, issues);
        if (parsed !== undefined) backoff.push(parsed);
      });
      tier.backoffMs = backoff;
    }
  }
  if (value['exhaustedBackoffMs'] !== undefined) {
    const parsed = nonNegativeNumber(value['exhaustedBackoffMs'], `${path}.exhaustedBackoffMs`, issues);
    if (parsed !== undefined) tier.exhaustedBackoffMs = parsed;
  }
  return tier;
}

/**
 * Validate the config-body sections (tiers, caps, agents, ...) of one
 * object — a whole file at the top level (prefix '') or one preset entry
 * (prefix `presets.<name>`) — appending issues and warnings that name the
 * full key path, and return a cleaned raw holding only known keys with
 * checked types. The caller decides the allowed key set and throws.
 */
function validateConfigBody(
  value: Raw,
  source: string,
  issues: string[],
  warnings: string[],
  pathPrefix: string,
  allowedKeys: ReadonlySet<string>,
): Raw {
  warnUnknownKeys(value, allowedKeys, pathPrefix, source, warnings);
  const raw: Raw = {};
  const p = (key: string): string => (pathPrefix ? `${pathPrefix}.${key}` : key);

  const tiers = expectSection(value, 'tiers', p('tiers'), issues);
  if (tiers) {
    warnUnknownKeys(tiers, new Set<string>(TIER_NAMES), p('tiers'), source, warnings);
    const cleanTiers: Raw = {};
    for (const name of TIER_NAMES) {
      if (tiers[name] !== undefined) {
        const parsedTier = validateTier(tiers[name], `${p('tiers')}.${name}`, source, issues, warnings);
        if (parsedTier !== undefined) cleanTiers[name] = parsedTier;
      }
    }
    raw['tiers'] = cleanTiers;
  }

  const shell = expectString(value, 'shell', p('shell'), issues);
  if (shell !== undefined) raw['shell'] = shell;

  const cue = expectString(value, 'cue', p('cue'), issues);
  if (cue !== undefined) {
    if (/\s/.test(cue)) {
      issues.push(`${p('cue')}: expected a single word without whitespace, got ${JSON.stringify(cue)}`);
    } else {
      raw['cue'] = cue;
    }
  }

  const notifications = expectBoolean(value, 'notifications', p('notifications'), issues);
  if (notifications !== undefined) raw['notifications'] = notifications;

  const triggers = expectSection(value, 'triggers', p('triggers'), issues);
  if (triggers) {
    warnUnknownKeys(triggers, new Set(['enabled', 'tokenEnv', 'pollMs']), p('triggers'), source, warnings);
    const cleanTriggers: Raw = {};
    const triggersEnabled = expectBoolean(triggers, 'enabled', `${p('triggers')}.enabled`, issues);
    if (triggersEnabled !== undefined) cleanTriggers['enabled'] = triggersEnabled;
    const tokenEnv = expectString(triggers, 'tokenEnv', `${p('triggers')}.tokenEnv`, issues);
    if (tokenEnv !== undefined) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(tokenEnv)) {
        issues.push(`${p('triggers')}.tokenEnv: expected an env var name matching /^[A-Z_][A-Z0-9_]*$/, got ${JSON.stringify(tokenEnv)}`);
      } else {
        cleanTriggers['tokenEnv'] = tokenEnv;
      }
    }
    const pollMs = positiveInt(triggers, 'pollMs', `${p('triggers')}.pollMs`, issues);
    if (pollMs !== undefined) {
      if (pollMs < 250) {
        issues.push(`${p('triggers')}.pollMs: expected an integer >= 250, got ${pollMs}`);
      } else {
        cleanTriggers['pollMs'] = pollMs;
      }
    }
    raw['triggers'] = cleanTriggers;
  }

  const caps = expectSection(value, 'caps', p('caps'), issues);
  if (caps) {
    warnUnknownKeys(caps, new Set(['maxNodes', 'maxAttempts', 'maxTokens']), p('caps'), source, warnings);
    const cleanCaps: Raw = {};
    for (const key of ['maxNodes', 'maxAttempts', 'maxTokens']) {
      const parsed = positiveInt(caps, key, `${p('caps')}.${key}`, issues);
      if (parsed !== undefined) cleanCaps[key] = parsed;
    }
    raw['caps'] = cleanCaps;
  }

  if (value['doneAllowlist'] !== undefined) {
    const allowlist = stringArray(value['doneAllowlist'], p('doneAllowlist'), issues, false);
    if (allowlist !== undefined) raw['doneAllowlist'] = allowlist;
  }

  if (value['envPassthrough'] !== undefined) {
    // Like doneAllowlist (array of non-empty strings) except an empty array
    // is allowed: it is the default and a preset may clear a base list.
    const passthrough = stringArray(value['envPassthrough'], p('envPassthrough'), issues, true);
    if (passthrough !== undefined) raw['envPassthrough'] = passthrough;
  }

  const agents = expectSection(value, 'agents', p('agents'), issues);
  if (agents) {
    const cleanAgents: Raw = {};
    for (const key of Object.keys(agents)) {
      const entry = agents[key];
      const basePath = `${p('agents')}.${key}`;
      // The host's built-in general agent is reserved: reject any shape of
      // agents.general in the base config and in every preset entry, with
      // guidance to the Guildhall agents that cover its work.
      if (key === RESERVED_AGENT_ID) {
        issues.push(`${basePath}: agent id "general" is reserved: ${RESERVED_AGENT_ID_GUIDANCE}`);
        continue;
      }
      // Deprecated pre-rename ids (see LEGACY_AGENT_ID_ALIASES): warn naming
      // the old key. A `system`-bearing object falls through to the custom
      // definition validation below and registers under the old id; any
      // other shape is validated as the replacement built-in's entry and
      // mapped onto the new id at resolution.
      const legacyReplacement = LEGACY_AGENT_ID_ALIASES[key];
      const isLegacyCustomShape = isRecord(entry) && entry['system'] !== undefined;
      if (legacyReplacement !== undefined) {
        warnings.push(
          `deprecated config key "${basePath}" in ${source}: use "${p('agents')}.${legacyReplacement}" instead`,
        );
      }
      if (BUILT_IN_AGENT_ID_SET.has(key) || (legacyReplacement !== undefined && !isLegacyCustomShape)) {
        // Built-in ids: boolean shorthand or {enabled, model, variant, prompt, promptAppend}.
        // The custom-definition keys system/description/mode are collisions here:
        // built-ins steer prompts through prompt/promptAppend instead.
        if (typeof entry === 'boolean') {
          cleanAgents[key] = entry;
        } else if (isRecord(entry)) {
          for (const collisionKey of BUILT_IN_COLLISION_KEYS) {
            if (entry[collisionKey] !== undefined) {
              issues.push(
                `${basePath}.${collisionKey}: built-in agents use "prompt" (replaces the system prompt) or "promptAppend" (appended after the system prompt) instead of "${collisionKey}"`,
              );
            }
          }
          warnUnknownKeys(
            entry,
            new Set([...BUILTIN_AGENT_ENTRY_KEYS, ...BUILT_IN_COLLISION_KEYS]),
            basePath,
            source,
            warnings,
          );
          const clean: Raw = {};
          const enabled = expectBoolean(entry, 'enabled', `${basePath}.enabled`, issues);
          if (enabled !== undefined) clean['enabled'] = enabled;
          if (entry['model'] !== undefined) {
            const validatedModel = validateAgentModel(entry['model'], `${basePath}.model`, issues);
            if (validatedModel !== undefined) clean['model'] = validatedModel;
          }
          readAgentVariant(entry, basePath, issues, clean);
          const prompt = expectString(entry, 'prompt', `${basePath}.prompt`, issues);
          if (prompt !== undefined) clean['prompt'] = prompt;
          const promptAppend = expectString(entry, 'promptAppend', `${basePath}.promptAppend`, issues);
          if (promptAppend !== undefined) clean['promptAppend'] = promptAppend;
          cleanAgents[key] = clean;
        } else {
          issues.push(`${basePath}: expected a boolean or an {enabled, model, variant, prompt, promptAppend} object`);
        }
        continue;
      }
      // Any other id defines a custom agent and must carry a full definition
      // in this file/preset entry (merging still applies across files).
      if (!CUSTOM_AGENT_ID_PATTERN.test(key)) {
        issues.push(
          key.trim() === ''
            ? `${p('agents')}: custom agent ids must be non-empty`
            : `${basePath}: invalid custom agent id ${JSON.stringify(key)} (expected a letter followed by letters, digits, "_" or "-")`,
        );
        continue;
      }
      if (!isRecord(entry)) {
        issues.push(
          `${basePath}: expected a custom agent definition object with "description" and "system", got ${describe(entry)}`,
        );
        continue;
      }
      warnUnknownKeys(entry, CUSTOM_AGENT_ENTRY_KEYS, basePath, source, warnings);
      const clean: Raw = {};
      for (const requiredKey of ['description', 'system']) {
        const requiredValue = entry[requiredKey];
        if (requiredValue === undefined) {
          issues.push(`${basePath}.${requiredKey}: required for a custom agent definition`);
        } else if (typeof requiredValue !== 'string' || requiredValue.trim() === '') {
          issues.push(`${basePath}.${requiredKey}: expected a non-empty string, got ${describe(requiredValue)}`);
        } else {
          clean[requiredKey] = requiredValue;
        }
      }
      if (entry['mode'] !== undefined) {
        if (typeof entry['mode'] === 'string' && CUSTOM_AGENT_MODES.has(entry['mode'])) {
          clean['mode'] = entry['mode'];
        } else {
          issues.push(
            `${basePath}.mode: expected "subagent", "primary" or "all", got ${JSON.stringify(entry['mode'])}`,
          );
        }
      }
      if (entry['model'] !== undefined) {
        const validatedModel = validateAgentModel(entry['model'], `${basePath}.model`, issues);
        if (validatedModel !== undefined) clean['model'] = validatedModel;
      }
      readAgentVariant(entry, basePath, issues, clean);
      const customEnabled = expectBoolean(entry, 'enabled', `${basePath}.enabled`, issues);
      if (customEnabled !== undefined) clean['enabled'] = customEnabled;
      if (entry['skills'] !== undefined) {
        const skills = stringArray(entry['skills'], `${basePath}.skills`, issues, true);
        if (skills !== undefined) clean['skills'] = skills;
      }
      if (entry['permissions'] !== undefined) {
        if (!Array.isArray(entry['permissions'])) {
          issues.push(
            `${basePath}.permissions: expected an array of {action, resource, effect} rules, got ${describe(entry['permissions'])}`,
          );
        } else {
          const rules: Raw[] = [];
          entry['permissions'].forEach((rule, index) => {
            const rulePath = `${basePath}.permissions[${index}]`;
            if (!isRecord(rule)) {
              issues.push(`${rulePath}: expected an {action, resource, effect} rule, got ${describe(rule)}`);
              return;
            }
            warnUnknownKeys(rule, CUSTOM_PERMISSION_KEYS, rulePath, source, warnings);
            const cleanRule: Raw = {};
            for (const ruleKey of ['action', 'resource']) {
              const ruleValue = rule[ruleKey];
              if (typeof ruleValue !== 'string' || ruleValue.trim() === '') {
                issues.push(`${rulePath}.${ruleKey}: expected a non-empty string, got ${describe(ruleValue)}`);
              } else {
                cleanRule[ruleKey] = ruleValue;
              }
            }
            if (typeof rule['effect'] !== 'string' || !CUSTOM_PERMISSION_EFFECTS.has(rule['effect'])) {
              issues.push(
                `${rulePath}.effect: expected "allow", "deny" or "ask", got ${JSON.stringify(rule['effect'])}`,
              );
            } else {
              cleanRule['effect'] = rule['effect'];
            }
            rules.push(cleanRule);
          });
          clean['permissions'] = rules;
        }
      }
      cleanAgents[key] = clean;
    }
    raw['agents'] = cleanAgents;
  }

  const skills = expectSection(value, 'skills', p('skills'), issues);
  if (skills) {
    warnUnknownKeys(skills, new Set<string>(SKILL_GRANT_AGENTS), p('skills'), source, warnings);
    const cleanSkills: Raw = {};
    for (const key of SKILL_GRANT_AGENTS) {
      if (skills[key] === undefined) continue;
      // An empty array is a real grant (agent gets no skills), unlike tiers.
      const granted = stringArray(skills[key], `${p('skills')}.${key}`, issues, true);
      if (granted !== undefined) cleanSkills[key] = granted;
    }
    raw['skills'] = cleanSkills;
  }

  const paths = expectSection(value, 'paths', p('paths'), issues);
  if (paths) {
    warnUnknownKeys(paths, new Set(['plansDir', 'runsDir']), p('paths'), source, warnings);
    const cleanPaths: Raw = {};
    for (const key of ['plansDir', 'runsDir']) {
      const parsed = expectString(paths, key, `${p('paths')}.${key}`, issues);
      if (parsed !== undefined) cleanPaths[key] = parsed;
    }
    raw['paths'] = cleanPaths;
  }

  const ledger = expectSection(value, 'ledger', p('ledger'), issues);
  if (ledger) {
    warnUnknownKeys(ledger, new Set(['snapshotEvery']), p('ledger'), source, warnings);
    const parsed = positiveInt(ledger, 'snapshotEvery', `${p('ledger')}.snapshotEvery`, issues);
    if (parsed !== undefined) raw['ledger'] = { snapshotEvery: parsed };
  }

  const trust = expectSection(value, 'trust', p('trust'), issues);
  if (trust) {
    warnUnknownKeys(
      trust,
      new Set(['minOneShotRate', 'minSamples', 'graduation']),
      p('trust'),
      source,
      warnings,
    );
    const cleanTrust: Raw = {};
    if (trust['minOneShotRate'] !== undefined) {
      const rate = trust['minOneShotRate'];
      if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1) {
        cleanTrust['minOneShotRate'] = rate;
      } else {
        issues.push(
          `${p('trust')}.minOneShotRate: expected a number between 0 and 1, got ${JSON.stringify(rate)}`,
        );
      }
    }
    const minSamples = positiveInt(trust, 'minSamples', `${p('trust')}.minSamples`, issues);
    if (minSamples !== undefined) cleanTrust['minSamples'] = minSamples;
    const graduation = expectSection(trust, 'graduation', `${p('trust')}.graduation`, issues);
    if (graduation) {
      warnUnknownKeys(
        graduation,
        new Set(['minRuns', 'minSuccessRate']),
        `${p('trust')}.graduation`,
        source,
        warnings,
      );
      const cleanGraduation: Raw = {};
      const minRuns = positiveInt(graduation, 'minRuns', `${p('trust')}.graduation.minRuns`, issues);
      if (minRuns !== undefined) cleanGraduation['minRuns'] = minRuns;
      if (graduation['minSuccessRate'] !== undefined) {
        const rate = graduation['minSuccessRate'];
        if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1) {
          cleanGraduation['minSuccessRate'] = rate;
        } else {
          issues.push(
            `${p('trust')}.graduation.minSuccessRate: expected a number between 0 and 1, got ${JSON.stringify(rate)}`,
          );
        }
      }
      cleanTrust['graduation'] = cleanGraduation;
    }
    raw['trust'] = cleanTrust;
  }

  const integrations = expectSection(value, 'integrations', p('integrations'), issues);
  if (integrations) {
    warnUnknownKeys(integrations, new Set(['sandbox', 'workspace']), p('integrations'), source, warnings);
    const cleanIntegrations: Raw = {};
    for (const key of ['sandbox', 'workspace']) {
      const parsed = expectString(integrations, key, `${p('integrations')}.${key}`, issues);
      if (parsed !== undefined) cleanIntegrations[key] = parsed;
    }
    raw['integrations'] = cleanIntegrations;
  }

  return raw;
}

/**
 * Validate one parsed file's value and return a cleaned raw config holding
 * only known keys with checked types. Unknown keys become warnings. On top
 * of the config-body sections this validates the `preset` selector and
 * each `presets.<name>` entry (a config body with prefix `presets.<name>`,
 * plus its `extends`); extends references and cycles are checked later,
 * once every file has merged, in resolvePresetOverlay.
 */
function validateRaw(value: unknown, source: string): { raw: Raw; warnings: string[] } {
  const issues: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(value)) {
    throw new ConfigError(source, [`expected a top-level object, got ${describe(value)}`]);
  }
  const raw = validateConfigBody(value, source, issues, warnings, '', TOP_LEVEL_KEYS);

  const preset = expectString(value, 'preset', 'preset', issues);
  if (preset !== undefined) raw['preset'] = preset;

  const presets = expectSection(value, 'presets', 'presets', issues);
  if (presets) {
    const cleanPresets: Raw = {};
    for (const name of Object.keys(presets)) {
      if (name.trim() === '') {
        issues.push('presets: preset names must be non-empty strings');
        continue;
      }
      const path = `presets.${name}`;
      const entry = presets[name];
      if (!isRecord(entry)) {
        issues.push(`${path}: expected an object, got ${describe(entry)}`);
        continue;
      }
      const cleanEntry = validateConfigBody(entry, source, issues, warnings, path, PRESET_ENTRY_KEYS);
      if (entry['description'] !== undefined) {
        if (typeof entry['description'] === 'string' && entry['description'].trim() !== '') {
          cleanEntry['description'] = entry['description'];
        } else {
          issues.push(`${path}.description: expected a non-empty string, got ${describe(entry['description'])}`);
        }
      }
      if (entry['extends'] !== undefined) {
        if (typeof entry['extends'] === 'string' && entry['extends'].trim() !== '') {
          cleanEntry['extends'] = entry['extends'];
        } else {
          issues.push(`${path}.extends: expected a non-empty preset name, got ${describe(entry['extends'])}`);
        }
      }
      cleanPresets[name] = cleanEntry;
    }
    raw['presets'] = cleanPresets;
  }

  if (issues.length > 0) throw new ConfigError(source, issues);
  return { raw, warnings };
}

/** Deep-merge two cleaned raws; overlay scalars and arrays replace. */
function mergeRaw(base: Raw, overlay: Raw): Raw {
  const out: Raw = { ...base };
  for (const [key, overlayValue] of Object.entries(overlay)) {
    const baseValue = base[key];
    out[key] = isRecord(baseValue) && isRecord(overlayValue) ? mergeRaw(baseValue, overlayValue) : overlayValue;
  }
  return out;
}

/** Result of preset-graph validation and active-preset folding (internal). */
interface PresetResolution {
  readonly effective: Raw;
  readonly preset: string | undefined;
  readonly presetNames: readonly string[];
  readonly metadata: Readonly<Record<string, PresetMetadata>>;
  /** Active preset's extends chain, root first; empty when none is active. */
  readonly chain: readonly string[];
  /** Active preset's folded body (`extends` stripped, `description` kept); undefined when none is active. */
  readonly body: Raw | undefined;
}

/**
 * Validate the merged `presets` graph and fold the active preset's
 * extends chain into one overlay raw, ancestors first (root first, the
 * active preset last), using the same merge rule as files. Unknown
 * `extends` references anywhere in the map and extends cycles are
 * ConfigErrors naming the offending `presets.<name>.extends` key; an
 * unknown active name names `preset`. `source` labels the error (merged
 * configs have no single file, so the closest — last — source is used).
 * Returns the effective raw (base without `preset`/`presets`, overlaid
 * with the chain, metadata stripped) plus the active name, the sorted
 * defined names, per-preset metadata, and the active preset's root-first
 * chain and folded body (the body keeps `description`, drops `extends`).
 * Built-in presets (BUILT_IN_PRESETS) are seeded under the user's map, so
 * `default` always exists; a user preset of the same name replaces the
 * built-in entry wholesale. With no active preset the base is returned
 * untouched.
 */
function resolvePresetOverlay(
  merged: Raw,
  activePreset: string | undefined,
  source: string,
): PresetResolution {
  const userPresets = isRecord(merged['presets']) ? merged['presets'] : {};
  // Seeded by name, not deep-merged: a user-defined `default` must be able to
  // neutralize the built-in with `"default": {}` (and replace it otherwise).
  const presetsRaw: Raw = { ...BUILT_IN_PRESETS, ...userPresets };
  const presetNames = Object.keys(presetsRaw).sort();
  const metadata: Record<string, PresetMetadata> = {};
  for (const name of presetNames) {
    const entry = presetsRaw[name];
    const record = isRecord(entry) ? entry : {};
    metadata[name] = {
      name,
      ...(typeof record['description'] === 'string' ? { description: record['description'] } : {}),
      // A user entry that overrides a built-in name counts as user.
      source: Object.hasOwn(userPresets, name) ? 'user' : 'built-in',
      ...(typeof record['extends'] === 'string' ? { extends: record['extends'] } : {}),
    };
  }
  const issues: string[] = [];

  if (activePreset !== undefined && activePreset.trim() === '') {
    issues.push('preset: expected a non-empty preset name');
  } else if (activePreset !== undefined && !Object.hasOwn(presetsRaw, activePreset)) {
    issues.push(`preset: unknown preset ${JSON.stringify(activePreset)}`);
  }

  const extendsOf = (name: string): string | undefined => {
    const entry = presetsRaw[name];
    return isRecord(entry) && typeof entry['extends'] === 'string' ? entry['extends'] : undefined;
  };
  for (const name of Object.keys(presetsRaw)) {
    const target = extendsOf(name);
    if (target !== undefined && !Object.hasOwn(presetsRaw, target)) {
      issues.push(`presets.${name}.extends: unknown preset ${JSON.stringify(target)}`);
    }
  }

  // DFS over extends edges; each cycle is reported once, naming the
  // extends key that closes it.
  const marks = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (name: string): void => {
    marks.set(name, 'visiting');
    stack.push(name);
    const target = extendsOf(name);
    if (target !== undefined && Object.hasOwn(presetsRaw, target)) {
      if (marks.get(target) === 'visiting') {
        const cycle = [...stack.slice(stack.indexOf(target)), target];
        issues.push(`presets.${name}.extends: preset extends cycle detected: ${cycle.join(' -> ')}`);
      } else if (!marks.has(target)) {
        visit(target);
      }
    }
    stack.pop();
    marks.set(name, 'done');
  };
  for (const name of Object.keys(presetsRaw)) {
    if (!marks.has(name)) visit(name);
  }

  if (issues.length > 0) throw new ConfigError(source, issues);

  const { preset: _selector, presets: _map, ...base } = merged;
  if (activePreset === undefined) {
    return { effective: base, preset: undefined, presetNames, metadata, chain: [], body: undefined };
  }

  // Walk the chain from the active preset up, then fold root-first so
  // closer descendants win; `extends` itself is not a config key.
  const chain: string[] = [];
  let current: string | undefined = activePreset;
  while (current !== undefined) {
    chain.push(current);
    current = extendsOf(current);
  }
  const rootFirst = [...chain].reverse();
  let overlay: Raw = {};
  for (const name of rootFirst) {
    const entry = presetsRaw[name];
    if (!isRecord(entry)) continue;
    const { extends: _extends, ...entryBody } = entry;
    overlay = mergeRaw(overlay, entryBody);
  }
  // `description` is preset metadata, not a config key: keep it in the
  // exported body, never in the effective config.
  const { description: _description, ...overlayConfig } = overlay;
  return {
    effective: mergeRaw(base, overlayConfig),
    preset: activePreset,
    presetNames,
    metadata,
    chain: rootFirst,
    body: overlay,
  };
}

function resolve(
  merged: Raw,
  presetMeta: {
    preset: string | undefined;
    presetNames: readonly string[];
    metadata: Readonly<Record<string, PresetMetadata>>;
  },
): GuildhallConfig {
  const tiersRaw = isRecord(merged['tiers']) ? merged['tiers'] : {};
  const tiers = {} as Record<Tier, TierChain>;
  for (const name of TIER_NAMES) {
    const entry = tiersRaw[name];
    if (Array.isArray(entry)) {
      tiers[name] = { models: entry as string[] };
    } else if (isRecord(entry)) {
      const chain: { models: string[]; backoffMs?: number[]; exhaustedBackoffMs?: number } = {
        models: entry['models'] as string[],
      };
      if (Array.isArray(entry['backoffMs'])) chain.backoffMs = entry['backoffMs'] as number[];
      if (typeof entry['exhaustedBackoffMs'] === 'number') chain.exhaustedBackoffMs = entry['exhaustedBackoffMs'];
      tiers[name] = chain;
    } else {
      tiers[name] = { models: [] };
    }
  }

  const capsRaw = isRecord(merged['caps']) ? merged['caps'] : {};
  const caps: { maxNodes: number; maxAttempts: number; maxTokens?: number } = {
    maxNodes: (capsRaw['maxNodes'] as number | undefined) ?? DEFAULT_CAPS.maxNodes,
    maxAttempts: (capsRaw['maxAttempts'] as number | undefined) ?? DEFAULT_CAPS.maxAttempts,
  };
  if (typeof capsRaw['maxTokens'] === 'number') caps.maxTokens = capsRaw['maxTokens'];

  const agentsRaw = isRecord(merged['agents']) ? merged['agents'] : {};
  // Effective built-in entry for an id, folding in a deprecated pre-rename
  // entry (LEGACY_AGENT_ID_ALIASES): the new key wins when both are present
  // (per-field for two object entries, wholesale otherwise), while a legacy
  // `system`-bearing object is a custom definition and never folds in.
  const legacyIdFor = (Object.entries(LEGACY_AGENT_ID_ALIASES) as Array<[string, BuiltInAgentId]>).reduce<
    Partial<Record<BuiltInAgentId, string>>
  >((acc, [oldId, newId]) => {
    acc[newId] = oldId;
    return acc;
  }, {});
  const effectiveAgentEntry = (key: string): unknown => {
    const entry = agentsRaw[key];
    const legacyKey = legacyIdFor[key as BuiltInAgentId];
    if (legacyKey === undefined) return entry;
    const legacyEntry = agentsRaw[legacyKey];
    if (!isRecord(legacyEntry) && typeof legacyEntry !== 'boolean') return entry;
    if (isRecord(legacyEntry) && legacyEntry['system'] !== undefined) return entry;
    if (entry === undefined) return legacyEntry;
    if (isRecord(entry) && isRecord(legacyEntry)) return { ...legacyEntry, ...entry };
    return entry;
  };
  // Agent entries accept boolean shorthand or {enabled?, model?} objects.
  const agentEnabled = (key: string, defaultOn: boolean): boolean => {
    const entry = effectiveAgentEntry(key);
    if (typeof entry === 'boolean') return entry;
    if (isRecord(entry) && typeof entry['enabled'] === 'boolean') return entry['enabled'];
    return defaultOn;
  };
  const agentModelPins = (): GuildhallConfig['agentModels'] => {
    const pins: Record<string, string> = {};
    for (const key of ['guildmaster', 'scout', 'construct', 'journeyman', 'artificer', 'chronicler', 'cartographer', 'arbiter']) {
      // agentModels stays the (variant-normalized) chain head.
      const chain = resolvedModelChainOf(effectiveAgentEntry(key));
      if (chain !== undefined) pins[key] = chain[0]!;
    }
    return pins;
  };
  const agentModelChains = (): Readonly<Record<string, readonly string[]>> => {
    const chains: Record<string, readonly string[]> = {};
    for (const key of ['guildmaster', 'scout', 'construct', 'journeyman', 'artificer', 'chronicler', 'cartographer', 'arbiter']) {
      const chain = resolvedModelChainOf(effectiveAgentEntry(key));
      if (chain !== undefined) chains[key] = chain;
    }
    for (const [key, entry] of Object.entries(agentsRaw)) {
      if (BUILT_IN_AGENT_ID_SET.has(key) || !isRecord(entry)) continue;
      // Legacy aliases without `system` folded onto their replacement built-in
      // above; only real (incl. system-bearing legacy) customs land here.
      if (LEGACY_AGENT_ID_ALIASES[key] !== undefined && entry['system'] === undefined) continue;
      const chain = resolvedModelChainOf(entry);
      if (chain !== undefined) chains[key] = chain;
    }
    return chains;
  };
  const agentModelChainDetailMap = (): Readonly<Record<string, readonly AgentModelChainEntry[]>> => {
    const details: Record<string, readonly AgentModelChainEntry[]> = {};
    for (const key of ['guildmaster', 'scout', 'construct', 'journeyman', 'artificer', 'chronicler', 'cartographer', 'arbiter']) {
      const detail = resolvedModelChainDetailsOf(effectiveAgentEntry(key));
      if (detail !== undefined) details[key] = detail;
    }
    for (const [key, entry] of Object.entries(agentsRaw)) {
      if (BUILT_IN_AGENT_ID_SET.has(key) || !isRecord(entry)) continue;
      if (LEGACY_AGENT_ID_ALIASES[key] !== undefined && entry['system'] === undefined) continue;
      const detail = resolvedModelChainDetailsOf(entry);
      if (detail !== undefined) details[key] = detail;
    }
    return details;
  };
  const agentPromptOverrides = (): GuildhallConfig['agentPrompts'] => {
    const overrides: Partial<Record<string, BuiltInAgentPromptOverride>> = {};
    for (const key of ['guildmaster', 'scout', 'construct', 'journeyman', 'artificer', 'chronicler', 'cartographer', 'arbiter']) {
      const entry = effectiveAgentEntry(key);
      if (!isRecord(entry)) continue;
      const override: { prompt?: string; promptAppend?: string } = {};
      if (typeof entry['prompt'] === 'string' && entry['prompt'] !== '') override.prompt = entry['prompt'];
      if (typeof entry['promptAppend'] === 'string' && entry['promptAppend'] !== '') {
        override.promptAppend = entry['promptAppend'];
      }
      if (override.prompt !== undefined || override.promptAppend !== undefined) overrides[key] = override;
    }
    return overrides;
  };
  const customAgentDefinitions = (): Readonly<Record<string, CustomAgentDefinition>> => {
    const definitions: Record<string, CustomAgentDefinition> = {};
    for (const [key, entry] of Object.entries(agentsRaw)) {
      if (BUILT_IN_AGENT_ID_SET.has(key) || !isRecord(entry)) continue;
      // A legacy pre-rename entry without `system` mapped onto its replacement
      // built-in above; only `system`-bearing ones are legacy customs.
      if (LEGACY_AGENT_ID_ALIASES[key] !== undefined && entry['system'] === undefined) continue;
      const definition: {
        description: string;
        system: string;
        mode: CustomAgentMode;
        model?: string;
        variant?: string;
        permissions?: readonly CustomAgentPermission[];
        skills?: readonly string[];
        enabled: boolean;
      } = {
        description: entry['description'] as string,
        system: entry['system'] as string,
        mode: (entry['mode'] as CustomAgentMode | undefined) ?? 'subagent',
        enabled: typeof entry['enabled'] === 'boolean' ? entry['enabled'] : true,
      };
      // CustomAgentDefinition.model stays the variant-normalized chain head;
      // the agent-level variant itself is exposed as `variant`.
      const entryVariant = agentVariantOf(entry);
      if (entryVariant !== undefined) definition.variant = entryVariant;
      const customChain = resolvedModelChainOf(entry);
      if (customChain !== undefined) definition.model = customChain[0]!;
      if (Array.isArray(entry['permissions'])) {
        definition.permissions = (entry['permissions'] as Raw[]).map((rule) => ({
          action: rule['action'] as string,
          resource: rule['resource'] as string,
          effect: rule['effect'] as CustomAgentPermission['effect'],
        }));
      }
      if (Array.isArray(entry['skills'])) {
        // Duplicate names collapse, order preserved (as with built-in grants).
        definition.skills = [...new Set(entry['skills'] as string[])];
      }
      definitions[key] = definition;
    }
    return definitions;
  };
  const skillsRaw = isRecord(merged['skills']) ? merged['skills'] : {};
  const skillGrants = (): SkillGrants => {
    const grants = {} as Record<SkillGrantAgent, readonly string[]>;
    for (const key of SKILL_GRANT_AGENTS) {
      const entry = skillsRaw[key];
      // Configured arrays replace wholesale (per-agent); absent keys keep
      // the table defaults. Duplicate names collapse, order preserved.
      grants[key] = Array.isArray(entry)
        ? [...new Set(entry as string[])]
        : [...DEFAULT_SKILL_GRANTS[key]];
    }
    return grants;
  };
  const pathsRaw = isRecord(merged['paths']) ? merged['paths'] : {};
  const ledgerRaw = isRecord(merged['ledger']) ? merged['ledger'] : {};
  const trustRaw = isRecord(merged['trust']) ? merged['trust'] : undefined;
  const integrationsRaw = isRecord(merged['integrations']) ? merged['integrations'] : {};
  const triggersRaw = isRecord(merged['triggers']) ? merged['triggers'] : {};
  const chainDetails = agentModelChainDetailMap();

  const config: {
    tiers: TierChains;
    shell?: string;
    cue: string;
    notifications: boolean;
    caps: Caps;
    doneAllowlist: readonly string[];
    envPassthrough: readonly string[];
    agents: GuildhallConfig['agents'];
    agentModels: GuildhallConfig['agentModels'];
    agentModelChains: Readonly<Record<string, readonly string[]>>;
    agentModelChainDetails: Readonly<Record<string, readonly AgentModelChainEntry[]>>;
    customAgents: GuildhallConfig['customAgents'];
    agentPrompts: GuildhallConfig['agentPrompts'];
    skills: SkillGrants;
    paths: GuildhallConfig['paths'];
    ledger: GuildhallConfig['ledger'];
    trust?: TrustConfig;
    integrations: GuildhallConfig['integrations'];
    triggers: NonNullable<GuildhallConfig['triggers']>;
    preset?: string;
    presets: readonly string[];
    presetMetadata: Readonly<Record<string, PresetMetadata>>;
  } = {
    tiers,
    cue: (merged['cue'] as string | undefined) ?? 'quest',
    notifications: (merged['notifications'] as boolean | undefined) ?? true,
    caps,
    doneAllowlist: (merged['doneAllowlist'] as string[] | undefined) ?? [...DEFAULT_DONE_ALLOWLIST],
    envPassthrough: [...((merged['envPassthrough'] as string[] | undefined) ?? [])],
    agents: {
      guildmaster: agentEnabled('guildmaster', true),
      scout: agentEnabled('scout', true),
      construct: agentEnabled('construct', true),
      journeyman: agentEnabled('journeyman', true),
      artificer: agentEnabled('artificer', true),
      chronicler: agentEnabled('chronicler', true),
      arbiter: agentEnabled('arbiter', true),
      cartographer: agentEnabled('cartographer', true),
    },
    agentModels: agentModelPins(),
    agentModelChains: agentModelChains(),
    agentModelChainDetails: chainDetails,
    customAgents: customAgentDefinitions(),
    agentPrompts: agentPromptOverrides(),
    skills: skillGrants(),
    paths: {
      plansDir: (pathsRaw['plansDir'] as string | undefined) ?? '.guild/plans',
      runsDir: (pathsRaw['runsDir'] as string | undefined) ?? '.guild/runs',
    },
    ledger: {
      snapshotEvery: (ledgerRaw['snapshotEvery'] as number | undefined) ?? DEFAULT_SNAPSHOT_EVERY,
    },
    integrations: {
      sandbox: (integrationsRaw['sandbox'] as string | undefined) ?? 'auto',
      workspace: (integrationsRaw['workspace'] as string | undefined) ?? 'auto',
    },
    triggers: {
      enabled: (triggersRaw['enabled'] as boolean | undefined) ?? false,
      tokenEnv: (triggersRaw['tokenEnv'] as string | undefined) ?? 'GUILDHALL_TRIGGER_TOKEN',
      pollMs: (triggersRaw['pollMs'] as number | undefined) ?? 2000,
    },
    presets: [...presetMeta.presetNames],
    presetMetadata: { ...presetMeta.metadata },
  };
  if (trustRaw !== undefined) {
    const trust: {
      minOneShotRate?: number;
      minSamples?: number;
      graduation?: { minRuns?: number; minSuccessRate?: number };
    } = {};
    if (typeof trustRaw['minOneShotRate'] === 'number') trust.minOneShotRate = trustRaw['minOneShotRate'];
    if (typeof trustRaw['minSamples'] === 'number') trust.minSamples = trustRaw['minSamples'];
    if (isRecord(trustRaw['graduation'])) {
      const graduationRaw = trustRaw['graduation'];
      const graduation: { minRuns?: number; minSuccessRate?: number } = {};
      if (typeof graduationRaw['minRuns'] === 'number') graduation.minRuns = graduationRaw['minRuns'];
      if (typeof graduationRaw['minSuccessRate'] === 'number') {
        graduation.minSuccessRate = graduationRaw['minSuccessRate'];
      }
      trust.graduation = graduation;
    }
    config.trust = trust;
  }
  if (typeof merged['shell'] === 'string') config.shell = merged['shell'];
  if (presetMeta.preset !== undefined) config.preset = presetMeta.preset;
  return config;
}

/**
 * Resolve the effective config from file texts in increasing precedence
 * order (global first, project last), then merge the active preset (the
 * `preset` selector, or `options.preset` when given — a bare string is
 * accepted too) over the merged base. With neither selector the built-in
 * `default` preset is active; explicit selectors still win and unknown
 * names are ConfigErrors. Throws ConfigError on the first malformed or
 * invalid file; unknown keys accumulate as warnings.
 */
export function resolveGuildhallConfig(
  sources: readonly ConfigSource[],
  options?: ResolveGuildhallConfigOptions | string,
): {
  readonly config: GuildhallConfig;
  readonly warnings: readonly string[];
} {
  const { config, warnings } = resolveGuildhallConfigDetailed(sources, options);
  return { config, warnings };
}

/** The resolver plus the active preset's internal resolution (chain, folded body, metadata). */
function resolveGuildhallConfigDetailed(
  sources: readonly ConfigSource[],
  options?: ResolveGuildhallConfigOptions | string,
): { config: GuildhallConfig; warnings: readonly string[]; presetResolution: PresetResolution } {
  let merged: Raw = {};
  const warnings: string[] = [];
  for (const { source, text } of sources) {
    const { raw, warnings: fileWarnings } = validateRaw(parseJsonc(text, source), source);
    warnings.push(...fileWarnings);
    merged = mergeRaw(merged, raw);
  }
  const requested = typeof options === 'string' ? options : options?.preset;
  const fileSelector = typeof merged['preset'] === 'string' ? merged['preset'] : undefined;
  // Auto-active built-in default; an explicit selector (programmatic first,
  // then file) still wins and is validated against the (seeded) preset map.
  const activePreset = requested ?? fileSelector ?? 'default';
  const sourceLabel = sources[sources.length - 1]?.source ?? 'guildhall config';
  const presetResolution = resolvePresetOverlay(merged, activePreset, sourceLabel);
  const { effective, preset, presetNames, metadata } = presetResolution;
  return {
    config: resolve(effective, { preset, presetNames, metadata }),
    warnings,
    presetResolution,
  };
}

/**
 * Inspect one named preset without starting a run: its metadata, root-first
 * extends chain, folded body and the fully resolved config with it active.
 * Reuses the same resolver as `resolveGuildhallConfig` (no second merge
 * implementation); an unknown name is a ConfigError naming `preset`, and an
 * extends cycle or unknown `extends` anywhere in the map throws as usual.
 */
export function inspectPreset(sources: readonly ConfigSource[], name: string): ResolvedPreset {
  const { config, presetResolution } = resolveGuildhallConfigDetailed(sources, { preset: name });
  const metadata = presetResolution.metadata[name]!;
  return {
    name,
    ...(metadata.description !== undefined ? { description: metadata.description } : {}),
    source: metadata.source,
    chain: presetResolution.chain,
    body: presetResolution.body ?? {},
    config,
  };
}

/**
 * Format a resolved preset as a standalone JSONC snippet: a comment header
 * (name, source, extends chain) over a `presets` object holding the folded
 * body, so the snippet is pasteable into guildhall.jsonc and reproduces the
 * preset without its ancestors.
 */
export function formatPresetJsonc(preset: ResolvedPreset): string {
  const origin = preset.chain.length > 1 ? `: ${preset.chain.join(' -> ')}` : '';
  const header = `// Preset ${JSON.stringify(preset.name)} (${preset.source})${origin}`;
  const snippet = { presets: { [preset.name]: preset.body } };
  return `${header}\n${JSON.stringify(snippet, null, 2)}`;
}

/** One `validatePresets` issue from a ConfigError message (path: detail). */
function presetIssueOf(message: string): PresetIssue {
  const cycle = /^(.+\.extends): (preset extends cycle detected: .*)$/.exec(message);
  if (cycle) return { kind: 'extends-cycle', path: cycle[1]!, message: cycle[2]! };
  const unknown = /^(.+): (unknown preset ".*")$/.exec(message);
  if (unknown) {
    return {
      kind: unknown[1] === 'preset' ? 'unknown-preset' : 'unknown-extends',
      path: unknown[1]!,
      message: unknown[2]!,
    };
  }
  const invalidExtends = /^(.+\.extends): (expected a non-empty preset name.*)$/.exec(message);
  if (invalidExtends) return { kind: 'invalid-extends', path: invalidExtends[1]!, message: invalidExtends[2]! };
  const colon = message.indexOf(': ');
  return colon >= 0
    ? { kind: 'invalid-config', path: message.slice(0, colon), message: message.slice(colon + 2) }
    : { kind: 'invalid-config', path: '', message };
}

/**
 * Validate the preset map and every preset's effective model chains
 * without starting a run. Structural problems (unknown active name, unknown
 * `extends`, extends cycles, invalid `extends` values, other bad config)
 * come from the resolver's own checks; when `supportedVariants` is given,
 * each preset's resolved chain entries are also checked for a variant
 * outside that set (a variant inherited from the base config is reported
 * under every preset whose effective chain carries it). Returns [] when
 * everything is sound; structural issues short-circuit the variant pass.
 */
export function validatePresets(
  sources: readonly ConfigSource[],
  options?: ValidatePresetsOptions,
): readonly PresetIssue[] {
  let base: GuildhallConfig;
  try {
    base = resolveGuildhallConfig(sources).config;
  } catch (error) {
    if (error instanceof ConfigError) return error.issues.map(presetIssueOf);
    throw error;
  }
  const supported = options?.supportedVariants;
  if (supported === undefined) return [];
  const supportedSet = new Set(supported);
  const issues: PresetIssue[] = [];
  for (const name of base.presets) {
    const { config } = resolveGuildhallConfig(sources, { preset: name });
    for (const [agent, entries] of Object.entries(config.agentModelChainDetails ?? {})) {
      entries.forEach((entry, index) => {
        if (entry.variant === undefined || supportedSet.has(entry.variant)) return;
        issues.push({
          kind: 'unsupported-variant',
          path: `presets.${name}.agents.${agent}.model[${index}]`,
          message: `unsupported model variant ${JSON.stringify(entry.variant)} for ${JSON.stringify(entry.model)}`,
        });
      });
    }
  }
  return issues;
}
