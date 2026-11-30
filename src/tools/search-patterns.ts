import { join } from 'node:path';
import { resolveRoot, toPosix } from '../core/paths.js';
import { walk, SOURCE_LANGS } from '../core/walker.js';
import { readFileSafe, truncate } from '../core/utils.js';
import { ensureFreshIndex } from '../core/sync.js';
import { getEntryPoints } from './entry-points.js';
import type { CacheManager } from '../core/cache.js';
import type { SearchPatternsOutput, StructuralPatternType, PatternMatch } from '../types/index.js';

export interface SearchPatternsOptions {
  pattern: StructuralPatternType;
  target?: string; // e.g., interface/base name for 'implements', symbol kind for 'exports_by_kind', prefix for 'routes'
  includeTests?: boolean;
  limit?: number;
  offset?: number;
}

function isTestFilePath(filePath: string): boolean {
  const norm = toPosix(filePath);
  return norm.startsWith('test/') || norm.startsWith('tests/') || norm.startsWith('__tests__/') ||
    /\/(?:tests?|__tests__|spec)\//.test(norm) ||
    /\.(?:test|spec)\.(?:ts|tsx|js|jsx|py|go|rs|cs|rb)$/.test(norm) ||
    /(?:^|\/)test_[^/]+\.py$/.test(norm) ||
    /_test\.go$/.test(norm) ||
    /Test\.(?:java|kt)$/.test(norm);
}

/** Structural codebase pattern search (TODOs, env vars, implements/extends, routes, exports by kind) */
export async function searchPatterns(
  root: string | undefined,
  cache: CacheManager,
  options: SearchPatternsOptions,
): Promise<SearchPatternsOutput> {
  const projectRoot = resolveRoot(root);
  const { pattern, target, includeTests = false, limit = 50, offset = 0 } = options;

  await ensureFreshIndex(projectRoot, cache);

  const matches: PatternMatch[] = [];

  if (pattern === 'routes') {
    const ep = await getEntryPoints(projectRoot, cache);
    for (const r of ep.routes) {
      if (target && !r.path.toLowerCase().includes(target.toLowerCase()) && r.method.toLowerCase() !== target.toLowerCase()) {
        continue;
      }
      matches.push({
        file: r.file,
        line: 1,
        match: `${r.method} ${r.path}`,
        detail: r.handler,
      });
    }
  } else if (pattern === 'exports_by_kind') {
    const desiredKind = target?.toLowerCase() ?? 'function';
    const exported = typeof (cache as any).getAllExportedSymbols === 'function'
      ? cache.getAllExportedSymbols()
      : [];
    for (const s of exported) {
      if (desiredKind !== 'all' && s.kind !== desiredKind) continue;
      matches.push({
        file: toPosix(s.file),
        line: s.line,
        match: s.parentSymbol ? `${s.parentSymbol}.${s.name}` : s.name,
        detail: s.signature,
      });
    }
  } else if (pattern === 'implements') {
    const targetName = target?.trim();
    const classHits = cache.searchSymbols('', 'class', 500);
    const re = targetName
      ? new RegExp(`\\b(?:implements|extends|:)\\s+[^{]*\\b${escapeRegExp(targetName)}\\b`)
      : /\b(?:implements|extends)\s+([A-Za-z0-9_,\s<>]+)/;

    for (const sym of classHits) {
      if (re.test(sym.signature)) {
        matches.push({
          file: toPosix(sym.file),
          line: sym.line,
          match: sym.name,
          detail: sym.signature,
        });
      }
    }
  } else {
    // 'todos' or 'env_vars' — scan indexed source files safely
    const cachedFiles = cache.getIndexedAt()
      ? cache.getAllFiles().filter(f => SOURCE_LANGS.has(f.lang)).map(f => toPosix(f.path))
      : walk(projectRoot, { maxDepth: 8, includeTests: false }).entries
          .filter(e => !e.isDir && SOURCE_LANGS.has(e.lang))
          .map(e => toPosix(e.relative));

    const targetLower = target?.toLowerCase();

    for (const relFile of cachedFiles) {
      const content = readFileSafe(join(projectRoot, relFile));
      if (!content) continue;
      const lines = content.split('\n');

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        if (pattern === 'todos') {
          const m = line.match(/\b(TODO|FIXME|HACK|XXX|BUG)\b[:\s-]*(.*)/i);
          if (m) {
            const tag = m[1]!.toUpperCase();
            if (targetLower && tag.toLowerCase() !== targetLower) continue;
            matches.push({
              file: relFile,
              line: i + 1,
              match: tag,
              detail: truncate((m[2] ?? '').replace(/\*\/$/, '').trim(), 90),
            });
          }
        } else if (pattern === 'env_vars') {
          const envRegex = /(?:process\.env\.([A-Z0-9_]+)|process\.env\[['"]([A-Z0-9_]+)['"]\]|os\.(?:environ(?:\.get)?|getenv)\s*\(\s*['"]([A-Z0-9_]+)['"]|env::var\s*\(\s*['"]([A-Z0-9_]+)['"]|os\.Getenv\s*\(\s*"([A-Z0-9_]+)")/g;
          let m: RegExpExecArray | null;
          while ((m = envRegex.exec(line)) !== null) {
            const varName = m[1] || m[2] || m[3] || m[4] || m[5];
            if (!varName) continue;
            if (targetLower && !varName.toLowerCase().includes(targetLower)) continue;
            matches.push({
              file: relFile,
              line: i + 1,
              match: varName,
              detail: truncate(line.trim(), 90),
            });
          }
        }
      }
    }
  }

  // Deduplicate by file+line+match and exclude tests unless includeTests=true
  const seen = new Set<string>();
  const unique = matches.filter(m => {
    if (!includeTests && isTestFilePath(m.file)) return false;
    const k = `${m.file}:${m.line}:${m.match}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const totalMatches = unique.length;
  const paged = unique.slice(offset, offset + limit);
  const hasMore = offset + paged.length < totalMatches;

  return {
    pattern,
    matches: paged,
    totalMatches,
    nextOffset: hasMore ? offset + paged.length : undefined,
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
