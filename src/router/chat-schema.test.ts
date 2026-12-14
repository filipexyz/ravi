import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { claimCardEdit, deliverCardEdit, dueCardRetries } from "../channels/slack/thread-card-store.js";
import { createSlackThreadLifecycle } from "../channels/slack/thread-lifecycle-store.js";
import { openStateDatabase } from "../db/state-boundary.js";
import { prepareThreadFence } from "../threads/schema-fence.js";
import {
  dbAddChatToReadingList,
  dbCanonicalizeDmChatForContact,
  dbCreateCanonicalActorMessage,
  dbCreateChatReadingList,
  dbEnsureActorAgentChat,
  dbFindChat,
  dbFindChatByRef,
  dbFindChatReadingList,
  dbFindAgentChatMessageByRef,
  dbGetAgentChatActionCounts,
  dbContactDmNormalizedChatId,
  dbGetChatReadingDelta,
  dbGetThreadParentChat,
  dbListAgentChatMessagesPage,
  dbListChatIdsByContactIds,
  dbListChats,
  dbListChatParticipants,
  dbListChatReadingListMembers,
  dbListSessionChatSubscriptions,
  dbListSessionParticipants,
  dbMarkChatReadingCursor,
  dbUpsertChat,
  dbFindChatMessage,
  dbListChatMessages,
  dbListChatMessagesByProviderId,
  dbListChatMessagesPage,
  dbListChatMessagesPageByContactId,
  dbMarkChatMessageDeleted,
  dbMarkChatMessageEdited,
  dbRecordChatMessageDeliveredPlatformId,
  dbUpsertChatMessage,
  dbUpsertChatParticipant,
  dbUpsertSessionParticipant,
  closeRouterDb,
  dropRedundantSessionEventIndexes,
  getDb,
} from "./router-db.js";
import { recomputeChatReadingListMembers } from "../chats/reading-lists.js";
import { attachChatToSession, getOrCreateSession, SessionAttachConflictError } from "./sessions.js";
import { attachTagSlugsToAsset } from "../tags/helpers.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-chat-schema-test-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("identity chat schema", () => {
  it("creates the chat model tables in ravi.db", () => {
    const db = getDb();
    const tables = db
      .prepare(
        `
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name IN ('chats', 'chat_messages', 'chat_participants', 'session_chat_subscriptions', 'session_participants')
        ORDER BY name
      `,
      )
      .all() as Array<{ name: string }>;

    expect(tables.map((row) => row.name)).toEqual([
      "chat_messages",
      "chat_participants",
      "chats",
      "session_chat_subscriptions",
      "session_participants",
    ]);
  });

  it("adds the told-PR columns to slack_thread_wait_watch", () => {
    const columns = (
      getDb().prepare("PRAGMA table_info(slack_thread_wait_watch)").all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columns).toContain("informed_state");
    expect(columns).toContain("state_checked_at");
    expect(columns).toContain("reinforms");
  });

  it("adds the thread workspace columns to slack_thread_lifecycle", () => {
    const columns = (getDb().prepare("PRAGMA table_info(slack_thread_lifecycle)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    expect(columns).toContain("workspace_instructions");
    expect(columns).toContain("workspace_agent_id");
    expect(columns).toContain("child_agent_id");
  });

  it("migrates existing chat rows before installing canonical-write indexes", () => {
    const legacyDb = openStateDatabase(join(stateDir!, "ravi.db"));
    prepareThreadFence(legacyDb);
    legacyDb.exec(`
      CREATE TABLE chats (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        instance_id TEXT NOT NULL DEFAULT '',
        platform_chat_id TEXT NOT NULL,
        normalized_chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL DEFAULT 'unknown',
        title TEXT,
        avatar_url TEXT,
        metadata_json TEXT,
        raw_provenance_json TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(channel, instance_id, normalized_chat_id)
      );
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,
        instance_id TEXT NOT NULL DEFAULT '',
        provider_message_id TEXT NOT NULL,
        raw_chat_id TEXT NOT NULL,
        raw_sender_id TEXT,
        normalized_sender_id TEXT,
        actor_type TEXT NOT NULL DEFAULT 'unknown',
        contact_id TEXT,
        agent_id TEXT,
        platform_identity_id TEXT,
        message_type TEXT,
        content_json TEXT,
        raw_provenance_json TEXT,
        provider_timestamp INTEGER,
        edited_at INTEGER,
        deleted_at INTEGER,
        ingested_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(channel, instance_id, chat_id, provider_message_id)
      );
      INSERT INTO chats (
        id, channel, instance_id, platform_chat_id, normalized_chat_id, chat_type,
        first_seen_at, last_seen_at, created_at, updated_at
      )
      VALUES (
        'chat_legacy', 'slack', 'legacy-instance', 'C123', 'C123', 'channel',
        100, 100, 100, 100
      );
      INSERT INTO chat_messages (
        id, chat_id, channel, instance_id, provider_message_id, raw_chat_id,
        actor_type, message_type, content_json, ingested_at, created_at, updated_at
      )
      VALUES (
        'cm_legacy', 'chat_legacy', 'slack', 'legacy-instance', 'm1', 'C123',
        'contact', 'text', '{"type":"text","text":"legacy"}', 100, 100, 100
      );
    `);
    legacyDb.close();

    const db = getDb();
    const chatColumns = db.prepare("PRAGMA table_info(chats)").all() as Array<{ name: string }>;
    const messageColumns = db.prepare("PRAGMA table_info(chat_messages)").all() as Array<{ name: string }>;
    const indexes = db
      .prepare(
        `
        SELECT name
        FROM sqlite_master
        WHERE type = 'index'
          AND name IN (
            'idx_chats_actor_agent',
            'idx_chat_messages_client_idempotency',
            'idx_chat_messages_origin_session_time'
          )
        ORDER BY name
      `,
      )
      .all() as Array<{ name: string }>;

    const chatColumnNames = chatColumns.map((column) => column.name);
    const messageColumnNames = messageColumns.map((column) => column.name);
    expect(chatColumnNames).toContain("actor_id");
    expect(chatColumnNames).toContain("agent_id");
    expect(messageColumnNames).toContain("client_message_id");
    expect(messageColumnNames).toContain("actor_id");
    expect(messageColumnNames).toContain("origin_session_key");
    expect(messageColumnNames).toContain("revision");
    expect(messageColumnNames).toContain("state");
    expect(indexes.map((row) => row.name)).toEqual([
      "idx_chat_messages_client_idempotency",
      "idx_chat_messages_origin_session_time",
      "idx_chats_actor_agent",
    ]);
    expect(db.prepare("SELECT content_json FROM chat_messages WHERE id = 'cm_legacy'").get()).toEqual({
      content_json: '{"type":"text","text":"legacy"}',
    });

    const ensured = dbEnsureActorAgentChat({
      actorId: "actor-after-migration",
      agentId: "main",
      clientRequestId: "request-after-migration",
    });
    const message = dbCreateCanonicalActorMessage({
      chatId: ensured.chat.id,
      actorId: "actor-after-migration",
      clientMessageId: "message-after-migration",
      content: { type: "text", text: "new" },
    });
    expect(message.created).toBe(true);
  });

  it("keeps chat and session participants separate while a chat has one active session", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp-baileys",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us",
      chatType: "group",
      title: "Ravi Dev",
      rawProvenance: { rawChatId: "120363424772797713@g.us" },
    });

    const first = getOrCreateSession("agent:main:whatsapp:main:group:120363424772797713", "main", "/tmp/main");
    const second = getOrCreateSession("agent:support:whatsapp:main:group:120363424772797713", "main", "/tmp/main");

    attachChatToSession({
      sessionKey: first.sessionKey,
      chatId: chat.id,
      attachedByType: "system",
      attachedReason: "test",
      setOutputTarget: true,
    });
    expect(() =>
      attachChatToSession({
        sessionKey: second.sessionKey,
        chatId: chat.id,
        attachedByType: "system",
        attachedReason: "test",
        setOutputTarget: true,
      }),
    ).toThrow(SessionAttachConflictError);

    dbUpsertChatParticipant({
      chatId: chat.id,
      rawPlatformUserId: "5511999999999@s.whatsapp.net",
      normalizedPlatformUserId: "5511999999999",
      role: "admin",
      source: "omni",
    });
    dbUpsertSessionParticipant({
      sessionKey: first.sessionKey,
      ownerType: "contact",
      ownerId: "contact_1",
      role: "human",
    });

    expect(dbListSessionChatSubscriptions(first.sessionKey)).toHaveLength(1);
    expect(dbListSessionChatSubscriptions(second.sessionKey)).toHaveLength(0);
    expect(dbListChatParticipants(chat.id)).toHaveLength(1);
    expect(dbListSessionParticipants(first.sessionKey)).toHaveLength(1);
    expect(dbListSessionParticipants(second.sessionKey)).toHaveLength(0);
  });

  it("keeps channel threads as distinct chats under the same base chat", () => {
    const dmThreadA = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net#thread-a",
      chatType: "thread",
    });
    const dmThreadB = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net#thread-b",
      chatType: "thread",
    });
    const groupThreadA = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us#topic-a",
      chatType: "thread",
    });
    const groupThreadB = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us#topic-b",
      chatType: "thread",
    });

    expect(dmThreadA.id).not.toBe(dmThreadB.id);
    expect(groupThreadA.id).not.toBe(groupThreadB.id);
    expect(dmThreadA.normalizedChatId).toBe("5511999999999#thread-a");
    expect(groupThreadA.normalizedChatId).toBe("group:120363424772797713#topic-a");
    expect(
      dbFindChat({
        channel: "whatsapp",
        instanceId: "instance-1",
        platformChatId: "5511999999999@s.whatsapp.net#thread-a",
      })?.id,
    ).toBe(dmThreadA.id);
    expect(
      dbFindChat({
        channel: "whatsapp",
        instanceId: "instance-1",
        platformChatId: "120363424772797713@g.us#topic-b",
      })?.id,
    ).toBe(groupThreadB.id);
  });

  it("resolves a thread chat to its container chat on the same channel instance", () => {
    const group = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us",
      chatType: "group",
    });
    const thread = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us#topic-a",
      chatType: "thread",
    });
    const otherInstanceThread = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-2",
      platformChatId: "120363424772797713@g.us#topic-a",
      chatType: "thread",
    });
    const orphanThread = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363499999999999@g.us#topic-a",
      chatType: "thread",
    });

    expect(dbGetThreadParentChat(thread)?.id).toBe(group.id);
    expect(dbGetThreadParentChat(group)).toBeNull();
    expect(dbGetThreadParentChat(otherInstanceThread)).toBeNull();
    expect(dbGetThreadParentChat(orphanThread)).toBeNull();
  });

  it("stores channel messages durably and idempotently per provider message", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
    });

    const first = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-1",
      rawChatId: "5511999999999@s.whatsapp.net",
      rawSenderId: "5511999999999",
      normalizedSenderId: "5511999999999",
      actorType: "contact",
      contactId: "contact_1",
      platformIdentityId: "pi_contact_1",
      messageType: "text",
      content: { type: "text", text: "oi" },
      rawProvenance: { source: "test" },
      providerTimestamp: 1_700_000_000_000,
      ingestedAt: 1_700_000_000_100,
    });
    const repeated = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-1",
      rawChatId: "5511999999999@s.whatsapp.net",
      rawSenderId: "5511999999999",
      normalizedSenderId: "5511999999999",
      actorType: "contact",
      contactId: "contact_1",
      platformIdentityId: "pi_contact_1",
      messageType: "text",
      content: { type: "text", text: "oi atualizado" },
      providerTimestamp: 1_700_000_000_999,
      ingestedAt: 1_700_000_000_200,
    });

    expect(first.created).toBe(true);
    expect(repeated.created).toBe(false);
    expect(first.canonicalMessageId).toBe(first.message.id);
    expect(first.providerMessageId).toBe("wamid-1");
    expect(first.providerTimestamp).toBe(1_700_000_000_000);
    expect(repeated.canonicalMessageId).toBe(first.canonicalMessageId);
    expect(repeated.providerMessageId).toBe("wamid-1");
    expect(repeated.providerTimestamp).toBe(1_700_000_000_999);
    expect(repeated.message.id).toBe(first.message.id);
    expect(repeated.message.content).toMatchObject({ text: "oi atualizado" });
    expect(
      dbFindChatMessage({
        channel: "whatsapp",
        instanceId: "instance-1",
        chatId: chat.id,
        providerMessageId: "wamid-1",
      })?.id,
    ).toBe(first.message.id);
    expect(dbListChatMessages(chat.id)).toHaveLength(1);
  });

  it("finds stored messages by provider id across chats, and the decision column exists on waits", () => {
    const first = dbUpsertChat({ channel: "slack", instanceId: "i1", platformChatId: "D1", chatType: "dm" });
    const second = dbUpsertChat({ channel: "slack", instanceId: "i1", platformChatId: "D2", chatType: "dm" });
    const one = dbUpsertChatMessage({
      chatId: first.id,
      channel: "slack",
      instanceId: "i1",
      providerMessageId: "1795720122.922989",
      rawChatId: "D1",
      actorType: "contact",
      contactId: "contact_owner",
    }).message;
    expect(dbListChatMessagesByProviderId("1795720122.922989").map((m) => m.id)).toEqual([one.id]);
    // A provider id is unique only within a chat: the same id in another chat is a second match.
    dbUpsertChatMessage({
      chatId: second.id,
      channel: "slack",
      instanceId: "i1",
      providerMessageId: "1795720122.922989",
      rawChatId: "D2",
      actorType: "agent",
      agentId: "main",
    });
    expect(dbListChatMessagesByProviderId("1795720122.922989")).toHaveLength(2);
    expect(dbListChatMessagesByProviderId("missing")).toEqual([]);
    // A busy provider id is not cut at a handful of chats: callers filter the eligible ones themselves.
    for (let i = 0; i < 5; i++) {
      const chat = dbUpsertChat({ channel: "slack", instanceId: "i1", platformChatId: `G${i}`, chatType: "group" });
      dbUpsertChatMessage({
        chatId: chat.id,
        channel: "slack",
        instanceId: "i1",
        providerMessageId: "1795720122.922989",
        rawChatId: `G${i}`,
        actorType: "contact",
        contactId: `contact_${i}`,
      });
    }
    expect(dbListChatMessagesByProviderId("1795720122.922989")).toHaveLength(7);
    const columns = getDb().prepare("PRAGMA table_info(session_handoffs)").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).toContain("decision_id");
  });

  it("filters a provider-id lookup by writer, time and chat before the row limit", () => {
    const dm = dbUpsertChat({ channel: "slack", instanceId: "i1", platformChatId: "D-owner", chatType: "dm" });
    const decisionChat = dbUpsertChat({
      channel: "slack",
      instanceId: "i1",
      platformChatId: "C1#t",
      chatType: "thread",
    });
    const write = (chatId: string, contactId: string, providerTimestamp: number | null, raw: string) =>
      dbUpsertChatMessage({
        chatId,
        channel: "slack",
        instanceId: "i1",
        providerMessageId: "1795720122.922989",
        providerTimestamp,
        rawChatId: raw,
        actorType: "contact",
        contactId,
      }).message;
    for (let i = 0; i < 25; i++) {
      const group = dbUpsertChat({ channel: "slack", instanceId: "i1", platformChatId: `G${i}`, chatType: "group" });
      write(group.id, "owner", null, `G${i}`);
    }
    const since = 1_795_720_000_000;
    const inThread = write(decisionChat.id, "owner", 1_795_720_122, "C1#t"); // seconds, after `since`
    const other = dbUpsertChat({ channel: "slack", instanceId: "i1", platformChatId: "D-x", chatType: "dm" });
    write(other.id, "someone", null, "D-x");
    const old = write(dm.id, "owner", since - 1, "D-owner");
    const filter = { contactId: "owner", since, chatId: decisionChat.id };
    expect(dbListChatMessagesByProviderId("1795720122.922989", filter).map((m) => m.id)).toEqual([inThread.id]);
    expect(old.id).toBeTruthy();
  });

  it("a provider-id lookup filtered by writer includes a thread of a DM, not a thread of a group (27/11)", () => {
    dbUpsertChat({ channel: "slack", instanceId: "i1", platformChatId: "D-owner", chatType: "dm" });
    dbUpsertChat({ channel: "slack", instanceId: "i1", platformChatId: "C-team", chatType: "group" });
    const dmThread = dbUpsertChat({
      channel: "slack",
      instanceId: "i1",
      platformChatId: "D-owner#1795807146.082739",
      chatType: "thread",
    });
    const groupThread = dbUpsertChat({
      channel: "slack",
      instanceId: "i1",
      platformChatId: "C-team#1795807146.082739",
      chatType: "thread",
    });
    const write = (chatId: string, raw: string) =>
      dbUpsertChatMessage({
        chatId,
        channel: "slack",
        instanceId: "i1",
        providerMessageId: "1795807404.718439",
        providerTimestamp: null,
        rawChatId: raw,
        actorType: "contact",
        contactId: "owner",
      }).message;
    const orphanDmThread = dbUpsertChat({
      channel: "slack",
      instanceId: "i1",
      platformChatId: "D-unseen#1795807146.082739",
      chatType: "thread",
      metadata: { parentChatType: "dm" },
    });
    const inDmThread = write(dmThread.id, "D-owner#1795807146.082739");
    const inOrphanDmThread = write(orphanDmThread.id, "D-unseen#1795807146.082739");
    write(groupThread.id, "C-team#1795807146.082739");
    const filter = { contactId: "owner", since: 0, chatId: null };
    expect(
      dbListChatMessagesByProviderId("1795807404.718439", filter)
        .map((m) => m.id)
        .sort(),
    ).toEqual([inDmThread.id, inOrphanDmThread.id].sort());
  });

  it("ensures one durable chat per actor and agent across retries and restarts", () => {
    const first = dbEnsureActorAgentChat({
      actorId: "actor-1",
      agentId: "main",
      clientRequestId: "request-1",
      seenAt: 1_700_000_000_000,
    });
    const retry = dbEnsureActorAgentChat({
      actorId: "actor-1",
      agentId: "main",
      clientRequestId: "request-1",
      seenAt: 1_700_000_001_000,
    });
    const newRequest = dbEnsureActorAgentChat({
      actorId: "actor-1",
      agentId: "main",
      clientRequestId: "request-2",
      seenAt: 1_700_000_002_000,
    });

    expect(first.created).toBe(true);
    expect(retry.created).toBe(false);
    expect(newRequest.created).toBe(false);
    expect(retry.chat.id).toBe(first.chat.id);
    expect(newRequest.chat.id).toBe(first.chat.id);
    expect(first.chat).toMatchObject({
      actorId: "actor-1",
      agentId: "main",
      channel: "ravi",
      chatType: "dm",
    });

    closeRouterDb();
    const afterRestart = dbEnsureActorAgentChat({
      actorId: "actor-1",
      agentId: "main",
      clientRequestId: "request-1",
    });
    expect(afterRestart.created).toBe(false);
    expect(afterRestart.chat.id).toBe(first.chat.id);

    const otherActor = dbEnsureActorAgentChat({
      actorId: "actor-2",
      agentId: "main",
      clientRequestId: "request-1",
    });
    expect(otherActor.created).toBe(true);
    expect(otherActor.chat.id).not.toBe(first.chat.id);
  });

  it("creates one canonical actor message per actor, chat, and client id across restarts", () => {
    const ensured = dbEnsureActorAgentChat({
      actorId: "actor-1",
      agentId: "main",
      clientRequestId: "request-1",
    });
    const first = dbCreateCanonicalActorMessage({
      chatId: ensured.chat.id,
      actorId: "actor-1",
      clientMessageId: "client-message-1",
      content: { text: "hello", type: "text" },
      createdAt: 1_700_000_010_000,
    });
    const retry = dbCreateCanonicalActorMessage({
      chatId: ensured.chat.id,
      actorId: "actor-1",
      clientMessageId: "client-message-1",
      content: { type: "text", text: "hello" },
      createdAt: 1_700_000_020_000,
    });

    expect(first.created).toBe(true);
    expect(retry.created).toBe(false);
    expect(retry.canonicalMessageId).toBe(first.canonicalMessageId);
    expect(retry.message.id).toBe(first.message.id);
    expect(first.message).toMatchObject({
      actorType: "actor",
      actorId: "actor-1",
      clientMessageId: "client-message-1",
      revision: 1,
      state: "created",
      content: { type: "text", text: "hello" },
    });
    expect(dbListChatMessages(ensured.chat.id)).toHaveLength(1);

    closeRouterDb();
    const afterRestart = dbCreateCanonicalActorMessage({
      chatId: ensured.chat.id,
      actorId: "actor-1",
      clientMessageId: "client-message-1",
      content: { type: "text", text: "hello" },
    });
    expect(afterRestart.created).toBe(false);
    expect(afterRestart.message.id).toBe(first.message.id);
    expect(dbListChatMessages(ensured.chat.id)).toHaveLength(1);
  });

  it("fails closed when a canonical message idempotency key changes actor or content", () => {
    const ensured = dbEnsureActorAgentChat({
      actorId: "actor-1",
      agentId: "main",
      clientRequestId: "request-1",
    });
    dbCreateCanonicalActorMessage({
      chatId: ensured.chat.id,
      actorId: "actor-1",
      clientMessageId: "client-message-1",
      content: { type: "text", text: "original" },
    });

    expect(() =>
      dbCreateCanonicalActorMessage({
        chatId: ensured.chat.id,
        actorId: "actor-1",
        clientMessageId: "client-message-1",
        content: { type: "text", text: "changed" },
      }),
    ).toThrow(/different message content/);
    expect(() =>
      dbCreateCanonicalActorMessage({
        chatId: ensured.chat.id,
        actorId: "actor-2",
        clientMessageId: "client-message-1",
        content: { type: "text", text: "original" },
      }),
    ).toThrow(/does not own chat/);
    expect(() =>
      dbCreateCanonicalActorMessage({
        chatId: ensured.chat.id,
        actorId: "actor-1",
        clientMessageId: "empty-content",
        content: { ignored: undefined },
      }),
    ).toThrow(/content is required/);
    expect(dbListChatMessages(ensured.chat.id)).toHaveLength(1);
  });

  it("lists and marks an agent's own messages for session actions", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
    });
    const own = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "outbound-1",
      rawChatId: "5511999999999@s.whatsapp.net",
      rawSenderId: "5511000000000@s.whatsapp.net",
      normalizedSenderId: "5511000000000",
      actorType: "agent",
      agentId: "dev",
      platformIdentityId: "pi_agent_dev",
      messageType: "text",
      content: { type: "text", text: "vou corrigir" },
      providerTimestamp: 1_700_000_000_000,
      ingestedAt: 1_700_000_000_100,
    }).message;
    dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "contact-1",
      rawChatId: "5511999999999@s.whatsapp.net",
      rawSenderId: "5511999999999@s.whatsapp.net",
      actorType: "contact",
      contactId: "contact_1",
      content: { type: "text", text: "humano" },
    });

    expect(
      dbFindAgentChatMessageByRef({
        agentId: "dev",
        messageRef: "outbound-1",
        chatIds: [chat.id],
      })?.id,
    ).toBe(own.id);
    expect(dbListAgentChatMessagesPage({ agentId: "dev", chatIds: [chat.id] }).items.map((m) => m.id)).toEqual([
      own.id,
    ]);

    const deleted = dbMarkChatMessageDeleted(own.id, 1_700_000_001_000);
    expect(deleted?.deletedAt).toBe(1_700_000_001_000);
    expect(dbFindAgentChatMessageByRef({ agentId: "dev", messageRef: own.id, chatIds: [chat.id] })).toBeNull();
    expect(
      dbFindAgentChatMessageByRef({ agentId: "dev", messageRef: own.id, chatIds: [chat.id], includeDeleted: true })?.id,
    ).toBe(own.id);
  });

  it("marks an agent's own message as edited for session actions", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
    });
    const own = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "outbound-edit-1",
      rawChatId: "5511999999999@s.whatsapp.net",
      rawSenderId: "5511000000000@s.whatsapp.net",
      normalizedSenderId: "5511000000000",
      actorType: "agent",
      agentId: "dev",
      messageType: "text",
      content: { type: "text", text: "texto antigo" },
      providerTimestamp: 1_700_000_000_000,
      ingestedAt: 1_700_000_000_100,
    }).message;

    const edited = dbMarkChatMessageEdited(own.id, "texto novo", 1_700_000_002_000);

    expect(edited?.editedAt).toBe(1_700_000_002_000);
    expect(edited?.content).toMatchObject({ type: "text", text: "texto novo", editedAt: 1_700_000_002_000 });
    expect(edited?.rawProvenance?.raviEditHistory).toEqual([
      { editedAt: 1_700_000_002_000, previousText: "texto antigo", text: "texto novo" },
    ]);
    expect(
      dbFindAgentChatMessageByRef({ agentId: "dev", messageRef: "outbound-edit-1", chatIds: [chat.id] })?.content,
    ).toMatchObject({ text: "texto novo" });
  });

  it("records the delivered platform id in provenance without changing the semantic provider id", () => {
    const chat = dbUpsertChat({
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C555",
      chatType: "channel",
    });
    const own = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "slack",
      instanceId: "ravi-slack",
      providerMessageId: "channel_runtime_assistant_abc",
      rawChatId: "C555",
      actorType: "agent",
      agentId: "dev",
      messageType: "text",
      content: { blocks: [{ type: "text", text: "resposta final" }] },
      rawProvenance: { source: "channel.runtime", turnId: "turn-1" },
    }).message;

    const recorded = dbRecordChatMessageDeliveredPlatformId(own.id, "1796137630.316709");
    expect(recorded?.providerMessageId).toBe("channel_runtime_assistant_abc");
    expect(recorded?.rawProvenance).toMatchObject({
      source: "channel.runtime",
      turnId: "turn-1",
      deliveredPlatformMessageId: "1796137630.316709",
    });
    expect(dbRecordChatMessageDeliveredPlatformId(own.id, "  ")).toBeNull();
    expect(dbRecordChatMessageDeliveredPlatformId("cm_missing", "1796137630.316709")).toBeNull();
  });

  it("scopes mutable own messages to their origin session and fails closed on an empty chat scope", () => {
    const chat = dbUpsertChat({
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
      chatType: "channel",
    });
    const sessionA = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "slack",
      instanceId: "ravi-slack",
      providerMessageId: "1711111111.000100",
      rawChatId: "C123",
      actorType: "agent",
      agentId: "dev",
      originSessionKey: "agent:dev:slack:ravi-slack:C123",
      messageType: "text",
      content: { type: "text", text: "from session A" },
    }).message;
    dbUpsertChatMessage({
      chatId: chat.id,
      channel: "slack",
      instanceId: "ravi-slack",
      providerMessageId: "1711111111.000200",
      rawChatId: "C123",
      actorType: "agent",
      agentId: "dev",
      originSessionKey: "agent:dev:slack:ravi-slack:C123:thread",
      messageType: "text",
      content: { type: "text", text: "from session B" },
    });

    expect(
      dbListAgentChatMessagesPage({
        agentId: "dev",
        chatIds: [chat.id],
        originSessionKey: "agent:dev:slack:ravi-slack:C123",
      }).items.map((message) => message.id),
    ).toEqual([sessionA.id]);
    expect(
      dbFindAgentChatMessageByRef({
        agentId: "dev",
        messageRef: "1711111111.000200",
        chatIds: [chat.id],
        originSessionKey: "agent:dev:slack:ravi-slack:C123",
      }),
    ).toBeNull();
    expect(
      dbListAgentChatMessagesPage({
        agentId: "dev",
        chatIds: [],
        originSessionKey: "agent:dev:slack:ravi-slack:C123",
      }).items,
    ).toEqual([]);
    expect(
      dbFindAgentChatMessageByRef({
        agentId: "dev",
        messageRef: sessionA.id,
        chatIds: [],
        originSessionKey: "agent:dev:slack:ravi-slack:C123",
      }),
    ).toBeNull();
    expect(
      dbGetAgentChatActionCounts({
        agentId: "dev",
        chatId: chat.id,
        originSessionKey: "agent:dev:slack:ravi-slack:C123",
      }),
    ).toEqual({ ownMessageCount: 1, ownTextMessageCount: 1 });
  });

  it("lists chats and reads messages through the durable ledger", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
      title: "Maria",
    });

    dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-1",
      rawChatId: "5511999999999@s.whatsapp.net",
      rawSenderId: "5511999999999",
      actorType: "contact",
      contactId: "contact_1",
      content: { type: "text", text: "primeira" },
      providerTimestamp: 1_700_000_000_000,
      ingestedAt: 1_700_000_000_100,
    });
    dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-2",
      rawChatId: "5511999999999@s.whatsapp.net",
      rawSenderId: "5511999999999",
      actorType: "contact",
      contactId: "contact_1",
      content: { type: "text", text: "segunda" },
      providerTimestamp: 1_700_000_001_000,
      ingestedAt: 1_700_000_001_100,
    });

    expect(dbFindChatByRef({ ref: "5511999999999", instanceId: "instance-1", channel: "whatsapp" })?.id).toBe(chat.id);

    const chats = dbListChats({ instanceId: "instance-1", contactId: "contact_1" });
    expect(chats.total).toBe(1);
    expect(chats.items[0]?.lastMessage?.content).toMatchObject({ text: "segunda" });

    const messages = dbListChatMessagesPage({ chatId: chat.id });
    expect(messages.total).toBe(2);
    expect(messages.items.map((message) => message.content?.text)).toEqual(["primeira", "segunda"]);
    expect(messages.items[0]?.sortKey).toMatch(/cm_/);

    const contactMessages = dbListChatMessagesPageByContactId({ contactId: "contact_1" });
    expect(contactMessages.total).toBe(2);
    expect(contactMessages.items.map((message) => message.content?.text)).toEqual(["segunda", "primeira"]);
  });

  it("lists related chat ids for contacts in one batched indexed query shape", () => {
    const first = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511991111111@s.whatsapp.net",
      chatType: "dm",
      title: "First",
    });
    const second = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511992222222@s.whatsapp.net",
      chatType: "dm",
      title: "Second",
    });
    const shared = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us",
      chatType: "group",
      title: "Shared",
    });

    dbUpsertChatParticipant({ chatId: first.id, contactId: "contact_a", source: "test" });
    dbUpsertChatParticipant({ chatId: shared.id, contactId: "contact_a", source: "test" });
    dbUpsertChatMessage({
      chatId: second.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-batch-contact-b",
      rawChatId: "5511992222222@s.whatsapp.net",
      actorType: "contact",
      contactId: "contact_b",
      content: { type: "text", text: "hello" },
      providerTimestamp: 1_700_000_010_000,
      ingestedAt: 1_700_000_010_100,
    });

    const byContact = dbListChatIdsByContactIds({ contactIds: ["contact_a", "contact_b", "contact_empty"] });
    expect(byContact.get("contact_a")?.sort()).toEqual([first.id, shared.id].sort());
    expect(byContact.get("contact_b")).toEqual([second.id]);
    expect(byContact.get("contact_empty")).toEqual([]);
  });

  it("canonicalizes WhatsApp DM LID and phone chats for the same contact", () => {
    const normalizedChatId = dbContactDmNormalizedChatId("contact_1");
    const list = dbCreateChatReadingList({ name: "crm-analysis", ownerType: "agent", ownerId: "crm" });
    const lidChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "238289734901889@lid",
      chatType: "dm",
      title: "Raquel",
    });
    dbUpsertChatMessage({
      chatId: lidChat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-lid",
      rawChatId: "238289734901889@lid",
      rawSenderId: "238289734901889@lid",
      normalizedSenderId: "lid:238289734901889",
      actorType: "contact",
      contactId: "contact_1",
      platformIdentityId: "pi_lid",
      content: { type: "text", text: "via lid" },
      providerTimestamp: 1_700_000_000_000,
      ingestedAt: 1_700_000_000_100,
    });
    dbUpsertChatParticipant({
      chatId: lidChat.id,
      contactId: "contact_1",
      platformIdentityId: "pi_lid",
      rawPlatformUserId: "238289734901889@lid",
      normalizedPlatformUserId: "lid:238289734901889",
      source: "inbound_message",
    });
    dbAddChatToReadingList({ listId: list.id, chatId: lidChat.id, source: "crm" });

    expect(
      dbUpsertChat({
        channel: "whatsapp",
        instanceId: "instance-1",
        platformChatId: "238289734901889@lid",
        normalizedChatId,
        chatType: "dm",
      }).id,
    ).toBe(lidChat.id);

    const canonicalLid = dbCanonicalizeDmChatForContact({
      chatId: lidChat.id,
      contactId: "contact_1",
      platformChatId: "238289734901889@lid",
      title: "Raquel",
      rawProvenance: { source: "test", alias: "lid" },
      seenAt: 1_700_000_000_100,
    });
    expect(canonicalLid.id).toBe(lidChat.id);
    expect(canonicalLid.normalizedChatId).toBe(normalizedChatId);

    const phoneChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
      title: "Raquel",
    });
    dbUpsertChatMessage({
      chatId: phoneChat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-phone",
      rawChatId: "5511999999999@s.whatsapp.net",
      rawSenderId: "5511999999999@s.whatsapp.net",
      normalizedSenderId: "5511999999999",
      actorType: "contact",
      contactId: "contact_1",
      platformIdentityId: "pi_phone",
      content: { type: "text", text: "via phone" },
      providerTimestamp: 1_700_000_001_000,
      ingestedAt: 1_700_000_001_100,
    });
    dbUpsertChatParticipant({
      chatId: phoneChat.id,
      contactId: "contact_1",
      platformIdentityId: "pi_phone",
      rawPlatformUserId: "5511999999999@s.whatsapp.net",
      normalizedPlatformUserId: "5511999999999",
      source: "inbound_message",
    });
    dbAddChatToReadingList({ listId: list.id, chatId: phoneChat.id, source: "crm" });

    const canonicalPhone = dbCanonicalizeDmChatForContact({
      chatId: phoneChat.id,
      contactId: "contact_1",
      platformChatId: "5511999999999@s.whatsapp.net",
      title: "Raquel",
      rawProvenance: { source: "test", alias: "phone" },
      seenAt: 1_700_000_001_100,
    });

    expect(canonicalPhone.id).toBe(canonicalLid.id);
    expect(canonicalPhone.normalizedChatId).toBe(normalizedChatId);
    expect(
      dbFindChat({ channel: "whatsapp", instanceId: "instance-1", platformChatId: "238289734901889@lid" })?.id,
    ).toBe(canonicalLid.id);
    expect(
      dbFindChat({ channel: "whatsapp", instanceId: "instance-1", platformChatId: "5511999999999@s.whatsapp.net" })?.id,
    ).toBe(canonicalLid.id);
    expect(
      dbUpsertChat({
        channel: "whatsapp",
        instanceId: "instance-1",
        platformChatId: "238289734901889@lid",
        normalizedChatId,
        chatType: "dm",
      }).id,
    ).toBe(canonicalLid.id);
    expect(
      dbUpsertChat({
        channel: "whatsapp",
        instanceId: "instance-1",
        platformChatId: "5511999999999@s.whatsapp.net",
        chatType: "dm",
      }).id,
    ).toBe(canonicalLid.id);
    expect(
      dbFindChat({ channel: "whatsapp", instanceId: "instance-1", platformChatId: "238289734901889@lid" })?.id,
    ).toBe(canonicalLid.id);

    const chats = dbListChats({ instanceId: "instance-1", contactId: "contact_1" });
    expect(chats.total).toBe(1);
    expect(chats.items[0]?.chat.id).toBe(canonicalLid.id);
    expect(
      dbListChatMessages(canonicalLid.id)
        .map((message) => message.providerMessageId)
        .sort(),
    ).toEqual(["wamid-lid", "wamid-phone"]);
    expect(dbListChatParticipants(canonicalLid.id)).toHaveLength(1);
    const members = dbListChatReadingListMembers({ listId: list.id });
    expect(members.total).toBe(1);
    expect(members.items[0]?.chat.id).toBe(canonicalLid.id);
  });

  it("keeps reading-list cursors independent per list and reader", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
    });

    const commercial = dbCreateChatReadingList({ name: "commercial", ownerType: "agent", ownerId: "crm" });
    const support = dbCreateChatReadingList({ name: "support", ownerType: "agent", ownerId: "crm" });
    dbAddChatToReadingList({ listId: commercial.id, chatId: chat.id, source: "manual" });
    dbAddChatToReadingList({ listId: support.id, chatId: chat.id, source: "manual" });

    const first = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-1",
      rawChatId: "5511999999999@s.whatsapp.net",
      actorType: "contact",
      content: { type: "text", text: "oi" },
      providerTimestamp: 1_700_000_000_000,
      ingestedAt: 1_700_000_000_100,
    }).message;
    dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-2",
      rawChatId: "5511999999999@s.whatsapp.net",
      actorType: "contact",
      content: { type: "text", text: "novo contexto" },
      providerTimestamp: 1_700_000_001_000,
      ingestedAt: 1_700_000_001_100,
    });

    expect(
      dbGetChatReadingDelta({ listId: commercial.id, chatId: chat.id, readerType: "agent", readerId: "observer" })
        ?.newMessageCount,
    ).toBe(2);
    expect(
      dbGetChatReadingDelta({ listId: support.id, chatId: chat.id, readerType: "agent", readerId: "observer" })
        ?.newMessageCount,
    ).toBe(2);

    dbMarkChatReadingCursor({
      listId: commercial.id,
      chatId: chat.id,
      readerType: "agent",
      readerId: "observer",
      messageId: first.id,
      reason: "test",
    });

    expect(
      dbGetChatReadingDelta({ listId: commercial.id, chatId: chat.id, readerType: "agent", readerId: "observer" })
        ?.newMessageCount,
    ).toBe(1);
    expect(
      dbGetChatReadingDelta({ listId: support.id, chatId: chat.id, readerType: "agent", readerId: "observer" })
        ?.newMessageCount,
    ).toBe(2);

    const members = dbListChatReadingListMembers({
      listId: commercial.id,
      readerType: "agent",
      readerId: "observer",
    });
    expect(members.items[0]?.unreadMessageCount).toBe(1);
  });

  it("materializes dynamic reading-list members from contact tag selectors", () => {
    const eligibleChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999901@s.whatsapp.net",
      chatType: "dm",
      title: "Eligible",
    });
    dbUpsertChatParticipant({
      chatId: eligibleChat.id,
      contactId: "contact_eligible",
      source: "test",
    });

    const preservedChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999902@s.whatsapp.net",
      chatType: "dm",
      title: "Preserved",
    });
    dbUpsertChatParticipant({
      chatId: preservedChat.id,
      contactId: "contact_preserved",
      source: "test",
    });

    const staleChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999903@s.whatsapp.net",
      chatType: "dm",
      title: "Stale",
    });
    dbUpsertChatParticipant({
      chatId: staleChat.id,
      contactId: "contact_stale",
      source: "test",
    });

    attachTagSlugsToAsset({
      assetType: "contact",
      assetId: "contact_eligible",
      tags: ["crm-eligible"],
      source: "test",
    });

    const list = dbCreateChatReadingList({
      name: "dynamic-crm",
      ownerType: "agent",
      ownerId: "crm",
      mode: "dynamic",
      selector: { contactTags: ["crm-eligible"] },
    });
    dbAddChatToReadingList({ listId: list.id, chatId: preservedChat.id, source: "manual" });
    dbAddChatToReadingList({ listId: list.id, chatId: staleChat.id, source: "selector" });

    const recompute = recomputeChatReadingListMembers(list);
    expect(recompute.eligibleChatIds).toEqual([eligibleChat.id]);
    expect(recompute.addedChatIds).toEqual([eligibleChat.id]);
    expect(recompute.removedChatIds).toEqual([staleChat.id]);
    expect(recompute.preservedChatIds).toEqual([preservedChat.id]);

    const members = dbListChatReadingListMembers({ listId: list.id });
    expect(members.items.map((item) => item.chat.id).sort()).toEqual([eligibleChat.id, preservedChat.id].sort());
  });

  it("requires active reading-list membership before reading deltas or writing cursors", () => {
    const listedChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
    });
    const unlistedChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511888888888@s.whatsapp.net",
      chatType: "dm",
    });
    const list = dbCreateChatReadingList({ name: "membership-required", ownerType: "agent", ownerId: "crm" });

    dbAddChatToReadingList({ listId: list.id, chatId: listedChat.id, source: "manual" });
    dbUpsertChatMessage({
      chatId: listedChat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-listed",
      rawChatId: "5511999999999@s.whatsapp.net",
      actorType: "contact",
      content: { type: "text", text: "listed" },
    });
    dbUpsertChatMessage({
      chatId: unlistedChat.id,
      channel: "whatsapp",
      instanceId: "instance-1",
      providerMessageId: "wamid-unlisted",
      rawChatId: "5511888888888@s.whatsapp.net",
      actorType: "contact",
      content: { type: "text", text: "unlisted" },
    });

    expect(dbGetChatReadingDelta({ listId: list.id, chatId: listedChat.id })?.newMessageCount).toBe(1);
    expect(() => dbGetChatReadingDelta({ listId: list.id, chatId: unlistedChat.id })).toThrow(/not an active member/);
    expect(() => dbMarkChatReadingCursor({ listId: list.id, chatId: unlistedChat.id })).toThrow(/not an active member/);
  });

  it("does not resolve duplicate reading-list names without an owner scope", () => {
    const first = dbCreateChatReadingList({ name: "shared-queue", ownerType: "agent", ownerId: "a" });
    const second = dbCreateChatReadingList({ name: "shared-queue", ownerType: "agent", ownerId: "b" });

    expect(first.id).not.toBe(second.id);
    expect(() => dbFindChatReadingList({ ref: "shared-queue" })).toThrow(/ambiguous/);
    expect(dbFindChatReadingList({ ref: "shared-queue", ownerType: "agent", ownerId: "a" })?.id).toBe(first.id);
    expect(dbFindChatReadingList({ ref: second.id })?.id).toBe(second.id);
  });

  it("merges session participant rows when platform identity becomes resolved", () => {
    const session = getOrCreateSession("session-participant-upsert", "main", "/tmp/main");

    const first = dbUpsertSessionParticipant({
      sessionKey: session.sessionKey,
      ownerType: "unknown",
      platformIdentityId: "pi_1",
      role: "unknown",
      seenAt: 1_000,
      metadata: { source: "raw" },
    });
    const resolved = dbUpsertSessionParticipant({
      sessionKey: session.sessionKey,
      ownerType: "contact",
      ownerId: "contact_1",
      platformIdentityId: "pi_1",
      role: "human",
      seenAt: 2_000,
      metadata: { resolvedBy: "identity-graph" },
    });
    const observedAgain = dbUpsertSessionParticipant({
      sessionKey: session.sessionKey,
      ownerType: "unknown",
      platformIdentityId: "pi_1",
      role: "unknown",
      incrementMessageCount: false,
      seenAt: 1_500,
      metadata: { lastObservation: "raw" },
    });

    expect(resolved.id).toBe(first.id);
    expect(observedAgain.id).toBe(first.id);
    expect(observedAgain.ownerType).toBe("contact");
    expect(observedAgain.ownerId).toBe("contact_1");
    expect(observedAgain.platformIdentityId).toBe("pi_1");
    expect(observedAgain.role).toBe("human");
    expect(observedAgain.firstSeenAt).toBe(1_000);
    expect(observedAgain.lastSeenAt).toBe(2_000);
    expect(observedAgain.messageCount).toBe(2);
    expect(observedAgain.metadata).toMatchObject({
      source: "raw",
      resolvedBy: "identity-graph",
      lastObservation: "raw",
    });
    expect(dbListSessionParticipants(session.sessionKey)).toHaveLength(1);
  });

  it("represents chat participants as contact, agent, or raw actors", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
    });

    const contact = dbUpsertChatParticipant({
      chatId: chat.id,
      contactId: "contact_1",
      platformIdentityId: "pi_contact",
      rawPlatformUserId: "5511999999999@s.whatsapp.net",
      role: "member",
      source: "inbound_message",
    });
    const agent = dbUpsertChatParticipant({
      chatId: chat.id,
      agentId: "dev",
      platformIdentityId: "pi_agent",
      rawPlatformUserId: "5511888888888@s.whatsapp.net",
      role: "agent",
      source: "manual",
    });
    const raw = dbUpsertChatParticipant({
      chatId: chat.id,
      rawPlatformUserId: "unknown-user",
      normalizedPlatformUserId: "unknown-user",
      role: "unknown",
      source: "omni",
    });

    expect(contact.participantType).toBe("contact");
    expect(agent.participantType).toBe("agent");
    expect(raw.participantType).toBe("raw");
    expect(
      dbListChatParticipants(chat.id)
        .map((participant) => participant.participantType)
        .sort(),
    ).toEqual(["agent", "contact", "raw"]);
    expect(() =>
      dbUpsertChatParticipant({
        chatId: chat.id,
        contactId: "contact_2",
        agentId: "dev",
      }),
    ).toThrow(/both contact and agent/);
  });

  it("reuses existing participant rows that already satisfy a unique actor key", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us",
      chatType: "group",
    });
    const now = Date.now();

    getDb()
      .prepare(
        `
        INSERT INTO chat_participants (
          id, chat_id, platform_identity_id, contact_id, agent_id,
          raw_platform_user_id, normalized_platform_user_id, role, status, source,
          first_seen_at, last_seen_at, metadata_json, created_at, updated_at
        )
        VALUES (?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `,
      )
      .run(
        "legacy-participant-id",
        chat.id,
        "contact_1",
        "178035101794451",
        "178035101794451",
        "unknown",
        "active",
        "omni",
        now,
        now,
        now,
        now,
      );

    const participant = dbUpsertChatParticipant({
      chatId: chat.id,
      contactId: "contact_1",
      rawPlatformUserId: "178035101794451",
      normalizedPlatformUserId: "5511947879044",
      role: "member",
      source: "inbound_message",
    });

    expect(participant.id).toBe("legacy-participant-id");
    expect(participant.normalizedPlatformUserId).toBe("5511947879044");
    expect(participant.role).toBe("member");
    expect(dbListChatParticipants(chat.id)).toHaveLength(1);
  });

  it("merges conflicting contact and platform participant rows into one canonical row", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: "120363424772797713@g.us",
      chatType: "group",
    });

    const platformParticipant = dbUpsertChatParticipant({
      chatId: chat.id,
      platformIdentityId: "pi_1",
      rawPlatformUserId: "5511947879044@s.whatsapp.net",
      normalizedPlatformUserId: "5511947879044",
      role: "member",
      source: "omni",
      metadata: { omniParticipantId: "omni-1" },
    });
    const contactParticipant = dbUpsertChatParticipant({
      chatId: chat.id,
      contactId: "contact_1",
      rawPlatformUserId: "5511947879044@s.whatsapp.net",
      normalizedPlatformUserId: "5511947879044",
      role: "member",
      source: "manual",
      metadata: { displayName: "Luis" },
    });

    expect(dbListChatParticipants(chat.id)).toHaveLength(2);

    const merged = dbUpsertChatParticipant({
      chatId: chat.id,
      contactId: "contact_1",
      platformIdentityId: "pi_1",
      rawPlatformUserId: "5511947879044@s.whatsapp.net",
      normalizedPlatformUserId: "5511947879044",
      role: "admin",
      source: "inbound_message",
      metadata: { resolvedSenderId: "5511947879044" },
    });

    expect(platformParticipant.id).not.toBe(contactParticipant.id);
    expect(merged.id).toBe(contactParticipant.id);
    expect(merged.contactId).toBe("contact_1");
    expect(merged.platformIdentityId).toBe("pi_1");
    expect(merged.role).toBe("admin");
    expect(merged.metadata).toMatchObject({
      omniParticipantId: "omni-1",
      displayName: "Luis",
      resolvedSenderId: "5511947879044",
    });
    expect(dbListChatParticipants(chat.id)).toHaveLength(1);
  });
});

