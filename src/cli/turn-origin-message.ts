import { isDeepStrictEqual } from "node:util";
import { credentialsFileExists } from "../runtime/credentials-store.js";

import { z } from "zod";
import { isBridgeSession } from "../bridge/isolation.js";
import { uniqueInboundMessage } from "../db.js";
import { TURN_SCOPED_AUTHORITY_KIND } from "../permissions/delegation.js";
import { canAccessSession, getScopeContext } from "../permissions/scope.js";
import { dbFindActiveSubscriptionByChat, dbFindChatMessage, dbGetChat } from "../router/router-db.js";
import { getSession } from "../router/sessions.js";
import {
  ADMIN_BOOTSTRAP_AGENT_ID,
  ADMIN_BOOTSTRAP_KIND,
  resolveRuntimeContextById,
} from "../runtime/context-registry.js";
import { runtimeCommandSource } from "../runtime/context-source.js";
import { RAVI_AUTOMATION_PRINCIPAL_ENV } from "../runtime/turn-origin.js";
import { currentConsoleInvocation } from "../sdk/gateway/console-context.js";
import {
  getLatestSessionTurn,
  getSessionTraceBlob,
  safeJournalField,
  sha256Text,
} from "../session-trace/session-trace-db.js";
import { enforceCliCommandAuthorization } from "./command-access.js";
import { getContext, hasRuntimeInvocationContext } from "./context.js";
import { isLocalCliContext } from "./operator-runtime.js";

