import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolve, join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { CacheManager, cleanStaleCaches } from '../src/core/cache.js';
import { resolveSecurePath, isSensitiveFile } from '../src/core/paths.js';
import { resolveImportTarget, estimateCodeTokens } from '../src/core/utils.js';
import { formatAndBudgetResponse } from '../src/core/format.js';
import { TreeSitterManager, treeSitterManager } from '../src/parsers/treesitter.js';
import { parseFile, parseFileAsync } from '../src/parsers/index.js';
import { createServer, startHttpServer, ALL_TOOL_NAMES } from '../src/server.js';

import { refreshIndex } from '../src/tools/refresh.js';
import { getFoldedFile } from '../src/tools/folded-file.js';
import { getFileOverview } from '../src/tools/file-overview.js';
import { getDirectoryTree } from '../src/tools/directory-tree.js';
import { getArchitectureNotes } from '../src/tools/architecture-notes.js';
import { getSymbolBodies } from '../src/tools/symbol-bodies.js';
import { getFilesOverview } from '../src/tools/files-overview.js';
import { getCallGraph } from '../src/tools/call-graph.js';
import { getContextPack } from '../src/tools/context-pack.js';
import { searchPatterns } from '../src/tools/search-patterns.js';
import { getTokenMetrics } from '../src/tools/token-metrics.js';
import { getDiagnostics } from '../src/tools/diagnostics.js';
import { searchSymbols } from '../src/tools/search-symbols.js';
import { getSymbolReferences } from '../src/tools/symbol-references.js';
import {
  CursorAdapter,
  WindsurfAdapter,
  VsCodeAdapter,
  CodexAdapter,
  ClineAdapter,
  ZedAdapter,
} from '../src/installer/adapters/extra-adapters.js';
import { getRuleContent, getSkillContent } from '../src/installer/embedded-skill.js';

