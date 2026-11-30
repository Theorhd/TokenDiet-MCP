import { basename, join } from 'node:path';
import { resolveRoot, displayPath, toPosix, resolveSecurePath } from '../core/paths.js';
import { walk, SOURCE_LANGS } from '../core/walker.js';
import { parseFile, treeSitterManager } from '../parsers/index.js';
import { readFileSafe, resolveImportPath, resolveImportTarget, buildImportResolverContext } from '../core/utils.js';
import { ensureFreshIndex } from '../core/sync.js';
import type { CacheManager } from '../core/cache.js';
import type { ImpactAnalysisOutput } from '../types/index.js';

export type { ImpactAnalysisOutput };

export interface ImpactAnalysisOptions {
  path: string;
  symbol?: string;
  maxDepth?: number;
}

export interface ReverseDependencyGraph {
  inDegreeMap: Map<string, Set<string>>;
  knownFiles: Set<string>;
}

/** Build the reverse dependency map ONCE (reusable across multiple files in getDiffSummary!) */
export async function buildReverseDependencyGraph(
  projectRoot: string,
  cache: CacheManager,
): Promise<ReverseDependencyGraph> {
  await ensureFreshIndex(projectRoot, cache);
  const resolverCtx = buildImportResolverContext(projectRoot);
  const inDegreeMap = new Map<string, Set<string>>();
  const knownFiles = new Set<string>();

  const indexedAt = cache.getIndexedAt();
  if (indexedAt) {
    for (const f of cache.getAllFiles()) {
      knownFiles.add(toPosix(f.path));
    }
    const rawImports = cache.getImportGraph('');
    for (const imp of rawImports) {
      const from = toPosix(imp.from);
      const resolved =
        (knownFiles.size > 0 ? resolveImportTarget(from, imp.to, knownFiles, resolverCtx) : null) ??
        (!imp.isExternal ? toPosix(imp.to) : null);
      if (!resolved) continue;
      if (!inDegreeMap.has(resolved)) inDegreeMap.set(resolved, new Set());
      inDegreeMap.get(resolved)!.add(from);
    }
  } else {
    const result = walk(projectRoot, { maxDepth: 8, includeTests: true });
    const sourceFiles = result.entries.filter(e => !e.isDir && SOURCE_LANGS.has(e.lang));
    for (const f of sourceFiles) knownFiles.add(toPosix(f.relative));
    try {
      await treeSitterManager.ensureLanguagesForFiles(sourceFiles.map(f => f.path));
    } catch {}

    for (const file of sourceFiles) {
      const relPath = toPosix(file.relative);
      const content = readFileSafe(file.path);
      if (!content) continue;

      const parsed = parseFile(file.path, content);
      for (const imp of parsed.imports) {
        const resolvedRel = resolveImportTarget(relPath, imp.from, knownFiles, resolverCtx);
        if (resolvedRel) {
          if (!inDegreeMap.has(resolvedRel)) inDegreeMap.set(resolvedRel, new Set());
          inDegreeMap.get(resolvedRel)!.add(relPath);
          continue;
        }
        if (imp.isExternal) continue;
        const candidates = resolveImportPath(file.path, imp.from);
        for (const candidate of candidates) {
          const candidateRel = toPosix(displayPath(projectRoot, candidate));
          if (knownFiles.has(candidateRel)) {
            if (!inDegreeMap.has(candidateRel)) inDegreeMap.set(candidateRel, new Set());
            inDegreeMap.get(candidateRel)!.add(relPath);
          }
        }
      }
    }
  }

  return { inDegreeMap, knownFiles };
}

