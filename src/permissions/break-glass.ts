/**
 * Break-glass power: authority that is the whole system.
 *
 * Two capabilities are treated as the same power everywhere in Ravi:
 *
 * - `admin:system:*` short-circuits every capability check
 *   (capability-snapshot.ts) and makes the holder an approver.
 * - `execute:executable:*` runs any host command, and the runtime already
 *   accepts it in place of admin for shell jobs and provider settings
 *   (shell-automation.ts, provider-config-paths.ts).
 *
 * Contact profiles named `permission-admin|owner|superadmin` confer
 * `admin:system:*` by name, with no definition (contact-policy provider).
 *
 * The rule (spec permissions/break-glass): a write that would confer this power
 * is judged by the power it confers, never by the profile name. A direct
 * `--apply` never confers it; a contact gets it only through an operator
 * approval (`ravi permissions request full-access`), and an agent turn never
 * confers it by any command. The local operator terminal keeps one bootstrap
 * path: tagging a contact `permission-owner|admin|superadmin`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { CliExpectedError } from "../cli/expected-error.js";
import { currentConsoleInvocation } from "../sdk/gateway/console-context.js";
import type { TagDefinition } from "../tags/types.js";
import { contactSandboxModeOfValue } from "./contact-sandbox-mode.js";
import { normalizePermissionTag } from "./permission-tags.js";
import { confinedToSessionWorkspace } from "./source/hold.js";
import { ownerContactOfTurn, personContactOfTurn } from "./source/issued-marks.js";
import { capabilitiesReachShell } from "./source/shell-reach.js";

export interface CapabilityLike {
  permission: string;
  objectType: string;
  objectId: string;
}

/** Same set as ADMIN_PERMISSION_PROFILES (apply-grant.ts); kept here to avoid an import cycle, pinned by test. */
export const ADMIN_PROFILE_SLUGS: readonly string[] = ["permission-admin", "permission-owner", "permission-superadmin"];

export const BREAK_GLASS_CAPABILITIES: readonly string[] = ["admin:system:*", "execute:executable:*"];

// The storage layers (tag-db, contacts, router-db, contact-chat-grants) import
// this module, so it must not import them back at load time: scope.js reaches
// the provider registry and router-db. It is required lazily, on first call.
function scopeAgentId(): string | undefined {
  // The operator's terminal resolves the local default credential
  // (`~/.ravi/credentials.json`, an admin-bootstrap key bound to the
  // `bootstrap` identity) when no runtime context is set. That identity is the
  // operator's own key, not an agent turn: the same rule as
  // credentials/authorization.ts and voice/authority.ts. The same key presented
  // through the gateway carries no `contextOrigin` and stays an agent/remote caller.
  //
  // Only an interactive terminal counts. A full-access agent's shell may drop
  // its RAVI_* env (the Bash hook lets a superadmin do it) and resolve the same
  // file; its tool shell has no TTY, so it stays an agent here (Devin on #1051).
  const { getContext } = require("../cli/context.js") as typeof import("../cli/context.js");
  if (getContext()?.contextOrigin === "default-credential" && operatorTerminalIsInteractive()) return undefined;
  const { getScopeContext } = require("./scope.js") as typeof import("./scope.js");
  return getScopeContext()?.agentId ?? undefined;
}

/** The operator at a keyboard: stdin and stdout are both a terminal. Overridable for tests. */
let interactiveProbe: () => boolean = () => Boolean(process.stdin?.isTTY && process.stdout?.isTTY);

export function operatorTerminalIsInteractive(): boolean {
  return interactiveProbe();
}

/** Test seam: replace the TTY probe; returns a function that restores the real one. */
export function setInteractiveTerminalProbeForTests(probe: () => boolean): () => void {
  const previous = interactiveProbe;
  interactiveProbe = probe;
  return () => {
    interactiveProbe = previous;
  };
}

