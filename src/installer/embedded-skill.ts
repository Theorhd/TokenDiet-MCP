// Auto-generated from SKILL.md and RULE.md — do not edit directly
import * as fs from 'node:fs';
import * as path from 'node:path';

export const EMBEDDED_SKILL_MD: string = "---\nname: tokendiet-mcp\ndescription: Explore a codebase architecture without reading every file. Use when you need to understand a project's structure, find symbols, trace dependencies, inspect call graphs, or review diffs — save 70-95% tokens vs reading files directly.\n---\n\n# TokenDiet — Codebase Exploration Without Reading Every File\n\nYou have access to the **TokenDiet MCP server** (`tokendiet`), providing **26 token-efficient AST/SQLite tools** with automatic incremental cache sync, compact TOON/tabular output (`format: \"compact\"` default, `\"json\"` optional), and strict token budget enforcement (`maxTokens` / `TOKENDIET_MAX_TOKENS`).\n\n**Core principle:** Never read whole source files directly when TokenDiet can answer structurally or extract exact symbol bodies. Read full files ONLY when making multi-line edits.\n\n## Decision Map\n\n| Goal | Tool |\n| :--- | :--- |\n| Understand project in 1 call | `get_global_project` |\n| Monorepo packages / topology | `get_workspaces` |\n| Scoped folder tree | `get_directory_tree({ path: \"src/core\" })` |\n| Find symbols (substring, `*` glob, CamelCase/FTS5) | `search_symbols` |\n| Structural search (`todos`, `env_vars`, `implements`, `routes`, `exports_by_kind`) | `search_patterns` |\n| Inspect 1 file or batch of files (signatures only) | `get_file_overview` / `get_files_overview` |\n| File skeleton with function/method bodies folded | `get_folded_file` |\n| Extract 1 or up to 15 symbol bodies (`Class.method`, `lineNumbers`) | `get_symbol_body` / `get_symbol_bodies` |\n| Smart budget-aware bundle (target + types + callees + callers + tests) | `get_context_pack` |\n| All interfaces/types/structs/enums | `get_type_definitions` |\n| Symbol-level AST callers & callees | `get_call_graph` |\n| Symbol usages with enclosing caller context | `get_symbol_references` |\n| Reverse dependency blast radius & impacted tests | `get_impact_analysis` |\n| Module dependency graph, hubs & Tarjan SCC cycles | `get_module_graph` |\n| Semantic git diff with before/after signatures & breaking changes | `get_changed_symbols` / `get_diff_summary` |\n| Detect unused exports & orphan files | `find_dead_code` |\n| Compiler/type diagnostics (`tsc`, `cargo`, `go vet`, `pyright`, `ruff`) | `get_diagnostics` |\n| Cumulative token savings telemetry | `get_token_metrics` |\n| Force cache re-index | `refresh_index` |\n\n## Key Options & Capabilities\n\n- **Auto-sync**: Cache-backed queries automatically detect and incrementally re-index git-modified files (<10ms).\n- **Compact format**: All tools default to compact tabular output (-37% to -68% tokens vs JSON). Pass `format: \"json\"` when structured JSON is needed.\n- **Pagination & budgets**: Use `offset` (`nextOffset`) and `maxTokens` to stay strictly within context budgets.\n- **Profiles**: Set `TOKENDIET_PROFILE=minimal|standard|full` to control exposed tool count (`minimal` = 9 core tools).\n- **Languages**: Truly lazy-loaded Tree-Sitter WASM grammars for TypeScript, TSX, JavaScript, Python, Go, Rust, Java, C#, Ruby, PHP, C, C++, Swift, Kotlin, Dart, Zig, Scala, Elixir — plus Vue/Svelte SFCs and Prisma/SQL/GraphQL/Protobuf/Terraform schemas.\n";
export const EMBEDDED_RULE_MD: string = "---\nname: tokendiet-mcp\ndescription: Token-efficient codebase exploration via TokenDiet MCP. Prefer TokenDiet over reading full files.\n---\n\n# TokenDiet Rule (Compact)\n\nUse `tokendiet` MCP tools instead of reading whole source files or running raw `grep` / `git diff`:\n- **Onboard / layout**: `get_global_project` (or `get_directory_tree` with `path`, `get_workspaces`)\n- **Find code**: `search_symbols` (FTS5/CamelCase/glob) · `search_patterns` (`todos`, `env_vars`, `implements`, `routes`)\n- **Inspect file/types**: `get_file_overview` · `get_files_overview` (batch) · `get_folded_file` · `get_type_definitions`\n- **Read logic**: `get_symbol_body` · `get_symbol_bodies` (batch) · `get_context_pack` (body + types + callees + callers + tests in 1 call)\n- **Trace & impact**: `get_call_graph` · `get_symbol_references` · `get_impact_analysis` · `get_module_graph`\n- **Git / audit / quality**: `get_diff_summary` · `get_changed_symbols` · `find_dead_code` · `get_diagnostics` · `get_token_metrics`\n\nAll tools return compact output by default (`format: \"json\"` optional) and auto-sync the SQLite AST cache. Read full files only for multi-line edits.\n";

/**
 * Returns the latest full SKILL.md content (for on-demand skill loading).
 */
export function getSkillContent(): string {
  try {
    const candidates = [
      path.resolve(process.cwd(), 'SKILL.md'),
      path.resolve(__dirname, '../../SKILL.md'),
      path.resolve(__dirname, '../SKILL.md'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        return fs.readFileSync(cand, 'utf-8');
      }
    }
  } catch {}
  return EMBEDDED_SKILL_MD;
}

/**
 * Returns the ultra-compact RULE.md (~250 tokens) for always-loaded global rules (CLAUDE.md, rules/*.md).
 * Cuts ~85% of per-turn input token tax vs injecting the full SKILL.md!
 */
export function getRuleContent(): string {
  try {
    const candidates = [
      path.resolve(process.cwd(), 'RULE.md'),
      path.resolve(__dirname, '../../RULE.md'),
      path.resolve(__dirname, '../RULE.md'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        return fs.readFileSync(cand, 'utf-8');
      }
    }
  } catch {}
  return EMBEDDED_RULE_MD;
}
