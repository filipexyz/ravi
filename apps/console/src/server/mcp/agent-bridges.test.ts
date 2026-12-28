import { describe, expect, test } from "bun:test";

import { INSTALLED_DISTRIBUTION } from "@/server/console/modules/installed.generated";

import { type AgentBridge, agentBridges, bridgeAudience, bridgeAudienceOfMetadata, composeAgentBridges } from "./agent-bridges";
import { INVALID_BRIDGE_METADATA, isPersonBridge, storedBridgeKind } from "./bridge-kind";
import { installedAgentBridges } from "./installed.generated";

// The bridges a module manages for the agent runs it starts are contributions to `mcp/agent-bridges`, one per `kind`. What decides who
// is calling through a bridge is its stored `kind`, and it fails closed (plan A3b, PR 4).

function bridge(kind: string): AgentBridge {
  return { kind, deniedOperations: [], alwaysAsk: () => false, resolve: async () => null, consumeApproval: async () => null };
}

describe("the agent bridges of a distribution", () => {
  test("the roots are well formed: the contributions have distinct kinds, build on the first call, and are built once", () => {
    // Contributions are read on the first call, so a root that is broken (a repeated kind, a bad one) fails here, not in a request.
    const bridges = agentBridges();
    expect(agentBridges()).toBe(bridges);
    expect([...bridges.keys()].sort()).toEqual(installedAgentBridges().map((contribution) => contribution.kind).sort());
    // The cloud distribution lists the cloud agents' bridge; the open one lists none.
    expect([...bridges.keys()]).toEqual(INSTALLED_DISTRIBUTION === "cloud" ? ["cloud_agents"] : []);
  });

  test("two contributions for the same kind throw, naming it; a kind that cannot match a stored one throws too", () => {
    expect([...composeAgentBridges([bridge("a_agents"), bridge("b_agents")]).keys()]).toEqual(["a_agents", "b_agents"]);
    expect(() => composeAgentBridges([bridge("a_agents"), bridge("a_agents")])).toThrow('agent bridge kind "a_agents" is contributed twice');
    for (const kind of ["", " ", " padded", "padded "]) expect(() => composeAgentBridges([bridge(kind)])).toThrow("is not a non-empty string");
  });
});

describe("storedBridgeKind: what the metadata of a bridge says about its kind", () => {
  test("the value as stored, undefined when absent, and a marker when the metadata is no object", () => {
    expect(storedBridgeKind({})).toBeUndefined();
    expect(storedBridgeKind({ other: 1 })).toBeUndefined();
    expect(storedBridgeKind({ kind: null })).toBeNull();
    expect(storedBridgeKind({ kind: "cloud_agents", bridgeTokenEncrypted: "x" })).toBe("cloud_agents");
    expect(storedBridgeKind({ kind: 1 })).toBe(1);
    for (const metadata of [null, undefined, [], [{ kind: "cloud_agents" }], "cloud_agents", 1, true]) {
      expect(storedBridgeKind(metadata)).toBe(INVALID_BRIDGE_METADATA);
    }
  });

  test("only an own kind counts, never one a prototype brings", () => {
    expect(storedBridgeKind(Object.create({ kind: "cloud_agents" }))).toBeUndefined();
    expect(storedBridgeKind(JSON.parse('{"__proto__": {"kind": "cloud_agents"}}'))).toBeUndefined();
  });

  test("a person's bridge is object metadata with no kind or a null one, and nothing else is", () => {
    for (const metadata of [{}, { kind: null }, { unrelated: true }]) expect(isPersonBridge(metadata)).toBe(true);
    for (const metadata of [{ kind: "cloud_agents" }, { kind: "" }, { kind: 1 }, { kind: false }, [], null, "x", 1]) expect(isPersonBridge(metadata)).toBe(false);
  });
});

describe("bridgeAudience: a person is only the absence of a kind; every other value is an agent run or is refused (N3 of the A3b design)", () => {
  const bridges = new Map([["cloud_agents", bridge("cloud_agents")]]);
  const audience = (kind: unknown) => bridgeAudience(kind, () => bridges).type;

  test("no kind, or a null one, is a person", () => {
    expect(audience(undefined)).toBe("person");
    expect(audience(null)).toBe("person");
  });

  test("a kind with its contribution installed is that module's agent run", () => {
    expect(bridgeAudience("cloud_agents", () => bridges)).toEqual({ type: "agent", bridge: bridges.get("cloud_agents")! });
  });

  test("a kind with no contribution installed is refused, not a person: the bridge of a module this installation does not have", () => {
    expect(bridgeAudience("cloud_agents", () => new Map()).type).toBe("refused");
    expect(bridgeAudience("another_agents", () => bridges).type).toBe("refused");
  });

  test("an empty, spaced or differently written kind is refused", () => {
    for (const kind of ["", " ", " cloud_agents", "cloud_agents ", "Cloud_Agents", "CLOUD_AGENTS", "cloud-agents"]) expect(audience(kind)).toBe("refused");
  });

  test("a value that is not a string is refused", () => {
    for (const kind of [1, 0, true, false, {}, [], ["cloud_agents"], { kind: "cloud_agents" }, Symbol("x"), INVALID_BRIDGE_METADATA, () => "cloud_agents"]) {
      expect(audience(kind)).toBe("refused");
    }
  });

  test("a kind that names a property every object has is no contribution (a Map lookup, not an object one; N10 of the design review)", () => {
    for (const kind of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString"]) {
      expect(audience(kind)).toBe("refused");
    }
  });

  test("the contributions are read only for a kind: a person never reads them", () => {
    const read = () => {
      throw new Error("the contributions were read");
    };
    expect(bridgeAudience(undefined, read).type).toBe("person");
    expect(bridgeAudience(null, read).type).toBe("person");
    expect(bridgeAudienceOfMetadata({}, read).type).toBe("person");
    expect(() => bridgeAudience("cloud_agents", read)).toThrow("the contributions were read");
  });

  test("from the metadata of a bridge: an object that is not one, such as an array or a JSON null, is refused too", () => {
    expect(bridgeAudienceOfMetadata({}, () => bridges).type).toBe("person");
    expect(bridgeAudienceOfMetadata({ kind: null }, () => bridges).type).toBe("person");
    expect(bridgeAudienceOfMetadata({ kind: "cloud_agents", bridgeTokenEncrypted: "x" }, () => bridges).type).toBe("agent");
    for (const metadata of [[], [{ kind: null }], null, "x", 1, true]) expect(bridgeAudienceOfMetadata(metadata, () => bridges).type).toBe("refused");
  });
});
