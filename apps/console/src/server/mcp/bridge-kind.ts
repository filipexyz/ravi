// What the `metadata_json` of an MCP bridge says about who is behind it. A person's bridge has no `kind`; a bridge a module manages
// for the agent runs it starts names one (`"cloud_agents"`). The reading is dependency-free on purpose: `write.ts` (rotation) and
// `agent-bridges.ts` (the contributions) both use it, and `write.ts` is imported by the code the generated root loads, so it may
// not import the root.

/** What `storedBridgeKind` returns when the metadata is not an object at all. It is no string, so no kind matches it. */
export const INVALID_BRIDGE_METADATA: unique symbol = Symbol("invalid_bridge_metadata");

/**
 * The `kind` of a bridge's metadata as stored: `undefined` when the key is absent, `null` when it is null, the value otherwise
 * (whatever it is), and `INVALID_BRIDGE_METADATA` when the metadata is not an object (`null`, an array, a string, a number).
 * Only an own `kind` counts, never one inherited from a prototype.
 */
export function storedBridgeKind(metadata: unknown): unknown {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return INVALID_BRIDGE_METADATA;
  return Object.hasOwn(metadata, "kind") ? (metadata as Record<string, unknown>).kind : undefined;
}

/** A person's bridge: object metadata with no `kind`, or a null one. Everything else is managed, or malformed, and is not a person's. */
export function isPersonBridge(metadata: unknown): boolean {
  const kind = storedBridgeKind(metadata);
  return kind === undefined || kind === null;
}
