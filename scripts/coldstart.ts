/**
 * Cold-start token report. With no arguments it prints the static plugin
 * breakdown and exits non-zero when over budget. With file arguments it
 * tokenizes each file (same fixed tokenizer) and prints one count per file —
 * used for the live with/without-plugin config-dump delta in
 * docs/m0-contract.md.
 *
 * Usage: bun scripts/coldstart.ts [file ...]
 */
import { readFileSync } from 'node:fs';
import { countTokens } from 'gpt-tokenizer';
import { COLDSTART_BUDGET_TOKENS, TOKENIZER_ID, measureColdstart } from '../src/adapter/coldstart.ts';

const files = process.argv.slice(2);
if (files.length > 0) {
  for (const file of files) {
    console.log(`${countTokens(readFileSync(file, 'utf8'))}\t${file}`);
  }
} else {
  const breakdown = await measureColdstart();
  console.log(`tokenizer: ${TOKENIZER_ID}`);
  for (const [id, tokens] of Object.entries(breakdown.agents)) console.log(`agent ${id}: ${tokens}`);
  for (const [name, tokens] of Object.entries(breakdown.tools)) console.log(`tool ${name}: ${tokens}`);
  console.log(`skills: ${breakdown.skills}`);
  console.log(`total delta: ${breakdown.total} / ${COLDSTART_BUDGET_TOKENS} tokens`);
  if (breakdown.total > COLDSTART_BUDGET_TOKENS) {
    console.error('OVER BUDGET');
    process.exit(1);
  }
}
