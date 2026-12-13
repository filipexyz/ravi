import type { ContextCapability } from "../router/router-db.js";
import { dbGetAgent } from "../router/router-db.js";
import * as routerDb from "../router/router-db.js";
import type { AgentConfig } from "../router/types.js";
import { BREAK_GLASS_CAPABILITIES, isBreakGlassCapability } from "./break-glass.js";
import { canWithCapabilities } from "./capability-snapshot.js";
import { contactSandboxModeOfValue } from "./contact-sandbox-mode.js";
import type { PermissionProvider, PermissionProviderDecision, PermissionProviderRequest } from "./provider-types.js";

export const AGENT_RUNTIME_PERMISSIONS_DEFAULTS_KEY = "runtimePermissions";
export const AGENT_RUNTIME_PERMISSION_PROFILES = ["bootstrap", "chat-only", "explicit-only", "full-access"] as const;
export const AGENT_RUNTIME_PERMISSION_CLEAR_ALIASES = ["none", "clear", "off"] as const;

export type AgentRuntimePermissionProfile = (typeof AGENT_RUNTIME_PERMISSION_PROFILES)[number];

export interface AgentRuntimePermissionsConfig {
  profile?: AgentRuntimePermissionProfile;
  capabilities?: Array<string | Partial<ContextCapability>>;
  /**
   * How a contact turn (a person held below the agent) runs on the codex provider.
   * Absent or "agent" = the agent's own sandbox and approval policy: the contact gets
   * the agent's write power on disk (apply_patch); every ravi call is still bounded by
   * the contact's ceiling at the gateway. "restricted" = a read-only, network-less
   * sandbox, only when the agent says so explicitly. Off by default since 02/12 (Luís:
   * "temos que desativar o sandbox. ele não funciona."); it never turns on as a side
   * effect of a chat grant.
   */
  contactSandbox?: AgentContactSandboxMode;
}

export const AGENT_CONTACT_SANDBOX_MODES = ["agent", "restricted"] as const;
export type AgentContactSandboxMode = (typeof AGENT_CONTACT_SANDBOX_MODES)[number];

/**
 * The contact sandbox mode an agent runs with. Only an explicit "restricted" turns
 * the contact sandbox on; nothing stored means "agent".
 */
export function agentContactSandboxMode(
  config: AgentRuntimePermissionsConfig | null | undefined,
): AgentContactSandboxMode {
  return config?.contactSandbox === "restricted" ? "restricted" : "agent";
}

/** True when the agent's contact turns run in the agent's own codex sandbox (the default). */
export function agentContactSandboxIsAgent(config: AgentRuntimePermissionsConfig | null | undefined): boolean {
  return agentContactSandboxMode(config) === "agent";
}

export function formatAgentRuntimePermissionProfileChoices(): string {
  return "bootstrap, chat-only, explicit-only, full-access, none";
}

export function isChatOnlyRuntimePermissions(config: AgentRuntimePermissionsConfig | null | undefined): boolean {
  return config?.profile === "chat-only";
}

export function isChatOnlyAgent(agentId: string | null | undefined): boolean {
  const id = agentId?.trim();
  if (!id) return false;
  return isChatOnlyRuntimePermissions(readAgentRuntimePermissionsConfig(id));
}

/**
 * explicit-only: the agent holds exactly its explicit capabilities. Unlike
 * chat-only it keeps them; unlike bootstrap it gets no birth floor (no tool:*,
 * no default executables such as bun/cat/xargs). For agents serving people the
 * operator does not fully trust: a public chat agent granted only
 * `use:tool:Bash` plus the CLI groups it needs cannot read files or run code.
 */
export function isExplicitOnlyRuntimePermissions(config: AgentRuntimePermissionsConfig | null | undefined): boolean {
  return config?.profile === "explicit-only";
}

/** True when the runtime-bootstrap birth floor must not be added for this agent. */
export function suppressesRuntimeBootstrap(agentId: string | null | undefined): boolean {
  const id = agentId?.trim();
  if (!id) return false;
  const config = readAgentRuntimePermissionsConfig(id);
  return isChatOnlyRuntimePermissions(config) || isExplicitOnlyRuntimePermissions(config);
}

export function isToolOrExecCapability(capability: Pick<ContextCapability, "permission" | "objectType">): boolean {
  if (capability.permission === "use" && (capability.objectType === "tool" || capability.objectType === "toolgroup")) {
    return true;
  }
  return (
    capability.permission === "execute" && (capability.objectType === "group" || capability.objectType === "executable")
  );
}

