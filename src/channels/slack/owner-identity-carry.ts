// Carries the installation owner's verified Slack identity to another Ravi
// instance of the SAME Slack workspace (spec channels/owner-dm-guard,
// "owner on a new instance").
//
// Slack identities are scoped per Ravi instance on purpose: a sender is
// resolved only by the receiving instance's aliases, with no cross-instance
// fallback (src/channels/slack/grantors.ts). So when the operator adds a second
// Slack app to a workspace the owner already uses, the owner's DMs to the new
// bot resolve to no contact and the owner DM guard holds them as a stranger's.
//
// This module closes that gap without widening anyone else's access. It links
// the sender to the owner contact only when ALL of these hold, every one taken
// from what Slack signed or what was verified before, never from text:
// - the receiving instance knows its own workspace (`auth.test` team_id);
// - Slack says the sender belongs to that same workspace (the user's team);
// - the sender's user id already belongs to a contact tagged as owner, as an
//   identity of another instance whose recorded workspace is that same team
//   (a Slack user id names one person inside one workspace);
// - exactly one owner contact matches, and the identity on this instance is
//   free (an identity owned by someone else is never moved).
// Anything missing or ambiguous: nothing is linked, the DM stays held as before.

import {
  getContactById,
  linkContactIdentity,
  listContactIdentityIdsLinkedWithReason,
  listContactPlatformIdentitiesForUser,
  resolvePlatformIdentity,
  unlinkContactIdentity,
} from "../../contacts.js";
import { readOwnerPresence, type OwnerReading } from "../../permissions/source/no-owner.js";
import { getDb } from "../../router/router-db.js";
import { logger } from "../../utils/logger.js";

const log = logger.child("slack:owner-identity-carry");

export const OWNER_SAME_WORKSPACE_LINK_REASON = "owner_same_slack_workspace";

