import { walk, countLines, type WalkResult, type WalkEntry } from '../core/walker.js';
import { resolveRoot, displayPath, toPosix, resolveSecurePath } from '../core/paths.js';
import { formatBytes } from '../core/utils.js';
import type { CacheManager } from '../core/cache.js';

export interface DirectoryTreeOptions {
  path?: string;
  depth?: number;
  dirsOnly?: boolean;
  includeTests?: boolean;
  maxEntries?: number;
  format?: 'text' | 'json';
  preWalk?: WalkResult;
}

interface DirNode {
  name: string;
  files: { name: string; path: string; size: number; lang: string; loc: number }[];
  dirs: Map<string, DirNode>;
  totalFiles: number;
  totalLoc: number;
}

function isTestEntry(relPath: string): boolean {
  const name = relPath.split('/').pop() ?? relPath;
  const firstSeg = relPath.split('/')[0];
  return (
    name === 'test' || name === 'tests' || name === '__tests__' || name === 'spec' ||
    name.includes('.test.') || name.includes('.spec.') ||
    name.endsWith('_test.go') || (name.startsWith('test_') && name.endsWith('.py')) ||
    relPath.includes('/test/') || relPath.includes('/tests/') || relPath.includes('/__tests__/') ||
    firstSeg === 'test' || firstSeg === 'tests' || firstSeg === '__tests__'
  );
}

export async function getDirectoryTree(
  root: string | undefined,
  cache: CacheManager,
  options: DirectoryTreeOptions = {},
): Promise<string> {
  const projectRoot = resolveRoot(root);
  const {
    path: subPath,
    depth = 3,
    dirsOnly = false,
    includeTests = true,
    maxEntries = 200,
    format = 'text',
    preWalk,
  } = options;

  // Wire the previously-ignored `path` option securely!
  let targetRoot = projectRoot;
  let subPrefix = '';
  if (subPath) {
    targetRoot = resolveSecurePath(projectRoot, subPath);
    subPrefix = toPosix(displayPath(projectRoot, targetRoot)).replace(/\/$/, '');
  }

  let entries: WalkEntry[];
  let skipped = 0;
  let partial = false;

  if (preWalk && !subPath) {
    entries = [];
    for (const e of preWalk.entries) {
      if (dirsOnly && !e.isDir) continue;
      if (!includeTests && isTestEntry(e.relative)) continue;
      const segDepth = e.relative.split('/').length - 1;
      if (segDepth > depth) continue;
      if (entries.length >= maxEntries) {
        partial = true;
        break;
      }
      entries.push(e);
    }
    skipped = preWalk.skipped;
  } else {
    const result = walk(targetRoot, {
      maxDepth: depth,
      includeTests,
      dirsOnly,
      maxFiles: maxEntries,
    });
    entries = result.entries;
    skipped = result.skipped;
    partial = result.partial;
  }

  // Memoize line counts so every file is read AT MOST ONCE (fixes O(N*depth) disk reads!)
  const locCache = new Map<string, number>();
  try {
    for (const f of cache.getAllFiles()) {
      if (f.lines > 0) {
        locCache.set(toPosix(f.path), f.lines);
      }
    }
  } catch {
    // Ignore cache read failure
  }

  const getLoc = (absPath: string): number => {
    const rel = toPosix(displayPath(projectRoot, absPath));
    const hit = locCache.get(rel);
    if (hit !== undefined) return hit;
    const loc = countLines(absPath);
    locCache.set(rel, loc);
    return loc;
  };

  const treeRoot = buildTreeWithAggregates(entries, getLoc);
  const displayRootName = subPrefix || (targetRoot.split('/').pop() ?? targetRoot);

  if (format === 'json') {
    return JSON.stringify({
      tree: nodeToJson(treeRoot, 0, depth),
      _partial: partial || undefined,
      _truncated: partial ? `${skipped} entries skipped` : undefined,
    });
  }

  return buildTextTree(treeRoot, entries, displayRootName, depth, partial, getLoc);
}