export function hasToolOrExecAuthority(
  capabilities: Array<Pick<ContextCapability, "permission" | "objectType">>,
): boolean {
  return capabilities.some(isToolOrExecCapability);
}

export const agentDefaultCapabilitiesProvider: PermissionProvider = {
  id: "agent-default-capabilities",
  version: "agent-defaults/v1",
  required: true,
  supports() {
    return false;
  },
  authorize(request) {
    return notApplicableDecision(request);
  },
  materializeCapabilities(subject, options) {
    if (subject.type === "agent") {
      return materializeAgentDefaultCapabilities(subject.id, {
        source: `agent-default-capabilities:agent:${subject.id}`,
      });
    }

    const executorAgentId = options?.executorAgentId?.trim();
    if (subject.type === "automation" && executorAgentId) {
      return materializeAgentDefaultCapabilities(executorAgentId, {
        source: `agent-default-capabilities:automation:${subject.id}:agent:${executorAgentId}`,
      });
    }

    return [];
  },
};

export function normalizeAgentRuntimePermissionProfile(value: unknown): AgentRuntimePermissionProfile | "none" | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if ((AGENT_RUNTIME_PERMISSION_CLEAR_ALIASES as readonly string[]).includes(normalized)) return "none";
  return AGENT_RUNTIME_PERMISSION_PROFILES.includes(normalized as AgentRuntimePermissionProfile)
    ? (normalized as AgentRuntimePermissionProfile)
    : null;
}

export function buildAgentRuntimePermissionsDefaults(
  defaults: Record<string, unknown> | null | undefined,
  config: AgentRuntimePermissionsConfig | null,
): Record<string, unknown> | null {
  const next = { ...(defaults ?? {}) };
  if (config) {
    next[AGENT_RUNTIME_PERMISSIONS_DEFAULTS_KEY] = compactRuntimePermissionsConfig(config);
  } else {
    delete next[AGENT_RUNTIME_PERMISSIONS_DEFAULTS_KEY];
  }
  return Object.keys(next).length > 0 ? next : null;
}

export function readAgentRuntimePermissionsConfig(agentId: string): AgentRuntimePermissionsConfig | null {
  const agent = dbGetAgent(agentId);
  if (!agent?.defaults) return null;
  return getAgentRuntimePermissionsConfigFromDefaults(agent.defaults);
}

export function getAgentRuntimePermissionsConfigFromDefaults(
  defaults: Record<string, unknown> | null | undefined,
): AgentRuntimePermissionsConfig | null {
  if (!defaults) return null;
  return normalizeAgentRuntimePermissionsConfig(defaults[AGENT_RUNTIME_PERMISSIONS_DEFAULTS_KEY]);
}

export function materializeAgentDefaultCapabilities(
  agentId: string,
  options: { source?: string } = {},
): ContextCapability[] {
  const config = readAgentRuntimePermissionsConfig(agentId);
  if (!config) return [];
  // chat-only is a zero-authority ceiling. Persist the sentinel in store, but
  // do not reintroduce tool/exec grants through explicit leftovers or profile
  // expansion. Introspection-only leftovers stay out of the effective snapshot.
  if (isChatOnlyRuntimePermissions(config)) return [];

  const source = options.source ?? `agent-default-capabilities:agent:${agentId}`;
  return dedupeCapabilities([
    ...materializeAgentRuntimeProfileCapabilities(config.profile, source),
    ...explicitCapabilities(config.capabilities, source),
  ]);
}

export const materializeAgentRuntimePermissionCapabilities = materializeAgentDefaultCapabilities;

