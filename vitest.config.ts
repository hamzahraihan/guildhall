import { defineConfig } from 'vitest/config';

// Gauntlet trial checkouts under .gauntlet/cache contain copies of this
// suite; they are evaluation fixtures, not this repo's tests.
export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/.gauntlet/**'],
  },
});
