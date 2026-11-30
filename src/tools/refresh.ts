import { indexProjectFiles } from '../core/sync.js';
import type { CacheManager } from '../core/cache.js';

export async function refreshIndex(
  root: string | undefined,
  cache: CacheManager,
): Promise<{ reindexed: number; removed: number; elapsedMs: number }> {
  return indexProjectFiles(root, cache);
}