export function ensureAgentRuntimeCapability(
  agentId: string,
  capability: Pick<ContextCapability, "permission" | "objectType" | "objectId">,
  options: {
    /**
     * Coverage by a break-glass wildcard (admin:system:*, execute:executable:*) does not count: the capability is written
     * explicitly unless it is itself that break-glass entry. A grant then outlives the break-glass and shows in the
     * inventory, instead of reporting "already includes" with nothing written (the `permissions allow --to agent` path).
     */
    explicitOverBreakGlass?: boolean;
    /** Answer what an ensure would do without writing (the `allow` preview). */
    dryRun?: boolean;
    /**
     * Preview only: entries the same plan would have written before this one. The preview answers against the ceiling
     * as the apply will see it, so a capability an earlier item of the plan covers is not promised as a write.
     */
    plannedCapabilities?: ReadonlyArray<Pick<ContextCapability, "permission" | "objectType" | "objectId">>;
  } = {},
): {
  changed: boolean;
  agent: AgentConfig | null;
  runtimePermissions: AgentRuntimePermissionsConfig | null;
  /** Written although a break-glass wildcard the agent holds already reached it. */
  coveredByBreakGlass?: boolean;
  /** Of `coveredByBreakGlass`: only the agent's `full-access` profile reached it, no explicit entry did. */
  coveredByProfile?: boolean;
  /** Of `coveredByBreakGlass`: an explicit break-glass entry and the `full-access` profile both reached it. */
  coveredByProfileToo?: boolean;
  /** Preview only: covered because an earlier item of the same plan would write a covering entry. */
  coveredByPlan?: boolean;
  /** Already stored as asked, but the agent's own deny_* withholds it: nothing written, the deny still applies. */
  presentButWithheld?: boolean;
  /** Not written: a named entry under a break-glass wildcard the agent holds (see `namesUnderBreakGlass`). */
  keptBehindBreakGlass?: boolean;
} {
  const agent = dbGetAgent(agentId);
  if (!agent) {
    return { changed: false, agent: null, runtimePermissions: null };
  }

  const normalizedCapability = normalizeCapabilityInput(capability);
  if (!normalizedCapability) {
    return {
      changed: false,
      agent,
      runtimePermissions: getAgentRuntimePermissionsConfigFromDefaults(agent.defaults),
    };
  }

  const current = getAgentRuntimePermissionsConfigFromDefaults(agent.defaults);
  const storedCapabilities = explicitCapabilities(current?.capabilities, "existing").map(stripCapabilitySource);
  // A preview counts what earlier items of the same plan would have written, as the apply will.
  const existingCapabilities = options.dryRun
    ? [
        ...storedCapabilities,
        ...(options.plannedCapabilities ?? []).flatMap((planned) => {
          const normalized = normalizeCapabilityInput(planned);
          return normalized ? [stripCapabilitySource(normalized)] : [];
        }),
      ]
    : storedCapabilities;
  // What the agent holds also through its profile (`full-access` expands to the break-glass wildcards and to
  // use:skill:*, use:tool:*, use:toolgroup:*). It only tells whether break-glass reached the capability, never that the
  // capability is already there: the profile can be taken away, and an explicit grant must outlive it.
  const profileCapabilities = options.explicitOverBreakGlass
    ? materializeAgentRuntimeProfileCapabilities(current?.profile, "existing").map(stripCapabilitySource)
    : [];
  const heldCapabilities = [...existingCapabilities, ...profileCapabilities];
  // Every decision below reads the capability in one spelling: the canonical one (permission and type in lower case,
  // as the break-glass classifier reads them). A spelling variant (`Execute:executable:git-status`) is then covered,
  // denied, or held back exactly as the canonical entry is, and only a real break-glass source explains a hold. What
  // is written, when something is, stays as asked.
  const decision: Pick<ContextCapability, "permission" | "objectType" | "objectId"> = options.explicitOverBreakGlass
    ? {
        permission: normalizedCapability.permission.toLowerCase(),
        objectType: normalizedCapability.objectType.toLowerCase(),
        objectId: normalizedCapability.objectId,
      }
    : normalizedCapability;
  // Only explicit entries cover. A break-glass entry covers only itself: any other one (admin:system:* for an
  // execute:executable:* request too) is set aside, and the identical explicit entry still counts, so it is not
  // written twice.
  const ordinaryOf = (capabilities: ContextCapability[]) =>
    options.explicitOverBreakGlass
      ? capabilities.filter((existing) => !isBreakGlassCapability(existing) || sameCapability(existing, decision))
      : capabilities;
  // The one evaluation site: in the decision spelling, or (for idempotency only) as asked.
  const covers = (
    capabilities: ContextCapability[],
    spelling: Pick<ContextCapability, "permission" | "objectType" | "objectId"> = decision,
  ) => canWithCapabilities(capabilities, spelling.permission, spelling.objectType, spelling.objectId);
  // Presence is not coverage. An entry stored exactly as asked is already there: a repeat writes nothing, even when
  // the matcher answers "not covered" because the agent's own deny_* withholds it (a deny on an object `*` holds
  // against the explicit entry too). The deny is kept and still applies.
  const presentAsAsked = (capabilities: ContextCapability[]) =>
    capabilities.some((existing) => sameCapability(existing, normalizedCapability));
  // Covered in the canonical spelling, or as asked: an entry stored in the same spelling as the request (a variant
  // pattern before a variant name) covers it too. Entries are never read in another spelling than their own, so a
  // variant stored entry never hides a canonical request.
  const coveredIn = (capabilities: ContextCapability[]) =>
    presentAsAsked(capabilities) ||
    covers(ordinaryOf(capabilities)) ||
    covers(ordinaryOf(capabilities), normalizedCapability);
  const alreadyCovered = coveredIn(existingCapabilities);
  // Present, yet withheld by the agent's own deny: reported as such, never written again. Withheld is read as asked
  // (the stored entry is denied) or in the decision spelling (a deny still holds the canonical capability back even
  // with that entry in place), so the explanation does not depend on the case of the request.
  const presentButWithheld =
    alreadyCovered &&
    presentAsAsked(existingCapabilities) &&
    (!covers(existingCapabilities, normalizedCapability) ||
      !covers([...existingCapabilities, { ...decision, source: "decision" }], decision));
  const coveredByPlan = alreadyCovered && options.dryRun === true && !coveredIn(storedCapabilities);
  const coveredByBreakGlass = !alreadyCovered && options.explicitOverBreakGlass === true && covers(heldCapabilities);
  const coveredByProfile = coveredByBreakGlass && !covers(existingCapabilities);
  const coveredByProfileToo = coveredByBreakGlass && !coveredByProfile && covers(profileCapabilities);
  // A named entry under a break-glass wildcard (`execute:executable:ssh`) is never written over that wildcard: a
  // person's turn holds the wildcard back but would let the explicit entry through, so writing it would open the
  // command to every person with no chat grant, whoever asked for it. It stays reachable only through the wildcard.
  const keptBehindBreakGlass = coveredByBreakGlass && namesUnderBreakGlass(decision);
  // Covered, or kept behind break-glass: nothing to write. A preview answers what the write would be and stops here.
  if (alreadyCovered || keptBehindBreakGlass || options.dryRun) {
    const changed = !alreadyCovered && !keptBehindBreakGlass;
    return {
      changed,
      agent,
      runtimePermissions: current,
      coveredByBreakGlass,
      coveredByProfile,
      coveredByProfileToo,
      coveredByPlan,
      presentButWithheld,
      keptBehindBreakGlass,
    };
  }

  const nextConfig: AgentRuntimePermissionsConfig = {
    ...(current ?? {}),
    capabilities: [...storedCapabilities, normalizedCapability],
  };
  const nextDefaults = buildAgentRuntimePermissionsDefaults(agent.defaults, nextConfig);
  const updated = routerDb.dbRebaseAgentDefaults(agentId, agent.defaults, nextDefaults);
  return {
    changed: true,
    agent: updated,
    runtimePermissions: nextConfig,
    coveredByBreakGlass,
    coveredByProfile,
    coveredByProfileToo,
  };
}

