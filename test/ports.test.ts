/**
 * Null-sandbox argv spawning (issue #8): commands run as explicit argv
 * vectors, never concatenated shell strings — metacharacters refuse the run
 * before anything spawns.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scrubEnv } from '../src/core/done-policy.ts';
import { nullSandbox } from '../src/core/ports.ts';

describe('nullSandbox argv spawning', () => {
  it('passes arguments as discrete argv entries', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-ports-'));
    writeFileSync(join(root, 'check.mjs'), "process.stdout.write(process.argv.slice(2).join('|'));\n");
    const outputPath = join(root, 'out.log');
    const run = await nullSandbox().run('node check.mjs a b', {
      cwd: root,
      outputPath,
      timeoutMs: 30_000,
      env: scrubEnv(process.env),
    });
    expect(run.exitCode).toBe(0);
    expect(readFileSync(outputPath, 'utf8')).toContain('a|b');
  }, 30_000);

  it('refuses shell metacharacters without spawning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'guildhall-ports-'));
    writeFileSync(join(root, 'check.mjs'), "process.stdout.write('ran');\n");
    const outputPath = join(root, 'out.log');
    const run = await nullSandbox().run('node check.mjs a; echo pwned', {
      cwd: root,
      outputPath,
      timeoutMs: 30_000,
      env: scrubEnv(process.env),
    });
    expect(run.exitCode).toBe(1);
    const output = readFileSync(outputPath, 'utf8');
    expect(output).toContain('refused');
    expect(output).not.toContain('ran');
  }, 30_000);
});
