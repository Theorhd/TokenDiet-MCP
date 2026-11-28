import { getSymbolBody } from './symbol-body.js';
import type { CacheManager } from '../core/cache.js';
import type { SymbolBodiesOutput, SymbolBodyOutput } from '../types/index.js';

export interface SymbolBodyTarget {
  path: string;
  symbol: string;
}

export interface SymbolBodiesOptions {
  targets: SymbolBodyTarget[];
  maxLinesPerSymbol?: number;
  lineNumbers?: boolean;
}

/** Batch extract multiple symbol bodies across one or more files in a single MCP round-trip */
export async function getSymbolBodies(
  root: string | undefined,
  cache: CacheManager,
  options: SymbolBodiesOptions,
): Promise<SymbolBodiesOutput> {
  const { targets, maxLinesPerSymbol = 100, lineNumbers = false } = options;
  const capped = targets.slice(0, 15);
  const items: Array<SymbolBodyOutput | { file: string; symbol: string; error: string }> = [];
  let totalFound = 0;

  for (const t of capped) {
    try {
      const res = await getSymbolBody(root, cache, {
        path: t.path,
        symbol: t.symbol,
        maxLines: maxLinesPerSymbol,
        lineNumbers,
      });
      items.push(res);
      totalFound++;
    } catch (err: any) {
      items.push({
        file: t.path,
        symbol: t.symbol,
        error: err?.message ?? 'Symbol extraction failed',
      });
    }
  }

  return {
    items,
    totalRequested: targets.length,
    totalFound,
    _truncated: targets.length > 15 ? `Capped at 15 targets (requested ${targets.length}).` : undefined,
  };
}
