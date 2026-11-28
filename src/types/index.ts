// ─── Output Format & Profiles ────────────────────────────────────
export type OutputFormat = 'compact' | 'json';
export type ToolProfile = 'minimal' | 'standard' | 'full';

// ─── Symbol Kinds ───────────────────────────────────────────────
export type SymbolKind =
  | 'function' | 'method' | 'class' | 'interface' | 'type'
  | 'enum' | 'const' | 'let' | 'var' | 'struct' | 'trait'
  | 'module' | 'namespace';

// ─── Import / Export / Call ──────────────────────────────────────
export interface ImportInfo {
  from: string;
  names: string[];
  isExternal: boolean;
  isDefault: boolean;
  isTypeOnly?: boolean;
  isStarExport?: boolean;
}

export interface ReExportInfo {
  name: string;
  exportedAs: string;
  from: string;
  line: number;
  isStar?: boolean;
}

export interface CallInfo {
  callerSymbol: string;
  calleeName: string;
  line: number;
}

export interface ExportInfo {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine?: number;
  parentSymbol?: string;
  signature: string;       // ≤ 90 chars, truncated with …
  doc: string;             // first sentence of docblock, ≤ 200 chars
  exported: boolean;       // always true here, but used in SymbolInfo
}

export interface SymbolInfo {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine?: number;
  parentSymbol?: string;
  signature: string;
  doc: string;
  exported: boolean;
}

// ─── File Overview ──────────────────────────────────────────────
export type Precision = 'full' | 'approx' | 'semantic';

export interface FileOverview {
  file: string;
  language: string;
  tier?: 'tree-sitter' | 'regex' | 'lsp';
  purpose: string;
  lines: number;
  bytes: number;
  lastModified: string;
  imports: ImportInfo[];
  exports: ExportInfo[];
  reExports?: ReExportInfo[];
  symbols: SymbolInfo[];
  calls?: CallInfo[];
  precision: Precision;
}

// ─── Project Summary ────────────────────────────────────────────
export interface LanguageStat {
  lang: string;
  files: number;
  loc: number;
}

export interface TopLevelDir {
  name: string;
  role: string;
  fileCount: number;
}

export interface ProjectSummary {
  name: string;
  kind: 'app' | 'library' | 'monorepo' | 'mixed';
  languages: LanguageStat[];
  frameworks: string[];
  build: {
    tool: string;
    packageManager: string;
    hasLockfile: boolean;
  };
  workspaces: string[];
  stats: {
    fileCount: number;
    skippedCount: number;
    indexedBytes: number;
    dirsBySize: [string, number][];
  };
  topLevelStructure: TopLevelDir[];
  _partial?: boolean;
}

// ─── Module Graph ───────────────────────────────────────────────
export interface GraphNode {
  id: string;
  lang: string;
  exportCount: number;
  size: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: 'import' | 'export';
  via: string[];
}

export interface ModuleGraph {
  scope: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  external: Record<string, number>;
  hubs: string[];
  cycles: string[][];
  _truncated?: string;
}

// ─── Search ─────────────────────────────────────────────────────
export interface SearchResult {
  name: string;
  kind: SymbolKind;
  file: string;
  line: number;
  parentSymbol?: string;
  signature: string;
  doc?: string;
}

export interface SearchOutput {
  matches: SearchResult[];
  totalMatches: number;
  truncated: number;
  nextOffset?: number;
}

// ─── Config Digest ──────────────────────────────────────────────
export interface ConfigDigest {
  file: string;
  format: string;
  summary: Record<string, unknown>;
}

export interface ConfigOutput {
  configs: ConfigDigest[];
}

// ─── Entry Points ───────────────────────────────────────────────
export interface EntryPoint {
  path: string;
  kind: 'main' | 'bin' | 'test' | 'route' | 'script' | 'cli';
  via?: string;
  count?: number;
}

export interface RouteInfo {
  method: string;
  path: string;
  handler: string;
  file: string;
}

export interface CliCommand {
  name: string;
  command: string;
  description: string;
}

