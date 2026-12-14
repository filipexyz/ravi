import { getSession, getSessionByName } from "../router/sessions.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";

/** The broker subject is a routing hint. A name can change owners during queueing. */
export function verifiedCloudRecipient(name: string, prompt: RuntimeLaunchPrompt) {
  const key = prompt._cloudRecipientKey;
  const principal = prompt._turnOrigin?.principal;
  if (key === undefined && !(principal?.type === "automation" && principal.id === "cloud-task-watcher")) return;
  const target = typeof key === "string" && key ? getSession(key) : null;
  if (
    !target ||
    (target.name ?? target.sessionKey) !== name ||
    (getSessionByName(name)?.sessionKey ?? target.sessionKey) !== key ||
    (prompt._agentId && prompt._agentId !== target.agentId)
  )
    throw new Error("Cloud recipient missing or changed before admission");
  return target;
}
