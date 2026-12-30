// Whether a turn may send media only to its own chat. One place for the answer, read from the marks the runtime issued
// on the turn's context (`hold.ts`, `issued-marks.ts`), never from text: a turn confined to the session workspace (a
// person held below the agent, a held relay, a contact narrowed to the chat grants), or any turn with a contact behind it
// unless that contact is the installation owner acting with the owner's authority on this turn. Pure, no store imports.
//
// When permissions are decided by the Console, this is where that policy is read: the decision arrives as a mark on the
// turn context and this predicate reads it instead of deriving it. The media senders and their refusal stay the same.

import { confinedToSessionWorkspace, type ActorLimitContextLike } from "./hold.js";
import { ownerContactOfTurn, personContactOfTurn } from "./issued-marks.js";

export function mediaTargetLockedToTurnChat(context: ActorLimitContextLike | null | undefined): boolean {
  if (!context) return false;
  if (confinedToSessionWorkspace(context)) return true;
  const person = personContactOfTurn(context.metadata);
  if (!person) return false;
  return ownerContactOfTurn(context.metadata) !== person;
}
