import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { InstallOptions, InstallResult, InstallTarget, TargetAdapter, TargetStatus } from '../types.js';
import { getMcpServerConfig } from '../utils/command.js';
import { mergeJsonFile, removeJsonKey } from '../utils/json-merge.js';
import { getRuleContent } from '../embedded-skill.js';

/** Base JSON MCP adapter for editors storing `mcpServers.tokendiet` */
abstract class JsonMcpAdapter implements TargetAdapter {
  abstract readonly name: InstallTarget;
  abstract readonly displayName: string;
  protected readonly serverContainerKey: string = 'mcpServers';

  protected abstract getDetectDir(options: InstallOptions): string;
  protected abstract getConfigPath(options: InstallOptions): string;
  protected getRulePath(_options: InstallOptions): string | null {
    return null;
  }

  protected formatServerEntry(options: InstallOptions): Record<string, unknown> {
    return getMcpServerConfig(options) as unknown as Record<string, unknown>;
  }

  async isDetected(options: InstallOptions): Promise<boolean> {
    try {
      await fs.access(this.getDetectDir(options));
      return true;
    } catch {
      return false;
    }
  }

  async install(options: InstallOptions): Promise<InstallResult> {
    const configPath = this.getConfigPath(options);
    const rulePath = this.getRulePath(options);
    const filesUpdated: string[] = [];

    try {
      const entry = this.formatServerEntry(options);
      await mergeJsonFile(
        configPath,
        (current) => ({
          ...current,
          [this.serverContainerKey]: {
            ...(current[this.serverContainerKey] || {}),
            tokendiet: entry,
          },
        }),
        { backup: options.backup ?? true },
      );
      filesUpdated.push(configPath);

      if (rulePath) {
        const ruleContent = options.ruleContent || getRuleContent();
        await fs.mkdir(path.dirname(rulePath), { recursive: true });
        await fs.writeFile(rulePath, ruleContent, 'utf-8');
        filesUpdated.push(rulePath);
      }

      return {
        target: this.name,
        displayName: this.displayName,
        success: true,
        message: `Successfully installed TokenDiet MCP into ${this.displayName}`,
        filesUpdated,
      };
    } catch (err: any) {
      return {
        target: this.name,
        displayName: this.displayName,
        success: false,
        message: `Failed to install into ${this.displayName}: ${err.message}`,
        filesUpdated,
        error: err.message,
      };
    }
  }

  async uninstall(options: InstallOptions): Promise<InstallResult> {
    const configPath = this.getConfigPath(options);
    const rulePath = this.getRulePath(options);
    const filesUpdated: string[] = [];

    try {
      await removeJsonKey(configPath, (current) => {
        if (current[this.serverContainerKey]) {
          delete current[this.serverContainerKey].tokendiet;
        }
      });
      filesUpdated.push(configPath);

      if (rulePath) {
        try {
          await fs.rm(rulePath, { force: true });
          filesUpdated.push(rulePath);
        } catch {}
      }

      return {
        target: this.name,
        displayName: this.displayName,
        success: true,
        message: `Successfully uninstalled TokenDiet from ${this.displayName}`,
        filesUpdated,
      };
    } catch (err: any) {
      return {
        target: this.name,
        displayName: this.displayName,
        success: false,
        message: `Failed to uninstall from ${this.displayName}: ${err.message}`,
        filesUpdated,
        error: err.message,
      };
    }
  }

  async getStatus(options: InstallOptions): Promise<TargetStatus> {
    const detected = await this.isDetected(options);
    const configPath = this.getConfigPath(options);
    const rulePath = this.getRulePath(options);

    let mcpConfigured = false;
    try {
      const raw = await fs.readFile(configPath, 'utf-8');
      const json = JSON.parse(raw);
      mcpConfigured = !!json?.[this.serverContainerKey]?.tokendiet;
    } catch {}

    let skillInstalled = false;
    if (rulePath) {
      try {
        await fs.access(rulePath);
        skillInstalled = true;
      } catch {}
    }

    return {
      target: this.name,
      displayName: this.displayName,
      detected,
      mcpConfigured,
      skillInstalled,
      details: mcpConfigured ? 'MCP configured' : 'Not configured',
    };
  }
}

export class CursorAdapter extends JsonMcpAdapter {
  readonly name: InstallTarget = 'cursor';
  readonly displayName = 'Cursor IDE';

  protected getDetectDir(options: InstallOptions): string {
    return path.join(options.homeDir || os.homedir(), '.cursor');
  }
  protected getConfigPath(options: InstallOptions): string {
    return path.join(options.homeDir || os.homedir(), '.cursor', 'mcp.json');
  }
  protected getRulePath(options: InstallOptions): string {
    return path.join(options.homeDir || os.homedir(), '.cursor', 'rules', 'tokendiet.mdc');
  }
}

export class WindsurfAdapter extends JsonMcpAdapter {
  readonly name: InstallTarget = 'windsurf';
  readonly displayName = 'Windsurf IDE';

  protected getDetectDir(options: InstallOptions): string {
    return path.join(options.homeDir || os.homedir(), '.codeium', 'windsurf');
  }
  protected getConfigPath(options: InstallOptions): string {
    return path.join(options.homeDir || os.homedir(), '.codeium', 'windsurf', 'mcp_config.json');
  }
}

