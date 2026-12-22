import { describe, expect, it } from "bun:test";
import { canWithCapabilityContext } from "../permissions/provider-runtime.js";
import type { ContextRecord } from "../router/router-db.js";

function childWith(capabilities: ContextRecord["capabilities"]): ContextRecord {
  return {
    contextId: "ctx_child_contract",
    contextKey: "rctx_child_contract",
    kind: "app-runtime",
    agentId: "main",
    capabilities,
    metadata: { parentContextId: "ctx_parent_contract" },
    createdAt: 0,
  };
}

// Spec runtime/context-keys: introspecting a context is a capability, not a right of holding the key. These cover the
// direct permission query; legacy command grants such as execute:group:context_capabilities pass the command gate separately.
describe("child context introspection contract", () => {
  it("denies `context capabilities` to a child issued without read:context:capabilities", () => {
    const child = childWith([{ permission: "execute", objectType: "group", objectId: "apps" }]);
    expect(canWithCapabilityContext(child, "read", "context", "capabilities")).toBe(false);
  });

  it("allows it once the parent issued read:context:capabilities, and nothing wider", () => {
    const child = childWith([{ permission: "read", objectType: "context", objectId: "capabilities" }]);
    expect(canWithCapabilityContext(child, "read", "context", "capabilities")).toBe(true);
    expect(canWithCapabilityContext(child, "read", "context", "visibility")).toBe(false);
  });
});
