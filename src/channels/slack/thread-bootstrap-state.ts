import { getSession } from "../../router/sessions.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { getSlackThreadLifecycle } from "./thread-lifecycle-store.js";

/** A closed or replaced child must not be woken by the saved first instruction. */
export function threadBootstrapState(sessionKey: string, prompt: RuntimeLaunchPrompt) {
  const meta = prompt._slackThreadLifecycle;
  if (meta?.eventType !== "thread.created") return "unrelated";
  const record = getSlackThreadLifecycle(meta.requestId);
  if (
    !record ||
    record.source !== "action" ||
    record.closeSequence !== 0 ||
    record.parentSessionKey !== meta.parentSessionKey ||
    meta.childSessionKey !== sessionKey ||
    record.initiatorContextId !== prompt._turnOrigin?.callerContextId ||
    record.providerThreadId !== meta.providerThreadId ||
    !prompt.source?.actorAgentId ||
    getSession(sessionKey)?.agentId !== prompt.source.actorAgentId
  )
    return "cancelled";
  if (record.status === "starting" || record.status === "root_delivered") return "waiting";
  return record.status === "open" && record.childSessionKey === sessionKey ? "active" : "cancelled";
}