/** Capabilities a permission profile definition carries (same shapes as readPermissionTagCapabilities). */
function definitionCapabilities(definition: TagDefinition): CapabilityLike[] {
  const metadata = definition.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return [];
  const record = metadata as Record<string, unknown>;
  const permissions =
    record.permissions && typeof record.permissions === "object" && !Array.isArray(record.permissions)
      ? (record.permissions as Record<string, unknown>)
      : record;
  const values = Array.isArray(permissions.capabilities)
    ? permissions.capabilities
    : Array.isArray(record.permissionCapabilities)
      ? record.permissionCapabilities
      : [];
  return values.flatMap((value: unknown): CapabilityLike[] => {
    if (typeof value === "string") {
      const [permission, objectType, ...rest] = value.trim().split(":");
      const objectId = rest.join(":");
      return permission && objectType && objectId ? [{ permission, objectType, objectId }] : [];
    }
    if (value && typeof value === "object") {
      // Malformed metadata (numbers, nested objects) is ignored, as the provider does (review N11).
      const entry = value as Record<string, unknown>;
      const permission = typeof entry.permission === "string" ? entry.permission.trim() : "";
      const objectType = typeof entry.objectType === "string" ? entry.objectType.trim() : "";
      const objectId = typeof entry.objectId === "string" ? entry.objectId.trim() : "";
      return permission && objectType && objectId ? [{ permission, objectType, objectId }] : [];
    }
    return [];
  });
}

// The scope holds a token that is switched off when the approved body returns,
// so a continuation the body scheduled never sees an open approval.
// `kind` says what the owner approved: `grant` (a break-glass tag or grant) or
// `agent-contact-sandbox` (turning one agent's contact sandbox
// to `agent`). It is set by the function that opens the scope, never read from
// the approval id, so no id an outside caller supplies can widen the scope.
type ApprovedScopeKind = "grant" | "agent-contact-sandbox";
const approvedBreakGlassGrant = new AsyncLocalStorage<{ approval: string; kind: ApprovedScopeKind; active: boolean }>();

function approvalOpen(): boolean {
  return approvedBreakGlassGrant.getStore()?.active === true;
}

/**
 * Only a scope opened by `runApprovedAgentContactSandboxChange` (an
 * owner-approved `agent-contact-sandbox` request) lets the contact-sandbox
 * guard through. It reads the scope's typed `kind`, never the approval id: any
 * other approval (full access, a grant), whatever its id, does not open it.
 */
function contactSandboxApprovalOpen(): boolean {
  const store = approvedBreakGlassGrant.getStore();
  return store?.active === true && store.kind === "agent-contact-sandbox";
}

export const BREAK_GLASS_REQUEST_COMMAND =
  "ravi permissions request full-access --to contact:<id> --chat <chat-id> --agent <executor> --execute";

/**
 * `admin` on `system` with any object id counts: only `*` matches today, but a
 * definition is judged by intent, not by what the matcher happens to accept.
 * `execute:executable:*` counts only as the full wildcard; a pattern such as
 * `execute:executable:git*` is a narrow grant.
 */
export function isBreakGlassCapability(capability: CapabilityLike): boolean {
  const permission = capability.permission.trim().toLowerCase();
  const objectType = capability.objectType.trim().toLowerCase();
  const objectId = capability.objectId.trim();
  if (permission === "admin" && objectType === "system") return true;
  return permission === "execute" && objectType === "executable" && objectId === "*";
}

/**
 * A person's shell runs on the agent's operating-system user, with the executables the agent names (`bun`, `node`,
 * `cat`...): granting a contact the shell tool reaches what break-glass reaches. So a grant to a contact that reaches
 * `use:tool:Bash` (the exact tool, `use:tool:*`, a tool group holding it) counts as break-glass power at grant time:
 * only the operator terminal or an owner-approved grant writes it (review of #1565, B1). Once granted, the person keeps
 * the shell (rule of the operator, 28/12). An agent's own ceiling is not judged here.
 */
export function shellGrantReasons(capabilities: readonly CapabilityLike[]): string[] {
  // Break-glass reaches the shell too and is reported on its own; only what reaches the shell without it counts here.
  const asGranted = capabilities
    .filter((capability) => !isBreakGlassCapability(capability))
    .map((capability) => ({
      permission: capability.permission.trim().toLowerCase(),
      objectType: capability.objectType.trim().toLowerCase(),
      objectId: capability.objectId.trim(),
      source: "grant",
    }));
  return capabilitiesReachShell(asGranted) ? [SHELL_GRANT_REASON] : [];
}

export const SHELL_GRANT_REASON = "use:tool:Bash (the shell)";