/** Fast O(V+E) impact query on a prebuilt reverse dependency graph */
export function computeImpactFromGraph(
  targetPath: string,
  graph: ReverseDependencyGraph,
  maxDepth = 5,
  options: { symbol?: string; projectRoot?: string } = {},
): ImpactAnalysisOutput {
  const { inDegreeMap, knownFiles } = graph;
  const visited = new Map<string, number>();
  const seedFiles = new Set<string>([targetPath]);
  const dirPrefix = targetPath + '/';
  for (const key of inDegreeMap.keys()) {
    if (key.startsWith(dirPrefix)) {
      seedFiles.add(key);
    }
  }

  const symbolFilter = options.symbol?.trim();
  const symRegex = symbolFilter
    ? new RegExp(`\\b${symbolFilter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
    : null;

  const queue: Array<{ file: string; depth: number }> = [...seedFiles].map(file => ({ file, depth: 0 }));

  while (queue.length > 0) {
    const { file, depth } = queue.shift()!;
    if (depth >= maxDepth) continue;

    const importers = inDegreeMap.get(file) || new Set<string>();
    for (const imp of importers) {
      if (seedFiles.has(imp)) continue;
      // At depth 0, when scoping by symbol, keep only direct importers that actually reference the symbol
      if (depth === 0 && symRegex && options.projectRoot) {
        const content = readFileSafe(join(options.projectRoot, imp));
        if (content && !symRegex.test(content)) continue;
      }
      if (!visited.has(imp)) {
        visited.set(imp, depth + 1);
        queue.push({ file: imp, depth: depth + 1 });
      }
    }
  }

  const directDependents: string[] = [];
  const indirectDependents: Array<{ file: string; depth: number }> = [];
  const impactedTestsSet = new Set<string>();

  for (const [file, depth] of visited.entries()) {
    if (isTestFile(file)) {
      impactedTestsSet.add(file);
      continue;
    }
    if (depth === 1) {
      directDependents.push(file);
    } else {
      indirectDependents.push({ file, depth });
    }
  }

  // Also discover naming-convention test files (e.g. foo.go -> foo_test.go, foo.py -> test_foo.py, Foo.java -> FooTest.java)
  const targetStem = basename(targetPath).replace(/\.[^.]+$/, '').toLowerCase();
  if (targetStem && targetStem !== 'index' && targetStem !== 'mod' && targetStem !== '__init__') {
    for (const f of knownFiles) {
      if (!isTestFile(f) || impactedTestsSet.has(f)) continue;
      const testBase = basename(f).toLowerCase();
      if (
        testBase === `${targetStem}.test.ts` ||
        testBase === `${targetStem}.spec.ts` ||
        testBase === `${targetStem}.test.tsx` ||
        testBase === `${targetStem}.test.js` ||
        testBase === `${targetStem}_test.go` ||
        testBase === `test_${targetStem}.py` ||
        testBase === `${targetStem}test.java` ||
        testBase === `${targetStem}test.kt`
      ) {
        impactedTestsSet.add(f);
      }
    }
  }

  directDependents.sort();
  indirectDependents.sort((a, b) => a.depth - b.depth || a.file.localeCompare(b.file));
  const impactedTests = Array.from(impactedTestsSet).sort();

  const totalImpactedFiles = directDependents.length + indirectDependents.length + impactedTests.length;

  let blastRadius: ImpactAnalysisOutput['blastRadius'] = 'low';
  if (totalImpactedFiles > 25) blastRadius = 'critical';
  else if (totalImpactedFiles > 10) blastRadius = 'high';
  else if (totalImpactedFiles > 3) blastRadius = 'medium';

  return {
    target: targetPath,
    symbol: symbolFilter || undefined,
    directDependents,
    indirectDependents,
    impactedTests,
    totalImpactedFiles,
    blastRadius,
  };
}

export async function getImpactAnalysis(
  root: string | undefined,
  cache: CacheManager,
  options: ImpactAnalysisOptions,
): Promise<ImpactAnalysisOutput> {
  const projectRoot = resolveRoot(root);
  const { path: targetInput, symbol, maxDepth = 5 } = options;
  const secureResolved = resolveSecurePath(projectRoot, targetInput);
  const targetPath = toPosix(displayPath(projectRoot, secureResolved)).replace(/\/$/, '');

  const graph = await buildReverseDependencyGraph(projectRoot, cache);
  return computeImpactFromGraph(targetPath, graph, maxDepth, { symbol, projectRoot });
}

function isTestFile(filePath: string): boolean {
  const norm = toPosix(filePath);
  return norm.startsWith('test/') || norm.startsWith('tests/') || norm.startsWith('__tests__/') ||
    /\/(?:tests?|__tests__|spec)\//.test(norm) ||
    /\.(?:test|spec)\.(?:ts|tsx|js|jsx|py|go|rs|cs|rb)$/.test(norm) ||
    /(?:^|\/)test_[^/]+\.py$/.test(norm) ||
    /_test\.go$/.test(norm) ||
    /Test\.(?:java|kt)$/.test(norm);
}
