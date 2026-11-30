import { existsSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import Parser from 'web-tree-sitter';
import type {
  FileOverview,
  SymbolInfo,
  ImportInfo,
  ExportInfo,
  ReExportInfo,
  CallInfo,
} from '../types/index.js';
import { firstDocSentence, truncate, ENV } from '../core/utils.js';

export type SupportedTreeSitterLang =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'c_sharp'
  | 'ruby'
  | 'php'
  | 'c'
  | 'cpp'
  | 'swift'
  | 'kotlin'
  | 'dart'
  | 'zig'
  | 'scala'
  | 'elixir';

const EXTENSION_TO_LANG: Record<string, SupportedTreeSitterLang> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  pyi: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  cs: 'c_sharp',
  rb: 'ruby',
  erb: 'ruby',
  php: 'php',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  swift: 'swift',
  kt: 'kotlin',
  kts: 'kotlin',
  dart: 'dart',
  zig: 'zig',
  scala: 'scala',
  ex: 'elixir',
  exs: 'elixir',
};

const CALL_IGNORE_NAMES = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'throw', 'typeof', 'instanceof',
  'console', 'log', 'warn', 'error', 'debug', 'info',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'forEach', 'some', 'every', 'find', 'findIndex', 'includes', 'indexOf', 'join', 'split', 'trim', 'trimStart', 'trimEnd', 'replace', 'replaceAll', 'match', 'test', 'toLowerCase', 'toUpperCase', 'startsWith', 'endsWith', 'substring', 'substr', 'charAt', 'charCodeAt', 'padStart', 'padEnd', 'repeat', 'sort', 'concat', 'flat', 'flatMap', 'reverse', 'fill',
  'get', 'set', 'has', 'delete', 'add', 'clear', 'keys', 'values', 'entries', 'from', 'isArray', 'assign', 'stringify', 'parse', 'freeze', 'create', 'defineProperty', 'hasOwnProperty',
  'toString', 'valueOf', 'toFixed', 'length', 'min', 'max', 'floor', 'ceil', 'round', 'abs', 'now',
  'Number', 'String', 'Boolean', 'Object', 'Array', 'Set', 'Map', 'WeakMap', 'WeakSet', 'Promise', 'Date', 'Error', 'TypeError', 'RangeError', 'RegExp', 'Buffer', 'Symbol', 'BigInt', 'JSON', 'Math',
  'resolve', 'reject', 'race', 'isFinite', 'isNaN', 'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent',
  'len', 'append', 'make', 'fmt', 'println', 'print', 'str', 'int', 'float', 'list', 'dict', 'range', 'enumerate', 'isinstance', 'super',
]);

/** Generic DB/IO verbs that are much clearer with their immediate receiver (e.g. `upsertFile.run`, `db.prepare`) */
const GENERIC_RECEIVER_METHODS = new Set([
  'run', 'all', 'exec', 'query', 'prepare', 'write', 'send', 'close',
]);

const BUILTIN_RECEIVERS = new Set([
  'Promise', 'Object', 'Math', 'Array', 'JSON', 'console', 'Map', 'Set',
  'Buffer', 'Date', 'RegExp', 'Number', 'String', 'Boolean', 'process',
]);

export class TreeSitterManager {
  private static instance: TreeSitterManager | null = null;
  private initialized = false;
  private initializingPromise: Promise<void> | null = null;
  private languages = new Map<SupportedTreeSitterLang, Parser.Language>();
  private parsers = new Map<SupportedTreeSitterLang, Parser>();
  private loadingLangs = new Map<SupportedTreeSitterLang, Promise<Parser | null>>();
  private wasmSearchPaths: string[] = [];
  private maxActiveGrammars = 12;
  private lruOrder: SupportedTreeSitterLang[] = [];

  constructor() {
    this.setupWasmSearchPaths();
  }

  static getInstance(): TreeSitterManager {
    if (!TreeSitterManager.instance) {
      TreeSitterManager.instance = new TreeSitterManager();
    }
    return TreeSitterManager.instance;
  }

  getLanguageForFile(filePath: string): SupportedTreeSitterLang | null {
    const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
    return EXTENSION_TO_LANG[ext] ?? null;
  }

  isLanguageSupported(filePath: string): boolean {
    const lang = this.getLanguageForFile(filePath);
    if (!lang) return false;
    return this.resolveWasmPath(lang) !== null;
  }

