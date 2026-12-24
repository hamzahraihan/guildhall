/**
 * Bundled-skill registration with the host skill domain.
 *
 * The plugin ships seven skills (`skills/<name>/SKILL.md` in a local
 * checkout: interview, to-graph, handoff, tdd, verify, debug, craft) and
 * registers them through `context.skill.transform` so agents can load them
 * on demand.
 * Two overrides keep user skills in charge:
 *
 * - Shadowing: a skill already known to the host editor, or found in a user
 *   skill directory (`~/.config/opencode/skills` or the project's
 *   `.opencode/skills`), shadows the bundled skill of the same name. The
 *   bundled copy is then not registered at all.
 * - Grants: `guildhall.jsonc` `skills.<agent>` lists (core/config.ts) say
 *   which skills each agent may load. The host skill registry is global and
 *   its agent schema has no per-agent skill field (docs/m0-contract.md), so
 *   grants take effect at registration time: a bundled skill granted to no
 *   enabled agent is not registered. User-dir skills are discovered by the
 *   host itself and are not governed by these grants. With the core/config
 *   defaults that means interview/to-graph/handoff (Guildmaster), tdd/verify
 *   (Construct), craft (Journeyman) and verify (Arbiter) register, while
 *   `debug` is granted to no agent by default and so stays unregistered
 *   until a user grants it
 *   (e.g. `"skills": { "construct": ["tdd", "verify", "debug"] }` in
 *   guildhall.jsonc) — an opt-in, documented choice: no existing default
 *   grants debug, and registering an ungranted skill would charge its
 *   description at cold start for no enabled agent.
 *
 * Skill bodies load on demand; only name + description enter cold start.
 * `skillDescriptionTokens` charges exactly that surface with the same fixed
 * tokenizer as the cold-start gate, and `measureColdstartWithSkills` adds it
 * on top of `measureColdstart()` (which still charges skills 0) so the
 * 3,000-token budget cannot pass on uncharged descriptions.
 */
import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_GRANT_AGENTS, type SkillGrantAgent, type SkillGrants } from '../core/config.ts';
import { COLDSTART_BUDGET_TOKENS, measureColdstart, type ColdstartBreakdown } from './coldstart.ts';

/** Bundled skill names, in registration order. */
export const BUNDLED_SKILL_NAMES = ['interview', 'to-graph', 'handoff', 'tdd', 'verify', 'debug', 'craft'] as const;
export type BundledSkillName = (typeof BUNDLED_SKILL_NAMES)[number];

/** A skill as the host's Skill.Info sees it (branded ids cast at the seam). */
export interface BundledSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly content: string;
}

/** Minimal structural view of the host SkillEditor (adapter/plugin skill.d.ts). */
export interface SkillEditorLike {
  list?: () => readonly { readonly id?: string; readonly name?: string }[];
  get?: (id: string) => unknown;
  add: (skill: BundledSkill) => void;
  remove?: (id: string) => void;
}

export interface SkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
}

/**
 * Embedded copies of the bundled SKILL.md files. A local checkout (the demo
 * path: plugin loaded from this repo) has `skills/` next to `src/`, and disk
 * content wins when present; the embedded copies keep registration working
 * from a packaged install whose file list ships no `skills/` directory.
 * test/skills.test.ts asserts the copies match the on-disk files.
 */
