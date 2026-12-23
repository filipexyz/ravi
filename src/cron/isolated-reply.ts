import { dbFindChat, dbGetInstance, dbGetSessionOutputAttachment, getDefaultAgentId } from "../router/router-db.js";
import { getUnexpiredSession, resolveSession } from "../router/sessions.js";
import type { MessageTarget, RuntimeLaunchPrompt } from "../runtime/message-types.js";
import { runtimeChannelsMatch, runtimeChatIdVariants } from "../runtime/session-chat-identity.js";
import { resolveSessionOutputTarget } from "../runtime/session-output-target.js";
import type { CronJob } from "./types.js";

// The isolated execution session does not own the destination chat. Never
// attach it there: doing so would redirect inbound messages as a side effect.
export function isolatedReplySnapshot(job: CronJob) {
  if (job.sessionTarget !== "isolated" || !job.replySession) return undefined;
  const session = resolveSession(job.replySession);
  if (!session || session.agentId !== (job.agentId ?? getDefaultAgentId())) return undefined;
  if (job.replySession.startsWith("agent:") && session.sessionKey !== job.replySession) return undefined;
  const output = dbGetSessionOutputAttachment(session.sessionKey);
  const account = job.accountId ?? session.lastAccountId;
  if (!output || !session.lastChannel || !session.lastTo || !account) return undefined;
  const snapshot = {
    sessionKey: session.sessionKey,
    createdAt: session.createdAt,
    subscriptionId: output.id,
    outputAt: output.outputAttachedAt,
    chatId: output.chatId,
    account,
  };
  // A later account remap must not promote a failed admission to a valid one.
  const source = {
    channel: session.lastChannel,
    accountId: account,
    chatId: session.lastTo,
    threadId: session.lastThreadId,
  };
  return bindIsolatedReply(snapshot, session.agentId, source) ? snapshot : undefined;
}

export interface IsolatedReplySnapshot {
  sessionKey: string;
  createdAt: number;
  subscriptionId: number;
  outputAt?: number;
  chatId: string;
  account: string;
}

export function bindIsolatedReply(
  snapshot: IsolatedReplySnapshot | undefined,
  agentId: string,
  source: RuntimeLaunchPrompt["source"],
): MessageTarget | null {
  if (!snapshot?.account || !source || !snapshot.sessionKey) return null;
  const session = getUnexpiredSession(snapshot.sessionKey);
  if (!session || session.agentId !== agentId || session.createdAt !== snapshot.createdAt) return null;
  const output = dbGetSessionOutputAttachment(session.sessionKey);
  if (
    !output ||
    output.chatId !== snapshot.chatId ||
    output.id !== snapshot.subscriptionId ||
    output.outputAttachedAt !== snapshot.outputAt
  )
    return null;
  const { target } = resolveSessionOutputTarget({ sessionKey: session.sessionKey, fallback: undefined });
  if (!target?.instanceId || target.canonicalChatId !== snapshot.chatId) return null;
  const account = dbGetInstance(snapshot.account);
  if (account && (account.enabled === false || !runtimeChannelsMatch(account.channel, target.channel))) return null;
  if ((account?.instanceId || snapshot.account) !== target.instanceId) return null;
  if (source.accountId !== snapshot.account || (source.instanceId && source.instanceId !== target.instanceId))
    return null;
  if (source.canonicalChatId && source.canonicalChatId !== target.canonicalChatId) return null;
  if (!runtimeChannelsMatch(source.channel, target.channel)) return null;
  if (source.threadId !== target.threadId) return null;
  if (source.chatId !== target.chatId) {
    // A saved group reference and the platform address can differ. Require
    // reciprocal aliases and the exact pinned chat in this account. Never
    // infer identity from a shared bare identifier or a thread parent.
    if (
      target.threadId ||
      !runtimeChatIdVariants(source.chatId).includes(target.chatId) ||
      !runtimeChatIdVariants(target.chatId).includes(source.chatId)
    )
      return null;
    const chat = dbFindChat({ channel: target.channel, instanceId: target.instanceId, platformChatId: source.chatId });
    if (chat?.id !== snapshot.chatId || chat.chatType !== "group") return null;
  }
  return target;
}
