import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRoot, toPosix } from './paths.js';
import { detectLanguage, shouldSkipFile } from './walker.js';
import { readFileSafe, computeContentHash, ENV } from './utils.js';
import { parseFile, treeSitterManager } from '../parsers/index.js';
import { refreshIndex } from '../tools/refresh.js';
import type { CacheManager } from './cache.js';

const SYNC_DEBOUNCE_MS = 2000;
const lastSyncByRoot = new Map<string, number>();

/** Reset debounce state (useful for tests or explicit refresh_index) */
export function markRootSynced(root: string): void {
  lastSyncByRoot.set(root, Date.now());
}

/** Alias called by refreshIndex after updating SQLite */
export function invalidateSyncDebounce(root: string): void {
  lastSyncByRoot.set(root, Date.now());
}

/**
 * Transparently keeps the SQLite cache fresh before queries.
 * - Mock caches (without upsertFile / deleteFile) are left untouched for unit tests.
 * - Unindexed real caches trigger a full initial refreshIndex().
 * - Indexed real caches run a fast git-status delta check (<5ms) with a 2s debounce.
 */
export async function ensureFreshIndex(
  root: string | undefined,
  cache: CacheManager,
  options: { force?: boolean } = {},
): Promise<boolean> {
  // Detect mock caches in unit tests
  if (!cache || typeof (cache as any).upsertFile !== 'function' || typeof (cache as any).deleteFile !== 'function') {
    return Boolean(cache?.getIndexedAt?.());
  }

  const projectRoot = resolveRoot(root);
  const indexedAt = cache.getIndexedAt();

  if (!indexedAt) {
    await refreshIndex(projectRoot, cache);
    lastSyncByRoot.set(projectRoot, Date.now());
    return true;
  }

  const now = Date.now();
  const lastSync = lastSyncByRoot.get(projectRoot) ?? 0;
  if (!options.force && now - lastSync < SYNC_DEBOUNCE_MS) {
    return true;
  }

  // Fast delta sync via git status --porcelain if inside a git repo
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
    // Not a git repo or git unavailable — fallback to lightweight refresh if >30s old
    if (now - lastSync > 30_000) {
      await refreshIndex(projectRoot, cache);
      lastSyncByRoot.set(projectRoot, now);
    }
    return true;
  }
}
