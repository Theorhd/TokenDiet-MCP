import { resolveRoot, displayPath, resolveSecurePath } from '../core/paths.js';
import { readFileSafe } from '../core/utils.js';
import { parseFileAsync } from '../parsers/index.js';
import { detectLanguage } from '../core/walker.js';
import type { FoldedFileOutput, SymbolKind } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface FoldedFileOptions {
  path: string;
  unfoldSymbols?: string[];
}

/** Container kinds whose inner members should stay visible while their method bodies fold */
const CONTAINER_KINDS = new Set<SymbolKind>([
  'class', 'interface', 'type', 'enum', 'struct', 'trait', 'module', 'namespace',
]);

export async function getFoldedFile(
  root: string | undefined,
  cache: CacheManager,
  options: FoldedFileOptions,
): Promise<FoldedFileOutput> {
  const projectRoot = resolveRoot(root);
  const filePath = resolveSecurePath(projectRoot, options.path);
  const { unfoldSymbols = [] } = options;

  const content = readFileSafe(filePath);
  if (content === null) {
    throw new Error(`File not found: ${filePath}`);
  }

  const lines = content.split('\n');
  const totalLines = lines.length;
  const parsed = await parseFileAsync(filePath, content);
  const unfoldSet = new Set(unfoldSymbols);
  const isPython = filePath.endsWith('.py') || filePath.endsWith('.pyi');

  const isUnfolded = (name: string, parent?: string): boolean => {
    if (unfoldSet.has(name)) return true;
    if (parent && (unfoldSet.has(`${parent}.${name}`) || unfoldSet.has(`${parent}::${name}`))) return true;
    return false;
  };

  // Check which containers have child methods parsed — if a container has child methods, fold its methods instead of collapsing the entire class!
  const containersWithMethods = new Set<string>();
  for (const sym of parsed.symbols) {
    if (sym.parentSymbol) {
      containersWithMethods.add(sym.parentSymbol);
    }
  }

  const foldRanges: Array<{ start: number; end: number; symbol: string; linesCount: number }> = [];

  for (const sym of parsed.symbols) {
    if (isUnfolded(sym.name, sym.parentSymbol)) {
      continue;
    }

    // Never collapse types/interfaces/enums/structs/traits/modules, or classes that have methods (or unfolded child methods)
    if (CONTAINER_KINDS.has(sym.kind)) {
      if (sym.kind !== 'class') continue;
      if (containersWithMethods.has(sym.name)) continue;
      // Also never collapse a class if any unfoldSymbol belongs to it
      const hasUnfoldedMember = parsed.symbols.some(
        child => child.parentSymbol === sym.name && isUnfolded(child.name, child.parentSymbol),
      );
      if (hasUnfoldedMember) continue;
    }

    const startLineIdx = sym.line - 1;
    let endLineIdx = startLineIdx;

    // Never fall through to brace-counting on single-line declarations (e.g. `export const SCHEMA_VERSION = 2;`)!
    if (sym.endLine !== undefined) {
      if (sym.endLine <= sym.line + 1) continue;
      endLineIdx = Math.min(lines.length - 1, sym.endLine - 1);
    } else if (sym.kind === 'const' || sym.kind === 'let' || sym.kind === 'var') {
      // Regex fallback without endLine: only fold const if it actually opens a block on the same line
      const firstLine = lines[startLineIdx] ?? '';
      if (!firstLine.includes('{')) continue;
      endLineIdx = findBraceEnd(lines, startLineIdx);
    } else if (isPython) {
      const startIndent = lines[startLineIdx]?.search(/\S/) ?? 0;
      for (let i = startLineIdx + 1; i < lines.length; i++) {
        const line = lines[i] ?? '';
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const indent = line.search(/\S/);
        if (indent <= startIndent) break;
        endLineIdx = i;
      }
    } else {
      endLineIdx = findBraceEnd(lines, startLineIdx);
    }

    // Find the actual header end line (prefer AST bodyStartLine; fallback respects balanced parens & inline object return types!)
    let headerEndIdx = startLineIdx;
    if (sym.bodyStartLine !== undefined && sym.bodyStartLine >= sym.line && sym.bodyStartLine - 1 <= endLineIdx) {
      headerEndIdx = sym.bodyStartLine - 1;
    } else if (!isPython) {
      headerEndIdx = findBodyHeaderEnd(lines, startLineIdx, endLineIdx, sym.kind === 'function' || sym.kind === 'method');
    } else {
      for (let i = startLineIdx; i <= Math.min(endLineIdx, startLineIdx + 8); i++) {
        if ((lines[i] ?? '').trimEnd().endsWith(':')) {
          headerEndIdx = i;
          break;
        }
      }
    }

    if (endLineIdx > headerEndIdx + 1) {
      foldRanges.push({
        start: headerEndIdx,
        end: endLineIdx,
        symbol: sym.name,
        linesCount: endLineIdx - headerEndIdx,
      });
    }
  }

  foldRanges.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

  const outputLines: string[] = [];
  let currentIdx = 0;
  let foldedLinesCount = 0;

  for (const range of foldRanges) {
    if (range.start < currentIdx) continue;

    while (currentIdx <= range.start) {
      outputLines.push(lines[currentIdx] ?? '');
      currentIdx++;
    }

    const lastLine = lines[range.end] ?? '';
    const hasClosingDelimiter = !isPython && /^\s*(?:\}|\]|\)|`)/.test(lastLine);
    const innerFoldedCount = hasClosingDelimiter ? Math.max(1, range.end - range.start - 1) : range.end - range.start;
    foldedLinesCount += innerFoldedCount;

    if (isPython) {
      const indent = ' '.repeat((lines[range.start]?.search(/\S/) ?? 0) + 4);
      outputLines.push(`${indent}... # [${innerFoldedCount} lines folded]`);
    } else {
      const indent = ' '.repeat((lines[range.start]?.search(/\S/) ?? 0) + 2);
      outputLines.push(`${indent}/* ... ${innerFoldedCount} lines folded */`);
      if (hasClosingDelimiter) {
        outputLines.push(lastLine);
      }
    }

    currentIdx = range.end + 1;
  }

  while (currentIdx < lines.length) {
    outputLines.push(lines[currentIdx] ?? '');
    currentIdx++;
  }

  return {
    file: displayPath(projectRoot, filePath),
    language: detectLanguage(filePath),
    totalLines,
    foldedLines: foldedLinesCount,
    content: outputLines.join('\n'),
  };
}