describe("slack thread lifecycle schema", () => {
  function lifecycleColumns(db: Database): string[] {
    return (db.prepare("PRAGMA table_info(slack_thread_lifecycle)").all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
  }

  it("upgrades existing thread roots and preserves the current card revision through restart", async () => {
    const record = createSlackThreadLifecycle({
      requestId: "slack-thread:card-schema",
      parentSessionKey: "parent",
      parentSessionName: "parent",
      accountId: "ravi-slack",
      instanceId: "ravi-slack",
      platformChatId: "C1",
      initialPrompt: "brief",
    });
    getDb().exec("DROP TABLE slack_thread_card_updates");
    closeRouterDb();
    const now = Date.now();
    const first = claimCardEdit(record, "queued", "queued", now)!;
    expect(first.requestId).toBe(record.requestId);
    expect(dueCardRetries(now)).toEqual([]);
    expect(dueCardRetries(now + 120_000)).toEqual([record.requestId]);
    const current = claimCardEdit(record, "running", "running", now + 1)!;
    closeRouterDb();
    expect(await deliverCardEdit(first, async () => "obsolete")).toBeNull();
    expect(await deliverCardEdit(current, async () => "accepted")).toBe("accepted");
    closeRouterDb();
    expect(dueCardRetries(now + 600_000)).toEqual([]);
    expect(claimCardEdit(record, "running", "running", now + 600_000)).toBeNull();
  });

  it("adds requested_by to a ravi.db created before the thread card named who asked", () => {
    expect(lifecycleColumns(getDb())).toContain("requested_by");
    closeRouterDb();

    const legacyDb = new Database(join(stateDir!, "ravi.db"));
    legacyDb.exec("ALTER TABLE slack_thread_lifecycle DROP COLUMN requested_by");
    expect(lifecycleColumns(legacyDb)).not.toContain("requested_by");
    legacyDb.close();

    expect(lifecycleColumns(getDb())).toContain("requested_by");
  });

  it("adds origin_json to a ravi.db written by the protocol-1 writer, which keeps inserting without it", () => {
    expect(lifecycleColumns(getDb())).toContain("origin_json");
    closeRouterDb();

    const legacyDb = new Database(join(stateDir!, "ravi.db"));
    legacyDb.exec("ALTER TABLE slack_thread_lifecycle DROP COLUMN origin_json");
    expect(lifecycleColumns(legacyDb)).not.toContain("origin_json");
    legacyDb.close();

    const upgraded = getDb();
    expect(lifecycleColumns(upgraded)).toContain("origin_json");
    // A row written without an origin (what the protocol-1 writer produces) stays null.
    createSlackThreadLifecycle({
      requestId: "slack-thread:legacy",
      parentSessionKey: "p",
      parentSessionName: "p",
      accountId: "ravi-slack",
      instanceId: "ravi-slack",
      platformChatId: "C1",
      initialPrompt: "x",
    });
    const row = upgraded
      .prepare("SELECT origin_json FROM slack_thread_lifecycle WHERE request_id = 'slack-thread:legacy'")
      .get() as { origin_json: string | null };
    expect(row.origin_json).toBeNull();
  });

  it("adds root_session_name to a ravi.db created before the root name was frozen, leaving older rows null", () => {
    expect(lifecycleColumns(getDb())).toContain("root_session_name");
    createSlackThreadLifecycle({
      requestId: "slack-thread:before-freeze",
      parentSessionKey: "p",
      parentSessionName: "p",
      accountId: "ravi-slack",
      instanceId: "ravi-slack",
      platformChatId: "C1",
      initialPrompt: "x",
    });
    closeRouterDb();

    // Dropping the column turns the row into one written before the column existed.
    const legacyDb = new Database(join(stateDir!, "ravi.db"));
    legacyDb.exec("ALTER TABLE slack_thread_lifecycle DROP COLUMN root_session_name");
    expect(lifecycleColumns(legacyDb)).not.toContain("root_session_name");
    legacyDb.close();

    const upgraded = getDb();
    expect(lifecycleColumns(upgraded)).toContain("root_session_name");
    // Rows accepted before the column existed fall back to the staged evidence; the migration never invents a name.
    const row = upgraded
      .prepare("SELECT root_session_name FROM slack_thread_lifecycle WHERE request_id = 'slack-thread:before-freeze'")
      .get() as { root_session_name: string | null };
    expect(row.root_session_name).toBeNull();
  });

  it("adds the thread runtime columns to a ravi.db created before threads could pin them", () => {
    const columns = ["provider_override", "effort_override", "thinking_level", "review_start_claim"];
    for (const column of columns) {
      expect(lifecycleColumns(getDb())).toContain(column);
    }
    closeRouterDb();

    const legacyDb = new Database(join(stateDir!, "ravi.db"));
    for (const column of columns) {
      legacyDb.exec(`ALTER TABLE slack_thread_lifecycle DROP COLUMN ${column}`);
      expect(lifecycleColumns(legacyDb)).not.toContain(column);
    }
    legacyDb.close();

    for (const column of columns) {
      expect(lifecycleColumns(getDb())).toContain(column);
    }
  });
});

describe("session_events index budget", () => {
  const REDUNDANT_INDEXES = [
    "idx_session_events_key_time",
    "idx_session_events_name_time",
    "idx_session_events_type_time",
    "idx_session_events_chat_time",
    "idx_session_events_rollup_turns",
    "idx_session_events_canonical_chat",
  ];

  it("drops the redundant indexes on boot and is idempotent", () => {
    const db = getDb();
    for (const name of REDUNDANT_INDEXES) {
      db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON session_events(session_key)`);
    }
    const placeholders = REDUNDANT_INDEXES.map(() => "?").join(", ");
    const present = () =>
      (
        db
          .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name IN (${placeholders})`)
          .get(...REDUNDANT_INDEXES) as { n: number }
      ).n;

    expect(present()).toBe(REDUNDANT_INDEXES.length);

    dropRedundantSessionEventIndexes(db);
    expect(present()).toBe(0);

    // Every daemon/CLI boot repeats the drop; a second run must stay a no-op.
    dropRedundantSessionEventIndexes(db);
    expect(present()).toBe(0);
  });
});