export interface EntryPointsOutput {
  entryPoints: EntryPoint[];
  routes: RouteInfo[];
  cliCommands: CliCommand[];
}

// ─── Architecture Notes ─────────────────────────────────────────
export interface ArchNote {
  path: string;
  words: number;
  excerpt: string;
}

export interface ArchitectureNotes {
  found: string[];
  headings: string[];
  sources: ArchNote[];
  keyConcepts: string[];
}

// ─── Cache ──────────────────────────────────────────────────────
export interface CacheEntry {
  path: string;
  mtime: number;
  size: number;
  lang: string;
  tier: 'tree-sitter' | 'regex' | 'skip';
  lines: number;
  bytes: number;
  contentHash?: string;
  symbols: SymbolInfo[];
  imports: ImportInfo[];
  reExports?: ReExportInfo[];
  calls?: CallInfo[];
  precision: Precision;
}

// ─── Parser Interface ───────────────────────────────────────────
export interface Parser {
  readonly language: string;
  readonly extensions: string[];
  readonly tier: 'tree-sitter' | 'regex';
  parseFile(filePath: string, content: string): Omit<FileOverview, 'file' | 'lastModified'>;
}

// ─── Dead Code Detection ────────────────────────────────────────
export interface DeadCodeItem {
  file: string;
  symbol: string;
  kind: SymbolKind | 'module';
  line: number;
  confidence: 'high' | 'medium';
  reason: string;
}

export interface DeadCodeOutput {
  unusedExports: DeadCodeItem[];
  unusedFiles: DeadCodeItem[];
  summary: {
    totalUnusedExports: number;
    totalUnusedFiles: number;
    filesAnalyzed: number;
    exportsAnalyzed: number;
    cacheUsed: boolean;
  };
  nextOffset?: number;
}

// ─── Global Project (combined tool) ─────────────────────────────
export interface GlobalProjectOutput {
  summary: ProjectSummary;
  tree: string;
  configs: ConfigDigest[];
  entryPoints: EntryPoint[];
  routes: RouteInfo[];
  cliCommands: CliCommand[];
  elapsedMs: number;
}

// ─── Symbol Body & Batch ────────────────────────────────────────
export interface SymbolBodyOutput {
  file: string;
  symbol: string;
  kind: SymbolKind;
  parentSymbol?: string;
  line: number;
  endLine: number;
  signature: string;
  doc: string;
  body: string;
  _truncated?: string;
}

export interface SymbolBodiesOutput {
  items: Array<SymbolBodyOutput | { file: string; symbol: string; error: string }>;
  totalRequested: number;
  totalFound: number;
  _truncated?: string;
}

export interface FilesOverviewOutput {
  files: Array<FileOverview | { file: string; error: string }>;
  totalFiles: number;
  _truncated?: string;
}

// ─── Type Definitions ───────────────────────────────────────────
export interface TypeDefItem {
  name: string;
  kind: SymbolKind;
  file: string;
  line: number;
  signature: string;
  doc: string;
}

export interface TypeDefinitionsOutput {
  types: TypeDefItem[];
  totalTypes: number;
  nextOffset?: number;
  _truncated?: string;
}

// ─── Symbol References ──────────────────────────────────────────
export interface SymbolReference {
  file: string;
  line: number;
  preview: string;
  isImport: boolean;
  enclosingSymbol?: string;
}

export interface SymbolReferencesOutput {
  symbol: string;
  references: SymbolReference[];
  totalReferences: number;
  nextOffset?: number;
  _truncated?: string;
}

// ─── Changed Symbols ────────────────────────────────────────────
export interface ChangedSymbolsOptions {
  stagedOnly?: boolean;
  base?: string;
}

export interface ChangedSymbolDetail {
  name: string;
  kind: SymbolKind;
  change: 'added' | 'modified' | 'removed';
  beforeSignature?: string;
  afterSignature?: string;
  breaking?: boolean;
}

export interface ChangedFileSummary {
  file: string;
  status: 'modified' | 'added' | 'deleted' | 'untracked';
  addedSymbols: string[];
  modifiedSymbols: string[];
  removedSymbols: string[];
  symbolChanges?: ChangedSymbolDetail[];
}