const EMBEDDED_SKILLS: Record<BundledSkillName, { description: string; content: string }> = {
  interview: {
    description:
      'Plan work with the user by interviewing them one question at a time before writing anything.',
    content: [
      '---',
      'name: interview',
      'description: Plan work with the user by interviewing them one question at a time before writing anything.',
      '---',
      '',
      '# Interview',
      '',
      'Turn a vague request into a plan the user has agreed to.',
      '',
      '## Map the design tree',
      '',
      '1. Map the request as a design tree: every decision branches into the decisions that hang off it.',
      '2. The frontier is every decision whose prerequisites are already settled. Work the frontier one question at a time.',
      '3. Do your own fact-finding: when a question needs a fact from the repo or the environment, look it up (or dispatch a subagent) instead of asking the user.',
      '4. Fold each answer into the tree, recompute the frontier, and ask the next question. A question that depends on one still open stays on the frontier until its dependency closes.',
      '5. Stop when the frontier is empty. Then write the plan file and run the \'Before handover\' review before implementing.',
      '',
      '## Classify first',
      '',
      'Before the first question, announce which path this is:',
      '',
      '- **Spike**: the question is fuzzy and a quick probe answers more than talk. The user approves the question and the probe, you run it, and you report what it found.',
      '- **Bounded**: the shape is clear and the work is small. Design it briefly in chat and get approval.',
      '- **Architectural**: several parts, real trade-offs, or long-lived consequences. Take the full design-and-plan route.',
      '',
      'Let the user override the classification. When in doubt, take the heavier path. Hidden complexity upgrades the path mid-plan (a bounded question that turns out to touch many parts becomes architectural); nothing downgrades.',
      '',
      '## Write back shared understanding',
      '',
      'Once the first answers are in, write a short note before going further:',
      '',
      '- **Intended outcome**, in one or two sentences.',
      '- **Constraints**: what must not change, budgets, platforms, dependencies.',
      '- **Success criteria**: how we will know it is done.',
      '',
      'List your assumptions separately from what the user actually said, and invite correction ("tell me if any of this is wrong"). This note becomes the brief, so fix it before it hardens.',
      '',
      '## One question at a time',
      '',
      'Ask through the host question tool, one question per call:',
      '',
      '- Offer 2-4 concrete options, not an open prompt.',
      '- Put the recommended option first and label it "recommended".',
      '- Allow multi-select only when the choices are independent (picking one does not rule out another); otherwise single select.',
      '- The tool\'s automatic custom answer already covers free text, so do not add your own "other" option.',
      '- If the question tool is unavailable (for example an unattended run), fall back to the same numbered options as plain text and state your recommended default.',
      '',
      '## Approval gates',
      '',
      'Each path has hard gates, and one approval never authorizes the next stage:',
      '',
      '- **Spike**: the user approves the question and the probe before you run it.',
      '- **Bounded**: the user approves the short in-chat design before you write the plan.',
      '- **Architectural**: the user approves the sectioned design, then separately approves the written plan.',
      '',
      'If an approval is unclear or partial, ask again; never read silence as consent.',
      '',
      '## Architectural depth',
      '',
      '- Before the design, lay out 2-3 approaches with their trade-offs and a recommendation, and let the user pick.',
      '- Present the design in sections scaled to the complexity (one section for a small decision, several for a large one), and check in after each section: does this still match what you want?',
      '- Write the plan only after the design is settled.',
      '',
      '## Output',
      '',
      'Write exactly one plan file, `.guild/plans/<name>.md`: readable Markdown for the user, plus exactly one validated `guild-graph` block for execution (see the to-graph skill).',
      '',
      '## Before handover',
      '',
      'Self-review the plan first: placeholders left in, contradictions between nodes, scope creep beyond the brief, ambiguous goals. Fix them inline. Then hand the written plan to the user and ask them to review it before anything runs.',
      '',
    ].join('\n'),
  },
  'to-graph': {
    description:
      'Turn a settled plan into a validated guild-graph YAML block with nodes, deps, write sets and done commands.',
    content: [
      '---',
      'name: to-graph',
      'description: Turn a settled plan into a validated guild-graph YAML block with nodes, deps, write sets and done commands.',
      '---',
      '',
      '# To graph',
      '',
      'Write the plan as one ```guild-graph fenced block (YAML) and validate it before running anything.',
      '',
      'Above the block, keep the plan readable:',
      '',
      '- **Goal**: one sentence on what the finished work achieves.',
      '- **Global constraints**: the standing rules every node inherits (platform, budget, protected modules, model policy). State them once here instead of repeating them in each node.',
      '- **Review focus**: the five failure modes most likely to bite this plan, one line each, and each one pinned by some node\'s test or gate.',
      '',
      'Node rules:',
      '',
      '- One node per independently verifiable unit of work. If two changes cannot be checked separately, they are one node.',
      '- `role: scout` first for anything unknown: find the files, tests and commands the work touches. Scouts write nothing and need no done command.',
      '- `role: construct` nodes make the change. Keep each `writes` set as narrow as the work allows: overlapping sets serialize, and the `**` default serializes everything.',
      '- `role: integrate` merges the branches of its direct dependencies. Use it only when the plan created branches.',
      '- `dependsOn` only for real data dependencies (the later node needs the earlier node\'s output), never just to order work.',
      '- `done` must be a command the allowlist accepts: a package script (`npm run test`), `vitest`, `tsc`, `eslint`, `pytest`, `go test`, `cargo test`, and so on. Prefer the narrowest check that proves the node.',
      '- `done` must fail on the untouched baseline: point each fix node at a test file it creates or extends, never an existing green test, or the baseline probe withholds its brief.',
      '- List specs and contracts a node must not change under `protected`.',
      '- When a node has a number that matters, set the advisory measurable goal: `metric` (what is measured), plus optional `target` and an operator-prefixed `threshold` such as `>= 90%` (both require `metric`). These are shown to the worker and reviewer but never judged; `done` still decides.',
      '- Ids are stable: dependents and ledger history refer to them, and they are never reused.',
      '- Default `maxAttempts` is 2 (one retry). Raise it only for flaky external work.',
      '- No placeholders in a node goal: no `TBD`, no "add appropriate tests", no "similar to node X". Write it so a worker who never saw the plan can do it.',
      '- When a node consumes another\'s output, name the interface in the goal: the exact symbols, types and signatures it may rely on.',
      '',
      'Before handing the plan over, self-review it:',
      '',
      '- **Spec coverage**: every requirement has at least one node.',
      '- **Placeholder scan**: no `TBD`, no vague goals, no "similar to node X".',
      '- **Cross-node consistency**: a consumer node names the same interface (symbols and types) that the producing node delivers.',
      '- **Review-focus coverage**: each failure mode listed above is pinned by some node\'s test or gate.',
      '- **Cycles and allowlist**: no cycles, and every `done` command is one the allowlist accepts.',
      '- **Write sets**: warn the user if any construct node still has the default write set.',
      '',
      'The simulator (`npm run sim -- <plan.md>`) runs the graph without model calls.',
      '',
    ].join('\n'),
  },
  handoff: {
    description:
      'Write a compact handoff note so a fresh session can continue the work exactly where it stopped.',
    content: [
      '---',
      'name: handoff',
      'description: Write a compact handoff note so a fresh session can continue the work exactly where it stopped.',
      '---',
      '',
      '# Handoff',
      '',
      'Write `.guild/handoff.md` (or the path the user gives) with these sections, each a few lines at most:',
      '',
      '- **Goal**: the request in one sentence, plus what counts as finished.',
      '- **State**: what is done and verified, and how (exact commands and their results). What is in progress, and where.',
      '- **Decisions**: choices already made and their reasons, so the next session does not relitigate them.',
      '- **Files**: paths that matter, with one line each on why. Reference paths, not pasted contents.',
      '- **Open questions**: what is unresolved, with your recommended answer for each.',
      '- **Next step**: the single next action.',
      '',
      'Keep it short and factual. Reports and long outputs belong in files the note points to, not in the note.',
      '',
    ].join('\n'),
  },
  tdd: {
    description:
      'Build features test-first in vertical slices, failing test first then minimal code to green.',
    content: [
      '---',
      'name: tdd',
      'description: Build features test-first in vertical slices, failing test first then minimal code to green.',
      '---',
      '',
      '# TDD',
      '',
      'Work in vertical slices: one behaviour at a time, test first.',
      '',
      '1. Pick the smallest behaviour that proves progress, stated at the public seam a caller uses.',
      '2. Write one failing test for it. Run it and confirm it fails for the missing behaviour, not for a typo or a broken harness.',
      '3. Write the smallest change that makes it pass. No speculative features, no handling for cases the test does not cover yet.',
      '4. Run the test green, then refactor while it stays green.',
      '5. Repeat with the next slice. Do not write all the tests up front: each slice chooses what the next one needs.',
      '',
      'Keep the diff surgical and the type strict. If there is no test harness for the area, say so and name the narrowest check you ran instead; do not claim a red-green cycle that never happened.',
      '',
    ].join('\n'),
  },
  verify: {
    description:
      'Run the done gate and report evidence, exact command, result, and anything left unchecked.',
    content: [
      '---',
      'name: verify',
      'description: Run the done gate and report evidence, exact command, result, and anything left unchecked.',
      '---',
      '',
      '# Verify',
      '',
      'A claim without a run behind it is not evidence.',
      '',
      "1. Find the node's `done` command and the narrowest check that proves the change. Run the narrow check while iterating, then the `done` command itself before reporting.",
      '2. Report the exact command and its result (pass count, exit status, or the failure verbatim). Summarise long output; point to the file that holds it instead of pasting it.',
      '3. Name what you did not check: skipped suites, unrun paths, assumptions you made. A check you did not run is not a pass.',
      '4. If the gate fails, report the failure honestly with the smallest relevant output. Never report done for work you did not verify; the server re-runs the gate regardless of your report.',
      '',
      'On Windows, run gates with pwsh from the workspace root; use WSL only when the command needs it, via a script file rather than inline quoting.',
      '',
    ].join('\n'),
  },
  debug: {
    description:
      'Reproduce a bug before fixing it, isolate the cause, fix minimally, then re-verify.',
    content: [
      '---',
      'name: debug',
      'description: Reproduce a bug before fixing it, isolate the cause, fix minimally, then re-verify.',
      '---',
      '',
      '# Debug',
      '',
      'Reproduce first; fix second. A guessed fix for an unseen failure teaches you nothing.',
      '',
      '1. Capture the failure exactly: the command or input, the output or error, and the expected behaviour.',
      '2. Shrink it to the smallest reproduction that still fails: one test, one script, one input at a time. Change one variable per attempt.',
      '3. Form one hypothesis from the evidence, then test it with the smallest probe that can prove it wrong. Read the code on the failing path before changing it.',
      '4. Fix the cause with the smallest diff that addresses it. Keep the reproduction as a regression test when the area has a harness.',
      '5. Re-run the reproduction (now passing) and the surrounding tests. If you could not reproduce it, say that plainly, report what you ruled out, and do not ship a speculative fix.',
      '',
    ].join('\n'),
  },
  craft: {
    description:
      'Fuse type-first design, measured performance and ruthless simplicity into one working method.',
    content: [
      '---',
      'name: craft',
      'description: Fuse type-first design, measured performance and ruthless simplicity into one working method.',
      '---',
      '',
      '# Craft',
      '',
      'One loop: frame the goal, model it in types, slice it end to end, keep it small, measure what you touch, verify before claiming.',
      '',
      '## Frame the goal',
      '- Restate the request in one sentence and name the check that proves it done before writing code. A goal you cannot verify is a wish.',
      '- Say what you will not do; scope creep starts silently.',
      '- Read the code and the error message literally. Do not guess and rerun.',
      '',
      '## Model it in types',
      '- Write the data shape first: narrow unions, no bare string or boolean standing in for a domain concept.',
      '- Make illegal states unrepresentable: if two fields must agree, derive one from the other instead of validating at runtime.',
      '- Name things for what they mean, not how they are stored.',
      '',
      '## Slice it end to end',
      '- Take the smallest behaviour a caller can observe, write one failing test at that public seam, make it pass with the smallest change, refactor while green, repeat.',
      '- Never write the whole test suite up front: each slice chooses the next.',
      '',
      '## Keep it small',
      '- The smallest diff that satisfies the goal. Delete speculative generality: a parameter or hook no caller uses is debt.',
      '- Prefer explicit and boring over clever. If you cannot explain a line in one breath, simplify it.',
      '- Touch only the files the change needs; unrelated cleanup belongs in its own change.',
      '',
      '## Measure before optimizing',
      '- Profile first. Optimize the bottleneck the numbers show, never the one you imagine.',
      '- Judge by the user-visible metric (latency, jank, bundle size), not the proxy.',
      '- Keep an optimization only while the measurement justifies it; delete the rest.',
      '',
      '## Verify and report',
      '- Run the check you named up front, plus the surrounding tests. Report the exact command, the result, and what you did not check.',
      '- A claim without a run behind it is not evidence.',
      '',
    ].join('\n'),
  },
};

