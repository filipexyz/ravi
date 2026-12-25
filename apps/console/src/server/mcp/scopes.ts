// The one Console catalog of the OAuth scopes an MCP bridge grants: which MCP
// server (resource) each belongs to and what the consent screen says about it.
// The approve route takes its supported set from here and the consent screen
// its copy. The Worker keeps its own lists (`workers/mcp/src/oauth.ts`:
// `BRIDGE_RESOURCE_SCOPES`, `CONSOLE_SCOPES`, `CONSOLE_RESOURCE_SCOPES`);
// `scopes.test.ts` keeps the two equal. Pure data: the consent screen, a client
// component, imports it.

import { capabilityClassesAllowWrites } from "./capability-classes";

/** The two MCP servers one bridge URL token serves. */
export type McpScopeResource = "bridge" | "console";

/**
 * One scope as the consent screen describes it. `text` and `caution` may name
 * the requesting app as `{client}`; `mcpScopeCopy` fills it in.
 */
export type McpScopeDefinition = {
  id: string;
  resource: McpScopeResource;
  text: string;
  caution?: string;
};

/** OAuth scopes of the Console mode (`/{bridge_token}/console/mcp`). */
export const CONSOLE_MCP_SCOPES = {
  read: "mcp.console.tools.read",
  write: "mcp.console.tools.write",
  skills: "mcp.console.skills.read",
} as const;

/** Every token holds it; the Worker and the approve route add it when missing. */
export const MCP_CONNECT_SCOPE = "mcp.bridge.connect";

/**
 * What the Console writes reachable over MCP do, grouped for the consent copy
 * of `mcp.console.tools.write`. An MCP write belongs to the group whose prefix
 * starts its operation id; `scopes.test.ts` fails when a write of the registry
 * belongs to no group or to more than one, so a new write cannot reach a client
 * under copy that does not name it.
 */
export const WRITE_CONSENT_GROUPS = [
  {
    key: "bases",
    label: "Bases",
    prefixes: ["ravi.bases."],
    text: "create bases, properties, views and charts; add, change and archive rows; fill agent columns",
  },
  {
    key: "pages",
    label: "Pages",
    prefixes: ["ravi.pages."],
    text: "publish pages, public ones included; reply to comments and mark them read",
  },
  {
    key: "mail",
    label: "Mail",
    prefixes: ["ravi.mail."],
    text: "send email from your projects' mailboxes",
  },
  {
    key: "messages",
    label: "Messages",
    prefixes: ["ravi.channels.", "ravi.inbox."],
    text: "post messages to channels and to agent inboxes",
  },
  {
    key: "cloud-agents",
    label: "Cloud agents",
    prefixes: ["ravi.cloud_agents."],
    text: "start runs that spend your organization's budget; message and stop runs; answer their questions and approvals",
  },
  {
    key: "external-agents",
    label: "External agents",
    prefixes: ["ravi.actions."],
    text: "start Cursor and Devin jobs",
  },
  {
    key: "library-feedback",
    label: "Library and feedback",
    prefixes: ["ravi.library.", "ravi.feedback.", "ravi.bugs."],
    text: "propose Library items; send feedback; report bugs and comment on them",
  },
] as const satisfies ReadonlyArray<{ key: string; label: string; prefixes: readonly string[]; text: string }>;

export type WriteConsentGroup = (typeof WRITE_CONSENT_GROUPS)[number];

/** The write consent groups an operation id belongs to (exactly one for every MCP write). */
export function writeConsentGroupsFor(operationId: string): WriteConsentGroup[] {
  return WRITE_CONSENT_GROUPS.filter((group) => group.prefixes.some((prefix) => operationId.startsWith(prefix)));
}

