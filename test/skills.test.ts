/**
 * Bundled-skill tests: registration with the host skill domain, user-dir
 * and host-registry shadowing, per-agent grants from guildhall.jsonc
 * `skills`, and the cold-start budget gate charged with the real skill
 * description tokens.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import plugin from '../src/adapter/plugin.ts';
import {
  countSkillDescriptionTokens,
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
  it('loads interview, to-graph and handoff from the checkout within the 20-word description cap', () => {
    const bundled = loadBundledSkills();
    expect(bundled.map((skill) => skill.name)).toEqual(['interview', 'to-graph', 'handoff']);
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
    expect(fromEmbedded.map((skill) => skill.name)).toEqual(['interview', 'to-graph', 'handoff']);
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

  it('parses quoted frontmatter scalars and tolerates a missing block', () => {
    expect(parseSkillFrontmatter('---\nname: "quoted-name"\ndescription: \'A quiet skill.\'\n---\nbody')).toEqual({
      name: 'quoted-name',
      description: 'A quiet skill.',
    });
    expect(parseSkillFrontmatter('# No frontmatter\n')).toEqual({});
  });
});

describe('registration and shadowing', () => {
  it('registers all bundled skills with the host editor, idempotently', () => {
    const { editor, added, store } = mockSkillEditor();
    const first = registerBundledSkills(editor);
    expect(first.registered).toEqual(['interview', 'to-graph', 'handoff']);
    expect(first.shadowed).toEqual([]);
    expect(first.ungranted).toEqual([]);
    expect(added.map((skill) => skill.name)).toEqual(['interview', 'to-graph', 'handoff']);
    expect(store.get('interview')?.content).toContain('# Interview');
    expect(store.get('to-graph')?.description).toContain('guild-graph');
    expect(store.get('handoff')?.description).toContain('handoff note');

    // A second pass (e.g. a host transform re-run) must not duplicate: the
    // editor now lists the skills, so they read as already present.
    const second = registerBundledSkills(editor);
    expect(second.registered).toEqual([]);
    expect(second.shadowed).toEqual(['interview', 'to-graph', 'handoff']);
    expect(added).toHaveLength(3);
  });

  it('lets explicitly existing names shadow bundled skills', () => {
    const { editor, added } = mockSkillEditor();
    const result = registerBundledSkills(editor, { existingSkillNames: new Set(['handoff']) });
    expect(result.registered).toEqual(['interview', 'to-graph']);
    expect(result.shadowed).toEqual(['handoff']);
    expect(added.map((skill) => skill.name)).toEqual(['interview', 'to-graph']);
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
    expect(result.registered).toEqual(['interview', 'handoff']);
    expect(result.shadowed).toEqual(['to-graph']);
    expect(added.map((skill) => skill.name)).toEqual(['interview', 'handoff']);
    expect(store.get('user-copy')).toBe(mine);
  });

  it('registers only granted bundled skills and reports the rest as ungranted', () => {
    const { editor, added } = mockSkillEditor();
    const result = registerBundledSkills(editor, {
      grantedSkillNames: grantedSkillNames(
        resolveGuildhallConfig([
          { source: 'c.jsonc', text: '{ "skills": { "guildmaster": ["interview"] } }' },
        ]).config.skills,
        ['guildmaster', 'scout', 'construct', 'reviewer'],
      ),
    });
    expect(result.registered).toEqual(['interview']);
    expect(result.ungranted).toEqual(['to-graph', 'handoff']);
    expect(added.map((skill) => skill.name)).toEqual(['interview']);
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
      reviewer: [],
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
      'handoff',
      'interview',
      'tdd',
      'to-graph',
      'verify',
    ]);
    // Guildmaster and Cartographer off: no bundled skill stays granted.
    expect([...grantedSkillNames(grants, ['scout', 'construct', 'reviewer'])].sort()).toEqual([
      'tdd',
      'verify',
    ]);
    expect(skillsForAgent(grants, 'guildmaster')).toEqual(['interview', 'to-graph', 'handoff']);
    expect(skillsForAgent(grants, 'scout')).toEqual([]);
    expect(skillsForAgent(grants, 'nobody')).toEqual([]);
  });
});

describe('cold-start budget gate', () => {
  it('charges every bundled skill description (name + description), never zero', () => {
    const bundled = loadBundledSkills();
    const breakdown = skillTokenBreakdown(bundled);
    expect(Object.keys(breakdown).sort()).toEqual(['handoff', 'interview', 'to-graph']);
    for (const skill of bundled) {
      expect(breakdown[skill.name]).toBe(skillDescriptionTokens(skill));
      expect(breakdown[skill.name]).toBeGreaterThan(0);
    }
    expect(countSkillDescriptionTokens(bundled)).toBe(
      Object.values(breakdown).reduce((sum, n) => sum + n, 0),
    );
    expect(countSkillDescriptionTokens(bundled)).toBeGreaterThan(0);
  });

  it('adds the honest skill charge on top of the base counter and stays within 3,000 tokens', () => {
    const base = measureColdstart();
    const withSkills = measureColdstartWithSkills();
    expect(withSkills.skillsTotal).toBeGreaterThan(0);
    expect(withSkills.skillsTotal).toBe(countSkillDescriptionTokens(loadBundledSkills()));
    expect(withSkills.total).toBe(base.total + withSkills.skillsTotal);
    expect(withSkills.total).toBeGreaterThan(base.total);
    expect(withSkills.total).toBeLessThanOrEqual(COLDSTART_BUDGET_TOKENS);
    expect(withSkills.withinBudget).toBe(true);
    expect(Object.keys(withSkills.skills).sort()).toEqual(['handoff', 'interview', 'to-graph']);
  });

  it('does not charge bundled skills that shadowing or grants keep unregistered', () => {
    const base = measureColdstart();
    const shadowed = measureColdstartWithSkills({
      existingSkillNames: new Set(['interview', 'to-graph', 'handoff']),
    });
    expect(shadowed.skillsTotal).toBe(0);
    expect(shadowed.total).toBe(base.total);
    const ungranted = measureColdstartWithSkills({ grantedSkillNames: new Set(['interview']) });
    expect(Object.keys(ungranted.skills)).toEqual(['interview']);
    expect(ungranted.skillsTotal).toBe(
      skillDescriptionTokens(loadBundledSkills().find((skill) => skill.name === 'interview')!),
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
    expect(added.map((skill) => skill.name).sort()).toEqual(['handoff', 'interview', 'to-graph']);
    const disk = loadBundledSkills();
    for (const skill of disk) {
      expect(store.get(skill.name)?.description).toBe(skill.description);
      expect(store.get(skill.name)?.content).toBe(skill.content);
    }
  });

  it('shadows bundled skills with global and project user skills at setup', async () => {
    const home = tempDir('guildhall-skills-plugin-shadow-home-');
    userSkill(join(home, '.config', 'opencode', 'skills'), 'interview', 'interview');
    const { added } = await setupWithSkills({
      home,
      projectSkills: (root) => userSkill(join(root, '.opencode', 'skills'), 'handoff', 'handoff'),
    });
    expect(added.map((skill) => skill.name)).toEqual(['to-graph']);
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
    expect(added.map((skill) => skill.name).sort()).toEqual(['handoff', 'to-graph']);
    expect(store.get('mine')).toBe(mine);
  });

  it('honours grants and agent toggles at setup', async () => {
    const granted = await setupWithSkills({
      configText:
        '{ "integrations": { "sandbox": "off" }, "skills": { "guildmaster": ["interview"] } }',
    });
    expect(granted.added.map((skill) => skill.name)).toEqual(['interview']);

    const noGuildmaster = await setupWithSkills({
      configText: '{ "integrations": { "sandbox": "off" }, "agents": { "guildmaster": false } }',
    });
    expect(noGuildmaster.added).toEqual([]);
  });

  it('degrades without throwing when the host has no skill domain', async () => {
    const { added } = await setupWithSkills({ withSkillDomain: false });
    expect(added).toEqual([]);
  });
});
