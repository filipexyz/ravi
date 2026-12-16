import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeRouterDb, dbUpsertChat, getDb } from "./router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { CHATS_CREATED_TOPIC, chatCreatedPayload, startChatCreatedEvents } from "../chats/created-event.js";
import { notifyChatCreated, onChatCreated } from "../chats/created-hook.js";

let stateDir: string | null = null;
let stop: (() => void) | null = null;
const emitted: Array<{ topic: string; payload: Record<string, unknown> }> = [];

/** Lets the deferred (microtask) delivery run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-chats-created-test-");
  emitted.length = 0;
  stop = startChatCreatedEvents(async (topic, payload) => {
    emitted.push({ topic, payload });
  });
});

afterEach(async () => {
  stop?.();
  stop = null;
  closeRouterDb();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("ravi.chats.created", () => {
  it("announces a new group once, on an instance with an account agent and on one that only lists", async () => {
    // The chat store does not know the group policy of the instance: both shapes announce.
    const open = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "open-account",
      platformChatId: "120363000000000001@g.us",
      title: "Open group",
    });
    const listed = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "allowlist-account",
      platformChatId: "120363000000000002@g.us",
    });
    await settle();

    expect(emitted.map((event) => event.topic)).toEqual([CHATS_CREATED_TOPIC, CHATS_CREATED_TOPIC]);
    expect(emitted[0]?.payload).toEqual({
      type: "chat",
      chatId: open.id,
      channel: "whatsapp",
      instanceId: "open-account",
      platformChatId: "120363000000000001@g.us",
      chatType: "group",
      title: "Open group",
    });
    expect(emitted[1]?.payload).toMatchObject({ chatId: listed.id, instanceId: "allowlist-account" });
    expect(emitted[1]?.payload).not.toHaveProperty("title");
  });

  it("does not announce the same chat again when it is upserted or its message is redelivered", async () => {
    const input = { channel: "whatsapp", instanceId: "main", platformChatId: "120363000000000003@g.us" };
    dbUpsertChat(input);
    await settle();
    dbUpsertChat({ ...input, title: "Renamed" });
    dbUpsertChat(input);
    await settle();

    expect(emitted).toHaveLength(1);
    const row = getDb().prepare("SELECT title FROM chats WHERE platform_chat_id = ?").get(input.platformChatId) as {
      title: string;
    };
    expect(row.title).toBe("Renamed");
  });

  it("announces a Slack channel and ignores DMs and thread chats", async () => {
    dbUpsertChat({ channel: "slack", instanceId: "ravi-slack", platformChatId: "C0123456789", chatType: "channel" });
    dbUpsertChat({ channel: "whatsapp", instanceId: "main", platformChatId: "5511000000000@s.whatsapp.net" });
    dbUpsertChat({ channel: "slack", instanceId: "ravi-slack", platformChatId: "C0123456789#1700000000.000100" });
    await settle();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.payload).toMatchObject({ channel: "slack", chatType: "channel" });
  });

  it("drops the notice when the chat did not survive its transaction", async () => {
    const seen: string[] = [];
    const unsubscribe = onChatCreated((chat) => seen.push(chat.id));
    try {
      const chat = dbUpsertChat({ channel: "whatsapp", instanceId: "main", platformChatId: "120363000000000004@g.us" });
      await settle();
      expect(seen).toEqual([chat.id]);

      notifyChatCreated(chat, () => false);
      await settle();
      expect(seen).toEqual([chat.id]);
    } finally {
      unsubscribe();
    }
  });

  it("keeps a failing listener from breaking the write or the other listeners", async () => {
    const unsubscribe = onChatCreated(() => {
      throw new Error("listener exploded");
    });
    try {
      const chat = dbUpsertChat({ channel: "whatsapp", instanceId: "main", platformChatId: "120363000000000005@g.us" });
      await settle();
      expect(chat.id).toStartWith("chat_");
      expect(emitted).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  it("builds no payload for chat kinds that do not announce themselves", () => {
    const base = {
      id: "chat_x",
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "x",
      normalizedChatId: "x",
      firstSeenAt: 1,
      lastSeenAt: 1,
      createdAt: 1,
      updatedAt: 1,
    } as const;
    expect(chatCreatedPayload({ ...base, chatType: "dm" } as never)).toBeNull();
    expect(chatCreatedPayload({ ...base, chatType: "thread" } as never)).toBeNull();
    expect(chatCreatedPayload({ ...base, chatType: "unknown" } as never)).toBeNull();
    expect(chatCreatedPayload({ ...base, chatType: "room" } as never)).toMatchObject({ chatType: "room" });
  });
});
