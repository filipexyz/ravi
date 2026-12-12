/**
 * Where the decision card in the owner's DM goes, against the real SQLite store and the real Slack identity resolver:
 * only the one DM chat of the workspace whose participant is the owner AND the Slack user the owner owns there.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createContact, linkContactIdentity } from "../../contacts.js";
import { dbUpsertChat, dbUpsertChatParticipant } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { resolveSlackOwnerDm } from "./decision-owner-card.js";
import { setApprovalGrantorRouterConfigForTest } from "./grantors.js";

const INSTANCE = "fixture-slack";
let state: string | null = null;
let OWNER = "";
let OTHER = "";
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-owner-card-dm-");
  for (const key of Object.keys(process.env).filter((name) => name.startsWith("RAVI_") && name !== "RAVI_STATE_DIR")) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  setApprovalGrantorRouterConfigForTest(() => null);
  OWNER = createContact({ phone: "5511900000981", name: "Dona", status: "allowed" }).id;
  linkContactIdentity(OWNER, { channel: "slack", platformUserId: "UOWNERB1", instanceId: INSTANCE });
  OTHER = createContact({ phone: "5511900000982", name: "Outra", status: "allowed" }).id;
  linkContactIdentity(OTHER, { channel: "slack", platformUserId: "UOTHERB1", instanceId: INSTANCE });
});

afterEach(async () => {
  setApprovalGrantorRouterConfigForTest();
  for (const [key, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[key] = value;
  await cleanupIsolatedRaviState(state);
  state = null;
});

function dm(platformChatId: string, participant: { contactId: string; userId: string }, instanceId = INSTANCE) {
  const chat = dbUpsertChat({ channel: "slack", instanceId, platformChatId, chatType: "dm" });
  dbUpsertChatParticipant({
    chatId: chat.id,
    contactId: participant.contactId,
    rawPlatformUserId: participant.userId,
    normalizedPlatformUserId: participant.userId,
    role: "member",
    status: "active",
  });
  return chat;
}

describe("the owner's DM with the app", () => {
  it("is the one DM chat of the workspace whose participant is the owner and the owner's own Slack user", () => {
    const chat = dm("D0OWNERB1", { contactId: OWNER, userId: "UOWNERB1" });
    dm("D0OTHERB1", { contactId: OTHER, userId: "UOTHERB1" });
    expect(resolveSlackOwnerDm({ contactId: OWNER, instanceId: INSTANCE })).toEqual({
      platformChatId: "D0OWNERB1",
      canonicalChatId: chat.id,
    });
  });

  it("is none when the recorded participant is the owner but under another Slack user, in a channel, or elsewhere", () => {
    // The contact recorded on a DM whose user is not the one the owner owns: not the owner's DM.
    dm("D0MISMATCH", { contactId: OWNER, userId: "UOTHERB1" });
    // A channel the owner is in is never the DM.
    const channel = dbUpsertChat({
      channel: "slack",
      instanceId: INSTANCE,
      platformChatId: "C0CHANNEL",
      chatType: "dm",
    });
    dbUpsertChatParticipant({
      chatId: channel.id,
      contactId: OWNER,
      normalizedPlatformUserId: "UOWNERB1",
      role: "member",
      status: "active",
    });
    // The owner's DM in another workspace instance.
    dm("D0ELSEWHERE", { contactId: OWNER, userId: "UOWNERB1" }, "other-instance");
    expect(resolveSlackOwnerDm({ contactId: OWNER, instanceId: INSTANCE })).toBeNull();
  });

  it("is none when two DM chats qualify (never a guess) and when the owner has no Slack user", () => {
    dm("D0FIRSTB1", { contactId: OWNER, userId: "UOWNERB1" });
    dm("D0SECONDB", { contactId: OWNER, userId: "UOWNERB1" });
    expect(resolveSlackOwnerDm({ contactId: OWNER, instanceId: INSTANCE })).toBeNull();
    const nobody = createContact({ phone: "5511900000983", name: "Sem Slack", status: "allowed" }).id;
    expect(resolveSlackOwnerDm({ contactId: nobody, instanceId: INSTANCE })).toBeNull();
  });
});
