import { DatabaseSync, StatementSync } from 'node:sqlite';
import { mkdirSync, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { getCacheDir, hashRoot } from './paths.js';
import { normalizeLang } from './utils.js';
import type {
  SymbolInfo,
  ImportInfo,
  ReExportInfo,
  CallInfo,
  RouteInfo,
  Precision,
  TokenMetricsOutput,
  TokenMetricsByTool,
} from '../types/index.js';

export const SCHEMA_VERSION = 3;
export const PARSER_VERSION = '0.6.1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  mtime REAL NOT NULL,
  size INTEGER NOT NULL,
  lang TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'regex',
  lines INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  precision TEXT NOT NULL DEFAULT 'approx',
  purpose TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER NOT NULL,
  end_line INTEGER,
  parent_symbol TEXT NOT NULL DEFAULT '',
  signature TEXT NOT NULL,
  doc TEXT NOT NULL DEFAULT '',
  exported INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (file_path) REFERENCES files(path) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL,
  from_module TEXT NOT NULL,
  names TEXT NOT NULL,
  is_external INTEGER NOT NULL,
  is_default INTEGER NOT NULL,
  is_type_only INTEGER NOT NULL DEFAULT 0,
  is_star_export INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (file_path) REFERENCES files(path) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS exports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL,
  name TEXT NOT NULL,
  exported_as TEXT NOT NULL,
  from_module TEXT NOT NULL DEFAULT '',
  line INTEGER NOT NULL,
  is_star INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (file_path) REFERENCES files(path) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL,
  caller_symbol TEXT NOT NULL,
  callee_name TEXT NOT NULL,
  line INTEGER NOT NULL,
  FOREIGN KEY (file_path) REFERENCES files(path) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS routes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  handler TEXT NOT NULL,
  FOREIGN KEY (file_path) REFERENCES files(path) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  tool TEXT NOT NULL,
  returned_tokens INTEGER NOT NULL,
  raw_equivalent_tokens INTEGER NOT NULL,
  saved_tokens INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_symbols_exported ON symbols(exported, file_path);
CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(file_path);
CREATE INDEX IF NOT EXISTS idx_exports_file ON exports(file_path);
CREATE INDEX IF NOT EXISTS idx_calls_callee ON calls(callee_name);
CREATE INDEX IF NOT EXISTS idx_calls_caller ON calls(file_path, caller_symbol);
CREATE INDEX IF NOT EXISTS idx_routes_file ON routes(file_path);
CREATE INDEX IF NOT EXISTS idx_files_mtime ON files(path, mtime, size);
`;

const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
  symbol_id UNINDEXED,
  file_path UNINDEXED,
  name,
  tokens,
  signature,
  doc
);
`;

/** Split camelCase / PascalCase / snake_case identifiers into searchable tokens */
export function tokenizeIdentifier(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-./:]+/g, ' ')
    .toLowerCase()
    .trim();
}

interface PrecompiledStatements {
  getMeta: StatementSync;
  setMeta: StatementSync;
  getFileMtime: StatementSync;
  getFileUnchanged: StatementSync;
  upsertFile: StatementSync;
  deleteSymbolsByFile: StatementSync;
  insertSymbol: StatementSync;
  deleteImportsByFile: StatementSync;
  insertImport: StatementSync;
  deleteExportsByFile: StatementSync;
  insertExport: StatementSync;
  deleteCallsByFile: StatementSync;
  insertCall: StatementSync;
  deleteRoutesByFile: StatementSync;
  insertRoute: StatementSync;
  getFileOverview: StatementSync;
  getSymbolsForFile: StatementSync;
  getImportsForFile: StatementSync;
  getExportsForFile: StatementSync;
  getCallsForFile: StatementSync;
  getAllFiles: StatementSync;
  getAllExportedSymbols: StatementSync;
  getAllSymbolCounts: StatementSync;
  getAllReExports: StatementSync;
  getFilesWithSymbols: StatementSync;
  getFilesByExt: StatementSync;
  getStats: StatementSync;
  getLanguages: StatementSync;
  getImportGraph: StatementSync;
  getCallsByCallee: StatementSync;
  getCallsByCaller: StatementSync;
  getAllRoutes: StatementSync;
  insertMetric: StatementSync;
  getMetricsByTool: StatementSync;
  deleteFile: StatementSync;
  deleteFtsByFile?: StatementSync;
  insertFts?: StatementSync;
}

export class CacheManager {
  private db: DatabaseSync;
  private dbPath: string;
  private root: string;
  private stmts!: PrecompiledStatements;
  private ftsAvailable = false;

