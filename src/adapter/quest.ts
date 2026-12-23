/**
 * Quest cue wiring: the session prompt hook rewrites a cued prompt into the
 * quest instructions and remembers the session so guild_report can refuse
 * non-allowlisted done commands for the rest of the run (docs/spec.md section 8).
 */
import type { Plugin } from '@opencode/plugin';
import { detectQuestCue } from '../core/cue.ts';
import { COMMAND_HELP } from '../core/help.ts';
import { questPrompt } from '../core/quest.ts';
import type { Injector } from './inject.ts';

/**
 * Hard bound for the quest-session set: sessions are few in a host process,
 * so 32 concurrent marks is generous. `mark` evicts the oldest mark past
 * the cap, so the set is finite even when no eviction point ever fires
 * (a cued session that never seeds a run and is never deleted).
 */
export const MAX_QUEST_SESSIONS = 32;

/** Sessions that started a quest in this host process. */
export class QuestSessions {
  readonly #quest = new Set<string>();
  readonly #maxSessions: number;

  constructor(maxSessions: number = MAX_QUEST_SESSIONS) {
    this.#maxSessions = maxSessions > 0 ? Math.floor(maxSessions) : MAX_QUEST_SESSIONS;
  }

  /**
   * Mark a session (the prompt/command hooks call this on every cue, so a
   * released session that cues again re-marks here). Re-marking refreshes
   * the session's position: the cap evicts the least recently marked.
   *
   * Cap-pressure note: evicting a mark whose run has not seeded yet loses
   * quest seeding for that session's first graph call — the one bounded
   * degradation, accepted so the set stays finite. Once a run has seeded,
   * the ledger's own `quest` flag carries the done-command refusal
   * (tools.ts reads mark OR ledger flag), so later eviction changes nothing.
   */
  mark(sessionID: string): void {
    this.#quest.delete(sessionID);
    this.#quest.add(sessionID);
    while (this.#quest.size > this.#maxSessions) {
      const oldest = this.#quest.keys().next().value;
      if (oldest === undefined) break;
      this.#quest.delete(oldest);
    }
  }

  /**
   * Drop one session's mark. The only wired caller is plugin.ts's
   * `session.deleted` subscription: a deleted session can never cue,
   * seed, dispatch or report again, so no refusal decision can read its
   * mark. No completed-tool-call path releases a mark (a finished OLD run
   * must not drop a fresh pre-seed mark); the cap bounds the rest.
   */
  release(sessionID: string): void {
    this.#quest.delete(sessionID);
  }

  /** Drop every mark (host/process teardown paths have no per-session signal). */
  clear(): void {
    this.#quest.clear();
  }

  get size(): number {
    return this.#quest.size;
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
  /**
   * The gated injection path (launch hook 2, issue #11) for the explicit
   * /quest command's prompt; the cue hook rewrites in place and needs none.
   */
  inject?: Injector;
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

/**
 * Register the explicit `/quest` command (docs/spec.md section 8). The
 * prompt hook covers typed cues; this command covers the slash form. When
 * the hook already expanded the prompt, the session is marked and no
 * second prompt is injected.
 */
export function installQuestCommand(
  context: Pick<Plugin.Context, 'command' | 'session'>,
  options: QuestHookOptions,
) {
  return context.command.transform((editor) => {
    const questHelp = COMMAND_HELP.find((entry) => entry.name === 'quest');
    if (!questHelp) throw new Error('COMMAND_HELP has no entry for quest');
    editor.add({
      name: questHelp.name,
      description: questHelp.purpose,
      execute: async (invocation) => {
        options.sessions.mark(invocation.sessionID);
        const request = invocation.prompt.text;
        if (request.startsWith('Quest (cue ')) return;
        const text = questPrompt(request, {
          planPath: options.planPath,
          ...(options.cue ? { cue: options.cue } : {}),
        });
        if (options.inject) {
          await options.inject(invocation.sessionID, text, invocation.delivery, 'wait');
        } else {
          await context.session.prompt({ sessionID: invocation.sessionID, text, delivery: invocation.delivery });
        }
      },
    });
  });
}
