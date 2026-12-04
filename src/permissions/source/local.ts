import type { ContextCapability } from "../../router/router-db.js";
import { canWithCapabilities } from "../capability-snapshot.js";
import { capabilitySetHash, capabilitySources } from "./canonical.js";
import {
  PermissionSourceError,
  type AccessDecision,
  type AccessQuery,
  type OwnerPresence,
  type PermissionSource,
  type PersonTurnQuery,
  type SnapshotAnyDecision,
  type SnapshotAnyQuery,
  type PermissionSourceFailure,
  type ResourceAccessDecision,
  type ResourceAccessQuery,
  type ResourceSubject,
  type PermissionSourceStatus,
} from "./types.js";

/**
 * What the local source asks of the rest of Ravi. The default wiring (`local-default.ts`) is the calculation a live
 * turn runs (`deriveTurnAuthority`, the same one the authority parity report asks); tests inject their own.
 * It is a dependency, not an import, so this module has no path into the runtime and never closes an import cycle.
 */
export interface LocalPermissionSourceDeps {
  /**
   * The person-turn calculation. Absent in a source that only answers snapshot questions (`local-snapshot.ts`): a
   * person-turn question to it fails with `AUTHORITY_UNAVAILABLE`, never with an empty answer.
   */
  turnAuthority?(input: {
    agentId: string;
    contactId: string;
    chatId: string;
    channel?: string;
    accountId?: string;
    turn?: unknown;
  }): {
    today: ContextCapability[];
    ceiling: ContextCapability[];
    /** What the issuer records next to the capabilities, derived in the same pass. */
    metadata?: Record<string, unknown>;
  };
  /**
   * The resource-access calculation: what the mailbox and calendar checks ask the permission provider chain today.
   * Absent in a source that does not answer it: the question fails with `AUTHORITY_UNAVAILABLE`, never with a yes.
   */
  resourceAccess?(subject: ResourceSubject, permission: string, objectType: string, objectId: string): boolean;
  /** The contacts that hold the owner tag, with their status. Not wired: `ownerPresence()` says so instead of guessing. */
  ownerContacts?(): ReadonlyArray<{ readonly id: string; readonly status?: string | null }>;
  now?: () => number;
}

/**
 * The permission source of this installation: it wraps the calculation of today and changes nothing about it. Every
 * read that fails raises `AUTHORITY_UNAVAILABLE` with the real cause, and the failure is counted in `status()`.
 */
