// Gauntlet success command (issue #14): evaluates the Guildhall run offline
// from its summary.json (written by the adapter when the run finishes).
// Exits 0 only when node `a` of the `eval` run is done.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const summaryPath = join(process.cwd(), '.guild', 'runs', 'eval', 'summary.json');
if (!existsSync(summaryPath)) {
  console.error(`check-summary: missing ${summaryPath} (no finished eval run)`);
  process.exit(1);
}
const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
console.log(JSON.stringify(summary));
const node = summary.nodes?.a;
if (!node || node.state !== 'done') {
  console.error(`check-summary: node a state=${node?.state ?? 'missing'} attempts=${node?.attempts ?? '?'}`);
  process.exit(1);
}
console.log(`check-summary: node a done attempts=${node.attempts}`);
