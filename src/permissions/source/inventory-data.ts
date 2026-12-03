import { getContactDetails, getContactsByStatus } from "../../contacts.js";
import { dbListAgents } from "../../router/router-db.js";
import { canonicalAssetIdsForTag } from "../../tags/index.js";
import { readAgentRuntimePermissionsConfig } from "../agent-default-capabilities-provider.js";
import { dbListContactChatGrants } from "../contact-chat-grants.js";
import { OWNER_CONTACT_TAG_SLUG } from "./inventory-constants.js";

/** What this installation holds today, as counts only: no name, phone or full id, so the output can be pasted back. */
export interface PermissionDataInventory {
  readonly owners: {
    /** Contacts carrying `permission-owner`. Zero means a shared DM is open to everyone today. */
    readonly withOwnerTag: number;
    /** Owner tag on a contact that is not `allowed`: the tag does nothing. */
    readonly inertOwnerTag: number;
  };
  readonly agents: {
    readonly total: number;
    readonly byProfile: readonly { readonly profile: string; readonly count: number }[];
    readonly withContactSandbox: number;
  };
  readonly chatGrants: {
    readonly total: number;
    readonly byProfileAndScope: readonly { readonly profile: string; readonly scope: string; readonly count: number }[];
    /** Grants whose contact no longer exists. */
    readonly orphaned: number;
    /** Grants held by a blocked contact or one that opted out. */
    readonly onBlockedOrOptedOut: number;
  };
  readonly contacts: {
    readonly byStatus: readonly { readonly status: string; readonly count: number }[];
  };
}

function tally<K extends string>(keys: readonly K[]): { key: K; count: number }[] {
  const map = new Map<K, number>();
  for (const key of keys) map.set(key, (map.get(key) ?? 0) + 1);
  return [...map.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** Read-only. A read that fails raises: a failed measurement is not a zero (invariant I6). */
export function buildPermissionDataInventory(): PermissionDataInventory {
  const ownerIds = canonicalAssetIdsForTag("contact", OWNER_CONTACT_TAG_SLUG) ?? [];
  const inertOwners = ownerIds.filter((id) => getContactDetails(id)?.policy?.status !== "allowed").length;

  const agents = dbListAgents();
  const profiles = agents.map(
    (agent) => readAgentRuntimePermissionsConfig(agent.id)?.profile ?? "(no profile = bootstrap)",
  );
  const withContactSandbox = agents.filter(
    (agent) => readAgentRuntimePermissionsConfig(agent.id)?.contactSandbox !== undefined,
  ).length;

  const grants = dbListContactChatGrants();
  let orphaned = 0;
  let blocked = 0;
  for (const grant of grants) {
    const details = getContactDetails(grant.contactId);
    if (!details) {
      orphaned += 1;
      continue;
    }
    if (details.policy?.status === "blocked" || details.policy?.optOut) blocked += 1;
  }

  const contactsByStatus = (["allowed", "pending", "blocked", "discovered"] as const).map((status) => ({
    status: status as string,
    count: getContactsByStatus(status).length,
  }));

  return {
    owners: { withOwnerTag: ownerIds.length, inertOwnerTag: inertOwners },
    agents: {
      total: agents.length,
      byProfile: tally(profiles).map((row) => ({ profile: row.key, count: row.count })),
      withContactSandbox,
    },
    chatGrants: {
      total: grants.length,
      byProfileAndScope: tally(grants.map((grant) => `${grant.profileSlug}\u0000${grant.scopeType}`)).map((row) => {
        const [profile, scope] = row.key.split("\u0000");
        return { profile: profile!, scope: scope!, count: row.count };
      }),
      orphaned,
      onBlockedOrOptedOut: blocked,
    },
    contacts: { byStatus: contactsByStatus },
  };
}