/** The reasons that are break-glass power proper (the shell left out): what a contact merge never carries over. */
export function breakGlassOnlyReasons(reasons: readonly string[]): string[] {
  return reasons.filter((reason) => reason !== SHELL_GRANT_REASON);
}

/**
 * THE decision on a write that widens a contact's authority (review of #1565): break-glass power, and the shell. Every
 * writer asks it: the storage sinks (a new contact tag binding, a new chat binding of a grant scope tag, a new chat
 * grant, any change to a profile that reaches the shell before or after it), the command guards that give the good error first (`permissions allow`/`resolve`,
 * `contacts tag`, the contact changes that activate or re-identify a contact). Refused from an agent turn or a Console
 * invocation, outside an owner-approved grant. The operator terminal is never refused. The shell alone may also come
 * from the verified owner's own turn (rule of the operator, 28/12: whoever the owner gives the shell keeps it); break-glass
 * never does. Pinned by `contact-authority-writers.test.ts`.
 */
export function contactAuthorityWriteRefused(reasons: readonly string[]): boolean {
  if (reasons.length === 0 || approvalOpen() || !callerIsAgentOrRemote()) return false;
  return !(reasons.every((reason) => reason === SHELL_GRANT_REASON) && turnActsAsVerifiedOwner());
}

/** The turn is the verified owner's own (the issuer marks only the owner's turns), not held below the agent. */
function turnActsAsVerifiedOwner(): boolean {
  if (currentConsoleInvocation()) return false;
  const { getContext } = require("../cli/context.js") as typeof import("../cli/context.js");
  const context = getContext()?.context;
  const owner = ownerContactOfTurn(context?.metadata);
  return Boolean(owner) && owner === personContactOfTurn(context?.metadata) && !confinedToSessionWorkspace(context);
}

/** A definition's capabilities when it is a permission profile; null when it is absent or not a profile. */
function profileCapabilitiesOf(definition: TagDefinition | null | undefined): CapabilityLike[] | null {
  return definition && isPermissionProfileDefinition(definition) ? definitionCapabilities(definition) : null;
}

function capabilityKeys(capabilities: readonly CapabilityLike[]): string {
  return [
    ...new Set(
      capabilities.map(
        // Same normalization as the provider and the matcher: trim only, case kept (security lens N2, round 5).
        (capability) => `${capability.permission.trim()}:${capability.objectType.trim()}:${capability.objectId.trim()}`,
      ),
    ),
  ]
    .sort()
    .join("\n");
}

/**
 * THE predicate on a write to a permission profile (round 4 of the review of #1565, B1): a write that changes what a
 * profile confers (its capabilities, or whether it is a profile at all) while the profile reaches the shell before OR
 * after the write. Every contact holding the profile gets the change, so the write asks `contactAuthorityWriteRefused`:
 * adding an executable (`execute:executable:bun`) to a shell profile widens the shell as much as granting the shell.
 * `null` is "no profile" (absent, or a tag that is not a permission profile). Empty when nothing the shell reaches moves.
 */
export function profileShellWriteReasons(
  before: readonly CapabilityLike[] | null,
  after: readonly CapabilityLike[] | null,
): string[] {
  const reach = [...new Set([...shellGrantReasons(before ?? []), ...shellGrantReasons(after ?? [])])];
  if (reach.length === 0) return [];
  if (before && after && capabilityKeys(before) === capabilityKeys(after)) return [];
  return reach;
}

/** A stored profile's capabilities by slug (the definition under that exact slug), for the effective-set check. */
function storedProfileCapabilities(slug: string): CapabilityLike[] | null {
  const { dbGetTagDefinition } = require("../tags/tag-db.js") as typeof import("../tags/tag-db.js");
  return profileCapabilitiesOf(dbGetTagDefinition(slug));
}

/**
 * THE predicate on the contacts a write reaches (round 6 of the review of #1565): a contact's power is the union of
 * every profile, tag and grant it holds, so the write is judged on that union, before and after. If any contact the
 * write reaches has an effective authority that reaches the shell before OR after the write, the write asks
 * `contactAuthorityWriteRefused` (the owner's own turn or the terminal). No "did it grow" analysis: any change to the
 * authority of a contact that touches the shell needs the owner.
 */
