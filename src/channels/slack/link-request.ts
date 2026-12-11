/**
 * Slack adapter for `ravi link`. The identity core asks only for "this
 * approval link, to this person, privately" and gets one typed result back;
 * every Slack choice lives here:
 *
 * - asked in a shared channel or thread: an ephemeral card for that person
 *   alone in the same chat and thread, the URL only in the button; if the
 *   ephemeral is refused (by the credential broker or by Slack), the same card
 *   in their DM with the app, authorized on its own method;
 * - asked in a DM, or answering a private message: a text message to their
 *   user id with the link as a labelled markdown link, unfurl off;
 * - what a refusal means: sanitized causes per path, never the URL or text.
 */

import type {
  LinkChatTarget,
  LinkDeliveryResult,
  LinkDmRoute,
  LinkMessageOptions,
  LinkRequestDelivery,
} from "../../identity-link/link-dm.js";
import { linkRequestCopy } from "../../identity-link/link-dm.js";
import type { SlackBlockKitBlock } from "./block-kit.js";
import { SLACK_LINK_OPEN_ACTION_ID } from "./link-open.js";
import {
  lookupSlackUserEmail,
  type SlackPrivateCardResult,
  type SlackTextSendDependencies,
  sendSlackPrivateCards,
  sendSlackText,
  slackDeliveryCause,
} from "./text-send.js";

export interface SlackLinkAdapter {
  send(target: LinkChatTarget, text: string, options?: LinkMessageOptions): Promise<{ chatId: string }>;
  sendLinkRequest(route: LinkDmRoute, request: LinkRequestDelivery): Promise<LinkDeliveryResult>;
  lookupEmail(route: LinkDmRoute): Promise<string | null>;
}

/** `deps` overrides the Slack transport (tests); the authority is always the identity-link service. */
export function createSlackLinkAdapter(deps: SlackTextSendDependencies = {}): SlackLinkAdapter {
  const slackDeps: SlackTextSendDependencies = {
    ...deps,
    authority: { kind: "internal-service", service: "identity-link" },
  };

  async function send(target: LinkChatTarget, text: string, options: LinkMessageOptions = {}) {
    const delivered = await sendSlackText(
      {
        accountId: target.accountId,
        chatId: target.chatId,
        text,
        ...(target.threadId ? { threadId: target.threadId } : {}),
        ...(options.privateLink ? { unfurlLinks: false } : {}),
      },
      slackDeps,
    );
    // Slack answers a user id with the DM channel the message landed in.
    const landed = delivered.raw.channel;
    return { chatId: typeof landed === "string" && landed ? landed : target.chatId };
  }

  return {
    send,

    async sendLinkRequest(route, request): Promise<LinkDeliveryResult> {
      const shared = route.origin && !isSlackDirectMessage(route.origin.chatId) && !request.answeringDm;
      if (shared && route.origin) {
        const card = linkRequestSlackCard(request);
        let result: SlackPrivateCardResult;
        try {
          result = await sendSlackPrivateCards(
            {
              accountId: route.accountId,
              chatId: route.origin.chatId,
              ...(route.origin.threadId ? { threadId: route.origin.threadId } : {}),
              userIds: [route.recipient],
              text: card.text,
              blocks: card.blocks,
            },
            slackDeps,
          );
        } catch (cause) {
          return { status: "unavailable", reasons: { slack: slackDeliveryCause(cause) }, cause };
        }
        const landed = result.deliveries.find((delivery) => delivery.userId === route.recipient);
        if (landed) {
          // After an ephemeral, later notes go to the user id (Slack answers it with their DM), never the chat.
          return { status: "delivered", chatId: landed.kind === "dm" ? landed.chatId : route.recipient };
        }
        const failure = result.failures.find((entry) => entry.userId === route.recipient);
        return {
          status: "refused",
          reasons: definedReasons(failure?.causes) ?? { slack: "error" },
          cause: new Error("Slack refused the private link message in the chat and in the DM."),
        };
      }

      const copy = linkRequestCopy(request);
      try {
        const landed = await send(
          { channel: "slack", accountId: route.accountId, chatId: route.recipient },
          [copy.lead, `[Abrir e aprovar o vínculo](${request.approveUrl})`, copy.note].join("\n\n"),
          { privateLink: true },
        );
        return { status: "delivered", chatId: landed.chatId };
      } catch (cause) {
        return { status: "refused", reasons: { dm: slackDeliveryCause(cause) }, cause };
      }
    },

    async lookupEmail(route) {
      try {
        return await lookupSlackUserEmail({ accountId: route.accountId, userId: route.recipient }, slackDeps);
      } catch {
        // no-cause: the email is an optional hint for the Console; without it the link still works
        return null;
      }
    },
  };
}

/** The per-path causes Slack reported, without the paths it never tried. */
function definedReasons(causes: { readonly ephemeral?: string; readonly dm?: string } | undefined) {
  const entries = Object.entries(causes ?? {}).filter((entry): entry is [string, string] => Boolean(entry[1]));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Slack direct-message conversation ids start with `D`: already private. */
function isSlackDirectMessage(chatId: string): boolean {
  return chatId.startsWith("D");
}

/** Slack layout of the approval request: the URL only in the button. */
export function linkRequestSlackCard(
  input: Pick<LinkRequestDelivery, "approveUrl" | "displayName" | "expiresInMinutes">,
): {
  text: string;
  blocks: SlackBlockKitBlock[];
} {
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
