import { expect, test } from "bun:test";
import type { OmieScope } from "../../apps/omie-orders/scope.js";
import {
  createSlackOmieConversationAuthority,
  type MemberClient,
  type SlackOmieLookups,
} from "./omie-conversation-authority.js";

const SCOPE: OmieScope = Object.freeze({
  app: "omie-orders",
  channelType: "slack",
  account: "example-slack",
  channel: "CEXAMPLE01",
  canonicalChat: "chat_example",
  executor: "example-executor",
  connection: "example-orders",
  channelConnection: "example-slack-connection",
});
const ACTOR = { contactId: "person", sourceMessageId: "123.456", platformIdentityId: "pi-synthetic" };
const THREAD_CHAT = "chat_example_thread";

function lookups(): SlackOmieLookups & { platformRecord: Record<string, unknown> } {
  const platformRecord: Record<string, unknown> = {
    id: "pi-synthetic",
    ownerType: "contact",
    ownerId: "person",
    channel: "slack",
    instanceId: SCOPE.account,
    platformUserId: "USYNTHETIC1",
  };
  return {
    platformRecord,
    canonicalInstance: (id) => id,
    chat: (id) =>
      ({
        id,
        channel: "slack",
        instanceId: SCOPE.account,
        platformChatId: id === SCOPE.canonicalChat ? SCOPE.channel : `${SCOPE.channel}#123.400`,
        chatType: id === SCOPE.canonicalChat ? "group" : "thread",
        rawProvenance: { threadTs: id === SCOPE.canonicalChat ? null : "123.400" },
      }) as any,
    message: (chatId, providerMessageId) =>
      ({
        actorType: "contact",
        channel: "slack",
        instanceId: SCOPE.account,
        chatId,
        providerMessageId,
        rawChatId: SCOPE.channel,
        rawProvenance: { senderKind: "user" },
        contactId: "person",
        platformIdentityId: "pi-synthetic",
        rawSenderId: "USYNTHETIC1",
      }) as any,
    platform: () => platformRecord as any,
  };
}
const source = (canonicalChatId = SCOPE.canonicalChat) => ({
  channel: "slack",
  accountId: SCOPE.account,
  chatId: SCOPE.channel,
  canonicalChatId,
});

test("a persisted human message in the configured channel or in one of its threads is accepted", () => {
  const authority = createSlackOmieConversationAuthority(lookups());
  expect(authority.verifyTurn({ scope: SCOPE, source: source(), actor: ACTOR })).toEqual({
    ok: true,
    platformUserId: "USYNTHETIC1",
  });
  // A thread turn carries the thread's own canonical chat, not the root one.
  expect(authority.verifyTurn({ scope: SCOPE, source: source(THREAD_CHAT), actor: ACTOR })).toEqual({
    ok: true,
    platformUserId: "USYNTHETIC1",
  });
});

