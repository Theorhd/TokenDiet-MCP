import type { FileOverview, SymbolInfo, ImportInfo, ExportInfo } from '../types/index.js';
import { TypeScriptParser } from './typescript.js';
import { treeSitterManager } from './treesitter.js';

const tsFallback = new TypeScriptParser();

/** Parse Vue / Svelte SFCs by extracting <script> blocks and offsetting line numbers */
export function parseSfcFile(
  filePath: string,
  content: string,
  lang: 'vue' | 'svelte',
): Omit<FileOverview, 'file' | 'lastModified'> {
  const lines = content.split('\n');
  const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const symbols: SymbolInfo[] = [];
  const imports: ImportInfo[] = [];
  const exports: ExportInfo[] = [];
  let tier: 'tree-sitter' | 'regex' = 'regex';
  let precision: 'full' | 'approx' = 'approx';

  let match: RegExpExecArray | null;
  while ((match = scriptRegex.exec(content)) !== null) {
    const attrs = match[1] ?? '';
    const scriptBody = match[2] ?? '';
    const prefix = content.slice(0, match.index + match[0].indexOf('>') + 1);
    const lineOffset = prefix.split('\n').length - 1;
    const isTs = /lang\s*=\s*['"]ts['"]/i.test(attrs);
    const virtualPath = isTs ? `${filePath}.ts` : `${filePath}.js`;

    const parsed = treeSitterManager.parse(virtualPath, scriptBody) ?? tsFallback.parseFile(virtualPath, scriptBody);
    if (parsed.precision === 'full') {
      tier = 'tree-sitter';
      precision = 'full';
    }
    for (const sym of parsed.symbols) {
      symbols.push({
        ...sym,
        line: sym.line + lineOffset,
        endLine: sym.endLine ? sym.endLine + lineOffset : undefined,
      });
    }
    for (const exp of parsed.exports) {
      exports.push({
        ...exp,
        line: exp.line + lineOffset,
        endLine: exp.endLine ? exp.endLine + lineOffset : undefined,
      });
    }
    imports.push(...parsed.imports);
  }

  return {
    language: lang,
    tier,
    purpose: lang === 'vue' ? 'Vue SFC component' : 'Svelte SFC component',
    lines: lines.length,
    bytes: Buffer.byteLength(content),
    imports,
    exports,
    symbols,
    precision,
  };
}

/** Structured extractors for Prisma, SQL DDL, GraphQL, Protobuf, and Terraform/HCL */
export function parseSchemaFile(
  filePath: string,
  content: string,
  lang: 'prisma' | 'sql' | 'graphql' | 'proto' | 'tf',
): Omit<FileOverview, 'file' | 'lastModified'> {
  const lines = content.split('\n');
  const symbols: SymbolInfo[] = [];
  const imports: ImportInfo[] = [];

  const findBlockEnd = (startIdx: number): number => {
    let depth = 0;
    let started = false;
    for (let i = startIdx; i < lines.length; i++) {
      const l = lines[i] ?? '';
      for (const ch of l) {
        if (ch === '{' || ch === '(') {
          depth++;
          started = true;
        } else if (ch === '}' || ch === ')') {
          depth--;
          if (started && depth <= 0) return i + 1;
        }
      }
      if (!started && l.trim().endsWith(';')) return i + 1;
    }
    return startIdx + 1;
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('--')) continue;

    if (lang === 'prisma') {
      const m = trimmed.match(/^(model|enum|type|view|datasource|generator)\s+(\w+)/);
      if (m) {
        const kindMap: Record<string, SymbolInfo['kind']> = {
          model: 'struct', enum: 'enum', type: 'type', view: 'interface', datasource: 'const', generator: 'const',
        };
        symbols.push({
          name: m[2]!,
          kind: kindMap[m[1]!] ?? 'type',
          line: i + 1,
          endLine: findBlockEnd(i),
          signature: trimmed.replace(/\{.*$/, '').trim().slice(0, 90),
          doc: '',
          exported: true,
        });
      }
    } else if (lang === 'sql') {
      const m = trimmed.match(/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(?:VIRTUAL\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE|TYPE|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([\w.]+)[`"']?/i);
      if (m) {
        const kw = m[1]!.toUpperCase();
        const kind: SymbolInfo['kind'] =
          kw === 'TABLE' ? 'struct' :
          kw === 'VIEW' ? 'interface' :
          kw === 'FUNCTION' || kw === 'PROCEDURE' ? 'function' :
          kw === 'TYPE' ? 'type' : 'const';
        symbols.push({
          name: m[2]!,
          kind,
          line: i + 1,
          endLine: findBlockEnd(i),
          signature: trimmed.slice(0, 90),
          doc: '',
          exported: true,
        });
      }
    } else if (lang === 'graphql') {
      const m = trimmed.match(/^(type|interface|input|enum|union|scalar)\s+(\w+)/);
      if (m) {
        const kind: SymbolInfo['kind'] =
          m[1] === 'interface' ? 'interface' :
          m[1] === 'enum' ? 'enum' :
          m[1] === 'type' || m[1] === 'input' ? 'struct' : 'type';
        symbols.push({
          name: m[2]!,
          kind,
          line: i + 1,
          endLine: findBlockEnd(i),
          signature: trimmed.replace(/\{.*$/, '').trim().slice(0, 90),
          doc: '',
          exported: true,
        });
      }
    } else if (lang === 'proto') {
      const imp = trimmed.match(/^import\s+(?:public\s+)?['"]([^'"]+)['"]/);
      if (imp) {
        imports.push({ from: imp[1]!, names: [], isExternal: !imp[1]!.startsWith('.'), isDefault: false });
        continue;
      }
      const m = trimmed.match(/^(message|service|enum|rpc)\s+(\w+)/);
      if (m) {
        const kind: SymbolInfo['kind'] =
          m[1] === 'message' ? 'struct' :
          m[1] === 'service' ? 'interface' :
          m[1] === 'enum' ? 'enum' : 'method';
        symbols.push({
          name: m[2]!,
          kind,
          line: i + 1,
          endLine: m[1] === 'rpc' ? i + 1 : findBlockEnd(i),
          signature: trimmed.replace(/\{.*$/, '').trim().slice(0, 90),
          doc: '',
          exported: true,
        });
      }
    } else if (lang === 'tf') {
      const m = trimmed.match(/^(resource|data|module|variable|output|provider)\s+"([^"]+)"(?:\s+"([^"]+)")?/);
      if (m) {
        const name = m[3] ? `${m[2]}.${m[3]}` : m[2]!;
        symbols.push({
          name,
          kind: m[1] === 'module' ? 'module' : m[1] === 'resource' || m[1] === 'data' ? 'struct' : 'const',
          line: i + 1,
          endLine: findBlockEnd(i),
          signature: trimmed.replace(/\{.*$/, '').trim().slice(0, 90),
          doc: '',
          exported: m[1] === 'output' || m[1] === 'variable' || m[1] === 'module',
        });
      }
    }
  }

  const purposeMap = {
    prisma: 'Prisma database schema',
    sql: 'SQL schema / migration',
    graphql: 'GraphQL schema',
    proto: 'Protobuf contract',
    tf: 'Terraform infrastructure',
  };

  return {
    language: lang,
    tier: 'regex',
    purpose: purposeMap[lang],
    lines: lines.length,
    bytes: Buffer.byteLength(content),
    imports,
    exports: symbols.filter(s => s.exported).map(s => ({ ...s, kind: s.kind as ExportInfo['kind'] })),
    symbols,
    precision: 'approx',
  };
}
