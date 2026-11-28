#!/usr/bin/env node

import { isMainThread } from 'node:worker_threads';
import { startServer, startHttpServer, SERVER_VERSION } from './server.js';
import { runInstallerCli } from './installer/index.js';
import { CacheManager, cleanStaleCaches } from './core/cache.js';
import { resolveRoot } from './core/paths.js';
import { formatBytes } from './core/utils.js';

async function main(): Promise<void> {
  // Validate Node.js version
  const [major, minor] = process.versions.node.split('.').map(Number);
  if ((major ?? 0) < 22 || ((major ?? 0) === 22 && (minor ?? 0) < 13)) {
    console.error(
      `TokenDiet MCP requires Node.js >= 22.13.0 for built-in node:sqlite support (current: v${process.versions.node}). Please upgrade Node.js.`
    );
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const firstArg = args[0]?.toLowerCase();

  // Handle installer commands
  if (
    firstArg === 'install' ||
    firstArg === 'uninstall' ||
    firstArg === 'status' ||
    firstArg === 'setup' ||
    firstArg === 'remove' ||
    args.includes('--install')
  ) {
    try {
      await runInstallerCli(args);
      process.exit(0);
    } catch (err: any) {
      console.error('Installer failed:', err.message);
      process.exit(1);
    }
  }

  // Handle telemetry stats CLI: `tokendiet stats [root]`
  if (firstArg === 'stats') {
    try {
      const targetRoot = resolveRoot(args[1]);
      const cache = new CacheManager(targetRoot);
      const summary = cache.getMetricsSummary();
      const dbStats = cache.getStats();
      cache.close();
      process.stdout.write(
        `TokenDiet Stats (${targetRoot})\n` +
        `Indexed: ${dbStats.fileCount} files (${dbStats.totalLines} LOC, ${formatBytes(dbStats.totalBytes)})\n` +
        `Calls: ${summary.totalCalls} | Returned: ${summary.totalReturnedTokens} tok | Raw equiv: ${summary.totalRawEquivalentTokens} tok | Saved: ${summary.totalSavedTokens} tok (${summary.overallSavingsPct}%)\n`,
      );
      for (const t of summary.byTool) {
        process.stdout.write(`  - ${t.tool.padEnd(24)} ${String(t.calls).padStart(4)} calls | saved ${t.savedTokens} tok (${t.savingsPct}%)\n`);
      }
      process.exit(0);
    } catch (err: any) {
      console.error('Failed to read stats:', err.message);
      process.exit(1);
    }
  }

  // Handle cache GC CLI: `tokendiet cache clean [--days 30]`
  if (firstArg === 'cache') {
    const sub = args[1]?.toLowerCase();
    if (sub === 'clean' || sub === 'gc') {
      const daysIdx = args.indexOf('--days');
      const maxAgeDays = daysIdx >= 0 && args[daysIdx + 1] ? Number(args[daysIdx + 1]) : 30;
      const res = cleanStaleCaches(Number.isFinite(maxAgeDays) ? maxAgeDays : 30);
      process.stdout.write(
        `Cache GC complete: removed ${res.removedDbs} stale DB(s), freed ${formatBytes(res.freedBytes)}, kept ${res.keptDbs} active DB(s).\n`,
      );
      process.exit(0);
    }
    console.error('Usage: tokendiet cache clean [--days 30]');
    process.exit(1);
  }

  for (const arg of args) {
    if (arg === '--version' || arg === '-v') {
      process.stdout.write(`tokendiet v${SERVER_VERSION}\n`);
      process.exit(0);
    }
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(`TokenDiet v${SERVER_VERSION} — Token-efficient project architecture MCP server

Usage:
  tokendiet                         Start the MCP server on stdio
  tokendiet --http [--port 3847]    Start shared Streamable HTTP MCP daemon
  tokendiet stats [root]            Show cumulative token savings telemetry
  tokendiet cache clean [--days 30] Purge stale/orphaned SQLite caches
  npx tokendiet-mcp install         Install MCP server, RULE & SKILL into your tools
  npx tokendiet-mcp status          Check installation status across tools
  npx tokendiet-mcp uninstall       Uninstall TokenDiet from your tools

Installation Targets:
  --all                             Configure all detected/supported tools
  --claude                          Claude Code
  --antigravity                     Google Antigravity (IDE & CLI)
  --opencode                        OpenCode
  --cursor                          Cursor IDE
  --windsurf                        Windsurf IDE
  --vscode                          VS Code Copilot (.vscode/mcp.json)
  --codex                           OpenAI Codex CLI
  --cline                           Cline / Roo Code
  --zed                             Zed Editor

Environment Variables:
  TOKENDIET_CACHE_DIR               Cache directory (default: ~/Library/Caches/tokendiet)
  TOKENDIET_MAX_TOKENS              Max tokens per response (default: 3000)
  TOKENDIET_MAX_FILES               Max files to index (default: 20000)
  TOKENDIET_FORMAT                  Output format: compact (default) | json
  TOKENDIET_PROFILE                 Tool profile: minimal | standard | full (default)
  TOKENDIET_DISABLE_TREE_SITTER     Set to '1' for regex-only parsing
  TOKENDIET_ENABLE_LSP              Set to '0' to disable compiler/LSP diagnostics
`);
      process.exit(0);
    }
  }

  // Streamable HTTP daemon mode
  if (args.includes('--http')) {
    const portIdx = args.indexOf('--port');
    const hostIdx = args.indexOf('--host');
    const port = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : 3847;
    const host = hostIdx >= 0 && args[hostIdx + 1] ? args[hostIdx + 1]! : '127.0.0.1';
    try {
      await startHttpServer(port, host);
    } catch (error) {
      console.error('Failed to start TokenDiet HTTP server:', error);
      process.exit(1);
    }
    return;
  }

  try {
    await startServer();
  } catch (error) {
    console.error('Failed to start TokenDiet:', error);
    process.exit(1);
  }
}

if (isMainThread) {
  main();
}
