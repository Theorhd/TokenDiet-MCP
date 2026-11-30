import { defineConfig } from 'vitest/config';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Isolate ALL Vitest runs from the user's real ~/Library/Caches/tokendiet SQLite database!
const isolatedCacheDir =
  process.env.TOKENDIET_CACHE_DIR ||
  join(tmpdir(), `tokendiet-vitest-cache-${process.pid}`);
process.env.TOKENDIET_CACHE_DIR = isolatedCacheDir;

export default defineConfig({
  test: {
    env: {
      TOKENDIET_CACHE_DIR: isolatedCacheDir,
    },
    globalSetup: ['./test/global-setup.ts'],
  },
});
