// The MCP tool name of a registry id, as the MCP Worker lists it: underscores doubled, dots to underscores, so `ravi.bases.views.query` is
// `ravi_bases_views_query` and `ravi.cloud_agents.runs.get` is `ravi_cloud__agents_runs_get`. The Worker keeps the same mapping
// (`workers/mcp/src/console-mode.ts`, `toolNameForOperationId`); `tool-names.test.ts` keeps the two equal.

export function mcpToolName(operationId: string) {
  return operationId.replaceAll("_", "__").replaceAll(".", "_");
}
