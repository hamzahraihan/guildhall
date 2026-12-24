/**
 * Bundled-skill tests: registration with the host skill domain, user-dir
 * and host-registry shadowing, per-agent grants from guildhall.jsonc
 * `skills`, and the cold-start budget gate charged with the real skill
 * description tokens.
 */
import './fixture-home.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import {
  BUNDLED_SKILL_NAMES,
  countSkillDescriptionTokens,
  DEFAULT_BUNDLED_SKILLS_DIR,
  defaultUserSkillDirectories,
  discoverUserSkillNames,
  grantedSkillNames,
  loadBundledSkills,
  measureColdstartWithSkills,
  parseSkillFrontmatter,
  registerBundledSkills,
  resolveBundledSkillsToRegister,
  skillDescriptionTokens,
  skillTokenBreakdown,
  skillsForAgent,
  type BundledSkill,
  type SkillEditorLike,
} from '../src/adapter/skills.ts';
import { COLDSTART_BUDGET_TOKENS, measureColdstart } from '../src/adapter/coldstart.ts';
import { ConfigError, resolveGuildhallConfig } from '../src/core/config.ts';

/** All seven bundled skills, in registration order. */
const ALL_BUNDLED = ['interview', 'to-graph', 'handoff', 'tdd', 'verify', 'debug', 'craft'] as const;
/** The same seven, sorted (for key-set comparisons). */
const ALL_BUNDLED_SORTED = ['craft', 'debug', 'handoff', 'interview', 'tdd', 'to-graph', 'verify'] as const;

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

interface MockEditor {
  editor: SkillEditorLike;
  added: BundledSkill[];
  store: Map<string, BundledSkill>;
}

function mockSkillEditor(seed: BundledSkill[] = []): MockEditor {
  const store = new Map<string, BundledSkill>();
  for (const skill of seed) store.set(skill.id, skill);
  const added: BundledSkill[] = [];
  const editor: SkillEditorLike = {
    list: () => [...store.values()],
    get: (id) => store.get(id),
    add: (skill) => {
      added.push(skill);
      store.set(skill.id, skill);
    },
    remove: (id) => {
      store.delete(id);
    },
  };
  return { editor, added, store };
}

function userSkill(
  directory: string,
  dirName: string,
  frontmatterName: string,
  description = 'A user skill that shadows the bundled one.',
): void {
  mkdirSync(join(directory, dirName), { recursive: true });
  writeFileSync(
    join(directory, dirName, 'SKILL.md'),
    `---\nname: ${frontmatterName}\ndescription: ${description}\n---\n\n# ${frontmatterName}\n\nUser body.\n`,
    'utf8',
  );
}

