import { enforceTokenBudget, enforceTextTokenBudget, estimateCodeTokens } from './utils.js';
import type {
  OutputFormat,
  ProjectSummary,
  FileOverview,
  FilesOverviewOutput,
  ModuleGraph,
  SearchOutput,
  ConfigOutput,
  EntryPointsOutput,
  ArchitectureNotes,
  DeadCodeOutput,
  GlobalProjectOutput,
  SymbolBodyOutput,
  SymbolBodiesOutput,
  TypeDefinitionsOutput,
  SymbolReferencesOutput,
  ChangedSymbolsOutput,
  FoldedFileOutput,
  ImpactAnalysisOutput,
  DiffSummaryOutput,
  WorkspacesOutput,
  CallGraphOutput,
  ContextPackOutput,
  SearchPatternsOutput,
  TokenMetricsOutput,
  DiagnosticsOutput,
} from '../types/index.js';

/** Strip redundant/empty fields when formatting as JSON to save wire tokens */
function compactJsonPayload(toolName: string, data: any): any {
  if (!data || typeof data !== 'object') return data;

  if (toolName === 'get_file_overview') {
    const fo = data as FileOverview;
    // Remove duplicated `exports` array (exported flag is already on every symbol) and strip empty docs/false flags
    return {
      file: fo.file,
      language: fo.language,
      purpose: fo.purpose || undefined,
      lines: fo.lines,
      precision: fo.precision,
      imports: fo.imports.map(i => ({
        from: i.from,
        names: i.names.length > 0 ? i.names : undefined,
        ext: i.isExternal ? true : undefined,
      })),
      reExports: fo.reExports && fo.reExports.length > 0 ? fo.reExports : undefined,
      symbols: fo.symbols.map(s => ({
        name: s.parentSymbol ? `${s.parentSymbol}.${s.name}` : s.name,
        kind: s.kind,
        line: s.line,
        endLine: s.endLine,
        exported: s.exported || undefined,
        signature: s.signature || undefined,
        doc: s.doc || undefined,
      })),
    };
  }

  if (toolName === 'get_symbol_body') {
    const sb = data as SymbolBodyOutput;
    return {
      file: sb.file,
      symbol: sb.parentSymbol ? `${sb.parentSymbol}.${sb.symbol}` : sb.symbol,
      kind: sb.kind,
      line: sb.line,
      endLine: sb.endLine,
      body: sb.body,
      _truncated: sb._truncated,
    };
  }

  if (toolName === 'get_diff_summary') {
    const ds = data as DiffSummaryOutput;
    const { summaryText: _omit, ...rest } = ds;
    return rest;
  }

  return data;
}

/** Place visibility/async/static modifiers BEFORE ClassName.methodName instead of `ClassName.private method` */
function qualifySignature(sig: string, parentSymbol?: string): string {
  if (!parentSymbol || !sig || sig.includes(parentSymbol)) return sig;
  const modRe = /^((?:(?:export|default|declare|public|private|protected|readonly|static|async|abstract|override|get|set|pub(?:\([^)]*\))?)\s+)+)/;
  const m = sig.match(modRe);
  if (m) {
    return `${m[1]}${parentSymbol}.${sig.slice(m[1]!.length)}`;
  }
  return `${parentSymbol}.${sig}`;
}