export function ensureAgentCanViewAgent(agentId: string | null | undefined, targetAgentId: string): boolean {
  const owner = agentId?.trim();
  const target = targetAgentId.trim();
  if (!owner || !target) return false;
  return ensureAgentRuntimeCapability(owner, { permission: "view", objectType: "agent", objectId: target }).changed;
}

export function ensureAgentCanViewAllAgents(agentId: string | null | undefined): boolean {
  const owner = agentId?.trim();
  if (!owner) return false;
  return ensureAgentRuntimeCapability(owner, { permission: "view", objectType: "agent", objectId: "*" }).changed;
}

function normalizeAgentRuntimePermissionsConfig(value: unknown): AgentRuntimePermissionsConfig | null {
  if (typeof value === "string") {
    const profile = normalizeAgentRuntimePermissionProfile(value);
    return profile && profile !== "none" ? { profile } : null;
  }
  if (!isRecord(value)) return null;

  const profile = normalizeAgentRuntimePermissionProfile(value.profile);
  const capabilities = Array.isArray(value.capabilities)
    ? value.capabilities.flatMap((capability) => {
        const normalized = normalizeCapabilityInput(capability);
        return normalized ? [normalized] : [];
      })
    : undefined;

  const config: AgentRuntimePermissionsConfig = {};
  if (profile && profile !== "none") config.profile = profile;
  if (capabilities?.length) config.capabilities = capabilities;
  // One rule with the break-glass guard and the sink (contact-sandbox-mode.ts): an unknown stored
  // value keeps the contact sandbox (fail closed).
  if (value.contactSandbox === "agent") config.contactSandbox = "agent";
  else if (contactSandboxModeOfValue(value.contactSandbox) === "restricted") config.contactSandbox = "restricted";
  return Object.keys(config).length > 0 ? config : null;
}

function compactRuntimePermissionsConfig(config: AgentRuntimePermissionsConfig): AgentRuntimePermissionsConfig {
  return {
    ...(config.profile ? { profile: config.profile } : {}),
    ...(config.capabilities?.length ? { capabilities: config.capabilities } : {}),
    ...(config.contactSandbox === "agent" || config.contactSandbox === "restricted"
      ? { contactSandbox: config.contactSandbox }
      : {}),
  };
}

