/**
 * Core boundary: src/core/ is host-independent. It must never import from
 * @opencode/; host wiring lives only in src/adapter/.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const coreDir = fileURLToPath(new URL('../src/core', import.meta.url));

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('core boundary', () => {
  const files = collectTsFiles(coreDir);

  it('finds TypeScript files under src/core', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it('src/core imports nothing from @opencode/', () => {
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source, relative(coreDir, file)).not.toMatch(/(?:from|import\()\s*['"]@opencode\//);
    }
  });
});