/** Render TOON/tabular compact text for any TokenDiet tool (-37% to -68% tokens vs JSON) */
export function formatCompact(toolName: string, data: any): string {
  if (typeof data === 'string') return data;

  switch (toolName) {
    case 'get_project_summary': {
      const s = data as ProjectSummary;
      const langs = s.languages.map(l => `${l.lang}:${l.files}f/${l.loc}L`).join(', ');
      const dirs = s.topLevelStructure.map(d => `${d.name}(${d.role},${d.fileCount}f)`).join(', ');
      const lines = [
        `project: ${s.name} (${s.kind})`,
        `langs: ${langs}`,
        s.frameworks.length ? `frameworks: ${s.frameworks.join(', ')}` : '',
        `build: ${s.build.tool} | pm=${s.build.packageManager} | lockfile=${s.build.hasLockfile}`,
        s.workspaces.length ? `workspaces: ${s.workspaces.join(', ')}` : '',
        `stats: ${s.stats.fileCount} files (${s.stats.skippedCount} skipped, ${Math.round(s.stats.indexedBytes / 1024)}KB)`,
        `dirs: ${dirs}`,
      ].filter(Boolean);
      return lines.join('\n');
    }

    case 'get_global_project': {
      const g = data as GlobalProjectOutput;
      const lines: string[] = [
        formatCompact('get_project_summary', g.summary),
        '',
        'tree:',
        g.tree,
      ];
      if (g.configs.length > 0) {
        lines.push('', formatCompact('get_config_digest', { configs: g.configs }));
      }
      lines.push('', formatCompact('get_entry_points', {
        entryPoints: g.entryPoints,
        routes: g.routes,
        cliCommands: g.cliCommands,
      }));
      lines.push(`elapsed: ${g.elapsedMs}ms`);
      return lines.join('\n');
    }

    case 'get_file_overview': {
      const fo = data as FileOverview;
      const lines: string[] = [
        `${fo.file} [${fo.language} ${fo.lines}L ${fo.precision}]${fo.purpose ? ' ' + fo.purpose : ''}`,
      ];
      if (fo.imports.length > 0) {
        lines.push(`imports: ${fo.imports.map(i => `${i.from}${i.names.length ? `{${i.names.join(',')}}` : ''}`).join('; ')}`);
      }
      if (fo.reExports && fo.reExports.length > 0) {
        lines.push(`reExports: ${fo.reExports.map(r => `${r.isStar ? '*' : r.exportedAs}<-${r.from}`).join('; ')}`);
      }
      lines.push(`symbols(${fo.symbols.length})[lines|exp|kind|sig]:`);
      for (const s of fo.symbols) {
        const range = s.endLine && s.endLine > s.line ? `${s.line}-${s.endLine}` : `${s.line}`;
        const label = s.signature
          ? qualifySignature(s.signature, s.parentSymbol)
          : (s.parentSymbol ? `${s.parentSymbol}.${s.name}` : s.name);
        lines.push(`${range}|${s.exported ? '+' : '-'}|${s.kind}|${label}${s.doc ? ' // ' + s.doc : ''}`);
      }
      return lines.join('\n');
    }

    case 'get_files_overview': {
      const batch = data as FilesOverviewOutput;
      const parts = batch.files.map(item =>
        'error' in item ? `${item.file}: ERROR ${item.error}` : formatCompact('get_file_overview', item),
      );
      if (batch._truncated) parts.push(batch._truncated);
      return parts.join('\n---\n');
    }

    case 'get_module_graph': {
      const mg = data as ModuleGraph;
      const extEntries = Object.entries(mg.external);
      const lines: string[] = [
        `graph(${mg.scope}) nodes=${mg.nodes.length} edges=${mg.edges.length}`,
        mg.hubs.length ? `hubs: ${mg.hubs.join(', ')}` : '',
        `cycles: ${mg.cycles.length ? mg.cycles.map(c => c.join('->')).join('; ') : 'none'}`,
        extEntries.length > 0 ? `external: ${extEntries.map(([k, v]) => `${k}(${v})`).join(', ')}` : '',
        'nodes[id|lang|exp|KB]:',
        ...mg.nodes.map(n => `${n.id}|${n.lang}|${n.exportCount}|${(n.size / 1024).toFixed(1)}`),
        'edges[from->to:via]:',
        ...mg.edges.map(e => `${e.from}->${e.to}${e.via.length ? ': ' + e.via.join(',') : ''}`),
      ].filter(Boolean);
      if (mg._truncated) lines.push(`_truncated: ${mg._truncated}`);
      return lines.join('\n');
    }

    case 'search_symbols': {
      const sr = data as SearchOutput;
      const lines: string[] = [
        `matches(${sr.matches.length}/${sr.totalMatches}${sr.nextOffset !== undefined ? `, nextOffset=${sr.nextOffset}` : ''})[file:line|kind|sig]:`,
        ...sr.matches.map(m => `${m.file}:${m.line}|${m.kind}|${qualifySignature(m.signature, m.parentSymbol)}`),
      ];
      return lines.join('\n');
    }

    case 'get_config_digest': {
      const c = data as ConfigOutput;
      const lines = ['configs:'];
      for (const cfg of c.configs) {
        lines.push(`- ${cfg.file} (${cfg.format}): ${JSON.stringify(cfg.summary)}`);
      }
      return lines.join('\n');
    }

    case 'get_entry_points': {
      const ep = data as EntryPointsOutput;
      const lines: string[] = [];
      if (ep.entryPoints.length > 0) {
        lines.push('entries: ' + ep.entryPoints.map(e => `${e.path}[${e.kind}${e.count ? ':' + e.count : ''}${e.via ? ',' + e.via : ''}]`).join('; '));
      }
      if (ep.cliCommands.length > 0) {
        lines.push('commands: ' + ep.cliCommands.map(c => `${c.name}=${c.command}`).join('; '));
      }
      if (ep.routes.length > 0) {
        lines.push(`routes(${ep.routes.length})[method|path|handler|file]:`);
        for (const r of ep.routes) {
          lines.push(`${r.method}|${r.path}|${r.handler}|${r.file}`);
        }
      }
      return lines.join('\n') || 'entries: none';
    }

    case 'get_architecture_notes': {
      const an = data as ArchitectureNotes;
      const lines: string[] = [
        `docs: ${an.found.join(', ') || 'none'}`,
        an.keyConcepts.length ? `concepts: ${an.keyConcepts.join(', ')}` : '',
        an.headings.length ? `headings: ${an.headings.join(' | ')}` : '',
      ].filter(Boolean);
      for (const src of an.sources) {
        lines.push(`\n--- ${src.path} (${src.words}w) ---\n${src.excerpt}`);
      }
      return lines.join('\n');
    }

    case 'find_dead_code': {
      const dc = data as DeadCodeOutput;
      const lines: string[] = [
        `summary: unusedExports=${dc.summary.totalUnusedExports} unusedFiles=${dc.summary.totalUnusedFiles} files=${dc.summary.filesAnalyzed} exports=${dc.summary.exportsAnalyzed} cache=${dc.summary.cacheUsed}`,
      ];
      if (dc.unusedFiles.length > 0) {
        lines.push('unused_files:', ...dc.unusedFiles.map(f => `  ${f.file}`));
      }
      if (dc.unusedExports.length > 0) {
        lines.push('unused_exports[file:line|kind|conf|symbol]:');
        for (const e of dc.unusedExports) {
          lines.push(`${e.file}:${e.line}|${e.kind}|${e.confidence[0]!.toUpperCase()}|${e.symbol}`);
        }
      }
      if (dc.nextOffset !== undefined) lines.push(`nextOffset=${dc.nextOffset}`);
      return lines.join('\n');
    }

    case 'get_symbol_body': {
      const sb = data as SymbolBodyOutput;
      const qual = sb.parentSymbol ? `${sb.parentSymbol}.${sb.symbol}` : sb.symbol;
      const header = `${sb.file}:${sb.line}-${sb.endLine} [${sb.kind} ${qual}]`;
      return `${header}\n${sb.body}${sb._truncated ? `\n_truncated: ${sb._truncated}` : ''}`;
    }

    case 'get_symbol_bodies': {
      const batch = data as SymbolBodiesOutput;
      const lines = [`symbol_bodies(${batch.totalFound}/${batch.totalRequested}):`];
      for (const item of batch.items) {
        if ('error' in item) {
          lines.push(`--- ${item.file}:${item.symbol} ERROR: ${item.error}`);
        } else {
          lines.push(`--- ${formatCompact('get_symbol_body', item)}`);
        }
      }
      if (batch._truncated) lines.push(batch._truncated);
      return lines.join('\n');
    }

    case 'get_type_definitions': {
      const td = data as TypeDefinitionsOutput;
      const lines = [
        `types(${td.types.length}/${td.totalTypes}${td.nextOffset !== undefined ? `, nextOffset=${td.nextOffset}` : ''})[file:line|kind|sig]:`,
        ...td.types.map(t => `${t.file}:${t.line}|${t.kind}|${t.signature}${t.doc ? ' // ' + t.doc : ''}`),
      ];
      if (td._truncated) lines.push(`_truncated: ${td._truncated}`);
      return lines.join('\n');
    }

    case 'get_symbol_references': {
      const sr = data as SymbolReferencesOutput;
      const lines = [
        `refs ${sr.symbol} (${sr.references.length}/${sr.totalReferences}${sr.nextOffset !== undefined ? `, nextOffset=${sr.nextOffset}` : ''}):`,
        ...sr.references.map(r => `${r.file}:${r.line}${r.enclosingSymbol ? `@${r.enclosingSymbol}` : ''}${r.isImport ? '[imp]' : ''} ${r.preview}`),
      ];
      if (sr._truncated) lines.push(`_truncated: ${sr._truncated}`);
      return lines.join('\n');
    }

    case 'get_changed_symbols': {
      const cs = data as ChangedSymbolsOutput;
      const lines = [`git(${cs.branch}) files=${cs.totalFilesChanged}`];
      for (const f of cs.changedFiles) {
        const parts: string[] = [];
        if (f.addedSymbols.length) parts.push(`+${f.addedSymbols.join(',')}`);
        if (f.modifiedSymbols.length) parts.push(`~${f.modifiedSymbols.join(',')}`);
        if (f.removedSymbols.length) parts.push(`-${f.removedSymbols.join(',')}`);
        lines.push(`${f.status[0]!.toUpperCase()} ${f.file}: ${parts.join(' ') || '(no symbol delta)'}`);
        if (f.symbolChanges) {
          for (const sc of f.symbolChanges) {
            if (sc.change === 'modified' && sc.beforeSignature && sc.afterSignature && sc.beforeSignature !== sc.afterSignature) {
              lines.push(`  ${sc.breaking ? '[BREAKING] ' : ''}${sc.name}: ${sc.beforeSignature} => ${sc.afterSignature}`);
            }
          }
        }
      }
      return lines.join('\n');
    }

    case 'get_folded_file': {
      const ff = data as FoldedFileOutput;
      return `${ff.file} [${ff.language} ${ff.totalLines}L, ${ff.foldedLines} folded]\n${ff.content}`;
    }

    case 'get_impact_analysis': {
      const ia = data as ImpactAnalysisOutput;
      const label = ia.symbol ? `${ia.target}#${ia.symbol}` : ia.target;
      const lines = [
        `impact(${label}) blast=${ia.blastRadius} total=${ia.totalImpactedFiles}`,
        ia.directDependents.length ? `direct(${ia.directDependents.length}): ${ia.directDependents.join(', ')}` : 'direct: none',
        ia.indirectDependents.length ? `indirect(${ia.indirectDependents.length}): ${ia.indirectDependents.map(d => `${d.file}(d${d.depth})`).join(', ')}` : '',
        ia.impactedTests.length ? `tests(${ia.impactedTests.length}): ${ia.impactedTests.join(', ')}` : 'tests: none',
      ].filter(Boolean);
      return lines.join('\n');
    }

    case 'get_diff_summary': {
      const ds = data as DiffSummaryOutput;
      const lines = [ds.summaryText];
      if (ds.breakingChanges && ds.breakingChanges.length > 0) {
        lines.push('\nBreaking signature changes:');
        for (const bc of ds.breakingChanges.slice(0, 10)) {
          lines.push(` ! ${bc.file}:${bc.symbol}: ${bc.before ?? ''} => ${bc.after ?? '(removed)'}`);
        }
      }
      return lines.join('\n');
    }

    case 'get_workspaces': {
      const ws = data as WorkspacesOutput;
      if (!ws.isMonorepo) return 'monorepo: false';
      const lines = [
        `monorepo: ${ws.monorepoType} (${ws.totalPackages} packages)${ws.rootPackageName ? ` root=${ws.rootPackageName}` : ''}`,
        'packages[name|path|ver|deps]:',
        ...ws.packages.map(p => `${p.name}|${p.path}|${p.version ?? ''}|${p.dependencies?.length ?? 0}d`),
      ];
      return lines.join('\n');
    }

    case 'get_call_graph': {
      const cg = data as CallGraphOutput;
      const lines = [`call_graph ${cg.file ? `${cg.file}:` : ''}${cg.symbol} callers=${cg.totalCallers} callees=${cg.totalCallees}`];
      if (cg.callers.length > 0) {
        lines.push('callers[file:line|caller]:');
        for (const c of cg.callers) {
          const mult = c.count && c.count > 1 ? ` (x${c.count})` : '';
          lines.push(`${c.callerFile}:${c.line}|${c.callerSymbol}${mult}`);
        }
      }
      if (cg.callees.length > 0) {
        lines.push('callees[line|callee|target]:');
        for (const c of cg.callees) {
          const mult = c.count && c.count > 1 ? ` (x${c.count})` : '';
          lines.push(`L${c.line}|${c.calleeName}${mult}${c.calleeFile ? `|${c.calleeFile}` : ''}`);
        }
      }
      return lines.join('\n');
    }

    case 'get_context_pack': {
      const cp = data as ContextPackOutput;
      const lines = [
        `context_pack(${cp.target}) tokens=${cp.usedTokens}/${cp.budgetTokens} sections=${cp.sections.length}${cp.omittedCount ? ` omitted=${cp.omittedCount}` : ''}`,
      ];
      for (const sec of cp.sections) {
        lines.push(`\n### [${sec.role.toUpperCase()}] ${sec.file}${sec.symbol ? `:${sec.symbol}` : ''}${sec.line ? ` (L${sec.line})` : ''}`);
        lines.push(sec.content);
      }
      return lines.join('\n');
    }

    case 'search_patterns': {
      const sp = data as SearchPatternsOutput;
      const lines = [
        `patterns(${sp.pattern}) ${sp.matches.length}/${sp.totalMatches}${sp.nextOffset !== undefined ? ` nextOffset=${sp.nextOffset}` : ''}:`,
        ...sp.matches.map(m => `${m.file}:${m.line}|${m.match}${m.detail ? ' | ' + m.detail : ''}`),
      ];
      return lines.join('\n');
    }

    case 'get_token_metrics': {
      const tm = data as TokenMetricsOutput;
      const lines = [
        `metrics: calls=${tm.totalCalls} returned=${tm.totalReturnedTokens}tok raw_equiv=${tm.totalRawEquivalentTokens}tok saved=${tm.totalSavedTokens}tok (${tm.overallSavingsPct}%)`,
        'by_tool[tool|calls|returned|saved|pct]:',
        ...tm.byTool.map(t => `${t.tool}|${t.calls}|${t.returnedTokens}|${t.savedTokens}|${t.savingsPct}%`),
      ];
      return lines.join('\n');
    }

    case 'get_diagnostics': {
      const dg = data as DiagnosticsOutput;
      const lines = [
        `diagnostics(${dg.engine}) available=${dg.available} errors=${dg.errorCount} warnings=${dg.warningCount}${dg.note ? ` | ${dg.note}` : ''}`,
        ...dg.diagnostics.map(d => `${d.file}:${d.line}:${d.column} [${d.severity}${d.code ? ' ' + d.code : ''}] ${d.message}`),
      ];
      return lines.join('\n');
    }

    default:
      return JSON.stringify(data);
  }
}

/** Format tool result into compact or JSON string AND strictly enforce token budget */
export function formatAndBudgetResponse(
  toolName: string,
  data: any,
  format: OutputFormat,
  maxTokens: number,
  truncationKey?: string,
): { text: string; tokens: number; budgetedData?: any } {
  if (format === 'compact') {
    const raw = formatCompact(toolName, data);
    const text = enforceTextTokenBudget(raw, maxTokens);
    return { text, tokens: estimateCodeTokens(text) };
  }

  const cleaned = compactJsonPayload(toolName, data);
  const budgeted = typeof cleaned === 'object' && cleaned !== null && !Array.isArray(cleaned)
    ? enforceTokenBudget(cleaned as Record<string, unknown>, maxTokens, truncationKey)
    : cleaned;
  const text = typeof budgeted === 'string' ? enforceTextTokenBudget(budgeted, maxTokens) : JSON.stringify(budgeted);
  return { text, tokens: estimateCodeTokens(text), budgetedData: budgeted };
}
