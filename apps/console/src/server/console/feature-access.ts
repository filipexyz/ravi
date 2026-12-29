import type {
  ConsoleFeatureAccessData,
  ConsoleFeatureAccessItem,
  ConsoleFeatureAccessReason,
  ConsoleFeatureAccessSource,
  ConsoleFeatureCategory,
  ConsoleFeatureKey,
} from "@/features/console/types";
import { ConsoleApiError } from "@/server/console/api-error";
import { featureAction, listRoles, roleAllows, type MemberRole } from "@/server/console/authorization";
import { pageChatAnswersWithRavi, pageChatRoomsEnabled } from "./pages/chat/engine";
import { entitlementsService, type EntitlementRecord } from "./entitlements";
import type { ConsoleWorkspace } from "./workspace";

type FeatureEntitlementRecord = EntitlementRecord;

type ConsoleFeatureDefinition = {
  key: ConsoleFeatureKey;
  label: string;
  category: ConsoleFeatureCategory;
  description: string;
  defaultAvailable?: boolean;
  entitlementRequired?: boolean;
  entitlementKey?: string;
  availablePlans?: readonly string[];
  requestable?: boolean;
  visible?: boolean;
};

export const CONSOLE_FEATURE_CATALOG = [
  {
    key: "console.projects",
    label: "Projects",
    category: "core",
    description: "Project inventory, membership context, and project creation.",
    defaultAvailable: true,
  },
  {
    key: "console.artifacts",
    label: "Artifacts",
    category: "core",
    description: "Artifact inventory, versions, and hosted content metadata.",
    defaultAvailable: true,
  },
  {
    key: "console.knowledge",
    label: "Knowledge",
    category: "core",
    description: "Governed sources, ingestion, retrieval, citations, and retrieval audit.",
    entitlementRequired: true,
    requestable: true,
  },
  {
    key: "console.library",
    label: "Library",
    category: "core",
    description: "Skills shared with the organization's agents, per organization or per project, versioned and searchable.",
    defaultAvailable: true,
  },
  {
    key: "console.pages",
    label: "Pages",
    category: "pages",
    description: "Ravi Pages sites, routes, releases, and publishing surfaces.",
    defaultAvailable: true,
  },
  {
    key: "console.pages.custom_domains",
    label: "Pages custom domains",
    category: "pages",
    description: "Customer hostnames bound to Ravi Pages sites.",
    defaultAvailable: true,
  },
  {
    key: "console.pages.chat",
    label: "Page Chat",
    category: "pages",
    description: "Voice agent in every Ravi Page that operates the site for the signed-in viewer, metered per organization.",
    entitlementRequired: true,
    requestable: true,
  },
  {
    key: "console.domains",
    label: "Domains",
    category: "pages",
    description: "Organization domain ownership claims and product bindings.",
    defaultAvailable: true,
  },
  {
    key: "console.mail",
    label: "Mail",
    category: "communication",
    description: "Ravi Mail domains, mailboxes, messages, and routing overview.",
    defaultAvailable: true,
  },
  {
    key: "console.meetings",
    label: "Meetings",
    category: "communication",
    description: "Cloud bot that joins Google Meet calls to record them for a local Ravi, metered per organization.",
    entitlementRequired: true,
    requestable: true,
  },
  {
    key: "console.channels",
    label: "Channels",
    category: "communication",
    description: "Managed channel instances and connection health.",
    defaultAvailable: true,
  },
  {
    key: "console.runtime_runs",
    label: "Runs",
    category: "operations",
    description: "Runtime traces, sessions, turns, events, and tool-call observability.",
    defaultAvailable: true,
  },
  {
    key: "console.github",
    label: "GitHub",
    category: "integrations",
    description: "Project GitHub App installation and repository selection.",
    defaultAvailable: true,
  },
  {
    key: "console.connectors",
    label: "Connectors",
    category: "integrations",
    description: "Project connector and MCP bridge surfaces.",
    defaultAvailable: true,
  },
  {
    key: "console.vault",
    label: "Vault",
    category: "integrations",
    description: "Credential inventory of the organization's local installations: names, owners, dates and backend versions, never secret values.",
    defaultAvailable: true,
  },
  {
    key: "console.audit",
    label: "Audit",
    category: "operations",
    description: "Organization and project audit event visibility.",
    defaultAvailable: true,
  },
  {
    key: "console.feedback",
    label: "Feedback",
    category: "operations",
    description: "Structured product and operational feedback from Console, agents, and local CLI workflows.",
    defaultAvailable: true,
  },
  {
    key: "console.bugs",
    label: "Bug reports",
    category: "operations",
    description: "User-global defect reports with status tracking from Console and local CLI workflows.",
    defaultAvailable: true,
  },
  {
    key: "console.bases",
    label: "Bases",
    category: "core",
    description: "Typed project databases: a read-only inspector in the Console, API and CLI, and views as access contracts for agent-built Ravi Pages.",
    defaultAvailable: true,
  },
  {
    key: "console.salas",
    label: "Salas",
    category: "communication",
    description: "A member's own agent profiles and room requests for voice rooms, through the Pages SDK. A profile is a description, not a provisioned agent, and a request opens no room and creates no charge. A platform operator manages hosted availability in Manage → Clients → Salas. Your organization role must also allow Salas.",
    // No plan includes it: with the billing module, it is off until an entitlement turns it on for an organization.
    // Without billing (the open installation) an installed module is entitled from the start, and then the role
    // decides: the owner holds `console.salas.access`, nobody else until a role is given it. Manage is operator-only, outside the member feature list.
    entitlementRequired: true,
    requestable: false,
    visible: false,
  },
  {
    key: "console.billing",
    label: "Billing",
    category: "admin",
    description: "Billing account, usage, quotas, and commercial readiness.",
    defaultAvailable: true,
  },
  {
    key: "console.settings",
    label: "Settings",
    category: "admin",
    description: "Organization and project settings surfaces.",
    defaultAvailable: true,
  },
  {
    key: "console.event_plane",
    label: "Event Plane",
    category: "operations",
    description: "Provider-neutral Event Plane desired-state control records and reconciliation status.",
    availablePlans: ["internal", "enterprise"],
    requestable: true,
  },
  {
    key: "console.cloud_agents",
    label: "Cloud agents",
    category: "operations",
    description: "Library agents run on Claude Managed Agents with the organization's own Anthropic key.",
    defaultAvailable: true,
  },
  {
    key: "console.managed_runtime",
    label: "Managed runtime",
    category: "operations",
    description: "Cloud-managed runtime placement and hosted execution controls.",
    availablePlans: ["internal", "enterprise"],
    requestable: true,
  },
  {
    key: "console.internal_control",
    label: "Internal control",
    category: "internal",
    description: "Closed operator controls for Console support and platform operations.",
    entitlementRequired: true,
    requestable: false,
    visible: false,
  },
] as const satisfies readonly ConsoleFeatureDefinition[];

