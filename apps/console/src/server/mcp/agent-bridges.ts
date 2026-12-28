// Agent bridges: the MCP bridges a module manages for the agent runs it starts, one contribution per `mcp_bridges.metadata_json.kind`
// (plan A3b, the contribution point `mcp/agent-bridges`). The Console MCP (`console-tools.ts`) keeps the security flow in open code:
// a run stays in its bridge's project, a run never starts a run, a write needs the approval of that exact call, consumed once, and
// the tools that publish, send or notify always ask. A module that creates such bridges contributes what only it knows: which runs
// a call belongs to, which approvals exist, which tools always ask, which operations a run never calls. The contributions come
// from the generated root `installed.generated.ts`, read on the first call and never at load.

import { storedBridgeKind } from "./bridge-kind";
import { installedAgentBridges } from "./installed.generated";

/** The caller a bridge resolves a call to: the bridge's project and the active runs the call may belong to. */
export type AgentRunCaller = {
  bridgeId: string;
  /** The bridge's project: the only project a run token works in. */
  project: { id: string; slug: string };
  /** The runs this call may belong to; one when the Worker sent the token id. */
  runs: { id: string; writes: "ask" | "auto" }[];
};

export type AgentBridge = {
  /** The `mcp_bridges.metadata_json.kind` exactly this contribution serves. */
  kind: string;
  /** Operations a token of this bridge never sees or calls (a run does not start a run). */
  deniedOperations: readonly string[];
  /** Writes that always wait for a person, whatever the run's own setting (`writes: auto`). */
  alwaysAsk(operationId: string): boolean;
  /** The active runs the call belongs to, or null when the bridge is not this contribution's. */
  resolve(caller: { organizationId: string; userId: string; bridgeId: string; tokenId: string | null }): Promise<AgentRunCaller | null>;
  /** Consumes one approved, unconsumed approval of one of `runIds` for this operation and input, atomically; null when none matches. */
  consumeApproval(input: { runIds: readonly string[]; operationId: string; inputHash: string; now: Date }): Promise<{ id: string } | null>;
};

/** The contributions by `kind`. A contribution without a usable `kind`, or a `kind` contributed twice, is an error that names it. */
export function composeAgentBridges(bridges: ReadonlyArray<AgentBridge>): ReadonlyMap<string, AgentBridge> {
  const byKind = new Map<string, AgentBridge>();
  for (const bridge of bridges) {
    if (typeof bridge.kind !== "string" || bridge.kind.trim() !== bridge.kind || bridge.kind === "") {
      throw new Error(`agent bridge kind ${JSON.stringify(bridge.kind)} is not a non-empty string without surrounding spaces`);
    }
    if (byKind.has(bridge.kind)) throw new Error(`agent bridge kind "${bridge.kind}" is contributed twice`);
    byKind.set(bridge.kind, bridge);
  }
  return byKind;
}

let installed: ReadonlyMap<string, AgentBridge> | undefined;

/** The agent bridges of the installed modules, by kind. Built on the first call; a call that throws keeps nothing. */
export function agentBridges(): ReadonlyMap<string, AgentBridge> {
  installed ??= composeAgentBridges(installedAgentBridges());
  return installed;
}

export type BridgeAudience = { type: "person" } | { type: "agent"; bridge: AgentBridge } | { type: "refused" };

/**
 * Who calls through a bridge, from the `kind` its metadata stores (`storedBridgeKind`). A person is only the absence of a kind
 * (missing or null). Every other value is a managed bridge: it is an agent run when an installed contribution serves exactly that
 * kind, and is refused otherwise: a kind no installed module contributes (the bridge of a module this installation does not have),
 * an empty or differently written one, or a value that is not a string. Treating any of those as the person would give the
 * token the person's rights, with no project prison and no approval.
 */
export function bridgeAudience(kind: unknown, bridges: () => ReadonlyMap<string, AgentBridge> = agentBridges): BridgeAudience {
  if (kind === undefined || kind === null) return { type: "person" };
  if (typeof kind !== "string") return { type: "refused" };
  const bridge = bridges().get(kind);
  return bridge ? { type: "agent", bridge } : { type: "refused" };
}

/** The audience of a bridge from its stored metadata. */
export function bridgeAudienceOfMetadata(metadata: unknown, bridges?: () => ReadonlyMap<string, AgentBridge>): BridgeAudience {
  return bridgeAudience(storedBridgeKind(metadata), bridges);
}
