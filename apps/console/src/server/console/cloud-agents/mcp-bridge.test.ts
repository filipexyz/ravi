import { describe, expect, test } from "bun:test";

import { listOperationDefinitions } from "@/server/console/operations";
import { CLOUD_RUNS_START_OPERATION_ID } from "@/server/console/operations/cloud-runs";
import { agentBridges } from "@/server/mcp/agent-bridges";
import { mcpToolName } from "@/server/mcp/tool-names";

import { CLOUD_ALWAYS_ASK_TOOLS, CLOUD_BRIDGE_KIND, cloudAgentBridge } from "./mcp";

// What the cloud agents contribute to `mcp/agent-bridges` (plan A3b, PR 4): the bridge of kind `cloud_agents`.

describe("the bridge cloud-agents contributes to mcp/agent-bridges", () => {
  test("is the one of the kind it stores in the bridges it creates, and the cloud distribution installs it", () => {
    expect(cloudAgentBridge.kind).toBe(CLOUD_BRIDGE_KIND);
    expect(CLOUD_BRIDGE_KIND).toBe("cloud_agents");
    expect(agentBridges().get(CLOUD_BRIDGE_KIND)).toBe(cloudAgentBridge);
  });

  test("denies the operations that start a run: a run never starts a run", () => {
    expect(cloudAgentBridge.deniedOperations).toEqual([CLOUD_RUNS_START_OPERATION_ID]);
    expect(listOperationDefinitions().map((definition) => definition.id)).toContain(CLOUD_RUNS_START_OPERATION_ID);
  });

  test("always asks for exactly the tools of CLOUD_ALWAYS_ASK_TOOLS, by operation id", () => {
    const definitions = listOperationDefinitions();
    const asked = definitions.filter((definition) => cloudAgentBridge.alwaysAsk(definition.id)).map((definition) => mcpToolName(definition.id));
    // Every tool of the list is a registered operation, so none of them is silently never asked.
    expect(asked.sort()).toEqual([...CLOUD_ALWAYS_ASK_TOOLS].sort());
    expect(cloudAgentBridge.alwaysAsk("ravi.pages.ship")).toBe(true);
    expect(cloudAgentBridge.alwaysAsk("ravi.bases.views.rows.create")).toBe(false);
    expect(cloudAgentBridge.alwaysAsk("ravi.unknown.operation")).toBe(false);
  });
});
