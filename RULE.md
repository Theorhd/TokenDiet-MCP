---
name: tokendiet-mcp
description: Token-efficient codebase exploration via TokenDiet MCP. Prefer TokenDiet over reading full files.
---

# TokenDiet Rule (Compact)

Use `tokendiet` MCP tools instead of reading whole source files or running raw `grep` / `git diff`:
- **Onboard / layout**: `get_global_project` (or `get_directory_tree` with `path`, `get_workspaces`)
- **Find code**: `search_symbols` (FTS5/CamelCase/glob) · `search_patterns` (`todos`, `env_vars`, `implements`, `routes`)
- **Inspect file/types**: `get_file_overview` · `get_files_overview` (batch) · `get_folded_file` · `get_type_definitions`
- **Read logic**: `get_symbol_body` · `get_symbol_bodies` (batch) · `get_context_pack` (body + types + callees + callers + tests in 1 call)
- **Trace & impact**: `get_call_graph` · `get_symbol_references` · `get_impact_analysis` · `get_module_graph`
- **Git / audit / quality**: `get_diff_summary` · `get_changed_symbols` · `find_dead_code` · `get_diagnostics` · `get_token_metrics`

All tools return compact output by default (`format: "json"` optional) and auto-sync the SQLite AST cache. Read full files only for multi-line edits.
