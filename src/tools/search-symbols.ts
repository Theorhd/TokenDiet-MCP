import { resolveRoot, toPosix } from '../core/paths.js';
import { walk, SOURCE_LANGS } from '../core/walker.js';
import { parseFile, treeSitterManager } from '../parsers/index.js';
import { readFileSafe } from '../core/utils.js';
import { ensureFreshIndex } from '../core/sync.js';
import type { SearchOutput, SearchResult, SymbolKind } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface SearchSymbolsOptions {
  query: string;
  kind?: string;
  language?: string;
  filePattern?: string;
  limit?: number;
  offset?: number;
}

export async function searchSymbols(
  root: string | undefined,
  cache: CacheManager,
  options: SearchSymbolsOptions,
): Promise<SearchOutput> {
  const projectRoot = resolveRoot(root);
  const {
    query,
    kind,
    language,
    filePattern,
    limit = 30,
    offset = 0,
  } = options;

  await ensureFreshIndex(projectRoot, cache);

  // Support optional `*` glob wildcards in query (e.g. `get*` -> prefix match)
  const hasGlob = query.includes('*');
  const cleanQuery = hasGlob ? query.replace(/\*+/g, '') : query;
  const queryGlobRegex = hasGlob
    ? new RegExp('^' + query.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i')
    : null;

  const isIndexed = !!cache.getIndexedAt();

  if (isIndexed) {
    const cachedResults = cache.searchSymbols(cleanQuery, kind, (limit + offset) * 5, filePattern);
    let matches: SearchResult[] = cachedResults.map(r => ({
      name: r.name,
      kind: r.kind as SymbolKind,
      file: toPosix(r.file),
      line: r.line,
      parentSymbol: r.parentSymbol,
      signature: r.signature,
      doc: r.doc || undefined,
    }));

    if (queryGlobRegex) {
      matches = matches.filter(m => queryGlobRegex.test(m.name));
    }

    if (language) {
      matches = matches.filter(m => {
        const ext = m.file.split('.').pop()?.toLowerCase();
        return ext && isLanguageMatch(ext, language);
      });
    }

    if (filePattern) {
      const regexPattern = '^' + toPosix(filePattern).replace(/\*\*/g, '___DOUBLESTAR___').replace(/\*/g, '[^/]*').replace(/___DOUBLESTAR___/g, '.*') + '$';
      const pattern = new RegExp(regexPattern, 'i');
      matches = matches.filter(m => pattern.test(m.file));
    }

    const qLower = cleanQuery.toLowerCase();
    matches.sort((a, b) => {
      const aName = a.name.toLowerCase();
      const bName = b.name.toLowerCase();
      if (aName === qLower && bName !== qLower) return -1;
      if (bName === qLower && aName !== qLower) return 1;
      if (aName.startsWith(qLower) && !bName.startsWith(qLower)) return -1;
      if (bName.startsWith(qLower) && !aName.startsWith(qLower)) return 1;
      return a.file.localeCompare(b.file) || a.line - b.line;
    });

    const totalMatches = matches.length;
    const paged = matches.slice(offset, offset + limit);
    const remaining = Math.max(0, totalMatches - (offset + paged.length));

    return {
      matches: paged,
      totalMatches,
      truncated: remaining,
      nextOffset: remaining > 0 ? offset + paged.length : undefined,
    };
  }

  // Fallback only when database is NOT indexed yet (e.g. mock cache)
  const result = walk(projectRoot, { maxDepth: 8, includeTests: true });
  const sourceFiles = result.entries.filter(e => !e.isDir && SOURCE_LANGS.has(e.lang));
  try {
    await treeSitterManager.ensureLanguagesForFiles(sourceFiles.map(f => f.path));
  } catch {}

  const allMatches: SearchResult[] = [];
  const queryLower = cleanQuery.toLowerCase();

  for (const file of sourceFiles) {
    if (language && !isLanguageMatch(file.lang, language)) continue;
    if (filePattern) {
      const regexPattern = '^' + toPosix(filePattern).replace(/\*\*/g, '___DOUBLESTAR___').replace(/\*/g, '[^/]*').replace(/___DOUBLESTAR___/g, '.*') + '$';
      const pattern = new RegExp(regexPattern, 'i');
      if (!pattern.test(file.relative)) continue;
    }

    const content = readFileSafe(file.path);
    if (!content) continue;

    const parsed = parseFile(file.path, content);

    for (const sym of parsed.symbols) {
      const matched = queryGlobRegex
        ? queryGlobRegex.test(sym.name)
        : sym.name.toLowerCase().includes(queryLower);
      if (matched) {
        if (kind && kind !== 'all' && sym.kind !== kind) continue;
        allMatches.push({
          name: sym.name,
          kind: sym.kind,
          file: toPosix(file.relative),
          line: sym.line,
          parentSymbol: sym.parentSymbol,
          signature: sym.signature,
          doc: sym.doc || undefined,
        });
      }
    }

    if (allMatches.length >= (limit + offset) * 3) break;
  }

  allMatches.sort((a, b) => {
    const aName = a.name.toLowerCase();
    const bName = b.name.toLowerCase();
    if (aName === queryLower && bName !== queryLower) return -1;
    if (bName === queryLower && aName !== queryLower) return 1;
    if (aName.startsWith(queryLower) && !bName.startsWith(queryLower)) return -1;
    if (bName.startsWith(queryLower) && !aName.startsWith(queryLower)) return 1;
    return a.file.localeCompare(b.file) || a.line - b.line;
  });

  const totalMatches = allMatches.length;
  const paged = allMatches.slice(offset, offset + limit);
  const remaining = Math.max(0, totalMatches - (offset + paged.length));

  return {
    matches: paged,
    totalMatches,
    truncated: remaining,
    nextOffset: remaining > 0 ? offset + paged.length : undefined,
  };
}

function isLanguageMatch(ext: string, lang: string): boolean {
  const map: Record<string, string[]> = {
    typescript: ['ts', 'tsx', 'mts', 'cts'],
    javascript: ['js', 'jsx', 'mjs', 'cjs'],
    python: ['py', 'pyi'],
    go: ['go'],
    rust: ['rs'],
    java: ['java'],
    c_sharp: ['cs'],
    ruby: ['rb', 'erb'],
    php: ['php'],
    c: ['c', 'h'],
    cpp: ['cpp', 'cc', 'cxx', 'hpp'],
    swift: ['swift'],
    kotlin: ['kt', 'kts'],
    dart: ['dart'],
    zig: ['zig'],
  };
  return (map[lang] ?? [lang]).includes(ext);
}