function buildTreeWithAggregates(
  entries: WalkEntry[],
  getLoc: (absPath: string) => number,
): DirNode {
  const root: DirNode = { name: '', files: [], dirs: new Map(), totalFiles: 0, totalLoc: 0 };

  for (const entry of entries) {
    if (entry.relative === '' || entry.relative === '.') continue;
    const parts = entry.relative.split('/');

    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? '';
      if (i === parts.length - 1 && !entry.isDir) {
        current.files.push({
          name: part,
          path: entry.path,
          size: entry.size,
          lang: entry.lang,
          loc: getLoc(entry.path),
        });
      } else if (entry.isDir || i < parts.length - 1) {
        if (!current.dirs.has(part)) {
          current.dirs.set(part, { name: part, files: [], dirs: new Map(), totalFiles: 0, totalLoc: 0 });
        }
        current = current.dirs.get(part)!;
      }
    }
  }

  // Single O(N) bottom-up pass for recursive fileCount & totalLoc
  const computeTotals = (node: DirNode): { files: number; loc: number } => {
    let files = node.files.length;
    let loc = node.files.reduce((s, f) => s + f.loc, 0);
    for (const child of node.dirs.values()) {
      const sub = computeTotals(child);
      files += sub.files;
      loc += sub.loc;
    }
    node.totalFiles = files;
    node.totalLoc = loc;
    return { files, loc };
  };
  computeTotals(root);

  return root;
}

function buildTextTree(
  tree: DirNode,
  entries: WalkEntry[],
  rootName: string,
  maxDepth: number,
  partial: boolean,
  getLoc: (absPath: string) => number,
): string {
  const lines: string[] = [];

  const rootFiles = entries.filter(e => !e.isDir && !e.relative.includes('/'));
  const rootLoc = rootFiles.reduce((sum, e) => sum + getLoc(e.path), 0);
  const rootSize = rootFiles.reduce((sum, e) => sum + e.size, 0);

  lines.push(`${rootName}/ (${rootFiles.length} files, ${rootLoc} LOC, ${formatBytes(rootSize)})`);
  renderTree(tree, '', lines, 0, maxDepth);

  if (partial) {
    lines.push('...');
    lines.push('(_truncated: max entries reached)');
  }

  return lines.join('\n');
}

function renderTree(
  node: DirNode,
  prefix: string,
  lines: string[],
  depth: number,
  maxDepth: number,
): void {
  if (depth >= maxDepth) return;

  const dirs = Array.from(node.dirs.entries()).sort(([a], [b]) => a.localeCompare(b));
  const files = [...node.files].sort((a, b) => a.name.localeCompare(b.name));

  for (let i = 0; i < dirs.length; i++) {
    const [name, dir] = dirs[i]!;
    const isLast = i === dirs.length - 1 && files.length === 0;
    const connector = isLast ? '└── ' : '├── ';
    const childPrefix = isLast ? '    ' : '│   ';

    const entryMarker = isEntryPoint(name) ? ' *' : '';
    lines.push(`${prefix}${connector}${name}/ (${dir.totalFiles} files, ${dir.totalLoc} LOC)${entryMarker}`);

    renderTree(dir, prefix + childPrefix, lines, depth + 1, maxDepth);
  }

  for (let i = 0; i < Math.min(files.length, 50); i++) {
    const file = files[i]!;
    const isLast = i === Math.min(files.length, 50) - 1;
    const connector = isLast ? '└── ' : '├── ';
    const entryMarker = isEntryPoint(file.name) ? ' *' : '';
    lines.push(`${prefix}${connector}${file.name} [${file.lang} ${formatBytes(file.size)} ${file.loc}L]${entryMarker}`);
  }

  if (files.length > 50) {
    lines.push(`${prefix}└── ... and ${files.length - 50} more files`);
  }
}

function isEntryPoint(name: string): boolean {
  const entryNames = [
    'index.ts', 'index.tsx', 'index.js', 'index.jsx',
    'main.ts', 'main.tsx', 'main.js', 'app.ts', 'app.tsx',
    'server.ts', 'server.js', 'main.go', 'main.rs', 'main.py',
    '__init__.py', 'lib.rs', 'mod.rs',
  ];
  return entryNames.includes(name);
}

function nodeToJson(
  node: DirNode,
  depth: number,
  maxDepth: number,
): Record<string, unknown> {
  const children: Record<string, unknown> = {};
  if (depth < maxDepth) {
    for (const [name, dir] of node.dirs) {
      children[name + '/'] = nodeToJson(dir, depth + 1, maxDepth);
    }
  }
  const files: Record<string, { lang: string; size: number; loc: number }> = {};
  for (const file of node.files.slice(0, 100)) {
    files[file.name] = {
      lang: file.lang,
      size: file.size,
      loc: file.loc,
    };
  }
  return { ...children, ...files };
}