describe('Audit v0.6.0 — Fixes, Optimizations & New Features', () => {
  const projectRoot = resolve(process.cwd());
  let cache: CacheManager;

  beforeAll(async () => {
    cache = new CacheManager(projectRoot);
    await refreshIndex(projectRoot, cache);
  });

  afterAll(() => {
    cache.close();
  });

  // ── 1. Security: Sensitive File Guardrails ──────────────────────
  describe('Sensitive File Guardrails', () => {
    it('identifies and blocks sensitive secret files while allowing .env.example', () => {
      expect(isSensitiveFile('.env')).toBe(true);
      expect(isSensitiveFile('.env.local')).toBe(true);
      expect(isSensitiveFile('.env.production')).toBe(true);
      expect(isSensitiveFile('certs/private.pem')).toBe(true);
      expect(isSensitiveFile('id_rsa')).toBe(true);
      expect(isSensitiveFile('credentials.json')).toBe(true);
      expect(isSensitiveFile('service-account-prod.json')).toBe(true);

      expect(isSensitiveFile('.env.example')).toBe(false);
      expect(isSensitiveFile('.env.template')).toBe(false);
      expect(isSensitiveFile('src/server.ts')).toBe(false);

      expect(() => resolveSecurePath(projectRoot, '.env')).toThrow(/sensitive/i);
      expect(() => resolveSecurePath(projectRoot, 'secrets/key.pem')).toThrow(/sensitive/i);
      expect(resolveSecurePath(projectRoot, '.env.example')).toContain('.env.example');
    });
  });

  // ── 2. Bug Fixes Verification ───────────────────────────────────
  describe('Verified Audit Bug Fixes', () => {
    it('get_folded_file preserves class method headers, honors unfoldSymbols inside classes, and never swallows single-line consts', async () => {
      const res = await getFoldedFile(projectRoot, cache, {
        path: 'src/core/cache.ts',
        unfoldSymbols: ['upsertFile'],
      });
      // Single-line `export const SCHEMA_VERSION = 3;` must NOT fold the SCHEMA/interface below it
      expect(res.content).toContain('interface PrecompiledStatements');
      // Class methods must stay visible (not collapsed under one huge `class CacheManager { /* ... 466 lines */ }`)
      expect(res.content).toContain('getFileOverview(');
      expect(res.content).toContain('searchSymbols(');
      // Unfolded method `upsertFile` must show its real implementation body!
      expect(res.content).toContain('this.stmts.upsertFile.run(');
    });

    it('get_file_overview(detail: names) strips signatures & docs on BOTH symbols and exports', async () => {
      const res = await getFileOverview(projectRoot, cache, {
        path: 'src/core/utils.ts',
        detail: 'names',
      });
      expect(res.symbols.every(s => s.signature === '' && s.doc === '')).toBe(true);
      expect(res.exports.every(e => e.signature === '' && e.doc === '')).toBe(true);
    });

    it('get_directory_tree supports scoped subdirectory `path` parameter', async () => {
      const tree = await getDirectoryTree(projectRoot, cache, { path: 'src/core', depth: 2 });
      expect(tree).toContain('src/core/');
      expect(tree).toContain('cache.ts');
      expect(tree).not.toContain('treesitter.ts');
    });

    it('get_architecture_notes returns clean concept labels without leaked regex escapes', async () => {
      const notes = await getArchitectureNotes(projectRoot, cache);
      expect(notes.keyConcepts.some(c => c.includes('\\'))).toBe(false);
    });

    it('TreeSitterManager truly lazy-loads grammars (init loads 0 grammars)', async () => {
      const freshMgr = new TreeSitterManager();
      await freshMgr.init();
      expect(freshMgr.getLoadedLanguages()).toHaveLength(0);
      await freshMgr.ensureLanguageForFile('foo.ts');
      expect(freshMgr.getLoadedLanguages()).toEqual(['typescript']);
      freshMgr.clearMemory();
      expect(freshMgr.getLoadedLanguages()).toHaveLength(0);
    });

    it('AST fixes: Python decorated methods, homonymous TS class methods, Java/C# public modifier, Rust impl/mod, and calls', async () => {
      await treeSitterManager.ensureLanguagesForFiles(['a.py', 'a.ts', 'a.java', 'a.rs']);

      // Python decorated methods inside class must remain kind='method' with parentSymbol
      const pyRes = parseFile('svc.py', `
class Svc:
    @staticmethod
    def build():
        return helper()
`);
      const pyMethod = pyRes.symbols.find(s => s.name === 'build');
      expect(pyMethod?.kind).toBe('method');
      expect(pyMethod?.parentSymbol).toBe('Svc');
      expect(pyMethod?.exported).toBe(false);
      expect(pyRes.calls?.some(c => c.calleeName === 'helper')).toBe(true);

      // Homonymous TS methods in two classes must NOT collide!
      const tsRes = parseFile('dual.ts', `
export class Alpha {
  parse() { return runAlpha(); }
}
export class Beta {
  parse() { return runBeta(); }
}
`);
      const parseMethods = tsRes.symbols.filter(s => s.name === 'parse');
      expect(parseMethods).toHaveLength(2);
      expect(parseMethods.map(m => m.parentSymbol).sort()).toEqual(['Alpha', 'Beta']);
      expect(tsRes.calls?.some(c => c.callerSymbol === 'Alpha.parse' && c.calleeName === 'runAlpha')).toBe(true);
      expect(tsRes.calls?.some(c => c.callerSymbol === 'Beta.parse' && c.calleeName === 'runBeta')).toBe(true);

      // Java private method containing string "public " must NOT be marked exported
      const javaRes = parseFile('Foo.java', `
public class Foo {
  private String secret() {
    return "public text inside string";
  }
}
`);
      const secretMethod = javaRes.symbols.find(s => s.name === 'secret');
      expect(secretMethod?.exported).toBe(false);
      expect(secretMethod?.parentSymbol).toBe('Foo');

      // Rust impl methods + mod declaration + type/const
      const rsRes = parseFile('lib.rs', `
mod storage;
pub type CacheKey = String;
pub const MAX_SIZE: usize = 64;
pub struct Engine;
impl Engine {
  pub fn run(&self) { storage_exec(); }
}
`);
      expect(rsRes.imports.some(i => i.from === 'self::storage')).toBe(true);
      expect(rsRes.symbols.some(s => s.name === 'CacheKey' && s.kind === 'type')).toBe(true);
      expect(rsRes.symbols.some(s => s.name === 'MAX_SIZE' && s.kind === 'const')).toBe(true);
      const runMethod = rsRes.symbols.find(s => s.name === 'run');
      expect(runMethod?.kind).toBe('method');
      expect(runMethod?.parentSymbol).toBe('Engine');
    });

    it('parses Vue SFC, Prisma, SQL, GraphQL, Protobuf and Terraform files', async () => {
      const vue = await parseFileAsync('App.vue', `<template><div/></template>\n<script setup lang="ts">\nimport { ref } from 'vue';\nexport function useCounter() { return ref(0); }\n</script>`);
      expect(vue.language).toBe('vue');
      expect(vue.symbols.some(s => s.name === 'useCounter')).toBe(true);

      const prisma = parseFile('schema.prisma', `model User {\n  id Int @id\n}\nenum Role {\n  ADMIN\n}`);
      expect(prisma.symbols.map(s => s.name)).toEqual(['User', 'Role']);

      const sql = parseFile('init.sql', `CREATE TABLE users (id INT PRIMARY KEY);\nCREATE VIEW active_users AS SELECT * FROM users;`);
      expect(sql.symbols.map(s => s.name)).toEqual(['users', 'active_users']);

      const gql = parseFile('schema.graphql', `type Query { user: User }\ninterface Node { id: ID! }`);
      expect(gql.symbols.map(s => s.name)).toEqual(['Query', 'Node']);

      const proto = parseFile('api.proto', `import "common.proto";\nmessage Req {}\nservice Api {\n  rpc GetUser(Req) returns (Req);\n}`);
      expect(proto.symbols.map(s => s.name)).toEqual(['Req', 'Api', 'GetUser']);

      const tf = parseFile('main.tf', `resource "aws_s3_bucket" "data" {}\nvariable "region" {}`);
      expect(tf.symbols.map(s => s.name)).toEqual(['aws_s3_bucket.data', 'region']);
    });

    it('resolves tsconfig paths, monorepo workspaces, Rust crate::, Go go.mod, and Python relative imports', () => {
      const known = new Set([
        'src/utils/math.ts',
        'packages/shared/src/index.ts',
        'src/storage/mod.rs',
        'internal/auth/handler.go',
        'app/core/utils.py',
      ]);
      const ctx = {
        baseUrl: undefined,
        tsPaths: [{ prefix: '@utils/', suffix: '', targets: ['src/utils/*'] }],
        workspaceMap: new Map([['@acme/shared', 'packages/shared']]),
        goModule: 'github.com/acme/api',
      };
      expect(resolveImportTarget('src/app.ts', '@utils/math', known, ctx)).toBe('src/utils/math.ts');
      expect(resolveImportTarget('apps/web/index.ts', '@acme/shared', known, ctx)).toBe('packages/shared/src/index.ts');
      expect(resolveImportTarget('src/main.rs', 'crate::storage::Cache', known, ctx)).toBe('src/storage/mod.rs');
      expect(resolveImportTarget('cmd/main.go', 'github.com/acme/api/internal/auth', known, ctx)).toBe('internal/auth/handler.go');
      expect(resolveImportTarget('app/services/user.py', '..core.utils', known, ctx)).toBe('app/core/utils.py');
    });
  });

  // ── 3. New Tools & FTS5 / Call Graph / Context Pack ─────────────
  describe('New v0.6.0 Tools & Capabilities', () => {
    it('supports FTS5 CamelCase/multi-word search and cursor pagination in search_symbols', async () => {
      const fts = await searchSymbols(projectRoot, cache, { query: 'symbol body' });
      expect(fts.matches.some(m => m.name === 'getSymbolBody')).toBe(true);

      const page1 = await searchSymbols(projectRoot, cache, { query: 'get', limit: 5, offset: 0 });
      expect(page1.matches).toHaveLength(5);
      expect(page1.nextOffset).toBe(5);
      const page2 = await searchSymbols(projectRoot, cache, { query: 'get', limit: 5, offset: 5 });
      expect(page2.matches[0]?.name).not.toBe(page1.matches[0]?.name);
    });

    it('get_symbol_references enriches hits with enclosingSymbol and scopes by definition path', async () => {
      const refs = await getSymbolReferences(projectRoot, cache, {
        symbol: 'CacheManager',
        path: 'src/core/cache.ts',
        limit: 15,
      });
      expect(refs.references.length).toBeGreaterThan(0);
      expect(refs.references.some(r => r.enclosingSymbol)).toBe(true);
    });

    it('get_symbol_bodies extracts multiple symbols across files in one batch call', async () => {
      const res = await getSymbolBodies(projectRoot, cache, {
        targets: [
          { path: 'src/core/cache.ts', symbol: 'CacheManager.upsertFile' },
          { path: 'src/core/utils.ts', symbol: 'formatBytes' },
        ],
        lineNumbers: true,
      });
      expect(res.totalFound).toBe(2);
      expect('body' in res.items[0]! && res.items[0].body).toContain(': ');
    });

    it('get_files_overview inspects multiple files via glob pattern', async () => {
      const res = await getFilesOverview(projectRoot, cache, { glob: 'src/core/*.ts', detail: 'signatures' });
      expect(res.totalFiles).toBeGreaterThanOrEqual(5);
      expect(res.files.some(f => !('error' in f) && f.file === 'src/core/cache.ts')).toBe(true);
    });

    it('get_call_graph returns AST callers and callees from SQLite', async () => {
      const cg = await getCallGraph(projectRoot, cache, {
        symbol: 'resolveRoot',
        path: 'src/core/paths.ts',
        direction: 'callers',
      });
      expect(cg.callers.length).toBeGreaterThan(0);

      const callees = await getCallGraph(projectRoot, cache, {
        symbol: 'startServer',
        path: 'src/server.ts',
        direction: 'callees',
      });
      expect(callees.callees.some(c => c.calleeName === 'createServer')).toBe(true);
    });

    it('get_context_pack assembles a budget-bounded bundle with target + types + callees + callers', async () => {
      const pack = await getContextPack(projectRoot, cache, {
        path: 'src/tools/refresh.ts',
        symbol: 'refreshIndex',
        budgetTokens: 2000,
      });
      expect(pack.usedTokens).toBeLessThanOrEqual(2100);
      expect(pack.sections.some(s => s.role === 'target')).toBe(true);
      expect(pack.sections.some(s => s.role === 'callee' || s.role === 'type')).toBe(true);
    });

    it('search_patterns finds env_vars and implements across the repo', async () => {
      const envVars = await searchPatterns(projectRoot, cache, { pattern: 'env_vars' });
      expect(envVars.matches.some(m => m.match === 'TOKENDIET_MAX_TOKENS')).toBe(true);

      const impls = await searchPatterns(projectRoot, cache, { pattern: 'implements', target: 'TargetAdapter' });
      expect(impls.matches.length).toBeGreaterThanOrEqual(3);
    });

    it('get_diagnostics executes local tsc --noEmit cleanly', async () => {
      const diag = await getDiagnostics(projectRoot);
      expect(diag.available).toBe(true);
      expect(diag.engine).toContain('tsc');
      expect(diag.errorCount).toBe(0);
    });

    it('records and summarizes token telemetry via get_token_metrics and cleanStaleCaches works safely', async () => {
      cache.recordMetric('test_tool', 200, 2000);
      const metrics = await getTokenMetrics(cache);
      expect(metrics.totalCalls).toBeGreaterThanOrEqual(1);
      expect(metrics.totalSavedTokens).toBeGreaterThanOrEqual(1800);

      const gcDir = mkdtempSync(join(tmpdir(), 'tokendiet-gc-'));
      const prevCacheDir = process.env.TOKENDIET_CACHE_DIR;
      try {
        process.env.TOKENDIET_CACHE_DIR = gcDir;
        const fakeDeletedProject = join(gcDir, 'deleted_repo');
        mkdirSync(fakeDeletedProject);
        const orphanCache = new CacheManager(fakeDeletedProject);
        orphanCache.close();
        rmSync(fakeDeletedProject, { recursive: true, force: true });

        const gc = cleanStaleCaches(30);
        expect(gc.removedDbs).toBe(1);
      } finally {
        if (prevCacheDir === undefined) delete process.env.TOKENDIET_CACHE_DIR;
        else process.env.TOKENDIET_CACHE_DIR = prevCacheDir;
        rmSync(gcDir, { recursive: true, force: true });
      }
    });
  });

  // ── 4. MCP Protocol, Profiles, Compact Format, Budget, Resources, HTTP ──
  describe('MCP Server Protocol, Compact Format & HTTP Daemon', () => {
    it('supports minimal (9), standard (16), and full (26) profiles with readOnlyHint annotations', async () => {
      const checkProfile = async (profile: 'minimal' | 'standard' | 'full', expectedCount: number) => {
        const server = createServer({ profile });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'test', version: '1.0' });
        await client.connect(ct);
        const { tools } = await client.listTools();
        expect(tools).toHaveLength(expectedCount);
        expect(tools.every(t => t.annotations?.readOnlyHint === true)).toBe(true);
        await client.close();
        await server.close();
      };

      await checkProfile('minimal', 9);
      await checkProfile('standard', 16);
      await checkProfile('full', ALL_TOOL_NAMES.length);
    });

    it('returns compact format by default, enforces maxTokens budget, and serves Resources & Prompts', async () => {
      const server = createServer({ profile: 'full' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'test', version: '1.0' });
      await client.connect(ct);

      // Call get_module_graph with strict maxTokens=600 -> must stay bounded!
      const mgRes = await client.callTool({
        name: 'get_module_graph',
        arguments: { root: projectRoot, aggregate: false, maxTokens: 600 },
      });
      const mgText = (mgRes.content as Array<{ text: string }>)[0]!.text;
      expect(estimateCodeTokens(mgText)).toBeLessThanOrEqual(660);
      expect(mgText).toContain('_truncated');

      // Resources & Prompts
      const resources = await client.listResources();
      expect(resources.resources.some(r => r.uri === 'tokendiet://project/summary')).toBe(true);
      const prompts = await client.listPrompts();
      expect(prompts.prompts.map(p => p.name)).toContain('onboard');
      expect(prompts.prompts.map(p => p.name)).toContain('pr-review');

      await client.close();
      await server.close();
    });

    it('formatAndBudgetResponse yields >40% savings in compact mode vs JSON on find_dead_code', () => {
      const sample = {
        unusedExports: Array.from({ length: 20 }, (_, i) => ({
          file: `src/mod${i}.ts`,
          symbol: `unusedFn${i}`,
          kind: 'function',
          line: i + 1,
          confidence: 'high',
          reason: 'Exported but never imported by name from any file',
        })),
        unusedFiles: [],
        summary: { totalUnusedExports: 20, totalUnusedFiles: 0, filesAnalyzed: 20, exportsAnalyzed: 40, cacheUsed: true },
      };
      const jsonOut = formatAndBudgetResponse('find_dead_code', sample, 'json', 10_000);
      const compactOut = formatAndBudgetResponse('find_dead_code', sample, 'compact', 10_000);
      expect(compactOut.tokens).toBeLessThan(jsonOut.tokens * 0.5);
    });

    it('starts Streamable HTTP daemon and responds to /health', async () => {
      const httpServer = await startHttpServer(0, '127.0.0.1');
      try {
        const addr = httpServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const resp = await fetch(`http://127.0.0.1:${port}/health`);
        expect(resp.status).toBe(200);
        const body = await resp.json() as { status: string; version: string };
        expect(body.status).toBe('ok');
      } finally {
        httpServer.close();
      }
    });
  });

  // ── 5. Compact RULE.md & Extended Installer Adapters ────────────
  describe('Compact RULE.md & Extended Installer Adapters', () => {
    it('keeps RULE.md ultra-compact (<450 tokens) compared to full SKILL.md', () => {
      const rule = getRuleContent();
      const skill = getSkillContent();
      expect(estimateCodeTokens(rule)).toBeLessThan(450);
      expect(rule.length).toBeLessThan(skill.length);
    });

    it('installs and uninstalls cleanly across Cursor, Windsurf, VS Code, Codex, Cline and Zed', async () => {
      const tmpHome = mkdtempSync(join(tmpdir(), 'tokendiet-extra-adapters-'));
      try {
        const adapters = [
          new CursorAdapter(),
          new WindsurfAdapter(),
          new VsCodeAdapter(),
          new CodexAdapter(),
          new ClineAdapter(),
          new ZedAdapter(),
        ];

        for (const adapter of adapters) {
          const ins = await adapter.install({ homeDir: tmpHome, cwd: tmpHome, mode: 'npm', silent: true });
          expect(ins.success).toBe(true);
          const status = await adapter.getStatus({ homeDir: tmpHome, cwd: tmpHome });
          expect(status.mcpConfigured).toBe(true);
          const unins = await adapter.uninstall({ homeDir: tmpHome, cwd: tmpHome, silent: true });
          expect(unins.success).toBe(true);
          const after = await adapter.getStatus({ homeDir: tmpHome, cwd: tmpHome });
          expect(after.mcpConfigured).toBe(false);
        }

        // Verify Codex TOML format explicitly
        const codex = new CodexAdapter();
        await codex.install({ homeDir: tmpHome, mode: 'npm', silent: true });
        const toml = readFileSync(join(tmpHome, '.codex', 'config.toml'), 'utf-8');
        expect(toml).toContain('[mcp_servers.tokendiet]');
      } finally {
        rmSync(tmpHome, { recursive: true, force: true });
      }
    });
  });
});
