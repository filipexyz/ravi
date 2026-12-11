/**
 * Private delivery for `ravi link`.
 *
 * The approval URL carries a single-use token, so it goes straight from the
 * daemon to the chat platform: never through `ravi.outbound.deliver`, NATS,
 * logs, agent output or the session transcript.
 */

import { resolveOutboundAccount } from "../channels/account-resolution.js";
import { canonicalChannelId } from "../channels/capabilities.js";
import { deliverSlackLinkRequest, SlackPrivateLinkDeliveryError } from "../channels/slack/link-request.js";
import { lookupSlackUserEmail, sendSlackText, type SlackTextSendDependencies } from "../channels/slack/text-send.js";
import { CloudAuthError } from "../cloud-auth/errors.js";
import type { LinkRequester } from "../cloud-auth/link-identity.js";
import { resolveOmniConnection } from "../omni-config.js";
import { OmniSender } from "../omni/sender.js";

const SLACK_USER_ID_PATTERN = /^[UW][A-Z0-9]{2,}$/;

export interface LinkChatTarget {
  channel: string;
  accountId: string;
  chatId: string;
  threadId?: string;
}

/** Where the private message to the requester goes. Derived from the turn actor only. */
export interface LinkDmRoute {
  channel: "slack" | "whatsapp";
  accountId: string;
  recipient: string;
  /** Slack user id used for the optional email hint. */
  slackUserId?: string;
  /**
   * The shared chat (and thread) the person asked in, when the channel can
   * show a message there to that person alone. The channel adapter decides
   * how; the identity core never reads it. Absent when they asked in private.
   */
  askedIn?: { chatId: string; threadId?: string };
  /**
   * The message would open a conversation the person did not start (a
   * WhatsApp number written to from a group). Ravi never does that on
   * WhatsApp: the person is asked to write in private instead.
   */
  startsConversation?: boolean;
}

export interface LinkMessageOptions {
  privateLink?: boolean;
}

/** What the identity core asks for: this approval link, to this person, privately. */
export interface LinkRequestDelivery {
  approveUrl: string;
  displayName: string | null;
  expiresInMinutes: number;
  /** The person wrote in private because a write needed their link, not because they ran `ravi link`. */
  answeringDm?: boolean;
}

/**
 * The channel refused every private path. `attempts` holds one sanitized
 * cause per path tried (never the text, URL or payload), for the log.
 */
export class LinkDeliveryError extends Error {
  constructor(readonly attempts: Readonly<Record<string, string>>) {
    super("The channel refused the private link message.");
    this.name = "LinkDeliveryError";
  }
}

export interface LinkMessenger {
  /** Returns the chat the message landed in (Slack answers a user id with its DM channel). */
  send(target: LinkChatTarget, text: string, options?: LinkMessageOptions): Promise<{ chatId: string }>;
  /**
   * Delivers the approval request to `route.recipient` only. Returns the
   * private chat later notes go to, never a shared chat. Throws
   * `LinkDeliveryError` (or the channel error) when nothing reached them.
   */
  sendLinkRequest(route: LinkDmRoute, request: LinkRequestDelivery): Promise<{ chatId: string }>;
  /** Best-effort email of the person on the chat platform. Null when unknown. */
  lookupEmail(route: LinkDmRoute): Promise<string | null>;
}

/**
 * Resolve the private chat with the author. Slack posts to the user id (Slack
 * opens the DM with the app). WhatsApp answers in the same chat when the turn
 * is already a direct chat; from a group it names the sender's own number,
 * marked `startsConversation`, which the caller must not write to first.
 */
export function resolveLinkDmRoute(
  requester: LinkRequester,
  resolveAccount: typeof resolveOutboundAccount = resolveOutboundAccount,
): LinkDmRoute {
  const origin = requester.origin;
  const sender = requester.platformUserId;
  if (!origin || !sender) throw dmUnsupported();

  const channel = canonicalChannelId(origin.channel);
  if (channel === "slack") {
    const resolved = resolveAccount(origin.accountId, { channel: "slack" });
    if (resolved.kind !== "native" || resolved.provider !== "slack" || !SLACK_USER_ID_PATTERN.test(sender)) {
      throw dmUnsupported();
    }
    // A DM (`D…`) already is private; anywhere else Slack can show the link in place to the sender alone.
    const askedIn = origin.chatId.startsWith("D")
      ? undefined
      : { chatId: origin.chatId, ...(origin.threadId ? { threadId: origin.threadId } : {}) };
    return {
      channel: "slack",
      accountId: resolved.accountId,
      recipient: sender,
      slackUserId: sender,
      ...(askedIn ? { askedIn } : {}),
    };
  }

  if (channel === "whatsapp") {
    const resolved = resolveAccount(origin.accountId, { channel: "whatsapp" });
    if (resolved.kind !== "omni") throw dmUnsupported();
    const fromGroup = isWhatsAppGroupChat(origin.chatId);
    const recipient = fromGroup ? sender : origin.chatId;
    if (isWhatsAppGroupChat(recipient)) throw dmUnsupported();
    return {
      channel: "whatsapp",
      accountId: origin.accountId,
      recipient,
      ...(fromGroup ? { startsConversation: true } : {}),
    };
  }

  throw dmUnsupported();
}

