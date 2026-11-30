import { execFileSync } from 'node:child_process';
import { resolveRoot, toPosix, resolveSecurePath } from '../core/paths.js';
import { parseFileAsync } from '../parsers/index.js';
import { readFileSafe } from '../core/utils.js';
import type { CacheManager } from '../core/cache.js';
import type {
  ChangedSymbolsOptions,
  ChangedSymbolsOutput,
  ChangedFileSummary,
  ChangedSymbolDetail,
  SymbolInfo,
} from '../types/index.js';

const GIT_REF_REGEX = /^[a-zA-Z0-9_./^~@-]+$/;

function unquoteGitPath(pathStr: string): string {
  if (pathStr.startsWith('"') && pathStr.endsWith('"')) {
    return pathStr.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return pathStr;
}

function symKey(s: SymbolInfo): string {
  return `${s.parentSymbol ?? ''}:${s.kind}:${s.name}`;
}

function displaySymName(s: SymbolInfo): string {
  return s.parentSymbol ? `${s.parentSymbol}.${s.name}` : s.name;
}

/** Split a delimiter-separated list at nesting depth 0 (respecting (), {}, [], <>, quotes) */
function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < input.length) {
        current += input[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[' || ch === '<') depth++;
    else if (ch === ')' || ch === '}' || ch === ']' || ch === '>') depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function extractCallableParts(sig: string): { params: string[]; returnType: string } | null {
  const openIdx = sig.indexOf('(');
  if (openIdx === -1) return null;
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < sig.length; i++) {
    const ch = sig[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx === -1) return null;
  const paramStr = sig.slice(openIdx + 1, closeIdx).trim();
  const params = paramStr ? splitTopLevel(paramStr, ',') : [];
  const returnType = sig.slice(closeIdx + 1).replace(/\s+/g, ' ').trim();
  return { params, returnType };
}

function isOptionalParam(param: string): boolean {
  const trimmed = param.trim();
  if (trimmed.startsWith('...')) return true;
  // Check top-level `=` (default value) or `?` before `:`
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '(' || ch === '{' || ch === '[' || ch === '<') depth++;
    else if (ch === ')' || ch === '}' || ch === ']' || ch === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (ch === '=') return true;
      if (ch === '?' && (i + 1 === trimmed.length || trimmed[i + 1] === ':' || trimmed[i + 1] === ' ')) return true;
      if (ch === ':') {
        // Keep scanning for top-level `=` default value after type annotation
      }
    }
  }
  return false;
}

function normalizeParamBase(param: string): string {
  // Strip trailing default value and optional marker to compare core parameter compatibility
  return param.replace(/\s*=\s*[\s\S]*$/, '').replace(/\?\s*:/, ':').replace(/\s+/g, ' ').trim();
}

/** Determine whether a signature change on an exported symbol is actually breaking */
export function isBreakingSignatureChange(kind: SymbolInfo['kind'], oldSig: string, newSig: string): boolean {
  const normOld = oldSig.replace(/\s+/g, ' ').trim();
  const normNew = newSig.replace(/\s+/g, ' ').trim();
  if (normOld === normNew) return false;

  // Function / method: adding optional params or relaxing required -> optional is non-breaking
  if (kind === 'function' || kind === 'method') {
    const oldParts = extractCallableParts(normOld);
    const newParts = extractCallableParts(normNew);
    if (oldParts && newParts) {
      if (oldParts.returnType && newParts.returnType && oldParts.returnType !== newParts.returnType) {
        return true;
      }
      if (newParts.params.length < oldParts.params.length) {
        return true;
      }
      for (let i = 0; i < oldParts.params.length; i++) {
        const op = oldParts.params[i]!;
        const np = newParts.params[i]!;
        // Turning an optional param into a required param is breaking
        if (isOptionalParam(op) && !isOptionalParam(np)) return true;
        if (normalizeParamBase(op) !== normalizeParamBase(np)) return true;
      }
      // Every newly appended parameter must be optional/default/rest
      for (let i = oldParts.params.length; i < newParts.params.length; i++) {
        if (!isOptionalParam(newParts.params[i]!)) return true;
      }
      return false;
    }
  }

  // Union type widening (e.g. 'a' | 'b' => 'a' | 'b' | 'c') is additive / non-breaking
  if (kind === 'type' && !normOld.endsWith('…') && !normNew.endsWith('…')) {
    const eqOld = normOld.indexOf('=');
    const eqNew = normNew.indexOf('=');
    if (eqOld !== -1 && eqNew !== -1) {
      const rhsOld = normOld.slice(eqOld + 1).replace(/;$/, '').trim();
      const rhsNew = normNew.slice(eqNew + 1).replace(/;$/, '').trim();
      if (rhsOld.includes('|') && rhsNew.includes('|')) {
        const oldMembers = new Set(splitTopLevel(rhsOld, '|').map(m => m.trim()));
        const newMembers = new Set(splitTopLevel(rhsNew, '|').map(m => m.trim()));
        if ([...oldMembers].every(m => newMembers.has(m))) {
          return false;
        }
      }
    }
  }

  // Interface / struct field summary: adding only optional fields `{ a, b }` => `{ a, b, c? }` is non-breaking
  if ((kind === 'interface' || kind === 'struct') && !normOld.includes('…') && !normNew.includes('…')) {
    const mOld = normOld.match(/\{([^}]+)\}\s*$/);
    const mNew = normNew.match(/\{([^}]+)\}\s*$/);
    if (mOld && mNew) {
      const oldFields = mOld[1]!.split(',').map(f => f.trim()).filter(Boolean);
      const newFields = mNew[1]!.split(',').map(f => f.trim()).filter(Boolean);
      const newMap = new Map(newFields.map(f => [f.replace(/\?$/, ''), f.endsWith('?')]));
      let compatible = true;
      for (const ofield of oldFields) {
        const key = ofield.replace(/\?$/, '');
        const wasOpt = ofield.endsWith('?');
        if (!newMap.has(key) || (wasOpt && !newMap.get(key))) {
          compatible = false;
          break;
        }
      }
      if (compatible) {
        const oldKeys = new Set(oldFields.map(f => f.replace(/\?$/, '')));
        const addedRequired = newFields.some(f => !oldKeys.has(f.replace(/\?$/, '')) && !f.endsWith('?'));
        if (!addedRequired) return false;
      }
    }
  }

  return true;
}

