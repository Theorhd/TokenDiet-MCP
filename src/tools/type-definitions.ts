import { resolveRoot, displayPath, resolveSecurePath, toPosix } from '../core/paths.js';
import { walk, SOURCE_LANGS } from '../core/walker.js';
import { readFileSafe } from '../core/utils.js';
import { parseFile, treeSitterManager } from '../parsers/index.js';
import { ensureFreshIndex } from '../core/sync.js';
import type { TypeDefinitionsOutput, TypeDefItem, SymbolKind } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface TypeDefinitionsOptions {
  path?: string;
  limit?: number;
  offset?: number;
}

const TYPE_KINDS = new Set<SymbolKind>(['interface', 'type', 'enum', 'struct', 'trait']);

export async function getTypeDefinitions(
  root: string | undefined,
  cache: CacheManager,
  options: TypeDefinitionsOptions = {},
): Promise<TypeDefinitionsOutput> {
  const projectRoot = resolveRoot(root);
  const { path: rawTargetPath, limit = 50, offset = 0 } = options;
  let targetPath: string | undefined;
  if (rawTargetPath) {
    const resolved = resolveSecurePath(projectRoot, rawTargetPath);
    targetPath = toPosix(displayPath(projectRoot, resolved)).replace(/\/$/, '');
  }

  await ensureFreshIndex(projectRoot, cache);

  const results: TypeDefItem[] = [];
  const indexedAt = cache.getIndexedAt();

  if (indexedAt) {
    for (const kind of TYPE_KINDS) {
      const symbols = cache.searchSymbols('', kind, (limit + offset) * 5);
      for (const sym of symbols) {
        const symFile = toPosix(sym.file);
        if (targetPath && !symFile.startsWith(targetPath + '/') && symFile !== targetPath) {
          continue;
        }
        results.push({
          name: sym.name,
          kind: sym.kind as SymbolKind,
          file: sym.file,
          line: sym.line,
          signature: sym.signature,
          doc: sym.doc,
        });
      }
    }
  } else {
    const walkResult = walk(projectRoot, { maxDepth: 8, includeTests: false });
    const sourceFiles = walkResult.entries.filter(e => !e.isDir && SOURCE_LANGS.has(e.lang));
    try {
      await treeSitterManager.ensureLanguagesForFiles(sourceFiles.map(f => f.path));
    } catch {}

    for (const file of sourceFiles) {
      const rel = toPosix(file.relative);
      if (targetPath && !rel.startsWith(targetPath + '/') && rel !== targetPath) {
        continue;
      }

      const content = readFileSafe(file.path);
      if (!content) continue;

      const parsed = parseFile(file.path, content);
      for (const sym of parsed.symbols) {
        if (TYPE_KINDS.has(sym.kind)) {
          results.push({
            name: sym.name,
            kind: sym.kind,
            file: file.relative,
            line: sym.line,
            signature: sym.signature,
            doc: sym.doc,
          });
        }
      }
    }
  }

  const seen = new Set<string>();
  const uniqueTypes = results.filter(t => {
    const key = `${t.file}:${t.name}:${t.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  uniqueTypes.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

  const totalTypes = uniqueTypes.length;
  const types = uniqueTypes.slice(offset, offset + limit);
  const hasMore = offset + types.length < totalTypes;

  return {
    types,
    totalTypes,
    nextOffset: hasMore ? offset + types.length : undefined,
    _truncated: hasMore ? `Showing ${types.length} of ${totalTypes} types (offset ${offset}). Use 'offset' or 'path' to narrow down.` : undefined,
  };
}
