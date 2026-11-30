import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type {
  InstallOptions,
  InstallResult,
  InstallTarget,
  TargetAdapter,
  TargetStatus,
} from './types.js';
import { AntigravityAdapter } from './adapters/antigravity.js';
import { ClaudeAdapter } from './adapters/claude.js';
import { OpenCodeAdapter } from './adapters/opencode.js';
import {
  CursorAdapter,
  WindsurfAdapter,
  VsCodeAdapter,
  CodexAdapter,
  ClineAdapter,
  ZedAdapter,
} from './adapters/extra-adapters.js';

export * from './types.js';

const CORE_TARGETS: InstallTarget[] = ['claude', 'antigravity', 'opencode'];

export function getAdapters(): TargetAdapter[] {
  return [
    new ClaudeAdapter(),
    new AntigravityAdapter(),
    new OpenCodeAdapter(),
    new CursorAdapter(),
    new WindsurfAdapter(),
    new VsCodeAdapter(),
    new CodexAdapter(),
    new ClineAdapter(),
    new ZedAdapter(),
  ];
}

export async function runInstall(options: InstallOptions = {}): Promise<InstallResult[]> {
  const adapters = getAdapters();
  const results: InstallResult[] = [];

  let targetsToInstall = options.targets;

  if (!targetsToInstall || targetsToInstall.length === 0) {
    const detectedTargets: InstallTarget[] = [];
    for (const adapter of adapters) {
      if (await adapter.isDetected(options)) {
        detectedTargets.push(adapter.name);
      }
    }
    targetsToInstall = detectedTargets.length > 0 ? detectedTargets : CORE_TARGETS;
  }

  for (const adapter of adapters) {
    if (targetsToInstall.includes(adapter.name)) {
      const res = await adapter.install(options);
      results.push(res);
    }
  }

  return results;
}

export async function runUninstall(options: InstallOptions = {}): Promise<InstallResult[]> {
  const adapters = getAdapters();
  const results: InstallResult[] = [];
  const targets = options.targets || adapters.map((a) => a.name);

  for (const adapter of adapters) {
    if (targets.includes(adapter.name)) {
      const res = await adapter.uninstall(options);
      results.push(res);
    }
  }

  return results;
}

export async function getOverallStatus(options: InstallOptions = {}): Promise<TargetStatus[]> {
  const adapters = getAdapters();
  const statuses: TargetStatus[] = [];

  for (const adapter of adapters) {
    const status = await adapter.getStatus(options);
    statuses.push(status);
  }

  return statuses;
}