export async function getChangedSymbols(
  root: string | undefined,
  cache: CacheManager,
  options: ChangedSymbolsOptions = {},
): Promise<ChangedSymbolsOutput> {
  const projectRoot = resolveRoot(root);
  const { stagedOnly = false, base } = options;

  if (base && (!GIT_REF_REGEX.test(base) || base.startsWith('-'))) {
    throw new Error(`Invalid git base reference: "${base}"`);
  }

  let branch = 'unknown';
  try {
    branch = execFileSync('git', ['-c', 'core.quotePath=false', 'rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return { branch: 'not-a-git-repo', changedFiles: [], totalFilesChanged: 0 };
  }

  const changedFiles: ChangedFileSummary[] = [];

  try {
    let gitArgs: string[];
    if (base) {
      gitArgs = ['diff', '--name-status', base];
    } else if (stagedOnly) {
      gitArgs = ['diff', '--cached', '--name-status'];
    } else {
      gitArgs = ['status', '--porcelain'];
    }

    const statusOutput = execFileSync('git', ['-c', 'core.quotePath=false', ...gitArgs], {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'ignore'],
    }).replace(/\r?\n$/, '');

    if (!statusOutput.trim()) {
      return { branch, changedFiles: [], totalFilesChanged: 0 };
    }

    const lines = statusOutput.split('\n');

    for (const line of lines) {
      if (!line.trim()) continue;

      let status: ChangedFileSummary['status'] = 'modified';
      let rawFilePath = '';

      if (base || stagedOnly) {
        const trimmed = line.trim();
        const parts = trimmed.split(/\s+/);
        const statusCode = parts[0] ?? 'M';
        rawFilePath = parts.slice(1).join(' ');

        if (statusCode.startsWith('A')) status = 'added';
        else if (statusCode.startsWith('D')) status = 'deleted';
        else if (statusCode.startsWith('R')) {
          status = 'modified';
          const renameParts = rawFilePath.split(/\s+/);
          rawFilePath = renameParts[renameParts.length - 1] ?? rawFilePath;
        } else status = 'modified';
      } else {
        const statusCode = line.slice(0, 2).trim();
        rawFilePath = line.slice(3).trim();
        if (rawFilePath.includes(' -> ')) {
          rawFilePath = rawFilePath.split(' -> ').pop()!.trim();
        }

        if (statusCode === '??') status = 'untracked';
        else if (statusCode === 'A' || statusCode === 'AM') status = 'added';
        else if (statusCode === 'D') status = 'deleted';
        else status = 'modified';
      }

      const filePath = unquoteGitPath(rawFilePath);

      if (!filePath.match(/\.(ts|tsx|js|jsx|py|go|rs|java|rb|php|c|cpp|h|hpp|cs|swift|kt|dart|zig|vue|svelte)$/i)) {
        continue;
      }

      let addedSymbols: string[] = [];
      let modifiedSymbols: string[] = [];
      let removedSymbols: string[] = [];
      const symbolChanges: ChangedSymbolDetail[] = [];

      let fullCurrentPath = '';
      try {
        fullCurrentPath = resolveSecurePath(projectRoot, filePath);
      } catch {
        continue;
      }

      // FIX: When stagedOnly is true, read the STAGED index blob (`git show :filePath`), NOT the working tree file!
      let currentContent: string | null = null;
      if (status !== 'deleted') {
        if (stagedOnly && !base) {
          try {
            currentContent = execFileSync('git', ['-c', 'core.quotePath=false', 'show', `:${filePath}`], {
              cwd: projectRoot,
              encoding: 'utf-8',
              stdio: ['pipe', 'pipe', 'ignore'],
            });
          } catch {
            currentContent = readFileSafe(fullCurrentPath);
          }
        } else {
          currentContent = readFileSafe(fullCurrentPath);
        }
      }

      let oldContent: string | null = null;
      if (status !== 'untracked') {
        try {
          const gitBase = base || 'HEAD';
          oldContent = execFileSync('git', ['-c', 'core.quotePath=false', 'show', `${gitBase}:${filePath}`], {
            cwd: projectRoot,
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'ignore'],
          });
        } catch {
          oldContent = null;
        }
      }

      if (currentContent !== null && oldContent !== null) {
        const currentParsed = await parseFileAsync(fullCurrentPath, currentContent);
        const oldParsed = await parseFileAsync(fullCurrentPath, oldContent);
        const currentLines = currentContent.split('\n');
        const oldLines = oldContent.split('\n');

        const oldSymMap = new Map(oldParsed.symbols.map(s => [symKey(s), s]));
        const newSymMap = new Map(currentParsed.symbols.map(s => [symKey(s), s]));

        for (const [key, sym] of newSymMap) {
          const old = oldSymMap.get(key);
          const disp = displaySymName(sym);
          if (!old) {
            addedSymbols.push(disp);
            symbolChanges.push({
              name: disp,
              kind: sym.kind,
              change: 'added',
              afterSignature: sym.signature,
            });
          } else if (old.signature !== sym.signature) {
            modifiedSymbols.push(disp);
            symbolChanges.push({
              name: disp,
              kind: sym.kind,
              change: 'modified',
              beforeSignature: old.signature,
              afterSignature: sym.signature,
              breaking: Boolean(old.exported) && isBreakingSignatureChange(sym.kind, old.signature, sym.signature),
            });
          } else if (old.endLine && sym.endLine && old.endLine >= old.line && sym.endLine >= sym.line) {
            const oldBody = oldLines.slice(old.line - 1, old.endLine).join('\n');
            const newBody = currentLines.slice(sym.line - 1, sym.endLine).join('\n');
            if (oldBody !== newBody) {
              modifiedSymbols.push(disp);
              symbolChanges.push({
                name: disp,
                kind: sym.kind,
                change: 'modified',
                beforeSignature: old.signature,
                afterSignature: sym.signature,
                breaking: false,
              });
            }
          } else if (old.line !== sym.line) {
            modifiedSymbols.push(disp);
          }
        }

        for (const [key, old] of oldSymMap) {
          if (!newSymMap.has(key)) {
            const disp = displaySymName(old);
            removedSymbols.push(disp);
            symbolChanges.push({
              name: disp,
              kind: old.kind,
              change: 'removed',
              beforeSignature: old.signature,
              breaking: Boolean(old.exported),
            });
          }
        }
      } else if (currentContent !== null && (status === 'added' || status === 'untracked')) {
        const parsed = await parseFileAsync(fullCurrentPath, currentContent);
        addedSymbols = parsed.symbols.map(displaySymName);
        for (const s of parsed.symbols) {
          symbolChanges.push({
            name: displaySymName(s),
            kind: s.kind,
            change: 'added',
            afterSignature: s.signature,
          });
        }
      } else if (oldContent !== null && status === 'deleted') {
        const parsed = await parseFileAsync(fullCurrentPath, oldContent);
        removedSymbols = parsed.symbols.map(displaySymName);
        for (const s of parsed.symbols) {
          symbolChanges.push({
            name: displaySymName(s),
            kind: s.kind,
            change: 'removed',
            beforeSignature: s.signature,
            breaking: Boolean(s.exported),
          });
        }
      }

      changedFiles.push({
        file: toPosix(filePath),
        status,
        addedSymbols,
        modifiedSymbols,
        removedSymbols,
        symbolChanges: symbolChanges.length > 0 ? symbolChanges : undefined,
      });
    }
  } catch {
    // Fail gracefully
  }

  return {
    branch,
    changedFiles,
    totalFilesChanged: changedFiles.length,
  };
}
