/**
 * Installer planner: decide how to register the Guildhall plugin in the host
 * OpenCode config, without touching the filesystem (issue #19).
 *
 * The host config is JSONC (`opencode.jsonc`) and its `plugins` key is an
 * array whose entries are either a package string or `{package, options}`.
 * Given the current text, this module returns a typed plan:
 *
 * - `already-present`: the entry is registered; nothing to write.
 * - `edit`: `text` is the minimally edited config (the entry appended to an
 *   existing `plugins` array, or the key created) and `changes` is the
 *   human-readable change list. Comments and formatting are preserved by
 *   editing the text at token positions instead of re-serializing it.
 * - `manual`: `reason` says why the text cannot be edited safely (malformed
 *   JSONC, `plugins` not an array, duplicate keys) and `snippet` is the exact
 *   fragment to add by hand.
 *
 * Safety contract: the original text is parsed with the repo's JSONC parser
 * (src/core/config.ts), the edit is computed textually, and the edited text
 * is parsed again. An edit is returned only when the reparsed result is
 * deep-equal to the original parsed object plus the entry; otherwise the
 * plan is `manual`. That makes every textual edge case fail safe: a wrong
 * insertion can never produce an `edit` plan.
 *
 * Every plan also carries `guildhallConfig` ('create' or 'noop'): the CLI
 * owns the decision to create `guildhall.jsonc` (with the chosen preset)
 * when it is missing, and must never overwrite it.
 *
 * Pure: no filesystem access and no `@opencode/*` imports.
 */
import { parseJsonc } from './config.ts';

/** Package name the installer registers by default. */
export const GUILDHALL_PLUGIN_ENTRY = '@hamzahraihan/guildhall';

/** Host config key holding the plugin list. */
export const PLUGINS_KEY = 'plugins';

/** Which host config file the caller is editing. */
export type InstallScope = 'global' | 'project';

/**
 * What the CLI should do with `guildhall.jsonc`: `create` when it is
 * missing (write the preset selector), `noop` when it exists (never
 * overwrite it).
 */
export type GuildhallConfigAction = 'create' | 'noop';

export interface PlanInstallOptions {
  /** Plugin entry to register; defaults to GUILDHALL_PLUGIN_ENTRY. */
  readonly plugin?: string;
  /** Whether `guildhall.jsonc` already exists; drives `guildhallConfig`. Defaults to false (`create`). */
  readonly guildhallConfigExists?: boolean;
  /** Label used in parse errors; defaults to `opencode.jsonc`. */
  readonly source?: string;
}

interface PlanBase {
  readonly scope: InstallScope;
  readonly plugin: string;
  readonly guildhallConfig: GuildhallConfigAction;
}

/** The entry is already registered; nothing to write. */
export interface AlreadyPresentPlan extends PlanBase {
  readonly kind: 'already-present';
}

/** A safe textual edit: write `text`, show `changes`. */
export interface EditPlan extends PlanBase {
  readonly kind: 'edit';
  readonly text: string;
  readonly changes: readonly string[];
}

/** The text cannot be edited safely: show `reason` and `snippet` instead. */
export interface ManualPlan extends PlanBase {
  readonly kind: 'manual';
  readonly reason: string;
  readonly snippet: string;
}

export type InstallPlan = AlreadyPresentPlan | EditPlan | ManualPlan;

/**
 * Plan registering `options.plugin` in the host config `configText` for
 * `scope`. Empty text is treated as an empty config object (`{}`).
 */