/** The catalog, in the order the consent screen and the metadata list it. */
export const MCP_SCOPE_CATALOG: readonly McpScopeDefinition[] = [
  { id: MCP_CONNECT_SCOPE, resource: "bridge", text: "Connect to this bridge and check that it's online" },
  { id: "mcp.bridge.tools.read", resource: "bridge", text: "See the list of tools the bridge offers" },
  { id: "mcp.bridge.tools.invoke", resource: "bridge", text: "Use tools that read or change things" },
  {
    id: "mcp.bridge.tools.invoke_destructive",
    resource: "bridge",
    text: "Use tools that delete things or can't be undone",
    caution: "You'll still be asked to confirm each time before one of them runs.",
  },
  { id: "mcp.bridge.resources.read", resource: "bridge", text: "Read the files and data the bridge shares" },
  { id: "mcp.bridge.prompts.read", resource: "bridge", text: "Read the prompts the bridge offers" },
  {
    id: CONSOLE_MCP_SCOPES.read,
    resource: "console",
    text: "Use the Console as you: see your projects, Pages and the Bases views you can open",
  },
  {
    id: CONSOLE_MCP_SCOPES.write,
    resource: "console",
    text: "Make these kinds of changes in the Console as you",
    caution: "Before each change, {client} is asked to show you what will change and to go ahead only if you agree.",
  },
  {
    id: CONSOLE_MCP_SCOPES.skills,
    resource: "console",
    text: "Offer your organization's published Library skills to {client} as instructions it may follow",
    caution: "A skill can tell {client} to run tools or code.",
  },
];

const CATALOG_BY_ID = new Map(MCP_SCOPE_CATALOG.map((scope) => [scope.id, scope]));

/** The scope ids of one resource, in catalog order. */
export function mcpScopesOf(resource: McpScopeResource): string[] {
  return MCP_SCOPE_CATALOG.filter((scope) => scope.resource === resource).map((scope) => scope.id);
}

/** Every scope a bridge OAuth authorization may carry. */
export const SUPPORTED_MCP_SCOPES: ReadonlySet<string> = new Set(MCP_SCOPE_CATALOG.map((scope) => scope.id));

export function isSupportedMcpScope(scope: string): boolean {
  return SUPPORTED_MCP_SCOPES.has(scope);
}

/**
 * An app's self-given name as the Console shows it: control, format (bidi overrides and isolates, zero-width characters) and
 * line or paragraph separator characters removed, then trimmed; `MCP Client` when nothing is left. The Worker stores names
 * cleaned the same way; rows stored before it did are cleaned here. The name is printed inside sentences, where a
 * right-to-left override would reorder the words around it.
 */
export function mcpClientDisplayName(clientName: string): string {
  return clientName.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim() || "MCP Client";
}

/** The consent copy of one scope, with the requesting app's name filled in; null for a scope outside the catalog. */
export function mcpScopeCopy(
  scope: string,
  clientName: string,
): { text: string; caution?: string; items?: Array<{ label: string; text: string }> } | null {
  const definition = CATALOG_BY_ID.get(scope);
  if (!definition) return null;
  // A function replacer, so a client name holding `$&` or `$1` stays literal.
  const fill = (value: string) => value.replaceAll("{client}", () => clientName);
  return {
    text: fill(definition.text),
    ...(definition.caution ? { caution: fill(definition.caution) } : {}),
    ...(scope === CONSOLE_MCP_SCOPES.write
      ? { items: WRITE_CONSENT_GROUPS.map((group) => ({ label: group.label, text: group.text })) }
      : {}),
  };
}

/**
 * The scopes a consent on one bridge grants: the requested ones less `mcp.console.tools.write` when the bridge's capability
 * classes (`capability-classes.ts`) lack `write`, since such a bridge never lists or runs a write whatever the token holds.
 * `withheld` names what was dropped, so the consent screen can say why. Order and everything else are kept.
 */
export function scopesGrantableOnBridge(
  requested: readonly string[],
  bridgeCapabilityClasses: unknown,
): { scopes: string[]; withheld: string[] } {
  if (capabilityClassesAllowWrites(bridgeCapabilityClasses)) return { scopes: [...requested], withheld: [] };
  return {
    scopes: requested.filter((scope) => scope !== CONSOLE_MCP_SCOPES.write),
    withheld: requested.filter((scope) => scope === CONSOLE_MCP_SCOPES.write),
  };
}

/**
 * The scopes an approve request asks for: its space-separated `scope` (only `mcp.bridge.connect` when none is given), each
 * known to the catalog, repeats dropped, with `mcp.bridge.connect` first when missing. Null when a scope is not supported.
 */
export function parseRequestedMcpScopes(scope: string | undefined): string[] | null {
  const requested = scope?.split(/\s+/).filter(Boolean) ?? [MCP_CONNECT_SCOPE];
  const scopes: string[] = [];
  for (const value of requested) {
    if (!isSupportedMcpScope(value)) return null;
    if (!scopes.includes(value)) scopes.push(value);
  }
  if (!scopes.includes(MCP_CONNECT_SCOPE)) scopes.unshift(MCP_CONNECT_SCOPE);
  return scopes;
}
