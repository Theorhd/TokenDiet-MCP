import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { CacheManager } from './core/cache.js';
import { resolveRoot } from './core/paths.js';
import { ENV, estimateCodeTokens } from './core/utils.js';
import { formatAndBudgetResponse, formatCompact } from './core/format.js';
import { treeSitterManager } from './parsers/treesitter.js';
import { workerPool } from './parsers/worker-pool.js';
import type { OutputFormat, ToolProfile } from './types/index.js';

// Tools (19 existing + 7 new = 26 total)
import { getProjectSummary } from './tools/project-summary.js';
import { getDirectoryTree } from './tools/directory-tree.js';
import { getFileOverview } from './tools/file-overview.js';
import { getModuleGraph } from './tools/module-graph.js';
import { searchSymbols } from './tools/search-symbols.js';
import { getConfigDigest } from './tools/config-digest.js';
import { getEntryPoints } from './tools/entry-points.js';
import { getArchitectureNotes } from './tools/architecture-notes.js';
import { refreshIndex } from './tools/refresh.js';
import { findDeadCode } from './tools/find-dead-code.js';
import { getGlobalProject } from './tools/global-project.js';
import { getSymbolBody } from './tools/symbol-body.js';
import { getTypeDefinitions } from './tools/type-definitions.js';
import { getSymbolReferences } from './tools/symbol-references.js';
import { getChangedSymbols } from './tools/changed-symbols.js';
import { getFoldedFile } from './tools/folded-file.js';
import { getImpactAnalysis } from './tools/impact-analysis.js';
import { getDiffSummary } from './tools/diff-summary.js';
import { getWorkspaces } from './tools/workspaces.js';
import { getSymbolBodies } from './tools/symbol-bodies.js';
import { getFilesOverview } from './tools/files-overview.js';
import { getCallGraph } from './tools/call-graph.js';
import { getContextPack } from './tools/context-pack.js';
import { searchPatterns } from './tools/search-patterns.js';
import { getTokenMetrics } from './tools/token-metrics.js';
import { getDiagnostics } from './tools/diagnostics.js';
import { SERVER_VERSION, ALL_TOOL_NAMES } from './core/manifest.js';

export { SERVER_VERSION, ALL_TOOL_NAMES };

const MINIMAL_PROFILE_TOOLS = new Set<string>([
  'get_global_project',
  'search_symbols',
  'get_file_overview',
  'get_symbol_body',
  'get_symbol_references',
  'get_impact_analysis',
  'get_diff_summary',
  'get_module_graph',
  'get_context_pack',
]);

const STANDARD_PROFILE_TOOLS = new Set<string>([
  ...MINIMAL_PROFILE_TOOLS,
  'get_directory_tree',
  'get_type_definitions',
  'get_folded_file',
  'get_symbol_bodies',
  'get_call_graph',
  'find_dead_code',
  'refresh_index',
]);

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// ─── Cache Pool for Server Lifecycle ──────────────────────────────
const MAX_CACHE_POOL_SIZE = 8;
const cachePool = new Map<string, CacheManager>();

export function getPooledCache(root?: string): CacheManager {
  const projectRoot = resolveRoot(root);
  let cache = cachePool.get(projectRoot);
  if (!cache) {
    if (cachePool.size >= MAX_CACHE_POOL_SIZE) {
      const oldestKey = cachePool.keys().next().value;
      if (oldestKey) {
        const oldCache = cachePool.get(oldestKey);
        try { oldCache?.close(); } catch {}
        cachePool.delete(oldestKey);
      }
    }
    cache = new CacheManager(projectRoot);
    cachePool.set(projectRoot, cache);
  }
  return cache;
}

export function closeAllCaches(): void {
  for (const cache of cachePool.values()) {
    try { cache.close(); } catch {}
  }
  cachePool.clear();
}

