import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRoot, displayPath, resolveSecurePath, toPosix } from '../core/paths.js';
import { ENV } from '../core/utils.js';
import type { DiagnosticsOutput, DiagnosticItem } from '../types/index.js';

export interface DiagnosticsOptions {
  path?: string;
  limit?: number;
}

/**
 * Tier 3 Optional Semantic Diagnostics Bridge:
 * Detects available language toolchain / LSP CLI (tsc, pyright, ruff, go vet, cargo check)
 * and returns compact, structured compiler/type errors without dumping raw CLI output.
 */
export async function getDiagnostics(
  root: string | undefined,
  options: DiagnosticsOptions = {},
): Promise<DiagnosticsOutput> {
  const projectRoot = resolveRoot(root);
  const { path: filterPath, limit = 40 } = options;

  if (!ENV.enableLsp) {
    return {
      engine: 'disabled',
      available: false,
      diagnostics: [],
      errorCount: 0,
      warningCount: 0,
      note: 'Diagnostics disabled via TOKENDIET_ENABLE_LSP=0',
    };
  }

  let normalizedFilter: string | undefined;
  if (filterPath) {
    const abs = resolveSecurePath(projectRoot, filterPath);
    normalizedFilter = toPosix(displayPath(projectRoot, abs));
  }

  // 1. TypeScript (`tsc --noEmit`)
  if (existsSync(join(projectRoot, 'tsconfig.json'))) {
    const localTsc = join(projectRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
    const tscBin = existsSync(localTsc) ? localTsc : 'tsc';
    const raw = runSafe(tscBin, ['--noEmit', '--pretty', 'false'], projectRoot);
    if (raw !== null) {
      const diagnostics = parseTscDiagnostics(raw, projectRoot, normalizedFilter);
      return buildOutput('typescript (tsc)', diagnostics, limit);
    }
  }

  // 2. Rust (`cargo check --message-format=json`)
  if (existsSync(join(projectRoot, 'Cargo.toml'))) {
    const raw = runSafe('cargo', ['check', '--message-format=json', '--quiet'], projectRoot);
    if (raw !== null) {
      const diagnostics = parseCargoDiagnostics(raw, normalizedFilter);
      return buildOutput('rust (cargo check)', diagnostics, limit);
    }
  }

  // 3. Go (`go vet ./...`)
  if (existsSync(join(projectRoot, 'go.mod'))) {
    const raw = runSafe('go', ['vet', './...'], projectRoot);
    if (raw !== null) {
      const diagnostics = parseGoVetDiagnostics(raw, normalizedFilter);
      return buildOutput('go (go vet)', diagnostics, limit);
    }
  }

  // 4. Python (`pyright --outputjson` or `ruff check --output-format=json`)
  if (existsSync(join(projectRoot, 'pyproject.toml')) || existsSync(join(projectRoot, 'requirements.txt'))) {
    const pyrightRaw = runSafe('pyright', ['--outputjson'], projectRoot);
    if (pyrightRaw !== null) {
      const diagnostics = parsePyrightDiagnostics(pyrightRaw, projectRoot, normalizedFilter);
      return buildOutput('python (pyright)', diagnostics, limit);
    }
    const ruffRaw = runSafe('ruff', ['check', '--output-format=json', '.'], projectRoot);
    if (ruffRaw !== null) {
      const diagnostics = parseRuffDiagnostics(ruffRaw, projectRoot, normalizedFilter);
      return buildOutput('python (ruff)', diagnostics, limit);
    }
  }

  return {
    engine: 'none',
    available: false,
    diagnostics: [],
    errorCount: 0,
    warningCount: 0,
    note: 'No supported compiler/LSP checker detected (tsc, cargo, go, pyright, ruff).',
  };
}

function runSafe(cmd: string, args: string[], cwd: string): string | null {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf-8',
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    // Non-zero exit code is expected when compiler reports errors!
    const combined = `${err?.stdout ?? ''}\n${err?.stderr ?? ''}`.trim();
    return combined;
  }
}

function parseTscDiagnostics(output: string, root: string, filter?: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const lineRe = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/;
  for (const line of output.split('\n')) {
    const m = line.trim().match(lineRe);
    if (!m) continue;
    const file = toPosix(displayPath(root, join(root, m[1]!)));
    if (filter && file !== filter && !file.startsWith(filter + '/')) continue;
    items.push({
      file,
      line: Number(m[2]),
      column: Number(m[3]),
      severity: m[4] === 'warning' ? 'warning' : 'error',
      code: m[5],
      message: m[6]!.trim(),
      source: 'tsc',
    });
  }
  return items;
}

function parseCargoDiagnostics(output: string, filter?: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.reason !== 'compiler-message' || !obj.message) continue;
      const msg = obj.message;
      const span = msg.spans?.find((s: any) => s.is_primary) ?? msg.spans?.[0];
      if (!span) continue;
      const file = toPosix(span.file_name);
      if (filter && file !== filter && !file.startsWith(filter + '/')) continue;
      items.push({
        file,
        line: span.line_start ?? 1,
        column: span.column_start ?? 1,
        severity: msg.level === 'error' ? 'error' : msg.level === 'warning' ? 'warning' : 'info',
        code: msg.code?.code,
        message: msg.message,
        source: 'cargo',
      });
    } catch {}
  }
  return items;
}

function parseGoVetDiagnostics(output: string, filter?: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const re = /^([^:\s]+\.go):(\d+):(?:(\d+):)?\s+(.+)$/;
  for (const line of output.split('\n')) {
    const m = line.trim().match(re);
    if (!m) continue;
    const file = toPosix(m[1]!).replace(/^\.\//, '');
    if (filter && file !== filter && !file.startsWith(filter + '/')) continue;
    items.push({
      file,
      line: Number(m[2]),
      column: Number(m[3] ?? 1),
      severity: 'error',
      message: m[4]!.trim(),
      source: 'go-vet',
    });
  }
  return items;
}

function parsePyrightDiagnostics(output: string, root: string, filter?: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  try {
    const parsed = JSON.parse(output);
    for (const d of parsed.generalDiagnostics ?? []) {
      const file = toPosix(displayPath(root, d.file));
      if (filter && file !== filter && !file.startsWith(filter + '/')) continue;
      items.push({
        file,
        line: (d.range?.start?.line ?? 0) + 1,
        column: (d.range?.start?.character ?? 0) + 1,
        severity: d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info',
        code: d.rule,
        message: d.message,
        source: 'pyright',
      });
    }
  } catch {}
  return items;
}

function parseRuffDiagnostics(output: string, root: string, filter?: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  try {
    const arr = JSON.parse(output);
    for (const d of Array.isArray(arr) ? arr : []) {
      const file = toPosix(displayPath(root, d.filename));
      if (filter && file !== filter && !file.startsWith(filter + '/')) continue;
      items.push({
        file,
        line: d.location?.row ?? 1,
        column: d.location?.column ?? 1,
        severity: 'warning',
        code: d.code,
        message: d.message,
        source: 'ruff',
      });
    }
  } catch {}
  return items;
}

function buildOutput(engine: string, diagnostics: DiagnosticItem[], limit: number): DiagnosticsOutput {
  const errorCount = diagnostics.filter(d => d.severity === 'error').length;
  const warningCount = diagnostics.filter(d => d.severity === 'warning').length;
  return {
    engine,
    available: true,
    diagnostics: diagnostics.slice(0, limit),
    errorCount,
    warningCount,
    note: diagnostics.length > limit ? `Showing ${limit} of ${diagnostics.length} diagnostics.` : undefined,
  };
}
