/**
 * Slack adapter for the private `ravi link` approval request. The identity
 * core asks only for "this approval link, to this person, privately"; this
 * adapter decides how Slack shows it: an ephemeral card in the chat (and
 * thread) the person asked in, falling back to their DM with the app. The
 * URL lives only in the button, never in the notification text.
 */

import type { SlackBlockKitBlock } from "./block-kit.js";
import { SLACK_LINK_OPEN_ACTION_ID } from "./link-open.js";
import { type SlackTextSendDependencies, sendSlackPrivateCards } from "./text-send.js";

export interface SlackLinkRequestCopy {
  readonly approveUrl: string;
  readonly displayName: string | null;
  readonly expiresInMinutes: number;
}

export interface SlackLinkRequestInput extends SlackLinkRequestCopy {
  readonly accountId: string;
  /** Slack user id of the person who asked (the verified sender). */
  readonly userId: string;
  /** The shared chat (and thread) they asked in. */
  readonly chatId: string;
  readonly threadId?: string;
}

/** Both private paths refused. `causes` holds sanitized codes per attempt. */
export class SlackPrivateLinkDeliveryError extends Error {
  constructor(readonly causes: { readonly ephemeral?: string; readonly dm?: string }) {
    super("Slack refused the private link message in the chat and in the DM.");
    this.name = "SlackPrivateLinkDeliveryError";
  }
}

/**
 * Shows the approval card to `userId` alone. Returns the chat later private
 * notes go to: the user id after an ephemeral (Slack answers it with their
 * DM), or the DM channel when the card landed there. Never the shared chat.
 */
export async function deliverSlackLinkRequest(
  input: SlackLinkRequestInput,
  dependencies: SlackTextSendDependencies = {},
): Promise<{ chatId: string; kind: "ephemeral" | "dm" }> {
  const card = linkRequestSlackMessage(input);
  const result = await sendSlackPrivateCards(
    {
      accountId: input.accountId,
      chatId: input.chatId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      userIds: [input.userId],
      text: card.text,
      blocks: card.blocks,
    },
    dependencies,
  );
  const landed = result.deliveries.find((delivery) => delivery.userId === input.userId);
  if (!landed) {
    const failure = result.failures.find((entry) => entry.userId === input.userId);
    throw new SlackPrivateLinkDeliveryError(failure?.causes ?? {});
  }
  return { chatId: landed.kind === "dm" ? landed.chatId : input.userId, kind: landed.kind };
}

/** Slack layout of the approval request: the URL only in the button. */
export function linkRequestSlackMessage(input: SlackLinkRequestCopy): { text: string; blocks: SlackBlockKitBlock[] } {
  const first = input.displayName?.trim().split(/\s+/)[0];
  const greeting = first ? `Oi, ${first}!` : "Oi!";
  const lead = `${greeting} Para eu fazer isso no seu nome, falta vincular este chat à sua conta do Ravi Console.`;
  const note = `Só você vê esta mensagem. O link é só seu, vale por ${input.expiresInMinutes} minutos e funciona uma vez. Depois de aprovar, me peça de novo. Se não foi você que pediu, ignore.`;
  return {
    text: `${lead} (só você vê esta mensagem)`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: lead } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: SLACK_LINK_OPEN_ACTION_ID,
            text: { type: "plain_text", text: "Vincular minha conta", emoji: false },
            style: "primary",
            url: input.approveUrl,
          },
        ],
      },
      { type: "context", elements: [{ type: "mrkdwn", text: note }] },
    ],
  };
}