// ─── Unified Response Formatter, Token Budget & Telemetry ────────
function buildToolResponse(
  toolName: string,
  cache: CacheManager | null,
  result: any,
  opts: { format?: OutputFormat; maxTokens?: number; truncationKey?: string; rawEquivTokens?: number },
) {
  const fmt: OutputFormat = opts.format ?? ENV.format;
  const budget = opts.maxTokens ?? ENV.maxTokens;
  const { text, tokens, budgetedData } = formatAndBudgetResponse(toolName, result, fmt, budget, opts.truncationKey);

  // Record token telemetry in SQLite
  if (cache && toolName !== 'get_token_metrics') {
    const rawEquiv = opts.rawEquivTokens ?? estimateRawEquivalent(toolName, result, cache, tokens);
    cache.recordMetric(toolName, tokens, rawEquiv);
  }

  const response: { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown> } = {
    content: [{ type: 'text', text }],
  };
  if (ENV.structuredOutput && fmt === 'json' && budgetedData && typeof budgetedData === 'object') {
    response.structuredContent = budgetedData as Record<string, unknown>;
  }
  return response;
}

function sumUniqueFileTokens(files: Iterable<string>, cache: CacheManager): number {
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const f of files) {
    if (!f || seen.has(f)) continue;
    seen.add(f);
    const ov = cache.getFileOverview(f);
    if (ov?.bytes) totalBytes += ov.bytes;
  }
  return Math.ceil(totalBytes / 3.1);
}

function estimateRawEquivalent(toolName: string, result: any, cache: CacheManager, returnedTokens: number): number {
  try {
    // Non-reading / maintenance tools do not substitute raw file reads — report 0 fake savings
    if (toolName === 'get_diagnostics' || toolName === 'refresh_index') {
      return returnedTokens;
    }

    if (toolName === 'get_file_overview' && result?.bytes) {
      return Math.max(returnedTokens, Math.ceil(result.bytes / 3.1));
    }
    if (toolName === 'get_files_overview' && Array.isArray(result?.files)) {
      let totalBytes = 0;
      for (const item of result.files) {
        if (item?.bytes) totalBytes += item.bytes;
      }
      if (totalBytes > 0) return Math.max(returnedTokens, Math.ceil(totalBytes / 3.1));
    }
    if (toolName === 'get_folded_file') {
      const ov = result?.file ? cache.getFileOverview(result.file) : null;
      if (ov?.bytes) return Math.max(returnedTokens, Math.ceil(ov.bytes / 3.1));
      if (result?.totalLines) return Math.max(returnedTokens, result.totalLines * 11);
    }
    if (toolName === 'get_symbol_body' && result?.file) {
      const ov = cache.getFileOverview(result.file);
      if (ov?.bytes) return Math.max(returnedTokens, Math.ceil(ov.bytes / 3.1));
    }
    if (toolName === 'get_symbol_bodies' && Array.isArray(result?.items)) {
      const est = sumUniqueFileTokens(result.items.map((i: any) => i?.file), cache);
      if (est > 0) return Math.max(returnedTokens, est);
    }
    if (toolName === 'get_context_pack' && Array.isArray(result?.sections)) {
      const est = sumUniqueFileTokens(result.sections.map((s: any) => s?.file), cache);
      if (est > 0) return Math.max(returnedTokens, est);
    }
    if (toolName === 'get_call_graph') {
      const files: string[] = [];
      if (result?.file) files.push(result.file);
      for (const c of result?.callers ?? []) if (c?.callerFile) files.push(c.callerFile);
      for (const c of result?.callees ?? []) if (c?.calleeFile) files.push(c.calleeFile);
      const est = sumUniqueFileTokens(files, cache);
      if (est > 0) return Math.max(returnedTokens, est);
    }
    if (toolName === 'get_symbol_references' && Array.isArray(result?.references)) {
      const est = sumUniqueFileTokens(result.references.map((r: any) => r?.file), cache);
      if (est > 0) return Math.max(returnedTokens, est);
    }
    if (toolName === 'get_type_definitions' && Array.isArray(result?.types)) {
      const est = sumUniqueFileTokens(result.types.map((t: any) => t?.file), cache);
      if (est > 0) return Math.max(returnedTokens, est);
    }
    if (toolName === 'search_symbols' && Array.isArray(result?.matches)) {
      const est = sumUniqueFileTokens(result.matches.map((m: any) => m?.file), cache);
      if (est > 0) return Math.max(returnedTokens, est);
    }
    if (toolName === 'search_patterns' && Array.isArray(result?.matches)) {
      const est = sumUniqueFileTokens(result.matches.map((m: any) => m?.file), cache);
      if (est > 0) return Math.max(returnedTokens, est);
    }
    if (toolName === 'get_changed_symbols' && Array.isArray(result?.changedFiles)) {
      const est = sumUniqueFileTokens(result.changedFiles.map((f: any) => f?.file), cache);
      if (est > 0) return Math.max(returnedTokens, est);
    }
    if (toolName === 'get_diff_summary' && Array.isArray(result?.criticalChanges)) {
      const est = sumUniqueFileTokens(result.criticalChanges.map((c: any) => c?.file), cache);
      if (est > 0) return Math.max(returnedTokens, est);
    }
    if (toolName === 'get_architecture_notes' && Array.isArray(result?.sources)) {
      const totalWords = result.sources.reduce((acc: number, s: any) => acc + (s?.words ?? 0), 0);
      if (totalWords > 0) return Math.max(returnedTokens, Math.ceil(totalWords * 1.4));
    }
    if (toolName === 'get_config_digest' && Array.isArray(result?.configs)) {
      return Math.max(returnedTokens, result.configs.length * 450);
    }
    if (toolName === 'get_entry_points') {
      const stats = cache.getStats();
      return Math.max(returnedTokens, Math.min(8000, Math.ceil(stats.totalBytes / 25)));
    }
    if (toolName === 'get_workspaces') {
      return Math.max(returnedTokens, 250 + (result?.totalPackages ?? 0) * 180);
    }
    if (toolName === 'get_global_project' || toolName === 'get_project_summary') {
      const stats = cache.getStats();
      return Math.max(returnedTokens, Math.min(18_000, stats.fileCount * 45 + 2200));
    }
    if (toolName === 'find_dead_code' || toolName === 'get_module_graph' || toolName === 'get_impact_analysis') {
      const stats = cache.getStats();
      if (stats.totalBytes > 0) {
        return Math.max(returnedTokens, Math.min(60_000, Math.ceil(stats.totalBytes / 3.1)));
      }
    }
  } catch {}
  return returnedTokens;
}

