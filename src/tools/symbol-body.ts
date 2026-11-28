import { statSync } from 'node:fs';
import { resolveRoot, displayPath, resolveSecurePath } from '../core/paths.js';
import { readFileSafe } from '../core/utils.js';
import { parseFileAsync } from '../parsers/index.js';
import type { SymbolBodyOutput, SymbolInfo } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface SymbolBodyOptions {
  path: string;
  symbol: string;
  maxLines?: number;
  lineNumbers?: boolean;
}

function matchSymbol(symbols: SymbolInfo[], targetName: string): SymbolInfo | undefined {
  // 1. Qualified match: `ClassName.methodName` or `Struct::methodName`
  const sepMatch = targetName.match(/^([^.:]+)(?:\.|::)(.+)$/);
  if (sepMatch) {
    const [, parent, name] = sepMatch;
    const exactQual = symbols.find(s => s.parentSymbol === parent && s.name === name);
    if (exactQual) return exactQual;
  }

  // 2. Exact unqualified match (prefer top-level before nested method)
  const topExact = symbols.find(s => s.name === targetName && !s.parentSymbol);
  if (topExact) return topExact;

  const anyExact = symbols.find(s => s.name === targetName);
  if (anyExact) return anyExact;

  // 3. Suffix fallback (e.g. Go/Rust formatted names)
  return symbols.find(s => s.name.endsWith(`.${targetName}`) || s.name.endsWith(`::${targetName}`));
}

export async function getSymbolBody(
  root: string | undefined,
  cache: CacheManager,
  options: SymbolBodyOptions,
): Promise<SymbolBodyOutput> {
  const projectRoot = resolveRoot(root);
  const filePath = resolveSecurePath(projectRoot, options.path);
  const { symbol: targetName, maxLines = 150, lineNumbers = false } = options;

  const content = readFileSafe(filePath);
  if (content === null) {
    throw new Error(`File not found: ${filePath}`);
  }

  const relPath = displayPath(projectRoot, filePath);
  const lines = content.split('\n');

  // Cache-first symbol lookup (avoids re-parsing unchanged files!)
  let symbols: SymbolInfo[] | null = null;
  try {
    const st = statSync(filePath);
    if (cache && typeof cache.isFileUnchanged === 'function' && cache.isFileUnchanged(relPath, Math.floor(st.mtimeMs), st.size)) {
      const cached = cache.getFileOverview(relPath);
      if (cached && cached.symbols.length > 0) {
        symbols = cached.symbols;
      }
    }
  } catch {
    // Fallback to parse
  }

  if (!symbols) {
    const parsed = await parseFileAsync(filePath, content);
    symbols = parsed.symbols;
  }

  const targetSym = matchSymbol(symbols, targetName);
  if (!targetSym) {
    throw new Error(`Symbol '${targetName}' not found in ${options.path}`);
  }

  const startLineIdx = targetSym.line - 1;
  const isPython = filePath.endsWith('.py') || filePath.endsWith('.pyi');

  let endLineIdx = startLineIdx + 1;

  if (targetSym.endLine !== undefined && targetSym.endLine >= targetSym.line) {
    endLineIdx = Math.min(lines.length, targetSym.endLine);
  } else if (isPython) {
    const startIndent = lines[startLineIdx]?.search(/\S/) ?? 0;
    endLineIdx = startLineIdx + 1;
    for (let i = startLineIdx + 1; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        endLineIdx = i + 1;
        continue;
      }
      const indent = line.search(/\S/);
      if (indent <= startIndent) break;
      endLineIdx = i + 1;
    }
  } else {
    let braceCount = 0;
    let started = false;
    for (let i = startLineIdx; i < lines.length; i++) {
      let line = lines[i] ?? '';
      const commentIdx = line.indexOf('//');
      if (commentIdx !== -1) line = line.slice(0, commentIdx);
      for (let c = 0; c < line.length; c++) {
        const char = line[c];
        if (char === '{') {
          braceCount++;
          started = true;
        } else if (char === '}') {
          braceCount--;
          if (started && braceCount <= 0) {
            endLineIdx = i + 1;
            break;
          }
        }
      }
      if (started && braceCount <= 0) {
        endLineIdx = i + 1;
        break;
      }
      endLineIdx = i + 1;
      if (!started && line.trim().endsWith(';')) {
        break;
      }
    }
  }

  // Include preceding doc comments if any
  let docStartLineIdx = startLineIdx;
  for (let i = startLineIdx - 1; i >= Math.max(0, startLineIdx - 15); i--) {
    const prevLine = (lines[i] ?? '').trim();
    if (
      prevLine.startsWith('*') || prevLine.startsWith('/**') || prevLine.startsWith('*/') ||
      prevLine.startsWith('//') || prevLine.startsWith('///') || prevLine.startsWith('#') ||
      prevLine.startsWith('@')
    ) {
      docStartLineIdx = i;
    } else {
      break;
    }
  }

  const selectedLines = lines.slice(docStartLineIdx, endLineIdx);
  const formatLine = (l: string, idx: number) => (lineNumbers ? `${docStartLineIdx + idx + 1}: ${l}` : l);

  let truncated: string | undefined;
  let bodyText: string;

  if (selectedLines.length > maxLines) {
    bodyText =
      selectedLines.slice(0, maxLines).map(formatLine).join('\n') +
      `\n// ... [truncated: ${selectedLines.length - maxLines} lines omitted]`;
    truncated = `Body truncated at ${maxLines} lines (total: ${selectedLines.length})`;
  } else {
    bodyText = selectedLines.map(formatLine).join('\n');
  }

  return {
    file: relPath,
    symbol: targetSym.name,
    kind: targetSym.kind,
    parentSymbol: targetSym.parentSymbol,
    line: docStartLineIdx + 1,
    endLine: endLineIdx,
    signature: targetSym.signature,
    doc: targetSym.doc,
    body: bodyText,
    _truncated: truncated,
  };
}
