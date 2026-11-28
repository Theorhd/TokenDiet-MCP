import { statSync } from 'node:fs';
import { parseFileAsync } from '../parsers/index.js';
import { resolveRoot, displayPath, resolveSecurePath } from '../core/paths.js';
import { readFileSafe, computeContentHash, normalizeLang, ENV } from '../core/utils.js';
import type { FileOverview, SymbolInfo, ExportInfo } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface FileOverviewOptions {
  path: string;
  detail?: 'signatures' | 'names' | 'bodies';
  maxSymbols?: number;
}

const TREE_SITTER_SHORT_LANGS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'cs', 'rb', 'php',
  'c', 'cpp', 'swift', 'kt', 'dart', 'zig', 'scala', 'ex',
]);

function applyDetail(
  rawSymbols: SymbolInfo[],
  detail: 'signatures' | 'names' | 'bodies',
  filePath: string,
  existingContent?: string,
): SymbolInfo[] {
  if (detail === 'names') {
    return rawSymbols.map(s => ({ ...s, signature: '', doc: '' }));
  }
  if (detail === 'bodies') {
    const content = existingContent ?? readFileSafe(filePath);
    if (content) {
      const lines = content.split('\n');
      return rawSymbols.map(s => {
        const startIdx = Math.max(0, s.line - 1);
        const bodyLines = lines.slice(startIdx, startIdx + 10).join('\n').slice(0, 200);
        return { ...s, doc: s.doc || bodyLines.slice(0, 100) };
      });
    }
  }
  return rawSymbols;
}

export async function getFileOverview(
  root: string | undefined,
  cache: CacheManager,
  options: FileOverviewOptions,
): Promise<FileOverview> {
  const projectRoot = resolveRoot(root);
  const filePath = resolveSecurePath(projectRoot, options.path);
  const { detail = 'signatures', maxSymbols = 100 } = options;

  let stats: { mtimeMs: number; size: number };
  try {
    stats = statSync(filePath);
  } catch {
    throw new Error(`File not found: ${filePath}`);
  }

  const relPath = displayPath(projectRoot, filePath);
  const floorMtime = Math.floor(stats.mtimeMs);

  // Check both mtime AND size + precision upgrade eligibility
  const unchanged = cache.isFileUnchanged
    ? cache.isFileUnchanged(relPath, floorMtime, stats.size, false)
    : cache.getFileMtime(relPath) === floorMtime;

  if (unchanged) {
    const cached = cache.getFileOverview(relPath);
    const canonicalLang = cached ? normalizeLang(cached.lang) : '';
    const canUpgradeToFull =
      !ENV.disableTreeSitter &&
      cached?.precision === 'approx' &&
      TREE_SITTER_SHORT_LANGS.has(canonicalLang);

    if (cached && !canUpgradeToFull) {
      const symbols = applyDetail(cached.symbols, detail, filePath);
      const exportedSymbols: ExportInfo[] = symbols
        .filter(s => s.exported)
        .map(s => ({ ...s, kind: s.kind as ExportInfo['kind'] }));

      // Include persisted re-exports in exports list too!
      if (cached.reExports) {
        for (const re of cached.reExports) {
          if (!re.isStar && !exportedSymbols.some(e => e.name === re.exportedAs)) {
            exportedSymbols.push({
              name: re.exportedAs,
              kind: 'const',
              line: re.line,
              signature: detail === 'names' ? '' : `export { ${re.exportedAs} } from '${re.from}'`.slice(0, 90),
              doc: '',
              exported: true,
            });
          }
        }
      }

      return {
        file: relPath,
        language: canonicalLang,
        purpose: cached.purpose,
        lines: cached.lines,
        bytes: cached.bytes,
        lastModified: new Date(stats.mtimeMs).toISOString(),
        imports: cached.imports,
        exports: exportedSymbols,
        reExports: cached.reExports && cached.reExports.length > 0 ? cached.reExports : undefined,
        symbols: symbols.slice(0, maxSymbols),
        precision: cached.precision as 'full' | 'approx',
      };
    }
  }

  const content = readFileSafe(filePath);
  if (content === null) {
    throw new Error(`Cannot read file: ${filePath}`);
  }

  // Lazy-load ONLY the WASM grammar needed for this single file!
  const parsed = await parseFileAsync(filePath, content);
  const canonicalLang = normalizeLang(parsed.language);

  cache.upsertFile(
    relPath,
    floorMtime,
    stats.size,
    canonicalLang,
    parsed.tier ?? 'regex',
    parsed.lines,
    parsed.bytes,
    parsed.precision,
    parsed.symbols,
    parsed.imports,
    parsed.purpose,
    {
      contentHash: computeContentHash(content),
      reExports: parsed.reExports,
      calls: parsed.calls,
    },
  );

  const symbols = applyDetail(parsed.symbols, detail, filePath, content);
  const exportedSymbols: ExportInfo[] = symbols
    .filter(s => s.exported)
    .map(s => ({
      name: s.name,
      kind: s.kind as ExportInfo['kind'],
      line: s.line,
      endLine: s.endLine,
      parentSymbol: s.parentSymbol,
      signature: s.signature,
      doc: s.doc,
      exported: true,
    }));

  if (parsed.reExports) {
    for (const re of parsed.reExports) {
      if (!re.isStar && !exportedSymbols.some(e => e.name === re.exportedAs)) {
        exportedSymbols.push({
          name: re.exportedAs,
          kind: 'const',
          line: re.line,
          signature: detail === 'names' ? '' : `export { ${re.exportedAs} } from '${re.from}'`.slice(0, 90),
          doc: '',
          exported: true,
        });
      }
    }
  }

  return {
    file: relPath,
    language: canonicalLang,
    purpose: parsed.purpose,
    lines: parsed.lines,
    bytes: parsed.bytes,
    lastModified: new Date(stats.mtimeMs).toISOString(),
    imports: parsed.imports,
    exports: exportedSymbols,
    reExports: parsed.reExports && parsed.reExports.length > 0 ? parsed.reExports : undefined,
    symbols: symbols.slice(0, maxSymbols),
    precision: parsed.precision,
  };
}
