import { CliExpectedError } from "../../cli/expected-error.js";
import { type ActorLimitContextLike, isTurnHeldBelowAgent } from "../actor-limit.js";

/**
 * A held turn (a person below the agent's break-glass, or a held relay) publishes only the artifacts its OWN session
 * made: the ledger entry points at a file or a blob the daemon reads with its own authority, so another session's
 * artifact is another person's file. The operator and a turn with break-glass are not narrowed.
 */
export function assertHeldTurnMayPublishArtifact(
  artifact: { readonly id: string; readonly sessionKey?: string | undefined },
  context: (ActorLimitContextLike & { readonly sessionKey?: string }) | null | undefined,
): void {
  if (!context || !isTurnHeldBelowAgent(context)) return;
  if (artifact.sessionKey && artifact.sessionKey === context.sessionKey) return;
  throw new CliExpectedError(
    `Permission denied: artifact ${artifact.id} was not made by this session, and a turn held below the agent publishes only its own session's artifacts`,
    "PERMISSION_DENIED",
    1,
    "Create the artifact in this session, or ask the operator to publish it",
  );
}
