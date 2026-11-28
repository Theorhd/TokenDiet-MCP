import { resolveRoot } from '../core/paths.js';
import { walk } from '../core/walker.js';
import { getProjectSummary } from './project-summary.js';
import { getDirectoryTree } from './directory-tree.js';
import { getConfigDigest } from './config-digest.js';
import { getEntryPoints } from './entry-points.js';
import type { GlobalProjectOutput } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface GlobalProjectOptions {
  refresh?: boolean;
  depth?: number;
  includeTests?: boolean;
}

export async function getGlobalProject(
  root: string | undefined,
  cache: CacheManager,
  options: GlobalProjectOptions = {},
): Promise<GlobalProjectOutput> {
  const { refresh = false, depth = 3, includeTests = false } = options;
  const startTime = Date.now();
  const projectRoot = resolveRoot(root);

  if (refresh) {
    cache.clear();
  }

  // Single shared filesystem walk instead of 3 redundant walks!
  const sharedWalk = walk(projectRoot, { maxDepth: 8, includeTests: true });

  const [summary, configResult] = await Promise.all([
    getProjectSummary(projectRoot, cache, false, sharedWalk),
    getConfigDigest(projectRoot, cache, {}),
  ]);

  const [tree, entryResult] = await Promise.all([
    getDirectoryTree(projectRoot, cache, {
      depth,
      includeTests,
      format: 'text',
      maxEntries: 200,
      preWalk: sharedWalk,
    }),
    getEntryPoints(projectRoot, cache, {
      preWalk: sharedWalk,
      detectedFrameworks: summary.frameworks,
    }),
  ]);

  const elapsedMs = Date.now() - startTime;

  return {
    summary,
    tree,
    configs: configResult.configs,
    entryPoints: entryResult.entryPoints,
    routes: entryResult.routes,
    cliCommands: entryResult.cliCommands,
    elapsedMs,
  };
}
