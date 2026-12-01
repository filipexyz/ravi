/**
 * The Slack private notice: a message only one person sees, in the chat of the turn.
 *
 * It is sent from this process with the channel's brokered credential (`sendSlackPrivateCards`), not through
 * `ravi.outbound.deliver`: that subject is kept by the replay stream, and a notice may carry a short-lived secret (the
 * WhatsApp pairing code). Slack shows it as an ephemeral message to that person; when Slack refuses the ephemeral
 * (the person cannot see the chat) it lands in their DM with the app, and `scrub` replaces that copy when the secret
 * stops being useful. An ephemeral message is not kept in the conversation, so it has nothing to scrub.
 */

import type { ContextSource } from "../../router/router-db.js";
import type { PrivateNotice } from "../whatsapp/link-from-turn.js";
import { resolveSlackMcpElicitationSurface } from "./mcp-elicitation.js";
import { sendSlackPrivateCards, updateSlackText } from "./text-send.js";

const SLACK_DELIVERY_AUTHORITY = { kind: "internal-service", service: "slack-delivery" } as const;

export interface SlackPrivateNoticeDependencies {
  readonly resolveSurface?: typeof resolveSlackMcpElicitationSurface;
  readonly sendCards?: typeof sendSlackPrivateCards;
  readonly updateText?: typeof updateSlackText;
}

export function slackPrivateNotice(
  target: { readonly source: ContextSource; readonly contactId: string },
  deps: SlackPrivateNoticeDependencies = {},
): PrivateNotice | null {
  const surface = (deps.resolveSurface ?? resolveSlackMcpElicitationSurface)({
    source: target.source,
    contactId: target.contactId,
  });
  if (!surface?.chatId || !surface.userId) return null;
  const sendCards = deps.sendCards ?? sendSlackPrivateCards;
  const updateText = deps.updateText ?? updateSlackText;
  return {
    channel: "slack",
    async send(text) {
      const result = await sendCards(
        {
          accountId: surface.accountId,
          chatId: surface.chatId,
          userIds: [surface.userId],
          text,
          blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
          ...(surface.threadTs ? { threadId: surface.threadTs } : {}),
        },
        { authority: SLACK_DELIVERY_AUTHORITY },
      );
      const delivery = result.deliveries[0];
      if (!delivery) throw new Error("Slack did not deliver the private notice");
      return {
        async scrub(replacement) {
          // Only the DM fallback stays in a conversation; an ephemeral message is not kept there.
          if (delivery.kind !== "dm") return;
          await updateText(
            { accountId: surface.accountId, chatId: delivery.chatId, messageId: delivery.messageId, text: replacement },
            { authority: SLACK_DELIVERY_AUTHORITY },
          );
        },
      };
    },
  };
}