export interface CreateServerOptions {
  profile?: ToolProfile;
}

// ─── MCP Server Factory ──────────────────────────────────────────
export function createServer(options: CreateServerOptions = {}): McpServer {
  const profile: ToolProfile = options.profile ?? ENV.profile;

  const isToolEnabled = (name: string): boolean => {
    if (profile === 'full') return true;
    if (profile === 'standard') return STANDARD_PROFILE_TOOLS.has(name);
    return MINIMAL_PROFILE_TOOLS.has(name);
  };

  const server = new McpServer({
    name: 'tokendiet',
    version: SERVER_VERSION,
  });

  // Ultra-compact shared parameter schemas (cuts ~1,500+ input tokens from listTools!)
  const baseSchema = z.object({
    root: z.string().optional().describe('Project root path'),
    format: z.enum(['compact', 'json']).optional().describe('Output format (default: compact)'),
    maxTokens: z.number().optional().describe('Max response token budget'),
  });

  const reg = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: z.ZodObject<T>,
    handler: (params: z.infer<z.ZodObject<T>>) => Promise<any>,
  ) => {
    if (!isToolEnabled(name)) return;
    server.registerTool(
      name,
      {
        description,
        inputSchema,
        annotations: READ_ONLY_ANNOTATIONS,
      },
      handler as any,
    );
  };

  // ── 1. get_global_project ──────────────────────────────────────
  reg(
    'get_global_project',
    'One-call project overview: summary + tree + configs + entry points. Call FIRST.',
    baseSchema.extend({
      refresh: z.boolean().optional().default(false).describe('Force re-index'),
      depth: z.number().optional().default(3).describe('Tree depth (1-8)'),
      includeTests: z.boolean().optional().default(false).describe('Show test files in tree'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getGlobalProject(p.root, cache, { refresh: p.refresh, depth: p.depth, includeTests: p.includeTests });
      return buildToolResponse('get_global_project', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 2. get_project_summary ─────────────────────────────────────
  reg(
    'get_project_summary',
    'High-level project stats: languages, frameworks, build tool, top dirs.',
    baseSchema.extend({
      refresh: z.boolean().optional().default(false).describe('Force re-index'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getProjectSummary(p.root, cache, p.refresh);
      return buildToolResponse('get_project_summary', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 3. get_directory_tree ──────────────────────────────────────
  reg(
    'get_directory_tree',
    'Directory tree with file sizes/LOC. Supports subpath scoping and .gitignore.',
    z.object({
      root: z.string().optional().describe('Project root path'),
      path: z.string().optional().describe('Subdirectory path to scope tree'),
      depth: z.number().optional().default(3).describe('Max depth (1-8)'),
      dirsOnly: z.boolean().optional().default(false).describe('Directories only'),
      includeTests: z.boolean().optional().default(true).describe('Include tests'),
      maxEntries: z.number().optional().default(200).describe('Max entries'),
      format: z.enum(['text', 'json']).optional().default('text').describe('text or json'),
      maxTokens: z.number().optional().describe('Max token budget'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const text = await getDirectoryTree(p.root, cache, {
        path: p.path,
        depth: p.depth,
        dirsOnly: p.dirsOnly,
        includeTests: p.includeTests,
        maxEntries: p.maxEntries,
        format: p.format,
      });
      const budget = p.maxTokens ?? ENV.maxTokens;
      const { text: out, tokens } = formatAndBudgetResponse('get_directory_tree', text, 'compact', budget);
      cache.recordMetric('get_directory_tree', tokens, Math.max(tokens * 4, 2000));
      return { content: [{ type: 'text', text: out }] };
    },
  );

  // ── 4. get_file_overview ───────────────────────────────────────
  reg(
    'get_file_overview',
    'File symbol signatures, imports, and re-exports without reading implementation.',
    baseSchema.extend({
      path: z.string().describe('File path'),
      detail: z.enum(['signatures', 'names', 'bodies']).optional().default('signatures').describe('Detail level'),
      maxSymbols: z.number().optional().default(100).describe('Max symbols'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getFileOverview(p.root, cache, { path: p.path, detail: p.detail, maxSymbols: p.maxSymbols });
      return buildToolResponse('get_file_overview', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'symbols' });
    },
  );

  // ── 5. get_files_overview (NEW Batch) ──────────────────────────
  reg(
    'get_files_overview',
    'Batch overview of multiple files or a glob (e.g. "src/core/*.ts") in 1 call.',
    baseSchema.extend({
      paths: z.array(z.string()).optional().describe('List of file paths'),
      glob: z.string().optional().describe('Glob pattern (e.g. "src/core/*.ts")'),
      detail: z.enum(['signatures', 'names']).optional().default('signatures').describe('Detail level'),
      maxFiles: z.number().optional().default(15).describe('Max files'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getFilesOverview(p.root, cache, { paths: p.paths, glob: p.glob, detail: p.detail, maxFiles: p.maxFiles });
      return buildToolResponse('get_files_overview', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'files' });
    },
  );

  // ── 6. get_module_graph ────────────────────────────────────────
  reg(
    'get_module_graph',
    'Import/export dependency graph, hubs, and Tarjan SCC cycles.',
    baseSchema.extend({
      module: z.string().optional().describe('Focus file or dir'),
      depth: z.number().optional().describe('Traversal depth'),
      direction: z.enum(['out', 'in', 'both']).optional().default('out').describe('out, in, or both'),
      maxEdges: z.number().optional().default(200).describe('Max edges'),
      aggregate: z.boolean().optional().default(true).describe('Group by directory'),
      includeTests: z.boolean().optional().default(false).describe('Include test nodes'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getModuleGraph(p.root, cache, {
        module: p.module,
        depth: p.depth,
        direction: p.direction,
        maxEdges: p.maxEdges,
        aggregate: p.aggregate,
        includeTests: p.includeTests,
      });
      return buildToolResponse('get_module_graph', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'edges' });
    },
  );

  // ── 7. search_symbols ──────────────────────────────────────────
  reg(
    'search_symbols',
    'Search symbols across project (substring, * glob, CamelCase/FTS5 hybrid).',
    baseSchema.extend({
      query: z.string().describe('Symbol query (substring, glob *, or keywords)'),
      kind: z.enum(['function', 'class', 'interface', 'type', 'enum', 'const', 'struct', 'trait', 'method', 'all']).optional().default('all').describe('Symbol kind'),
      language: z.string().optional().describe('Language filter'),
      filePattern: z.string().optional().describe('File glob (e.g. "src/**")'),
      limit: z.number().optional().default(30).describe('Max results'),
      offset: z.number().optional().default(0).describe('Pagination offset'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await searchSymbols(p.root, cache, {
        query: p.query,
        kind: p.kind,
        language: p.language,
        filePattern: p.filePattern,
        limit: p.limit,
        offset: p.offset,
      });
      return buildToolResponse('search_symbols', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'matches' });
    },
  );

  // ── 8. search_patterns (NEW) ───────────────────────────────────
  reg(
    'search_patterns',
    'Structural search: todos, env_vars, implements, routes, exports_by_kind.',
    baseSchema.extend({
      pattern: z.enum(['todos', 'env_vars', 'implements', 'routes', 'exports_by_kind']).describe('Pattern type'),
      target: z.string().optional().describe('Optional filter (interface name, tag, kind, prefix)'),
      includeTests: z.boolean().optional().default(false).describe('Include test files'),
      limit: z.number().optional().default(50).describe('Max results'),
      offset: z.number().optional().default(0).describe('Pagination offset'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await searchPatterns(p.root, cache, {
        pattern: p.pattern,
        target: p.target,
        includeTests: p.includeTests,
        limit: p.limit,
        offset: p.offset,
      });
      return buildToolResponse('search_patterns', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'matches' });
    },
  );

  // ── 9. get_config_digest ───────────────────────────────────────
  reg(
    'get_config_digest',
    'Summarize config files (package.json, tsconfig, Cargo.toml, prisma, etc.).',
    baseSchema.extend({
      path: z.string().optional().describe('Specific config file'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getConfigDigest(p.root, cache, { path: p.path });
      return buildToolResponse('get_config_digest', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 10. get_entry_points ───────────────────────────────────────
  reg(
    'get_entry_points',
    'List app entry points, CLI commands, HTTP routes, and test directories.',
    baseSchema,
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getEntryPoints(p.root, cache);
      return buildToolResponse('get_entry_points', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 11. get_architecture_notes ─────────────────────────────────
  reg(
    'get_architecture_notes',
    'Extract headings, concepts, and excerpts from architecture docs / ADRs / README.',
    baseSchema.extend({
      maxWords: z.number().optional().default(800).describe('Max words per doc'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getArchitectureNotes(p.root, cache, { maxWords: p.maxWords });
      return buildToolResponse('get_architecture_notes', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 12. refresh_index ──────────────────────────────────────────
  reg(
    'refresh_index',
    'Force incremental re-index of SQLite AST cache.',
    baseSchema,
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await refreshIndex(p.root, cache);
      return buildToolResponse('refresh_index', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 13. find_dead_code ─────────────────────────────────────────
  reg(
    'find_dead_code',
    'Detect unused exports and orphan files via cached import/re-export graph.',
    baseSchema.extend({
      includeTests: z.boolean().optional().default(false).describe('Include test files'),
      ignorePatterns: z.array(z.string()).optional().describe('Globs to ignore'),
      minConfidence: z.enum(['high', 'medium']).optional().default('medium').describe('high or medium'),
      limit: z.number().optional().describe('Max unused exports'),
      offset: z.number().optional().default(0).describe('Pagination offset'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await findDeadCode(p.root, cache, {
        includeTests: p.includeTests,
        ignorePatterns: p.ignorePatterns,
        minConfidence: p.minConfidence,
        limit: p.limit,
        offset: p.offset,
      });
      return buildToolResponse('find_dead_code', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'unusedExports' });
    },
  );

  // ── 14. get_symbol_body ────────────────────────────────────────
  reg(
    'get_symbol_body',
    'Extract one function/method/class body (supports Class.method). Saves 90%+ tokens.',
    baseSchema.extend({
      path: z.string().describe('File path'),
      symbol: z.string().describe('Symbol name (or Class.method)'),
      maxLines: z.number().optional().default(150).describe('Max body lines'),
      lineNumbers: z.boolean().optional().default(false).describe('Prefix line numbers'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getSymbolBody(p.root, cache, {
        path: p.path,
        symbol: p.symbol,
        maxLines: p.maxLines,
        lineNumbers: p.lineNumbers,
      });
      return buildToolResponse('get_symbol_body', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 15. get_symbol_bodies (NEW Batch) ──────────────────────────
  reg(
    'get_symbol_bodies',
    'Batch extract up to 15 symbol bodies across files in a single call.',
    baseSchema.extend({
      targets: z.array(z.object({ path: z.string(), symbol: z.string() })).describe('List of {path, symbol}'),
      maxLinesPerSymbol: z.number().optional().default(100).describe('Max lines each'),
      lineNumbers: z.boolean().optional().default(false).describe('Prefix line numbers'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getSymbolBodies(p.root, cache, {
        targets: p.targets,
        maxLinesPerSymbol: p.maxLinesPerSymbol,
        lineNumbers: p.lineNumbers,
      });
      return buildToolResponse('get_symbol_bodies', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'items' });
    },
  );

  // ── 16. get_type_definitions ───────────────────────────────────
  reg(
    'get_type_definitions',
    'List interfaces, types, structs, enums, and traits across file/dir/project.',
    baseSchema.extend({
      path: z.string().optional().describe('File or dir filter'),
      limit: z.number().optional().default(50).describe('Max types'),
      offset: z.number().optional().default(0).describe('Pagination offset'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getTypeDefinitions(p.root, cache, { path: p.path, limit: p.limit, offset: p.offset });
      return buildToolResponse('get_type_definitions', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'types' });
    },
  );

  // ── 17. get_symbol_references ──────────────────────────────────
  reg(
    'get_symbol_references',
    'Find symbol usages & imports with enclosing caller context (cache-accelerated).',
    baseSchema.extend({
      symbol: z.string().describe('Symbol name'),
      path: z.string().optional().describe('Definition file to scope importers'),
      limit: z.number().optional().default(30).describe('Max references'),
      offset: z.number().optional().default(0).describe('Pagination offset'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getSymbolReferences(p.root, cache, {
        symbol: p.symbol,
        path: p.path,
        limit: p.limit,
        offset: p.offset,
      });
      return buildToolResponse('get_symbol_references', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'references' });
    },
  );

  // ── 18. get_call_graph (NEW) ───────────────────────────────────
  reg(
    'get_call_graph',
    'AST symbol-level call graph: callers and callees queried directly from SQLite.',
    baseSchema.extend({
      symbol: z.string().describe('Symbol or Class.method'),
      path: z.string().optional().describe('Optional file path'),
      direction: z.enum(['callers', 'callees', 'both']).optional().default('both').describe('callers, callees, or both'),
      limit: z.number().optional().default(30).describe('Max edges per side'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getCallGraph(p.root, cache, {
        symbol: p.symbol,
        path: p.path,
        direction: p.direction,
        limit: p.limit,
      });
      return buildToolResponse('get_call_graph', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 19. get_context_pack (NEW Flagship) ────────────────────────
  reg(
    'get_context_pack',
    'Smart budget-aware bundle: target body + referenced types + callee sigs + callers + tests.',
    baseSchema.extend({
      path: z.string().describe('Target file path'),
      symbol: z.string().optional().describe('Target symbol (or Class.method)'),
      budgetTokens: z.number().optional().describe('Token budget (default: TOKENDIET_MAX_TOKENS)'),
      includeTests: z.boolean().optional().default(true).describe('Include impacted tests'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const budget = p.budgetTokens ?? p.maxTokens ?? ENV.maxTokens;
      const res = await getContextPack(p.root, cache, {
        path: p.path,
        symbol: p.symbol,
        budgetTokens: budget,
        includeTests: p.includeTests,
      });
      return buildToolResponse('get_context_pack', cache, res, { format: p.format, maxTokens: budget });
    },
  );

  // ── 20. get_changed_symbols ────────────────────────────────────
  reg(
    'get_changed_symbols',
    'Semantic git diff: added/modified/removed symbols with before/after signatures.',
    baseSchema.extend({
      stagedOnly: z.boolean().optional().default(false).describe('Inspect staged index only'),
      base: z.string().optional().describe('Git base ref (e.g. "main", "HEAD~1")'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getChangedSymbols(p.root, cache, { stagedOnly: p.stagedOnly, base: p.base });
      return buildToolResponse('get_changed_symbols', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'changedFiles' });
    },
  );

  // ── 21. get_folded_file ────────────────────────────────────────
  reg(
    'get_folded_file',
    'File skeleton with function/method bodies folded (keeps class headers & methods visible).',
    baseSchema.extend({
      path: z.string().describe('File path'),
      unfoldSymbols: z.array(z.string()).optional().describe('Symbols (or Class.method) to keep unfolded'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getFoldedFile(p.root, cache, { path: p.path, unfoldSymbols: p.unfoldSymbols });
      return buildToolResponse('get_folded_file', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 22. get_impact_analysis ────────────────────────────────────
  reg(
    'get_impact_analysis',
    'Reverse dependency blast radius and impacted test suites for a file/module.',
    baseSchema.extend({
      path: z.string().describe('Target file or dir'),
      symbol: z.string().optional().describe('Optional symbol name to narrow direct importers'),
      maxDepth: z.number().optional().default(5).describe('Max transitive depth'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getImpactAnalysis(p.root, cache, { path: p.path, symbol: p.symbol, maxDepth: p.maxDepth });
      return buildToolResponse('get_impact_analysis', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 23. get_diff_summary ───────────────────────────────────────
  reg(
    'get_diff_summary',
    'High-level semantic git diff digest with breaking changes and blast radius.',
    baseSchema.extend({
      base: z.string().optional().describe('Git base ref'),
      stagedOnly: z.boolean().optional().default(false).describe('Inspect staged changes only'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getDiffSummary(p.root, cache, { base: p.base, stagedOnly: p.stagedOnly });
      return buildToolResponse('get_diff_summary', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 24. get_workspaces ─────────────────────────────────────────
  reg(
    'get_workspaces',
    'Detect monorepo packages (pnpm, npm/yarn, turbo, lerna, cargo, go.work).',
    baseSchema,
    async (p) => {
      const res = await getWorkspaces(p.root);
      return buildToolResponse('get_workspaces', null, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 25. get_token_metrics (NEW Telemetry) ──────────────────────
  reg(
    'get_token_metrics',
    'Show cumulative token savings telemetry recorded by TokenDiet for this project.',
    baseSchema.extend({
      reset: z.boolean().optional().default(false).describe('Clear recorded metrics before returning'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getTokenMetrics(cache, { reset: p.reset });
      return buildToolResponse('get_token_metrics', cache, res, { format: p.format, maxTokens: p.maxTokens });
    },
  );

  // ── 26. get_diagnostics (NEW Tier 3 LSP/Compiler) ──────────────
  reg(
    'get_diagnostics',
    'Compact compiler/type diagnostics via local toolchain (tsc, cargo, go vet, pyright, ruff).',
    baseSchema.extend({
      path: z.string().optional().describe('Filter to file or directory'),
      limit: z.number().optional().default(40).describe('Max diagnostics'),
    }),
    async (p) => {
      const cache = getPooledCache(p.root);
      const res = await getDiagnostics(p.root, { path: p.path, limit: p.limit });
      return buildToolResponse('get_diagnostics', cache, res, { format: p.format, maxTokens: p.maxTokens, truncationKey: 'diagnostics' });
    },
  );

  // ─── MCP Resources ──────────────────────────────────────────────
  server.registerResource(
    'project-summary',
    'tokendiet://project/summary',
    { description: 'Compact architectural summary of the active workspace', mimeType: 'text/plain' },
    async (uri) => {
      const cache = getPooledCache(undefined);
      const res = await getGlobalProject(undefined, cache, { depth: 3 });
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: formatCompact('get_global_project', res) }] };
    },
  );

  server.registerResource(
    'module-graph',
    'tokendiet://project/graph',
    { description: 'Aggregated module dependency graph with hubs and cycles', mimeType: 'text/plain' },
    async (uri) => {
      const cache = getPooledCache(undefined);
      const res = await getModuleGraph(undefined, cache, { aggregate: true });
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: formatCompact('get_module_graph', res) }] };
    },
  );

  server.registerResource(
    'file-overview',
    new ResourceTemplate('tokendiet://file/{+path}/overview', { list: undefined }),
    { description: 'Compact symbol overview for a project file', mimeType: 'text/plain' },
    async (uri, vars) => {
      const filePath = String(vars.path ?? '');
      const cache = getPooledCache(undefined);
      const res = await getFileOverview(undefined, cache, { path: filePath });
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: formatCompact('get_file_overview', res) }] };
    },
  );

  server.registerResource(
    'file-folded',
    new ResourceTemplate('tokendiet://file/{+path}/folded', { list: undefined }),
    { description: 'Folded skeleton outline for a project file', mimeType: 'text/plain' },
    async (uri, vars) => {
      const filePath = String(vars.path ?? '');
      const cache = getPooledCache(undefined);
      const res = await getFoldedFile(undefined, cache, { path: filePath });
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: formatCompact('get_folded_file', res) }] };
    },
  );

  // ─── MCP Prompts ────────────────────────────────────────────────
  server.registerPrompt(
    'onboard',
    {
      description: 'Token-efficient codebase onboarding workflow using TokenDiet tools',
      argsSchema: { root: z.string().optional().describe('Project root path') },
    },
    async ({ root }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Explore the codebase${root ? ` at ${root}` : ''} using TokenDiet MCP tools in minimal tokens:\n1. Call get_global_project first.\n2. Call get_module_graph to map architecture hubs and cycles.\n3. Call get_architecture_notes if design docs exist.\nSummarize architecture, entry points, and key modules without reading full source files.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'pr-review',
    {
      description: 'Review uncommitted or branch changes with breaking-change and blast-radius analysis',
      argsSchema: { base: z.string().optional().describe('Base git ref (default: HEAD)') },
    },
    async ({ base }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Review current git changes${base ? ` against ${base}` : ''}:\n1. Call get_diff_summary${base ? `({ base: "${base}" })` : '({})'} and get_changed_symbols.\n2. For breaking or high-blast-radius changes, call get_context_pack on the modified symbols.\n3. Report risks, breaking signature changes, and required test suites.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'dead-code-audit',
    {
      description: 'Audit unused exports and orphan files safely with TokenDiet',
    },
    async () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Run find_dead_code({ minConfidence: "high" }), verify top candidates with get_symbol_references and get_call_graph, and present a prioritized safe cleanup plan.`,
          },
        },
      ],
    }),
  );

  return server;
}

function registerShutdownHooks(extraCleanup?: () => void): void {
  const cleanup = () => {
    try { extraCleanup?.(); } catch {}
    workerPool.shutdown();
    treeSitterManager.clearMemory();
    closeAllCaches();
    process.exit(0);
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}

/** Start MCP server on stdio (default) */
export async function startServer(): Promise<void> {
  // Initialize ONLY the lightweight 184KB core WASM runtime (languages lazy-load on demand!)
  try {
    await treeSitterManager.init();
  } catch {
    // Non-fatal
  }

  const server = createServer();
  const transport = new StdioServerTransport();
  registerShutdownHooks();

  await server.connect(transport);
  console.error(`TokenDiet MCP v${SERVER_VERSION} running on stdio (profile=${ENV.profile}, format=${ENV.format})`);
}

/** Start shared Streamable HTTP MCP daemon (allows multiple agents/IDEs to share one warm cache & WASM pool) */
export async function startHttpServer(port = 3847, host = '127.0.0.1'): Promise<HttpServer> {
  try {
    await treeSitterManager.init();
  } catch {
    // Non-fatal
  }

  const httpServer = createHttpServer(async (req, res) => {
    const url = req.url ?? '/';
    if (url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: SERVER_VERSION, caches: cachePool.size }));
      return;
    }

    if (url === '/mcp' || url.startsWith('/mcp?')) {
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // Stateless per-request handling sharing warm global cachePool & treeSitterManager
      });
      res.on('close', () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res);
      } catch (err: any) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message ?? 'MCP request failed' }));
        }
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found. Use /mcp or /health.' }));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen(port, host, () => resolveListen());
  });

  registerShutdownHooks(() => {
    httpServer.close();
  });

  console.error(`TokenDiet MCP v${SERVER_VERSION} Streamable HTTP daemon listening on http://${host}:${port}/mcp`);
  return httpServer;
}
