import { resolveRoot, displayPath, resolveSecurePath, toPosix } from '../core/paths.js';
import { ensureFreshIndex } from '../core/sync.js';
import type { CacheManager } from '../core/cache.js';
import type { CallGraphOutput, CallGraphEdge } from '../types/index.js';

export interface CallGraphOptions {
  symbol: string;
  path?: string;
  direction?: 'callers' | 'callees' | 'both';
  limit?: number;
}

/** Query the AST-indexed symbol-level call graph (callers & callees) instantly from SQLite */
export async function getCallGraph(
  root: string | undefined,
  cache: CacheManager,
  options: CallGraphOptions,
): Promise<CallGraphOutput> {
  const projectRoot = resolveRoot(root);
  const { symbol, path: targetPath, direction = 'both', limit = 30 } = options;

  if (!symbol || !symbol.trim()) {
    throw new Error('Symbol name is required');
  }

  await ensureFreshIndex(projectRoot, cache);

  let relFile = '';
  if (targetPath) {
    const abs = resolveSecurePath(projectRoot, targetPath);
    relFile = toPosix(displayPath(projectRoot, abs));
  }

  const rawSym = symbol.trim();
  // Extract unqualified method/function name for callee lookup (e.g. `CacheManager.upsertFile` -> `upsertFile`)
  const shortName = rawSym.includes('.') ? rawSym.split('.').pop()! : rawSym.includes('::') ? rawSym.split('::').pop()! : rawSym;

  const callers: CallGraphEdge[] = [];
  const callees: CallGraphEdge[] = [];

  if ((direction === 'callers' || direction === 'both') && typeof (cache as any).getCallsByCallee === 'function') {
    const rawCallers = cache.getCallsByCallee(shortName, limit * 4);
    const groupedCallers = new Map<string, CallGraphEdge>();
    for (const c of rawCallers) {
      const callerFile = toPosix(c.callerFile);
      const key = `${callerFile}|${c.callerSymbol}|${c.calleeName}`;
      const existing = groupedCallers.get(key);
      if (existing) {
        existing.count = (existing.count ?? 1) + 1;
      } else {
        groupedCallers.set(key, {
          callerFile,
          callerSymbol: c.callerSymbol,
          calleeName: c.calleeName,
          calleeFile: relFile || undefined,
          line: c.line,
          count: 1,
        });
      }
    }
    callers.push(...groupedCallers.values());
  }

  if ((direction === 'callees' || direction === 'both') && typeof (cache as any).getCallsByCaller === 'function') {
    const rawCallees = cache.getCallsByCaller(rawSym, relFile, limit * 4);
    // Resolve callee target file via symbol table when unique & deduplicate repeated calls
    const resolvedFileCache = new Map<string, string | undefined>();
    const groupedCallees = new Map<string, CallGraphEdge>();
    for (const c of rawCallees) {
      const callerFile = toPosix(c.callerFile);
      const key = `${callerFile}|${c.callerSymbol}|${c.calleeName}`;
      const existing = groupedCallees.get(key);
      if (existing) {
        existing.count = (existing.count ?? 1) + 1;
        continue;
      }

      if (!resolvedFileCache.has(c.calleeName)) {
        const lookupName = c.calleeName.includes('.') ? c.calleeName.split('.')[0]! : c.calleeName;
        const hits = cache.searchSymbols(lookupName, undefined, 5);
        const exact = hits.find(h => h.name === c.calleeName) ?? (!c.calleeName.includes('.') ? undefined : hits.find(h => h.name === lookupName));
        resolvedFileCache.set(c.calleeName, exact ? toPosix(exact.file) : undefined);
      }
      const calleeFile = resolvedFileCache.get(c.calleeName);

      groupedCallees.set(key, {
        callerFile,
        callerSymbol: c.callerSymbol,
        calleeName: c.calleeName,
        calleeFile,
        line: c.line,
        count: 1,
      });
    }
    callees.push(...groupedCallees.values());
  }

  return {
    symbol: rawSym,
    file: relFile || undefined,
    callers: callers.slice(0, limit),
    callees: callees.slice(0, limit),
    totalCallers: callers.length,
    totalCallees: callees.length,
  };
}
