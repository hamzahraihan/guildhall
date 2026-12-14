/**
 * Prose eval hermetic test (backlog #7, part C): spawn
 * eval/check-prose.mjs against temp fixture run dirs. Structural
 * invariants only — deterministic, offline, no model calls.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../eval/check-prose.mjs', import.meta.url));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureRun(report: string | undefined): string {
  const root = mkdtempSync(join(tmpdir(), 'guild-prose-'));
  dirs.push(root);
  const runDir = join(root, 'run');
  mkdirSync(join(runDir, 'nodes', 'a'), { recursive: true });
  writeFileSync(
    join(runDir, 'summary.json'),
    `${JSON.stringify({ runId: 'run', nodes: { a: { state: 'done', attempts: 1, tokens: 10 } } }, null, 2)}\n`,
    'utf8',
  );
  if (report !== undefined) {
    writeFileSync(join(runDir, 'nodes', 'a', 'report.md'), report, 'utf8');
  }
  return runDir;
}

function check(runDir: string) {
  return spawnSync(process.execPath, [SCRIPT, runDir], { encoding: 'utf8' });
}

const GOOD =
  'Built alpha.txt with ALPHA. Verified with `npm run eval-check`: done command exited 0; ' +
  'evidence: nodes/a/done.log. Nothing else changed.\n';

describe('eval/check-prose.mjs', () => {
  it('passes a well-formed report that names its evidence', () => {
    const result = check(fixtureRun(GOOD));
    expect(result.status, result.stderr).toBe(0);
  });

  it('fails when the settled node has no report.md', () => {
    const result = check(fixtureRun(undefined));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('report.md');
  });

  it('fails on placeholder markers', () => {
    const result = check(fixtureRun(`${GOOD}\nTODO: fill this in.\n`));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('placeholder');
  });

  it('fails when the report names no evidence', () => {
    const result = check(fixtureRun('Built the thing and it works great. All done here.\n'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('evidence');
  });
});
