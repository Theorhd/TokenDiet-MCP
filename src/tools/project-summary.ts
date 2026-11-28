import { walk, countLines, type WalkResult } from '../core/walker.js';
import { detectAll, parsePackageJson } from '../core/config-detector.js';
import { resolveRoot } from '../core/paths.js';
import type { ProjectSummary, LanguageStat, TopLevelDir } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export async function getProjectSummary(
  root: string | undefined,
  cache: CacheManager,
  refresh: boolean = false,
  preWalk?: WalkResult,
): Promise<ProjectSummary> {
  const projectRoot = resolveRoot(root);

  if (refresh) {
    cache.clear();
  }

  const fullWalk = preWalk ?? walk(projectRoot, { maxDepth: 8, includeTests: true });

  const topDirs: TopLevelDir[] = [];
  for (const entry of fullWalk.entries) {
    if (entry.isDir && !entry.relative.includes('/')) {
      topDirs.push({
        name: entry.relative + '/',
        role: guessRole(entry.relative),
        fileCount: 0,
      });
    }
  }

  const cachedLines = new Map<string, number>();
  if (cache.getIndexedAt()) {
    for (const f of cache.getAllFiles()) {
      cachedLines.set(f.path, f.lines);
    }
  }

  const langStats = new Map<string, { files: number; loc: number }>();
  const fileRelPaths: string[] = [];
  const dirFileCounts = new Map<string, number>();
  let totalFileCount = 0;
  let indexedBytes = 0;

  for (const entry of fullWalk.entries) {
    if (entry.isDir) continue;
    totalFileCount++;
    indexedBytes += entry.size;
    fileRelPaths.push(entry.relative);

    const slashIdx = entry.relative.indexOf('/');
    if (slashIdx > 0) {
      const topName = entry.relative.slice(0, slashIdx + 1);
      dirFileCounts.set(topName, (dirFileCounts.get(topName) ?? 0) + 1);
    }

    const lang = entry.lang || 'other';
    const stat = langStats.get(lang) || { files: 0, loc: 0 };
    stat.files++;
    const cachedLoc = cachedLines.get(entry.relative);
    if (cachedLoc !== undefined) {
      stat.loc += cachedLoc;
    } else {
      try {
        stat.loc += countLines(entry.path);
      } catch { /* skip */ }
    }
    langStats.set(lang, stat);
  }

  const languages: LanguageStat[] = Array.from(langStats.entries())
    .map(([lang, s]) => ({ lang, files: s.files, loc: s.loc }))
    .sort((a, b) => b.files - a.files);

  for (const dir of topDirs) {
    dir.fileCount = dirFileCounts.get(dir.name) ?? 0;
  }

  // Detect tools and frameworks (now with real filePatterns matching via fileRelPaths!)
  const pkg = parsePackageJson(projectRoot);
  const deps = (pkg?.allDeps as Record<string, string>) ?? (pkg?.dependencies as Record<string, string>) ?? {};
  const detected = detectAll(projectRoot, deps, fileRelPaths);

  const rawWorkspaces = pkg?.workspaces;
  const workspaces: string[] = Array.isArray(rawWorkspaces)
    ? rawWorkspaces
    : Array.isArray((rawWorkspaces as any)?.packages)
      ? (rawWorkspaces as any).packages
      : [];

  let kind: ProjectSummary['kind'] = 'mixed';
  if (workspaces.length > 0) {
    kind = 'monorepo';
  } else if (pkg?.bin) {
    kind = 'app';
  } else if (pkg?.main) {
    kind = 'library';
  } else if (detected.frameworks.length > 0) {
    kind = 'app';
  }

  const buildTool = detected.buildTools[0] ?? 'unknown';
  const name = (pkg?.name as string) ?? projectRoot.split('/').pop() ?? 'unknown';

  const sortedDirs = [...topDirs].sort((a, b) => b.fileCount - a.fileCount);

  return {
    name,
    kind,
    languages,
    frameworks: detected.frameworks,
    build: {
      tool: buildTool,
      packageManager: detected.packageManager,
      hasLockfile: detected.hasLockfile,
    },
    workspaces,
    stats: {
      fileCount: totalFileCount,
      skippedCount: fullWalk.skipped,
      indexedBytes,
      dirsBySize: sortedDirs
        .slice(0, 10)
        .map(d => [d.name, d.fileCount] as [string, number]),
    },
    topLevelStructure: sortedDirs.slice(0, 15),
    _partial: fullWalk.partial || undefined,
  };
}

function guessRole(dirName: string): string {
  const map: Record<string, string> = {
    src: 'source-code', source: 'source-code', lib: 'source-code', app: 'source-code',
    tests: 'tests', test: 'tests', __tests__: 'tests', spec: 'tests',
    docs: 'documentation', doc: 'documentation',
    public: 'static-assets', static: 'static-assets', assets: 'static-assets',
    config: 'configuration', scripts: 'scripts',
    examples: 'examples', fixtures: 'fixtures',
    '.github': 'ci-cd', '.circleci': 'ci-cd',
    migrations: 'database-migrations',
    packages: 'workspace-packages',
  };
  const clean = dirName.replace(/\/$/, '');
  return map[clean] ?? 'source';
}
