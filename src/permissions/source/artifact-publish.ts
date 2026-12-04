import { CliExpectedError } from "../../cli/expected-error.js";
import { type ActorLimitContextLike, isTurnHeldBelowAgent } from "../actor-limit.js";

/**
 * A held turn (a person below the agent's break-glass, or a held relay) publishes only the artifacts its OWN session
 * made: the ledger entry points at a file or a blob the daemon reads with its own authority, so another session's
 * artifact is another person's file. The operator and a turn with break-glass are not narrowed.
 */
type ArtifactOwnerContext = (ActorLimitContextLike & { readonly sessionKey?: string }) | null | undefined;

/**
 * The artifacts a turn may see. `null` = no narrowing (the operator, a turn with break-glass, no context). A held turn
 * sees only the artifacts its OWN session made: `{ sessionKey }` is the exact `session_key` it may list, and
 * `{ sessionKey: null }` is a held turn with no session, which owns nothing.
 */
export function heldTurnArtifactScope(context: ArtifactOwnerContext): { readonly sessionKey: string | null } | null {
  if (!context || !isTurnHeldBelowAgent(context)) return null;
  return { sessionKey: context.sessionKey ?? null };
}

/** True when a held turn must not see this artifact: it was not made by the turn's own session. */
export function isArtifactHiddenFromHeldTurn(
  artifact: { readonly sessionKey?: string | undefined },
  context: ArtifactOwnerContext,
): boolean {
  const scope = heldTurnArtifactScope(context);
  if (!scope) return false;
  return !(artifact.sessionKey && artifact.sessionKey === scope.sessionKey);
}

export function assertHeldTurnMayPublishArtifact(
  artifact: { readonly id: string; readonly sessionKey?: string | undefined },
  context: ArtifactOwnerContext,
): void {
  if (!isArtifactHiddenFromHeldTurn(artifact, context)) return;
  throw new CliExpectedError(
    `Permission denied: artifact ${artifact.id} was not made by this session, and a turn held below the agent publishes only its own session's artifacts`,
    "PERMISSION_DENIED",
    1,
    "Create the artifact in this session, or ask the operator to publish it",
  );
}
