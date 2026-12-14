/**
 * Plan parsing and validation. See docs/spec.md section 4.
 * A plan is Markdown with exactly one fenced `guild-graph` block holding YAML.
 */
import { parse as parseYaml } from 'yaml';
import { anyOverlap } from './globs.ts';
import type { NodeSpec, Plan, Risk, Role, RunWhen, Tier } from './types.ts';

export interface PlanLimits {
  /** Max nodes per plan. Default 24; quest mode uses 12. */
  maxNodes?: number;
  /** Default maxAttempts for nodes that do not set it. Default 2 (from config caps). */
  maxAttempts?: number;
}

export class PlanError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`invalid plan:\n${issues.map((issue) => `- ${issue}`).join('\n')}`);
    this.name = 'PlanError';
    this.issues = issues;
  }
}

const ROLES: readonly string[] = ['scout', 'construct', 'integrate'];
const TIERS: readonly string[] = ['fast', 'standard', 'deep'];
const RUN_WHEN: readonly string[] = ['all_ok', 'all_settled', 'any_failed'];
const RISKS: readonly string[] = ['low', 'high'];

/** Extract the single fenced guild-graph block from a plan file. */
export function extractGraphBlock(markdown: string): string {
  const re = /^```guild-graph[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;
  const blocks: string[] = [];
  for (let match = re.exec(markdown); match; match = re.exec(markdown)) {
    blocks.push(match[1] ?? '');
  }
  if (blocks.length === 0) throw new PlanError(['no fenced guild-graph block found']);
  if (blocks.length > 1) throw new PlanError([`expected one guild-graph block, found ${blocks.length}`]);
  return blocks[0]!;
}

/** Parse a plan file (Markdown with a guild-graph block). */
export function parsePlanFile(markdown: string, limits: PlanLimits = {}): Plan {
  return parsePlanYaml(extractGraphBlock(markdown), limits);
}

/** Parse the YAML graph itself: either `nodes: [...]` or a bare list. */
export function parsePlanYaml(yamlText: string, limits: PlanLimits = {}): Plan {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (cause) {
    throw new PlanError([`guild-graph block is not valid YAML: ${(cause as Error).message}`]);
  }
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.nodes) ? raw.nodes : undefined;
  if (!list) throw new PlanError(['guild-graph must be a list of nodes or an object with a nodes list']);

  const maxNodes = limits.maxNodes ?? 24;
  const issues: string[] = [];
  if (list.length === 0) issues.push('plan has no nodes');
  if (list.length > maxNodes) issues.push(`plan has ${list.length} nodes, over the ${maxNodes}-node limit`);

  const nodes: NodeSpec[] = [];
  const seen = new Set<string>();
  list.forEach((entry, index) => {
    const node = normalizeNode(entry, index, issues, limits);
    if (!node) return;
    if (seen.has(node.id)) {
      issues.push(`node ${node.id}: duplicate id`);
      return;
    }
    seen.add(node.id);
    nodes.push(node);
  });

  // Dependency references.
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (dep === node.id) issues.push(`node ${node.id}: depends on itself`);
      else if (!seen.has(dep)) issues.push(`node ${node.id}: unknown dependency ${dep}`);
    }
    if (new Set(node.dependsOn).size !== node.dependsOn.length) {
      issues.push(`node ${node.id}: duplicate dependency`);
    }
  }

  // Cycles.
  for (const cycle of findCycles(nodes)) issues.push(`dependency cycle: ${cycle.join(' -> ')}`);

  // Per-node cross-field rules (only when the node itself is well formed).
  for (const node of nodes) {
    if (node.protected.length > 0 && anyOverlap(node.protected, node.writes)) {
      issues.push(`node ${node.id}: protected paths overlap writes; narrow writes`);
    }
  }

  if (issues.length > 0) throw new PlanError(issues);
  return { nodes };
}

function normalizeNode(entry: unknown, index: number, issues: string[], limits: PlanLimits): NodeSpec | undefined {
  const where = `node #${index + 1}`;
  if (!isRecord(entry)) {
    issues.push(`${where}: must be an object`);
    return undefined;
  }
  const id = entry.id;
  if (typeof id !== 'string' || id.trim() === '' || /\s/.test(id)) {
    issues.push(`${where}: id must be a non-empty string without whitespace`);
    return undefined;
  }
  const at = `node ${id}`;

  const role = entry.role;
  if (typeof role !== 'string' || !ROLES.includes(role)) {
    issues.push(`${at}: role must be one of ${ROLES.join(', ')}`);
    return undefined;
  }
  const tier = entry.tier ?? 'standard';
  if (typeof tier !== 'string' || !TIERS.includes(tier)) {
    issues.push(`${at}: tier must be one of ${TIERS.join(', ')}`);
  }
  const runWhen = entry.runWhen ?? 'all_ok';
  if (typeof runWhen !== 'string' || !RUN_WHEN.includes(runWhen)) {
    issues.push(`${at}: runWhen must be one of ${RUN_WHEN.join(', ')}`);
  }
  const risk = entry.risk ?? 'low';
  if (typeof risk !== 'string' || !RISKS.includes(risk)) {
    issues.push(`${at}: risk must be one of ${RISKS.join(', ')}`);
  }

  const goal = entry.goal;
  if (typeof goal !== 'string' || goal.trim() === '') issues.push(`${at}: goal is required`);

  const dependsOn = stringList(entry.dependsOn, at, 'dependsOn', issues) ?? [];
  const inputs = stringList(entry.inputs, at, 'inputs', issues) ?? [];
  const protectedPaths = stringList(entry.protected, at, 'protected', issues) ?? [];

  let writes = stringList(entry.writes, at, 'writes', issues);
  if (writes === undefined) {
    writes = role === 'scout' ? [] : ['**'];
  }
  if (role === 'scout' && writes.length > 0) {
    issues.push(`${at}: scouts never write; remove writes`);
    writes = [];
  }

  const brief = entry.brief;
  if (brief !== undefined && typeof brief !== 'string') issues.push(`${at}: brief must be a path`);
  const done = entry.done;
  if (done !== undefined && (typeof done !== 'string' || done.trim() === '')) {
    issues.push(`${at}: done must be a non-empty command`);
  }
  if (done === undefined && role !== 'scout' && risk !== 'high') {
    issues.push(`${at}: done is required unless risk is high (independent review)`);
  }

  const maxAttempts = entry.maxAttempts ?? limits.maxAttempts ?? 2;
  if (!Number.isInteger(maxAttempts) || (maxAttempts as number) < 1) {
    issues.push(`${at}: maxAttempts must be an integer >= 1`);
  }
  const maxTokens = entry.maxTokens;
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || (maxTokens as number) < 1)) {
    issues.push(`${at}: maxTokens must be an integer >= 1 when set`);
  }

  // Measurable-goal fields (backlog #5): advisory only, never judged. Each,
  // when present, must be a non-empty-after-trim string (no coercion);
  // target/threshold require metric; threshold is operator-prefixed.
  const measurable = (field: 'metric' | 'target' | 'threshold'): string | undefined => {
    const value = entry[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.trim() === '') {
      issues.push(`${at}: ${field} must be a non-empty string`);
      return undefined;
    }
    return value.trim();
  };
  const metric = measurable('metric');
  const target = measurable('target');
  const threshold = measurable('threshold');
  if (entry.metric === undefined && entry.target !== undefined) {
    issues.push(`${at}: target requires metric`);
  }
  if (entry.metric === undefined && entry.threshold !== undefined) {
    issues.push(`${at}: threshold requires metric`);
  }
  if (threshold !== undefined && !/^(>=|<=|==|>|<)\s*\S+$/.test(threshold)) {
    issues.push(`${at}: threshold must start with >=, <=, ==, > or < followed by a value`);
  }

  if (issues.some((issue) => issue.startsWith(`${at}:`))) return undefined;

  const spec: NodeSpec = {
    id,
    role: role as Role,
    tier: tier as Tier,
    dependsOn,
    runWhen: runWhen as RunWhen,
    goal: goal as string,
    inputs,
    writes,
    protected: protectedPaths,
    risk: risk as Risk,
    maxAttempts: maxAttempts as number,
    ...(brief !== undefined ? { brief: brief as string } : {}),
    ...(done !== undefined ? { done: done as string } : {}),
    ...(maxTokens !== undefined ? { maxTokens: maxTokens as number } : {}),
    ...(metric !== undefined ? { metric } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(threshold !== undefined ? { threshold } : {}),
  };
  return spec;
}

function stringList(value: unknown, where: string, field: string, issues: string[]): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item === '')) {
    issues.push(`${where}: ${field} must be a list of non-empty strings`);
    return undefined;
  }
  return value as string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Return one representative id path per cycle, if any. */
export function findCycles(nodes: readonly NodeSpec[]): string[][] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const color = new Map<string, 'white' | 'gray' | 'black'>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const visit = (id: string): void => {
    color.set(id, 'gray');
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      const c = color.get(dep) ?? 'white';
      if (c === 'gray') {
        const start = stack.indexOf(dep);
        cycles.push([...stack.slice(start), dep]);
      } else if (c === 'white') {
        visit(dep);
      }
    }
    stack.pop();
    color.set(id, 'black');
  };

  for (const node of nodes) if ((color.get(node.id) ?? 'white') === 'white') visit(node.id);
  return cycles;
}
