import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbRecordChannelSentMessage, dbWasMessageSentByRavi, getDb } from "./router-db.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-channel-sent-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("Ravi's send record", () => {
  it("knows a provider id once a send path recorded it, and nothing else", () => {
    expect(dbWasMessageSentByRavi("3EB0SENT0001")).toBe(false);
    dbRecordChannelSentMessage({ providerMessageId: "3EB0SENT0001", instanceId: "line", channel: "whatsapp" });
    expect(dbWasMessageSentByRavi("3EB0SENT0001")).toBe(true);
    expect(dbWasMessageSentByRavi(" 3EB0SENT0001 ")).toBe(true);
    expect(dbWasMessageSentByRavi("3EB0SENT0002")).toBe(false);
    expect(dbWasMessageSentByRavi("")).toBe(false);
  });

  it("keeps the first send of an id and ignores an empty one", () => {
    dbRecordChannelSentMessage({ providerMessageId: "3EB0SENT0003", instanceId: "a", agentId: "agent-a" });
    dbRecordChannelSentMessage({ providerMessageId: "3EB0SENT0003", instanceId: "b", agentId: "agent-b" });
    dbRecordChannelSentMessage({ providerMessageId: "  ", instanceId: "a" });
    const rows = getDb()
      .prepare("SELECT provider_message_id, instance_id, agent_id, channel FROM channel_sent_messages")
      .all();
    expect(rows).toEqual([
      { provider_message_id: "3EB0SENT0003", instance_id: "a", agent_id: "agent-a", channel: "unknown" },
    ]);
  });

  it("prunes records older than 7 days on the next write", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    dbRecordChannelSentMessage({ providerMessageId: "3EB0OLD", instanceId: "a", sentAt: now - 8 * 24 * 60 * 60_000 });
    dbRecordChannelSentMessage({ providerMessageId: "3EB0RECENT", instanceId: "a", sentAt: now - 60_000 });
    dbRecordChannelSentMessage({ providerMessageId: "3EB0NOW", instanceId: "a", sentAt: now });
    expect(dbWasMessageSentByRavi("3EB0OLD")).toBe(false);
    expect(dbWasMessageSentByRavi("3EB0RECENT")).toBe(true);
    expect(dbWasMessageSentByRavi("3EB0NOW")).toBe(true);
  });
});
