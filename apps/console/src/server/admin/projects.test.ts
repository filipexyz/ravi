import { describe, expect, it } from "bun:test";

import { projectMoveProjectScopedTables } from "./projects";

describe("projectMoveProjectScopedTables", () => {
  it("covers project-owned denormalized tables without rewriting audit history", () => {
    expect(projectMoveProjectScopedTables).toContain("page_sites");
    expect(projectMoveProjectScopedTables).toContain("page_comments");
    expect(projectMoveProjectScopedTables).toContain("knowledge_sources");
    expect(projectMoveProjectScopedTables).toContain("knowledge_proposals");
    expect(projectMoveProjectScopedTables).toContain("mcp_bridges");
    expect(projectMoveProjectScopedTables).not.toContain("audit_events");
  });

  it("moves the Salas rows of a project with it: profiles, room requests and their idempotency records", () => {
    for (const table of ["salas_agent_profiles", "salas_room_requests", "salas_operations"]) {
      expect(projectMoveProjectScopedTables as readonly string[]).toContain(table);
    }
  });

  it("does not name the tables of the cloud modules: each moves its own when it hears project.moved", () => {
    for (const table of [
      "quota_usage",
      "usage_rollups",
      "managed_runtime_instances",
      "runtime_leases",
      "managed_runtime_sessions",
      "managed_execution_harnesses",
      "managed_execution_harness_apps",
      "managed_execution_tool_projections",
    ]) {
      expect(projectMoveProjectScopedTables as readonly string[]).not.toContain(table);
    }
  });
});