export async function runInstallerCli(
  args: string[],
  overrideOptions: Partial<InstallOptions> = {}
): Promise<void> {
  const command = args[0] || 'install';

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  const flags = new Set(args.slice(1));
  const options: InstallOptions = {
    backup: !flags.has('--no-backup'),
    silent: flags.has('--silent'),
    ...overrideOptions,
  };

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '--version-tag' || arg === '--package-version') && args[i + 1]) {
      options.packageVersion = args[i + 1];
      i++;
    } else if (arg.startsWith('--version-tag=')) {
      options.packageVersion = arg.split('=')[1];
    } else if (arg.startsWith('--package-version=')) {
      options.packageVersion = arg.split('=')[1];
    }
  }

  if (flags.has('--local')) {
    options.mode = 'local';
  } else if (flags.has('--github')) {
    options.mode = 'github';
  } else if (!options.mode) {
    options.mode = 'npm';
  }

  const specifiedTargets: InstallTarget[] = [];
  if (flags.has('--claude')) specifiedTargets.push('claude');
  if (flags.has('--antigravity') || flags.has('--gemini')) specifiedTargets.push('antigravity');
  if (flags.has('--opencode')) specifiedTargets.push('opencode');
  if (flags.has('--cursor')) specifiedTargets.push('cursor');
  if (flags.has('--windsurf')) specifiedTargets.push('windsurf');
  if (flags.has('--vscode')) specifiedTargets.push('vscode');
  if (flags.has('--codex')) specifiedTargets.push('codex');
  if (flags.has('--cline')) specifiedTargets.push('cline');
  if (flags.has('--zed')) specifiedTargets.push('zed');

  if (flags.has('--all')) {
    // Configure all core targets + any additionally detected extra clients
    const adapters = getAdapters();
    const allTargets = new Set<InstallTarget>(CORE_TARGETS);
    for (const adapter of adapters) {
      if (await adapter.isDetected(options)) {
        allTargets.add(adapter.name);
      }
    }
    options.targets = Array.from(allTargets);
  } else if (specifiedTargets.length > 0) {
    options.targets = specifiedTargets;
  }

  if (command === 'status') {
    if (!options.silent) {
      console.log('\n🔍 Checking TokenDiet installation status...\n');
    }
    const statuses = await getOverallStatus(options);
    if (!options.silent) {
      for (const st of statuses) {
        const icon = st.mcpConfigured ? '✅' : st.detected ? '⚠️ ' : '⚪';
        console.log(
          `${icon} ${st.displayName.padEnd(32)} Detected: ${st.detected ? 'Yes' : 'No '} | MCP: ${
            st.mcpConfigured ? 'Configured' : 'Not configured'
          } | Skill/Rule: ${st.skillInstalled ? 'Installed' : 'No'}`
        );
      }
      console.log('');
    }
    return;
  }

  if (command === 'uninstall' || command === 'remove') {
    if (!options.silent) {
      console.log('\n🗑️  Uninstalling TokenDiet MCP & Skills...\n');
    }
    const results = await runUninstall(options);
    if (!options.silent) {
      for (const res of results) {
        if (res.success) {
          console.log(`✅ [${res.displayName}] ${res.message}`);
        } else {
          console.error(`❌ [${res.displayName}] ${res.message}`);
        }
      }
      console.log('\nDone!\n');
    }
    return;
  }

  if (command === 'install' || command === 'setup' || command === '--install') {
    if (!options.targets && process.stdin.isTTY && !options.silent) {
      const selected = await promptInteractiveSelection();
      if (selected.length === 0) {
        console.log('Installation cancelled.');
        return;
      }
      options.targets = selected;
    }

    if (!options.silent) {
      console.log(`\n🚀 Installing TokenDiet (Mode: ${options.mode || 'npm'})...\n`);
    }
    const results = await runInstall(options);

    let allSuccess = true;
    for (const res of results) {
      if (res.success) {
        if (!options.silent) {
          console.log(`✅ [${res.displayName}] ${res.message}`);
          if (res.filesUpdated.length > 0) {
            for (const f of res.filesUpdated) {
              console.log(`   └─ Updated: ${f}`);
            }
          }
        }
      } else {
        allSuccess = false;
        if (!options.silent) {
          console.error(`❌ [${res.displayName}] ${res.message}`);
        }
      }
    }

    if (allSuccess && !options.silent) {
      console.log('\n✨ Installation completed successfully!');
      console.log('💡 Restart your AI assistant / IDE to start exploring code with 70-95% token savings.\n');
    } else if (!allSuccess) {
      process.exitCode = 1;
    }
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

async function promptInteractiveSelection(): Promise<InstallTarget[]> {
  const rl = readline.createInterface({ input, output });
  console.log('Select target environments to configure:');
  console.log('  1) All detected tools (Claude, Antigravity, OpenCode, Cursor, Windsurf, Codex, Cline, Zed) [Default]');
  console.log('  2) Claude Code only');
  console.log('  3) Antigravity (Google IDE & CLI) only');
  console.log('  4) OpenCode only');
  console.log('  5) Cursor IDE only');
  console.log('  6) Windsurf IDE only');
  console.log('  7) OpenAI Codex CLI only');

  const answer = (await rl.question('\nChoice [1-7]: ')).trim();
  rl.close();

  switch (answer) {
    case '2': return ['claude'];
    case '3': return ['antigravity'];
    case '4': return ['opencode'];
    case '5': return ['cursor'];
    case '6': return ['windsurf'];
    case '7': return ['codex'];
    case '1':
    case '':
    default:
      return CORE_TARGETS;
  }
}

function printHelp(): void {
  console.log(`
TokenDiet Automated Installer

Usage:
  npx tokendiet-mcp install [options]      Install TokenDiet MCP, compact RULE & SKILL
  npx tokendiet-mcp uninstall [options]    Uninstall TokenDiet MCP & Skills
  npx tokendiet-mcp status                 Check installation status

Targets:
  --all                     Configure core targets + all detected IDEs/CLIs
  --claude                  Configure Claude Code
  --antigravity             Configure Antigravity IDE & CLI
  --opencode                Configure OpenCode
  --cursor                  Configure Cursor IDE
  --windsurf                Configure Windsurf IDE
  --vscode                  Configure VS Code Copilot (.vscode/mcp.json)
  --codex                   Configure OpenAI Codex CLI
  --cline                   Configure Cline / Roo Code
  --zed                     Configure Zed Editor

Installation Modes:
  --npm                     Use published npm package (npx -y tokendiet-mcp@latest) [Default]
  --version-tag <tag>       Specify custom version (e.g. 0.6.1, latest)
  --github                  Use GitHub repository directly
  --local                   Use local build path (node /path/to/dist/index.js)

Options:
  --no-backup               Skip creating .bak backup files
  --silent                  Suppress output logs
  --help, -h                Show this help message
`);
}
