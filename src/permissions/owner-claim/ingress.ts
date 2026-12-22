/**
 * The owner claim at the channel's first point (spec permissions/owner-claim).
 *
 * Until now the code was read by the session dispatcher, after the channel had routed the message and applied its
 * DM policy and the owner guard. A DM that a closed or pairing policy, a missing route or the guard holds for review
 * never got there, so an operator who needs the claim most (an installation with no owner) could be locked out of it
 * once such a policy applies. Each channel adapter now calls this at the first point of its inbound path, before the
 * route, `dmPolicy` (`closed`, `pairing`), the "no route" discard and the owner guard.
 *
 * Channel-free: the adapter says whether the message is a direct message from a verified human and hands over the
 * platform sender; this module reads the code and redeems it with the same service the dispatcher uses
 * (`redeemOwnerClaimCode`, which checks the code, the bound contact and creates the contact only after that).
 * The dispatcher keeps reading the code as a reserve: a code consumed here is no longer live there.
 */
import { logger } from "../../utils/logger.js";
import { extractOwnerClaimCode } from "./code.js";
import {
  ownerClaimReplyText,
  redeemOwnerClaimCode,
  type OwnerClaimDependencies,
  type OwnerClaimRedeemResult,
  type OwnerClaimSender,
} from "./service.js";

const log = logger.child("permissions:owner-claim-ingress");

/** A message longer than this is never "only a code": it is not read, spends no attempt and goes on. */
const MAX_CLAIM_MESSAGE_CHARS = 400;

export interface OwnerClaimIngressInput {
  /** The message text as the person wrote it (a prompt header line before it is tolerated). */
  readonly text: string;
  /**
   * A direct message (a thread inside a DM counts: it is the same DM). The adapter decides it from the platform's
   * own chat type, never from the text.
   */
  readonly isDirectMessage: boolean;
  /**
   * The platform verified the sender as a person: not an echo of this account's own send, not an agent identity (the
   * adapter has waited for the send record when the number is also an agent's), not a bot, not an edit or a history
   * sync. Anything the adapter cannot vouch for is `false`: an agent that repeated the code must never become owner.
   */
  readonly verifiedHumanSender: boolean;
  readonly sender: OwnerClaimSender;
}

export type OwnerClaimIngressResult =
  | { readonly handled: false }
  | {
      readonly handled: true;
      /** What to answer the person in the same chat (pt-BR). The adapter sends it and acknowledges the message. */
      readonly reply: string;
      readonly result: Exclude<OwnerClaimRedeemResult, { kind: "not_a_claim" }>;
    };

export function consumeOwnerClaimAtIngress(
  input: OwnerClaimIngressInput,
  dependencies?: OwnerClaimDependencies,
): OwnerClaimIngressResult {
  if (!input.isDirectMessage || !input.verifiedHumanSender) return { handled: false };
  if (typeof input.text !== "string" || input.text.length > MAX_CLAIM_MESSAGE_CHARS) return { handled: false };
  if (!input.sender.channel?.trim() || !input.sender.senderId?.trim()) return { handled: false };
  const code = extractOwnerClaimCode(input.text);
  if (!code) return { handled: false };

  let result: OwnerClaimRedeemResult;
  try {
    result = redeemOwnerClaimCode({ code, sender: input.sender }, dependencies);
  } catch (error) {
    // A broken store never swallows a message silently: the person's text goes on to the normal path.
    log.warn("Owner claim could not be read at the channel; the message goes on", {
      channel: input.sender.channel,
      error: error instanceof Error ? error.message : String(error),
    });
    return { handled: false };
  }
  if (result.kind === "not_a_claim") return { handled: false };
  return { handled: true, reply: ownerClaimReplyText(result), result };
}
