import { resolveRoot, displayPath, resolveSecurePath, toPosix } from '../core/paths.js';
import { estimateCodeTokens, ENV } from '../core/utils.js';
import { ensureFreshIndex } from '../core/sync.js';
import { getSymbolBody } from './symbol-body.js';
import { getFoldedFile } from './folded-file.js';
import { getCallGraph } from './call-graph.js';
import { getImpactAnalysis } from './impact-analysis.js';
import type { CacheManager } from '../core/cache.js';
import type { ContextPackOutput, ContextPackSection } from '../types/index.js';

export interface ContextPackOptions {
  path: string;
  symbol?: string;
  budgetTokens?: number;
  includeTests?: boolean;
}

/**
 * Assemble a budget-aware Smart Context Pack in ONE round-trip:
 *  1) Target symbol body (or folded file if no symbol specified)
 *  2) Referenced type/interface definitions
 *  3) Direct callee signatures (without implementation bloat)
 *  4) Top direct callers
 *  5) Related test file paths
 */
export async function getContextPack(
  root: string | undefined,
  cache: CacheManager,
  options: ContextPackOptions,
): Promise<ContextPackOutput> {
  const projectRoot = resolveRoot(root);
  const { path: rawPath, symbol, budgetTokens = ENV.maxTokens, includeTests = true } = options;

  const absTarget = resolveSecurePath(projectRoot, rawPath);
  const relTarget = toPosix(displayPath(projectRoot, absTarget));

  await ensureFreshIndex(projectRoot, cache);

  const sections: ContextPackSection[] = [];
  let usedTokens = 40; // header overhead
  let omittedCount = 0;

  const tryAdd = (section: Omit<ContextPackSection, 'tokens'>): boolean => {
    const tokens = estimateCodeTokens(section.content) + 12;
    if (usedTokens + tokens > budgetTokens && sections.length > 0) {
      omittedCount++;
      return false;
    }
    sections.push({ ...section, tokens });
    usedTokens += tokens;
    return true;
  };

  // ── 1. Target body or folded file ───────────────────────────────
  let targetText = '';
  let targetSymName = symbol;

  if (symbol) {
    const body = await getSymbolBody(projectRoot, cache, {
      path: relTarget,
      symbol,
      maxLines: Math.min(180, Math.floor(budgetTokens / 12)),
      lineNumbers: true,
    });
    targetText = body.body;
    targetSymName = body.parentSymbol ? `${body.parentSymbol}.${body.symbol}` : body.symbol;
    tryAdd({
      role: 'target',
      file: body.file,
      symbol: targetSymName,
      line: body.line,
      content: body.body,
    });
  } else {
    const folded = await getFoldedFile(projectRoot, cache, { path: relTarget });
    targetText = folded.content;
    tryAdd({
      role: 'target',
      file: folded.file,
      line: 1,
      content: folded.content,
    });
  }

  // ── 2. Referenced type / interface definitions ──────────────────
  const typeTokens = Array.from(new Set(targetText.match(/\b[A-Z][A-Za-z0-9_]{2,}\b/g) ?? []))
    .filter(t => !['Promise', 'Array', 'Record', 'Partial', 'Omit', 'Pick', 'Map', 'Set', 'Error', 'Date', 'Buffer', 'RegExp', 'Object', 'String', 'Number', 'Boolean', 'JSON', 'Math'].includes(t));

  const addedTypes = new Set<string>();
  const typeLines: string[] = [];

  for (const typeName of typeTokens.slice(0, 20)) {
    const matches = cache.searchSymbols(typeName, undefined, 5);
    const hit = matches.find(
      m => m.name === typeName && ['interface', 'type', 'enum', 'struct', 'trait'].includes(m.kind),
    );
    if (hit && !addedTypes.has(`${hit.file}:${hit.name}`)) {
      addedTypes.add(`${hit.file}:${hit.name}`);
      typeLines.push(`${hit.file}:${hit.line} | ${hit.signature}${hit.doc ? ` // ${hit.doc}` : ''}`);
    }
  }

  if (typeLines.length > 0) {
    tryAdd({
      role: 'type',
      file: relTarget,
      content: typeLines.join('\n'),
    });
  }

  // ── 3 & 4. Direct callees (signatures) & callers via Call Graph ─
  if (targetSymName) {
    const cg = await getCallGraph(projectRoot, cache, {
      symbol: targetSymName,
      path: relTarget,
      direction: 'both',
      limit: 15,
    });

    if (cg.callees.length > 0) {
      const calleeSigLines: string[] = [];
      const seenCallees = new Set<string>();
      for (const c of cg.callees) {
        if (seenCallees.has(c.calleeName)) continue;
        seenCallees.add(c.calleeName);
        const hits = cache.searchSymbols(c.calleeName, undefined, 3);
        const exact = hits.find(h => h.name === c.calleeName);
        if (exact) {
          calleeSigLines.push(`${exact.file}:${exact.line} | ${exact.signature}`);
        } else {
          calleeSigLines.push(`L${c.line} -> ${c.calleeName}()`);
        }
      }
      if (calleeSigLines.length > 0) {
        tryAdd({
          role: 'callee',
          file: relTarget,
          symbol: targetSymName,
          content: calleeSigLines.join('\n'),
        });
      }
    }

    if (cg.callers.length > 0) {
      const callerLines = cg.callers.slice(0, 12).map(
        c => `${c.callerFile}:${c.line} | ${c.callerSymbol} -> ${c.calleeName}()`,
      );
      tryAdd({
        role: 'caller',
        file: relTarget,
        symbol: targetSymName,
        content: callerLines.join('\n'),
      });
    }
  }

  // ── 5. Related tests via impact analysis ────────────────────────
  if (includeTests) {
    try {
      const impact = await getImpactAnalysis(projectRoot, cache, { path: relTarget, maxDepth: 3 });
      if (impact.impactedTests.length > 0) {
        tryAdd({
          role: 'test',
          file: relTarget,
          content: `Impacted tests (${impact.impactedTests.length}, blast=${impact.blastRadius}):\n` + impact.impactedTests.slice(0, 15).join('\n'),
        });
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    target: targetSymName ? `${relTarget}:${targetSymName}` : relTarget,
    budgetTokens,
    usedTokens,
    sections,
    omittedCount,
  };
}
