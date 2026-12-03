import type { ContextCapability } from "../../router/router-db.js";
import { capabilitySetHash, capabilitySources } from "./canonical.js";
import {
  PermissionSourceError,
  type AccessDecision,
  type AccessQuery,
  type OwnerPresence,
  type PermissionSource,
  type PermissionSourceFailure,
  type PermissionSourceStatus,
} from "./types.js";

/**
 * What the local source asks of the rest of Ravi. The default wiring (`local-default.ts`) is the calculation a live
 * turn runs today (`contactTurnAuthority`, which the authority parity report already uses); tests inject their own.
 * It is a dependency, not an import, so this module has no path into the runtime and never closes an import cycle.
 */
export interface LocalPermissionSourceDeps {
  turnAuthority(input: { agentId: string; contactId: string; chatId: string; channel?: string; accountId?: string }): {
    today: ContextCapability[];
    ceiling: ContextCapability[];
  };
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

  return {
    kind: "local",
    decide(query: AccessQuery): AccessDecision {
      const invalid = invalidQueryReason(query);
      if (invalid) fail("ACCESS_QUERY_INVALID", `Invalid access query: ${invalid}. Nothing was decided.`);

      let result: { today: ContextCapability[]; ceiling: ContextCapability[] };
      try {
        result = deps.turnAuthority({
          agentId: query.agentId,
          contactId: query.contactId,
          chatId: query.chatId,
          ...(query.channel ? { channel: query.channel } : {}),
          ...(query.accountId ? { accountId: query.accountId } : {}),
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
        decidedAt,
      };
    },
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
  if (!query || typeof query !== "object" || query.kind !== "person-turn") return "unknown query kind";
  for (const field of ["agentId", "contactId", "chatId"] as const) {
    const value = query[field];
    if (typeof value !== "string" || value.trim().length === 0) return `${field} is empty`;
  }
  return null;
}
