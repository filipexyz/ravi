import { describe, expect, test } from "bun:test";

import { listOperationDefinitions } from "@/server/console/operations";

import { operationIdForToolName, toolNameForOperationId } from "../../../workers/mcp/src/console-mode";
import { mcpToolName } from "./tool-names";

describe("mcpToolName", () => {
  test("matches the Worker's reversible encoding: _ doubles, . becomes _", () => {
    expect(mcpToolName("ravi.bases.views.rows.create")).toBe("ravi_bases_views_rows_create");
    expect(mcpToolName("ravi.cloud_agents.runs.start")).toBe("ravi_cloud__agents_runs_start");
  });

  test("is the Worker's own mapping, for every operation this distribution lists and for ids that stress the encoding", () => {
    const ids = [...listOperationDefinitions().map((definition) => definition.id), "ravi.a_b.c_d_e", "ravi.x1.y_2"];
    expect(ids.length).toBeGreaterThan(30);
    for (const id of ids) {
      expect(toolNameForOperationId(id)).toBe(mcpToolName(id));
      expect(operationIdForToolName(mcpToolName(id))).toBe(id);
    }
  });
});