export function contactsWriteShellReasons(
  writes: readonly import("./source/contact-shell-reach.js").ContactShellReachInput[],
): string[] {
  if (writes.length === 0) return [];
  const { contactReachesShell } =
    require("./source/contact-shell-reach.js") as typeof import("./source/contact-shell-reach.js");
  for (const write of writes) {
    if (
      contactReachesShell({ contactId: write.contactId }, storedProfileCapabilities) ||
      contactReachesShell(write, storedProfileCapabilities)
    ) {
      return [SHELL_GRANT_REASON];
    }
  }
  return [];
}

/** The shell the joined authority of several contacts reaches (a merge). */
export function contactsUnionShellReasons(contactIds: readonly string[]): string[] {
  const ids = [...new Set(contactIds.filter(Boolean))];
  if (ids.length < 2) return [];
  const { contactProfileSlugs } =
    require("./source/contact-shell-reach.js") as typeof import("./source/contact-shell-reach.js");
  const [first, ...rest] = ids;
  return contactsWriteShellReasons([{ contactId: first!, addedProfiles: rest.flatMap(contactProfileSlugs) }]);
}

/** Contacts holding a profile in any scope (the ones a change of its definition reaches). */
export function profileHolderContacts(slug: string): string[] {
  const { profileHolders } =
    require("./source/contact-shell-reach.js") as typeof import("./source/contact-shell-reach.js");
  return profileHolders(slug);
}

/** Whether a profile write changes what the profile confers (its capabilities, or being a profile at all). */
export function profileDefinitionChanges(
  before: readonly CapabilityLike[] | null,
  after: readonly CapabilityLike[] | null,
): boolean {
  if (before === null || after === null) return before !== after;
  return capabilityKeys(before) !== capabilityKeys(after);
}

/**
 * A write to a profile definition: the profile itself reaching the shell before or after, or, when what it confers
 * changes, any contact holding it whose effective authority reaches the shell before or after.
 */
export function profileWriteShellReasons(
  slug: string,
  before: readonly CapabilityLike[] | null,
  after: readonly CapabilityLike[] | null,
): string[] {
  const own = profileShellWriteReasons(before, after);
  if (own.length > 0) return own;
  if (!profileDefinitionChanges(before, after)) return [];
  return contactsWriteShellReasons(
    profileHolderContacts(slug).map((contactId) => ({ contactId, override: { slug, capabilities: after } })),
  );
}

/** `profileWriteShellReasons` over two stored definitions (the storage sink of `tag_definitions`). */
export function definitionWriteShellReasons(
  slug: string,
  before: TagDefinition | null | undefined,
  after: TagDefinition | null | undefined,
): string[] {
  return profileWriteShellReasons(slug, profileCapabilitiesOf(before), profileCapabilitiesOf(after));
}

/** A profile's capabilities as the provider reads them, for the command guard. */
export function permissionProfileCapabilities(definition: TagDefinition | null | undefined): CapabilityLike[] | null {
  return profileCapabilitiesOf(definition);
}

export function breakGlassCapabilities(capabilities: readonly CapabilityLike[]): string[] {
  return capabilities
    .filter(isBreakGlassCapability)
    .map((capability) => `${capability.permission}:${capability.objectType}:${capability.objectId}`);
}

export function isAdminProfileSlug(slug: string): boolean {
  // Same spelling the contact-policy provider reads (`Admin.`, `permission_owner`).
  const normalized = normalizePermissionTag(slug);
  return normalized ? ADMIN_PROFILE_SLUGS.includes(normalized) : false;
}

/**
 * What break-glass power a profile confers: its admin name, or the
 * break-glass capabilities among the ones it would carry. Empty when none.
 */
export function profileBreakGlassReasons(slug: string, capabilities: readonly CapabilityLike[]): string[] {
  const reasons = breakGlassCapabilities(capabilities);
  if (isAdminProfileSlug(slug)) reasons.unshift(`${normalizePermissionTag(slug)} (admin profile)`);
  return [...new Set(reasons)];
}

/** Break-glass power a stored permission tag confers (admin name or its capabilities). */
export function tagDefinitionBreakGlassReasons(slug: string, definition: TagDefinition | null | undefined): string[] {
  const isPermissionDefinition = isPermissionProfileDefinition(definition);
  const capabilities = isPermissionDefinition && definition ? definitionCapabilities(definition) : [];
  // A tag binds a contact, so the shell counts here too.
  return [...new Set([...profileBreakGlassReasons(slug, capabilities), ...shellGrantReasons(capabilities)])];
}

