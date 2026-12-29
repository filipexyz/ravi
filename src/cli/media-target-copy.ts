/**
 * The words of the turn-chat refusal (`MEDIA_TARGET_NOT_TURN_CHAT`), kept in a leaf module so the local refusal and the
 * remote gateway's projection use the same fixed copy. Nothing here echoes an identifier, file name or caption.
 */

export const MEDIA_TARGET_NOT_TURN_CHAT = "MEDIA_TARGET_NOT_TURN_CHAT";

export const MEDIA_TARGET_NOT_TURN_CHAT_MESSAGE =
  "Nesta conversa com uma pessoa, a mídia só pode ir para o chat desta conversa. O envio para outro destino foi recusado e nada foi enviado.";

/** The target named another chat, account, channel or thread. */
export const MEDIA_TARGET_NOT_TURN_CHAT_ACTION =
  "Envie nesta conversa sem indicar outro destino. Para outro chat, peça ao operador.";

/** The turn has no recorded chat: removing options does not create one. */
export const MEDIA_TARGET_NO_TURN_CHAT_ACTION =
  "Comece o pedido na conversa onde a mídia deve chegar, ou peça ao operador.";

/** The action for the field the refusal names (`source` = the turn has no recorded chat). */
export function mediaTargetNotTurnChatAction(field: unknown): string {
  return field === "source" ? MEDIA_TARGET_NO_TURN_CHAT_ACTION : MEDIA_TARGET_NOT_TURN_CHAT_ACTION;
}
