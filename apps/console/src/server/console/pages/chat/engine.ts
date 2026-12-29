import { ConsoleApiError } from "@/server/console/api-error";

type Env = Record<string, string | undefined>;

/**
 * Installation capability for the model the Console runs itself (voice and the
 * text agent, through the AI Gateway), never overridden by an entitlement or
 * Page metadata.
 */
export function pageChatEngineEnabled(env: Env = process.env): boolean {
  return env.RAVI_PAGES_AI_ENABLED === undefined
    ? env.RAVI_AUTH_MODE !== "oidc"
    : env.RAVI_PAGES_AI_ENABLED === "1";
}

/**
 * Installation capability for the text chat answered by the installation's own
 * Ravi agent (the site's `pageChat.raviAgent`), with no model in the Console.
 * Off unless the installation sets `RAVI_PAGES_RAVI_CHAT_ENABLED=1`.
 */
export function pageChatRaviChatEnabled(env: Env = process.env): boolean {
  return env.RAVI_PAGES_RAVI_CHAT_ENABLED === "1";
}

/** Whether the text chat rooms exist at all: either the Console model or the Ravi agent answers them. */
export function pageChatRoomsEnabled(env: Env = process.env): boolean {
  return pageChatEngineEnabled(env) || pageChatRaviChatEnabled(env);
}

/**
 * Whether a text turn goes straight to the installation's Ravi agent instead
 * of the Console model: only when the Console model is off and the Ravi chat is on.
 */
export function pageChatAnswersWithRavi(env: Env = process.env): boolean {
  return !pageChatEngineEnabled(env) && pageChatRaviChatEnabled(env);
}

export function requirePageChatEngine() {
  if (!pageChatEngineEnabled()) throw new ConsoleApiError(503, { error: "page_chat_engine_disabled" });
}

export function requirePageChatRooms() {
  if (!pageChatRoomsEnabled()) throw new ConsoleApiError(503, { error: "page_chat_engine_disabled" });
}