export function createLocalPermissionSource(deps: LocalPermissionSourceDeps): PermissionSource {
  const now = deps.now ?? Date.now;
  let reads = 0;
  let failures = 0;
  let lastReadAt: number | null = null;
  let lastFailure: PermissionSourceFailure | null = null;

  function fail(code: "AUTHORITY_UNAVAILABLE" | "ACCESS_QUERY_INVALID", message: string, cause?: unknown): never {
    failures += 1;
    lastFailure = { code, message, at: now() };
    throw new PermissionSourceError(code, message, cause === undefined ? undefined : { cause });
  }

  function decideSnapshotAny(query: SnapshotAnyQuery): SnapshotAnyDecision {
    // The matcher of today, over the snapshot the caller holds: `canWithCapabilities` honours wildcards, the admin
    // shortcut and the `deny_*` entries exactly as every other check of the gateway does.
    const snapshot = [...query.capabilities];
    const matched = query.candidates.find((candidate) =>
      canWithCapabilities(snapshot, candidate.permission, candidate.objectType, candidate.objectId),
    );
    const decidedAt = now();
    reads += 1;
    lastReadAt = decidedAt;
    return {
      kind: "local",
      query,
      allowed: matched !== undefined,
      matched: matched ?? null,
      hash: capabilitySetHash(snapshot),
      decidedAt,
    };
  }

  function decidePersonTurn(query: PersonTurnQuery): AccessDecision {
    const turnAuthority = deps.turnAuthority;
    {
      if (!turnAuthority) {
        return fail(
          "AUTHORITY_UNAVAILABLE",
          "This permission source has no person-turn calculation wired. Nothing was decided.",
        );
      }
      let result: { today: ContextCapability[]; ceiling: ContextCapability[]; metadata?: Record<string, unknown> };
      try {
        result = turnAuthority({
          agentId: query.agentId,
          contactId: query.contactId,
          chatId: query.chatId,
          ...(query.channel ? { channel: query.channel } : {}),
          ...(query.accountId ? { accountId: query.accountId } : {}),
          ...(query.turn !== undefined ? { turn: query.turn } : {}),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return fail(
          "AUTHORITY_UNAVAILABLE",
          `The local permission read failed (${detail}). A failed read is neither "allowed" nor "denied": ` +
            `nothing was decided. Retry; if it keeps failing, run \`ravi doctor\`.`,
          error,
        );
      }

      if (!result || !Array.isArray(result.today) || !Array.isArray(result.ceiling)) {
        return fail(
          "AUTHORITY_UNAVAILABLE",
          "The local permission read returned no capability lists. Nothing was decided; retry, and run `ravi doctor` if it repeats.",
        );
      }

      const decidedAt = now();
      reads += 1;
      lastReadAt = decidedAt;
      return {
        kind: "local",
        query,
        capabilities: result.today,
        ceiling: result.ceiling,
        sources: capabilitySources(result.today),
        hash: capabilitySetHash(result.today),
        ceilingHash: capabilitySetHash(result.ceiling),
        issuance: result.metadata ? { metadata: result.metadata } : null,
        decidedAt,
      };
    }
  }

  function decideResourceAccess(query: ResourceAccessQuery): ResourceAccessDecision {
    if (!deps.resourceAccess) {
      return fail(
        "AUTHORITY_UNAVAILABLE",
        "This permission source has no resource-access calculation wired. Nothing was decided.",
      );
    }
    let matched: string | null = null;
    try {
      // The names are tried in the order the caller gave them, stopping at the first yes: the `||` chain of the old code.
      for (const objectId of query.objectIds) {
        if (deps.resourceAccess(query.subject, query.permission, query.objectType, objectId) === true) {
          matched = objectId;
          break;
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return fail(
        "AUTHORITY_UNAVAILABLE",
        `The resource-access read failed (${detail}). A failed read is neither "allowed" nor "denied": nothing was decided. Retry; if it keeps failing, run \`ravi doctor\`.`,
        error,
      );
    }
    const decidedAt = now();
    reads += 1;
    lastReadAt = decidedAt;
    return { kind: "local", query, allowed: matched !== null, matched, decidedAt };
  }

  function decide(query: PersonTurnQuery): AccessDecision;
  function decide(query: SnapshotAnyQuery): SnapshotAnyDecision;
  function decide(query: ResourceAccessQuery): ResourceAccessDecision;
  function decide(query: AccessQuery): AccessDecision | SnapshotAnyDecision | ResourceAccessDecision {
    const invalid = invalidQueryReason(query);
    if (invalid) fail("ACCESS_QUERY_INVALID", `Invalid access query: ${invalid}. Nothing was decided.`);
    switch (query.kind) {
      case "snapshot-any":
        return decideSnapshotAny(query);
      case "resource-access":
        return decideResourceAccess(query);
      default:
        return decidePersonTurn(query);
    }
  }

  return {
    kind: "local",
    decide,
    ownerPresence(): OwnerPresence {
      if (!deps.ownerContacts) {
        return fail(
          "AUTHORITY_UNAVAILABLE",
          "This permission source has no owner contacts wired, so whether the installation has an owner is unknown. Nothing was decided.",
        );
      }
      let contacts: ReadonlyArray<{ readonly id: string; readonly status?: string | null }>;
      try {
        contacts = deps.ownerContacts();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return fail(
          "AUTHORITY_UNAVAILABLE",
          `The owner contacts could not be read (${detail}). That is neither "has an owner" nor "has none": nothing was decided. Retry; if it keeps failing, run \`ravi doctor\`.`,
          error,
        );
      }
      const ids = new Set<string>();
      let blocked = 0;
      for (const contact of contacts) {
        const id = contact.id.trim();
        if (!id) continue;
        if (contact.status === "blocked") blocked += 1;
        else ids.add(id);
      }
      reads += 1;
      lastReadAt = now();
      return ids.size > 0
        ? { kind: "owner", ownerContactIds: [...ids], blockedOwnerCount: blocked }
        : { kind: "no_owner", blockedOwnerCount: blocked };
    },
    status(): PermissionSourceStatus {
      return { kind: "local", reads, failures, lastReadAt, lastFailure };
    },
  };
}

function invalidQueryReason(query: AccessQuery): string | null {
  if (!query || typeof query !== "object") return "unknown query kind";
  if (query.kind === "snapshot-any") {
    if (!Array.isArray(query.capabilities)) return "capabilities is not a list";
    if (!Array.isArray(query.candidates) || query.candidates.length === 0) return "candidates is empty";
    for (const candidate of query.candidates) {
      if (
        !candidate ||
        typeof candidate.permission !== "string" ||
        typeof candidate.objectType !== "string" ||
        typeof candidate.objectId !== "string" ||
        !candidate.permission ||
        !candidate.objectType ||
        !candidate.objectId
      ) {
        return "a candidate is incomplete";
      }
    }
    return null;
  }
  if (query.kind === "resource-access") {
    for (const field of ["permission", "objectType"] as const) {
      const value = query[field];
      if (typeof value !== "string" || value.length === 0) return `${field} is empty`;
    }
    if (!Array.isArray(query.objectIds) || query.objectIds.length === 0) return "objectIds is empty";
    if (query.objectIds.some((id) => typeof id !== "string" || id.length === 0)) return "an objectId is empty";
    const subject = query.subject;
    if (!subject || typeof subject !== "object") return "subject is missing";
    if (subject.kind === "local-operator") return null;
    if (subject.kind === "agent")
      return typeof subject.agentId === "string" && subject.agentId ? null : "agentId is empty";
    if (subject.kind === "context")
      return subject.context && typeof subject.context === "object" ? null : "context is missing";
    if (subject.kind === "capabilities")
      return Array.isArray(subject.capabilities) ? null : "capabilities is not a list";
    return "unknown subject kind";
  }
  if (query.kind !== "person-turn") return "unknown query kind";
  for (const field of ["agentId", "contactId", "chatId"] as const) {
    const value = query[field];
    if (typeof value !== "string" || value.trim().length === 0) return `${field} is empty`;
  }
  return null;
}