function ensureSlackInstanceTeamTable(): void {
  getDb()
    .prepare(
      `CREATE TABLE IF NOT EXISTS slack_instance_teams (
        instance_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    )
    .run();
}

function cleanId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.toUpperCase() : null;
}

/**
 * Records the workspace (`auth.test` team_id) of a Ravi Slack instance under each of its aliases. When an alias
 * already had ANOTHER workspace (the app was reinstalled elsewhere), every identity this module carried to that
 * instance is unlinked first: the proof it rested on was about the old workspace.
 */
export function recordSlackInstanceTeam(instanceAliases: readonly string[], teamId: string | null | undefined): void {
  const team = cleanId(teamId);
  if (!team) return;
  const aliases = [...new Set(instanceAliases.map((alias) => alias.trim()).filter(Boolean))];
  if (aliases.length === 0) return;
  ensureSlackInstanceTeamTable();
  const changed = aliases.some((alias) => {
    const previous = readSlackInstanceTeam(alias);
    return previous !== null && previous !== team;
  });
  if (changed) dropCarriedIdentities(aliases);
  const now = Date.now();
  const statement = getDb().prepare(
    `INSERT INTO slack_instance_teams (instance_id, team_id, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(instance_id) DO UPDATE SET team_id = excluded.team_id, updated_at = excluded.updated_at`,
  );
  for (const alias of aliases) statement.run(alias, team, now);
}

/** Unlinks every Slack identity this module linked on the given instance aliases (still owned by the same contact). */
function dropCarriedIdentities(aliases: readonly string[]): void {
  const ids = listContactIdentityIdsLinkedWithReason({
    channel: "slack",
    instanceIds: aliases,
    reason: OWNER_SAME_WORKSPACE_LINK_REASON,
  });
  for (const id of ids) {
    unlinkContactIdentity(id, "owner_carry_workspace_changed");
    log.warn("Slack instance changed workspace: an owner identity carried to it was unlinked", {
      platformIdentityId: id,
    });
  }
}

function ensureSlackHeldNoticeTable(): void {
  getDb()
    .prepare(
      `CREATE TABLE IF NOT EXISTS slack_held_notices (
        instance_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        noticed_at INTEGER NOT NULL,
        PRIMARY KEY (instance_id, user_id)
      )`,
    )
    .run();
}

/**
 * Claims the one held-for-review notice of a Slack user on an instance. Returns true exactly once per
 * (instance, user), atomically (`INSERT OR IGNORE`), independent of the review queue: removing or re-creating a
 * pending entry never sends it again.
 */
export function claimSlackHeldNotice(instanceId: string, userId: string): boolean {
  const instance = instanceId.trim();
  const user = cleanId(userId);
  if (!instance || !user) return false;
  ensureSlackHeldNoticeTable();
  const result = getDb()
    .prepare("INSERT OR IGNORE INTO slack_held_notices (instance_id, user_id, noticed_at) VALUES (?, ?, ?)")
    .run(instance, user, Date.now());
  return result.changes === 1;
}

/** The recorded workspace of a Ravi Slack instance, or null when it never connected. */
export function readSlackInstanceTeam(instanceId: string): string | null {
  const id = instanceId.trim();
  if (!id) return null;
  ensureSlackInstanceTeamTable();
  const row = getDb().prepare("SELECT team_id FROM slack_instance_teams WHERE instance_id = ?").get(id) as
    | { team_id?: string }
    | undefined;
  return cleanId(row?.team_id);
}

export type OwnerIdentityCarryResult =
  | { readonly linked: true; readonly contactId: string }
  | {
      readonly linked: false;
      readonly reason:
        | "local_team_unknown"
        | "sender_team_unknown"
        | "sender_other_workspace"
        | "owner_unknown"
        | "no_owner_identity_in_workspace"
        | "ambiguous_owner"
        | "identity_taken"
        | "proof_unavailable"
        | "link_failed";
    };

export interface OwnerIdentityCarryInput {
  /** The receiving instance's canonical id (where the new identity is written). */
  readonly instanceId: string;
  /** Every alias of the receiving instance (slug, UUID): never matched as "another instance". */
  readonly instanceAliases: readonly string[];
  /** Slack user id of the sender, as Slack signed it. */
  readonly platformUserId: string;
  /** Workspace of the receiving bot (`auth.test`). */
  readonly localTeamId: string | null | undefined;
  /** Workspace Slack says the sender belongs to (`user_team`). */
  readonly senderTeamId: string | null | undefined;
  /**
   * The other workspaces the event names (`source_team`, `team`): any one present and different from the local
   * workspace contradicts the proof, and nothing is linked.
   */
  readonly eventTeamIds?: readonly (string | null | undefined)[];
}

export interface OwnerIdentityCarryDeps {
  readonly ownerPresence?: () => OwnerReading;
  readonly teamOf?: (instanceId: string) => string | null;
  readonly identitiesOf?: typeof listContactPlatformIdentitiesForUser;
  readonly resolveIdentity?: typeof resolvePlatformIdentity;
  readonly link?: typeof linkContactIdentity;
  readonly contactExists?: (contactId: string) => boolean;
}

/**
 * Links the sender to the installation owner on this instance when Slack proves they are the owner of the same
 * workspace (see the file header). Never throws: a failure leaves the DM held, as before.
 */
export function carryOwnerSlackIdentity(
  input: OwnerIdentityCarryInput,
  deps: OwnerIdentityCarryDeps = {},
): OwnerIdentityCarryResult {
  const localTeam = cleanId(input.localTeamId);
  if (!localTeam) return { linked: false, reason: "local_team_unknown" };
  const senderTeam = cleanId(input.senderTeamId);
  if (!senderTeam) return { linked: false, reason: "sender_team_unknown" };
  if (senderTeam !== localTeam) return { linked: false, reason: "sender_other_workspace" };
  for (const named of input.eventTeamIds ?? []) {
    const team = cleanId(named);
    if (team && team !== localTeam) return { linked: false, reason: "sender_other_workspace" };
  }
  const userId = input.platformUserId.trim();
  if (!userId) return { linked: false, reason: "sender_team_unknown" };

  try {
    return carryWithProof(input, deps, localTeam, userId);
  } catch (error) {
    // A read that failed proves nothing: the DM stays held, as before.
    log.warn("Owner Slack identity carry could not read its proof; the DM stays held", {
      instanceId: input.instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { linked: false, reason: "proof_unavailable" };
  }
}

function carryWithProof(
  input: OwnerIdentityCarryInput,
  deps: OwnerIdentityCarryDeps,
  localTeam: string,
  userId: string,
): OwnerIdentityCarryResult {
  const presence = (deps.ownerPresence ?? readOwnerPresence)();
  if (presence.kind !== "owner") return { linked: false, reason: "owner_unknown" };

  const own = new Set(input.instanceAliases.map((alias) => alias.trim()).filter(Boolean));
  own.add(input.instanceId.trim());
  const teamOf = deps.teamOf ?? readSlackInstanceTeam;
  const ownerIds = new Set(presence.ownerContactIds.map((id) => id.trim()).filter(Boolean));
  // Every contact identity of this user id in another instance of the same workspace, owner or not.
  const sameWorkspace = (deps.identitiesOf ?? listContactPlatformIdentitiesForUser)({
    channel: "slack",
    platformUserId: userId,
  }).filter((identity) => {
    if (identity.ownerType !== "contact" || !identity.ownerId) return false;
    if (own.has(identity.instanceId)) return false;
    // The legacy empty scope has no workspace: it proves nothing about this team.
    if (!identity.instanceId.trim()) return false;
    return teamOf(identity.instanceId) === localTeam;
  });
  const contacts = [...new Set(sameWorkspace.map((identity) => identity.ownerId as string))];
  const owners = contacts.filter((id) => ownerIds.has(id));
  if (owners.length === 0) return { linked: false, reason: "no_owner_identity_in_workspace" };
  // Two owners, or the same person also recorded as someone else in this workspace: not proven, never linked.
  if (contacts.length > 1) return { linked: false, reason: "ambiguous_owner" };
  const contactId = owners[0] as string;
  if (deps.contactExists ? !deps.contactExists(contactId) : !getContactById(contactId)) {
    return { linked: false, reason: "owner_unknown" };
  }

  const existing = (deps.resolveIdentity ?? resolvePlatformIdentity)({
    channel: "slack",
    instanceId: input.instanceId,
    platformUserId: userId,
  });
  if (existing?.ownerType && existing.ownerId) {
    if (existing.ownerType === "contact" && existing.ownerId === contactId) return { linked: true, contactId };
    return { linked: false, reason: "identity_taken" };
  }

  try {
    (deps.link ?? linkContactIdentity)(contactId, {
      channel: "slack",
      platformUserId: userId,
      instanceId: input.instanceId,
      reason: OWNER_SAME_WORKSPACE_LINK_REASON,
    });
  } catch (error) {
    log.warn("Owner Slack identity could not be carried to this instance; the DM stays held", {
      instanceId: input.instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { linked: false, reason: "link_failed" };
  }
  log.info("Owner Slack identity carried to a new instance of the same workspace", {
    instanceId: input.instanceId,
    contactId,
    reason: OWNER_SAME_WORKSPACE_LINK_REASON,
  });
  return { linked: true, contactId };
}
