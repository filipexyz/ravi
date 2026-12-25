// The capability classes of an MCP bridge (`mcp_bridges.allowed_capability_classes_json`): what a bridge's tokens may do,
// whatever scopes they hold. On the Console endpoint a bridge without `write` neither lists nor runs a write
// (`console-tools.ts`), and its consent asks for no write scope (`scopes.ts`, the approve route).
// Pure data and functions with no imports, so the consent screen, the bridges panel and the Worker-facing routes share one
// reading. See `.ravi/specs/console/mcp-bridges/SPEC.md` (Capability classes on the Console endpoint).

/** The classes a bridge may store. The Console endpoint has no `destructive` operation; the daemon endpoint does. */
export const MCP_CAPABILITY_CLASSES = ["read", "write", "destructive"] as const;
export type McpCapabilityClass = (typeof MCP_CAPABILITY_CLASSES)[number];

/** What a bridge without classes, with an empty list or with a malformed value reads as: reads only. */
export const DEFAULT_MCP_CAPABILITY_CLASSES: readonly McpCapabilityClass[] = Object.freeze(["read"]);

/** The two values the bridge settings set: reads only, or reads and changes. */
export const READ_ONLY_CAPABILITY_CLASSES: readonly McpCapabilityClass[] = DEFAULT_MCP_CAPABILITY_CLASSES;
export const READ_WRITE_CAPABILITY_CLASSES: readonly McpCapabilityClass[] = Object.freeze(["read", "write"]);

const KNOWN = new Set<string>(MCP_CAPABILITY_CLASSES);

/**
 * The classes of a bridge as stored, read fail-closed: anything that is not an array, an empty array, or an array with no
 * known class is `["read"]`. Unknown entries and repeats are dropped; the stored order is kept.
 */
export function normalizeCapabilityClasses(stored: unknown): McpCapabilityClass[] {
  if (!Array.isArray(stored)) return [...DEFAULT_MCP_CAPABILITY_CLASSES];
  const classes: McpCapabilityClass[] = [];
  for (const value of stored) {
    if (typeof value === "string" && KNOWN.has(value) && !classes.includes(value as McpCapabilityClass)) {
      classes.push(value as McpCapabilityClass);
    }
  }
  return classes.length > 0 ? classes : [...DEFAULT_MCP_CAPABILITY_CLASSES];
}

/** Whether a bridge's classes (as stored, normalized here) let its tokens change data. */
export function capabilityClassesAllowWrites(stored: unknown): boolean {
  return normalizeCapabilityClasses(stored).includes("write");
}