/** A permission profile definition, judged after the casing the tag store applies. */
export function isPermissionProfileDefinition(
  definition: { kind?: string | null; source?: string | null } | null | undefined,
): boolean {
  return (
    definition?.kind?.trim().toLowerCase() === "system" && definition.source?.trim().toLowerCase() === "permissions"
  );
}

/**
 * The caller is an agent turn or a Console invocation, as opposed to the local
 * operator terminal. Holding admin does not change this: a full-access agent
 * is still an agent and never confers break-glass power to anyone.
 */
export function callerIsAgentOrRemote(): boolean {
  if (currentConsoleInvocation()) return true;
  return Boolean(scopeAgentId());
}

interface AgentPermissionsConfigLike {
  profile?: string | null;
  capabilities?: ReadonlyArray<string | Partial<CapabilityLike>> | null;
  /** The stored value, raw: read only through `contactSandboxModeOfValue`. */
  contactSandbox?: unknown;
}

/** The runtime's own rule (contact-sandbox-mode.ts): what turns the sandbox on is what this guard protects. */
function contactSandboxModeOf(config: AgentPermissionsConfigLike | null | undefined): "agent" | "restricted" {
  return contactSandboxModeOfValue(config?.contactSandbox);
}

/** Break-glass an agent runtime config carries: the full-access profile or break-glass capabilities. */
export function agentConfigBreakGlassReasons(
  config: AgentPermissionsConfigLike | null | undefined,
  mode: "effective" | "stored" = "effective",
): string[] {
  if (!config) return [];
  const profile = String(config.profile ?? "")
    .trim()
    .toLowerCase();
  // chat-only drops every capability at runtime, so it confers nothing EFFECTIVE.
  // What it stores still counts ("stored"): another profile change would wake it.
  if (profile === "chat-only" && mode === "effective") return [];
  // The contact sandbox is off by default (contact turns run in the agent's own sandbox), so
  // `contactSandbox: "agent"` is no longer break-glass of its own: every agent has it.
  const reasons = profile === "full-access" ? ["full-access"] : [];
  const capabilities = (config.capabilities ?? []).flatMap((value): CapabilityLike[] => {
    if (typeof value === "string") {
      const [permission, objectType, ...rest] = value.split(":");
      const objectId = rest.join(":");
      return permission && objectType && objectId ? [{ permission, objectType, objectId }] : [];
    }
    return typeof value?.permission === "string" &&
      typeof value.objectType === "string" &&
      typeof value.objectId === "string" &&
      value.permission &&
      value.objectType &&
      value.objectId
      ? [{ permission: value.permission, objectType: value.objectType, objectId: value.objectId }]
      : [];
  });
  return [...new Set([...reasons, ...breakGlassCapabilities(capabilities)])];
}

/**
 * Refuse, from an agent turn or a Console invocation, raising ANOTHER agent to
 * break-glass by any writer of agent runtime permissions (`agents permissions`,
 * `agents set <id> defaults`, a Library install/update profile). Lowering or
 * keeping power is never refused; the operator terminal is not refused. An
 * agent's own ceiling is out of this check (spec permissions/break-glass).
 */
/**
 * Leaving an explicit `contactSandbox: "restricted"` hands an agent's disk to the people who talk to it.
 * The contact sandbox is off by default, so only an agent the operator restricted on purpose has
 * something to lose here. That power is not the agent's own, so the usual exits do not apply: an agent
 * that already holds break-glass, or an agent changing itself, is still refused. Only the operator
 * terminal lifts it, or the owner's approval of that exact change
 * (`ravi permissions request contact-sandbox --to agent:<id> --execute`); no other approval opens it.
 * Turning the sandbox on (restricted) is never refused.
 */
export function assertContactSandboxChangeAllowed(
  action: string,
  targetAgentId: string,
  before: AgentPermissionsConfigLike | null | undefined,
  after: AgentPermissionsConfigLike | null | undefined,
): void {
  if (contactSandboxModeOf(after) !== "agent" || contactSandboxModeOf(before) === "agent") return;
  // Only the operator terminal, or the owner's approval of this exact change (an `agent-contact-sandbox`
  // request): no other approval opens it.
  if (contactSandboxApprovalOpen()) return;
  if (!callerIsAgentOrRemote()) return;
  throw new CliExpectedError(
    `${action}: lifting contactSandbox restricted on ${targetAgentId} gives the agent's disk to its contacts and is for the operator terminal; no agent lifts it, for itself or another agent.`,
    "FULL_ACCESS_APPROVAL_REQUIRED",
    3,
    `Ask the owner to approve it, in the channel where they are: ravi permissions request contact-sandbox --to agent:${targetAgentId} --execute`,
  );
}