/** Default bundled-skills directory: `<package-root>/skills` from src/ or dist/. */
export const DEFAULT_BUNDLED_SKILLS_DIR = fileURLToPath(new URL('../../skills', import.meta.url));

/** Parse the `name`/`description` frontmatter scalars out of a SKILL.md text. */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(withoutBom);
  if (!block) return {};
  const out: { name?: string; description?: string } = {};
  for (const line of block[1]!.split(/\r?\n/)) {
    const match = /^(name|description)\s*:\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2]!;
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (value !== '') out[match[1] as 'name' | 'description'] = value;
  }
  return out;
}

/**
 * Load the bundled skills from `skillsDir` (default: the checkout's
 * `skills/`). Disk content wins per skill; a missing or unreadable file
 * falls back to the embedded copy, so registration never silently drops a
 * bundled skill because of how the package was installed.
 */
export function loadBundledSkills(options: { skillsDir?: string } = {}): BundledSkill[] {
  const dir = options.skillsDir ?? DEFAULT_BUNDLED_SKILLS_DIR;
  return BUNDLED_SKILL_NAMES.map((name) => {
    const path = join(dir, name, 'SKILL.md');
    const embedded = EMBEDDED_SKILLS[name];
    try {
      if (existsSync(path)) {
        const content = readFileSync(path, 'utf8');
        const frontmatter = parseSkillFrontmatter(content);
        return {
          id: name,
          name,
          description: frontmatter.description ?? embedded.description,
          path,
          content,
        };
      }
    } catch {
      // Fall through to the embedded copy below.
    }
    return { id: name, name, description: embedded.description, path, content: embedded.content };
  });
}

