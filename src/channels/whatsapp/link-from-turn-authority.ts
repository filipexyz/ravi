/**
 * Who may link a native WhatsApp account from a turn: the operator, and only as the verified sender of the turn.
 *
 * Same classification as the other operator-only actions asked from a chat (`resolveConnectorTurn`, the one behind
 * `ravi update` from a turn), with one difference: the operator asking in a group or channel is accepted too, because
 * the code never goes to the conversation, only to a private notice for that person. A contact, a routine (cron,
 * trigger, heartbeat), an agent and a relay (`ravi sessions send|ask`, which has no person in the chat to show the code
 * to) are refused. A turn Ravi cannot classify is refused like a contact's.
 */

import { type ConnectorTurnDeps, type ConnectorTurnResult, resolveConnectorTurn } from "../../link/connector-turn.js";
import { type LinkAuthority, LinkRefusal } from "./link-from-turn.js";

function ownerTurn(result: ConnectorTurnResult): LinkAuthority | null {
  const turn = result.ok ? result.turn : (result.candidate ?? null);
  if (!turn || turn.speaker.kind !== "owner") return null;
  if (turn.conversation !== "dm" && turn.conversation !== "group") return null;
  const contactId = turn.speaker.contactId?.trim();
  if (!contactId) return null;
  return { actorPrincipal: turn.actorPrincipal, contactId };
}

export function authorizeLinkFromTurn(
  deps: ConnectorTurnDeps = {},
  resolve: (deps: ConnectorTurnDeps) => ConnectorTurnResult = resolveConnectorTurn,
): LinkAuthority {
  let result: ConnectorTurnResult;
  try {
    result = resolve(deps);
  } catch (cause) {
    throw new LinkRefusal(
      "LINK_NOT_OPERATOR",
      "Ravi could not tell who asked in this turn, so no pairing window was opened.",
      "Ask the operator to request it in their own chat with the agent.",
      false,
      cause,
    );
  }
  const authority = ownerTurn(result);
  if (authority) return authority;
  throw new LinkRefusal(
    "LINK_NOT_OPERATOR",
    "Only the operator can link a WhatsApp account, by asking in their own chat with the agent; nothing was opened.",
    "Do not retry from this turn. Tell the person only the operator can link the account.",
  );
}