describe('bundled skills', () => {
  it('loads all seven bundled skills from the checkout within the 20-word description cap', () => {
    const bundled = loadBundledSkills();
    expect(bundled.map((skill) => skill.name)).toEqual([...ALL_BUNDLED]);
    for (const skill of bundled) {
      expect(skill.id).toBe(skill.name);
      expect(skill.description.length).toBeGreaterThan(0);
      expect(wordCount(skill.description)).toBeLessThanOrEqual(20);
      expect(skill.path.endsWith(join('skills', skill.name, 'SKILL.md'))).toBe(true);
      expect(existsSync(skill.path)).toBe(true);
      expect(readFileSync(skill.path, 'utf8')).toBe(skill.content);
      const frontmatter = parseSkillFrontmatter(skill.content);
      expect(frontmatter.name).toBe(skill.name);
      expect(frontmatter.description).toBe(skill.description);
      expect(skill.content).toContain('# ');
    }
  });

  it('falls back to embedded copies that match the checkout files when skills/ is absent', () => {
    const emptyDir = tempDir('guildhall-skills-empty-');
    const fromDisk = loadBundledSkills();
    const fromEmbedded = loadBundledSkills({ skillsDir: emptyDir });
    expect(fromEmbedded.map((skill) => skill.name)).toEqual([...ALL_BUNDLED]);
    for (const disk of fromDisk) {
      const embedded = fromEmbedded.find((skill) => skill.name === disk.name);
      expect(embedded).toBeDefined();
      expect(embedded!.description).toBe(disk.description);
      // Line endings differ (CRLF checkout files vs LF embedded copies);
      // the embedded text must otherwise match the shipped SKILL.md.
      const normalize = (text: string) => text.replace(/\r\n/g, '\n').trim();
      expect(normalize(embedded!.content)).toBe(normalize(disk.content));
    }
  });

  it('drift guard: registered bundled set equals the plugin-owned skills/ directories', () => {
    // Every plugin-owned skills/<name>/SKILL.md must be registered (and vice
    // versa): adding a bundled directory without extending
    // BUNDLED_SKILL_NAMES / EMBEDDED_SKILLS in src/adapter/skills.ts fails
    // here, as does a registered name with no directory left behind it.
    //
    // Plugin-owned means tracked in the git index and not owned by the host
    // skill manager (recorded in skills-lock.json, since host skills can be
    // vendored into the tree). Reading the index instead of the working
    // directory keeps the guard independent of checkout layout: host skills
    // may be symlinked in a primary checkout, materialized as real
    // directories in a worktree, or be different names altogether on a CI
    // runner, and none of them count as bundled skills. Filtering down to
    // BUNDLED_SKILL_NAMES would hide a newly added bundled directory that
    // nobody registered.
    const repoRoot = dirname(DEFAULT_BUNDLED_SKILLS_DIR);
    const hostOwned = new Set<string>();
    const lockfilePath = join(repoRoot, 'skills-lock.json');
    if (existsSync(lockfilePath)) {
      const lockfile = JSON.parse(readFileSync(lockfilePath, 'utf8')) as {
        skills?: Record<string, unknown>;
      };
      for (const name of Object.keys(lockfile.skills ?? {})) hostOwned.add(name);
    }
    const tracked = execFileSync('git', ['ls-files', '--', 'skills'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const owned = [
      ...new Set(
        tracked
          .split(/\r?\n/)
          .map((file) => /^skills\/([^/]+)\/SKILL\.md$/.exec(file.trim())?.[1])
          .filter((name): name is string => name !== undefined && !hostOwned.has(name)),
      ),
    ].sort();
    expect(owned.length).toBeGreaterThan(0);
    expect([...BUNDLED_SKILL_NAMES].sort()).toEqual(owned);
    expect(loadBundledSkills().map((skill) => skill.name).sort()).toEqual(owned);
    // Each directory's frontmatter name agrees with its directory name.
    for (const name of owned) {
      const frontmatter = parseSkillFrontmatter(
        readFileSync(join(DEFAULT_BUNDLED_SKILLS_DIR, name, 'SKILL.md'), 'utf8'),
      );
      expect(frontmatter.name).toBe(name);
    }
  });

  it('parses quoted frontmatter scalars and tolerates a missing block', () => {
    expect(parseSkillFrontmatter('---\nname: "quoted-name"\ndescription: \'A quiet skill.\'\n---\nbody')).toEqual({
      name: 'quoted-name',
      description: 'A quiet skill.',
    });
    expect(parseSkillFrontmatter('# No frontmatter\n')).toEqual({});
  });
});

describe('planning skill texts', () => {
  function skillContent(name: string): string {
    const skill = loadBundledSkills().find((candidate) => candidate.name === name);
    expect(skill).toBeDefined();
    return skill!.content;
  }

  it('interview classifies first, asks one question at a time, gates approvals and self-reviews', () => {
    const content = skillContent('interview');
    // Classify-first paths, with the heavier path on doubt and upgrade-only rule.
    for (const phrase of [
      '## Classify first',
      '**Spike**',
      '**Bounded**',
      '**Architectural**',
      'take the heavier path',
      'nothing downgrades',
      'Let the user override',
    ]) {
      expect(content).toContain(phrase);
    }
    // Shared-understanding write-back separates assumptions from what the user said.
    expect(content).toContain('## Write back shared understanding');
    expect(content).toContain('Intended outcome');
    expect(content).toContain('Success criteria');
    expect(content).toContain('assumptions separately from what the user actually said');
    // One question at a time through the question tool, with a text fallback.
    expect(content).toContain('## One question at a time');
    expect(content).toContain('question tool');
    expect(content).toContain('2-4 concrete options');
    expect(content).toContain('recommended option first');
    expect(content).toContain('multi-select only when the choices are independent');
    expect(content).toContain('fall back to the same numbered options as plain text');
    // Hard per-path approval gates.
    expect(content).toContain('## Approval gates');
    expect(content).toContain('one approval never authorizes the next stage');
    expect(content).toContain('approves the question and the probe');
    expect(content).toContain('approves the short in-chat design');
    expect(content).toContain('approves the sectioned design');
    // Architectural depth: approaches with trade-offs, sectioned design.
    expect(content).toContain('## Architectural depth');
    expect(content).toContain('2-3 approaches with their trade-offs');
    expect(content).toContain('check in after each section');
    // Output contract and pre-handover self-review.
    expect(content).toContain('.guild/plans/<name>.md');
    expect(content).toContain('guild-graph');
    expect(content).toContain('## Before handover');
    expect(content).toContain('Self-review the plan first');
    expect(content).toContain('placeholders');
    expect(content).toContain('contradictions');
    expect(content).toContain('scope creep');
    // The old round-based pacing is gone.
    expect(content).not.toContain('Ask the whole frontier in one round');
    expect(content).not.toContain('later round');
  });

  it('to-graph states the goal, constraints and review focus, bans placeholders and names interfaces', () => {
    const content = skillContent('to-graph');
    expect(content).toContain('**Goal**');
    expect(content).toContain('Global constraints');
    expect(content).toContain('Review focus');
    expect(content).toContain('No placeholders in a node goal');
    expect(content).toContain('TBD');
    expect(content).toContain('name the interface in the goal');
    expect(content).toContain('exact symbols, types and signatures');
    // Handover self-review extended with coverage, placeholders, consistency and focus.
    expect(content).toContain('Spec coverage');
    expect(content).toContain('Placeholder scan');
    expect(content).toContain('Cross-node consistency');
    expect(content).toContain('Review-focus coverage');
  });
});

describe('registration and shadowing', () => {
  it('registers all bundled skills with the host editor, idempotently', () => {
    const { editor, added, store } = mockSkillEditor();
    const first = registerBundledSkills(editor);
    expect(first.registered).toEqual([...ALL_BUNDLED]);
    expect(first.shadowed).toEqual([]);
    expect(first.ungranted).toEqual([]);
    expect(added.map((skill) => skill.name)).toEqual([...ALL_BUNDLED]);
    expect(store.get('interview')?.content).toContain('# Interview');
    expect(store.get('to-graph')?.description).toContain('guild-graph');
    expect(store.get('handoff')?.description).toContain('handoff note');
    expect(store.get('tdd')?.content).toContain('# TDD');
    expect(store.get('verify')?.description).toContain('done gate');
    expect(store.get('debug')?.description).toContain('Reproduce a bug');
    expect(store.get('craft')?.description).toContain('type-first design');

    // A second pass (e.g. a host transform re-run) must not duplicate: the
    // editor now lists the skills, so they read as already present.
    const second = registerBundledSkills(editor);
    expect(second.registered).toEqual([]);
    expect(second.shadowed).toEqual([...ALL_BUNDLED]);
    expect(added).toHaveLength(7);
  });

  it('lets explicitly existing names shadow bundled skills', () => {
    const { editor, added } = mockSkillEditor();
    const result = registerBundledSkills(editor, { existingSkillNames: new Set(['handoff']) });
    expect(result.registered).toEqual(['interview', 'to-graph', 'tdd', 'verify', 'debug', 'craft']);
    expect(result.shadowed).toEqual(['handoff']);
    expect(added.map((skill) => skill.name)).toEqual(['interview', 'to-graph', 'tdd', 'verify', 'debug', 'craft']);
  });

  it('lets a host-registered user skill shadow by name without touching it', () => {
    const mine: BundledSkill = {
      id: 'user-copy',
      name: 'to-graph',
      description: 'My own to-graph skill.',
      path: '/user/to-graph/SKILL.md',
      content: '# Mine\n',
    };
    const { editor, added, store } = mockSkillEditor([mine]);
    const result = registerBundledSkills(editor);
    expect(result.registered).toEqual(['interview', 'handoff', 'tdd', 'verify', 'debug', 'craft']);
    expect(result.shadowed).toEqual(['to-graph']);
    expect(added.map((skill) => skill.name)).toEqual(['interview', 'handoff', 'tdd', 'verify', 'debug', 'craft']);
    expect(store.get('user-copy')).toBe(mine);
  });

  it('registers only granted bundled skills and reports the rest as ungranted', () => {
    const { editor, added } = mockSkillEditor();
    const result = registerBundledSkills(editor, {
      grantedSkillNames: grantedSkillNames(
        resolveGuildhallConfig([
          { source: 'c.jsonc', text: '{ "skills": { "guildmaster": ["interview"] } }' },
        ]).config.skills,
        ['guildmaster', 'scout', 'construct'],
      ),
    });
    // Guildmaster narrowed to interview; Construct (enabled) keeps its
    // default tdd/verify grants, which are bundled now and so register too.
    expect(result.registered).toEqual(['interview', 'tdd', 'verify']);
    expect(result.ungranted).toEqual(['to-graph', 'handoff', 'debug', 'craft']);
    expect(added.map((skill) => skill.name)).toEqual(['interview', 'tdd', 'verify']);
  });

  it('resolves the pure registration decision with injected bundled skills', () => {
    const bundled: BundledSkill[] = [
      { id: 'a', name: 'a', description: 'Skill a.', path: '/a/SKILL.md', content: 'a' },
      { id: 'b', name: 'b', description: 'Skill b.', path: '/b/SKILL.md', content: 'b' },
    ];
    const resolved = resolveBundledSkillsToRegister({
      bundled,
      existingSkillNames: ['b'],
      grantedSkillNames: ['a', 'b'],
    });
    expect(resolved.register.map((skill) => skill.name)).toEqual(['a']);
    expect(resolved.shadowed).toEqual(['b']);
    expect(resolved.ungranted).toEqual([]);
  });
});

describe('user skill directories', () => {
  it('discovers global and project skills by frontmatter name, directory name and loose files', () => {
    const home = tempDir('guildhall-skills-home-');
    const root = tempDir('guildhall-skills-root-');
    const globalDir = join(home, '.config', 'opencode', 'skills');
    const projectDir = join(root, '.opencode', 'skills');
    // Global dir: directory named interview, frontmatter agrees.
    userSkill(globalDir, 'interview', 'interview');
    // Project dir: directory name differs from the frontmatter name.
    userSkill(projectDir, 'my-handoff', 'handoff');
    // A subdirectory without SKILL.md is not a skill.
    mkdirSync(join(projectDir, 'not-a-skill'), { recursive: true });
    // Loose markdown files count under their frontmatter or basename.
    writeFileSync(join(projectDir, 'loose.md'), '# Loose\n', 'utf8');

    const directories = defaultUserSkillDirectories({ homeDir: home, workspaceRoot: root });
    expect(directories).toEqual([globalDir, projectDir]);
    const names = discoverUserSkillNames({ directories });
    expect([...names].sort()).toEqual(['handoff', 'interview', 'loose']);
  });

  it('finds nothing in missing directories', () => {
    const names = discoverUserSkillNames({ directories: [join(tempDir('guildhall-skills-none-'), 'nope')] });
    expect(names.size).toBe(0);
  });
});

describe('skills grants config', () => {
  it('defaults to the agent skill table', () => {
    const { config } = resolveGuildhallConfig([]);
    expect(config.skills).toEqual({
      guildmaster: ['interview', 'to-graph', 'handoff'],
      scout: [],
      construct: ['tdd', 'verify'],
      journeyman: ['craft'],
      arbiter: ['verify'],
      cartographer: ['interview', 'to-graph'],
    });
  });

  it('replaces per-agent grants wholesale and accepts explicit empty grants', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'c.jsonc',
        text: '{ "skills": { "guildmaster": ["handoff"], "scout": ["interview"], "construct": [] } }',
      },
    ]);
    expect(config.skills.guildmaster).toEqual(['handoff']);
    expect(config.skills.scout).toEqual(['interview']);
    expect(config.skills.construct).toEqual([]);
    // Unmentioned agents keep their table defaults.
    expect(config.skills.cartographer).toEqual(['interview', 'to-graph']);
    expect(config.skills.arbiter).toEqual(['verify']);
    expect(config.skills.journeyman).toEqual(['craft']);
  });

  it('merges per agent across files and collapses duplicates', () => {
    const { config } = resolveGuildhallConfig([
      { source: 'global.jsonc', text: '{ "skills": { "guildmaster": ["interview", "interview"], "construct": ["tdd"] } }' },
      { source: 'project.jsonc', text: '{ "skills": { "guildmaster": ["handoff"] } }' },
    ]);
    expect(config.skills.guildmaster).toEqual(['handoff']); // project array replaces
    expect(config.skills.construct).toEqual(['tdd']); // untouched by project file
    const deduped = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "skills": { "scout": ["interview", "interview", "handoff"] } }' },
    ]).config;
    expect(deduped.skills.scout).toEqual(['interview', 'handoff']);
  });

  it('validates grants and warns on unknown agents', () => {
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "skills": { "scout": ["ok", 7] } }' }]),
    ).toThrow(/skills\.scout\[1\]/);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "skills": [] }' }]),
    ).toThrow(ConfigError);
    expect(() =>
      resolveGuildhallConfig([{ source: 'c.jsonc', text: '{ "skills": { "scout": "interview" } }' }]),
    ).toThrow(/skills\.scout/);
    const { warnings } = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "skills": { "bogus": ["x"] } }' },
    ]);
    expect(warnings.some((warning) => warning.includes('"skills.bogus"'))).toBe(true);
  });

  it('computes granted names for all agents or only enabled ones', () => {
    const grants = resolveGuildhallConfig([]).config.skills;
    expect([...grantedSkillNames(grants)].sort()).toEqual([
      'craft',
      'handoff',
      'interview',
      'tdd',
      'to-graph',
      'verify',
    ]);
    // Documented choice: `debug` is granted to no agent by default (no
    // existing default grants it), so it resolves to no agent until a user
    // grants it explicitly — see the opt-in test below.
    expect([...grantedSkillNames(grants)]).not.toContain('debug');
    for (const agent of ['guildmaster', 'scout', 'construct', 'journeyman', 'arbiter', 'cartographer']) {
      expect(skillsForAgent(grants, agent)).not.toContain('debug');
    }
    // Guildmaster, Arbiter and Cartographer excluded: only Construct's grants remain.
    expect([...grantedSkillNames(grants, ['scout', 'construct'])].sort()).toEqual([
      'tdd',
      'verify',
    ]);
    expect(skillsForAgent(grants, 'guildmaster')).toEqual(['interview', 'to-graph', 'handoff']);
    expect(skillsForAgent(grants, 'construct')).toEqual(['tdd', 'verify']);
    expect(skillsForAgent(grants, 'journeyman')).toEqual(['craft']);
    expect(skillsForAgent(grants, 'scout')).toEqual([]);
    expect(skillsForAgent(grants, 'nobody')).toEqual([]);
  });

  it('registers debug only once an agent is explicitly granted it (opt-in)', () => {
    // Default grants: debug is ungranted, so registration skips it while
    // the seven default-granted bundled skills register.
    const defaults = resolveGuildhallConfig([]).config.skills;
    const { editor: defaultEditor } = mockSkillEditor();
    const byDefault = registerBundledSkills(defaultEditor, {
      grantedSkillNames: grantedSkillNames(defaults),
    });
    expect(byDefault.registered).toEqual(['interview', 'to-graph', 'handoff', 'tdd', 'verify', 'craft']);
    expect(byDefault.ungranted).toEqual(['debug']);

    // Granting debug to Construct (config `skills.construct`) resolves it
    // for that agent and registers all seven bundled skills.
    const optedIn = resolveGuildhallConfig([
      { source: 'c.jsonc', text: '{ "skills": { "construct": ["tdd", "verify", "debug"] } }' },
    ]).config.skills;
    expect(skillsForAgent(optedIn, 'construct')).toEqual(['tdd', 'verify', 'debug']);
    const { editor, added } = mockSkillEditor();
    const result = registerBundledSkills(editor, {
      grantedSkillNames: grantedSkillNames(optedIn),
    });
    expect(result.registered).toEqual([...ALL_BUNDLED]);
    expect(result.ungranted).toEqual([]);
    expect(added.map((skill) => skill.name)).toContain('debug');
  });
});

