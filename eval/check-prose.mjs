// Gauntlet success command (backlog #7, prose eval): structural invariants
// only, checked deterministically and offline from a finished run's files.
// No model calls, no network, no rubric scoring (see docs/spec.md section 5).
//
// Usage: node eval/check-prose.mjs [run-dir]
//   run-dir defaults to `.guild/runs/eval` under the working directory —
//   the same convention as eval/check-summary.mjs, which reads that run's
//   summary.json. The optional argument exists for hermetic tests and for
//   checking any other run directory.
//
// Per-node reports live at <run-dir>/nodes/<nodeId>/report.md (written by
// the adapter on every worker report). When summary.json is present, every
// node it lists with state "done" must have a report.md (done nodes are
// the ones that reported; skipped/cancelled nodes never wrote one). When
// summary.json is absent, every nodes/<id>/report.md found on disk is
// checked instead. Each checked report must:
//   - exist and be non-empty,
//   - be at most 64 KiB (a generous cap: real reports are a few sentences),
//   - contain no placeholder markers (TODO, TBD, lorem ipsum, <placeholder>),
//   - name its evidence: the node's done command (recovered from
//     events.jsonl when present), an evidence/log path reference, an
//     `evidence:` line, a known runner invocation, or an exit code.
// Exits 1 with one printed reason per violation; 0 when all pass.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const MAX_REPORT_BYTES = 64 * 1024;
const PLACEHOLDERS = [
  { pattern: /\bTODO\b/i, label: 'TODO' },
  { pattern: /\bTBD\b/i, label: 'TBD' },
  { pattern: /lorem\s+ipsum/i, label: 'lorem ipsum' },
  { pattern: /<placeholder>/i, label: '<placeholder>' },
];

const runDir = process.argv[2] ? resolve(process.argv[2]) : join(process.cwd(), '.guild', 'runs', 'eval');
const failures = [];

function doneCommandsByNode() {
  const commands = new Map();
  const eventsPath = join(runDir, 'events.jsonl');
  if (!existsSync(eventsPath)) return commands;
  for (const line of readFileSync(eventsPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const spec = event?.payload?.spec;
    if ((event?.type === 'node_added' || event?.type === 'node_amended') && spec?.id && spec?.done) {
      commands.set(spec.id, spec.done);
    }
  }
  return commands;
}

function namesEvidence(text, doneCommand) {
  if (doneCommand && text.includes(doneCommand)) return true;
  if (/evidence\s*:/i.test(text)) return true;
  if (/\bexit(?:ed)?\b[^.\n]*\b-?\d+\b/i.test(text)) return true;
  if (/\S+\.(?:log|jsonl)\b/.test(text)) return true;
  if (/\b(?:npm|pnpm|yarn|bun)\s+run\s+\S+/.test(text)) return true;
  if (/\b(?:tsc|eslint|vitest|jest|pytest|py\.test)\b/.test(text)) return true;
  if (/\bgo\s+test\b/.test(text) || /\bcargo\s+test\b/.test(text)) return true;
  return false;
}

function nodesToCheck() {
  const summaryPath = join(runDir, 'summary.json');
  if (existsSync(summaryPath)) {
    let summary;
    try {
      summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    } catch (error) {
      failures.push(`summary.json is not valid JSON: ${error.message}`);
      return [];
    }
    return Object.entries(summary.nodes ?? {})
      .filter(([, node]) => node?.state === 'done')
      .map(([id]) => id)
      .sort();
  }
  const nodesDir = join(runDir, 'nodes');
  if (!existsSync(nodesDir)) return [];
  return readdirSync(nodesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(nodesDir, entry.name, 'report.md')))
    .map((entry) => entry.name)
    .sort();
}

const nodeIds = nodesToCheck();
if (nodeIds.length === 0 && failures.length === 0) {
  failures.push(`no done nodes with reports found under ${runDir} (no summary.json done entries and no nodes/*/report.md)`);
}

const doneCommands = doneCommandsByNode();
for (const nodeId of nodeIds) {
  const reportPath = join(runDir, 'nodes', nodeId, 'report.md');
  if (!existsSync(reportPath)) {
    failures.push(`node ${nodeId}: missing report.md at ${reportPath}`);
    continue;
  }
  const bytes = statSync(reportPath).size;
  if (bytes > MAX_REPORT_BYTES) {
    failures.push(`node ${nodeId}: report.md is ${bytes} bytes, over the ${MAX_REPORT_BYTES}-byte cap`);
  }
  const text = readFileSync(reportPath, 'utf8');
  if (text.trim() === '') {
    failures.push(`node ${nodeId}: report.md is empty`);
    continue;
  }
  for (const { pattern, label } of PLACEHOLDERS) {
    if (pattern.test(text)) {
      failures.push(`node ${nodeId}: report.md contains placeholder marker ${label}`);
    }
  }
  if (!namesEvidence(text, doneCommands.get(nodeId))) {
    failures.push(
      `node ${nodeId}: report.md names no evidence (expected the done command, an evidence/log path, or an exit code)`,
    );
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`check-prose: ${failure}`);
  process.exit(1);
}
console.log(`check-prose: ${nodeIds.length} report(s) passed structural invariants under ${runDir}`);