type ResolveConsoleFeatureAccessInput = {
  organizationId: string;
  plan: string;
  /** The caller's organization role; null holds nothing. */
  role: MemberRole | null;
  /** The organization's roles, to tell who holds a feature (`requiredRoles`); empty when not loaded. */
  organizationRoles?: readonly MemberRole[];
  entitlements?: readonly FeatureEntitlementRecord[];
  now?: Date;
};

export async function getConsoleFeatureAccess(workspace: ConsoleWorkspace): Promise<ConsoleFeatureAccessData> {
  // The Console screens say who holds a feature (`requiredRoles`): only this path loads the organization's roles.
  return getConsoleFeatureAccessForOrganizationRole({
    organizationId: workspace.organization.id,
    role: workspace.membership.role,
    withRequiredRoles: true,
  });
}

export async function getConsoleFeatureAccessForOrganizationRole(input: {
  organizationId: string;
  role: MemberRole | null;
  /** Load the organization's roles to fill `requiredRoles`; gates leave it off and get `[]`. */
  withRequiredRoles?: boolean;
}): Promise<ConsoleFeatureAccessData> {
  const [{ plan, entitlements }, organizationRoles] = await Promise.all([
    consoleEntitlements().forOrganization(input.organizationId),
    input.withRequiredRoles ? listRoles(input.organizationId) : Promise.resolve([]),
  ]);

  return resolveConsoleFeatureAccess({
    organizationId: input.organizationId,
    plan,
    role: input.role,
    organizationRoles,
    entitlements,
  });
}

/** Plan of each organization through `core/entitlements`, for organization listings. */
export function consolePlansForOrganizations(organizationIds: readonly string[]): Promise<Map<string, string>> {
  return consoleEntitlements().plansForOrganizations(organizationIds);
}

/** Plan of one organization through `core/entitlements`. */
export async function consolePlanForOrganization(organizationId: string): Promise<string> {
  return (await consoleEntitlements().forOrganization(organizationId)).plan;
}

/**
 * The value of one entitlement of an organization (e.g. the limits of
 * `console.pages.chat`), or null. Cost ceilings read their limits here.
 */
export async function consoleEntitlementValue(organizationId: string, key: string): Promise<Record<string, unknown> | null> {
  return consoleEntitlements().valueFor(organizationId, key);
}

function consoleEntitlements() {
  const aliases: Record<string, string> = {};
  for (const definition of CONSOLE_FEATURE_CATALOG as readonly ConsoleFeatureDefinition[]) {
    if (definition.entitlementKey) aliases[definition.key] = definition.entitlementKey;
  }
  return entitlementsService(
    CONSOLE_FEATURE_CATALOG.map((definition) => definition.key),
    aliases,
  );
}

