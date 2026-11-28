import { resolveRoot } from '../core/paths.js';
import { getChangedSymbols } from './changed-symbols.js';
import { buildReverseDependencyGraph, computeImpactFromGraph } from './impact-analysis.js';
import type { CacheManager } from '../core/cache.js';
import type { DiffSummaryOutput } from '../types/index.js';

export type { DiffSummaryOutput };

export interface DiffSummaryOptions {
  base?: string;
  stagedOnly?: boolean;
}

export async function getDiffSummary(
  root: string | undefined,
  cache: CacheManager,
  options: DiffSummaryOptions = {},
): Promise<DiffSummaryOutput> {
  const projectRoot = resolveRoot(root);
  const changed = await getChangedSymbols(projectRoot, cache, options);

  let totalAddedSymbols = 0;
  let totalModifiedSymbols = 0;
  let totalRemovedSymbols = 0;
  const criticalChanges: DiffSummaryOutput['criticalChanges'] = [];
  const breakingChanges: NonNullable<DiffSummaryOutput['breakingChanges']> = [];

  // Build reverse dependency graph ONCE for the whole diff — O(E + M) instead of O(M * E)!
  const filesNeedingImpact = changed.changedFiles.filter(f => f.status !== 'added' && f.status !== 'untracked');
  const reverseGraph = filesNeedingImpact.length > 0
    ? await buildReverseDependencyGraph(projectRoot, cache)
    : null;

  for (const file of changed.changedFiles) {
    totalAddedSymbols += file.addedSymbols.length;
    totalModifiedSymbols += file.modifiedSymbols.length;
    totalRemovedSymbols += file.removedSymbols.length;

    if (file.symbolChanges) {
      for (const sc of file.symbolChanges) {
        if (sc.breaking) {
          breakingChanges.push({
            file: file.file,
            symbol: sc.name,
            before: sc.beforeSignature,
            after: sc.afterSignature,
          });
        }
      }
    }

    if (reverseGraph && file.status !== 'added' && file.status !== 'untracked') {
      try {
        const impact = computeImpactFromGraph(file.file, reverseGraph, 3);
        if (impact.totalImpactedFiles > 0) {
          criticalChanges.push({
            file: file.file,
            impactedFiles: impact.totalImpactedFiles,
            impactedTests: impact.impactedTests,
            blastRadius: impact.blastRadius,
          });
        }
      } catch {
        // Skip impact on failure
      }
    }
  }

  criticalChanges.sort((a, b) => b.impactedFiles - a.impactedFiles);

  const lines: string[] = [
    `Git Branch: ${changed.branch}`,
    `Files Changed: ${changed.totalFilesChanged}`,
    `Symbols: +${totalAddedSymbols} added, ~${totalModifiedSymbols} modified, -${totalRemovedSymbols} removed`,
  ];

  if (breakingChanges.length > 0) {
    lines.push(`Breaking Changes: ${breakingChanges.length}`);
  }

  if (criticalChanges.length > 0) {
    lines.push('\nTop Impacted Components:');
    for (const c of criticalChanges.slice(0, 5)) {
      lines.push(` - ${c.file}: ${c.impactedFiles} dependents (${c.blastRadius} blast radius, ${c.impactedTests.length} tests)`);
    }
  }

  return {
    branch: changed.branch,
    filesChanged: changed.totalFilesChanged,
    totalAddedSymbols,
    totalModifiedSymbols,
    totalRemovedSymbols,
    breakingChanges: breakingChanges.length > 0 ? breakingChanges : undefined,
    criticalChanges,
    summaryText: lines.join('\n'),
  };
}
