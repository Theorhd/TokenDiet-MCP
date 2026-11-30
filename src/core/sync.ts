import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRoot, toPosix } from './paths.js';
import { walk, detectLanguage, shouldSkipFile } from './walker.js';
import { readFileSafe, computeContentHash, normalizeLang, ENV } from './utils.js';
import { parseFile, treeSitterManager } from '../parsers/index.js';
import { workerPool } from '../parsers/worker-pool.js';
import type { CacheManager } from './cache.js';

const SYNC_DEBOUNCE_MS = 2000;
const lastSyncByRoot = new Map<string, number>();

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

/** Full incremental project indexer stored in core/ so sync and refresh_index share it without circular imports */
export async function indexProjectFiles(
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
  lastSyncByRoot.set(projectRoot, Date.now());

  const elapsedMs = Date.now() - startTime;
  return { reindexed, removed, elapsedMs };
}

/**
 * Transparently keeps the SQLite cache fresh before queries.
 * - Mock caches (without upsertFile / deleteFile) are left untouched for unit tests.
 * - Unindexed real caches trigger a full initial indexProjectFiles().
 * - Indexed real caches run a fast git-status delta check (<5ms) with a 2s debounce.
 */
export async function ensureFreshIndex(
  root: string | undefined,
  cache: CacheManager,
  options: { force?: boolean } = {},
): Promise<boolean> {
  if (!cache || typeof (cache as any).upsertFile !== 'function' || typeof (cache as any).deleteFile !== 'function') {
    return Boolean(cache?.getIndexedAt?.());
  }

  const projectRoot = resolveRoot(root);
  const indexedAt = cache.getIndexedAt();

  if (!indexedAt) {
    await indexProjectFiles(projectRoot, cache);
    return true;
  }

  const now = Date.now();
  const lastSync = lastSyncByRoot.get(projectRoot) ?? 0;
  if (!options.force && now - lastSync < SYNC_DEBOUNCE_MS) {
    return true;
  }

  try {
    const out = execFileSync('git', ['-c', 'core.quotePath=false', 'status', '--porcelain'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 3000,
    });

    const lines = out.split('\n').filter(l => l.trim().length > 0);
    if (lines.length === 0) {
      lastSyncByRoot.set(projectRoot, now);
      return true;
    }

    const toReindex: Array<{ rel: string; abs: string; mtime: number; size: number; lang: string }> = [];
    const toDelete: string[] = [];

    for (const line of lines) {
      const code = line.slice(0, 2).trim();
      let rel = line.slice(3).trim();
      if (rel.includes(' -> ')) rel = rel.split(' -> ').pop()!.trim();
      if (rel.startsWith('"') && rel.endsWith('"')) {
        rel = rel.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
      rel = toPosix(rel);
      if (!rel || rel.endsWith('/') || shouldSkipFile(rel)) continue;

      const abs = join(projectRoot, rel);
      if (code === 'D' || !existsSync(abs)) {
        toDelete.push(rel);
        continue;
      }

      try {
        const st = statSync(abs);
        if (st.isDirectory()) continue;
        const floorMtime = Math.floor(st.mtimeMs);
        const lang = detectLanguage(rel);
        if (!cache.isFileUnchanged(rel, floorMtime, st.size, !ENV.disableTreeSitter)) {
          toReindex.push({ rel, abs, mtime: floorMtime, size: st.size, lang });
        }
      } catch {
        // Skip unreadable
      }
    }

    if (toReindex.length > 0 || toDelete.length > 0) {
      if (toReindex.length > 0 && !ENV.disableTreeSitter) {
        try {
          await treeSitterManager.init();
          await treeSitterManager.ensureLanguagesForFiles(toReindex.map(f => f.abs));
        } catch {}
      }

      cache.withTransaction(() => {
        for (const rel of toDelete) {
          cache.deleteFile(rel);
        }
        for (const item of toReindex) {
          const content = readFileSafe(item.abs);
          if (content === null) continue;
          const parsed = parseFile(item.abs, content);
          cache.upsertFile(
            item.rel,
            item.mtime,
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
              contentHash: computeContentHash(content),
              reExports: parsed.reExports,
              calls: parsed.calls,
            },
          );
        }
      });
      cache.setIndexed();
    }

    lastSyncByRoot.set(projectRoot, now);
    return true;
  } catch {
    if (now - lastSync > 30_000) {
      await indexProjectFiles(projectRoot, cache);
    }
    return true;
  }
}
