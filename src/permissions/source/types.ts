// The one door every permission decision will go through (spec permissions/source).
//
// Today more than twenty files compute what a person, an agent or a job may do on their own. `PermissionSource` is the
// single point they will ask instead, so that where the answer lives (this installation's tables now, the Console's
// signed document later) is one implementation behind this interface and callers never learn the difference.
//
// This PR (1a-i) only creates the interface and its local implementation. No caller uses it yet, and it changes no
// behaviour: `LocalPermissionSource` wraps the calculation a live turn runs today. The write side (`request`,
// `narrow`, `submitApproval`), `inventory` and the document are added by the PRs that need them, behind the same
// interface.

import type { ContextCapability } from "../../router/router-db.js";

export type PermissionSourceKind = "local" | "console";

/** What a turn of one person, in one chat, with one agent, may do. The only question this PR answers. */
export interface PersonTurnQuery {
  readonly kind: "person-turn";
  readonly agentId: string;
  readonly contactId: string;
  /** The canonical (Ravi) chat id, not the channel's raw id. */
  readonly chatId: string;
  readonly channel?: string;
  readonly accountId?: string;
}

/** Grows by one variant per kind of actor (batch, job, relay) as the PRs that migrate them land. */
export type AccessQuery = PersonTurnQuery;

export interface AccessDecision {
  readonly kind: PermissionSourceKind;
  readonly query: AccessQuery;
  /** What the turn gets: the same capabilities a live turn of that person is issued today. */
  readonly capabilities: readonly ContextCapability[];
  /** The agent identity's own capabilities in that chat: the ceiling any person's power is cut by. */
  readonly ceiling: readonly ContextCapability[];
  /** Where the capabilities came from (the `source` of each one), sorted and without repeats. */
  readonly sources: readonly string[];
  /** Hash of the canonical capability set: order, repeats and the `source` label do not change it. */
  readonly hash: string;
  readonly ceilingHash: string;
  readonly decidedAt: number;
}

export interface PermissionSourceFailure {
  readonly code: PermissionSourceErrorCode;
  readonly message: string;
  readonly at: number;
}

export interface PermissionSourceStatus {
  readonly kind: PermissionSourceKind;
  readonly reads: number;
  readonly failures: number;
  readonly lastReadAt: number | null;
  readonly lastFailure: PermissionSourceFailure | null;
}

/**
 * Whether the installation has an owner: a contact that holds the owner tag and is not blocked, in whatever status it
 * came in (`pending` counts, so an owner who was not approved yet is never read as "no owner"). `blockedOwnerCount`
 * says how many contacts hold the tag but are blocked, so a notice can tell "no owner" from "the only owner is blocked".
 */
export type OwnerPresence =
  | { readonly kind: "owner"; readonly ownerContactIds: readonly string[]; readonly blockedOwnerCount: number }
  | { readonly kind: "no_owner"; readonly blockedOwnerCount: number };

export interface PermissionSource {
  readonly kind: PermissionSourceKind;
  /**
   * Whether the installation has an owner. Like `decide`, a failed read throws `AUTHORITY_UNAVAILABLE`: it is neither
   * "has an owner" nor "has none" (invariant I6).
   */
  ownerPresence(): OwnerPresence;
  /**
   * The only door for callers. It never returns an empty or partial answer when the read failed: it throws
   * `PermissionSourceError` (`AUTHORITY_UNAVAILABLE`), because a failed lookup is not "no permission" and not
   * "permission" (invariant I6).
   */
  decide(query: AccessQuery): AccessDecision;
  status(): PermissionSourceStatus;
}

export type PermissionSourceErrorCode = "AUTHORITY_UNAVAILABLE" | "ACCESS_QUERY_INVALID";

export class PermissionSourceError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly code: PermissionSourceErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "PermissionSourceError";
    // A failed read may work on the next try; a malformed question never will.
    this.retryable = code === "AUTHORITY_UNAVAILABLE";
  }
}