test("another conversation is a channel refusal; an unproven author is an identity refusal", () => {
  const authority = createSlackOmieConversationAuthority(lookups());
  expect(authority.verifyTurn({ scope: SCOPE, source: { ...source(), chatId: "COTHER01" }, actor: ACTOR })).toEqual({
    ok: false,
    reason: "channel",
  });
  expect(authority.verifyTurn({ scope: SCOPE, source: { ...source(), accountId: "other" }, actor: ACTOR })).toEqual({
    ok: false,
    reason: "channel",
  });
  const bot = lookups();
  bot.message = (chatId, id) => ({ ...(lookups().message(chatId, id) as any), rawProvenance: { senderKind: "bot" } });
  expect(
    createSlackOmieConversationAuthority(bot).verifyTurn({ scope: SCOPE, source: source(), actor: ACTOR }),
  ).toEqual({
    ok: false,
    reason: "identity",
  });
  const otherOwner = lookups();
  otherOwner.platformRecord.ownerId = "someone-else";
  expect(
    createSlackOmieConversationAuthority(otherOwner).verifyTurn({ scope: SCOPE, source: source(), actor: ACTOR }),
  ).toEqual({ ok: false, reason: "identity" });
  const fakeThread = lookups();
  fakeThread.chat = (id) =>
    id === SCOPE.canonicalChat
      ? lookups().chat(id)
      : ({
          id,
          channel: "slack",
          instanceId: SCOPE.account,
          platformChatId: "COTHER01#123.400",
          chatType: "thread",
          rawProvenance: { threadTs: "123.400" },
        } as any);
  expect(
    createSlackOmieConversationAuthority(fakeThread).verifyTurn({
      scope: SCOPE,
      source: source(THREAD_CHAT),
      actor: ACTOR,
    }),
  ).toEqual({ ok: false, reason: "identity" });
  const deleted = lookups();
  deleted.message = (chatId, id) => ({ ...(lookups().message(chatId, id) as any), deletedAt: 1 });
  expect(
    createSlackOmieConversationAuthority(deleted).verifyTurn({ scope: SCOPE, source: source(), actor: ACTOR }),
  ).toEqual({ ok: false, reason: "identity" });
});

test("membership is read fresh through the configured connection and fails closed on any doubt", async () => {
  let members: unknown = ["UOTHER", "USYNTHETIC1"];
  const seen: OmieScope[] = [];
  const client: MemberClient = { conversationsMembers: async () => ({ members }) };
  const authority = createSlackOmieConversationAuthority(lookups(), async (scope) => {
    seen.push(scope);
    return client;
  });
  const ask = (platformUserId: string, scope = SCOPE) => authority.isCurrentMember({ scope, platformUserId, fetch });
  expect(await ask("USYNTHETIC1")).toBe(true);
  members = ["UOTHER"];
  expect(await ask("USYNTHETIC1")).toBe(false);
  members = "malformed";
  expect(await ask("USYNTHETIC1")).toBe(false);
  // A value that is not a Slack user id, or a conversation that is not a Slack channel, never reaches Slack.
  const before = seen.length;
  expect(await ask("not-a-user")).toBe(false);
  expect(await ask("USYNTHETIC1", { ...SCOPE, channel: "room-1" })).toBe(false);
  expect(seen.length).toBe(before);
});

test("the adapter names its own per-call capabilities and conversation shape", () => {
  const authority = createSlackOmieConversationAuthority(lookups());
  expect(authority.channelType).toBe("slack");
  expect(authority.capabilities(SCOPE)).toEqual([
    "use:credential:slack:example-slack-connection",
    "execute:slack:conversations.members",
  ]);
  expect(authority.isValidConversation("CEXAMPLE01")).toBe(true);
  expect(authority.isValidConversation("GEXAMPLE01")).toBe(true);
  expect(authority.isValidConversation("room-1")).toBe(false);
});

const DM_SCOPE: OmieScope = Object.freeze({ ...SCOPE, channel: "DEXAMPLE01", canonicalChat: "chat_example_dm" });
const DM_THREAD_CHAT = "chat_example_dm_thread";

function dmLookups(): SlackOmieLookups & { platformRecord: Record<string, unknown> } {
  const base = lookups();
  return {
    ...base,
    chat: (id) =>
      ({
        id,
        channel: "slack",
        instanceId: DM_SCOPE.account,
        platformChatId: id === DM_SCOPE.canonicalChat ? DM_SCOPE.channel : `${DM_SCOPE.channel}#123.400`,
        chatType: id === DM_SCOPE.canonicalChat ? "dm" : "thread",
        rawProvenance: { threadTs: id === DM_SCOPE.canonicalChat ? null : "123.400" },
      }) as any,
    message: (chatId, providerMessageId) =>
      ({ ...(base.message(chatId, providerMessageId) as any), rawChatId: DM_SCOPE.channel }) as any,
  };
}
const dmSource = (canonicalChatId = DM_SCOPE.canonicalChat) => ({
  channel: "slack",
  accountId: DM_SCOPE.account,
  chatId: DM_SCOPE.channel,
  canonicalChatId,
});

