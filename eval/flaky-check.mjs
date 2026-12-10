// Gauntlet fixture (issue #14): the server-side done gate fails the FIRST
// time it runs and passes afterwards, so a run's outcome depends on the
// configured maxAttempts. The marker is written by the gate itself (never by
// the worker) into the node worktree root; the plan declares it in `writes`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const marker = join(process.cwd(), '.flaky');
const alphaPath = join(process.cwd(), 'alpha.txt');

if (!existsSync(marker)) {
  writeFileSync(marker, 'seen\n', 'utf8');
  console.error('flaky-check: first invocation, failing by design');
  process.exit(1);
}

let content = '';
try {
  content = readFileSync(alphaPath, 'utf8');
} catch {
  console.error('flaky-check: alpha.txt is missing');
  process.exit(1);
}
if (content.trim() !== 'ALPHA') {
  console.error(`flaky-check: alpha.txt content is ${JSON.stringify(content)}, expected ALPHA`);
  process.exit(1);
}
console.log('flaky-check: passed');