export async function assertConsoleFeatureAccess(
  workspace: ConsoleWorkspace,
  featureKey: ConsoleFeatureKey,
): Promise<ConsoleFeatureAccessItem> {
  const access = await getConsoleFeatureAccess(workspace);
  const feature = access.byKey[featureKey];

  if (!feature.available) {
    throw new ConsoleApiError(403, { error: "feature_unavailable" });
  }

  if (!feature.authorized) {
    throw new ConsoleApiError(403, { error: "feature_forbidden" });
  }

  return feature;
}

export function resolveConsoleFeatureAccess({
  organizationId,
  plan,
  role,
  organizationRoles = [],
  entitlements = [],
  now = new Date(),
}: ResolveConsoleFeatureAccessInput): ConsoleFeatureAccessData {
  const features = CONSOLE_FEATURE_CATALOG.map((definition) =>
    resolveFeature({ definition, entitlements, now, plan, role, organizationRoles }),
  );

  return {
    organizationId,
    plan,
    role: role?.key ?? "",
    features,
    byKey: features.reduce(
      (acc, feature) => {
        acc[feature.key] = feature;
        return acc;
      },
      {} as Record<ConsoleFeatureKey, ConsoleFeatureAccessItem>,
    ),
  };
}

function resolveFeature({
  definition,
  entitlements,
  now,
  plan,
  role,
  organizationRoles,
}: {
  definition: ConsoleFeatureDefinition;
  entitlements: readonly FeatureEntitlementRecord[];
  now: Date;
  plan: string;
  role: MemberRole | null;
  organizationRoles: readonly MemberRole[];
}): ConsoleFeatureAccessItem {
  const entitlementKey = definition.entitlementKey ?? definition.key;
  const entitlement = activeEntitlement(entitlements, entitlementKey, now);
  const entitlementEnabled = entitlement ? entitlementEnabledValue(entitlement.valueJson) : null;

  let available: boolean;
  let source: ConsoleFeatureAccessSource;
  let availabilityReason: ConsoleFeatureAccessReason;

  if (entitlementEnabled === false) {
    available = false;
    source = "entitlement";
    availabilityReason = "entitlement_disabled";
  } else if (entitlementEnabled === true) {
    available = true;
    source = "entitlement";
    availabilityReason = "allowed";
  } else if (definition.entitlementRequired) {
    available = false;
    source = "disabled";
    availabilityReason = "entitlement_required";
  } else if (definition.availablePlans?.includes(plan)) {
    available = true;
    source = "plan";
    availabilityReason = "allowed";
  } else if (definition.defaultAvailable) {
    available = true;
    source = "default";
    availabilityReason = "allowed";
  } else {
    available = false;
    source = "disabled";
    availabilityReason = "plan_denied";
  }

  // Who may use a feature is the action `<feature key>.access` of the role (seeded from the old role lists, 0074).
  const action = featureAction(definition.key);
  const authorized = action !== null && roleAllows(role, action);
  const installationDisabled = definition.key === "console.pages.chat" && !pageChatRoomsEnabled();
  if (installationDisabled) {
    available = false;
    source = "disabled";
    availabilityReason = "entitlement_disabled";
  }
  // A single-tenant install (OIDC) whose text chat its own Ravi answers turns Page Chat on for its one organization: it has
  // no billing module to grant the entitlement. An entitlement that says no still wins; the role still decides who uses it.
  if (definition.key === "console.pages.chat" && entitlementEnabled !== false && pageChatAnswersWithRavi() && process.env.RAVI_AUTH_MODE === "oidc") {
    available = true;
    source = "default";
    availabilityReason = "allowed";
  }
  const enabled = available && authorized;
  const reason = enabled ? "allowed" : available && !authorized ? "role_denied" : availabilityReason;

  return {
    key: definition.key,
    label: definition.label,
    category: definition.category,
    description: definition.description,
    available,
    authorized,
    enabled,
    visible: !installationDisabled && (definition.visible ?? true),
    source,
    reason,
    requiredRoles: action
      ? organizationRoles.filter((candidate) => candidate.scope === "organization" && roleAllows(candidate, action)).map((candidate) => candidate.key)
      : [],
    entitlementKey,
    plan,
    requestable: !installationDisabled && (definition.requestable ?? false),
  };
}

function activeEntitlement(
  entitlements: readonly FeatureEntitlementRecord[],
  key: string,
  now: Date,
): FeatureEntitlementRecord | null {
  return entitlements.find((entitlement) => {
    if (entitlement.key !== key) return false;
    if (entitlement.startsAt && entitlement.startsAt > now) return false;
    if (entitlement.endsAt && entitlement.endsAt <= now) return false;
    return true;
  }) ?? null;
}

function entitlementEnabledValue(value: Record<string, unknown>): boolean {
  return value.enabled !== false;
}
