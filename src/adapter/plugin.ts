/**
 * Guildhall plugin entry for OpenCode v2.
 * See docs/m0-contract.md for the verified host contract. This is the thin
 * adapter: domain logic lives in src/core, tool bodies in ./tools.ts.
 */
import { join } from 'node:path';
import { Plugin } from '@opencode/plugin';
import { createGuildTools } from './tools.ts';
import { QuestSessions, installQuestHook } from './quest.ts';
import { GUILD_AGENTS } from './agents.ts';

/** Minimum host version verified in docs/m0-contract.md. */
export const MINIMUM_HOST_VERSION = '2.4.3';

/**
 * Refuse an older host with a clear message. An unparseable version string
 * is refused too: we cannot prove the contract the adapter relies on.
 */
export function assertHostVersion(version: string): void {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) {
    throw new Error(
      `Guildhall requires OpenCode >= ${MINIMUM_HOST_VERSION}, but the host reported an unparseable version "${version}".`,
    );
  }
  const got = [Number(match[1]), Number(match[2]), Number(match[3])];
  const want = MINIMUM_HOST_VERSION.split('.').map(Number);
  const older = got[0]! < want[0]! || (got[0] === want[0] && (got[1]! < want[1]! || (got[1] === want[1] && got[2]! < want[2]!)));
  if (older) {
    throw new Error(`Guildhall requires OpenCode >= ${MINIMUM_HOST_VERSION}, but the host is ${version}. Please upgrade OpenCode.`);
  }
}

/** Options read from the plugin's entry in opencode.json (PluginOptions is free-form). */
export interface GuildhallOptions {
  /** Active run id under `.guild/runs/`. Defaults to "current". */
  runId?: string;
  /** Plan file for the run. Defaults to `.guild/plans/<runId>.md`. */
  planPath?: string;
  /** Sandbox capability flag from the ports (docs/spec.md section 15). */
  sandboxed?: boolean;
  /** Quest runs refuse non-allowlisted done commands. */
  quest?: boolean;
  /** Cue word that starts a quest (default "quest"). */
  cue?: string;
  /** True when each node gets an isolated workspace. */
  isolated?: boolean;
}

export default Plugin.define({
  id: 'guildhall',
  async setup(context) {
    assertHostVersion(context.app.version);
    const options = context.options as GuildhallOptions;
    const workspaceRoot = context.location.directory;
    const runId = options.runId ?? 'current';
    const planPath = options.planPath ?? join(workspaceRoot, '.guild', 'plans', `${runId}.md`);
    const questSessions = new QuestSessions();
    const tools = createGuildTools({
      workspaceRoot,
      runId,
      runDir: join(workspaceRoot, '.guild', 'runs', runId),
      planPath,
      sandboxed: options.sandboxed ?? false,
      quest: (sessionID) => (options.quest ?? false) || questSessions.isQuest(sessionID),
      isolated: options.isolated ?? false,
      env: process.env,
    });
    context.tool.transform((editor) => {
      for (const tool of tools) {
        // Our structural GuildTool mirrors Tool.Info; the host's generic
        // ValueSchema is satisfied by the plain JSON Schema inputs.
        editor.add(tool as Parameters<typeof editor.add>[0]);
      }
    });
    // The agent editor's update() creates the agent when the id is absent
    // (docs/build/plugins/server), so the three default agents register
    // with the plugin instead of needing an opencode.json agents map.
    await context.agent.transform((editor) => {
      for (const [id, config] of Object.entries(GUILD_AGENTS)) {
        editor.update(id, (agent) => {
          agent.description = config.description;
          agent.mode = config.mode;
          agent.system = config.system;
          agent.hidden = false;
          if (config.permissions) {
            agent.permissions = config.permissions.map((permission) => ({ ...permission }));
          }
        });
      }
    });
    await installQuestHook(context, {
      sessions: questSessions,
      planPath,
      ...(options.cue ? { cue: options.cue } : {}),
    });
  },
});
