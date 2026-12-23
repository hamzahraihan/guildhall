/**
 * Package manifest (issue #22): the published package must point back at the
 * GitHub repo and ship the schema next to dist, so consumers can find the
 * source, file bugs and validate their config. Reads package.json only.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface Manifest {
  readonly files?: readonly string[];
  readonly repository?: { readonly type?: string; readonly url?: string };
  readonly homepage?: string;
  readonly bugs?: { readonly url?: string };
  readonly publishConfig?: { readonly access?: string; readonly provenance?: boolean };
}

const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
) as Manifest;

const repo = 'github.com/hamzahraihan/guildhall';

describe('package manifest', () => {
  it('ships the built output, schema and docs', () => {
    for (const entry of ['dist', 'guildhall.schema.json', 'README.md', 'LICENSE']) {
      expect(manifest.files, entry).toContain(entry);
    }
  });

  it('points repository, homepage and bugs at the GitHub repo', () => {
    expect(manifest.repository?.type).toBe('git');
    expect(manifest.repository?.url).toContain(repo);
    expect(manifest.homepage).toContain(repo);
    expect(manifest.bugs?.url).toContain(`${repo}/issues`);
  });

  it('publishes publicly with provenance', () => {
    expect(manifest.publishConfig).toEqual({ access: 'public', provenance: true });
  });
});
