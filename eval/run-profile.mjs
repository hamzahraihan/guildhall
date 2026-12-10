// Gauntlet profile runner for the guildhall suite (issue #14).
//
// A Gauntlet profile is one shell command, but a Guildhall trial needs two
// files in the checkout before OpenCode starts: an opencode.jsonc loading
// this plugin from the checkout itself (the task repo IS guildhall), and the
// .opencode/guildhall.jsonc variant under test. This script writes both,
// then invokes OpenCode with the stock guildmaster agent on a free model,
// exactly like the manual live demos.
//
// Usage: bun eval/run-profile.mjs <retry1|retry2> <prompt-file>
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [variant, promptFile] = process.argv.slice(2);
if (variant !== 'retry1' && variant !== 'retry2') {
  console.error('run-profile: first argument must be retry1 or retry2');
  process.exit(2);
}
if (!promptFile) {
  console.error('run-profile: second argument must be the Gauntlet prompt file');
  process.exit(2);
}

const root = process.cwd();
writeFileSync(
  join(root, 'opencode.jsonc'),
  `${JSON.stringify({ plugins: [{ package: root, options: {} }] }, null, 2)}\n`,
  'utf8',
);
mkdirSync(join(root, '.opencode'), { recursive: true });
copyFileSync(join(root, 'eval', `config-${variant}.jsonc`), join(root, '.opencode', 'guildhall.jsonc'));

// shell:true with explicit quoting: on Windows the npm-global `opencode`
// is a .cmd shim, which child_process cannot spawn directly (ENOENT/EINVAL
// without a shell). All arguments are fixed or Gauntlet-supplied paths.
function quote(arg) {
  return `"${String(arg).replace(/"/g, '\\"')}"`;
}
const command = [
  'opencode',
  'run',
  '--standalone',
  '--archived',
  '--agent',
  'guildmaster',
  '--model',
  'opencode/muse-ember-1.1-free',
  '--auto',
  '--file',
  promptFile,
  'Complete the task in the attached file. Work in the current repository.',
]
  .map(quote)
  .join(' ');
const result = spawnSync(command, { shell: true, stdio: 'inherit' });
process.exit(result.status ?? 1);
