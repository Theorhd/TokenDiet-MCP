import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { InstallOptions, InstallResult, TargetAdapter, TargetStatus } from '../types.js';
import { getMcpServerConfig } from '../utils/command.js';
import { mergeJsonFile, removeJsonKey } from '../utils/json-merge.js';
import { getSkillContent, getRuleContent } from '../embedded-skill.js';
import { ALL_TOOL_NAMES } from '../../core/manifest.js';

export class AntigravityAdapter implements TargetAdapter {
  readonly name = 'antigravity';
  readonly displayName = 'Google Antigravity (IDE & CLI)';

  private getPaths(options: InstallOptions) {
    const home = options.homeDir || os.homedir();
    return {
      geminiDir: path.join(home, '.gemini'),
      mcpConfig: path.join(home, '.gemini', 'config', 'mcp_config.json'),
      settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      skillDir: path.join(home, '.gemini', 'config', 'skills', 'tokendiet-mcp'),
      skillFile: path.join(home, '.gemini', 'config', 'skills', 'tokendiet-mcp', 'SKILL.md'),
      ruleFile: path.join(home, '.gemini', 'config', 'rules', 'tokendiet-mcp.md'),
      mcpCacheDirs: [
        path.join(home, '.gemini', 'antigravity-ide', 'mcp', 'tokendiet'),
        path.join(home, '.gemini', 'antigravity-cli', 'mcp', 'tokendiet'),
        path.join(home, '.gemini', 'antigravity', 'mcp', 'tokendiet'),
      ],
    };
  }

  async isDetected(options: InstallOptions): Promise<boolean> {
    const paths = this.getPaths(options);
    try {
      await fs.access(paths.geminiDir);
      return true;
    } catch {
      return false;
    }
  }

  async install(options: InstallOptions): Promise<InstallResult> {
    const paths = this.getPaths(options);
    const filesUpdated: string[] = [];

    try {
      const serverConfig = getMcpServerConfig(options);
      const skillContent = options.skillContent || getSkillContent();
      const ruleContent = options.ruleContent || getRuleContent();

      // 1. Update mcp_config.json
      await mergeJsonFile(
        paths.mcpConfig,
        (current) => ({
          ...current,
          mcpServers: {
            ...(current.mcpServers || {}),
            tokendiet: serverConfig,
          },
        }),
        { backup: options.backup ?? true }
      );
      filesUpdated.push(paths.mcpConfig);

      // 2. Auto-grant permissions for ALL_TOOL_NAMES (single source of truth — zero drift!)
      const allowPermissions = ALL_TOOL_NAMES.map((t) => `mcp(tokendiet/${t})`);
      await mergeJsonFile(
        paths.settings,
        (current) => {
          const existingAllow: string[] = current?.permissions?.allow || [];
          const mergedAllow = Array.from(new Set([...existingAllow, ...allowPermissions]));
          return {
            ...current,
            permissions: {
              ...(current.permissions || {}),
              allow: mergedAllow,
            },
          };
        },
        { backup: options.backup ?? true }
      );
      filesUpdated.push(paths.settings);

      // 3. Write full SKILL.md (loaded on-demand)
      await fs.mkdir(paths.skillDir, { recursive: true });
      await fs.writeFile(paths.skillFile, skillContent, 'utf-8');
      filesUpdated.push(paths.skillFile);

      // 4. Write ultra-compact RULE.md (~250 tokens) to always-loaded rules file!
      await fs.mkdir(path.dirname(paths.ruleFile), { recursive: true });
      await fs.writeFile(paths.ruleFile, ruleContent, 'utf-8');
      filesUpdated.push(paths.ruleFile);

      // 5. Clear stale tool cache so Antigravity picks up all tools immediately
      for (const cacheDir of paths.mcpCacheDirs) {
        try {
          await fs.rm(cacheDir, { recursive: true, force: true });
        } catch {}
      }

      return {
        target: this.name,
        displayName: this.displayName,
        success: true,
        message: 'Successfully installed TokenDiet MCP, compact rule, and skill into Antigravity',
        filesUpdated,
      };
    } catch (err: any) {
      return {
        target: this.name,
        displayName: this.displayName,
        success: false,
        message: `Failed to install into Antigravity: ${err.message}`,
        filesUpdated,
        error: err.message,
      };
    }
  }

  async uninstall(options: InstallOptions): Promise<InstallResult> {
    const paths = this.getPaths(options);
    const filesUpdated: string[] = [];

    try {
      await removeJsonKey(paths.mcpConfig, (current) => {
        if (current.mcpServers) {
          delete current.mcpServers.tokendiet;
        }
      });
      filesUpdated.push(paths.mcpConfig);

      await removeJsonKey(paths.settings, (current) => {
        if (Array.isArray(current?.permissions?.allow)) {
          current.permissions.allow = current.permissions.allow.filter(
            (p: string) => !p.startsWith('mcp(tokendiet/')
          );
        }
      });
      filesUpdated.push(paths.settings);

      try {
        await fs.rm(paths.skillDir, { recursive: true, force: true });
        filesUpdated.push(paths.skillDir);
      } catch {}

      try {
        await fs.rm(paths.ruleFile, { force: true });
        filesUpdated.push(paths.ruleFile);
      } catch {}

      for (const cacheDir of paths.mcpCacheDirs) {
        try {
          await fs.rm(cacheDir, { recursive: true, force: true });
          filesUpdated.push(cacheDir);
        } catch {}
      }

      return {
        target: this.name,
        displayName: this.displayName,
        success: true,
        message: 'Successfully uninstalled TokenDiet from Antigravity',
        filesUpdated,
      };
    } catch (err: any) {
      return {
        target: this.name,
        displayName: this.displayName,
        success: false,
        message: `Failed to uninstall from Antigravity: ${err.message}`,
        filesUpdated,
        error: err.message,
      };
    }
  }

  async getStatus(options: InstallOptions): Promise<TargetStatus> {
    const paths = this.getPaths(options);
    const detected = await this.isDetected(options);

    let mcpConfigured = false;
    try {
      const raw = await fs.readFile(paths.mcpConfig, 'utf-8');
      const json = JSON.parse(raw);
      mcpConfigured = !!json?.mcpServers?.tokendiet;
    } catch {}

    let skillInstalled = false;
    try {
      await fs.access(paths.skillFile);
      skillInstalled = true;
    } catch {}

    return {
      target: this.name,
      displayName: this.displayName,
      detected,
      mcpConfigured,
      skillInstalled,
      details: mcpConfigured && skillInstalled ? 'Installed & Configured' : 'Not fully configured',
    };
  }
}
