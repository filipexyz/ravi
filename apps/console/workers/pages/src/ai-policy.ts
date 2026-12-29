/** Explicit installation capability. Cloud deployments without the flag are unchanged. */
export function pagesAiEnabled(env: { RAVI_PAGES_AI_ENABLED?: string }): boolean {
  return env.RAVI_PAGES_AI_ENABLED === undefined || env.RAVI_PAGES_AI_ENABLED === "1";
}

/** The text chat answered by the installation's Ravi agent, with no model in the Console. Off unless set to "1". */
export function pagesRaviChatEnabled(env: { RAVI_PAGES_RAVI_CHAT_ENABLED?: string }): boolean {
  return env.RAVI_PAGES_RAVI_CHAT_ENABLED === "1";
}

/** Whether the text chat (panel, `<ravi-chat>`, rooms) is served: the Console model or the Ravi agent answers it. */
export function pagesTextChatEnabled(env: { RAVI_PAGES_AI_ENABLED?: string; RAVI_PAGES_RAVI_CHAT_ENABLED?: string }): boolean {
  return pagesAiEnabled(env) || pagesRaviChatEnabled(env);
}