/**
 * The user skill directories that shadow bundled skills: the global
 * `~/.config/opencode/skills` and the project `.opencode/skills`.
 */
export function defaultUserSkillDirectories(options: {
  homeDir?: string;
  workspaceRoot: string;
}): string[] {
  const home = options.homeDir ?? homedir();
  const dirs = [join(home, '.config', 'opencode', 'skills')];
  if (options.workspaceRoot !== '') {
    dirs.push(join(options.workspaceRoot, '.opencode', 'skills'));
  }
  return dirs;
}

/**
 * Skill names a user directory provides: `<name>/SKILL.md` subdirectories
 * (frontmatter name wins, else the directory name) and loose `*.md` files
 * (frontmatter name wins, else the file basename). Missing or unreadable
 * directories contribute nothing.
 */
export function discoverUserSkillNames(options: { directories: readonly string[] }): Set<string> {
  const names = new Set<string>();
  for (const directory of options.directories) {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      try {
        if (entry.isDirectory()) {
          const skillFile = join(directory, entry.name, 'SKILL.md');
          if (!existsSync(skillFile)) continue;
          const frontmatter = parseSkillFrontmatter(readFileSync(skillFile, 'utf8'));
          names.add(frontmatter.name ?? entry.name);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const frontmatter = parseSkillFrontmatter(
            readFileSync(join(directory, entry.name), 'utf8'),
          );
          names.add(frontmatter.name ?? entry.name.slice(0, -'.md'.length));
        }
      } catch {
        // One unreadable entry must not hide the rest of the directory.
      }
    }
  }
  return names;
}

