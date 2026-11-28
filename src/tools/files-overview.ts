import { resolveRoot, toPosix } from '../core/paths.js';
import { walk, SOURCE_LANGS } from '../core/walker.js';
import { getFileOverview } from './file-overview.js';
import type { CacheManager } from '../core/cache.js';
import type { FilesOverviewOutput, FileOverview } from '../types/index.js';

export interface FilesOverviewOptions {
  paths?: string[];
  glob?: string;
  detail?: 'signatures' | 'names';
  maxFiles?: number;
}

/** Batch overview of multiple files or a glob directory pattern in a single round-trip */
export async function getFilesOverview(
  root: string | undefined,
  cache: CacheManager,
  options: FilesOverviewOptions,
): Promise<FilesOverviewOutput> {
  const projectRoot = resolveRoot(root);
  const { paths = [], glob, detail = 'signatures', maxFiles = 15 } = options;

  let targetPaths = [...paths];

  if (glob) {
    const normGlob = toPosix(glob);
    const regexStr = '^' + normGlob
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '___DOUBLESTAR___')
      .replace(/\*/g, '[^/]*')
      .replace(/___DOUBLESTAR___/g, '.*') + '$';
    const re = new RegExp(regexStr, 'i');

    const walked = walk(projectRoot, { maxDepth: 8, includeTests: true });
    for (const entry of walked.entries) {
      if (!entry.isDir && SOURCE_LANGS.has(entry.lang) && re.test(entry.relative)) {
        targetPaths.push(entry.relative);
      }
    }
  }

  targetPaths = Array.from(new Set(targetPaths));
  const capped = targetPaths.slice(0, maxFiles);
  const files: Array<FileOverview | { file: string; error: string }> = [];

  for (const p of capped) {
    try {
      const ov = await getFileOverview(projectRoot, cache, { path: p, detail, maxSymbols: 50 });
      files.push(ov);
    } catch (err: any) {
      files.push({ file: p, error: err?.message ?? 'Failed to inspect file' });
    }
  }

  return {
    files,
    totalFiles: targetPaths.length,
    _truncated: targetPaths.length > maxFiles ? `Showing ${maxFiles} of ${targetPaths.length} files.` : undefined,
  };
}