export class VsCodeAdapter extends JsonMcpAdapter {
  readonly name: InstallTarget = 'vscode';
  readonly displayName = 'VS Code Copilot';
  protected override readonly serverContainerKey = 'servers';

  protected getDetectDir(options: InstallOptions): string {
    return path.join(options.cwd || process.cwd(), '.vscode');
  }
  protected getConfigPath(options: InstallOptions): string {
    return path.join(options.cwd || process.cwd(), '.vscode', 'mcp.json');
  }
  protected override formatServerEntry(options: InstallOptions): Record<string, unknown> {
    return { type: 'stdio', ...getMcpServerConfig(options) };
  }
}

export class ClineAdapter extends JsonMcpAdapter {
  readonly name: InstallTarget = 'cline';
  readonly displayName = 'Cline / Roo Code';

  protected getDetectDir(options: InstallOptions): string {
    return path.join(options.homeDir || os.homedir(), '.cline');
  }
  protected getConfigPath(options: InstallOptions): string {
    return path.join(options.homeDir || os.homedir(), '.cline', 'mcp_settings.json');
  }
}

export class ZedAdapter extends JsonMcpAdapter {
  readonly name: InstallTarget = 'zed';
  readonly displayName = 'Zed Editor';
  protected override readonly serverContainerKey = 'context_servers';

  protected getDetectDir(options: InstallOptions): string {
    return path.join(options.homeDir || os.homedir(), '.config', 'zed');
  }
  protected getConfigPath(options: InstallOptions): string {
    return path.join(options.homeDir || os.homedir(), '.config', 'zed', 'settings.json');
  }
  protected override formatServerEntry(options: InstallOptions): Record<string, unknown> {
    const cfg = getMcpServerConfig(options);
    return { command: { path: cfg.command, args: cfg.args } };
  }
}

/** OpenAI Codex CLI TOML adapter (`~/.codex/config.toml`) */
export class CodexAdapter implements TargetAdapter {
  readonly name: InstallTarget = 'codex';
  readonly displayName = 'OpenAI Codex CLI';

  private getPaths(options: InstallOptions) {
    const home = options.homeDir || os.homedir();
    return {
      codexDir: path.join(home, '.codex'),
      configToml: path.join(home, '.codex', 'config.toml'),
    };
  }

  async isDetected(options: InstallOptions): Promise<boolean> {
    try {
      await fs.access(this.getPaths(options).codexDir);
      return true;
    } catch {
      return false;
    }
  }

  async install(options: InstallOptions): Promise<InstallResult> {
    const paths = this.getPaths(options);
    const filesUpdated: string[] = [];
    try {
      const cfg = getMcpServerConfig(options);
      await fs.mkdir(paths.codexDir, { recursive: true });
      let content = '';
      try {
        content = await fs.readFile(paths.configToml, 'utf-8');
        if (options.backup ?? true) {
          await fs.writeFile(`${paths.configToml}.bak`, content, 'utf-8');
        }
      } catch {}

      const blockStart = '# TOKENDIET_START';
      const blockEnd = '# TOKENDIET_END';
      const argsToml = cfg.args.map(a => JSON.stringify(a)).join(', ');
      const block = `${blockStart}\n[mcp_servers.tokendiet]\ncommand = ${JSON.stringify(cfg.command)}\nargs = [${argsToml}]\n${blockEnd}`;

      if (content.includes(blockStart)) {
        content = content.replace(new RegExp(`${blockStart}[\\s\\S]*?${blockEnd}`, 'g'), block);
      } else {
        content = content.trim() ? `${content.trim()}\n\n${block}\n` : `${block}\n`;
      }

      await fs.writeFile(paths.configToml, content, 'utf-8');
      filesUpdated.push(paths.configToml);

      return {
        target: this.name,
        displayName: this.displayName,
        success: true,
        message: 'Successfully installed TokenDiet MCP into Codex CLI',
        filesUpdated,
      };
    } catch (err: any) {
      return {
        target: this.name,
        displayName: this.displayName,
        success: false,
        message: `Failed to install into Codex CLI: ${err.message}`,
        filesUpdated,
        error: err.message,
      };
    }
  }

  async uninstall(options: InstallOptions): Promise<InstallResult> {
    const paths = this.getPaths(options);
    const filesUpdated: string[] = [];
    try {
      const content = await fs.readFile(paths.configToml, 'utf-8');
      const cleaned = content.replace(/\n*# TOKENDIET_START[\s\S]*?# TOKENDIET_END\n*/g, '\n').trim();
      await fs.writeFile(paths.configToml, cleaned ? `${cleaned}\n` : '', 'utf-8');
      filesUpdated.push(paths.configToml);
    } catch {}
    return {
      target: this.name,
      displayName: this.displayName,
      success: true,
      message: 'Successfully uninstalled TokenDiet from Codex CLI',
      filesUpdated,
    };
  }

  async getStatus(options: InstallOptions): Promise<TargetStatus> {
    const detected = await this.isDetected(options);
    let mcpConfigured = false;
    try {
      const content = await fs.readFile(this.getPaths(options).configToml, 'utf-8');
      mcpConfigured = content.includes('[mcp_servers.tokendiet]');
    } catch {}
    return {
      target: this.name,
      displayName: this.displayName,
      detected,
      mcpConfigured,
      skillInstalled: false,
      details: mcpConfigured ? 'MCP configured' : 'Not configured',
    };
  }
}