describe('cold-start budget gate', () => {
  it('charges every bundled skill description (name + description), never zero', async () => {
    const bundled = loadBundledSkills();
    const breakdown = await skillTokenBreakdown(bundled);
    expect(Object.keys(breakdown).sort()).toEqual([...ALL_BUNDLED_SORTED]);
    for (const skill of bundled) {
      expect(breakdown[skill.name]).toBe(await skillDescriptionTokens(skill));
      expect(breakdown[skill.name]).toBeGreaterThan(0);
    }
    expect(await countSkillDescriptionTokens(bundled)).toBe(
      Object.values(breakdown).reduce((sum, n) => sum + n, 0),
    );
    expect(await countSkillDescriptionTokens(bundled)).toBeGreaterThan(0);
  });

  it('adds the honest skill charge on top of the base counter and stays within 3,000 tokens', async () => {
    const base = await measureColdstart();
    const withSkills = await measureColdstartWithSkills();
    expect(withSkills.skillsTotal).toBeGreaterThan(0);
    expect(withSkills.skillsTotal).toBe(await countSkillDescriptionTokens(loadBundledSkills()));
    expect(withSkills.total).toBe(base.total + withSkills.skillsTotal);
    expect(withSkills.total).toBeGreaterThan(base.total);
    expect(withSkills.total).toBeLessThanOrEqual(COLDSTART_BUDGET_TOKENS);
    expect(withSkills.withinBudget).toBe(true);
    expect(Object.keys(withSkills.skills).sort()).toEqual([...ALL_BUNDLED_SORTED]);
  });

  it('does not charge bundled skills that shadowing or grants keep unregistered', async () => {
    const base = await measureColdstart();
    const shadowed = await measureColdstartWithSkills({
      existingSkillNames: new Set([...ALL_BUNDLED]),
    });
    expect(shadowed.skillsTotal).toBe(0);
    expect(shadowed.total).toBe(base.total);
    const ungranted = await measureColdstartWithSkills({ grantedSkillNames: new Set(['interview']) });
    expect(Object.keys(ungranted.skills)).toEqual(['interview']);
    expect(ungranted.skillsTotal).toBe(
      await skillDescriptionTokens(loadBundledSkills().find((skill) => skill.name === 'interview')!),
    );
    expect(ungranted.total).toBeLessThanOrEqual(COLDSTART_BUDGET_TOKENS);
  });
});

