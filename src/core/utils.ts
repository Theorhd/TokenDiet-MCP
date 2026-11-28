import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { toPosix, isSensitiveFile } from './paths.js';
import type { OutputFormat, ToolProfile } from '../types/index.js';

/** Max file size (10 MB) to prevent OOM/DoS attacks */
export const MAX_SAFE_FILE_SIZE_BYTES = 10 * 1024 * 1024;

/** All source/schema languages indexed for symbols and graphs */
export const INDEXABLE_LANGS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'cs', 'rb', 'php',
  'c', 'cpp', 'swift', 'kt', 'dart', 'zig', 'scala', 'ex',
  'vue', 'svelte', 'prisma', 'sql', 'graphql', 'proto', 'tf',
]);

/** Canonicalize language names so SQLite & tools always use consistent short codes */
export function normalizeLang(lang: string): string {
  const map: Record<string, string> = {
    typescript: 'ts',
    javascript: 'js',
    python: 'py',
    rust: 'rs',
    c_sharp: 'cs',
    csharp: 'cs',
    ruby: 'rb',
    kotlin: 'kt',
    elixir: 'ex',
    terraform: 'tf',
    hcl: 'tf',
    protobuf: 'proto',
  };
  const lower = lang.toLowerCase();
  return map[lower] ?? lower;
}

/** Fast SHA-1 content hash (16 hex chars) for change detection */
export function computeContentHash(content: string): string {
  return createHash('sha1').update(content).digest('hex').slice(0, 16);
}

/** Strip JSONC line/block comments and trailing commas for tsconfig/vscode parsing */
export function stripJsonComments(content: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

/** Read file contents safely with size capping and sensitive-file guardrails */
export function readFileSafe(
  filePath: string,
  maxBytes: number = MAX_SAFE_FILE_SIZE_BYTES,
  options: { allowSensitive?: boolean } = {},
): string | null {
  try {
    if (!options.allowSensitive && isSensitiveFile(filePath)) {
      return null;
    }
    try {
      const st = statSync(filePath);
      if (st && typeof st.size === 'number' && st.size > maxBytes) {
        return null;
      }
    } catch {
      // If statSync fails or is mocked, proceed to readFileSync
    }
    return readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

/** Truncate text with ellipsis marker */
export function truncate(text: string, maxLen: number, suffix = '…'): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - suffix.length) + suffix;
}

/** Get first sentence of a JSDoc/docstring comment block */
export function firstDocSentence(comment: string): string {
  let cleaned = comment
    .replace(/^\/\*\*\s*/, '')
    .replace(/\s*\*\/$/, '')
    .replace(/^\s*\*\s?/gm, '')
    .trim();

  cleaned = cleaned.replace(/^"""\s*/, '').replace(/\s*"""$/, '').trim();
  cleaned = cleaned.replace(/^'''\s*/, '').replace(/\s*'''$/, '').trim();

  const match = cleaned.match(/^([^.!?]+[.!?])/);
  if (match) return truncate(match[1].trim(), 200);

  return truncate(cleaned.split('\n')[0]?.trim() ?? '', 200);
}

/** Check if file exists */
export function fileExists(filePath: string): boolean {
  return existsSync(filePath);
}

/** Token budget estimator (~1 token per 3.5 chars for prose; backwards-compatible) */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

/** Code/JSON-calibrated token estimator (~1 token per 3.1 chars) */
export function estimateCodeTokens(text: string): number {
  return Math.ceil(text.length / 3.1);
}

/** Enforce a token budget on compact text by truncating cleanly on line boundaries */
export function enforceTextTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return text;
  const tokens = estimateCodeTokens(text);
  if (tokens <= maxTokens) return text;

  const lines = text.split('\n');
  const maxChars = Math.max(80, Math.floor(maxTokens * 3.1) - 80);
  const kept: string[] = [];
  let charCount = 0;

  for (const line of lines) {
    if (charCount + line.length + 1 > maxChars && kept.length > 0) {
      break;
    }
    kept.push(line);
    charCount += line.length + 1;
  }

  const omitted = lines.length - kept.length;
  if (omitted > 0) {
    kept.push(`... [_truncated: ${omitted} lines omitted to fit ${maxTokens} token budget; narrow query or raise maxTokens]`);
  }
  return kept.join('\n');
}

