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
import type { CapabilityContextLike } from "../provider-types.js";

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
  /**
   * The turn as the runtime holds it (its prompt, source and session), handed through to the calculation untouched. The
   * source never reads it and knows no channel: only the wired calculation does. Present when the turn itself asks, so
   * the answer is the authority that turn is issued; absent for a report or a replay, which ask about a person in a
   * chat and get the answer for a direct turn of that person.
   */
  readonly turn?: unknown;
}

export interface CapabilityCandidate {
  readonly permission: string;
  readonly objectType: string;
  readonly objectId: string;
}

/**
 * "Does this capability snapshot allow any of these?": the question a gateway-side check asks about a context it already
 * holds (the capabilities issued to a turn), with the candidates the command or surface accepts. No person or chat is
 * involved: the snapshot is what the turn was issued, which the decision hash of the trace and the replay vouch for.
 */
export interface SnapshotAnyQuery {
  readonly kind: "snapshot-any";
  readonly capabilities: readonly ContextCapability[];
  readonly candidates: readonly CapabilityCandidate[];
}

/** Who is asking about a resource: the local operator (no agent), an agent by its own grants, a context a turn was issued, or a snapshot of capabilities. */
export type ResourceSubject =
  | { readonly kind: "local-operator" }
  /**
   * A snapshot of capabilities the caller holds (an agent's materialized ceiling, for one), judged by the CONFIGURED
   * provider chain (`permissions.provider_ids`): a chain that names a provider that does not exist, or leaves
   * `context-capabilities` out, answers no. Unlike `snapshot-any`, which reads the snapshot and nothing else.
   */
  | { readonly kind: "capabilities"; readonly capabilities: readonly ContextCapability[] }
  | { readonly kind: "agent"; readonly agentId: string }
  | {
      readonly kind: "context";
      readonly context: CapabilityContextLike;
      /** The agent of the scope, for a context that carries none. Applied by the source, inside its read. */
      readonly agentId?: string;
    };

/**
 * "May this subject do `permission` on any of these names of the object?": the question the resource checks of the
 * gateway (mailbox, calendar) ask through the permission provider chain. An object has several names a grant can use (a
 * mailbox by id, normalized address or address; a calendar by id, name or provider id), so one question carries them all
 * instead of one read per name. The local source answers it with the very functions those checks call today.
 */
export interface ResourceAccessQuery {
  readonly kind: "resource-access";
  readonly subject: ResourceSubject;
  readonly permission: string;
  readonly objectType: string;
  /** The names the object answers to, tried in order; the first one a grant allows decides. At least one. */
  readonly objectIds: readonly string[];
}

export interface ResourceAccessDecision {
  readonly kind: PermissionSourceKind;
  readonly query: ResourceAccessQuery;
  readonly allowed: boolean;
  /** The first name the subject may use, or null. */
  readonly matched: string | null;
  readonly decidedAt: number;
}

/** Grows by one variant per kind of question as the PRs that migrate them land. */
export type AccessQuery = PersonTurnQuery | SnapshotAnyQuery | ResourceAccessQuery;

export interface SnapshotAnyDecision {
  readonly kind: PermissionSourceKind;
  readonly query: SnapshotAnyQuery;
  readonly allowed: boolean;
  /** The first candidate the snapshot allows, or null. */
  readonly matched: CapabilityCandidate | null;
  /** Hash of the canonical snapshot that was asked about. */
  readonly hash: string;
  readonly decidedAt: number;
}

export interface AccessDecision {
  readonly kind: PermissionSourceKind;
  readonly query: PersonTurnQuery;
  /** What the turn gets: the same capabilities a live turn of that person is issued today. */
  readonly capabilities: readonly ContextCapability[];
  /** The agent identity's own capabilities in that chat: the ceiling any person's power is cut by. */
  readonly ceiling: readonly ContextCapability[];
  /** Where the capabilities came from (the `source` of each one), sorted and without repeats. */
  readonly sources: readonly string[];
  /** Hash of the canonical capability set: order, repeats and the `source` label do not change it. */
  readonly hash: string;
  readonly ceilingHash: string;
  /**
   * What the issuer of the turn's context records next to the capabilities (who acted, how the actor was resolved, the
   * authority mode, the counts): metadata the calculation derives in the same pass, so it can never disagree with them.
   * Null when the calculation yields none.
   */
  readonly issuance: { readonly metadata: Readonly<Record<string, unknown>> } | null;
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
  decide(query: PersonTurnQuery): AccessDecision;
  decide(query: SnapshotAnyQuery): SnapshotAnyDecision;
  decide(query: ResourceAccessQuery): ResourceAccessDecision;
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