describe('plugin wiring', () => {
  async function setupWithSkills(options: {
    configText?: string;
    home?: string;
    seed?: BundledSkill[];
    withSkillDomain?: boolean;
    projectSkills?: (root: string) => void;
  }): Promise<{ added: BundledSkill[]; store: Map<string, BundledSkill> }> {
    const root = tempDir('guildhall-skills-plugin-root-');
    const home = options.home ?? tempDir('guildhall-skills-plugin-home-');
    mkdirSync(join(root, '.opencode'), { recursive: true });
    writeFileSync(
      join(root, '.opencode', 'guildhall.jsonc'),
      options.configText ?? '{ "integrations": { "sandbox": "off" } }',
      'utf8',
    );
    options.projectSkills?.(root);
    const { editor, added, store } = mockSkillEditor(options.seed ?? []);
    const skillTransform = (callback: (editor: SkillEditorLike) => void) => {
      callback(editor);
      return { dispose() {} };
    };
    const context = {
      app: { version: '2.4.3' },
      options: { runId: 'skills', agentPollMs: 0, homeDir: home, sandboxed: false },
      location: { directory: root },
      agent: { transform: () => ({ dispose() {} }) },
      ...(options.withSkillDomain === false ? {} : { skill: { transform: skillTransform } }),
      command: { transform: () => ({ dispose() {} }) },
      session: { hook: () => ({ dispose() {} }) },
      tool: { transform: () => ({ dispose() {} }), hook: () => ({ dispose() {} }) },
      shell: { hook: () => ({ dispose() {} }) },
    };
    const cleanup = (await plugin.setup(context as never)) as (() => void) | undefined;
    cleanup?.();
    return { added, store };
  }

  it('registers the bundled skills with the host skill domain at setup', async () => {
    const { added, store } = await setupWithSkills({});
    // Default grants for the agents enabled by default: Guildmaster
    // (interview/to-graph/handoff) + Cartographer (interview/to-graph,
    // already covered) + Construct (tdd/verify) + Journeyman
    // (craft). `debug` is granted to no agent by default, so it is not
    // registered at setup (documented opt-in; granting it to Construct
    // registers it — see the grants test below).
    expect(added.map((skill) => skill.name)).toEqual(['interview', 'to-graph', 'handoff', 'tdd', 'verify', 'craft']);
    expect(store.get('debug')).toBeUndefined();
    const disk = loadBundledSkills();
    for (const skill of added) {
      const onDisk = disk.find((candidate) => candidate.name === skill.name);
      expect(onDisk).toBeDefined();
      expect(store.get(skill.name)?.description).toBe(onDisk!.description);
      expect(store.get(skill.name)?.content).toBe(onDisk!.content);
    }
  });

  it('shadows bundled skills with global and project user skills at setup', async () => {
    const home = tempDir('guildhall-skills-plugin-shadow-home-');
    userSkill(join(home, '.config', 'opencode', 'skills'), 'interview', 'interview');
    const { added } = await setupWithSkills({
      home,
      projectSkills: (root) => userSkill(join(root, '.opencode', 'skills'), 'handoff', 'handoff'),
    });
    expect(added.map((skill) => skill.name)).toEqual(['to-graph', 'tdd', 'verify', 'craft']);
  });

  it('shadows bundled skills already registered with the host at setup', async () => {
    const mine: BundledSkill = {
      id: 'mine',
      name: 'interview',
      description: 'My interview skill.',
      path: '/user/interview/SKILL.md',
      content: '# Mine\n',
    };
    const { added, store } = await setupWithSkills({ seed: [mine] });
    expect(added.map((skill) => skill.name).sort()).toEqual(['craft', 'handoff', 'tdd', 'to-graph', 'verify']);
    expect(store.get('mine')).toBe(mine);
  });

  it('honours grants and agent toggles at setup', async () => {
    // Guildmaster narrowed to interview, but Cartographer keeps its
    // interview/to-graph grants, Construct its default tdd/verify grants
    // and Journeyman its craft grant — all bundled now, so all register.
    const granted = await setupWithSkills({
      configText:
        '{ "integrations": { "sandbox": "off" }, "skills": { "guildmaster": ["interview"] } }',
    });
    expect(granted.added.map((skill) => skill.name)).toEqual(['interview', 'to-graph', 'tdd', 'verify', 'craft']);

    // Guildmaster off: Cartographer's interview/to-graph plus Construct's
    // and Journeyman's default grants still resolve.
    const noGuildmaster = await setupWithSkills({
      configText:
        '{ "integrations": { "sandbox": "off" }, "agents": { "guildmaster": false }, "presets": { "default": {} } }',
    });
    expect(noGuildmaster.added.map((skill) => skill.name)).toEqual(['interview', 'to-graph', 'tdd', 'verify', 'craft']);

    // No default-granting agent enabled (Cartographer disabled too):
    // nothing registers.
    const noGrantingAgent = await setupWithSkills({
      configText:
        '{ "integrations": { "sandbox": "off" }, "agents": { "guildmaster": false, "cartographer": false, "construct": false, "arbiter": false, "journeyman": false }, "presets": { "default": {} } }',
    });
    expect(noGrantingAgent.added).toEqual([]);

    // Opting debug in for Construct registers all seven at setup.
    const withDebug = await setupWithSkills({
      configText:
        '{ "integrations": { "sandbox": "off" }, "skills": { "construct": ["tdd", "verify", "debug"] } }',
    });
    expect(withDebug.added.map((skill) => skill.name)).toEqual([...ALL_BUNDLED]);
  });

  it('degrades without throwing when the host has no skill domain', async () => {
    const { added } = await setupWithSkills({ withSkillDomain: false });
    expect(added).toEqual([]);
  });
});