function findBodyHeaderEnd(lines: string[], startLineIdx: number, endLineIdx: number, isCallable: boolean): number {
  const maxScan = Math.min(endLineIdx, startLineIdx + 16);
  if (!isCallable) {
    for (let i = startLineIdx; i <= maxScan; i++) {
      if ((lines[i] ?? '').includes('{')) return i;
    }
    return startLineIdx;
  }

  let parenDepth = 0;
  let seenParen = false;
  let returnTypeBraceDepth = 0;
  let sawColonAfterParen = false;

  for (let i = startLineIdx; i <= maxScan; i++) {
    const line = (lines[i] ?? '').replace(/\/\/.*$/, '');
    for (let c = 0; c < line.length; c++) {
      const ch = line[c]!;
      if (ch === '(') {
        parenDepth++;
        seenParen = true;
      } else if (ch === ')') {
        if (parenDepth > 0) parenDepth--;
      } else if (seenParen && parenDepth === 0) {
        if (ch === ':' && returnTypeBraceDepth === 0) {
          sawColonAfterParen = true;
        } else if (ch === '{') {
          if (sawColonAfterParen && returnTypeBraceDepth === 0) {
            returnTypeBraceDepth = 1;
            sawColonAfterParen = false;
          } else if (returnTypeBraceDepth > 0) {
            returnTypeBraceDepth++;
          } else {
            return i;
          }
        } else if (ch === '}' && returnTypeBraceDepth > 0) {
          returnTypeBraceDepth--;
        }
      }
    }
  }
  return startLineIdx;
}

function findBraceEnd(lines: string[], startLineIdx: number): number {
  let braceCount = 0;
  let started = false;
  let endLineIdx = startLineIdx;

  for (let i = startLineIdx; i < lines.length; i++) {
    let line = lines[i] ?? '';
    const commentIdx = line.indexOf('//');
    if (commentIdx !== -1) line = line.slice(0, commentIdx);
    for (let c = 0; c < line.length; c++) {
      if (line[c] === '{') {
        braceCount++;
        started = true;
      } else if (line[c] === '}') {
        braceCount--;
        if (started && braceCount <= 0) {
          return i;
        }
      }
    }
    if (started && braceCount <= 0) return i;
    endLineIdx = i;
  }

  return started ? endLineIdx : startLineIdx;
}
