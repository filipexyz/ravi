// `core/entitlements`: which plan an organization is on and which features it
// is entitled to. The core only reads entitlements through this service; it
// never touches billing tables. The service is an extension point (see
// `.ravi/specs/console/modules`): the cloud distribution plugs in the billing
// module's implementation, and an installation without billing uses the
// default below, where every feature of an installed module is on.

import { INSTALLED_FEATURES, INSTALLED_SERVICES } from "@/server/console/modules/installed.generated";

export type EntitlementRecord = {
  key: string;
  source?: string;
  startsAt?: Date | null;
  endsAt?: Date | null;
  valueJson: Record<string, unknown>;
};

export type EntitlementsSnapshot = {
  plan: string;
  entitlements: EntitlementRecord[];
};

export type EntitlementsService = {
  /** Plan and entitlement records of one organization. */
  forOrganization(organizationId: string): Promise<EntitlementsSnapshot>;
  /** Plan of each organization, for listings. */
  plansForOrganizations(organizationIds: readonly string[]): Promise<Map<string, string>>;
  /**
   * The value of one entitlement (an entitlement key, e.g.
   * `console.pages.chat`), or null when the organization has none. Cost
   * ceilings read their limits from it.
   */
  valueFor(organizationId: string, key: string): Promise<Record<string, unknown> | null>;
};

/** Plan reported by an installation that has no billing module. */
export const SELF_HOSTED_PLAN = "self-hosted";

/**
 * Default for installations without billing: every feature owned by an
 * installed module is enabled; features of modules that are not installed are
 * disabled. Feature keys here are entitlement keys, so a feature whose
 * entitlement key differs from its key is covered through `aliases`.
 */
export function defaultEntitlementsService(
  installedFeatures: readonly string[],
  allFeatures: readonly string[],
  aliases: Readonly<Record<string, string>> = {},
): EntitlementsService {
  const installed = new Set(installedFeatures);
  const entitlements: EntitlementRecord[] = allFeatures.map((feature) => ({
    key: aliases[feature] ?? feature,
    source: "installation",
    startsAt: null,
    endsAt: null,
    valueJson: { enabled: installed.has(feature) },
  }));
  return {
    async forOrganization() {
      return { plan: SELF_HOSTED_PLAN, entitlements: entitlements.map((record) => ({ ...record })) };
    },
    async plansForOrganizations(organizationIds) {
      return new Map(organizationIds.map((id) => [id, SELF_HOSTED_PLAN]));
    },
    async valueFor(_organizationId, key) {
      const record = entitlements.find((entry) => entry.key === key);
      return record ? { ...record.valueJson } : null;
    },
  };
}

let override: EntitlementsService | null = null;
let fixed: Readonly<Record<string, Readonly<Record<string, Record<string, unknown>>>>> | null = null;

/** Tests only: replaces the installed service until reset with `null`. */
export function setEntitlementsServiceForTests(service: EntitlementsService | null): void {
  override = service;
}

/**
 * Tests only: fixes some entitlement values of some organizations
 * (`{ [organizationId]: { [entitlementKey]: valueJson } }`) on top of this
 * distribution's service, until reset with `null`. A test turns a feature on
 * or off for one organization this way instead of writing billing tables.
 */
export function setEntitlementsForTests(byOrganization: Readonly<Record<string, Readonly<Record<string, Record<string, unknown>>>>> | null): void {
  fixed = byOrganization;
}

function withFixedEntitlements(
  base: EntitlementsService,
  byOrganization: Readonly<Record<string, Readonly<Record<string, Record<string, unknown>>>>>,
): EntitlementsService {
  return {
    async forOrganization(organizationId) {
      const snapshot = await base.forOrganization(organizationId);
      const own = byOrganization[organizationId];
      if (!own) return snapshot;
      const entitlements = snapshot.entitlements.filter((record) => !(record.key in own));
      for (const [key, valueJson] of Object.entries(own)) entitlements.push({ key, source: "test", startsAt: null, endsAt: null, valueJson });
      return { plan: snapshot.plan, entitlements };
    },
    plansForOrganizations: (organizationIds) => base.plansForOrganizations(organizationIds),
    async valueFor(organizationId, key) {
      const own = byOrganization[organizationId];
      return own && key in own ? own[key]! : base.valueFor(organizationId, key);
    },
  };
}

/**
 * The entitlements service of this distribution. `allFeatures` and `aliases`
 * come from the feature catalog, which the caller owns; passing them in keeps
 * this module free of an import cycle with `feature-access.ts`.
 */
export function entitlementsService(
  allFeatures: readonly string[],
  aliases: Readonly<Record<string, string>> = {},
): EntitlementsService {
  const service = override ?? INSTALLED_SERVICES["core/entitlements"] ?? defaultEntitlementsService(INSTALLED_FEATURES, allFeatures, aliases);
  return fixed ? withFixedEntitlements(service, fixed) : service;
}
