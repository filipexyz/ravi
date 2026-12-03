import { createHash } from "node:crypto";
import type { ContextCapability } from "../../router/router-db.js";

/**
 * The canonical form of a capability set: `permission:objectType:objectId`, without repeats, sorted. The `source`
 * label says where a capability came from, not what it allows, so it is not part of the set: two sources that grant
 * the same thing for different reasons decide the same.
 */
export function canonicalCapabilityKeys(capabilities: readonly ContextCapability[]): string[] {
  return [...new Set(capabilities.map((cap) => `${cap.permission}:${cap.objectType}:${cap.objectId}`))].sort();
}

/** Stable hash of a capability set. The parity replay and the per-turn trace compare decisions by it. */
export function capabilitySetHash(capabilities: readonly ContextCapability[]): string {
  return createHash("sha256").update(canonicalCapabilityKeys(capabilities).join("\n")).digest("hex");
}

/** The distinct `source` labels of a capability set, sorted. A capability with no label counts as `unlabeled`. */
export function capabilitySources(capabilities: readonly ContextCapability[]): string[] {
  return [...new Set(capabilities.map((cap) => cap.source?.trim() || "unlabeled"))].sort();
}