/** The granted skill names for one agent (empty for unknown agents). */
export function skillsForAgent(grants: SkillGrants, agent: string): readonly string[] {
  if (!(SKILL_GRANT_AGENTS as readonly string[]).includes(agent)) return [];
  return grants[agent as SkillGrantAgent];
}

/**
 * Union of granted skill names. With `enabledAgents`, only those agents'
 * grants count (a disabled agent cannot keep a bundled skill registered);
 * without it, every agent in the grants table counts.
 */
export function grantedSkillNames(
  grants: SkillGrants,
  enabledAgents?: readonly string[],
): Set<string> {
  const agents =
    enabledAgents === undefined
      ? SKILL_GRANT_AGENTS
      : SKILL_GRANT_AGENTS.filter((agent) => enabledAgents.includes(agent));
  const names = new Set<string>();
  for (const agent of agents) {
    for (const name of grants[agent]) names.add(name);
  }
  return names;
}

export interface ResolveBundledSkillsOptions {
  readonly bundled?: readonly BundledSkill[];
  /** Names already provided by the user/host; bundled copies lose to these. */
  readonly existingSkillNames?: ReadonlySet<string> | readonly string[];
  /** When given, only bundled skills in this set may register. */
  readonly grantedSkillNames?: ReadonlySet<string> | readonly string[];
}

export interface ResolvedBundledSkills {
  readonly register: BundledSkill[];
  /** Bundled skills skipped because a user/host skill shadows them. */
  readonly shadowed: string[];
  /** Bundled skills skipped because no enabled agent is granted them. */
  readonly ungranted: string[];
}

/**
 * Pure registration decision: shadowed (by name, or by an existing id)
 * first, then ungranted, then register. Idempotent by construction when
 * the caller folds already-registered names into `existingSkillNames`.
 */