export function planInstall(
  configText: string,
  scope: InstallScope = 'global',
  options: PlanInstallOptions = {},
): InstallPlan {
  const plugin = options.plugin ?? GUILDHALL_PLUGIN_ENTRY;
  const source = options.source ?? 'opencode.jsonc';
  const base: PlanBase = {
    scope,
    plugin,
    guildhallConfig: options.guildhallConfigExists === true ? 'noop' : 'create',
  };
  const snippet = `"${PLUGINS_KEY}": [${JSON.stringify(plugin)}]`;
  const manual = (reason: string): ManualPlan => ({ ...base, kind: 'manual', reason, snippet });

  // A missing host config is an empty object; the CLI creates the file.
  if (configText.trim() === '') {
    const text = `{\n  ${snippet}\n}\n`;
    const failure = verifyEdit(text, { [PLUGINS_KEY]: [plugin] }, source);
    if (failure !== undefined) return manual(failure);
    return { ...base, kind: 'edit', text, changes: [`create the config with a "${PLUGINS_KEY}" array`] };
  }

  let parsed: unknown;
  try {
    parsed = parseJsonc(configText, source);
  } catch (error) {
    return manual(error instanceof Error ? error.message : String(error));
  }
  if (!isRecord(parsed)) {
    return manual(`the config is not a JSON object (found ${describeJson(parsed)})`);
  }

  const open = skipTrivia(configText, 0);
  if (configText[open] !== '{') return manual('could not locate the top-level object');
  const close = matchingBracketEnd(configText, open);
  if (close < 0) return manual('could not locate the end of the top-level object');

  const occurrences = topLevelMembers(configText, open, close, PLUGINS_KEY);
  if (occurrences.length > 1) {
    return manual(`the config has ${occurrences.length} duplicate "${PLUGINS_KEY}" keys`);
  }

  const occurrence = occurrences[0];
  if (occurrence === undefined) {
    const text = insertIntoContainer(configText, open, close, snippet);
    const expected: Record<string, unknown> = { ...parsed, [PLUGINS_KEY]: [plugin] };
    const failure = verifyEdit(text, expected, source);
    if (failure !== undefined) return manual(failure);
    return { ...base, kind: 'edit', text, changes: [`add ${snippet}`] };
  }

  if (configText[occurrence.valueStart] !== '[') {
    return manual(`the existing "${PLUGINS_KEY}" value is not an array`);
  }
  const existing = parsed[PLUGINS_KEY];
  if (!Array.isArray(existing)) {
    // The text shows an array but parsing disagrees: never edit blindly.
    return manual(`the existing "${PLUGINS_KEY}" value is not an array`);
  }
  if (existing.some((entry) => referencesPlugin(entry, plugin))) {
    return { ...base, kind: 'already-present' };
  }

  const listClose = matchingBracketEnd(configText, occurrence.valueStart);
  if (listClose < 0) return manual(`could not locate the end of the "${PLUGINS_KEY}" array`);
  const text = insertIntoContainer(configText, occurrence.valueStart, listClose, JSON.stringify(plugin));
  const expected: Record<string, unknown> = { ...parsed, [PLUGINS_KEY]: [...existing, plugin] };
  const failure = verifyEdit(text, expected, source);
  if (failure !== undefined) return manual(failure);
  return { ...base, kind: 'edit', text, changes: [`append ${JSON.stringify(plugin)} to "${PLUGINS_KEY}"`] };
}

/** Whether a `plugins` entry already refers to `plugin` (string or `{package}` form). */
function referencesPlugin(entry: unknown, plugin: string): boolean {
  if (entry === plugin) return true;
  return isRecord(entry) && entry['package'] === plugin;
}

/**
 * The safety contract: the edited text must parse and be deep-equal to the
 * expected value. Returns the failure reason, or undefined when safe.
 */
function verifyEdit(text: string, expected: unknown, source: string): string | undefined {
  let reparsed: unknown;
  try {
    reparsed = parseJsonc(text, source);
  } catch (error) {
    return `the edited config would not parse (${error instanceof Error ? error.message : String(error)})`;
  }
  if (!deepEqual(reparsed, expected)) {
    return 'the edited config would not equal the original plus the plugin entry';
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

/** Structural equality for parsed JSON values (object key order does not matter). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => deepEqual(value, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    if (aKeys.length !== Object.keys(b).length) return false;
    return aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

/** Skip whitespace and JSONC comments starting at `index`. */
function skipTrivia(text: string, index: number): number {
  let i = index;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\uFEFF') {
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i = Math.min(text.length, i + 2);
      continue;
    }
    break;
  }
  return i;
}

/** Index just past the string starting at `index` (which holds an opening quote). */
function scanStringEnd(text: string, index: number): number {
  let i = index + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i++;
  }
  return text.length;
}

/** Index of the bracket matching the `{`/`[` at `open`, or -1. */
function matchingBracketEnd(text: string, open: number): number {
  const stack: string[] = [];
  let i = open;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      i = scanStringEnd(text, i);
      continue;
    }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      i = skipTrivia(text, i);
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']');
      i++;
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return i;
      i++;
      continue;
    }
    i++;
  }
  return -1;
}

