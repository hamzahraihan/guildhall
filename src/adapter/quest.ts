/**
 * Quest cue wiring: the session prompt hook rewrites a cued prompt into the
 * quest instructions and remembers the session so guild_report can refuse
 * non-allowlisted done commands for the rest of the run (docs/spec.md section 8).
 */
import type { Plugin } from '@opencode/plugin';
import { detectQuestCue } from '../core/cue.ts';
import { questPrompt } from '../core/quest.ts';

/** Sessions that started a quest in this host process. */
export class QuestSessions {
  readonly #quest = new Set<string>();

  mark(sessionID: string): void {
    this.#quest.add(sessionID);
  }

  isQuest(sessionID: string | undefined): boolean {
    return sessionID !== undefined && this.#quest.has(sessionID);
  }
}

export interface QuestHookOptions {
  sessions: QuestSessions;
  /** Plan file the quest writes. */
  planPath: string;
  /** Configured cue word. */
  cue?: string;
}

/** Install the prompt hook that expands the quest cue. Returns its registration. */
export function installQuestHook(context: Pick<Plugin.Context, 'session'>, options: QuestHookOptions) {
  return context.session.hook('prompt', (input) => {
    if (!detectQuestCue(input.prompt.text, options.cue)) return;
    options.sessions.mark(input.sessionID);
    input.prompt.text = questPrompt(input.prompt.text, {
      planPath: options.planPath,
      ...(options.cue ? { cue: options.cue } : {}),
    });
  });
}