export function resolveBundledSkillsToRegister(options: ResolveBundledSkillsOptions = {}): ResolvedBundledSkills {
  const bundled = options.bundled ?? loadBundledSkills();
  const existing = new Set(options.existingSkillNames ?? []);
  const granted =
    options.grantedSkillNames === undefined ? undefined : new Set(options.grantedSkillNames);
  const register: BundledSkill[] = [];
  const shadowed: string[] = [];
  const ungranted: string[] = [];
  for (const skill of bundled) {
    if (existing.has(skill.name) || existing.has(skill.id)) {
      shadowed.push(skill.name);
    } else if (granted !== undefined && !granted.has(skill.name)) {
      ungranted.push(skill.name);
    } else {
      register.push(skill);
    }
  }
  return { register, shadowed, ungranted };
}

export interface RegisterBundledSkillsResult {
  readonly registered: string[];
  readonly shadowed: string[];
  readonly ungranted: string[];
}

/**
 * Register the bundled skills that survive shadowing and grants with the
 * host skill editor. Names the editor already lists (host-discovered user
 * skills, or skills from an earlier transform pass) shadow bundled copies,
 * which also makes repeat calls idempotent.
 */
export function registerBundledSkills(
  editor: SkillEditorLike,
  options: ResolveBundledSkillsOptions = {},
): RegisterBundledSkillsResult {
  const existing = new Set<string>(options.existingSkillNames ?? []);
  try {
    for (const skill of editor.list?.() ?? []) {
      if (skill.name) existing.add(skill.name);
      if (skill.id) existing.add(skill.id);
    }
  } catch {
    // A host editor that cannot list still gets the bundled skills; the
    // user-directory names passed in options keep shadowing intact.
  }
  const resolved = resolveBundledSkillsToRegister({ ...options, existingSkillNames: existing });
  for (const skill of resolved.register) {
    // Our plain strings satisfy the host's branded Skill.Info at runtime.
    editor.add(skill as never);
  }
  return {
    registered: resolved.register.map((skill) => skill.name),
    shadowed: resolved.shadowed,
    ungranted: resolved.ungranted,
  };
}

/**
 * Tokens one registered skill charges at cold start: its name + description.
 * The tokenizer is imported dynamically: this module is on the plugin
 * startup path (registerBundledSkills), and o200k BPE must not load there.
 * Only measurement callers (tests/scripts) pay for it.
 */
export async function skillDescriptionTokens(
  skill: Pick<BundledSkill, 'name' | 'description'>,
): Promise<number> {
  const { countTokens } = await import('gpt-tokenizer');
  return countTokens(skill.name) + countTokens(skill.description);
}

/** Per-skill cold-start charge (name + description), keyed by skill name. */
export async function skillTokenBreakdown(
  skills: readonly Pick<BundledSkill, 'name' | 'description'>[],
): Promise<Record<string, number>> {
  const breakdown: Record<string, number> = {};
  for (const skill of skills) breakdown[skill.name] = await skillDescriptionTokens(skill);
  return breakdown;
}

/** Total cold-start tokens the given skills' names + descriptions cost. */
export async function countSkillDescriptionTokens(
  skills: readonly Pick<BundledSkill, 'name' | 'description'>[],
): Promise<number> {
  return Object.values(await skillTokenBreakdown(skills)).reduce((sum, n) => sum + n, 0);
}

export interface ColdstartWithSkills {
  /** Per-skill name+description charge for the skills that would register. */
  readonly skills: Readonly<Record<string, number>>;
  readonly skillsTotal: number;
  /** The base gate breakdown (its `skills` field still charges 0). */
  readonly coldstart: ColdstartBreakdown;
  /** Honest total: base gate + the real skill-description charge. */
  readonly total: number;
  readonly withinBudget: boolean;
}

/**
 * The cold-start gate with skill descriptions charged honestly: the base
 * counter plus name+description tokens for exactly the bundled skills that
 * would register under the given shadowing/grants (defaults: all bundled).
 */
export async function measureColdstartWithSkills(
  options: ResolveBundledSkillsOptions = {},
): Promise<ColdstartWithSkills> {
  const resolved = resolveBundledSkillsToRegister(options);
  const skills = await skillTokenBreakdown(resolved.register);
  const skillsTotal = Object.values(skills).reduce((sum, n) => sum + n, 0);
  const coldstart = await measureColdstart();
  const total = coldstart.total + skillsTotal;
  return { skills, skillsTotal, coldstart, total, withinBudget: total <= COLDSTART_BUDGET_TOKENS };
}
