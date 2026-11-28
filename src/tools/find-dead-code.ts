import { resolveRoot, toPosix } from '../core/paths.js';
import { walk, SOURCE_LANGS } from '../core/walker.js';
import { parseFile, treeSitterManager } from '../parsers/index.js';
import { readFileSafe, resolveImportTarget, buildImportResolverContext } from '../core/utils.js';
import { ensureFreshIndex } from '../core/sync.js';
import { getEntryPoints } from './entry-points.js';
import type { DeadCodeOutput, DeadCodeItem, SymbolKind } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface FindDeadCodeOptions {
  includeTests?: boolean;
  ignorePatterns?: string[];
  minConfidence?: 'high' | 'medium';
  limit?: number;
  offset?: number;
}

interface FileExport {
  name: string;
  kind: SymbolKind;
  line: number;
}

interface RawImport {
  from: string;
  to: string;
  names: string[];
  isExternal: boolean;
  isStarExport?: boolean;
}

export async function findDeadCode(
  root: string | undefined,
  cache: CacheManager,
  options: FindDeadCodeOptions = {},
): Promise<DeadCodeOutput> {
  const projectRoot = resolveRoot(root);
  const {
    includeTests = false,
    ignorePatterns = [],
    minConfidence = 'medium',
    limit,
    offset = 0,
  } = options;

  await ensureFreshIndex(projectRoot, cache);
  const resolverCtx = buildImportResolverContext(projectRoot);

  // ── 1. Identify entry points ──────────────────────────────────
  const entryPoints = await getEntryPoints(root, cache);
  const entryPointPaths = new Set<string>();
  for (const ep of entryPoints.entryPoints) {
    const cleanEp = toPosix(ep.path).replace(/^\.\//, '').replace(/\/$/, '');
    entryPointPaths.add(cleanEp);
    if (cleanEp.startsWith('dist/') && cleanEp.endsWith('.js')) {
      entryPointPaths.add('src/' + cleanEp.slice('dist/'.length, -3) + '.ts');
    }
  }

  // ── 2. Gather data (bulk SQL on real CacheManager, graceful fallback for mocks) ──
  const indexedAt = cache.getIndexedAt();
  let cacheUsed = false;

  const fileExports = new Map<string, FileExport[]>();
  const fileSymbolsCount = new Map<string, number>();
  const allFiles = new Set<string>();
  let rawImports: RawImport[] = [];

  if (indexedAt) {
    cacheUsed = true;

    const cachedFiles = cache.getAllFiles();
    for (const f of cachedFiles) {
      allFiles.add(toPosix(f.path));
    }

    if (typeof (cache as any).getAllExportedSymbols === 'function' && typeof (cache as any).getAllSymbolCounts === 'function') {
      // Single bulk SQL query — eliminates N+1!
      const counts = cache.getAllSymbolCounts();
      for (const [p, count] of counts) {
        fileSymbolsCount.set(toPosix(p), count);
      }
      // Files present in allFiles with 0 symbols (barrels)
      for (const p of allFiles) {
        if (!fileSymbolsCount.has(p)) fileSymbolsCount.set(p, 0);
      }

      const exportedRows = cache.getAllExportedSymbols();
      for (const sym of exportedRows) {
        const posixPath = toPosix(sym.file);
        let list = fileExports.get(posixPath);
        if (!list) {
          list = [];
          fileExports.set(posixPath, list);
        }
        list.push({ name: sym.name, kind: sym.kind, line: sym.line });
      }
    } else {
      // Fallback for unit-test mock caches
      const filesWithSymbols = cache.getFilesWithSymbols();
      for (const f of filesWithSymbols) {
        const overview = cache.getFileOverview(f.path);
        if (overview) {
          const exports: FileExport[] = [];
          fileSymbolsCount.set(toPosix(f.path), overview.symbols.length);
          for (const sym of overview.symbols) {
            if (sym.exported) {
              exports.push({ name: sym.name, kind: sym.kind as SymbolKind, line: sym.line });
            }
          }
          if (exports.length > 0) {
            fileExports.set(toPosix(f.path), exports);
          }
        }
      }
    }

    rawImports = cache.getImportGraph('');
  } else {
    const result = walk(projectRoot, { maxDepth: 8, includeTests: true });
    const sourceFiles = result.entries.filter(e => !e.isDir && SOURCE_LANGS.has(e.lang));
    try {
      await treeSitterManager.ensureLanguagesForFiles(sourceFiles.map(f => f.path));
    } catch {}

    for (const file of sourceFiles) {
      const posixRel = toPosix(file.relative);
      allFiles.add(posixRel);

      const content = readFileSafe(file.path);
      if (!content) continue;

      const parsed = parseFile(file.path, content);
      fileSymbolsCount.set(posixRel, parsed.symbols.length);

      const exports: FileExport[] = [];
      for (const sym of parsed.symbols) {
        if (sym.exported) {
          exports.push({ name: sym.name, kind: sym.kind, line: sym.line });
        }
      }
      if (exports.length > 0) {
        fileExports.set(posixRel, exports);
      }

      for (const imp of parsed.imports) {
        rawImports.push({
          from: posixRel,
          to: imp.from,
          names: imp.names,
          isExternal: imp.isExternal,
          isStarExport: imp.isStarExport,
        });
      }
    }
  }

  // Filter out imports originating from test files when includeTests is false!
  // (Fixes blindspot where dead production code only imported by a unit test was hidden!)
  const activeImports = includeTests
    ? rawImports
    : rawImports.filter(imp => !isTestFile(imp.from));

  // ── 3. Build index: for each file, what names are imported from it ──
  const importedNames = new Map<string, Set<string>>();
  const filesWithIncomingImports = new Set<string>();
  const filesWithSideEffectImports = new Set<string>();

  const isIntermediateBarrel = (file: string): boolean => {
    if (entryPointPaths.has(file)) return false;
    return fileSymbolsCount.has(file) && (fileSymbolsCount.get(file) ?? 0) === 0;
  };

  for (const imp of activeImports) {
    const target = resolveImportTarget(imp.from, imp.to, allFiles, resolverCtx);
    if (!target) continue;

    filesWithIncomingImports.add(target);

    // Distinguish true side-effect import (`import './polyfill'`) from `export * from './types'`!
    if (imp.names.length === 0 && !imp.isStarExport) {
      filesWithSideEffectImports.add(target);
      continue;
    }

    if (!isIntermediateBarrel(imp.from)) {
      let namesSet = importedNames.get(target);
      if (!namesSet) {
        namesSet = new Set();
        importedNames.set(target, namesSet);
      }
      if (imp.isStarExport) {
        // Non-barrel module doing `export * from './target'` re-exports all target symbols
        const targetExps = fileExports.get(target) ?? [];
        for (const te of targetExps) namesSet.add(te.name);
      } else {
        for (const name of imp.names) {
          namesSet.add(name);
        }
      }
    }
  }

  // Transitive demand propagation through intermediate barrel chains (including `export *`)
  let changed = true;
  let passes = 0;
  const maxPasses = 10;

  while (changed && passes < maxPasses) {
    changed = false;
    passes++;

    for (const imp of activeImports) {
      if (!isIntermediateBarrel(imp.from)) continue;

      const target = resolveImportTarget(imp.from, imp.to, allFiles, resolverCtx);
      if (!target) continue;

      const incomingDemandOnImporter = importedNames.get(imp.from);
      if (!incomingDemandOnImporter || incomingDemandOnImporter.size === 0) continue;

      let targetNames = importedNames.get(target);
      if (!targetNames) {
        targetNames = new Set();
        importedNames.set(target, targetNames);
      }

      const passesAll = imp.isStarExport || imp.names.length === 0 || imp.names.includes('*');
      for (const name of incomingDemandOnImporter) {
        if ((passesAll || imp.names.includes(name)) && !targetNames.has(name)) {
          targetNames.add(name);
          changed = true;
        }
      }
    }
  }

  // ── 4. Detect dead code ───────────────────────────────────────
  const unusedExports: DeadCodeItem[] = [];
  const unusedFiles: DeadCodeItem[] = [];
  let totalExports = 0;
  let filesAnalyzed = 0;

  for (const [filePath, exports] of fileExports) {
    if (!includeTests && isTestFile(filePath)) continue;
    if (ignorePatterns.length > 0 && matchesAnyPattern(filePath, ignorePatterns)) continue;

    filesAnalyzed++;
    totalExports += exports.length;

    const hasIncomingImports = filesWithIncomingImports.has(filePath);
    const hasSideEffectImport = filesWithSideEffectImports.has(filePath);
    const isEntryPoint = entryPointPaths.has(filePath) ||
      [...entryPointPaths].some(ep => filePath === ep || filePath.startsWith(ep + '/') || ep.startsWith(filePath + '/'));

    if (hasSideEffectImport) continue;

    if (!isEntryPoint && !hasIncomingImports) {
      unusedFiles.push({
        file: filePath,
        symbol: filePath,
        kind: 'module',
        line: 1,
        confidence: 'medium',
        reason: 'File is never imported by any other file and is not an entry point',
      });
    }

    const fileImportedNames = importedNames.get(filePath);

    if (!fileImportedNames || fileImportedNames.size === 0) {
      if (!hasIncomingImports) {
        for (const exp of exports) {
          unusedExports.push({
            file: filePath,
            symbol: exp.name,
            kind: exp.kind,
            line: exp.line,
            confidence: 'high',
            reason: isEntryPoint
              ? 'Entry point export never imported by any other file'
              : 'File has no incoming imports and is not an entry point',
          });
        }
      } else {
        if (minConfidence !== 'high') {
          for (const exp of exports) {
            unusedExports.push({
              file: filePath,
              symbol: exp.name,
              kind: exp.kind,
              line: exp.line,
              confidence: 'medium',
              reason: 'File has incoming imports (possibly namespace/default imports) but this symbol name is never imported directly',
            });
          }
        }
      }
      continue;
    }

    const anyNameMatches = exports.some(e => fileImportedNames.has(e.name));

    for (const exp of exports) {
      if (!fileImportedNames.has(exp.name)) {
        const confidence = anyNameMatches ? 'high' : 'medium';
        const reason = anyNameMatches
          ? 'Exported but never imported by name from any file'
          : 'File has incoming imports (possibly namespace/default imports) but this symbol name is never imported directly';

        if (minConfidence === 'high' && confidence === 'medium') continue;

        unusedExports.push({
          file: filePath,
          symbol: exp.name,
          kind: exp.kind,
          line: exp.line,
          confidence,
          reason,
        });
      }
    }
  }

  unusedExports.sort((a, b) => {
    if (a.confidence !== b.confidence) return a.confidence === 'high' ? -1 : 1;
    return a.file.localeCompare(b.file) || a.line - b.line;
  });
  unusedFiles.sort((a, b) => a.file.localeCompare(b.file));

  const totalUnusedExports = unusedExports.length;
  const pagedExports = limit !== undefined
    ? unusedExports.slice(offset, offset + limit)
    : unusedExports.slice(offset);
  const nextOffset = limit !== undefined && offset + pagedExports.length < totalUnusedExports
    ? offset + pagedExports.length
    : undefined;

  return {
    unusedExports: pagedExports,
    unusedFiles,
    summary: {
      totalUnusedExports,
      totalUnusedFiles: unusedFiles.length,
      filesAnalyzed,
      exportsAnalyzed: totalExports,
      cacheUsed,
    },
    nextOffset,
  };
}

function isTestFile(filePath: string): boolean {
  const norm = toPosix(filePath);
  if (norm.startsWith('test/') || norm.startsWith('tests/') || norm.startsWith('__tests__/')) return true;
  if (/\/(?:tests?|__tests__|spec)\//.test(norm)) return true;
  if (/\.(?:test|spec)\.(?:ts|tsx|js|jsx|py|go|rs|cs|rb)$/.test(norm)) return true;
  if (/(?:^|\/)test_[^/]+\.py$/.test(norm)) return true;
  if (/_test\.go$/.test(norm)) return true;
  return false;
}

function matchesAnyPattern(filePath: string, patterns: string[]): boolean {
  const norm = toPosix(filePath);
  for (const pattern of patterns) {
    const normPattern = toPosix(pattern);
    const regex = new RegExp(
      '^' + normPattern.replace(/\*\*/g, '___DOUBLESTAR___').replace(/\*/g, '[^/]*').replace(/___DOUBLESTAR___/g, '.*') + '$',
    );
    if (regex.test(norm)) return true;
  }
  return false;
}
