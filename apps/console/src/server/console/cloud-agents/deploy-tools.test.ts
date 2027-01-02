import { describe, expect, test } from "bun:test";

import type { OperationDefinition } from "@/server/console/operations";

import { raviAskToolNames, raviReadToolNames } from "./deploy";
import { canonicalJson, sha256Hex } from "./compiler";
import { mcpToolName } from "@/server/mcp/tool-names";

import { CLOUD_ALWAYS_ASK_TOOLS } from "./mcp";

// The ravi MCP tool lists enter the hash of the deployed agent. They have to be the same whatever order the operations
// are registered in, or moving an operation from one module to another would re-deploy every agent (N1 of the A3b design).

function definition(id: string, over: Partial<OperationDefinition> = {}): OperationDefinition {
  return { id, title: id, description: id, inputSchema: () => ({ type: "object" }), class: "read", needsConfirmation: false, surfaces: ["mcp"], guests: false, ...over } as OperationDefinition;
}

const definitions = [
  definition("ravi.mail.messages.list"),
  definition("ravi.bases.rows.list"),
  definition("ravi.pages.sites.list"),
  definition("ravi.mail.send", { class: "write", needsConfirmation: true }),
  definition("ravi.chat.only.read", { surfaces: ["page_chat"] }),
  definition("ravi.projects.list"),
];

describe("the ravi MCP tool lists of a deployed agent", () => {
  test("the read tools are the MCP read operations, sorted", () => {
    const names = raviReadToolNames(definitions);
    expect(names).toEqual([...names].sort());
    expect(names).toEqual(
      ["ravi.mail.messages.list", "ravi.bases.rows.list", "ravi.pages.sites.list", "ravi.projects.list"].map(mcpToolName).sort(),
    );
    expect(names).not.toContain(mcpToolName("ravi.mail.send"));
    expect(names).not.toContain(mcpToolName("ravi.chat.only.read"));
  });

  test("registering the operations in another order does not change the hash of the agent spec", () => {
    const spec = (defs: readonly OperationDefinition[]) => ({
      mcpServers: [{ name: "ravi", permission: "ask", allowTools: raviReadToolNames(defs), askTools: raviAskToolNames() }],
    });
    const hashOf = (defs: readonly OperationDefinition[]) => sha256Hex(canonicalJson(spec(defs)));
    const reversed = [...definitions].reverse();
    const rotated = [...definitions.slice(2), ...definitions.slice(0, 2)];
    expect(hashOf(reversed)).toBe(hashOf(definitions));
    expect(hashOf(rotated)).toBe(hashOf(definitions));
  });

  test("the always-ask tools are the same set, sorted, whatever order the list is declared in", () => {
    const names = raviAskToolNames();
    expect(names).toEqual([...names].sort());
    expect(new Set(names)).toEqual(new Set(CLOUD_ALWAYS_ASK_TOOLS));
    expect(names).toHaveLength(CLOUD_ALWAYS_ASK_TOOLS.length);
  });
});