describe("router decision migration", () => {
  it("migrates legacy task questions on DB open without changing the chat or its message ledger", () => {
    const chat = dbUpsertChat({ channel: "slack", instanceId: "fixture", platformChatId: "C123", chatType: "channel" });
    getDb().exec(`CREATE TABLE task_decisions(id TEXT PRIMARY KEY,task_id TEXT,key TEXT,status TEXT,owner_type TEXT,owner_id TEXT,ask TEXT,asked_by TEXT,asked_at INTEGER,answer TEXT,answered_by TEXT,answered_at INTEGER,blocks INTEGER,created_at INTEGER,updated_at INTEGER);
      INSERT INTO task_decisions VALUES('legacy-decision','task-fixture','window','answered','human','person-fixture','When?','worker',1,'Later','operator',2,1,1,2)`);
    closeRouterDb();
    const migrated = getDb().query("SELECT * FROM decisions WHERE id='legacy-decision'").get() as {
      origin_type: string;
      origin_id: string;
      answer: string;
    };
    expect(migrated).toMatchObject({ origin_type: "task", origin_id: "task-fixture", answer: "Later" });
    expect(dbFindChat({ channel: "slack", instanceId: "fixture", platformChatId: "C123" })?.id).toBe(chat.id);
    expect(getDb().query("SELECT name FROM sqlite_master WHERE name='task_decisions'").get()).toBeNull();
    closeRouterDb();
    expect(getDb().query("SELECT * FROM decisions").all()).toHaveLength(1);
  });
});
