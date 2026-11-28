import { statSync } from 'node:fs';
import { resolveRoot } from '../core/paths.js';
import { walk } from '../core/walker.js';
import { workerPool } from '../parsers/worker-pool.js';
import { ENV, normalizeLang } from '../core/utils.js';
import { markRootSynced } from '../core/sync.js';
import type { CacheManager } from '../core/cache.js';

interface PendingIndexItem {
  relative: string;
  fullPath: string;
  floorMtime: number;
  size: number;
  lang: string;
}

const TREE_SITTER_LANGS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'cs', 'rb', 'php',
  'c', 'cpp', 'swift', 'kt', 'dart', 'zig', 'scala', 'ex',
]);

export async function refreshIndex(
  root: string | undefined,
  cache: CacheManager,
): Promise<{ reindexed: number; removed: number; elapsedMs: number }> {
  const projectRoot = resolveRoot(root);
  const startTime = Date.now();

  const result = walk(projectRoot, { maxDepth: 8, includeTests: true });
  const validPaths = new Set<string>();
  const pendingItems: PendingIndexItem[] = [];
  const treeSitterEnabled = !ENV.disableTreeSitter;

  for (const entry of result.entries) {
    if (entry.isDir) continue;
    validPaths.add(entry.relative);

    // Reuse mtimeMs captured during walk() — avoids duplicate statSync syscalls!
    let mtimeMs = entry.mtimeMs;
    if (!mtimeMs) {
      try {
        mtimeMs = statSync(entry.path).mtimeMs;
      } catch {
        mtimeMs = Date.now();
      }
    }
    const floorMtime = Math.floor(mtimeMs);
    const canonicalLang = normalizeLang(entry.lang);
    const requireFull = treeSitterEnabled && TREE_SITTER_LANGS.has(canonicalLang);

    if (cache.isFileUnchanged(entry.relative, floorMtime, entry.size, requireFull)) {
      continue;
    }

    pendingItems.push({
      relative: entry.relative,
      fullPath: entry.path,
      floorMtime,
      size: entry.size,
      lang: canonicalLang,
    });
  }

  // Pass ONLY file paths so workers read directly from disk in parallel (no full-repo RAM copy or IPC clone!)
  const parseResults = await workerPool.parseFiles(pendingItems.map(item => item.fullPath));
  const parseResultMap = new Map(parseResults.map(r => [r.filePath, r]));

  let reindexed = 0;
  cache.withTransaction(() => {
    for (const item of pendingItems) {
      const res = parseResultMap.get(item.fullPath);
      if (!res) continue;
      const parsed = res.parsed;

      cache.upsertFile(
        item.relative,
        item.floorMtime,
        item.size,
        item.lang,
        parsed.tier ?? 'regex',
        parsed.lines,
        parsed.bytes,
        parsed.precision,
        parsed.symbols,
        parsed.imports,
        parsed.purpose,
        {
          contentHash: res.contentHash,
          reExports: parsed.reExports,
          calls: parsed.calls,
        },
      );
      reindexed++;
    }
  });

  const removed = cache.removeStaleFiles(validPaths);
  cache.setIndexed();
  markRootSynced(projectRoot);

  const elapsedMs = Date.now() - startTime;
  return { reindexed, removed, elapsedMs };
}