/** Enforce a token budget on structured JSON output by truncating arrays if needed */
export function enforceTokenBudget<T extends Record<string, unknown>>(
  data: T,
  maxTokens: number,
  truncationKey?: string,
): T & { _truncated?: string } {
  const json = JSON.stringify(data);
  const tokens = estimateTokens(json);
  if (tokens <= maxTokens) return data;

  const copy = { ...data } as any;
  if (truncationKey && Array.isArray(copy[truncationKey])) {
    const arr = copy[truncationKey];
    let low = 0;
    let high = arr.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      copy[truncationKey] = arr.slice(0, mid);
      if (estimateTokens(JSON.stringify(copy)) <= maxTokens) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    const finalLen = Math.max(1, low - 1);
    copy[truncationKey] = arr.slice(0, finalLen);
    copy._truncated = `Truncated from ${arr.length} to ${finalLen} items to fit ${maxTokens} token budget`;
    return copy;
  }

  return { ...data, _truncated: `Output exceeds ${maxTokens} tokens (est. ${tokens}). Use more specific queries.` };
}

// ─── Advanced Import Resolution (tsconfig, workspaces, Go, Rust, Python) ───

export interface ImportResolverContext {
  baseUrl?: string;
  tsPaths: Array<{ prefix: string; suffix: string; targets: string[] }>;
  workspaceMap: Map<string, string>; // packageName -> relative entry dir/file
  goModule?: string;
}

const resolverCache = new Map<string, { ts: number; ctx: ImportResolverContext }>();

export function buildImportResolverContext(projectRoot: string): ImportResolverContext {
  const cached = resolverCache.get(projectRoot);
  if (cached && Date.now() - cached.ts < 10_000) {
    return cached.ctx;
  }

  const ctx: ImportResolverContext = {
    tsPaths: [],
    workspaceMap: new Map(),
  };

  // 1. Parse tsconfig.json / jsconfig.json paths & baseUrl
  for (const cfgName of ['tsconfig.json', 'jsconfig.json']) {
    const cfgPath = join(projectRoot, cfgName);
    if (!existsSync(cfgPath)) continue;
    const raw = readFileSafe(cfgPath);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(raw));
      const co = parsed.compilerOptions;
      if (co?.baseUrl && typeof co.baseUrl === 'string') {
        ctx.baseUrl = co.baseUrl.replace(/^\.\//, '').replace(/\/$/, '');
      }
      if (co?.paths && typeof co.paths === 'object') {
        for (const [pattern, targets] of Object.entries(co.paths)) {
          if (!Array.isArray(targets)) continue;
          const starIdx = pattern.indexOf('*');
          const prefix = starIdx >= 0 ? pattern.slice(0, starIdx) : pattern;
          const suffix = starIdx >= 0 ? pattern.slice(starIdx + 1) : '';
          ctx.tsPaths.push({
            prefix,
            suffix,
            targets: targets.filter((t): t is string => typeof t === 'string'),
          });
        }
      }
      break;
    } catch {
      // Ignore invalid tsconfig
    }
  }

  // 2. Parse go.mod module path
  const goModPath = join(projectRoot, 'go.mod');
  if (existsSync(goModPath)) {
    const raw = readFileSafe(goModPath);
    const m = raw?.match(/^module\s+(\S+)/m);
    if (m?.[1]) ctx.goModule = m[1].trim();
  }

  // 3. Parse monorepo workspaces (pnpm-workspace.yaml & package.json:workspaces)
  const wsGlobs: string[] = [];
  const pnpmWs = join(projectRoot, 'pnpm-workspace.yaml');
  if (existsSync(pnpmWs)) {
    const raw = readFileSafe(pnpmWs) ?? '';
    for (const line of raw.split('\n')) {
      const m = line.trim().match(/^-\s*['"]?([^'"]+)['"]?$/);
      if (m?.[1]) wsGlobs.push(m[1]);
    }
  }
  const rootPkgPath = join(projectRoot, 'package.json');
  if (existsSync(rootPkgPath)) {
    try {
      const rootPkg = JSON.parse(readFileSafe(rootPkgPath) ?? '{}');
      const ws = Array.isArray(rootPkg.workspaces)
        ? rootPkg.workspaces
        : Array.isArray(rootPkg.workspaces?.packages)
          ? rootPkg.workspaces.packages
          : [];
      wsGlobs.push(...ws);
      // Node subpath `#imports`
      if (rootPkg.imports && typeof rootPkg.imports === 'object') {
        for (const [alias, target] of Object.entries(rootPkg.imports)) {
          if (typeof target === 'string') {
            const starIdx = alias.indexOf('*');
            ctx.tsPaths.push({
              prefix: starIdx >= 0 ? alias.slice(0, starIdx) : alias,
              suffix: starIdx >= 0 ? alias.slice(starIdx + 1) : '',
              targets: [target],
            });
          }
        }
      }
    } catch {}
  }

  for (const glob of wsGlobs) {
    const baseDir = glob.replace(/\/?\*.*$/, '');
    const fullBase = join(projectRoot, baseDir);
    if (!existsSync(fullBase)) continue;
    try {
      for (const ent of readdirSync(fullBase, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const pkgDir = join(fullBase, ent.name);
        const pkgFile = join(pkgDir, 'package.json');
        if (!existsSync(pkgFile)) continue;
        try {
          const pkg = JSON.parse(readFileSafe(pkgFile) ?? '{}');
          if (pkg.name) {
            const relDir = toPosix(baseDir ? `${baseDir}/${ent.name}` : ent.name);
            ctx.workspaceMap.set(pkg.name, relDir);
          }
        } catch {}
      }
    } catch {}
  }

  resolverCache.set(projectRoot, { ts: Date.now(), ctx });
  return ctx;
}

