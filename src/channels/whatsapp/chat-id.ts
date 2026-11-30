import { WhatsAppTransportError } from "./transport/port.js";

/**
 * The chat id the host sends to the transport: a JID without the device suffix (`:12`), so the same chat in any device
 * form is one chat (and one send queue in the sidecar). WhatsApp ids exist only in this module and in the driver.
 *
 * Accepted inputs: JIDs with or without a device suffix (`5511999990001:12@s.whatsapp.net`, `100000000000001@lid`,
 * `120363000000000001@g.us`), the normalized forms Ravi stores (`lid:<digits>`, `group:<id>`), and a bare phone number.
 */

const USER_JID = /^(\d+)(?::\d+)?@(s\.whatsapp\.net|lid)$/i;
const GROUP_JID = /^(\d+(?:-\d+)?)@g\.us$/i;
const NORMALIZED_LID = /^lid:(\d+)$/i;
const NORMALIZED_GROUP = /^group:(\d+(?:-\d+)?)$/i;
/** E.164 allows at most 15 digits: a longer bare number is not a phone (a raw group id has 18). */
const BARE_PHONE = /^\+?(\d{6,15})$/;

export function toTransportChatJid(chatId: string): string {
  const value = chatId.trim();
  const user = USER_JID.exec(value);
  if (user) return `${user[1]}@${user[2]!.toLowerCase()}`;
  const group = GROUP_JID.exec(value);
  if (group) return `${group[1]}@g.us`;
  const lid = NORMALIZED_LID.exec(value);
  if (lid) return `${lid[1]}@lid`;
  const normalizedGroup = NORMALIZED_GROUP.exec(value);
  if (normalizedGroup) return `${normalizedGroup[1]}@g.us`;
  const phone = BARE_PHONE.exec(value);
  if (phone) return `${phone[1]}@s.whatsapp.net`;
  // Never echo the id: it can be a phone number.
  throw new WhatsAppTransportError("invalid_target", "the chat id is not a WhatsApp chat", false);
}
