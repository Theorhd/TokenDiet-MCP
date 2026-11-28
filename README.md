# TokenDiet MCP

**Token-efficient codebase exploration for AI agents.** Save **70–95% of tokens** when an AI agent needs to understand, navigate, trace, or review a codebase.

Instead of reading whole source files or dumping verbose JSON, TokenDiet exposes **26 AST + SQLite MCP tools** with compact TOON/tabular output by default, strict token budgets, automatic incremental cache sync, and lazy-loaded Web-Tree-Sitter grammars.

---

## ⚡ Automated 1-Click Installation (Zero-Clone)

```bash
# Interactive setup
npx -y tokendiet-mcp install

# Install into all detected AI tools automatically
npx -y tokendiet-mcp install --all

# Target specific tools
npx -y tokendiet-mcp install --claude --antigravity --opencode
npx -y tokendiet-mcp install --cursor --windsurf --vscode --codex --cline --zed

# Check installation status or uninstall cleanly
npx -y tokendiet-mcp status
npx -y tokendiet-mcp uninstall --all
```

**Requires Node.js >= 22.13** (for built-in `node:sqlite`).

---

## 🎯 Supported Environments

| Tool | MCP Config | Rule / Skill Strategy |
| :--- | :--- | :--- |
| **Claude Code** | `~/.claude/.mcp.json` & `~/.claude.json` | Compact `RULE.md` (~250 tok) in `CLAUDE.md` + full `SKILL.md` on-demand |
| **Google Antigravity** *(IDE & CLI)* | `~/.gemini/config/mcp_config.json` + auto-permissions | Compact `RULE.md` in `rules/` + full `SKILL.md` in `skills/` |
| **OpenCode** | `~/.config/opencode/config.json` | Compact `RULE.md` in `rules/tokendiet.md` |
| **Cursor IDE** | `~/.cursor/mcp.json` | Compact `RULE.md` in `~/.cursor/rules/tokendiet.mdc` |
| **Windsurf IDE** | `~/.codeium/windsurf/mcp_config.json` | MCP configured |
| **VS Code Copilot** | `.vscode/mcp.json` (`servers`) | MCP configured |
| **OpenAI Codex CLI** | `~/.codex/config.toml` | `[mcp_servers.tokendiet]` |
| **Cline / Roo Code** | `~/.cline/mcp_settings.json` | MCP configured |
| **Zed Editor** | `~/.config/zed/settings.json` (`context_servers`) | MCP configured |

---

## 🛠️ Tools (26 Total — Configurable via `TOKENDIET_PROFILE`)

| Category | Tools |
| :--- | :--- |
| **Project Discovery** | `get_global_project`, `get_project_summary`, `get_directory_tree` (supports `path`), `get_config_digest`, `get_entry_points`, `get_architecture_notes`, `get_workspaces` |
| **Surgical Inspection & Batch** | `get_file_overview`, `get_files_overview` (glob/batch), `get_folded_file`, `get_symbol_body` (`Class.method`, `lineNumbers`), `get_symbol_bodies` (batch up to 15), `get_type_definitions`, `get_context_pack` (budget-aware smart bundle) |
| **Search & Tracing** | `search_symbols` (FTS5/CamelCase/glob + pagination), `search_patterns` (`todos`, `env_vars`, `implements`, `routes`, `exports_by_kind`), `get_call_graph` (AST callers/callees), `get_symbol_references` (cache-accelerated + enclosing caller), `get_module_graph` (Tarjan SCC cycles), `get_impact_analysis` |
| **Git, Quality & Ops** | `get_changed_symbols` (before/after signatures + breaking flags), `get_diff_summary`, `find_dead_code`, `get_diagnostics` (`tsc`, `cargo`, `go vet`, `pyright`, `ruff`), `get_token_metrics`, `refresh_index` |

TokenDiet also exposes **MCP Resources** (`tokendiet://project/summary`, `tokendiet://project/graph`, `tokendiet://file/{+path}/overview`, `tokendiet://file/{+path}/folded`), **MCP Prompts** (`onboard`, `pr-review`, `dead-code-audit`), and `readOnlyHint: true` annotations for frictionless auto-approval.

---

## 🚀 CLI & Shared HTTP Daemon

```bash
# Default stdio MCP server
tokendiet

# Shared Streamable HTTP daemon (share 1 warm SQLite + WASM pool across subagents/IDE windows)
tokendiet --http --port 3847

# View cumulative token savings telemetry
tokendiet stats

# Purge stale or orphaned project cache DBs (>30 days or deleted directories)
tokendiet cache clean --days 30
```

---

## ⚙️ Configuration

| Variable | Default | Description |
| :--- | :--- | :--- |
| `TOKENDIET_FORMAT` | `compact` | Output encoding: `compact` (TOON/tabular, -37% to -68% vs JSON) or `json` |
| `TOKENDIET_PROFILE` | `full` | Exposed tool surface: `minimal` (9 tools), `standard` (16 tools), or `full` (26 tools) |
| `TOKENDIET_MAX_TOKENS` | `3000` | Strict per-response token budget |
| `TOKENDIET_MAX_FILES` | `20000` | Maximum indexed files |
| `TOKENDIET_CACHE_DIR` | `~/Library/Caches/tokendiet` | SQLite WAL cache directory |
| `TOKENDIET_DISABLE_TREE_SITTER` | `0` | Set to `1` for regex-only parsing |
| `TOKENDIET_ENABLE_LSP` | `1` | Set to `0` to disable `get_diagnostics` |
| `TOKENDIET_STRUCTURED_OUTPUT` | `0` | Set to `1` to also attach `structuredContent` alongside `content` |

---

## Development

```bash
npm install
npm run build      # Generates embedded SKILL/RULE + tsup bundle + WASMs
npm test           # Runs full Vitest suite
```

## License

MIT — [Theorhd](https://github.com/Theorhd)