/** Shared expansion for agent defaults and provider-owned profile grants. */
export function materializeAgentRuntimeProfileCapabilities(
  profile: AgentRuntimePermissionProfile | undefined,
  source: string,
): ContextCapability[] {
  if (profile !== "full-access") return [];
  // Break-glass: admin remains the snapshot short-circuit, but Bash PreToolUse
  // and turn inspection also need an explicit execute/use ceiling so operators
  // can see `execute:executable:*` (and `use:skill:*`: every skill Ravi knows)
  // on materialized agent and turn contexts.
  return [
    {
      permission: "admin",
      objectType: "system",
      objectId: "*",
      source,
    },
    {
      permission: "execute",
      objectType: "executable",
      objectId: "*",
      source,
    },
    {
      permission: "use",
      objectType: "tool",
      objectId: "*",
      source,
    },
    {
      permission: "use",
      objectType: "toolgroup",
      objectId: "*",
      source,
    },
    {
      permission: "use",
      objectType: "skill",
      objectId: "*",
      source,
    },
  ];
}

function explicitCapabilities(
  values: AgentRuntimePermissionsConfig["capabilities"],
  source: string,
): ContextCapability[] {
  return (values ?? []).flatMap((value) => {
    const capability = normalizeCapabilityInput(value);
    return capability ? [{ ...capability, source }] : [];
  });
}

function normalizeCapabilityInput(value: string | Partial<ContextCapability> | unknown): ContextCapability | null {
  if (typeof value === "string") {
    const parts = value.split(":");
    if (parts.length < 3) return null;
    const [permission, objectType, ...objectIdParts] = parts;
    return normalizeCapabilityObject({
      permission,
      objectType,
      objectId: objectIdParts.join(":"),
    });
  }
  if (isRecord(value)) {
    return normalizeCapabilityObject(value);
  }
  return null;
}

function normalizeCapabilityObject(value: Record<string, unknown>): ContextCapability | null {
  const permission = cleanString(value.permission);
  const objectType = cleanString(value.objectType);
  const objectId = cleanString(value.objectId);
  if (!permission || !objectType || !objectId) return null;
  return { permission, objectType, objectId };
}

function stripCapabilitySource(capability: ContextCapability): ContextCapability {
  return {
    permission: capability.permission,
    objectType: capability.objectType,
    objectId: capability.objectId,
  };
}

function dedupeCapabilities(capabilities: ContextCapability[]): ContextCapability[] {
  const seen = new Set<string>();
  const result: ContextCapability[] = [];
  for (const capability of capabilities) {
    const key = `${capability.permission}:${capability.objectType}:${capability.objectId}:${capability.source ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(capability);
  }
  return result;
}

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function notApplicableDecision(request: PermissionProviderRequest): PermissionProviderDecision {
  return {
    decision: "not_applicable",
    allowed: false,
    providerId: agentDefaultCapabilitiesProvider.id,
    providerVersion: agentDefaultCapabilitiesProvider.version,
    reasonCode: "agent_default_capabilities_materializer_only",
    permission: request.permission,
    objectType: request.objectType,
    objectId: request.objectId,
    ...(request.subject ? { subject: request.subject } : {}),
  };
}

function sameCapability(
  left: Pick<ContextCapability, "permission" | "objectType" | "objectId">,
  right: Pick<ContextCapability, "permission" | "objectType" | "objectId">,
): boolean {
  return (
    left.permission === right.permission && left.objectType === right.objectType && left.objectId === right.objectId
  );
}

/**
 * A named entry under a break-glass wildcard: `execute:executable:ssh` under `execute:executable:*`, or
 * `admin:system:users` under `admin:system:*`. A person's turn holds the wildcard back with a `deny_*` but lets an
 * explicit, named entry through, so writing it would open that one power to every person with no chat grant who talks
 * to the agent. The wildcard itself is never named.
 */
export function namesUnderBreakGlass(
  capability: Pick<ContextCapability, "permission" | "objectType" | "objectId">,
): boolean {
  // Read the way `isBreakGlassCapability` reads it (trimmed, permission and type in lower case), so a spelling variant
  // (`Execute:executable:ssh`) is held back too instead of being written as an entry a later reader might normalize.
  const permission = capability.permission.trim().toLowerCase();
  const objectType = capability.objectType.trim().toLowerCase();
  if (capability.objectId.trim() === "*") return false;
  return BREAK_GLASS_CAPABILITIES.some((entry) => {
    const [wildPermission, wildType, wildId] = entry.split(":");
    return wildId === "*" && wildPermission === permission && wildType === objectType;
  });
}
