/**
 * Who answers a thread decision asked without an owner.
 *
 * A thread decision with no owner is never delivered to anyone: the card and its direct-message copy go to a human
 * owner only, and an answer is only ever accepted from that owner. So a thread decision asked without one (no
 * `--owner`, or `--owner unassigned`) gets one here, in this order:
 *
 *   1. the person whose turn asked it, when that person is an owner of the installation;
 *   2. otherwise the installation's owner, when there is exactly one.
 *
 * With no owner, an owner set that cannot be read, or several owners and a caller who is none of them, the question
 * is refused before anything is recorded: an orphan decision is worse than an error the asker can act on.
 *
 * The owner set comes from the permission source (`readActingOwnerPresence`: the owners, allowed only), the one place
 * that says who the owners are,
 * so it can move (to the Console) without this module changing. The caller comes from the turn's context key, which the
 * daemon issued and resolves from its own record (`resolveConnectorTurn`); no other variable the agent could set is
 * read. The caller can only choose among the owners, so a contact who is not an owner never becomes one by asking. An
 * agent is never chosen.
 */

import { resolveConnectorTurn, type ConnectorTurnDeps, type ConnectorTurnResult } from "../link/connector-turn.js";
import { readActingOwnerPresence, type OwnerReading } from "../permissions/source/no-owner.js";
import { DecisionError } from "./model.js";
import { assignUnownedThreadDecisionOwner, listUnownedOpenThreadDecisions } from "./store.js";
import type { Decision } from "./types.js";

export interface DecisionOwnerDeps {
  /** The owner set. Default: the permission source of this installation, allowed owners only. */
  ownerPresence?: () => OwnerReading;
  /** The contact whose turn is asking, or null. Default: the daemon's record of the current turn. */
  callerContactId?: () => string | null;
  /** What the default caller reads to classify the turn (`resolveConnectorTurn`). Default: this process's turn. */
  turn?: ConnectorTurnDeps;
}

export type DecisionOwnerFallback =
  | { kind: "caller"; ownerId: string }
  | { kind: "single_owner"; ownerId: string }
  | { kind: "refused"; error: DecisionError };

/** The human owner a thread decision without one gets, or why there is none (never an agent, never "unassigned"). */
export function resolveThreadDecisionOwner(deps: DecisionOwnerDeps = {}): DecisionOwnerFallback {
  const presence = (deps.ownerPresence ?? readActingOwnerPresence)();
  if (presence.kind === "unreadable")
    return {
      kind: "refused",
      error: new DecisionError(
        "DECISION_OWNER_UNREADABLE",
        "The installation's owners could not be read, so this decision would reach no one. Nothing was recorded.",
        { exitCode: 1, suggestedAction: "Run the same command again; if it keeps failing, run ravi doctor." },
      ),
    };
  if (presence.kind === "no_owner")
    return {
      kind: "refused",
      error: new DecisionError(
        "DECISION_NO_OWNER",
        "This installation has no owner, so a decision asked here would reach no one. Nothing was recorded.",
        {
          exitCode: 3,
          suggestedAction: "Claim the installation from its terminal (ravi owner claim), then ask again.",
        },
      ),
    };
  const owners = [...new Set(presence.ownerContactIds)];
  const caller = safeCaller(deps);
  if (caller && owners.includes(caller)) return { kind: "caller", ownerId: caller };
  if (owners.length === 1) return { kind: "single_owner", ownerId: owners[0]! };
  return {
    kind: "refused",
    error: new DecisionError(
      "DECISION_OWNER_AMBIGUOUS",
      "This installation has more than one owner and the person asking is none of them, so Ravi cannot choose who answers. Nothing was recorded.",
      { exitCode: 2, suggestedAction: "Pass --owner human:<contact-id> with the owner who should answer." },
    ),
  };
}

/** Like `resolveThreadDecisionOwner`, for a caller that records the decision: the owner, or the refusal thrown. */
export function requireThreadDecisionOwner(deps: DecisionOwnerDeps = {}): { ownerType: "human"; ownerId: string } {
  const resolved = resolveThreadDecisionOwner(deps);
  if (resolved.kind === "refused") throw resolved.error;
  return { ownerType: "human", ownerId: resolved.ownerId };
}

function safeCaller(deps: DecisionOwnerDeps): string | null {
  try {
    return deps.callerContactId ? deps.callerContactId() : turnCallerContactId(resolveConnectorTurn(deps.turn));
  } catch {
    // no-cause: an unreadable turn only loses the caller preference; the single-owner rule still applies.
    return null;
  }
}

/** The person whose turn this is, from the daemon's record: the speaker, or the person a refused relay acted for. */
export function turnCallerContactId(result: ConnectorTurnResult = resolveConnectorTurn()): string | null {
  const speakers = result.ok
    ? [result.turn.speaker]
    : [result.delegatedRequester?.speaker, result.relay?.speaker, result.candidate?.speaker];
  for (const speaker of speakers)
    if (speaker && (speaker.kind === "owner" || speaker.kind === "contact") && speaker.contactId)
      return speaker.contactId;
  return null;
}

export const OWNER_FALLBACK_ACTOR = "ravi:owner-fallback";

/** The codes `resolveThreadDecisionOwner` refuses with. */
export const OWNER_REFUSAL_CODES = [
  "DECISION_NO_OWNER",
  "DECISION_OWNER_UNREADABLE",
  "DECISION_OWNER_AMBIGUOUS",
] as const;

/**
 * Decisions recorded before this rule (or by a path that skipped it) still reach nobody: give each open one the
 * installation's single owner and deliver it again. The caller who asked is not known any more, so only the owner
 * rule applies; with no owner, an unreadable owner set or several owners nothing changes and the count says so.
 */
export function reconcileUnownedThreadDecisions(
  deps: Pick<DecisionOwnerDeps, "ownerPresence"> = {},
  limit = 25,
): {
  assigned: Decision[];
  left: number;
  refused: DecisionError["code"] | null;
} {
  const unowned = listUnownedOpenThreadDecisions(limit);
  if (!unowned.length) return { assigned: [], left: 0, refused: null };
  const resolved = resolveThreadDecisionOwner({ ...deps, callerContactId: () => null });
  if (resolved.kind === "refused") return { assigned: [], left: unowned.length, refused: resolved.error.code };
  const assigned: Decision[] = [];
  for (const decision of unowned) {
    const updated = assignUnownedThreadDecisionOwner(decision.id, resolved.ownerId, OWNER_FALLBACK_ACTOR);
    if (updated) assigned.push(updated);
  }
  return { assigned, left: unowned.length - assigned.length, refused: null };
}