  constructor(root: string) {
    this.root = root;
    const cacheDir = getCacheDir();
    mkdirSync(cacheDir, { recursive: true });

    const rootHash = hashRoot(root);
    this.dbPath = join(cacheDir, `${rootHash}.db`);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA busy_timeout=10000');
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec('PRAGMA cache_size=-32000');
    this.db.exec('PRAGMA foreign_keys=ON');
    this.initSchema();
    this.prepareStatements();

    // Auto-invalidate stale AST cache entries when upgrading parser format across TokenDiet versions (preserves metrics)
    try {
      const storedParserVer = (this.stmts.getMeta.get('parser_version') as { value?: string } | undefined)?.value;
      const indexedAt = (this.stmts.getMeta.get('indexed_at') as { value?: string } | undefined)?.value;
      if (indexedAt && storedParserVer !== PARSER_VERSION) {
        this.db.exec(`
          DELETE FROM calls;
          DELETE FROM exports;
          DELETE FROM imports;
          DELETE FROM symbols;
          DELETE FROM routes;
          DELETE FROM files;
          DELETE FROM meta WHERE key IN ('indexed_at', 'routes_indexed_at');
        `);
        if (this.ftsAvailable) {
          try { this.db.exec('DELETE FROM symbols_fts'); } catch {}
        }
      }
      if (storedParserVer !== PARSER_VERSION) {
        this.stmts.setMeta.run('parser_version', PARSER_VERSION);
      }
    } catch {
      // Non-fatal
    }

    // Persist root path & access timestamp for cache GC
    try {
      this.stmts.setMeta.run('root_path', this.root);
      this.stmts.setMeta.run('last_access', String(Date.now()));
    } catch {
      // Non-fatal
    }
  }

  getDbPath(): string {
    return this.dbPath;
  }

  getSchemaVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    return row?.user_version ?? 0;
  }

  hasFts(): boolean {
    return this.ftsAvailable;
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    try {
      const info = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (info.length > 0 && !info.some(c => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    } catch {
      // Ignore
    }
  }

  private initSchema(): void {
    const currentVersion = this.getSchemaVersion();
    this.db.exec(SCHEMA);

    // Non-destructive column migrations from v1/v2 -> v3
    this.ensureColumn('symbols', 'end_line', 'INTEGER');
    this.ensureColumn('symbols', 'parent_symbol', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('files', 'purpose', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('files', 'content_hash', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('imports', 'is_type_only', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('imports', 'is_star_export', 'INTEGER NOT NULL DEFAULT 0');

    // Legacy v1 rename of imports.module -> imports.from_module
    try {
      const importsInfo = this.db.prepare('PRAGMA table_info(imports)').all() as Array<{ name: string }>;
      const hasFromModule = importsInfo.some(col => col.name === 'from_module');
      if (!hasFromModule && importsInfo.length > 0) {
        if (importsInfo.some(col => col.name === 'module')) {
          this.db.exec('ALTER TABLE imports RENAME COLUMN module TO from_module');
        } else {
          this.db.exec('DROP TABLE IF EXISTS imports');
          this.db.exec(SCHEMA);
        }
      }
    } catch {
      // Ignore
    }

    // Initialize FTS5 virtual table if supported by SQLite build
    try {
      this.db.exec(FTS_SCHEMA);
      this.ftsAvailable = true;
    } catch {
      this.ftsAvailable = false;
    }

    // Auto-backfill FTS5 if symbols exist while symbols_fts is empty (e.g. upgraded from v1/v2)
    if (this.ftsAvailable) {
      try {
        const ftsCount = (this.db.prepare('SELECT COUNT(*) as c FROM symbols_fts').get() as { c: number } | undefined)?.c ?? 0;
        const symCount = (this.db.prepare('SELECT COUNT(*) as c FROM symbols').get() as { c: number } | undefined)?.c ?? 0;
        if (ftsCount === 0 && symCount > 0) {
          const allSyms = this.db.prepare('SELECT rowid as id, file_path, name, signature, doc FROM symbols').all() as Array<{
            id: number; file_path: string; name: string; signature: string; doc: string;
          }>;
          const ins = this.db.prepare('INSERT INTO symbols_fts (symbol_id, file_path, name, tokens, signature, doc) VALUES (?, ?, ?, ?, ?, ?)');
          this.db.exec('BEGIN IMMEDIATE');
          try {
            for (const s of allSyms) {
              ins.run(s.id, s.file_path, s.name, tokenizeIdentifier(s.name), s.signature, s.doc);
            }
            this.db.exec('COMMIT');
          } catch {
            this.db.exec('ROLLBACK');
          }
        }
      } catch {
        // Non-fatal
      }
    }

    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  private prepareStatements(): void {
    this.stmts = {
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
      getFileMtime: this.db.prepare('SELECT mtime FROM files WHERE path = ?'),
      getFileUnchanged: this.db.prepare('SELECT mtime, size, precision FROM files WHERE path = ?'),
      upsertFile: this.db.prepare(`
        INSERT OR REPLACE INTO files (path, mtime, size, lang, tier, lines, bytes, precision, purpose, content_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      deleteSymbolsByFile: this.db.prepare('DELETE FROM symbols WHERE file_path = ?'),
      insertSymbol: this.db.prepare(`
        INSERT INTO symbols (file_path, name, kind, line, end_line, parent_symbol, signature, doc, exported)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      deleteImportsByFile: this.db.prepare('DELETE FROM imports WHERE file_path = ?'),
      insertImport: this.db.prepare(`
        INSERT INTO imports (file_path, from_module, names, is_external, is_default, is_type_only, is_star_export)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      deleteExportsByFile: this.db.prepare('DELETE FROM exports WHERE file_path = ?'),
      insertExport: this.db.prepare(`
        INSERT INTO exports (file_path, name, exported_as, from_module, line, is_star)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
      deleteCallsByFile: this.db.prepare('DELETE FROM calls WHERE file_path = ?'),
      insertCall: this.db.prepare(`
        INSERT INTO calls (file_path, caller_symbol, callee_name, line)
        VALUES (?, ?, ?, ?)
      `),
      deleteRoutesByFile: this.db.prepare('DELETE FROM routes WHERE file_path = ?'),
      insertRoute: this.db.prepare(`
        INSERT INTO routes (file_path, method, path, handler)
        VALUES (?, ?, ?, ?)
      `),
      getFileOverview: this.db.prepare(`
        SELECT path, lang, tier, lines, bytes, precision, purpose, content_hash
        FROM files WHERE path = ?
      `),
      getSymbolsForFile: this.db.prepare(`
        SELECT name, kind, line, end_line, parent_symbol, signature, doc, exported
        FROM symbols WHERE file_path = ?
        ORDER BY line
      `),
      getImportsForFile: this.db.prepare(`
        SELECT from_module, names, is_external, is_default, is_type_only, is_star_export
        FROM imports WHERE file_path = ?
      `),
      getExportsForFile: this.db.prepare(`
        SELECT name, exported_as, from_module, line, is_star
        FROM exports WHERE file_path = ?
        ORDER BY line
      `),
      getCallsForFile: this.db.prepare(`
        SELECT caller_symbol, callee_name, line
        FROM calls WHERE file_path = ?
        ORDER BY line
      `),
      getAllFiles: this.db.prepare('SELECT path, lang, bytes, lines, mtime, size FROM files'),
      getAllExportedSymbols: this.db.prepare(`
        SELECT file_path as file, name, kind, line, parent_symbol, signature, doc
        FROM symbols
        WHERE exported = 1
        ORDER BY file_path, line
      `),
      getAllSymbolCounts: this.db.prepare(`
        SELECT file_path as file, COUNT(*) as count
        FROM symbols
        GROUP BY file_path
      `),
      getAllReExports: this.db.prepare(`
        SELECT file_path as file, name, exported_as, from_module, line, is_star
        FROM exports
      `),
      getFilesWithSymbols: this.db.prepare(`
        SELECT f.path, f.lang, f.lines,
               COALESCE(SUM(CASE WHEN s.exported = 1 THEN 1 ELSE 0 END), 0) as exportCount
        FROM files f
        JOIN symbols s ON f.path = s.file_path
        GROUP BY f.path
      `),
      getFilesByExt: this.db.prepare(`
        SELECT path, lang, lines, bytes FROM files
        WHERE path LIKE ? ESCAPE '\\'
      `),
      getStats: this.db.prepare(`
        SELECT COUNT(*) as fileCount, SUM(bytes) as totalBytes, SUM(lines) as totalLines
        FROM files
      `),
      getLanguages: this.db.prepare(`
        SELECT lang, COUNT(*) as fileCount, SUM(lines) as totalLines
        FROM files
        GROUP BY lang
      `),
      getImportGraph: this.db.prepare(`
        SELECT file_path as "from", from_module as "to", names, is_external as isExternal,
               is_type_only as isTypeOnly, is_star_export as isStarExport
        FROM imports
        WHERE (? = '' OR file_path LIKE (? || '%') ESCAPE '\\')
      `),
      getCallsByCallee: this.db.prepare(`
        SELECT file_path as callerFile, caller_symbol as callerSymbol, callee_name as calleeName, line
        FROM calls
        WHERE callee_name = ?
        ORDER BY file_path, line
        LIMIT ?
      `),
      getCallsByCaller: this.db.prepare(`
        SELECT file_path as callerFile, caller_symbol as callerSymbol, callee_name as calleeName, line
        FROM calls
        WHERE (? = '' OR file_path = ?) AND (caller_symbol = ? OR caller_symbol LIKE ('%.' || ?))
        ORDER BY line
        LIMIT ?
      `),
      getAllRoutes: this.db.prepare(`
        SELECT file_path as file, method, path, handler
        FROM routes
        ORDER BY file_path, path
      `),
      insertMetric: this.db.prepare(`
        INSERT INTO metrics (ts, tool, returned_tokens, raw_equivalent_tokens, saved_tokens)
        VALUES (?, ?, ?, ?, ?)
      `),
      getMetricsByTool: this.db.prepare(`
        SELECT tool,
               COUNT(*) as calls,
               SUM(returned_tokens) as returnedTokens,
               SUM(raw_equivalent_tokens) as rawEquivalentTokens,
               SUM(saved_tokens) as savedTokens
        FROM metrics
        GROUP BY tool
        ORDER BY savedTokens DESC
      `),
      deleteFile: this.db.prepare('DELETE FROM files WHERE path = ?'),
    };

    if (this.ftsAvailable) {
      this.stmts.deleteFtsByFile = this.db.prepare('DELETE FROM symbols_fts WHERE file_path = ?');
      this.stmts.insertFts = this.db.prepare(`
        INSERT INTO symbols_fts (symbol_id, file_path, name, tokens, signature, doc)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
    }
  }

  withTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ── File Operations ─────────────────────────────────────────────

  getFileMtime(path: string): number | null {
    const row = this.stmts.getFileMtime.get(path) as { mtime: number } | undefined;
    return row ? row.mtime : null;
  }

  isFileUnchanged(path: string, mtime: number, size: number, requireFullPrecision = false): boolean {
    const row = this.stmts.getFileUnchanged.get(path) as { mtime: number; size: number; precision?: string } | undefined;
    if (!row) return false;
    if (requireFullPrecision && row.precision === 'approx') return false;
    return Math.abs(row.mtime - mtime) < 0.001 && row.size === size;
  }

  upsertFile(
    path: string,
    mtime: number,
    size: number,
    lang: string,
    tier: string,
    lines: number,
    bytes: number,
    precision: Precision = 'approx',
    symbols: SymbolInfo[] = [],
    imports: ImportInfo[] = [],
    purpose: string = '',
    extra?: {
      contentHash?: string;
      reExports?: ReExportInfo[];
      calls?: CallInfo[];
      routes?: RouteInfo[];
    },
  ): void {
    if (this.isFileUnchanged(path, mtime, size, precision === 'full')) {
      return;
    }

    const canonicalLang = normalizeLang(lang);
    this.stmts.upsertFile.run(
      path,
      mtime,
      size,
      canonicalLang,
      tier,
      lines,
      bytes,
      precision,
      purpose,
      extra?.contentHash ?? '',
    );

    this.stmts.deleteSymbolsByFile.run(path);
    if (this.ftsAvailable && this.stmts.deleteFtsByFile) {
      this.stmts.deleteFtsByFile.run(path);
    }

    for (const sym of symbols) {
      const info = this.stmts.insertSymbol.run(
        path,
        sym.name,
        sym.kind,
        sym.line,
        sym.endLine ?? null,
        sym.parentSymbol ?? '',
        sym.signature,
        sym.doc || '',
        sym.exported ? 1 : 0,
      );
      if (this.ftsAvailable && this.stmts.insertFts) {
        this.stmts.insertFts.run(
          Number(info.lastInsertRowid),
          path,
          sym.name,
          tokenizeIdentifier(sym.parentSymbol ? `${sym.parentSymbol} ${sym.name}` : sym.name),
          sym.signature,
          sym.doc || '',
        );
      }
    }

    this.stmts.deleteImportsByFile.run(path);
    for (const imp of imports) {
      this.stmts.insertImport.run(
        path,
        imp.from,
        JSON.stringify(imp.names),
        imp.isExternal ? 1 : 0,
        imp.isDefault ? 1 : 0,
        imp.isTypeOnly ? 1 : 0,
        imp.isStarExport ? 1 : 0,
      );
    }

    this.stmts.deleteExportsByFile.run(path);
    if (extra?.reExports) {
      for (const re of extra.reExports) {
        this.stmts.insertExport.run(
          path,
          re.name,
          re.exportedAs,
          re.from,
          re.line,
          re.isStar ? 1 : 0,
        );
      }
    }

    this.stmts.deleteCallsByFile.run(path);
    if (extra?.calls) {
      for (const c of extra.calls) {
        this.stmts.insertCall.run(path, c.callerSymbol, c.calleeName, c.line);
      }
    }

    if (extra?.routes !== undefined) {
      this.stmts.deleteRoutesByFile.run(path);
      for (const r of extra.routes) {
        this.stmts.insertRoute.run(path, r.method, r.path, r.handler);
      }
    }
  }

  deleteFile(path: string): void {
    this.stmts.deleteFile.run(path);
    this.stmts.deleteSymbolsByFile.run(path);
    this.stmts.deleteImportsByFile.run(path);
    this.stmts.deleteExportsByFile.run(path);
    this.stmts.deleteCallsByFile.run(path);
    this.stmts.deleteRoutesByFile.run(path);
    if (this.ftsAvailable && this.stmts.deleteFtsByFile) {
      this.stmts.deleteFtsByFile.run(path);
    }
  }

  removeStaleFiles(validPaths: Set<string>): number {
    const allFiles = this.stmts.getAllFiles.all() as Array<{ path: string }>;
    let removed = 0;

    for (const f of allFiles) {
      if (!validPaths.has(f.path)) {
        this.deleteFile(f.path);
        removed++;
      }
    }

    return removed;
  }

  getFileOverview(path: string): {
    lang: string;
    tier: string;
    lines: number;
    bytes: number;
    precision: string;
    purpose: string;
    symbols: SymbolInfo[];
    imports: ImportInfo[];
    reExports: ReExportInfo[];
    calls: CallInfo[];
  } | null {
    const file = this.stmts.getFileOverview.get(path) as {
      lang: string;
      tier: string;
      lines: number;
      bytes: number;
      precision: string;
      purpose: string;
    } | undefined;

    if (!file) return null;

    const rawSymbols = this.stmts.getSymbolsForFile.all(path) as Array<{
      name: string;
      kind: string;
      line: number;
      end_line: number | null;
      parent_symbol: string;
      signature: string;
      doc: string;
      exported: number;
    }>;

    const rawImports = this.stmts.getImportsForFile.all(path) as Array<{
      from_module: string;
      names: string;
      is_external: number;
      is_default: number;
      is_type_only: number;
      is_star_export: number;
    }>;

    const rawReExports = this.stmts.getExportsForFile.all(path) as Array<{
      name: string;
      exported_as: string;
      from_module: string;
      line: number;
      is_star: number;
    }>;

    const rawCalls = this.stmts.getCallsForFile.all(path) as Array<{
      caller_symbol: string;
      callee_name: string;
      line: number;
    }>;

    return {
      lang: file.lang,
      tier: file.tier,
      lines: file.lines,
      bytes: file.bytes,
      precision: file.precision,
      purpose: file.purpose,
      symbols: rawSymbols.map(s => ({
        name: s.name,
        kind: s.kind as SymbolInfo['kind'],
        line: s.line,
        endLine: s.end_line ?? undefined,
        parentSymbol: s.parent_symbol || undefined,
        signature: s.signature,
        doc: s.doc,
        exported: Boolean(s.exported),
      })),
      imports: rawImports.map(i => ({
        from: i.from_module,
        names: JSON.parse(i.names),
        isExternal: Boolean(i.is_external),
        isDefault: Boolean(i.is_default),
        isTypeOnly: Boolean(i.is_type_only) || undefined,
        isStarExport: Boolean(i.is_star_export) || undefined,
      })),
      reExports: rawReExports.map(e => ({
        name: e.name,
        exportedAs: e.exported_as,
        from: e.from_module,
        line: e.line,
        isStar: Boolean(e.is_star) || undefined,
      })),
      calls: rawCalls.map(c => ({
        callerSymbol: c.caller_symbol,
        calleeName: c.callee_name,
        line: c.line,
      })),
    };
  }

  getAllFiles(): Array<{ path: string; lang: string; bytes: number; lines: number; mtime?: number; size?: number }> {
    return this.stmts.getAllFiles.all() as Array<{ path: string; lang: string; bytes: number; lines: number; mtime?: number; size?: number }>;
  }

  getAllExportedSymbols(): Array<{
    file: string;
    name: string;
    kind: SymbolInfo['kind'];
    line: number;
    parentSymbol?: string;
    signature: string;
    doc: string;
  }> {
    const rows = this.stmts.getAllExportedSymbols.all() as Array<{
      file: string;
      name: string;
      kind: string;
      line: number;
      parent_symbol: string;
      signature: string;
      doc: string;
    }>;
    return rows.map(r => ({
      file: r.file,
      name: r.name,
      kind: r.kind as SymbolInfo['kind'],
      line: r.line,
      parentSymbol: r.parent_symbol || undefined,
      signature: r.signature,
      doc: r.doc,
    }));
  }

  getAllSymbolCounts(): Map<string, number> {
    const rows = this.stmts.getAllSymbolCounts.all() as Array<{ file: string; count: number }>;
    return new Map(rows.map(r => [r.file, r.count]));
  }

  getAllReExports(): Array<ReExportInfo & { file: string }> {
    const rows = this.stmts.getAllReExports.all() as Array<{
      file: string;
      name: string;
      exported_as: string;
      from_module: string;
      line: number;
      is_star: number;
    }>;
    return rows.map(r => ({
      file: r.file,
      name: r.name,
      exportedAs: r.exported_as,
      from: r.from_module,
      line: r.line,
      isStar: Boolean(r.is_star) || undefined,
    }));
  }

  getFilesWithSymbols(): Array<{ path: string; lang: string; lines: number; exportCount: number }> {
    return this.stmts.getFilesWithSymbols.all() as Array<{ path: string; lang: string; lines: number; exportCount: number }>;
  }

  getFilesByExt(ext: string): Array<{ path: string; lang: string; lines: number; bytes: number }> {
    const escapedExt = escapeLike(ext);
    return this.stmts.getFilesByExt.all(`%.${escapedExt}`) as Array<{
      path: string;
      lang: string;
      lines: number;
      bytes: number;
    }>;
  }

  // ── Symbol Search (LIKE + FTS5 Hybrid) ──────────────────────────

  searchSymbols(
    query: string,
    kind?: string,
    limit = 30,
    filePattern?: string,
    offset = 0,
  ): Array<SymbolInfo & { file: string }> {
    const trimmed = query.trim();

    // 1. Try standard exact/prefix/substring LIKE query first (handles symbols with %, _, $, etc. safely)
    const escapedQuery = escapeLike(trimmed);
    let sql = `
      SELECT s.name, s.kind, s.line, s.end_line, s.parent_symbol, s.signature, s.doc, s.exported, s.file_path as file
      FROM symbols s
      WHERE (s.name LIKE ('%' || ? || '%') ESCAPE '\\' OR (s.parent_symbol != '' AND (s.parent_symbol || '.' || s.name) LIKE ('%' || ? || '%') ESCAPE '\\'))
    `;
    const params: (string | number)[] = [escapedQuery, escapedQuery];

    if (kind && kind !== 'all') {
      sql += ' AND s.kind = ?';
      params.push(kind);
    }

    if (filePattern) {
      const globPattern = escapeLike(filePattern).replace(/\*/g, '%');
      sql += ` AND s.file_path LIKE ? ESCAPE '\\'`;
      params.push(globPattern);
    }

    sql += ' ORDER BY CASE WHEN LOWER(s.name) = LOWER(?) THEN 0 WHEN LOWER(s.name) LIKE (LOWER(?) || \'%\') ESCAPE \'\\\' THEN 1 ELSE 2 END, s.exported DESC, s.file_path, s.line LIMIT ? OFFSET ?';
    params.push(trimmed, escapedQuery, limit, offset);

    let rows: Array<{
      name: string;
      kind: string;
      line: number;
      end_line: number | null;
      parent_symbol: string;
      signature: string;
      doc: string;
      exported: number;
      file: string;
    }> = [];

    try {
      rows = this.db.prepare(sql).all(...params) as typeof rows;
    } catch {
      rows = [];
    }

    // 2. If FTS5 is available and query has multi-word / camelCase / docstring terms (and LIKE returned fewer than limit), augment with FTS5!
    if (this.ftsAvailable && trimmed.length >= 2 && rows.length < limit && !/[%_$]/.test(trimmed)) {
      const ftsTokens = tokenizeIdentifier(trimmed)
        .split(/\s+/)
        .map(t => t.replace(/[^a-z0-9]/gi, ''))
        .filter(t => t.length >= 2);

      if (ftsTokens.length > 0) {
        const ftsMatch = ftsTokens.map(t => `${t}*`).join(' AND ');
        let ftsSql = `
          SELECT s.name, s.kind, s.line, s.end_line, s.parent_symbol, s.signature, s.doc, s.exported, s.file_path as file
          FROM symbols_fts
          JOIN symbols s ON s.rowid = CAST(symbols_fts.symbol_id AS INTEGER)
          WHERE symbols_fts MATCH ?
        `;
        const ftsParams: (string | number)[] = [ftsMatch];
        if (kind && kind !== 'all') {
          ftsSql += ' AND s.kind = ?';
          ftsParams.push(kind);
        }
        if (filePattern) {
          const globPattern = escapeLike(filePattern).replace(/\*/g, '%');
          ftsSql += ` AND s.file_path LIKE ? ESCAPE '\\'`;
          ftsParams.push(globPattern);
        }
        ftsSql += ' ORDER BY bm25(symbols_fts), s.exported DESC LIMIT ?';
        ftsParams.push(limit);

        try {
          const ftsRows = this.db.prepare(ftsSql).all(...ftsParams) as typeof rows;
          const seen = new Set(rows.map(r => `${r.file}:${r.line}:${r.name}`));
          for (const fr of ftsRows) {
            const key = `${fr.file}:${fr.line}:${fr.name}`;
            if (!seen.has(key)) {
              seen.add(key);
              rows.push(fr);
              if (rows.length >= limit) break;
            }
          }
        } catch {
          // Ignore FTS syntax errors
        }
      }
    }

    return rows.map(r => ({
      name: r.name,
      kind: r.kind as SymbolInfo['kind'],
      line: r.line,
      endLine: r.end_line ?? undefined,
      parentSymbol: r.parent_symbol || undefined,
      signature: r.signature,
      doc: r.doc,
      exported: Boolean(r.exported),
      file: r.file,
    }));
  }

  // ── Import Graph & Call Graph & Routes ──────────────────────────

  getImportGraph(prefix = ''): Array<{
    from: string;
    to: string;
    names: string[];
    isExternal: boolean;
    isTypeOnly?: boolean;
    isStarExport?: boolean;
  }> {
    const escapedPrefix = escapeLike(prefix);
    const rows = this.stmts.getImportGraph.all(prefix, escapedPrefix) as Array<{
      from: string;
      to: string;
      names: string;
      isExternal: number;
      isTypeOnly?: number;
      isStarExport?: number;
    }>;

    return rows.map(r => ({
      from: r.from,
      to: r.to,
      names: JSON.parse(r.names),
      isExternal: Boolean(r.isExternal),
      isTypeOnly: Boolean(r.isTypeOnly) || undefined,
      isStarExport: Boolean(r.isStarExport) || undefined,
    }));
  }

  getCallsByCallee(calleeName: string, limit = 100): Array<{
    callerFile: string;
    callerSymbol: string;
    calleeName: string;
    line: number;
  }> {
    return this.stmts.getCallsByCallee.all(calleeName, limit) as Array<{
      callerFile: string;
      callerSymbol: string;
      calleeName: string;
      line: number;
    }>;
  }

  getCallsByCaller(callerSymbol: string, filePath = '', limit = 100): Array<{
    callerFile: string;
    callerSymbol: string;
    calleeName: string;
    line: number;
  }> {
    return this.stmts.getCallsByCaller.all(filePath, filePath, callerSymbol, callerSymbol, limit) as Array<{
      callerFile: string;
      callerSymbol: string;
      calleeName: string;
      line: number;
    }>;
  }

  getRoutes(): RouteInfo[] {
    return this.stmts.getAllRoutes.all() as unknown as RouteInfo[];
  }

  getAllRoutes(): RouteInfo[] {
    return this.getRoutes();
  }

  getRoutesIndexedAt(): string | null {
    const row = this.stmts.getMeta.get('routes_indexed_at') as { value: string } | undefined;
    return row ? row.value : null;
  }

  saveRoutes(routes: RouteInfo[]): void {
    try {
      this.withTransaction(() => {
        this.db.exec('DELETE FROM routes');
        for (const r of routes) {
          this.stmts.insertRoute.run(r.file, r.method, r.path, r.handler);
        }
        this.stmts.setMeta.run('routes_indexed_at', new Date().toISOString());
      });
    } catch {
      // Non-fatal if routes reference non-indexed files
    }
  }

  // ── Telemetry Metrics ───────────────────────────────────────────

  recordMetric(tool: string, returnedTokens: number, rawEquivalentTokens: number): void {
    try {
      const saved = Math.max(0, rawEquivalentTokens - returnedTokens);
      this.stmts.insertMetric.run(Date.now(), tool, returnedTokens, rawEquivalentTokens, saved);
    } catch {
      // Non-fatal
    }
  }

  resetMetrics(): void {
    try {
      this.db.exec('DELETE FROM metrics');
    } catch {
      // Non-fatal
    }
  }

  getMetricsSummary(): TokenMetricsOutput {
    const rows = this.stmts.getMetricsByTool.all() as Array<{
      tool: string;
      calls: number;
      returnedTokens: number;
      rawEquivalentTokens: number;
      savedTokens: number;
    }>;

    let totalCalls = 0;
    let totalReturnedTokens = 0;
    let totalRawEquivalentTokens = 0;
    let totalSavedTokens = 0;

    const byTool: TokenMetricsByTool[] = rows.map(r => {
      totalCalls += r.calls;
      totalReturnedTokens += r.returnedTokens;
      totalRawEquivalentTokens += r.rawEquivalentTokens;
      totalSavedTokens += r.savedTokens;
      const savingsPct = r.rawEquivalentTokens > 0
        ? Math.round((r.savedTokens / r.rawEquivalentTokens) * 100)
        : 0;
      return {
        tool: r.tool,
        calls: r.calls,
        returnedTokens: r.returnedTokens,
        rawEquivalentTokens: r.rawEquivalentTokens,
        savedTokens: r.savedTokens,
        savingsPct,
      };
    });

    const overallSavingsPct = totalRawEquivalentTokens > 0
      ? Math.round((totalSavedTokens / totalRawEquivalentTokens) * 100)
      : 0;

    return {
      totalCalls,
      totalReturnedTokens,
      totalRawEquivalentTokens,
      totalSavedTokens,
      overallSavingsPct,
      byTool,
    };
  }

  // ── Stats & Metadata ────────────────────────────────────────────

  getStats(): { fileCount: number; totalBytes: number; totalLines: number } {
    const row = this.stmts.getStats.get() as {
      fileCount: number;
      totalBytes: number | null;
      totalLines: number | null;
    } | undefined;

    return {
      fileCount: row?.fileCount ?? 0,
      totalBytes: row?.totalBytes ?? 0,
      totalLines: row?.totalLines ?? 0,
    };
  }

  getLanguageBreakdown(): Array<{ lang: string; fileCount: number; totalLines: number }> {
    return this.stmts.getLanguages.all() as Array<{
      lang: string;
      fileCount: number;
      totalLines: number;
    }>;
  }

  getIndexedAt(): string | null {
    const row = this.stmts.getMeta.get('indexed_at') as { value: string } | undefined;
    return row ? row.value : null;
  }

  setIndexed(): void {
    this.stmts.setMeta.run('indexed_at', new Date().toISOString());
    this.stmts.setMeta.run('last_access', String(Date.now()));
  }

  clear(): void {
    this.db.exec('DELETE FROM symbols');
    this.db.exec('DELETE FROM imports');
    this.db.exec('DELETE FROM exports');
    this.db.exec('DELETE FROM calls');
    this.db.exec('DELETE FROM routes');
    this.db.exec('DELETE FROM files');
    this.db.exec('DELETE FROM meta');
    if (this.ftsAvailable) {
      try { this.db.exec('DELETE FROM symbols_fts'); } catch {}
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Ignore if already closed
    }
  }
}

/** Purge stale or orphaned SQLite cache databases from the TokenDiet cache directory */
export function cleanStaleCaches(maxAgeDays = 30): {
  removedDbs: number;
  freedBytes: number;
  keptDbs: number;
} {
  const cacheDir = getCacheDir();
  if (!existsSync(cacheDir)) {
    return { removedDbs: 0, freedBytes: 0, keptDbs: 0 };
  }

  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const now = Date.now();
  let removedDbs = 0;
  let freedBytes = 0;
  let keptDbs = 0;

  const files = readdirSync(cacheDir).filter(f => f.endsWith('.db'));
  for (const file of files) {
    const dbFile = join(cacheDir, file);
    let shouldDelete = false;
    let dbSize = 0;
    try {
      const st = statSync(dbFile);
      dbSize = st.size;
      if (now - st.mtimeMs > maxAgeMs) {
        shouldDelete = true;
      }
      if (!shouldDelete) {
        const tmpDb = new DatabaseSync(dbFile, { readOnly: true });
        try {
          const rootRow = tmpDb.prepare("SELECT value FROM meta WHERE key = 'root_path'").get() as { value: string } | undefined;
          const accessRow = tmpDb.prepare("SELECT value FROM meta WHERE key = 'last_access'").get() as { value: string } | undefined;
          if (rootRow?.value && !existsSync(rootRow.value)) {
            shouldDelete = true;
          } else if (accessRow?.value && now - Number(accessRow.value) > maxAgeMs) {
            shouldDelete = true;
          }
        } catch {
          // Legacy DB without meta rows -> rely on mtime
        } finally {
          tmpDb.close();
        }
      }
    } catch {
      shouldDelete = true;
    }

    if (shouldDelete) {
      for (const suffix of ['', '-wal', '-shm']) {
        const target = dbFile + suffix;
        try {
          if (existsSync(target)) {
            freedBytes += statSync(target).size;
            rmSync(target, { force: true });
          }
        } catch {}
      }
      removedDbs++;
    } else {
      keptDbs++;
    }
  }

  return { removedDbs, freedBytes, keptDbs };
}

function escapeLike(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}