const originMessageSchema = z
  .object({
    originMessage: z
      .object({
        id: z.number().int().positive(),
        text: z.string(),
        role: z.literal("user"),
        source: z
          .object({
            agentId: z.string(),
            channel: z.string(),
            accountId: z.string(),
            chatId: z.string(),
            sourceMessageId: z.string(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

const id = z
  .string()
  .min(1)
  .refine((s) => s.trim() === s);
const surface = z.object({
  channel: id,
  accountId: id,
  chatId: id,
  canonicalChatId: id,
  threadId: id.optional(),
});
const inbound = surface.extend({
  actorType: z.literal("contact"),
  contactId: id,
  platformIdentityId: id,
  sourceMessageId: id,
  identityConfidence: z.literal(1),
});
const human = z.object({
  origin: z.literal("human"),
  background: z.literal(false),
  automationOriginated: z.literal(false),
});
const request = z.object({
  context_id: id,
  turn_id: id,
  session_key: id,
  session_name: id,
  agent_id: id,
  queued_message_count: z.literal(1),
  journal_sha256: id,
  source: inbound.extend({ instanceId: id.optional() }),
  turn_provenance: human,
});

// A default credential may itself be an app or an agent. Only the local operator
// or the operator's own live root can use this projection. Even an admin tool,
// gateway request, child context or operator-owned shell job is not this host.
function authorizedHost() {
  const ctx = getContext({ localOnly: true });
  if (
    !isLocalCliContext() ||
    !ctx ||
    ctx.transport ||
    currentConsoleInvocation() ||
    hasRuntimeInvocationContext() ||
    process.env[RAVI_AUTOMATION_PRINCIPAL_ENV] !== undefined ||
    ctx.sessionKey ||
    ctx.sessionName ||
    ctx.source
  )
    return false;
  if (!ctx.context) return !ctx.agentId && !ctx.contextId && !credentialsFileExists();
  const root = resolveRuntimeContextById(ctx.context.contextId);
  return (
    ctx.contextOrigin === "default-credential" &&
    root?.kind === ADMIN_BOOTSTRAP_KIND &&
    root.agentId === ADMIN_BOOTSTRAP_AGENT_ID &&
    root.metadata?.bootstrap === true &&
    !root.sessionKey &&
    !root.sessionName &&
    !root.metadata.parentContextId &&
    !root.source
  );
}

function resolveOrigin(contextId: string) {
  const turn = resolveRuntimeContextById(contextId);
  if (
    !turn ||
    turn.kind !== TURN_SCOPED_AUTHORITY_KIND ||
    !turn.expiresAt ||
    turn.revokedAt ||
    !turn.sessionKey?.trim() ||
    !turn.sessionName?.trim() ||
    !turn.agentId?.trim()
  )
    return;
  const { sessionKey, sessionName, agentId, metadata: m } = turn;
  const session = getSession(sessionKey);
  if (
    !session ||
    session.sessionKey !== sessionKey ||
    session.name !== sessionName ||
    session.agentId !== agentId ||
    session.createdAt > turn.createdAt ||
    isBridgeSession(session)
  )
    return;
  // Match sessions read: authorize the resolved name, never an alias supplied by the caller.
  if (!canAccessSession(getScopeContext(), session.name)) return;
  if (
    m?.directHumanTurn !== true ||
    m.authorityMode !== "agent-identity" ||
    m.parentContextId ||
    m.bridgeTurnId ||
    m.turnOrigin ||
    m.actorResolution !== "resolved" ||
    m.executorAgentId !== agentId ||
    !human.safeParse(m.turnProvenance).success
  )
    return;
  const actor = inbound.safeParse(m.actor);
  const source = runtimeCommandSource(turn);
  if (!actor.success || !source || !surface.safeParse(source).success) return;
  const a = actor.data;
  if (
    m.actorPrincipal !== "contact:" + a.contactId ||
    m.surfacePrincipal !== "chat:" + a.canonicalChatId ||
    a.channel !== source.channel ||
    a.accountId !== source.accountId ||
    a.chatId !== source.chatId ||
    a.canonicalChatId !== source.canonicalChatId ||
    a.threadId !== source.threadId
  )
    return;

  // A lease alone can outlive delivery. Require the current dispatch, including
  // the exact context id that actually reached the adapter, never a prior turn.
  const active = getLatestSessionTurn(sessionKey);
  if (
    active?.status !== "running" ||
    active.completedAt !== null ||
    active.agentId !== agentId ||
    active.sessionName !== sessionName ||
    !active.requestBlobSha256
  )
    return;
  const blob = getSessionTraceBlob(active.requestBlobSha256);
  if (blob?.kind !== "adapter_request") return;
  const result = request.safeParse(blob.contentJson);
  if (!result.success) return;
  const r = result.data;
  if (
    r.context_id !== contextId ||
    r.turn_id !== active.turnId ||
    r.session_key !== sessionKey ||
    r.session_name !== sessionName ||
    r.agent_id !== agentId ||
    r.source.instanceId !== source.instanceId ||
    r.source.channel !== a.channel ||
    r.source.accountId !== a.accountId ||
    r.source.chatId !== a.chatId ||
    r.source.canonicalChatId !== a.canonicalChatId ||
    r.source.threadId !== a.threadId ||
    r.source.sourceMessageId !== a.sourceMessageId ||
    r.source.contactId !== a.contactId ||
    r.source.platformIdentityId !== a.platformIdentityId
  )
    return;

  const sub = dbFindActiveSubscriptionByChat(a.canonicalChatId);
  if (sub?.sessionKey !== sessionKey || sub.role === "mirror" || sub.createdAt > turn.createdAt) return;
  const chat = dbGetChat(a.canonicalChatId);
  const instanceId = source.instanceId ?? a.accountId;
  const platformId = a.threadId ? a.chatId + "#" + a.threadId : a.chatId;
  if (
    !chat ||
    chat.channel !== a.channel ||
    chat.instanceId !== instanceId ||
    chat.platformChatId !== platformId ||
    (chat.chatType === "thread") !== Boolean(a.threadId)
  )
    return;
  const message = dbFindChatMessage({
    channel: a.channel,
    instanceId,
    chatId: chat.id,
    providerMessageId: a.sourceMessageId,
  });
  if (
    message?.actorType !== "contact" ||
    message.contactId !== a.contactId ||
    message.platformIdentityId !== a.platformIdentityId ||
    message.rawChatId !== a.chatId ||
    message.deletedAt ||
    message.editedAt ||
    message.agentId
  )
    return;
  return {
    sessionName,
    sessionKey,
    contactId: a.contactId,
    platformIdentityId: a.platformIdentityId,
    canonicalChatId: a.canonicalChatId,
    subscriptionId: sub.id,
    messageId: message.id,
    requestDigest: active.requestBlobSha256,
    after: session.historyResetAfterId ?? 0,
    digest: r.journal_sha256,
    turnId: active.turnId,
    source: {
      agentId,
      channel: a.channel,
      accountId: a.accountId,
      chatId: a.chatId,
      sourceMessageId: a.sourceMessageId,
    },
  };
}

function canReadOrigin(contextId: string) {
  if (!authorizedHost()) return false;
  const source = getContext()?.context ? "tool" : "cli";
  // Check both existing command policies. No new capability and no approval.
  for (const [group, command] of [
    ["context", "info"],
    ["sessions", "read"],
  ] as const) {
    if (
      !enforceCliCommandAuthorization({
        source,
        group,
        command,
        scope: "open",
        access: { kind: "read", resource: group, action: command, risk: "low" },
        input: group === "context" ? { contextId } : { nameOrKey: resolveRuntimeContextById(contextId)?.sessionKey },
      }).allowed
    )
      return false;
  }
  return true;
}

export function readTurnOriginMessage(contextId: string) {
  if (!canReadOrigin(contextId)) return;
  const binding = resolveOrigin(contextId);
  if (!binding) return;
  const row = uniqueInboundMessage(binding.sessionName, binding.source);
  if (
    !row ||
    !Number.isSafeInteger(row.id) ||
    row.id <= binding.after ||
    !row.text.trim() ||
    sha256Text(row.text) !== binding.digest
  )
    return;
  const fields = [row.text, ...Object.values(binding.source)];
  if (!fields.every(safeJournalField)) return;
  // The journal and the router live in separate stores. Recheck authority
  // after the journal read, including any rotation or detach while it waited.
  if (!canReadOrigin(contextId) || !isDeepStrictEqual(resolveOrigin(contextId), binding)) return;
  const result = originMessageSchema.safeParse({
    originMessage: { id: row.id, text: row.text, role: "user", source: binding.source },
  });
  return result.success ? result.data.originMessage : undefined;
}
