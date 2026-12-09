/**
 * Cue detection for quest mode. See docs/spec.md section 8.
 * The cue only counts as the first word of the prompt; `/quest` is explicit.
 */

export function detectQuestCue(prompt: string, cue = 'quest'): boolean {
  const text = prompt.trimStart();
  if (text.startsWith('/quest')) return true;
  if (!text.toLowerCase().startsWith(cue.toLowerCase())) return false;
  const rest = text.slice(cue.length);
  return rest === '' || /^\s/.test(rest);
}
