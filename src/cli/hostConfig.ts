/**
 * Host OpenCode config IO for the installer CLI (issue #19): where
 * `opencode.json(c)` lives for each scope, and safe removal of the Guildhall
 * plugin entry on uninstall.
 *
 * The host reads `opencode.json` or `opencode.jsonc`, globally from
 * `~/.config/opencode/` and per project from the project root or
 * `.opencode/` (OpenCode config docs). We edit the first existing candidate
 * and default to creating `opencode.jsonc` next to `guildhall.jsonc`.
 *
 * Insertion is planned by the pure core planner (src/core/install-planner.ts);
 * removal mirrors it textually so comments and formatting survive.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseJsonc } from '../core/config.ts';
import { GUILDHALL_PLUGIN_ENTRY, PLUGINS_KEY, type InstallScope } from '../core/install-planner.ts';

/** Host config file names OpenCode reads, JSONC first. */
const HOST_CONFIG_NAMES = ['opencode.jsonc', 'opencode.json'] as const;

/** Candidate host config paths for `scope`, most preferred first. */
export function hostConfigCandidates(scope: InstallScope, homeDir: string, workspaceRoot: string): string[] {
  if (scope === 'global') {
    const dir = join(homeDir, '.config', 'opencode');
    return HOST_CONFIG_NAMES.map((name) => join(dir, name));
  }
  const dirs = [workspaceRoot, join(workspaceRoot, '.opencode')];
  return dirs.flatMap((dir) => HOST_CONFIG_NAMES.map((name) => join(dir, name)));
}

/** The file to edit: the first existing candidate, else the preferred new path. */
export function resolveHostConfigPath(scope: InstallScope, homeDir: string, workspaceRoot: string): string {
  const candidates = hostConfigCandidates(scope, homeDir, workspaceRoot);
  return candidates.find((path) => existsSync(path)) ?? candidates[0]!;
}

/** Current host config text, or undefined when the file is absent. */
export function readHostConfig(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/** Create the parent directory and write `text` (the CLI's only host-config write). */
export function writeHostConfig(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

export type RemoveResult =
  | { readonly kind: 'removed'; readonly text: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'manual'; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a `plugins` entry refers to `plugin` (string or `{package}` form). */
function referencesPlugin(entry: unknown, plugin: string): boolean {
  if (entry === plugin) return true;
  return isRecord(entry) && entry['package'] === plugin;
}

/**
 * Remove `plugin` from the host config `text` without reformatting the rest.
 * Returns `absent` when the entry (or the whole `plugins` key) is not there,
 * `manual` when the text cannot be edited safely, and `removed` with the new
 * text otherwise. The edit is re-parsed and compared before it is returned.
 */
export function removePluginEntry(text: string, plugin: string = GUILDHALL_PLUGIN_ENTRY): RemoveResult {
  if (text.trim() === '') return { kind: 'absent' };
  let parsed: unknown;
  try {
    parsed = parseJsonc(text, 'opencode.jsonc');
  } catch (error) {
    return { kind: 'manual', reason: error instanceof Error ? error.message : String(error) };
  }
  if (!isRecord(parsed)) return { kind: 'manual', reason: 'the host config is not a JSON object' };
  const list = parsed[PLUGINS_KEY];
  if (list === undefined) return { kind: 'absent' };
  if (!Array.isArray(list)) return { kind: 'manual', reason: `the existing "${PLUGINS_KEY}" value is not an array` };
  const remaining = list.filter((entry) => !referencesPlugin(entry, plugin));
  if (remaining.length === list.length) return { kind: 'absent' };

  const member = topLevelMember(text, PLUGINS_KEY);
  if (member === undefined || text[member] !== '[') {
    return { kind: 'manual', reason: `could not locate the "${PLUGINS_KEY}" array` };
  }
  const close = matchingBracketEnd(text, member);
  const spans = close < 0 ? [] : arrayElementSpans(text, member, close);
  if (spans.length !== list.length) {
    return { kind: 'manual', reason: `could not map the "${PLUGINS_KEY}" entries` };
  }

  // Remove from the end so earlier spans keep their offsets.
  let out = text;
  for (let index = list.length - 1; index >= 0; index--) {
    if (referencesPlugin(list[index], plugin)) out = removeSpan(out, spans[index]!);
  }
  const expected = { ...parsed, [PLUGINS_KEY]: remaining };
  try {
    if (JSON.stringify(parseJsonc(out, 'opencode.jsonc')) !== JSON.stringify(expected)) {
      return { kind: 'manual', reason: 'the edited config would not equal the original minus the plugin entry' };
    }
  } catch (error) {
    return { kind: 'manual', reason: `the edited config would not parse (${error instanceof Error ? error.message : String(error)})` };
  }
  return { kind: 'removed', text: out };
}

/** Index of the value of the top-level `wanted` member, or undefined. */
function topLevelMember(text: string, wanted: string): number | undefined {
  const open = skipTrivia(text, 0);
  if (text[open] !== '{') return undefined;
  const close = matchingBracketEnd(text, open);
  if (close < 0) return undefined;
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
    const keyEnd = scanStringEnd(text, i);
    const colon = skipTrivia(text, keyEnd);
    if (text[colon] !== ':') {
      i = keyEnd;
      continue;
    }
    const valueStart = skipTrivia(text, colon + 1);
    if (decodeKey(text.slice(i, keyEnd)) === wanted) return valueStart;
    i = scanValueEnd(text, valueStart);
  }
  return undefined;
}

interface Span {
  readonly start: number;
  readonly end: number;
}

/** Spans of the elements of the array between `open` and `close`. */
function arrayElementSpans(text: string, open: number, close: number): Span[] {
  const spans: Span[] = [];
  let i = open + 1;
  while (i < close) {
    i = skipTrivia(text, i);
    if (i >= close) break;
    if (text[i] === ',') {
      i++;
      continue;
    }
    const end = scanValueEnd(text, i);
    if (end <= i) {
      i++;
      continue;
    }
    spans.push({ start: i, end });
    i = end;
  }
  return spans;
}

/**
 * Remove one array element, taking its separating comma with it. When the
 * element is alone on its line the whole line goes, so no blank line is left.
 */
function removeSpan(text: string, span: Span): string {
  const after = skipTrivia(text, span.end);
  if (text[after] === ',') {
    const next = skipTrivia(text, after + 1);
    return text.slice(0, span.start) + text.slice(next);
  }
  let before = span.start - 1;
  while (before >= 0 && /\s/.test(text[before]!)) before--;
  if (text[before] === ',') return text.slice(0, before) + text.slice(span.end);

  // Sole element: drop the line when it holds nothing else.
  const lineStart = text.lastIndexOf('\n', span.start - 1) + 1;
  let afterEnd = span.end;
  while (afterEnd < text.length && (text[afterEnd] === ' ' || text[afterEnd] === '\t')) afterEnd++;
  if (/^[ \t]*$/.test(text.slice(lineStart, span.start)) && text[afterEnd] === '\n') {
    return text.slice(0, lineStart) + text.slice(afterEnd + 1);
  }
  return text.slice(0, span.start) + text.slice(span.end);
}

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

function decodeKey(token: string): string {
  try {
    return String(JSON.parse(token));
  } catch {
    return token.slice(1, -1);
  }
}
