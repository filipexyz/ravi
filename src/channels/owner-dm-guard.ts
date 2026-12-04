// A direct message from anyone but the installation owner never lands in an
// agent's shared DM session (spec channels/owner-dm-guard).
//
// `dmScope: "main"` collapses every DM of an agent into one session,
// `agent:<id>:main`. On an operator's own agent that session carries the
// owner's history and the agent's instructions; before this guard any
// colleague who DMed the bot on an `open` instance landed in it (04/11).
//
// The guard runs after route matching and subscription rerouting, before the
// session row is committed, on the key the commit will produce
// (`previewCommittedSessionKey`): a route that forces a session redirects
// there, so the preliminary `matched.sessionKey` is not where the message
// lands. It admits only contacts tagged `permission-owner`, whatever a route
// or an attached chat says: everyone else is held for owner review, the same
// path a `pairing` DM takes. To let a person talk to an agent, the owner gives
// them a session of their own: a route or agent whose `dmScope` is not `main`.
// A forced session name alone does not isolate them: until that session
// exists, the commit names the shared key after it.
//
// The owner's own turn counts wherever they write (src/link/connector-turn.ts);
// what this guard keeps is the routing: no one else's DM shares the owner's
// session.
//
// With no contact tagged `permission-owner` the guard admits everything
// (fail-open) until the installation's grace period is over and the operator
// switched `permissions.no_owner.close_dm` on; then the DM is closed (NO_OWNER).

import { decideNoOwnerDm, type OwnerReading, readOwnerPresence } from "../permissions/source/no-owner.js";
import { parseSessionKey } from "../router/session-key.js";

export interface OwnerDmGuardInput {
  /** Peer kind of the inbound conversation. Only direct messages are guarded. */
  peerKind: string;
  /** Session the inbound would land in, after route matching and any subscription reroute. */
  sessionKey: string;
  /** Contact the sender resolved to, when known. Unknown senders are never the owner. */
  senderContactId: string | null | undefined;
}

export interface OwnerDmGuardDeps {
  /** The owner question, answered by the permission source (default: the local one). The one definition of "owner". */
  ownerPresence?: () => OwnerReading;
  /** The owner ids, when the caller has only those (non-blocked owners): read as an owner presence. */
  ownerContactIds?: () => string[];
  /** Whether the DM of an installation with no owner is closed (default: the switch and the grace period). */
  noOwnerClosed?: (presence: OwnerReading) => boolean;
}

export type OwnerDmGuardResult =
  | { blocked: false; reason: "not_dm" | "not_owner_session" | "owner" | "no_owner_configured" }
  | { blocked: true; reason: "non_owner_dm_to_owner_session"; ownerCount: number }
  /** No owner after the grace period, with the close switched on (error code `NO_OWNER`). */
  | { blocked: true; reason: "no_owner_dm_closed"; ownerCount: 0; code: "NO_OWNER" };

/** Whether the session key is an agent's shared DM session (`agent:<id>:main`) or a thread under it. */
export function isSharedOwnerSessionKey(sessionKey: string): boolean {
  return parseSessionKey(sessionKey)?.dmScope === "main";
}

export function evaluateOwnerDmGuard(input: OwnerDmGuardInput, deps: OwnerDmGuardDeps = {}): OwnerDmGuardResult {
  if (input.peerKind !== "dm") return { blocked: false, reason: "not_dm" };
  if (!isSharedOwnerSessionKey(input.sessionKey)) return { blocked: false, reason: "not_owner_session" };

  const presence = readPresence(deps);
  if (presence.kind === "unreadable") {
    // The owner set could not be read: fail closed.
    return { blocked: true, reason: "non_owner_dm_to_owner_session", ownerCount: 0 };
  }
  if (presence.kind === "no_owner") {
    if (presence.blockedOwnerCount > 0) {
      // Every owner contact is blocked: that is a decision, not a fresh installation, so the DM stays held (as it
      // always was) whatever the switch and the grace period say.
      return { blocked: true, reason: "non_owner_dm_to_owner_session", ownerCount: 0 };
    }
    // No owner tagged yet (a fresh installation before its operator is
    // known). Until the operator claims ownership the legacy behaviour stays:
    // fail-open. It is reported at boot and in `ravi doctor`, and once the grace
    // period is over, with `permissions.no_owner.close_dm` = `on`, the DM is closed
    // (error code NO_OWNER); the owner claim is read at the channel before this
    // guard, so the operator can always come back with a code.
    const closed = deps.noOwnerClosed ? deps.noOwnerClosed(presence) : decideNoOwnerDm({ presence }).closed;
    if (closed) return { blocked: true, reason: "no_owner_dm_closed", ownerCount: 0, code: "NO_OWNER" };
    return { blocked: false, reason: "no_owner_configured" };
  }
  const owners = new Set(presence.ownerContactIds.map((id) => id.trim()).filter(Boolean));
  const sender = input.senderContactId?.trim();
  if (sender && owners.has(sender)) return { blocked: false, reason: "owner" };
  return { blocked: true, reason: "non_owner_dm_to_owner_session", ownerCount: owners.size };
}

function readPresence(deps: OwnerDmGuardDeps): OwnerReading {
  if (deps.ownerPresence) return deps.ownerPresence();
  if (deps.ownerContactIds) {
    try {
      const ids = deps
        .ownerContactIds()
        .map((id) => id.trim())
        .filter(Boolean);
      return ids.length > 0
        ? { kind: "owner", ownerContactIds: ids, blockedOwnerCount: 0 }
        : { kind: "no_owner", blockedOwnerCount: 0 };
    } catch (error) {
      return { kind: "unreadable", cause: error instanceof Error ? error.message : String(error) };
    }
  }
  return readOwnerPresence();
}