const PROBE_EXTENSIONS = [
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.rb', '.cs', '.php', '.vue', '.svelte',
  '.swift', '.kt', '.dart', '.c', '.cpp', '.h', '.hpp',
  '/index.ts', '/index.tsx', '/index.mts', '/index.js', '/index.jsx',
  '/src/index.ts', '/src/index.tsx', '/src/index.js',
  '/index.py', '/__init__.py', '/mod.rs', '/lib.rs',
];

function probeKnownFiles(basePath: string, knownFiles: Set<string>): string | null {
  const parts = basePath.split('/');
  const normalized: string[] = [];
  for (const part of parts) {
    if (part === '..') normalized.pop();
    else if (part !== '.' && part !== '') normalized.push(part);
  }
  const resolved = normalized.join('/');
  if (!resolved) return null;

  if (knownFiles.has(resolved)) return resolved;

  const extMatch = resolved.match(/\.(js|jsx|mjs|cjs)$/);
  if (extMatch) {
    const base = resolved.slice(0, -extMatch[0].length);
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
      const candidate = base + ext;
      if (candidate !== resolved && knownFiles.has(candidate)) return candidate;
    }
    for (const idx of ['/index.ts', '/index.tsx', '/index.mts', '/index.js']) {
      if (knownFiles.has(base + idx)) return base + idx;
    }
  }

  for (const ext of PROBE_EXTENSIONS) {
    const candidate = resolved + ext;
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

/** Resolve a relative import to possible files on disk */
export function resolveImportPath(
  fromFile: string,
  importSpec: string,
): string[] {
  if (!importSpec.startsWith('.') && !importSpec.startsWith('/')) return [];

  const fromDir = dirname(fromFile);
  const resolved = join(fromDir, importSpec);

  const candidates: string[] = [];
  if (existsSync(resolved)) {
    try {
      if (!statSync(resolved).isDirectory()) candidates.push(resolved);
    } catch {
      candidates.push(resolved);
    }
  }

  const extMatch = resolved.match(/\.(js|jsx|mjs|cjs)$/);
  if (extMatch) {
    const base = resolved.slice(0, -extMatch[0].length);
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
      const candidate = base + ext;
      if (candidate !== resolved && existsSync(candidate)) candidates.push(candidate);
    }
    for (const idx of ['/index.ts', '/index.tsx', '/index.mts', '/index.js']) {
      if (existsSync(base + idx)) candidates.push(base + idx);
    }
  }

  for (const ext of PROBE_EXTENSIONS) {
    const candidate = resolved + ext;
    if (existsSync(candidate)) candidates.push(candidate);
  }
  return Array.from(new Set(candidates));
}

