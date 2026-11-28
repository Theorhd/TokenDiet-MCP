import { join } from 'node:path';
import { resolveRoot, displayPath, resolveSecurePath, toPosix } from '../core/paths.js';
import { walk, SOURCE_LANGS } from '../core/walker.js';
import { readFileSafe, truncate, resolveImportTarget, buildImportResolverContext } from '../core/utils.js';
import { ensureFreshIndex } from '../core/sync.js';
import type { SymbolReferencesOutput, SymbolReference, SymbolInfo } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface SymbolReferencesOptions {
  symbol: string;
  path?: string;
  limit?: number;
  offset?: number;
}

function findEnclosingSymbol(symbols: SymbolInfo[], line: number): string | undefined {
  let best: SymbolInfo | undefined;
  for (const s of symbols) {
    if (s.line <= line && (s.endLine ? line <= s.endLine : line === s.line)) {
      // Prefer the narrowest enclosing symbol (method inside class over class itself)
      if (!best || ((s.endLine ?? s.line) - s.line) <= ((best.endLine ?? best.line) - best.line)) {
        best = s;
      }
    }
  }
  if (!best) return undefined;
  return best.parentSymbol ? `${best.parentSymbol}.${best.name}` : best.name;
}

export async function getSymbolReferences(
  root: string | undefined,
  cache: CacheManager,
  options: SymbolReferencesOptions,
): Promise<SymbolReferencesOutput> {
  const projectRoot = resolveRoot(root);
  const { symbol, path: defPath, limit = 30, offset = 0 } = options;

  if (!symbol || !symbol.trim()) {
    throw new Error('Symbol name is required');
  }

  let normalizedDefPath: string | undefined;
  if (defPath) {
    const resolved = resolveSecurePath(projectRoot, defPath);
    normalizedDefPath = toPosix(displayPath(projectRoot, resolved));
  }

  await ensureFreshIndex(projectRoot, cache);

  const cleanSymbol = symbol.trim();
  const symbolRegex = new RegExp(`\\b${escapeRegExp(cleanSymbol)}\\b`);
  const resolverCtx = buildImportResolverContext(projectRoot);

  // Build candidate file list using SQLite cache when indexed (avoids full filesystem walk!)
  let candidateRelFiles: string[] = [];
  const isIndexed = Boolean(cache?.getIndexedAt?.());

  if (isIndexed) {
    const allCached = cache.getAllFiles().filter(f => SOURCE_LANGS.has(f.lang));
    const knownFiles = new Set(allCached.map(f => toPosix(f.path)));

    // When definition `path` is provided, restrict to the definition file + files importing from it + files calling the symbol!
    if (normalizedDefPath) {
      const relevant = new Set<string>([normalizedDefPath]);
      const imports = cache.getImportGraph('');
      for (const imp of imports) {
        const from = toPosix(imp.from);
        const target = resolveImportTarget(from, imp.to, knownFiles, resolverCtx);
        if (target === normalizedDefPath) {
          relevant.add(from);
        }
      }
      if (typeof (cache as any).getCallsByCallee === 'function') {
        for (const c of cache.getCallsByCallee(cleanSymbol, 200)) {
          relevant.add(toPosix(c.callerFile));
        }
      }
      candidateRelFiles = Array.from(relevant).filter(f => knownFiles.has(f));
    } else {
      // Prioritize files known to import or call cleanSymbol first, then remaining cached source files
      const priority = new Set<string>();
      if (typeof (cache as any).getCallsByCallee === 'function') {
        for (const c of cache.getCallsByCallee(cleanSymbol, 200)) {
          priority.add(toPosix(c.callerFile));
        }
      }
      for (const imp of cache.getImportGraph('')) {
        if (imp.names.includes(cleanSymbol)) {
          priority.add(toPosix(imp.from));
        }
      }
      candidateRelFiles = [
        ...Array.from(priority).filter(f => knownFiles.has(f)),
        ...allCached.map(f => toPosix(f.path)).filter(f => !priority.has(f)),
      ];
    }
  } else {
    const walkResult = walk(projectRoot, { maxDepth: 8, includeTests: true });
    candidateRelFiles = walkResult.entries
      .filter(e => !e.isDir && SOURCE_LANGS.has(e.lang))
      .map(e => toPosix(e.relative));
  }

  if (normalizedDefPath) {
    candidateRelFiles.sort((a, b) => {
      const aMatch = a === normalizedDefPath ? 0 : 1;
      const bMatch = b === normalizedDefPath ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  const references: SymbolReference[] = [];
  const cap = (limit + offset) * 3;

  for (const relFile of candidateRelFiles) {
    const absPath = join(projectRoot, relFile);
    const content = readFileSafe(absPath);
    if (!content || !content.includes(cleanSymbol)) continue;

    // Fetch cached symbol line ranges for enclosingSymbol context!
    const fileOverview = isIndexed && typeof cache.getFileOverview === 'function'
      ? cache.getFileOverview(relFile)
      : null;

    const lines = content.split('\n');
    let inBlockComment = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const trimmed = line.trim();

      if (inBlockComment) {
        if (trimmed.includes('*/')) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith('/*')) {
        if (!trimmed.includes('*/')) inBlockComment = true;
        continue;
      }
      if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) {
        continue;
      }

      // Strip trailing inline comment before testing match
      const codePart = line.replace(/\/\/.*$/, '');
      if (symbolRegex.test(codePart)) {
        const isImport =
          trimmed.startsWith('import ') ||
          trimmed.startsWith('from ') ||
          trimmed.startsWith('use ') ||
          trimmed.startsWith('require(') ||
          trimmed.includes('require(');

        const enclosingSymbol = !isImport && fileOverview
          ? findEnclosingSymbol(fileOverview.symbols, i + 1)
          : undefined;

        references.push({
          file: relFile,
          line: i + 1,
          preview: truncate(trimmed, 90),
          isImport,
          enclosingSymbol,
        });

        if (references.length >= cap) break;
      }
    }
    if (references.length >= cap) break;
  }

  const totalReferences = references.length;
  const slicedRefs = references.slice(offset, offset + limit);
  const hasMore = offset + slicedRefs.length < totalReferences;

  return {
    symbol: cleanSymbol,
    references: slicedRefs,
    totalReferences,
    nextOffset: hasMore ? offset + slicedRefs.length : undefined,
    _truncated: hasMore ? `Showing ${slicedRefs.length} of ${totalReferences} references (offset ${offset}).` : undefined,
  };
}

function escapeRegExp(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
