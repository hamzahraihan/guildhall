/**
 * Built-in presets shipped with Guildhall (plain data, no host imports).
 *
 * `default` is auto-active: when neither the `preset` selector in
 * guildhall.jsonc nor a programmatic override names a preset, resolution
 * activates it, so a fresh install starts with working free-model chains for
 * every guild agent plus caps. An explicit selector always wins.
 *
 * A user-defined preset of the same name replaces the built-in entry
 * wholesale (preset names do not deep-merge), so `"default": {}` in a config
 * file neutralizes it, and any other `default` body fully replaces it.
 *
 * The chains below mirror the `custom-free` preset in guildhall.example.jsonc
 * (itself adapted from oh-my-opencode-slim's omo-free preset): the head entry
 * carries the job variant as `{id, variant}` only on the verified head model,
 * every fallback is written as a bare string (resolution gives it the head's
 * variant by inheritance), and cartographer (no slim equivalent) is omitted.
 * Keep this in sync with that example by choice, not by reference: this module
 * must stay importable from `core/`.
 */
export type BuiltInPresetBody = Readonly<Record<string, unknown>>;

export const BUILT_IN_PRESETS: Readonly<Record<string, BuiltInPresetBody>> = {
  default: {
    description: 'Free-model fallback chains for every guild agent, plus caps (the shipped default).',
    // Slim fallback.maxRetries: 6 -> Guildhall caps.maxAttempts: 6.
    caps: { maxAttempts: 6 },
    agents: {
      guildmaster: {
        model: [
          { id: 'opencode/muse-ember-1.1-free', variant: 'high' },
          'sandbase/deepseek/deepseek-v4.1-flash:free',
          '100millionseek/deepseek-v4.1-flash-free',
          'opencode/deepseek-v4.1-flash-free',
          'opencode/mimo-v2.6-flash-free',
          'agnes/agnes-3.0-flash',
          'opencode/seaglass-alpha',
        ],
      },
      arbiter: {
        model: [
          { id: 'opencode/muse-ember-1.1-free', variant: 'high' },
          'sandbase/deepseek/deepseek-v4.1-flash:free',
          '100millionseek/deepseek-v4.1-flash-free',
          'opencode/mimo-v2.6-flash-free',
          'opencode/hy4-flash-free',
          'agnes/agnes-3.0-flash',
          'opencode/seaglass-alpha',
        ],
      },
      scout: {
        model: [
          { id: 'opencode/muse-ember-1.1-free', variant: 'low' },
          'opencode/deepseek-v4.1-flash-free',
          'sandbase/deepseek/deepseek-v4.1-flash:free',
          'opencode/hy4-flash-free',
          '100millionseek/deepseek-v4.1-flash-free',
          'opencode/mimo-v2.6-flash-free',
          'agnes/agnes-3.0-flash',
          'opencode/seaglass-alpha',
        ],
      },
      artificer: {
        model: [
          { id: 'opencode/muse-ember-1.1-free', variant: 'medium' },
          'opencode/mimo-v2.6-flash-free',
          'opencode/hy4-flash-free',
          'opencode/deepseek-v4.1-flash-free',
          'sandbase/deepseek/deepseek-v4.1-flash:free',
          '100millionseek/deepseek-v4.1-flash-free',
          'agnes/agnes-3.0-flash',
          'opencode/seaglass-alpha',
        ],
      },
      construct: {
        model: [
          { id: 'opencode/muse-ember-1.1-free', variant: 'high' },
          '100millionseek/deepseek-v4.1-flash-free',
          'opencode/mimo-v2.6-flash-free',
          'opencode/hy4-flash-free',
          'sandbase/deepseek/deepseek-v4.1-flash:free',
          'agnes/agnes-3.0-flash',
          'opencode/seaglass-alpha',
        ],
      },
      chronicler: {
        model: [
          { id: 'opencode/muse-ember-1.1-free', variant: 'low' },
          'opencode/deepseek-v4.1-flash-free',
          'sandbase/deepseek/deepseek-v4.1-flash:free',
          'agnes/agnes-3.0-flash',
          'opencode/seaglass-alpha',
          'opencode/nemotron-3.5-super-vl-free',
          'kilo/nvidia/nemotron-3.5-super-vl:free',
        ],
      },
    },
  },
};