/**
 * Resolve a relative, aliased, monorepo workspace, Rust, Go, or Python import specifier
 * against a set of known POSIX relative file paths.
 */
export function resolveImportTarget(
  fromFile: string,
  importSpec: string,
  knownFiles: Set<string>,
  ctx?: ImportResolverContext,
): string | null {
  const normFromFile = toPosix(fromFile);
  const lastSlash = normFromFile.lastIndexOf('/');
  const fromDir = lastSlash >= 0 ? normFromFile.substring(0, lastSlash) : '';

  // 1. Rust crate:: / super:: / self:: resolution
  if (importSpec.startsWith('crate::') || importSpec.startsWith('super::') || importSpec.startsWith('self::')) {
    const segments = importSpec.replace(/::\{.*$/, '').split('::');
    let base = '';
    if (segments[0] === 'crate') {
      base = 'src';
      segments.shift();
    } else if (segments[0] === 'self') {
      base = fromDir;
      segments.shift();
    } else {
      base = fromDir;
      while (segments[0] === 'super') {
        base = base.includes('/') ? base.slice(0, base.lastIndexOf('/')) : '';
        segments.shift();
      }
    }
    // Try full path, then dropping trailing symbol name (e.g. crate::foo::Bar -> src/foo.rs)
    for (let len = segments.length; len >= 1; len--) {
      const candidatePath = [base, ...segments.slice(0, len)].filter(Boolean).join('/');
      const found = probeKnownFiles(candidatePath, knownFiles);
      if (found) return found;
    }
    return null;
  }

  // 2. Python relative dotted imports (e.g. ".utils", "..models.user")
  if (normFromFile.endsWith('.py') && /^\.+[A-Za-z0-9_.]*$/.test(importSpec) && !importSpec.includes('/')) {
    const leadingDots = importSpec.match(/^\.+/)?.[0].length ?? 1;
    const rest = importSpec.slice(leadingDots).replace(/\./g, '/');
    let dirParts = fromDir ? fromDir.split('/') : [];
    for (let i = 1; i < leadingDots; i++) dirParts.pop();
    const candidate = [...dirParts, rest].filter(Boolean).join('/');
    return probeKnownFiles(candidate, knownFiles);
  }

  // 3. Go module-prefixed internal imports (e.g. "github.com/org/repo/internal/auth")
  if (ctx?.goModule && importSpec.startsWith(ctx.goModule + '/')) {
    const subDir = importSpec.slice(ctx.goModule.length + 1);
    const direct = probeKnownFiles(subDir, knownFiles);
    if (direct) return direct;
    // Go imports target a package directory -> match first non-test .go file in that directory
    const dirPrefix = subDir + '/';
    for (const kf of knownFiles) {
      if (kf.startsWith(dirPrefix) && !kf.slice(dirPrefix.length).includes('/') && kf.endsWith('.go') && !kf.endsWith('_test.go')) {
        return kf;
      }
    }
  }

  // 4. Monorepo workspace package imports (e.g. "@acme/shared" or "@acme/shared/utils")
  if (ctx && ctx.workspaceMap.size > 0) {
    for (const [pkgName, pkgDir] of ctx.workspaceMap.entries()) {
      if (importSpec === pkgName) {
        const hit = probeKnownFiles(pkgDir, knownFiles);
        if (hit) return hit;
      } else if (importSpec.startsWith(pkgName + '/')) {
        const sub = importSpec.slice(pkgName.length + 1);
        const hit = probeKnownFiles(`${pkgDir}/${sub}`, knownFiles) ?? probeKnownFiles(`${pkgDir}/src/${sub}`, knownFiles);
        if (hit) return hit;
      }
    }
  }

  // 5. tsconfig.json compilerOptions.paths & package.json #imports
  if (ctx && ctx.tsPaths.length > 0) {
    for (const rule of ctx.tsPaths) {
      if (importSpec.startsWith(rule.prefix) && importSpec.endsWith(rule.suffix)) {
        const wildcard = importSpec.slice(rule.prefix.length, importSpec.length - rule.suffix.length);
        for (const target of rule.targets) {
          const mapped = target.replace('*', wildcard).replace(/^\.\//, '');
          const withBase = ctx.baseUrl ? `${ctx.baseUrl}/${mapped}` : mapped;
          const hit = probeKnownFiles(withBase, knownFiles) ?? probeKnownFiles(mapped, knownFiles);
          if (hit) return hit;
        }
      }
    }
  }

  // 6. Standard relative, root-relative, @/ and ~/ aliases
  let resolved: string;
  if (importSpec.startsWith('.')) {
    resolved = fromDir ? `${fromDir}/${importSpec}` : importSpec;
  } else if (importSpec.startsWith('/')) {
    resolved = importSpec.slice(1);
  } else if (importSpec.startsWith('@/') || importSpec.startsWith('~/')) {
    const stripped = importSpec.slice(2);
    const hit = probeKnownFiles(stripped, knownFiles) ?? probeKnownFiles(`src/${stripped}`, knownFiles);
    if (hit) return hit;
    resolved = stripped;
  } else {
    // Try baseUrl, direct path, src/ prefix, and dotted Python/Java/PHP namespaces
    if (ctx?.baseUrl) {
      const hitBase = probeKnownFiles(`${ctx.baseUrl}/${importSpec}`, knownFiles);
      if (hitBase) return hitBase;
    }
    const directHit = probeKnownFiles(importSpec, knownFiles) ?? probeKnownFiles(`src/${importSpec}`, knownFiles);
    if (directHit) return directHit;

    // Python / Java / C# dotted imports or PHP backslashes
    if (importSpec.includes('.') || importSpec.includes('\\')) {
      const slashPath = importSpec.replace(/[.\\\\]/g, '/');
      const hitSlash = probeKnownFiles(slashPath, knownFiles) ?? probeKnownFiles(`src/${slashPath}`, knownFiles);
      if (hitSlash) return hitSlash;
    }
    return null;
  }

  return probeKnownFiles(resolved, knownFiles);
}

/** Extract the module/package name from an import path */
export function extractPackageName(importPath: string): string {
  if (importPath.startsWith('@')) {
    const parts = importPath.split('/');
    if (parts.length >= 2) return parts.slice(0, 2).join('/');
  }
  return importPath.split('/')[0] ?? importPath;
}

/** Format bytes to human-readable */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Dynamic environment variable helpers (re-reads process.env at access time) */
export const ENV = {
  get maxTokens(): number {
    const val = parseInt(process.env.TOKENDIET_MAX_TOKENS ?? '3000', 10);
    return Number.isFinite(val) && val > 0 ? val : 3000;
  },
  get maxFiles(): number {
    const val = parseInt(process.env.TOKENDIET_MAX_FILES ?? '20000', 10);
    return Number.isFinite(val) && val > 0 ? val : 20000;
  },
  get disableTreeSitter(): boolean {
    return process.env.TOKENDIET_DISABLE_TREE_SITTER === '1' || process.env.TOKENDIET_DISABLE_TREE_SITTER === 'true';
  },
  get disableWorkers(): boolean {
    return process.env.TOKENDIET_DISABLE_WORKERS === '1' || process.env.TOKENDIET_DISABLE_WORKERS === 'true';
  },
  get cacheDir(): string | undefined {
    return process.env.TOKENDIET_CACHE_DIR;
  },
  get format(): OutputFormat {
    return process.env.TOKENDIET_FORMAT === 'json' ? 'json' : 'compact';
  },
  get profile(): ToolProfile {
    const p = process.env.TOKENDIET_PROFILE;
    if (p === 'minimal' || p === 'standard' || p === 'full') return p;
    return 'full';
  },
  get structuredOutput(): boolean {
    return process.env.TOKENDIET_STRUCTURED_OUTPUT === '1' || process.env.TOKENDIET_STRUCTURED_OUTPUT === 'true';
  },
  get enableLsp(): boolean {
    return process.env.TOKENDIET_ENABLE_LSP !== '0';
  },
};
