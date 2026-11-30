import { mkdirSync, rmSync } from 'node:fs';

export function setup(): void {
  const dir = process.env.TOKENDIET_CACHE_DIR;
  if (dir) {
    mkdirSync(dir, { recursive: true });
  }
}

export function teardown(): void {
  const dir = process.env.TOKENDIET_CACHE_DIR;
  if (dir && dir.includes('tokendiet-vitest-cache-')) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on exit
    }
  }
}
