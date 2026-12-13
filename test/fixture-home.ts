/**
 * Test isolation (harness-level): point the process home at a fresh empty
 * temp directory so the developer's live global config
 * (`~/.config/opencode/guildhall.jsonc`, e.g. an active `omo-free` preset)
 * cannot leak into plugin-setup tests.
 *
 * Production code discovers the global config via `os.homedir()` unless a
 * `homeDir` option is passed; several suites exercise that default path
 * with only a temp project config, so a live global file merged under the
 * project file changed heads/caps/skills and failed assertions. Importing
 * this module first in such a suite sets `USERPROFILE` (Windows
 * `os.homedir()`) and `HOME` (POSIX) to an empty dir before any test runs.
 * Tests that pass an explicit `homeDir` are unaffected. This changes test
 * harness environment only — production live-config loading is untouched.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixtureHome = mkdtempSync(join(tmpdir(), 'guildhall-test-home-'));
process.env['USERPROFILE'] = fixtureHome;
process.env['HOME'] = fixtureHome;

export {};