  private setupWasmSearchPaths(): void {
    const searchDirs: string[] = [];

    try {
      const currentDir = typeof __dirname !== 'undefined'
        ? __dirname
        : dirname(fileURLToPath(import.meta.url));

      searchDirs.push(join(currentDir, 'wasms'));
      searchDirs.push(join(currentDir, '..', 'wasms'));
      searchDirs.push(join(currentDir, '..', '..', 'wasms'));

      let dir = currentDir;
      for (let i = 0; i < 6; i++) {
        searchDirs.push(join(dir, 'node_modules', 'tree-sitter-wasms', 'out'));
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {
      // Fallback
    }

    searchDirs.push(resolve('node_modules/tree-sitter-wasms/out'));
    searchDirs.push(resolve('dist/wasms'));

    this.wasmSearchPaths = Array.from(new Set(searchDirs)).filter(d => existsSync(d));
  }

  /**
   * Initialize ONLY the tiny core web-tree-sitter runtime (184KB).
   * Language WASM grammars are truly lazy-loaded on demand via getParser / ensureLanguage.
   */
  async init(): Promise<void> {
    if (this.initialized) return;
    if (this.initializingPromise) return this.initializingPromise;

    this.initializingPromise = (async () => {
      let coreWasmPath = '';
      try {
        const currentDir = typeof __dirname !== 'undefined'
          ? __dirname
          : dirname(fileURLToPath(import.meta.url));

        const localCandidates = [
          join(currentDir, 'wasms', 'tree-sitter.wasm'),
          join(currentDir, '..', 'wasms', 'tree-sitter.wasm'),
          join(currentDir, '..', '..', 'wasms', 'tree-sitter.wasm'),
        ];
        for (const c of localCandidates) {
          if (existsSync(c)) {
            coreWasmPath = c;
            break;
          }
        }

        if (!coreWasmPath) {
          let dir = currentDir;
          for (let i = 0; i < 6; i++) {
            const candidate = join(dir, 'node_modules', 'web-tree-sitter', 'tree-sitter.wasm');
            if (existsSync(candidate)) {
              coreWasmPath = candidate;
              break;
            }
            const parent = dirname(dir);
            if (parent === dir) break;
            dir = parent;
          }
        }
      } catch {
        // Fallback
      }

      if (!coreWasmPath) {
        const distCandidate = resolve('dist/wasms/tree-sitter.wasm');
        coreWasmPath = existsSync(distCandidate)
          ? distCandidate
          : resolve('node_modules/web-tree-sitter/tree-sitter.wasm');
      }

      await Parser.init({
        locateFile() {
          return coreWasmPath;
        },
      });

      this.initialized = true;
    })();

    await this.initializingPromise;
  }

  private resolveWasmPath(lang: SupportedTreeSitterLang): string | null {
    const wasmName = `tree-sitter-${lang}.wasm`;
    for (const searchDir of this.wasmSearchPaths) {
      const candidate = join(searchDir, wasmName);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private markUsed(lang: SupportedTreeSitterLang): void {
    this.lruOrder = this.lruOrder.filter(k => k !== lang);
    this.lruOrder.push(lang);
  }

  private evictOldestIfNeeded(): void {
    while (this.parsers.size >= this.maxActiveGrammars && this.lruOrder.length > 0) {
      const oldest = this.lruOrder.shift();
      if (oldest) {
        const oldParser = this.parsers.get(oldest);
        try { oldParser?.delete(); } catch {}
        this.parsers.delete(oldest);
        this.languages.delete(oldest);
      }
    }
  }

  /** Return currently lazy-loaded WASM language grammars */
  getLoadedLanguages(): SupportedTreeSitterLang[] {
    return Array.from(this.parsers.keys());
  }

  /** Release all loaded WASM parsers and free native WASM heap allocations */
  clearMemory(): void {
    for (const parser of this.parsers.values()) {
      try { parser.delete(); } catch {}
    }
    this.parsers.clear();
    this.languages.clear();
    this.loadingLangs.clear();
    this.lruOrder = [];
  }

  /** Lazily ensure a single file's language grammar is loaded */
  async ensureLanguage(filePath: string): Promise<Parser | null> {
    if (ENV.disableTreeSitter) return null;
    const lang = this.getLanguageForFile(filePath);
    if (!lang) return null;
    return this.getParser(lang);
  }

  /** Alias for ensureLanguage returning boolean */
  async ensureLanguageForFile(filePath: string): Promise<boolean> {
    return (await this.ensureLanguage(filePath)) !== null;
  }

  /** Lazily ensure only the distinct language grammars needed for a batch of files */
  async ensureLanguagesForFiles(filePaths: string[]): Promise<void> {
    if (ENV.disableTreeSitter) return;
    const needed = new Set<SupportedTreeSitterLang>();
    for (const fp of filePaths) {
      const lang = this.getLanguageForFile(fp);
      if (lang && !this.parsers.has(lang)) {
        needed.add(lang);
      }
    }
    if (needed.size === 0) return;
    await this.init();
    await Promise.all(Array.from(needed).map(lang => this.getParser(lang).catch(() => null)));
  }

  async getParser(lang: SupportedTreeSitterLang): Promise<Parser | null> {
    if (!this.initialized) {
      await this.init();
    }

    if (this.parsers.has(lang)) {
      this.markUsed(lang);
      return this.parsers.get(lang)!;
    }

    const inflight = this.loadingLangs.get(lang);
    if (inflight) return inflight;

    const loadPromise = (async (): Promise<Parser | null> => {
      try {
        this.evictOldestIfNeeded();

        let language = this.languages.get(lang);
        if (!language) {
          const wasmPath = this.resolveWasmPath(lang);
          if (!wasmPath) return null;
          language = await Parser.Language.load(wasmPath);
          this.languages.set(lang, language);
        }

        const parser = new Parser();
        parser.setLanguage(language);
        this.parsers.set(lang, parser);
        this.markUsed(lang);
        return parser;
      } catch {
        return null;
      } finally {
        this.loadingLangs.delete(lang);
      }
    })();

    this.loadingLangs.set(lang, loadPromise);
    return loadPromise;
  }

  /** Synchronous parse using already-loaded parser (frees WASM tree deterministically) */
  parse(filePath: string, content: string): Omit<FileOverview, 'file' | 'lastModified'> | null {
    if (ENV.disableTreeSitter) return null;

    const lang = this.getLanguageForFile(filePath);
    if (!lang || !this.initialized) return null;

    let parser = this.parsers.get(lang);
    if (!parser && this.languages.has(lang)) {
      const language = this.languages.get(lang)!;
      parser = new Parser();
      parser.setLanguage(language);
      this.parsers.set(lang, parser);
      this.markUsed(lang);
    }

    if (!parser) return null;

    let tree: Parser.Tree | null = null;
    try {
      tree = parser.parse(content);
      const lines = content.split('\n');
      const symbols: SymbolInfo[] = [];
      const imports: ImportInfo[] = [];
      const exports: ExportInfo[] = [];
      const reExports: ReExportInfo[] = [];
      const calls: CallInfo[] = [];

      this.extractAST(tree.rootNode, lang, content, lines, symbols, imports, exports, reExports, calls);

      // Deduplicate symbols by kind + parentSymbol + name (prevents cross-class method collisions!)
      const seen = new Set<string>();
      const uniqueSymbols = symbols.filter(s => {
        const key = `${s.kind}:${s.parentSymbol ?? ''}:${s.name}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      const seenExports = new Set<string>();
      const uniqueExports = exports.filter(e => {
        const key = `${e.kind}:${e.parentSymbol ?? ''}:${e.name}`;
        if (seenExports.has(key)) return false;
        seenExports.add(key);
        return true;
      });

      // Deduplicate imports per module
      const seenImports = new Map<string, ImportInfo>();
      for (const imp of imports) {
        const key = `${imp.from}|${imp.isStarExport ? '*' : ''}`;
        const existing = seenImports.get(key);
        if (existing) {
          for (const n of imp.names) {
            if (!existing.names.includes(n)) existing.names.push(n);
          }
          if (imp.isDefault) existing.isDefault = true;
          if (!imp.isTypeOnly) existing.isTypeOnly = false;
        } else {
          seenImports.set(key, { ...imp, names: [...imp.names] });
        }
      }

      // Deduplicate calls per (callerSymbol, calleeName, line)
      const seenCalls = new Set<string>();
      const uniqueCalls = calls.filter(c => {
        const key = `${c.callerSymbol}|${c.calleeName}|${c.line}`;
        if (seenCalls.has(key)) return false;
        seenCalls.add(key);
        return true;
      });

      // Detect purpose
      let purpose = '';
      const fname = basename(filePath).toLowerCase();
      if (/\.(test|spec)\./.test(fname)) purpose = 'Test file';
      else if (fname.includes('config')) purpose = 'Configuration';
      else if (fname.includes('index')) purpose = 'Module entry point';
      else if (fname.includes('util') || fname.includes('helper')) purpose = 'Utility functions';
      else if (fname.includes('type') || fname.includes('schema')) purpose = 'Type definitions';
      else if (fname.includes('hook') || fname.includes('composable')) purpose = 'React hook / composable';
      else if (fname.includes('service')) purpose = 'Service layer';
      else if (fname.includes('component')) purpose = 'UI component';
      else if (uniqueExports.length > 0) purpose = `${uniqueExports.length} exported symbols`;
      else if (uniqueSymbols.length > 0) purpose = `${uniqueSymbols.length} symbols`;

      return {
        language: lang === 'c_sharp' ? 'cs' : lang,
        tier: 'tree-sitter',
        purpose,
        lines: lines.length,
        bytes: Buffer.byteLength(content),
        imports: Array.from(seenImports.values()),
        exports: uniqueExports,
        reExports: reExports.length > 0 ? reExports : undefined,
        symbols: uniqueSymbols,
        calls: uniqueCalls.length > 0 ? uniqueCalls : undefined,
        precision: 'full',
      };
    } catch {
      return null;
    } finally {
      // CRITICAL: Always free WASM linear memory for every parsed tree!
      try { tree?.delete(); } catch {}
    }
  }

  private extractExportPrefix(node: Parser.SyntaxNode, lines: string[]): string {
    const startRow = node.startPosition.row;
    const before = (lines[startRow] ?? '').slice(0, node.startPosition.column).trim();
    if (/^(?:export(?:\s+default)?(?:\s+declare)?|declare|pub(?:\([^)]*\))?)$/.test(before)) {
      return before + ' ';
    }
    return '';
  }

  private extractCleanSignature(
    node: Parser.SyntaxNode,
    lines: string[],
    isColonDelimited = false,
    maxLen = 120,
  ): string {
    const bodyNode = node.childForFieldName('body');
    const prefix = this.extractExportPrefix(node, lines);
    let rawHeader: string;
    if (bodyNode) {
      const offset = Math.max(0, bodyNode.startIndex - node.startIndex);
      rawHeader = prefix + node.text.slice(0, offset);
    } else {
      const startRow = node.startPosition.row;
      const endRow = Math.min(node.endPosition.row, startRow + 4);
      const slice = lines.slice(startRow, endRow + 1).join(' ');
      rawHeader = slice.replace(/\{[\s\S]*$/, '');
    }
    const cleaned = isColonDelimited ? rawHeader.replace(/:\s*$/, '') : rawHeader;
    return truncate(cleaned.replace(/\s+/g, ' ').trim(), maxLen);
  }

  /** Extract rich compact signatures for interfaces, type aliases, enums, structs, and traits */
  private extractTypeSignature(node: Parser.SyntaxNode, lines: string[], maxLen = 150): string {
    const prefix = this.extractExportPrefix(node, lines);
    if (node.type === 'type_alias_declaration' || node.type === 'type_item') {
      const compact = (prefix + node.text).replace(/\s+/g, ' ').trim();
      return truncate(compact, maxLen);
    }

    const header = this.extractCleanSignature(node, lines, false, maxLen);
    const bodyNode =
      node.childForFieldName('body') ||
      node.childForFieldName('type')?.childForFieldName('body') ||
      node.children.find(
        c =>
          c.type === 'interface_body' ||
          c.type === 'object_type' ||
          c.type === 'enum_body' ||
          c.type === 'field_declaration_list' ||
          c.type === 'enum_variant_list' ||
          c.type === 'declaration_list' ||
          c.type === 'struct_type' ||
          c.type === 'interface_type',
      );
    if (!bodyNode) return header;

    const members: string[] = [];
    const container =
      bodyNode.children.find(c => c.type === 'field_declaration_list') ?? bodyNode;

    for (const child of container.children) {
      const ct = child.type;
      if (ct === 'property_signature' || ct === 'method_signature' || ct === 'public_field_definition') {
        const name = child.childForFieldName('name')?.text;
        if (name) {
          const opt = child.children.some(c => c.type === '?') ? '?' : '';
          members.push(`${name}${opt}`);
        }
      } else if (ct === 'enum_assignment' || ct === 'enum_variant' || ct === 'field_declaration' || ct === 'method_spec') {
        const name = child.childForFieldName('name')?.text;
        if (name) members.push(name);
      } else if (ct === 'property_identifier') {
        members.push(child.text);
      }
    }

    if (members.length === 0) return header;
    const shown = members.slice(0, 8).join(', ');
    const suffix = members.length > 8 ? ', …' : '';
    const full = `${header} { ${shown}${suffix} }`;
    if (full.length <= maxLen) return full;
    return truncate(full, maxLen - 2) + ' }';
  }

  private extractCallsInSubtree(
    node: Parser.SyntaxNode,
    callerSymbol: string,
    calls: CallInfo[],
  ): void {
    const stack: Parser.SyntaxNode[] = [node];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const t = cur.type;

      if (
        t === 'call_expression' ||
        t === 'new_expression' ||
        t === 'call' ||
        t === 'method_invocation' ||
        t === 'invocation_expression' ||
        t === 'function_call_expression' ||
        t === 'member_call_expression'
      ) {
        const fnNode =
          cur.childForFieldName('function') ||
          cur.childForFieldName('constructor') ||
          cur.childForFieldName('name') ||
          cur.childForFieldName('method') ||
          cur.children[0];
        if (fnNode) {
          let callee = '';
          if (fnNode.type === 'identifier' || fnNode.type === 'type_identifier' || fnNode.type === 'field_identifier') {
            callee = fnNode.text;
          } else if (
            fnNode.type === 'member_expression' ||
            fnNode.type === 'attribute' ||
            fnNode.type === 'selector_expression' ||
            fnNode.type === 'field_expression' ||
            fnNode.type === 'scoped_identifier'
          ) {
            const prop =
              fnNode.childForFieldName('property') ||
              fnNode.childForFieldName('attribute') ||
              fnNode.childForFieldName('field') ||
              fnNode.childForFieldName('name') ||
              fnNode.children[fnNode.children.length - 1];
            const propName = prop?.text ?? '';
            if (propName && GENERIC_RECEIVER_METHODS.has(propName)) {
              const obj = fnNode.childForFieldName('object') || fnNode.childForFieldName('value') || fnNode.children[0];
              let receiver = '';
              if (obj) {
                const recProp = obj.childForFieldName('property') || obj.childForFieldName('field') || obj.childForFieldName('attribute');
                receiver = recProp ? recProp.text : obj.text.split('.').pop()?.replace(/[^A-Za-z0-9_]/g, '') ?? '';
              }
              if (receiver && !BUILTIN_RECEIVERS.has(receiver) && receiver !== 'this' && receiver !== 'self' && /^[A-Za-z_]\w*$/.test(receiver)) {
                callee = `${receiver}.${propName}`;
              } else {
                callee = '';
              }
            } else {
              callee = propName;
            }
          }
          if (
            callee &&
            /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/.test(callee) &&
            callee.length > 1 &&
            !CALL_IGNORE_NAMES.has(callee) &&
            !GENERIC_RECEIVER_METHODS.has(callee)
          ) {
            calls.push({
              callerSymbol,
              calleeName: callee,
              line: cur.startPosition.row + 1,
            });
          }
        }
      }

      for (let i = cur.children.length - 1; i >= 0; i--) {
        const child = cur.children[i];
        if (child) stack.push(child);
      }
    }
  }

  private hasPublicModifier(node: Parser.SyntaxNode): boolean {
    for (const child of node.children) {
      if (child.type === 'modifiers' || child.type === 'modifier' || child.type === 'visibility_modifier') {
        if (/\bpublic\b/.test(child.text)) return true;
      }
      if (child.type === 'public') return true;
    }
    return false;
  }

  private extractAST(
    rootNode: Parser.SyntaxNode,
    lang: SupportedTreeSitterLang,
    _content: string,
    lines: string[],
    symbols: SymbolInfo[],
    imports: ImportInfo[],
    exports: ExportInfo[],
    reExports: ReExportInfo[],
    calls: CallInfo[],
  ): void {
    const FUNCTION_BODY_CONTAINERS = new Set([
      'function_declaration',
      'generator_function_declaration',
      'method_definition',
      'arrow_function',
      'function_expression',
      'function_definition',
      'method_declaration',
      'constructor_declaration',
      'function_item',
      'closure_expression',
      'lambda_expression',
      'method',
      'singleton_method',
      'anonymous_function_creation_expression',
    ]);

    const visit = (node: Parser.SyntaxNode, parentExported = false, parentClass = '') => {
      const type = node.type;

      // ─── TS / JS ───
      if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') {
        if (type === 'export_statement') {
          const sourceNode = node.childForFieldName('source');
          const from = sourceNode ? sourceNode.text.replace(/['"]/g, '') : null;
          const clauseNames: Array<{ name: string; exportedAs: string }> = [];
          const isStarExport = node.children.some(c => c.type === '*' || c.type === 'namespace_export');

          for (const child of node.children) {
            if (child.type === 'export_clause') {
              for (const spec of child.children) {
                if (spec.type === 'export_specifier') {
                  const nameNode = spec.childForFieldName('name');
                  const aliasNode = spec.childForFieldName('alias');
                  if (nameNode) {
                    clauseNames.push({
                      name: nameNode.text,
                      exportedAs: aliasNode ? aliasNode.text : nameNode.text,
                    });
                  }
                }
              }
            }
          }

          if (from) {
            imports.push({
              from,
              names: isStarExport ? ['*'] : clauseNames.map(c => c.name),
              isExternal: !from.startsWith('.') && !from.startsWith('/'),
              isDefault: false,
              isStarExport: isStarExport || undefined,
            });
            if (isStarExport) {
              reExports.push({ name: '*', exportedAs: '*', from, line: node.startPosition.row + 1, isStar: true });
            } else {
              for (const c of clauseNames) {
                reExports.push({ name: c.name, exportedAs: c.exportedAs, from, line: node.startPosition.row + 1 });
                exports.push({
                  name: c.exportedAs,
                  kind: 'const',
                  line: node.startPosition.row + 1,
                  signature: `export { ${c.exportedAs} } from '${from}'`.slice(0, 90),
                  doc: '',
                  exported: true,
                });
              }
            }
          } else if (clauseNames.length > 0) {
            for (const c of clauseNames) {
              const existingSym = symbols.find(s => s.name === c.name && !s.parentSymbol);
              if (existingSym) {
                existingSym.exported = true;
                exports.push({ ...existingSym, name: c.exportedAs, exported: true });
              } else {
                reExports.push({ name: c.name, exportedAs: c.exportedAs, from: '', line: node.startPosition.row + 1 });
                exports.push({
                  name: c.exportedAs,
                  kind: 'const',
                  line: node.startPosition.row + 1,
                  signature: `export { ${c.exportedAs} }`.slice(0, 90),
                  doc: '',
                  exported: true,
                });
              }
            }
          }

          for (const child of node.children) {
            if (child.type !== 'export' && child.type !== 'export_clause') {
              visit(child, true, parentClass);
            }
          }
          return;
        }

        if (type === 'import_statement') {
          const sourceNode = node.childForFieldName('source');
          if (sourceNode) {
            const from = sourceNode.text.replace(/['"]/g, '');
            const names: string[] = [];
            let isDefault = false;
            const isTypeOnly = node.children.some(c => c.type === 'type');

            for (const child of node.children) {
              if (child.type === 'import_clause') {
                for (const clauseChild of child.children) {
                  if (clauseChild.type === 'identifier') {
                    names.push(clauseChild.text);
                    isDefault = true;
                  } else if (clauseChild.type === 'named_imports') {
                    for (const spec of clauseChild.children) {
                      if (spec.type === 'import_specifier') {
                        const nameNode = spec.childForFieldName('name');
                        if (nameNode) names.push(nameNode.text);
                      }
                    }
                  } else if (clauseChild.type === 'namespace_import') {
                    for (const nsChild of clauseChild.children) {
                      if (nsChild.type === 'identifier') names.push(nsChild.text);
                    }
                  }
                }
              }
            }
            imports.push({
              from,
              names,
              isExternal: !from.startsWith('.') && !from.startsWith('/'),
              isDefault,
              isTypeOnly: isTypeOnly || undefined,
            });
          }
          return;
        }

        if (type === 'function_declaration' || type === 'generator_function_declaration') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const startLine = node.startPosition.row + 1;
            const endLine = node.endPosition.row + 1;
            const body = node.childForFieldName('body');
            const doc = this.extractLeadingDoc(node, lines);
            const sym: SymbolInfo = {
              name,
              kind: 'function',
              line: startLine,
              endLine,
              bodyStartLine: body ? body.startPosition.row + 1 : undefined,
              parentSymbol: parentClass || undefined,
              signature: this.extractCleanSignature(node, lines),
              doc,
              exported: parentExported,
            };
            symbols.push(sym);
            if (parentExported) exports.push({ ...sym, kind: 'function' });
            if (body) this.extractCallsInSubtree(body, parentClass ? `${parentClass}.${name}` : name, calls);
          }
          return;
        }

        if (type === 'class_declaration' || type === 'abstract_class_declaration') {
          const nameNode = node.childForFieldName('name');
          const clsName = nameNode?.text ?? '';
          if (clsName) {
            const startLine = node.startPosition.row + 1;
            const endLine = node.endPosition.row + 1;
            const doc = this.extractLeadingDoc(node, lines);
            const sym: SymbolInfo = {
              name: clsName,
              kind: 'class',
              line: startLine,
              endLine,
              signature: this.extractCleanSignature(node, lines),
              doc,
              exported: parentExported,
            };
            symbols.push(sym);
            if (parentExported) exports.push({ ...sym, kind: 'class' });
          }
          for (const child of node.children) {
            visit(child, false, clsName || parentClass);
          }
          return;
        }

        if (type === 'interface_declaration') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const sym: SymbolInfo = {
              name: nameNode.text,
              kind: 'interface',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: this.extractTypeSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: parentExported,
            };
            symbols.push(sym);
            if (parentExported) exports.push({ ...sym, kind: 'interface' });
          }
          return;
        }

        if (type === 'type_alias_declaration') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const sym: SymbolInfo = {
              name: nameNode.text,
              kind: 'type',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: this.extractTypeSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: parentExported,
            };
            symbols.push(sym);
            if (parentExported) exports.push({ ...sym, kind: 'type' });
          }
          return;
        }

        if (type === 'enum_declaration') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const sym: SymbolInfo = {
              name: nameNode.text,
              kind: 'enum',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: this.extractTypeSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: parentExported,
            };
            symbols.push(sym);
            if (parentExported) exports.push({ ...sym, kind: 'enum' });
          }
          return;
        }

        if (type === 'method_definition') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const body = node.childForFieldName('body');
            const sym: SymbolInfo = {
              name,
              kind: 'method',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              bodyStartLine: body ? body.startPosition.row + 1 : undefined,
              parentSymbol: parentClass || undefined,
              signature: this.extractCleanSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: false,
            };
            symbols.push(sym);
            if (body) this.extractCallsInSubtree(body, parentClass ? `${parentClass}.${name}` : name, calls);
          }
          return;
        }

        if (type === 'lexical_declaration' || type === 'variable_declaration') {
          const parentType = node.parent?.type;
          const isModuleScope =
            parentExported ||
            parentType === 'program' ||
            parentType === 'internal_module' ||
            parentType === 'module' ||
            (parentType === 'statement_block' &&
              (node.parent?.parent?.type === 'internal_module' || node.parent?.parent?.type === 'module'));

          if (isModuleScope) {
            for (const declarator of node.children) {
              if (declarator.type === 'variable_declarator') {
                const nameNode = declarator.childForFieldName('name');
                const valueNode = declarator.childForFieldName('value');
                if (nameNode && nameNode.type === 'identifier') {
                  const name = nameNode.text;
                  const isFunction = valueNode?.type === 'arrow_function' || valueNode?.type === 'function_expression';
                  const startLine = declarator.startPosition.row + 1;
                  const endLine = declarator.endPosition.row + 1;
                  const fnBody = isFunction ? valueNode?.childForFieldName('body') : null;
                  const sigLine = lines[startLine - 1] ?? '';
                  const doc = this.extractLeadingDoc(node, lines);
                  const kind = isFunction ? 'function' : 'const';
                  let sig: string;
                  if (isFunction && valueNode && fnBody) {
                    const declPrefix = this.extractExportPrefix(node, lines);
                    const declSlice = node.text.slice(0, Math.max(0, fnBody.startIndex - node.startIndex));
                    sig = truncate((declPrefix + declSlice).replace(/\s+/g, ' ').trim(), 120);
                  } else {
                    sig = truncate(sigLine.trim(), 120);
                  }
                  const sym: SymbolInfo = {
                    name,
                    kind,
                    line: startLine,
                    endLine,
                    bodyStartLine: fnBody ? fnBody.startPosition.row + 1 : undefined,
                    signature: sig,
                    doc,
                    exported: parentExported,
                  };
                  symbols.push(sym);
                  if (parentExported) exports.push({ ...sym, kind: kind as ExportInfo['kind'] });
                  if (isFunction && valueNode) {
                    this.extractCallsInSubtree(valueNode, name, calls);
                  }
                }
              }
            }
          }
          return;
        }
      }

      // ─── Python (fixes decorated methods!) ───
      else if (lang === 'python') {
        if (type === 'decorated_definition') {
          const defNode = node.childForFieldName('definition') || node.children.find(c => c.type === 'function_definition' || c.type === 'class_definition');
          if (defNode) {
            visit(defNode, parentExported, parentClass);
          }
          return;
        } else if (type === 'import_statement') {
          for (const child of node.children) {
            if (child.type === 'dotted_name') {
              imports.push({ from: child.text, names: [child.text], isExternal: true, isDefault: false });
            } else if (child.type === 'aliased_import') {
              const nameNode = child.childForFieldName('name');
              if (nameNode) {
                imports.push({ from: nameNode.text, names: [nameNode.text], isExternal: true, isDefault: false });
              }
            }
          }
          return;
        } else if (type === 'import_from_statement') {
          const moduleNode = node.childForFieldName('module_name');
          if (moduleNode) {
            const from = moduleNode.text;
            const names: string[] = [];
            for (const child of node.children) {
              if (child.type === 'dotted_name' && child !== moduleNode) names.push(child.text);
              else if (child.type === 'identifier') names.push(child.text);
              else if (child.type === 'aliased_import') {
                const orig = child.childForFieldName('name');
                if (orig) names.push(orig.text);
              }
            }
            imports.push({ from, names, isExternal: !from.startsWith('.'), isDefault: false });
          }
          return;
        } else if (type === 'function_definition') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const inClass = Boolean(parentClass);
            const docTarget = node.parent?.type === 'decorated_definition' ? node.parent : node;
            const doc = this.extractPythonDocstring(node) || this.extractLeadingDoc(docTarget, lines);
            const sym: SymbolInfo = {
              name,
              kind: inClass ? 'method' : 'function',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              parentSymbol: parentClass || undefined,
              signature: this.extractCleanSignature(node, lines, true),
              doc,
              exported: !inClass && !name.startsWith('_'),
            };
            symbols.push(sym);
            if (sym.exported) exports.push({ ...sym, kind: 'function' });
            const body = node.childForFieldName('body');
            if (body) this.extractCallsInSubtree(body, parentClass ? `${parentClass}.${name}` : name, calls);
          }
          return;
        } else if (type === 'class_definition') {
          const nameNode = node.childForFieldName('name');
          const clsName = nameNode?.text ?? '';
          if (clsName) {
            const docTarget = node.parent?.type === 'decorated_definition' ? node.parent : node;
            const doc = this.extractPythonDocstring(node) || this.extractLeadingDoc(docTarget, lines);
            const sym: SymbolInfo = {
              name: clsName,
              kind: 'class',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: this.extractCleanSignature(node, lines, true),
              doc,
              exported: !clsName.startsWith('_'),
            };
            symbols.push(sym);
            if (sym.exported) exports.push({ ...sym, kind: 'class' });
          }
          for (const child of node.children) {
            visit(child, false, clsName || parentClass);
          }
          return;
        }
      }

      // ─── Go (adds const/var, clean parentSymbol for receiver methods!) ───
      else if (lang === 'go') {
        if (type === 'import_spec') {
          const pathNode = node.childForFieldName('path');
          if (pathNode) {
            const from = pathNode.text.replace(/"/g, '');
            imports.push({ from, names: [], isExternal: !from.startsWith('.'), isDefault: false });
          }
          return;
        } else if (type === 'function_declaration') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const isExported = /^[A-Z]/.test(name);
            const sym: SymbolInfo = {
              name,
              kind: 'function',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: this.extractCleanSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: isExported,
            };
            symbols.push(sym);
            if (isExported) exports.push({ ...sym, kind: 'function' });
            const body = node.childForFieldName('body');
            if (body) this.extractCallsInSubtree(body, name, calls);
          }
          return;
        } else if (type === 'method_declaration') {
          const nameNode = node.childForFieldName('name');
          const receiverNode = node.childForFieldName('receiver');
          if (nameNode) {
            const name = nameNode.text;
            const isExported = /^[A-Z]/.test(name);
            const recTypeMatch = receiverNode?.text.match(/\*?([A-Za-z_]\w*)\s*\)/);
            const recvType = recTypeMatch?.[1];
            const sym: SymbolInfo = {
              name,
              kind: 'method',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              parentSymbol: recvType,
              signature: this.extractCleanSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: isExported,
            };
            symbols.push(sym);
            const body = node.childForFieldName('body');
            if (body) this.extractCallsInSubtree(body, recvType ? `${recvType}.${name}` : name, calls);
          }
          return;
        } else if (type === 'type_spec') {
          const nameNode = node.childForFieldName('name');
          const typeNode = node.childForFieldName('type');
          if (nameNode) {
            const name = nameNode.text;
            const isExported = /^[A-Z]/.test(name);
            const kind = typeNode?.type === 'struct_type' ? 'struct' : typeNode?.type === 'interface_type' ? 'interface' : 'type';
            const sym: SymbolInfo = {
              name,
              kind,
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: this.extractTypeSignature(node, lines),
              doc: this.extractLeadingDoc(node.parent?.type === 'type_declaration' ? node.parent : node, lines),
              exported: isExported,
            };
            symbols.push(sym);
            if (isExported) exports.push({ ...sym, kind });
          }
          return;
        } else if ((type === 'const_spec' || type === 'var_spec') && node.parent?.parent?.type === 'source_file') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const isExported = /^[A-Z]/.test(name);
            const sym: SymbolInfo = {
              name,
              kind: type === 'const_spec' ? 'const' : 'var',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: (lines[node.startPosition.row] ?? '').trim().slice(0, 90),
              doc: this.extractLeadingDoc(node, lines),
              exported: isExported,
            };
            symbols.push(sym);
            if (isExported) exports.push({ ...sym, kind: sym.kind });
          }
          return;
        }
      }

      // ─── Rust (adds impl methods, mod imports, type/const/static!) ───
      else if (lang === 'rust') {
        if (type === 'use_declaration') {
          const useText = node.text.replace(/^pub(?:\([^)]*\))?\s+/, '').replace(/^use\s+/, '').replace(/;$/, '').trim();
          imports.push({
            from: useText,
            names: [useText.split('::').pop()?.replace(/[{}]/g, '').trim() ?? useText],
            isExternal: !useText.startsWith('crate::') && !useText.startsWith('super::') && !useText.startsWith('self::'),
            isDefault: false,
          });
          return;
        } else if (type === 'mod_item') {
          const nameNode = node.childForFieldName('name');
          const bodyNode = node.childForFieldName('body');
          if (nameNode && !bodyNode) {
            // `mod foo;` references sibling file foo.rs or foo/mod.rs
            imports.push({
              from: `self::${nameNode.text}`,
              names: [nameNode.text],
              isExternal: false,
              isDefault: false,
            });
            return;
          }
        } else if (type === 'impl_item') {
          const typeNode = node.childForFieldName('type');
          const implTarget = typeNode?.text.replace(/<.*>$/, '').trim() ?? '';
          for (const child of node.children) {
            visit(child, false, implTarget || parentClass);
          }
          return;
        } else if (type === 'function_item') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const isPub = node.children.some(c => c.type === 'visibility_modifier');
            const isMethod = Boolean(parentClass);
            const sym: SymbolInfo = {
              name,
              kind: isMethod ? 'method' : 'function',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              parentSymbol: parentClass || undefined,
              signature: this.extractCleanSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: isPub && !isMethod,
            };
            symbols.push(sym);
            if (sym.exported) exports.push({ ...sym, kind: 'function' });
            const body = node.childForFieldName('body');
            if (body) this.extractCallsInSubtree(body, parentClass ? `${parentClass}.${name}` : name, calls);
          }
          return;
        } else if (type === 'struct_item' || type === 'enum_item' || type === 'trait_item' || type === 'type_item' || type === 'const_item' || type === 'static_item') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const isPub = node.children.some(c => c.type === 'visibility_modifier');
            const kind: SymbolInfo['kind'] =
              type === 'struct_item' ? 'struct' :
              type === 'enum_item' ? 'enum' :
              type === 'trait_item' ? 'trait' :
              type === 'type_item' ? 'type' : 'const';
            const sym: SymbolInfo = {
              name,
              kind,
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: kind === 'const' ? this.extractCleanSignature(node, lines) : this.extractTypeSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: isPub,
            };
            symbols.push(sym);
            if (isPub) exports.push({ ...sym, kind });
          }
          return;
        }
      }

      // ─── Java / C# (modifier-based visibility, class scope!) ───
      else if (lang === 'java' || lang === 'c_sharp') {
        if (type === 'import_declaration' || type === 'using_directive') {
          const text = node.text.replace(/^(?:import|using)\s+(?:static\s+)?/, '').replace(/;$/, '').trim();
          if (text) {
            imports.push({ from: text, names: [text.split('.').pop() ?? text], isExternal: true, isDefault: false });
          }
          return;
        } else if (type === 'class_declaration' || type === 'interface_declaration' || type === 'enum_declaration' || type === 'struct_declaration' || type === 'record_declaration') {
          const nameNode = node.childForFieldName('name');
          const clsName = nameNode?.text ?? '';
          if (clsName) {
            const isExported = this.hasPublicModifier(node);
            const kind: SymbolInfo['kind'] =
              type.includes('interface') ? 'interface' :
              type.includes('enum') ? 'enum' :
              type.includes('struct') ? 'struct' : 'class';
            const sym: SymbolInfo = {
              name: clsName,
              kind,
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: this.extractCleanSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: isExported,
            };
            symbols.push(sym);
            if (isExported) exports.push({ ...sym, kind });
          }
          for (const child of node.children) {
            visit(child, false, clsName || parentClass);
          }
          return;
        } else if (type === 'method_declaration' || type === 'constructor_declaration') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const isExported = this.hasPublicModifier(node);
            symbols.push({
              name,
              kind: 'method',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              parentSymbol: parentClass || undefined,
              signature: this.extractCleanSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: isExported,
            });
            const body = node.childForFieldName('body');
            if (body) this.extractCallsInSubtree(body, parentClass ? `${parentClass}.${name}` : name, calls);
          }
          return;
        }
      }

      // ─── Ruby ───
      else if (lang === 'ruby') {
        if (type === 'call') {
          const methodNode = node.childForFieldName('method');
          const argsNode = node.childForFieldName('arguments');
          if (methodNode && (methodNode.text === 'require' || methodNode.text === 'require_relative') && argsNode) {
            const mod = argsNode.text.replace(/^[\s('"]+|[\s)'"]+$/g, '');
            if (mod) {
              imports.push({
                from: mod,
                names: [],
                isExternal: methodNode.text === 'require' && !mod.startsWith('.'),
                isDefault: true,
              });
            }
          }
        } else if (type === 'class' || type === 'module') {
          const nameNode = node.childForFieldName('name');
          const clsName = nameNode?.text ?? '';
          if (clsName) {
            const kind = type === 'class' ? 'class' : 'module';
            const sym: SymbolInfo = {
              name: clsName,
              kind,
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: (lines[node.startPosition.row] ?? '').trim().slice(0, 90),
              doc: this.extractLeadingDoc(node, lines),
              exported: true,
            };
            symbols.push(sym);
            exports.push({ ...sym, kind });
          }
          for (const child of node.children) {
            visit(child, false, clsName || parentClass);
          }
          return;
        } else if (type === 'method' || type === 'singleton_method') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const sym: SymbolInfo = {
              name,
              kind: parentClass ? 'method' : 'function',
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              parentSymbol: parentClass || undefined,
              signature: (lines[node.startPosition.row] ?? '').trim().slice(0, 90),
              doc: this.extractLeadingDoc(node, lines),
              exported: !name.startsWith('_'),
            };
            symbols.push(sym);
            if (sym.exported && !parentClass) exports.push({ ...sym, kind: 'function' });
            this.extractCallsInSubtree(node, parentClass ? `${parentClass}.${name}` : name, calls);
          }
          return;
        }
      }

      // ─── PHP ───
      else if (lang === 'php') {
        if (type === 'namespace_use_declaration') {
          const useText = node.text.replace(/^use\s+/i, '').replace(/;$/, '').trim();
          if (useText) {
            imports.push({ from: useText, names: [useText.split('\\').pop() ?? useText], isExternal: true, isDefault: false });
          }
          return;
        } else if (type === 'class_declaration' || type === 'interface_declaration' || type === 'trait_declaration' || type === 'enum_declaration') {
          const nameNode = node.childForFieldName('name');
          const clsName = nameNode?.text ?? '';
          if (clsName) {
            const kind = type.includes('class') ? 'class' : type.includes('interface') ? 'interface' : type.includes('trait') ? 'trait' : 'enum';
            const sym: SymbolInfo = {
              name: clsName,
              kind,
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: this.extractCleanSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: true,
            };
            symbols.push(sym);
            exports.push({ ...sym, kind });
          }
          for (const child of node.children) {
            visit(child, false, clsName || parentClass);
          }
          return;
        } else if (type === 'function_definition' || type === 'method_declaration') {
          const nameNode = node.childForFieldName('name');
          if (nameNode) {
            const name = nameNode.text;
            const isPrivate = node.children.some(c => c.type === 'visibility_modifier' && /private|protected/.test(c.text));
            const kind = type === 'method_declaration' ? 'method' : 'function';
            const sym: SymbolInfo = {
              name,
              kind,
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              parentSymbol: parentClass || undefined,
              signature: this.extractCleanSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: !isPrivate,
            };
            symbols.push(sym);
            if (!isPrivate && kind === 'function') exports.push({ ...sym, kind: 'function' });
            const body = node.childForFieldName('body');
            if (body) this.extractCallsInSubtree(body, parentClass ? `${parentClass}.${name}` : name, calls);
          }
          return;
        }
      }

      // ─── C / C++ / Swift / Kotlin / Dart / Zig / Scala / Elixir (Unified Modern AST Support!) ───
      else {
        // Imports / includes
        if (type === 'preproc_include' || type === 'import_declaration' || type === 'import_header' || type === 'import_or_export') {
          const modMatch = node.text.match(/["<]([^">]+)[">]|import\s+([^\s;]+)/);
          const from = modMatch?.[1] || modMatch?.[2];
          if (from) {
            imports.push({
              from,
              names: [from.split(/[/.]/).pop() ?? from],
              isExternal: !from.startsWith('.') && !node.text.includes('"'),
              isDefault: false,
            });
          }
          return;
        }

        // Classes / Structs / Protocols / Interfaces / Enums / Objects
        if (
          type === 'class_declaration' ||
          type === 'class_specifier' ||
          type === 'struct_specifier' ||
          type === 'struct_declaration' ||
          type === 'protocol_declaration' ||
          type === 'interface_declaration' ||
          type === 'enum_specifier' ||
          type === 'enum_declaration' ||
          type === 'object_declaration' ||
          type === 'trait_definition' ||
          type === 'class_definition'
        ) {
          const nameNode = node.childForFieldName('name') || node.children.find(c => c.type === 'type_identifier' || c.type === 'simple_identifier' || c.type === 'identifier');
          const clsName = nameNode?.text ?? '';
          if (clsName) {
            const kind: SymbolInfo['kind'] =
              type.includes('struct') ? 'struct' :
              type.includes('enum') ? 'enum' :
              type.includes('protocol') || type.includes('interface') ? 'interface' :
              type.includes('trait') ? 'trait' : 'class';
            const sym: SymbolInfo = {
              name: clsName,
              kind,
              line: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              signature: this.extractCleanSignature(node, lines),
              doc: this.extractLeadingDoc(node, lines),
              exported: !node.text.startsWith('private '),
            };
            symbols.push(sym);
            if (sym.exported) exports.push({ ...sym, kind });
          }
          for (const child of node.children) {
            visit(child, false, clsName || parentClass);
          }
          return;
        }

        // Functions & Methods
        if (
          type === 'function_definition' ||
          type === 'function_declaration' ||
          type === 'method_signature' ||
          type === 'FnProto' ||
          type === 'Decl'
        ) {
          let nameNode = node.childForFieldName('name');
          if (!nameNode) {
            const decl = node.childForFieldName('declarator');
            nameNode = decl?.childForFieldName('declarator') ??
              decl?.children.find(c => c.type === 'identifier' || c.type === 'field_identifier') ??
              node.children.find(c => c.type === 'simple_identifier' || c.type === 'identifier') ??
              null;
          }
          if (nameNode) {
            const name = nameNode.text.replace(/\(.*$/, '').trim();
            if (name && /^[A-Za-z_]\w*$/.test(name)) {
              const isMethod = Boolean(parentClass);
              const sym: SymbolInfo = {
                name,
                kind: isMethod ? 'method' : 'function',
                line: node.startPosition.row + 1,
                endLine: node.endPosition.row + 1,
                parentSymbol: parentClass || undefined,
                signature: this.extractCleanSignature(node, lines),
                doc: this.extractLeadingDoc(node, lines),
                exported: !isMethod && !node.text.startsWith('private ') && !node.text.startsWith('static '),
              };
              symbols.push(sym);
              if (sym.exported) exports.push({ ...sym, kind: 'function' });
              const body = node.childForFieldName('body');
              if (body) this.extractCallsInSubtree(body, parentClass ? `${parentClass}.${name}` : name, calls);
            }
          }
          return;
        }
      }

      if (FUNCTION_BODY_CONTAINERS.has(type)) {
        return;
      }

      for (const child of node.children) {
        if (type === 'export_statement') {
          visit(child, true, parentClass);
        } else {
          visit(child, false, parentClass);
        }
      }
    };

    visit(rootNode);
  }

  private isDecorativeBanner(commentText: string): boolean {
    const trimmed = commentText.trim();
    if (!trimmed) return true;
    return /^[-─═=*#~_]{2,}/.test(trimmed) || /[-─═=*#~_]{4,}/.test(trimmed);
  }

  private extractLeadingDoc(node: Parser.SyntaxNode, lines: string[]): string {
    const startLine = node.startPosition.row;
    if (startLine <= 0) return '';
    let lineIdx = startLine - 1;

    while (lineIdx >= 0) {
      const line = (lines[lineIdx] ?? '').trim();
      // Never cross blank lines (avoids capturing unrelated section divider banners)
      if (!line) break;
      // Skip decorators / attributes directly above declarations
      if (line.startsWith('@') || line.startsWith('#[')) {
        lineIdx--;
        continue;
      }
      if (line.endsWith('*/')) {
        let blockDoc = '';
        while (lineIdx >= 0) {
          const bLine = (lines[lineIdx] ?? '').trim();
          blockDoc = bLine + ' ' + blockDoc;
          if (bLine.startsWith('/*')) break;
          lineIdx--;
        }
        const cleaned = blockDoc.replace(/\/\*+|\*+\/|\*/g, '').trim();
        if (this.isDecorativeBanner(cleaned)) return '';
        return firstDocSentence(cleaned);
      }
      if (line.startsWith('//') || line.startsWith('#') || line.startsWith('///')) {
        const docLine = line.replace(/^\/\/\/|^\/\/|^#/, '').trim();
        if (this.isDecorativeBanner(docLine)) return '';
        return firstDocSentence(docLine);
      }
      break;
    }
    return '';
  }

  private extractPythonDocstring(node: Parser.SyntaxNode): string {
    const body = node.childForFieldName('body');
    if (!body) return '';
    const firstStmt = body.children[0];
    if (firstStmt && firstStmt.type === 'expression_statement') {
      const stringNode = firstStmt.children[0];
      if (stringNode && stringNode.type === 'string') {
        const text = stringNode.text.replace(/^["']{1,3}|["']{1,3}$/g, '').trim();
        return firstDocSentence(text);
      }
    }
    return '';
  }
}

export const treeSitterManager = TreeSitterManager.getInstance();