test("a direct message is a valid conversation: its persisted human turns, root or thread, are accepted", () => {
  const authority = createSlackOmieConversationAuthority(dmLookups());
  expect(authority.isValidConversation("DEXAMPLE01")).toBe(true);
  expect(authority.verifyTurn({ scope: DM_SCOPE, source: dmSource(), actor: ACTOR })).toEqual({
    ok: true,
    platformUserId: "USYNTHETIC1",
  });
  expect(authority.verifyTurn({ scope: DM_SCOPE, source: dmSource(DM_THREAD_CHAT), actor: ACTOR })).toEqual({
    ok: true,
    platformUserId: "USYNTHETIC1",
  });
  // Another person's direct message is a different conversation and never the configured one.
  expect(
    authority.verifyTurn({ scope: DM_SCOPE, source: { ...dmSource(), chatId: "DOTHER01" }, actor: ACTOR }),
  ).toEqual({ ok: false, reason: "channel" });
  // A turn from the bot in the direct message is not a human turn.
  const bot = dmLookups();
  bot.message = (chatId, id) => ({ ...(dmLookups().message(chatId, id) as any), rawProvenance: { senderKind: "bot" } });
  expect(
    createSlackOmieConversationAuthority(bot).verifyTurn({ scope: DM_SCOPE, source: dmSource(), actor: ACTOR }),
  ).toEqual({ ok: false, reason: "identity" });
});

test("in a direct message the user is a member only as one of exactly two participants", async () => {
  let pages: Array<{ members: unknown; next?: string }> = [{ members: ["UBOTSELF1", "USYNTHETIC1"] }];
  const client: MemberClient = {
    conversationsMembers: async ({ cursor }) => {
      const index = cursor ? Number(cursor.replace("c", "")) : 0;
      const page = pages[index];
      return {
        members: page.members,
        ...(page.next ? { response_metadata: { next_cursor: page.next } } : {}),
      };
    },
  };
  const authority = createSlackOmieConversationAuthority(dmLookups(), async () => client);
  const ask = (platformUserId: string) => authority.isCurrentMember({ scope: DM_SCOPE, platformUserId, fetch });
  expect(await ask("USYNTHETIC1")).toBe(true);
  // Not one of the pair.
  expect(await ask("UOTHER0001")).toBe(false);
  // Slack answering more than a pair for a direct message is not a direct message: fail closed, even across pages.
  pages = [{ members: ["UBOTSELF1", "USYNTHETIC1"], next: "c1" }, { members: ["UTHIRD0001"] }];
  expect(await ask("USYNTHETIC1")).toBe(false);
  pages = [{ members: ["USYNTHETIC1", "USYNTHETIC1"] }];
  expect(await ask("USYNTHETIC1")).toBe(false);
  // Repeated entries never pad a list into a pair.
  pages = [{ members: ["UBOTSELF1", "USYNTHETIC1", "UBOTSELF1"] }];
  expect(await ask("USYNTHETIC1")).toBe(false);
  pages = [{ members: "malformed" }];
  expect(await ask("USYNTHETIC1")).toBe(false);
});

test("a multi-person conversation and an unavailable membership read keep failing closed", async () => {
  const authority = createSlackOmieConversationAuthority(lookups(), async () => ({
    conversationsMembers: async () => ({ members: undefined }),
  }));
  expect(
    await authority.isCurrentMember({
      scope: { ...SCOPE, channel: "GEXAMPLE02" },
      platformUserId: "USYNTHETIC1",
      fetch,
    }),
  ).toBe(false);
  expect(authority.isValidConversation("dEXAMPLE01")).toBe(false);
  expect(authority.isValidConversation("XEXAMPLE01")).toBe(false);
});
