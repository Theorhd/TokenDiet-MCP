---
name: tokendiet-mcp
description: Explore a codebase architecture without reading every file. Use when you need to understand a project's structure, find symbols, trace dependencies, inspect call graphs, or review diffs — save 70-95% tokens vs reading files directly.
---

# TokenDiet — Codebase Exploration Without Reading Every File

You have access to the **TokenDiet MCP server** (`tokendiet`), providing **26 token-efficient AST/SQLite tools** with automatic incremental cache sync, compact TOON/tabular output (`format: "compact"` default, `"json"` optional), and strict token budget enforcement (`maxTokens` / `TOKENDIET_MAX_TOKENS`).

**Core principle:** Never read whole source files directly when TokenDiet can answer structurally or extract exact symbol bodies. Read full files ONLY when making multi-line edits.

## Decision Map

| Goal | Tool |
| :--- | :--- |
| Understand project in 1 call | `get_global_project` |
| Monorepo packages / topology | `get_workspaces` |
| Scoped folder tree | `get_directory_tree({ path: "src/core" })` |
| Find symbols (substring, `*` glob, CamelCase/FTS5) | `search_symbols` |
| Structural search (`todos`, `env_vars`, `implements`, `routes`, `exports_by_kind`) | `search_patterns` |
| Inspect 1 file or batch of files (signatures only) | `get_file_overview` / `get_files_overview` |
| File skeleton with function/method bodies folded | `get_folded_file` |
| Extract 1 or up to 15 symbol bodies (`Class.method`, `lineNumbers`) | `get_symbol_body` / `get_symbol_bodies` |
| Smart budget-aware bundle (target + types + callees + callers + tests) | `get_context_pack` |
| All interfaces/types/structs/enums | `get_type_definitions` |
| Symbol-level AST callers & callees | `get_call_graph` |
| Symbol usages with enclosing caller context | `get_symbol_references` |
| Reverse dependency blast radius & impacted tests | `get_impact_analysis` |
| Module dependency graph, hubs & Tarjan SCC cycles | `get_module_graph` |
| Semantic git diff with before/after signatures & breaking changes | `get_changed_symbols` / `get_diff_summary` |
| Detect unused exports & orphan files | `find_dead_code` |
| Compiler/type diagnostics (`tsc`, `cargo`, `go vet`, `pyright`, `ruff`) | `get_diagnostics` |
| Cumulative token savings telemetry | `get_token_metrics` |
| Force cache re-index | `refresh_index` |

## Key Options & Capabilities

- **Auto-sync**: Cache-backed queries automatically detect and incrementally re-index git-modified files (<10ms).
- **Compact format**: All tools default to compact tabular output (-37% to -68% tokens vs JSON). Pass `format: "json"` when structured JSON is needed.
- **Pagination & budgets**: Use `offset` (`nextOffset`) and `maxTokens` to stay strictly within context budgets.
- **Profiles**: Set `TOKENDIET_PROFILE=minimal|standard|full` to control exposed tool count (`minimal` = 9 core tools).
- **Languages**: Truly lazy-loaded Tree-Sitter WASM grammars for TypeScript, TSX, JavaScript, Python, Go, Rust, Java, C#, Ruby, PHP, C, C++, Swift, Kotlin, Dart, Zig, Scala, Elixir — plus Vue/Svelte SFCs and Prisma/SQL/GraphQL/Protobuf/Terraform schemas.
