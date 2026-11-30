import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolve, join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { CacheManager } from '../src/core/cache.js';
import { formatCompact } from '../src/core/format.js';
import { parseFileAsync } from '../src/parsers/index.js';
import { createServer, SERVER_VERSION } from '../src/server.js';
import { refreshIndex } from '../src/tools/refresh.js';
import { getModuleGraph } from '../src/tools/module-graph.js';
import { getFileOverview } from '../src/tools/file-overview.js';
import { getTypeDefinitions } from '../src/tools/type-definitions.js';
import { getFoldedFile } from '../src/tools/folded-file.js';
import { getCallGraph } from '../src/tools/call-graph.js';
import { getImpactAnalysis } from '../src/tools/impact-analysis.js';
import { searchPatterns } from '../src/tools/search-patterns.js';
import { getArchitectureNotes } from '../src/tools/architecture-notes.js';
import { getTokenMetrics } from '../src/tools/token-metrics.js';
import { isBreakingSignatureChange } from '../src/tools/changed-symbols.js';

describe('TokenDiet v0.6.1 — Live Audit Polish & Regression Suite', () => {
  const projectRoot = resolve(process.cwd());
  let cache: CacheManager;

  beforeAll(async () => {
    cache = new CacheManager(projectRoot);
    await refreshIndex(projectRoot, cache);
  });

  afterAll(() => {
    cache.close();
  });

  it('bumps SERVER_VERSION to 0.6.1 and isolates test cache in tmpdir', () => {
    expect(SERVER_VERSION).toBe('0.6.1');
    expect(process.env.TOKENDIET_CACHE_DIR).toContain('tokendiet-vitest-cache-');
  });

  it('eliminates ALL circular dependencies (aggregated & per-file module graph)', async () => {
    const agg = await getModuleGraph(projectRoot, cache, { aggregate: true, includeTests: false });
    expect(agg.cycles).toHaveLength(0);

    const fine = await getModuleGraph(projectRoot, cache, { aggregate: false, includeTests: false });
    expect(fine.cycles).toHaveLength(0);
  });

  it('extractCleanSignature preserves inline object params & rich interface/type definitions', async () => {
    const pathsOv = await getFileOverview(projectRoot, cache, { path: 'src/core/paths.ts' });
    const resolveSec = pathsOv.symbols.find(s => s.name === 'resolveSecurePath');
    expect(resolveSec?.signature).toContain('allowSensitive');
    expect(resolveSec?.signature).toContain('string');

    const typesRes = await getTypeDefinitions(projectRoot, cache, { path: 'src/types/index.ts', limit: 60 });
    const symKind = typesRes.types.find(t => t.name === 'SymbolKind');
    expect(symKind?.signature).toContain("'function'");
    const importInfo = typesRes.types.find(t => t.name === 'ImportInfo');
    expect(importInfo?.signature).toContain('{');
    expect(importInfo?.signature).toContain('from');
    expect(importInfo?.signature).toContain('isExternal');
  });

  it('extractLeadingDoc ignores decorative section banners and stops at blank lines', async () => {
    const typesRes = await getTypeDefinitions(projectRoot, cache, { path: 'src/types/index.ts', limit: 60 });
    expect(typesRes.types.every(t => !t.doc.includes('───'))).toBe(true);

    const cacheOv = await getFileOverview(projectRoot, cache, { path: 'src/core/cache.ts' });
    expect(cacheOv.symbols.every(s => !s.doc.includes('──'))).toBe(true);
  });

  it('formatCompact places visibility/async modifiers BEFORE ClassName and external before edges', async () => {
    const cacheOv = await getFileOverview(projectRoot, cache, { path: 'src/core/cache.ts' });
    const compact = formatCompact('get_file_overview', cacheOv);
    expect(compact).not.toMatch(/CacheManager\.(?:private|public|protected|async|static)\s/);
    expect(compact).toContain('private CacheManager.ensureColumn');

    const mg = await getModuleGraph(projectRoot, cache, { aggregate: false, includeTests: false });
    const mgCompact = formatCompact('get_module_graph', mg);
    expect(mgCompact.indexOf('external:')).toBeGreaterThan(-1);
    expect(mgCompact.indexOf('external:')).toBeLessThan(mgCompact.indexOf('edges[from->to:via]:'));
  });

  it('get_folded_file folds class constructors, preserves template literal closing backticks and inline return types', async () => {
    const folded = await getFoldedFile(projectRoot, cache, { path: 'src/core/cache.ts' });
    // Multi-line SQL template literal `const SCHEMA = \`` keeps its closing backtick
    expect(folded.content).toMatch(/const SCHEMA = `[\s\S]*?\/\* \.\.\. \d+ lines folded \*\/\n`;/);
    // CacheManager constructor is folded instead of expanded 23 lines
    expect(folded.content).toMatch(/constructor\(root: string\)\s*\{\n\s*\/\* \.\.\. \d+ lines folded \*\/\n\s*\}/);
    // Method with inline object return type `getStats(): { fileCount: number; totalBytes: number; totalLines: number } {` keeps full return type visible
    expect(folded.content).toContain('getStats(): { fileCount: number; totalBytes: number; totalLines: number } {');
  });

  it('isBreakingSignatureChange eliminates false positives on optional params, union widening, and optional fields', () => {
    // Non-breaking: adding optional parameter
    expect(
      isBreakingSignatureChange(
        'function',
        'export function resolveSecurePath(root: string, targetPath: string): string',
        'export function resolveSecurePath(root: string, targetPath: string, options: { allowSensitive?: boolean } = {}): string',
      ),
    ).toBe(false);

    // Non-breaking: union widening
    expect(
      isBreakingSignatureChange(
        'type',
        "export type Precision = 'full' | 'approx';",
        "export type Precision = 'full' | 'approx' | 'semantic';",
      ),
    ).toBe(false);

    // Non-breaking: optional interface field added
    expect(
      isBreakingSignatureChange(
        'interface',
        'export interface Options { path, limit }',
        'export interface Options { path, limit, offset? }',
      ),
    ).toBe(false);

    // Breaking: adding required parameter
    expect(
      isBreakingSignatureChange(
        'function',
        'export function foo(a: string): void',
        'export function foo(a: string, b: number): void',
      ),
    ).toBe(true);

    // Breaking: changing return type
    expect(
      isBreakingSignatureChange(
        'function',
        'export function foo(a: string): string',
        'export function foo(a: string): number',
      ),
    ).toBe(true);

    // Breaking: removing union member
    expect(
      isBreakingSignatureChange(
        'type',
        "export type Mode = 'a' | 'b' | 'c';",
        "export type Mode = 'a' | 'b';",
      ),
    ).toBe(true);
  });

  it('get_call_graph filters JS builtins, qualifies generic DB verbs, and deduplicates with counts', async () => {
    const cg = await getCallGraph(projectRoot, cache, {
      symbol: 'CacheManager.upsertFile',
      path: 'src/core/cache.ts',
      direction: 'callees',
    });
    const calleeNames = cg.callees.map(c => c.calleeName);
    // Builtins like Number, Set, Map, now must be excluded
    expect(calleeNames).not.toContain('Number');
    expect(calleeNames).not.toContain('Set');
    expect(calleeNames).not.toContain('now');
    // Bare 'run' is replaced by receiver-qualified names like 'upsertFile.run'
    expect(calleeNames).not.toContain('run');
    expect(calleeNames.some(n => n.endsWith('.run'))).toBe(true);
    // No duplicate calleeName entries
    expect(new Set(calleeNames).size).toBe(calleeNames.length);
  });

  it('get_impact_analysis separates prod direct dependents from tests and supports symbol scoping', async () => {
    const impact = await getImpactAnalysis(projectRoot, cache, {
      path: 'src/core/cache.ts',
      symbol: 'CacheManager',
    });
    expect(impact.symbol).toBe('CacheManager');
    // Zero test files inside directDependents or indirectDependents
    expect(impact.directDependents.every(f => !f.startsWith('test/'))).toBe(true);
    expect(impact.indirectDependents.every(d => !d.file.startsWith('test/'))).toBe(true);
    // Installer adapters must NO LONGER be transitively coupled to cache.ts!
    expect(impact.indirectDependents.some(d => d.file.startsWith('src/installer/'))).toBe(false);
    // Compact output displays `#CacheManager`
    const compact = formatCompact('get_impact_analysis', impact);
    expect(compact).toContain('impact(src/core/cache.ts#CacheManager)');
  });

  it('search_patterns excludes test files by default and includes them when includeTests=true', async () => {
    const prodOnly = await searchPatterns(projectRoot, cache, { pattern: 'env_vars' });
    expect(prodOnly.matches.length).toBeGreaterThan(0);
    expect(prodOnly.matches.every(m => !m.file.startsWith('test/'))).toBe(true);

    const withTests = await searchPatterns(projectRoot, cache, { pattern: 'env_vars', includeTests: true });
    expect(withTests.totalMatches).toBeGreaterThanOrEqual(prodOnly.totalMatches);
  });

  it('get_architecture_notes truncates by actual words without slicing mid-URL when under maxWords', async () => {
    const tmpRepo = mkdtempSync(join(tmpdir(), 'tokendiet-arch-words-'));
    try {
      const longUrl = 'https://github.com/example-organization/very-long-repository-name/blob/main/docs/architecture/overview.md';
      const content = `# Architecture\n\n${Array.from({ length: 120 }, (_, i) => `word${i} ${longUrl}`).join(' ')}\n`;
      writeFileSync(join(tmpRepo, 'README.md'), content, 'utf-8');

      const notes = await getArchitectureNotes(tmpRepo, cache, { maxWords: 300 });
      // 242 words <= 300 maxWords -> must NOT be truncated by character heuristic!
      expect(notes.sources[0]?.excerpt).toContain(longUrl);
      expect(notes.sources[0]?.excerpt.endsWith('…')).toBe(false);
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('records realistic telemetry (no fake savings on get_diagnostics) and supports reset=true', async () => {
    const server = createServer({ profile: 'full' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test-metrics', version: '1.0' });
    await client.connect(ct);

    // Reset metrics first
    await client.callTool({ name: 'get_token_metrics', arguments: { root: projectRoot, reset: true } });

    // Call get_diagnostics -> should record 0 saved tokens (honest telemetry!)
    await client.callTool({ name: 'get_diagnostics', arguments: { root: projectRoot } });
    // Call get_files_overview -> should compute real byte-based equivalent
    await client.callTool({ name: 'get_files_overview', arguments: { root: projectRoot, glob: 'src/core/*.ts', detail: 'names' } });

    const metricsRes = await client.callTool({
      name: 'get_token_metrics',
      arguments: { root: projectRoot, format: 'json' },
    });
    const metrics = JSON.parse((metricsRes.content as Array<{ text: string }>)[0]!.text);
    const diagEntry = metrics.byTool.find((t: any) => t.tool === 'get_diagnostics');
    expect(diagEntry?.savedTokens).toBe(0);
    expect(diagEntry?.savingsPct).toBe(0);

    const filesEntry = metrics.byTool.find((t: any) => t.tool === 'get_files_overview');
    expect(filesEntry?.savedTokens).toBeGreaterThan(0);
    expect(filesEntry?.savingsPct).not.toBe(75); // Real byte calculation, not flat 4x fallback

    await client.close();
    await server.close();
  });

  it('parses class constructors cleanly in TS AST', async () => {
    const parsed = await parseFileAsync('sample.ts', `export class Box {\n  constructor(public v: number) {\n    this.v = v;\n  }\n}`);
    expect(parsed.symbols.some(s => s.name === 'constructor' && s.parentSymbol === 'Box')).toBe(true);
  });

  it('auto-invalidates stale AST rows on parser version upgrade while preserving metrics', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'tokendiet-upgrade-'));
    const prev = process.env.TOKENDIET_CACHE_DIR;
    try {
      process.env.TOKENDIET_CACHE_DIR = tmpDir;
      const fakeRoot = join(tmpDir, 'repo');
      const c1 = new CacheManager(fakeRoot);
      c1.upsertFile('src/a.ts', 1000, 50, 'ts', 'tree-sitter', 5, 50, 'full', [
        { name: 'oldSym', kind: 'function', line: 1, signature: 'old truncated', doc: '', exported: true },
      ], []);
      c1.setIndexed();
      c1.recordMetric('get_file_overview', 100, 1000);
      // Simulate older v0.6.0 cache by overwriting parser_version
      (c1 as any).db.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('parser_version', '0.6.0')");
      c1.close();

      // Reopen with v0.6.1 -> stale AST rows cleared, metrics preserved!
      const c2 = new CacheManager(fakeRoot);
      expect(c2.getIndexedAt()).toBeNull();
      expect(c2.getAllFiles()).toHaveLength(0);
      expect(c2.getMetricsSummary().totalCalls).toBe(1);
      c2.close();
    } finally {
      if (prev === undefined) delete process.env.TOKENDIET_CACHE_DIR;
      else process.env.TOKENDIET_CACHE_DIR = prev;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
