import type { CacheManager } from '../core/cache.js';
import type { TokenMetricsOutput } from '../types/index.js';

/** Retrieve aggregated token savings telemetry recorded for this project */
export async function getTokenMetrics(cache: CacheManager): Promise<TokenMetricsOutput> {
  if (cache && typeof (cache as any).getMetricsSummary === 'function') {
    return cache.getMetricsSummary();
  }
  return {
    totalCalls: 0,
    totalReturnedTokens: 0,
    totalRawEquivalentTokens: 0,
    totalSavedTokens: 0,
    overallSavingsPct: 0,
    byTool: [],
  };
}