/** Index just past the JSON value starting at `start` (trivia skipped first). */
function scanValueEnd(text: string, start: number): number {
  const i = skipTrivia(text, start);
  const ch = text[i];
  if (ch === '"') return scanStringEnd(text, i);
  if (ch === '{' || ch === '[') {
    const close = matchingBracketEnd(text, i);
    return close < 0 ? text.length : close + 1;
  }
  let j = i;
  while (j < text.length) {
    const c = text[j]!;
    if (c === ',' || c === ']' || c === '}' || c === '/' || /\s/.test(c)) break;
    j++;
  }
  return j;
}

interface Member {
  readonly valueStart: number;
  readonly valueEnd: number;
}

/** Top-level `wanted` members of the object between `open` and `close`, in order. */
function topLevelMembers(text: string, open: number, close: number, wanted: string): Member[] {
  const out: Member[] = [];
  let i = open + 1;
  while (i < close) {
    i = skipTrivia(text, i);
    if (i >= close) break;
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] !== '"') {
      i++;
      continue;
    }
    const keyStart = i;
    const keyEnd = scanStringEnd(text, i);
    const colon = skipTrivia(text, keyEnd);
    if (text[colon] !== ':') {
      i = keyEnd;
      continue;
    }
    const valueStart = skipTrivia(text, colon + 1);
    const valueEnd = scanValueEnd(text, valueStart);
    if (decodeKey(text.slice(keyStart, keyEnd)) === wanted) out.push({ valueStart, valueEnd });
    i = valueEnd;
  }
  return out;
}

function decodeKey(token: string): string {
  try {
    return String(JSON.parse(token));
  } catch {
    return token.slice(1, -1);
  }
}

/** Index just past the last value inside the container between `open` and `close`. */
function lastValueEnd(text: string, open: number, close: number): number | undefined {
  const isObject = text[open] === '{';
  let i = open + 1;
  let last: number | undefined;
  while (i < close) {
    i = skipTrivia(text, i);
    if (i >= close) break;
    if (text[i] === ',') {
      i++;
      continue;
    }
    // In an object, a key string is followed by ':' and then the value; skip
    // the key (and colon) so the value below is scanned exactly once.
    if (isObject && text[i] === '"') {
      const keyEnd = scanStringEnd(text, i);
      const colon = skipTrivia(text, keyEnd);
      if (text[colon] !== ':') {
        i = keyEnd;
        continue;
      }
      i = skipTrivia(text, colon + 1);
      if (i >= close) break;
    }
    const end = scanValueEnd(text, i);
    if (end <= i) {
      i++;
      continue;
    }
    last = end;
    i = end;
  }
  return last;
}

/** Leading whitespace (spaces/tabs) of the line containing `index`. */
function lineIndentAt(text: string, index: number): string {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  let end = lineStart;
  while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end++;
  return text.slice(lineStart, end);
}

function splice(text: string, at: number, insertion: string): string {
  return text.slice(0, at) + insertion + text.slice(at);
}

/**
 * Insert `entry` as the last element of the container between `open` and
 * `close`, keeping the existing comments and layout:
 *
 * - inline containers: after the last value (or before `]`/`}` when a
 *   trailing comma already exists), separated by `, `;
 * - multi-line containers: the comma goes right after the last value and the
 *   entry on its own line just before the closing bracket, indented like the
 *   previous element. A trailing comma is reused instead of doubled.
 */
function insertIntoContainer(text: string, open: number, close: number, entry: string): string {
  const lastEnd = lastValueEnd(text, open, close);
  const closeLineStart = text.lastIndexOf('\n', close - 1) + 1;
  const multiline = lastEnd === undefined
    ? text.slice(open, close).includes('\n')
    : text.slice(lastEnd, close).includes('\n');

  if (!multiline) {
    if (lastEnd === undefined) return splice(text, close, entry);
    const after = skipTrivia(text, lastEnd);
    if (text[after] === ',') return splice(text, close, entry);
    return splice(text, lastEnd, `, ${entry}`);
  }

  const closeIndent = /^[ \t]*/.exec(text.slice(closeLineStart, close))?.[0] ?? '';
  const lastIndent = lastEnd === undefined ? '' : lineIndentAt(text, lastEnd);
  const entryIndent = lastIndent !== '' ? lastIndent : `${closeIndent}  `;

  let out = text;
  if (lastEnd !== undefined && text[skipTrivia(text, lastEnd)] !== ',') {
    out = splice(out, lastEnd, ',');
  }
  const shift = out.length - text.length;
  return splice(out, closeLineStart + shift, `${entryIndent}${entry}\n`);
}