export function assertAgentBreakGlassRaiseAllowed(
  action: string,
  targetAgentId: string,
  before: AgentPermissionsConfigLike | null | undefined,
  after: AgentPermissionsConfigLike | null | undefined,
  options: { warnOperator?: boolean } = {},
): void {
  assertContactSandboxChangeAllowed(action, targetAgentId, before, after);
  // An agent that already holds break-glass effectively keeps it; nothing to judge.
  if (agentConfigBreakGlassReasons(before, "effective").length > 0) return;
  // Refused: break-glass becomes effective (a raise, or a dormant one woken by a
  // profile change), or new break-glass is stored even dormant (chat-only with
  // admin:system:* planted for a later profile change to wake). Adjusting an
  // agent that already stores the same dormant break-glass is not refused.
  const storedBefore = new Set(agentConfigBreakGlassReasons(before, "stored"));
  const newlyStored = agentConfigBreakGlassReasons(after, "stored").filter((reason) => !storedBefore.has(reason));
  const effectiveAfter = agentConfigBreakGlassReasons(after, "effective");
  const raised = [...new Set([...effectiveAfter, ...newlyStored])];
  if (raised.length === 0) return;
  if (approvalOpen()) return;
  if (!callerIsAgentOrRemote()) {
    // The operator may do it; say so when it wakes something that was dormant.
    // Only the storage sink warns: command pre-checks and dry runs stay quiet.
    if (options.warnOperator === false) return;
    warnOperatorBreakGlass(
      `waking dormant break-glass on agent ${targetAgentId}`,
      effectiveAfter.filter((reason) => storedBefore.has(reason)),
    );
    return;
  }
  if (scopeAgentId() === targetAgentId) return;
  throw new CliExpectedError(
    `${action}: raising agent ${targetAgentId} to break-glass (${raised.join(", ")}) needs the owner's approval; an agent never raises another agent on its own.`,
    "FULL_ACCESS_APPROVAL_REQUIRED",
    3,
    `Ask the owner to approve it, in the channel where they are: ravi permissions request full-access --to agent:${targetAgentId} --execute`,
  );
}

/**
 * A preview (dry-run) of a write that break-glass would refuse is still a
 * preview: it is read-only, so it must show the plan and say that applying it
 * needs the operator, instead of failing as if the write had been attempted
 * (Console bug 91c4bcf9). Runs the same check the write runs and returns its
 * refusal; any other error still throws. Never use it on the write path.
 */
export function previewBreakGlassRefusal(check: () => void): CliExpectedError | null {
  try {
    check();
    return null;
  } catch (error) {
    if (error instanceof CliExpectedError && error.code === "FULL_ACCESS_APPROVAL_REQUIRED") return error;
    throw error;
  }
}

/**
 * Plan fields a refused preview carries. Flat, typed keys so the remote relay
 * keeps them (remote-gateway.ts projects plan keys by suffix and value shape).
 * `owner-request`: the owner approves it in their channel (`permissions request`);
 * `operator-terminal`: only the host terminal applies it today.
 */
export function breakGlassPreviewPlanFields(mode: "operator-terminal" | "owner-request" = "operator-terminal"): {
  approvalRequired: true;
  approvalMode: "operator-terminal" | "owner-request";
} {
  return { approvalRequired: true, approvalMode: mode };
}

/**
 * Run writes that an operator approval authorized (an approved
 * `permissions request`, a denial approval card). Inside it, the storage sinks
 * accept a break-glass tag or grant; nothing else opens them for an agent.
 */
export function runApprovedBreakGlassGrant<T>(
  approval: string,
  fn: () => T extends PromiseLike<unknown> ? never : T,
): T {
  return runApprovedScope(approval, "grant", fn);
}

/**
 * Run the write of an owner-approved `agent-contact-sandbox` request: the only
 * scope that opens the contact-sandbox guard. Also opens the storage sinks, as
 * any approved scope does.
 */
