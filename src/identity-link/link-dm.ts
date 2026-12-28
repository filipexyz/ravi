/**
 * Private delivery contract for `ravi link`.
 *
 * The identity core asks a channel adapter for one thing: this approval link,
 * to this person, privately. How a channel shows it, and what a channel's
 * refusal means, live in the adapter (`src/channels/link-messenger.ts`), which
 * answers with one typed result. The approval URL carries a single-use token,
 * so it goes straight from the daemon to the chat platform: never through
 * `ravi.outbound.deliver`, NATS, logs, agent output or the session transcript.
 */

import { resolveOutboundAccount } from "../channels/account-resolution.js";
import { canonicalChannelId } from "../channels/capabilities.js";
import { CloudAuthError } from "../cloud-auth/errors.js";
import type { LinkRequester } from "../cloud-auth/link-identity.js";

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
  /**
   * The chat (and thread) the person asked in. The channel adapter decides
   * whether and how to reach them privately there; the core never reads it.
   */
  origin?: { chatId: string; threadId?: string };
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
 * The adapter's one answer. `refused`: the channel (or its credential broker)
 * said no on every private path; `unavailable`: the channel could not be
 * used at all. `reasons` holds sanitized codes per path, never the URL, the
 * text or the payload; `error` is the underlying error, kept as the cause.
 */
export type LinkDeliveryResult =
  | { status: "delivered"; chatId: string }
  | { status: "refused" | "unavailable"; reasons: Readonly<Record<string, string>>; cause?: unknown };

export interface LinkMessenger {
  /** Returns the chat the message landed in (a platform may answer a user id with its private chat). */
  send(target: LinkChatTarget, text: string, options?: LinkMessageOptions): Promise<{ chatId: string }>;
  /**
   * Delivers the approval request to `route.recipient` only. `delivered`
   * names the private chat later notes go to, never a shared chat.
   */
  sendLinkRequest(route: LinkDmRoute, request: LinkRequestDelivery): Promise<LinkDeliveryResult>;
  /** Best-effort email of the person on the chat platform. Null when unknown. */
  lookupEmail(route: LinkDmRoute): Promise<string | null>;
}

/**
 * Resolve who receives the private link and on which account, from the turn
 * actor only. Slack: the sender's user id on a native account. WhatsApp: the
 * same chat when the turn is already a direct chat; from a group the sender's
 * own number, marked `startsConversation`, which the caller must not write to
 * first. The adapter decides how the message reaches them.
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
    return {
      channel: "slack",
      accountId: resolved.accountId,
      recipient: sender,
      origin: { chatId: origin.chatId, ...(origin.threadId ? { threadId: origin.threadId } : {}) },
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
      origin: { chatId: origin.chatId, ...(origin.threadId ? { threadId: origin.threadId } : {}) },
      ...(fromGroup ? { startsConversation: true } : {}),
    };
  }

  throw dmUnsupported();
}

function isWhatsAppGroupChat(chatId: string): boolean {
  return chatId.startsWith("group:") || chatId.endsWith("@g.us");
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

/**
 * The words of the approval request, without the link: each adapter places
 * the link in its own syntax between `lead` and `note`.
 */
export function linkRequestCopy(input: {
  displayName: string | null;
  expiresInMinutes: number;
  /** The person wrote in private because a write needed their link, not because they ran `ravi link`. */
  answeringDm?: boolean;
}): { lead: string; note: string } {
  const greeting = input.displayName ? `Oi, ${firstName(input.displayName)}!` : "Oi!";
  return {
    lead: input.answeringDm
      ? `${greeting} Para eu fazer coisas no seu nome no Ravi Console, aprove o vínculo deste chat com a sua conta.`
      : `${greeting} Você pediu para vincular este chat à sua conta do Ravi Console.`,
    note: `O link é só seu, vale por ${input.expiresInMinutes} minutos e funciona uma vez. Se não foi você que pediu, ignore esta mensagem.`,
  };
}

/** The approval request as plain text, the link on its own line. */
export function linkRequestDmText(input: {
  approveUrl: string;
  displayName: string | null;
  expiresInMinutes: number;
  answeringDm?: boolean;
}): string {
  const copy = linkRequestCopy(input);
  return [copy.lead, input.approveUrl, copy.note].join("\n\n");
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
