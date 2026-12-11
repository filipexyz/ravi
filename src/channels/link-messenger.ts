/**
 * Channel adapters for `ravi link`'s private messages. The identity core
 * (`src/identity-link/`) depends only on the `LinkMessenger` contract; this
 * module picks the adapter by channel. Each adapter decides how its channel
 * reaches the person privately and what a refusal means.
 */

import type { LinkDeliveryResult, LinkMessenger } from "../identity-link/link-dm.js";
import { linkRequestDmText } from "../identity-link/link-dm.js";
import { resolveOmniConnection } from "../omni-config.js";
import { OmniSender } from "../omni/sender.js";
import { resolveOutboundAccount } from "./account-resolution.js";
import { canonicalChannelId } from "./capabilities.js";
import { createSlackLinkAdapter } from "./slack/link-request.js";
import type { SlackTextSendDependencies } from "./slack/text-send.js";

/** `slack` overrides the Slack transport (tests). */
export function createChannelLinkMessenger(slack: SlackTextSendDependencies = {}): LinkMessenger {
  const slackAdapter = createSlackLinkAdapter(slack);

  async function sendWhatsApp(target: { accountId: string; chatId: string }, text: string) {
    const resolved = resolveOutboundAccount(target.accountId, { channel: "whatsapp" });
    const connection = resolveOmniConnection();
    if (resolved.kind !== "omni" || !connection) throw new Error("WhatsApp delivery is not configured");
    const sender = new OmniSender(connection.apiUrl, connection.apiKey);
    await sender.send(resolved.instanceId, toWhatsAppJid(target.chatId), text);
    return { chatId: target.chatId };
  }

  return {
    async send(target, text, options = {}) {
      const channel = canonicalChannelId(target.channel);
      if (channel === "slack") return slackAdapter.send(target, text, options);
      if (channel === "whatsapp") return sendWhatsApp(target, text);
      throw new Error(`Link messages are not supported on ${channel}`);
    },

    async sendLinkRequest(route, request): Promise<LinkDeliveryResult> {
      if (route.channel === "slack") return slackAdapter.sendLinkRequest(route, request);
      // WhatsApp: the route already is the person's private chat.
      try {
        const landed = await sendWhatsApp(
          { accountId: route.accountId, chatId: route.recipient },
          linkRequestDmText(request),
        );
        return { status: "delivered", chatId: landed.chatId };
      } catch (cause) {
        return { status: "unavailable", reasons: { whatsapp: "error" }, cause };
      }
    },

    async lookupEmail(route) {
      return route.channel === "slack" ? slackAdapter.lookupEmail(route) : null;
    },
  };
}

function toWhatsAppJid(chatId: string): string {
  return chatId.startsWith("group:") ? `${chatId.slice("group:".length)}@g.us` : chatId;
}