export interface ChangedSymbolsOutput {
  branch: string;
  changedFiles: ChangedFileSummary[];
  totalFilesChanged: number;
}

// ─── Folded File ────────────────────────────────────────────────
export interface FoldedFileOutput {
  file: string;
  language: string;
  totalLines: number;
  foldedLines: number;
  content: string;
}

// ─── Impact Analysis ────────────────────────────────────────────
export interface ImpactAnalysisOutput {
  target: string;
  directDependents: string[];
  indirectDependents: Array<{ file: string; depth: number }>;
  impactedTests: string[];
  totalImpactedFiles: number;
  blastRadius: 'low' | 'medium' | 'high' | 'critical';
}

// ─── Diff Summary ───────────────────────────────────────────────
export interface DiffSummaryOutput {
  branch: string;
  filesChanged: number;
  totalAddedSymbols: number;
  totalModifiedSymbols: number;
  totalRemovedSymbols: number;
  breakingChanges?: Array<{ file: string; symbol: string; before?: string; after?: string }>;
  criticalChanges: Array<{
    file: string;
    impactedFiles: number;
    impactedTests: string[];
    blastRadius: string;
  }>;
  summaryText: string;
}

// ─── Workspaces ─────────────────────────────────────────────────
export interface WorkspacePackage {
  name: string;
  path: string;
  version?: string;
  dependencies?: string[];
  devDependencies?: string[];
  scripts?: Record<string, string>;
}

export interface WorkspacesOutput {
  isMonorepo: boolean;
  monorepoType?: 'pnpm' | 'npm-yarn' | 'turbo' | 'lerna' | 'cargo' | 'go-work';
  rootPackageName?: string;
  packages: WorkspacePackage[];
  totalPackages: number;
}

// ─── Call Graph ─────────────────────────────────────────────────
export interface CallGraphEdge {
  callerFile: string;
  callerSymbol: string;
  calleeName: string;
  calleeFile?: string;
  line: number;
}

export interface CallGraphOutput {
  symbol: string;
  file?: string;
  callers: CallGraphEdge[];
  callees: CallGraphEdge[];
  totalCallers: number;
  totalCallees: number;
}

// ─── Smart Context Pack ─────────────────────────────────────────
export interface ContextPackSection {
  role: 'target' | 'type' | 'callee' | 'caller' | 'test';
  file: string;
  symbol?: string;
  line?: number;
  content: string;
  tokens: number;
}

export interface ContextPackOutput {
  target: string;
  budgetTokens: number;
  usedTokens: number;
  sections: ContextPackSection[];
  omittedCount: number;
}

// ─── Structural Pattern Search ──────────────────────────────────
export type StructuralPatternType = 'todos' | 'env_vars' | 'implements' | 'routes' | 'exports_by_kind';

export interface PatternMatch {
  file: string;
  line: number;
  match: string;
  detail?: string;
}

export interface SearchPatternsOutput {
  pattern: StructuralPatternType;
  matches: PatternMatch[];
  totalMatches: number;
  nextOffset?: number;
}

// ─── Token Telemetry Metrics ────────────────────────────────────
export interface TokenMetricsByTool {
  tool: string;
  calls: number;
  returnedTokens: number;
  rawEquivalentTokens: number;
  savedTokens: number;
  savingsPct: number;
}

export interface TokenMetricsOutput {
  totalCalls: number;
  totalReturnedTokens: number;
  totalRawEquivalentTokens: number;
  totalSavedTokens: number;
  overallSavingsPct: number;
  byTool: TokenMetricsByTool[];
}

// ─── LSP Diagnostics (Tier 3 Optional) ──────────────────────────
export interface DiagnosticItem {
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  code?: string;
  message: string;
  source: string;
}

export interface DiagnosticsOutput {
  engine: string;
  available: boolean;
  diagnostics: DiagnosticItem[];
  errorCount: number;
  warningCount: number;
  note?: string;
}

// ─── Tool Context ───────────────────────────────────────────────
export interface ToolContext {
  root: string;
  cache: unknown;
}