/** `slack` overrides the Slack transport (tests); the authority is always the identity-link service. */
export function createChannelLinkMessenger(slack: SlackTextSendDependencies = {}): LinkMessenger {
  const slackDeps: SlackTextSendDependencies = {
    ...slack,
    authority: { kind: "internal-service", service: "identity-link" },
  };
  const messenger: LinkMessenger = {
    async send(target, text, options = {}) {
      const channel = canonicalChannelId(target.channel);
      if (channel === "slack") {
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
        const landed = delivered.raw.channel;
        return { chatId: typeof landed === "string" && landed ? landed : target.chatId };
      }

      if (channel === "whatsapp") {
        const resolved = resolveOutboundAccount(target.accountId, { channel: "whatsapp" });
        const connection = resolveOmniConnection();
        if (resolved.kind !== "omni" || !connection) throw new Error("WhatsApp delivery is not configured");
        const sender = new OmniSender(connection.apiUrl, connection.apiKey);
        await sender.send(resolved.instanceId, toWhatsAppJid(target.chatId), text);
        return { chatId: target.chatId };
      }

      throw new Error(`Link messages are not supported on ${channel}`);
    },

    async sendLinkRequest(route, request) {
      if (route.channel === "slack" && route.askedIn && !request.answeringDm) {
        try {
          return await deliverSlackLinkRequest(
            {
              accountId: route.accountId,
              userId: route.recipient,
              chatId: route.askedIn.chatId,
              ...(route.askedIn.threadId ? { threadId: route.askedIn.threadId } : {}),
              approveUrl: request.approveUrl,
              displayName: request.displayName,
              expiresInMinutes: request.expiresInMinutes,
            },
            slackDeps,
          );
        } catch (error) {
          if (error instanceof SlackPrivateLinkDeliveryError) throw new LinkDeliveryError(error.causes);
          throw error;
        }
      }
      return messenger.send(
        { channel: route.channel, accountId: route.accountId, chatId: route.recipient },
        linkRequestDmText({
          approveUrl: request.approveUrl,
          channel: route.channel,
          displayName: request.displayName,
          expiresInMinutes: request.expiresInMinutes,
          ...(request.answeringDm ? { answeringDm: true } : {}),
        }),
        { privateLink: true },
      );
    },

    async lookupEmail(route) {
      if (route.channel !== "slack" || !route.slackUserId) return null;
      try {
        return await lookupSlackUserEmail({ accountId: route.accountId, userId: route.slackUserId }, slackDeps);
      } catch {
        return null;
      }
    },
  };
  return messenger;
}

function isWhatsAppGroupChat(chatId: string): boolean {
  return chatId.startsWith("group:") || chatId.endsWith("@g.us");
}

function toWhatsAppJid(chatId: string): string {
  return chatId.startsWith("group:") ? `${chatId.slice("group:".length)}@g.us` : chatId;
}

function dmUnsupported(): CloudAuthError {
  return new CloudAuthError(
    "LINK_DM_UNSUPPORTED",
    "Ravi cannot send a private message to this person on this channel.",
  );
}

// ---------------------------------------------------------------------------
// Copy (PT-BR, the language the chats run in)
// ---------------------------------------------------------------------------

export function linkRequestDmText(input: {
  approveUrl: string;
  channel: LinkDmRoute["channel"];
  displayName: string | null;
  expiresInMinutes: number;
  /** The person wrote in private because a write needed their link, not because they ran `ravi link`. */
  answeringDm?: boolean;
}): string {
  const greeting = input.displayName ? `Oi, ${firstName(input.displayName)}!` : "Oi!";
  const link = input.channel === "slack" ? `[Abrir e aprovar o vínculo](${input.approveUrl})` : input.approveUrl;
  return [
    input.answeringDm
      ? `${greeting} Para eu fazer coisas no seu nome no Ravi Console, aprove o vínculo deste chat com a sua conta.`
      : `${greeting} Você pediu para vincular este chat à sua conta do Ravi Console.`,
    link,
    `O link é só seu, vale por ${input.expiresInMinutes} minutos e funciona uma vez. Se não foi você que pediu, ignore esta mensagem.`,
  ].join("\n\n");
}

export function linkApprovedDmText(consoleUrl: string): string {
  return `Pronto: este chat está vinculado à sua conta do Ravi Console. Para desfazer, peça para eu rodar \`ravi unlink\` ou acesse ${consoleUrl}/link.`;
}

export function linkApprovedOriginText(displayName: string | null): string {
  return displayName ? `Vínculo confirmado para ${firstName(displayName)}. ✓` : "Vínculo confirmado. ✓";
}

export function linkDeniedDmText(): string {
  return "Tudo certo, não vinculei nada.";
}

export function linkExpiredDmText(options: { awaitingDm?: boolean } = {}): string {
  return options.awaitingDm
    ? "O link de vínculo expirou sem aprovação. Se ainda quiser vincular, me mande qualquer mensagem aqui que eu mando outro."
    : "O link de vínculo expirou sem aprovação. Se ainda quiser vincular, é só pedir de novo.";
}

/** A new message in the private chat while the approval link is still valid. */
export function linkPendingDmText(expiresInMinutes: number): string {
  return `Seu link de vínculo está na mensagem acima e ainda vale por ${expiresInMinutes} minutos. Assim que você aprovar, eu confirmo aqui e você pode pedir de novo.`;
}

/** The person was already linked when they wrote in private. */
export function linkAlreadyLinkedDmText(): string {
  return "Sua conta do Ravi Console já está vinculada a este chat. Pode pedir de novo.";
}

/** The approval link could not be created or sent right now. */
export function linkUnavailableDmText(): string {
  return "Não consegui gerar o link de vínculo agora. Me mande outra mensagem daqui a pouco que eu tento de novo.";
}

function firstName(displayName: string): string {
  return displayName.trim().split(/\s+/)[0] ?? displayName;
}
