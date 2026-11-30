/** Single source of truth for TokenDiet version and MCP tool manifest (zero-dependency module) */

export const SERVER_VERSION = '0.6.1';

export const ALL_TOOL_NAMES = [
  'get_global_project',
  'get_project_summary',
  'get_directory_tree',
  'get_file_overview',
  'get_files_overview',
  'get_module_graph',
  'search_symbols',
  'search_patterns',
  'get_config_digest',
  'get_entry_points',
  'get_architecture_notes',
  'refresh_index',
  'find_dead_code',
  'get_symbol_body',
  'get_symbol_bodies',
  'get_type_definitions',
  'get_symbol_references',
  'get_call_graph',
  'get_context_pack',
  'get_changed_symbols',
  'get_folded_file',
  'get_impact_analysis',
  'get_diff_summary',
  'get_workspaces',
  'get_token_metrics',
  'get_diagnostics',
] as const;
