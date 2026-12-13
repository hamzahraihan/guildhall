import { defineConfig } from 'vitest/config';

// Gauntlet trial checkouts under .gauntlet/cache and guildhall node
// worktrees under .guild/worktrees/<run>/<node> contain copies of this
// suite; the former are evaluation fixtures and the latter are per-node
// branches of this repo, not part of the root suite.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/.gauntlet/**', '**/.guild/worktrees/**'],
  },
});