export function runApprovedAgentContactSandboxChange<T>(
  requestId: string,
  fn: () => T extends PromiseLike<unknown> ? never : T,
): T {
  return runApprovedScope(requestId, "agent-contact-sandbox", fn);
}

function runApprovedScope<T>(
  approval: string,
  kind: ApprovedScopeKind,
  fn: () => T extends PromiseLike<unknown> ? never : T,
): T {
  // The scope must close when fn returns: an async body would let every
  // continuation after an await inherit an open approval (review N7).
  const token = { approval, kind, active: true };
  try {
    return approvedBreakGlassGrant.run(token, () => {
      const result = fn() as T;
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new Error("runApprovedBreakGlassGrant: the approved body must be synchronous.");
      }
      return result;
    });
  } finally {
    token.active = false;
  }
}

/**
 * Tell the operator, on stderr, when a write from the terminal wakes or grants
 * break-glass that an agent would have been refused: a dormant agent config
 * becoming effective, or a contact holding break-glass being activated.
 */
export function warnOperatorBreakGlass(action: string, reasons: readonly string[]): void {
  if (reasons.length === 0 || approvalOpen() || callerIsAgentOrRemote()) return;
  process.stderr.write(
    `warning: ${action} gives break-glass power (${[...new Set(reasons)].join(", ")}). Undo it if that was not intended.\n`,
  );
}

/**
 * The storage-level guard (spec permissions/break-glass, "sinks"). Every new
 * contact tag binding and every new contact chat grant passes here, whatever
 * command or code path wrote it. Break-glass power is refused from an agent
 * turn or a Console invocation unless the write runs inside an approved grant.
 * Command guards give the good error first; this one is what holds.
 */
export function assertBreakGlassStoreWrite(action: string, reasons: readonly string[]): void {
  if (!contactAuthorityWriteRefused(reasons)) return;
  if (breakGlassOnlyReasons(reasons).length === 0) {
    throw new CliExpectedError(
      `${action}: this write reaches ${SHELL_GRANT_REASON}, so whoever holds it gets the agent's executables; only the owner writes it.`,
      "FULL_ACCESS_APPROVAL_REQUIRED",
      3,
      "Nothing was written. The owner gives the shell from their own turn or from the operator terminal; no other agent turn can.",
    );
  }
  throw new CliExpectedError(
    `${action}: writing ${[...new Set(reasons)].join(", ")} confers break-glass power; only an approved request or the operator terminal writes it.`,
    "FULL_ACCESS_APPROVAL_REQUIRED",
    3,
    `Break-glass reaches a contact only through operator approval: ${BREAK_GLASS_REQUEST_COMMAND}`,
  );
}

/**
 * Break-glass a tag or profile slug confers, read the way the contact-policy
 * provider reads it: admin names in any spelling, and the definition stored
 * under the normalized slug (`permission.legacy.root` is read as
 * `permission-legacy-root`) as well as under the spelling given.
 */
export function slugBreakGlassReasons(raw: string, lookup: (slug: string) => TagDefinition | null): string[] {
  const given = raw.trim().toLowerCase();
  const normalized = normalizePermissionTag(raw) ?? given;
  const slugs = [...new Set([normalized, given].filter(Boolean))];
  return [...new Set(slugs.flatMap((slug) => tagDefinitionBreakGlassReasons(slug, lookup(slug))))];
}

/**
 * Break-glass a chat grant's profile confers, read the way the provider reads
 * grants: the slug exactly as stored (admin names and the definition under that
 * slug), with no spelling normalization. Tags are read normalized; grants are not.
 */
export function grantProfileBreakGlassReasons(
  profileSlug: string,
  lookup: (slug: string) => TagDefinition | null,
): string[] {
  const slug = profileSlug.trim();
  const reasons = ADMIN_PROFILE_SLUGS.includes(slug) ? [`${slug} (admin profile)`] : [];
  const definition = lookup(slug);
  const capabilities =
    isPermissionProfileDefinition(definition) && definition ? definitionCapabilities(definition) : [];
  // A chat grant is a contact's, so the shell counts here too.
  return [...new Set([...reasons, ...breakGlassCapabilities(capabilities), ...shellGrantReasons(capabilities)])];
}
