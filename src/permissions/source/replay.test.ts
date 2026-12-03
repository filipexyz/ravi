import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createContact } from "../../contacts.js";
import { dbCreateAgent, dbUpsertChat } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { recordSessionEvent } from "../../session-trace/session-trace-db.js";
import { createLocalPermissionSource } from "./local.js";

import { listMissingDecisions, listReplayRows, replayPermissionDecisions } from "./replay.js";
import { TURN_PERMISSION_DECISION_EVENT } from "./turn-decision-trace.js";
import { PermissionSourceError, type PermissionSource } from "./types.js";

let stateDir: string | null = null;
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function record(input: {
  agentId: string;
  contactId: string;
  chatId: string;
  hash: string;
  origin?: string | null;
  at?: number;
  turnId?: string;
  noHash?: boolean;
}): void {
  recordSessionEvent({
    sessionKey: `agent:${input.agentId}:chat:${input.chatId}`,
    sessionName: "replay-test",
    agentId: input.agentId,
    turnId: input.turnId ?? `turn-${input.at ?? NOW}`,
    eventType: TURN_PERMISSION_DECISION_EVENT,
    eventGroup: "runtime",
    status: "ok",
    contactId: input.contactId,
    canonicalChatId: input.chatId,
    payloadJson: {
      ...(input.noHash ? {} : { hash: input.hash }),
      capabilityCount: 1,
      turnOrigin: input.origin === undefined ? "human" : input.origin,
    },
    timestamp: input.at ?? NOW,
    createdAt: input.at ?? NOW,
  });
}

function sourceWithHash(): PermissionSource {
  return createLocalPermissionSource({
    turnAuthority: () => ({ today: [{ permission: "use", objectType: "tool", objectId: "Bash" }], ceiling: [] }),
  });
}

describe("the parity replay", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permission-replay-test-");
    dbCreateAgent({ id: "replay-agent", cwd: "/tmp/replay-agent" });
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("counts a person turn whose recorded hash equals what the source decides now as the same, and one that does not as different", () => {
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash });
    record({ agentId: "a", contactId: "c2", chatId: "chat_1", hash: "0".repeat(64) });
    const report = replayPermissionDecisions({ source, days: 30, now: NOW + 1 });
    expect(report.compared).toBe(2);
    expect(report.same).toBe(1);
    expect(report.different).toHaveLength(1);
    expect(report.different[0]).toMatchObject({ contactId: "c2", recordedHash: "0".repeat(64), currentHash: hash });
    expect(report.unavailable).toEqual([]);
    expect(report.truncated).toBe(false);
  });

  it("takes only the most recent decision of each (agent, person, chat), so an old change is not a difference", () => {
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash: "f".repeat(64), at: NOW - 3 * DAY, turnId: "old" });
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash, at: NOW - DAY, turnId: "new" });
    const report = replayPermissionDecisions({ source, days: 30, now: NOW });
    expect(report.compared).toBe(1);
    expect(report.same).toBe(1);
    expect(report.different).toEqual([]);
  });

  it("leaves out turns outside the window and turns that were not a direct person turn", () => {
    const source = sourceWithHash();
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash: "1".repeat(64), at: NOW - 40 * DAY });
    record({ agentId: "a", contactId: "c2", chatId: "chat_1", hash: "2".repeat(64), origin: "cron" });
    record({ agentId: "a", contactId: "c3", chatId: "chat_1", hash: "3".repeat(64), origin: null });
    record({ agentId: "a", contactId: "c4", chatId: "chat_1", hash: "4".repeat(64), noHash: true });
    const report = replayPermissionDecisions({ source, days: 30, now: NOW });
    expect(report.compared).toBe(0);
    expect(report.different).toEqual([]);
  });

  it("a read that fails is its own line, never same and never different", () => {
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash: "1".repeat(64) });
    const failing: PermissionSource = {
      kind: "local",
      decide() {
        throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "database is locked");
      },
      ownerPresence() {
        throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "database is locked");
      },
      status: () => ({ kind: "local", reads: 0, failures: 1, lastReadAt: null, lastFailure: null }),
    };
    const report = replayPermissionDecisions({ source: failing, days: 30, now: NOW + 1 });
    expect(report.compared).toBe(1);
    expect(report.same).toBe(0);
    expect(report.different).toEqual([]);
    expect(report.unavailable).toHaveLength(1);
    expect(report.unavailable[0]).toMatchObject({ code: "AUTHORITY_UNAVAILABLE", message: "database is locked" });
  });

  it("says when the window held more events than the scan reads, instead of pretending it saw them all", () => {
    for (let i = 0; i < 4; i++)
      record({ agentId: "a", contactId: `c${i}`, chatId: "chat_1", hash: "1".repeat(64), at: NOW - i });
    const { rows, truncated } = listReplayRows(NOW - DAY, 3);
    expect(truncated).toBe(true);
    expect(rows).toHaveLength(3);
    expect(listReplayRows(NOW - DAY, 10).truncated).toBe(false);
  });

  it("raises on a payload it cannot read instead of skipping it", () => {
    recordSessionEvent({
      sessionKey: "agent:a:chat:chat_1",
      sessionName: "replay-test",
      agentId: "a",
      turnId: "bad",
      eventType: TURN_PERMISSION_DECISION_EVENT,
      eventGroup: "runtime",
      status: "ok",
      contactId: "c1",
      canonicalChatId: "chat_1",
      payloadJson: { hash: "1".repeat(64), turnOrigin: "human" },
      timestamp: NOW,
      createdAt: NOW,
    });
    const db = require("../../router/router-db.js").getDb();
    db.prepare("UPDATE session_events SET payload_json = ? WHERE turn_id = ?").run("{not json", "bad");
    expect(() => listReplayRows(NOW - DAY)).toThrow("could not be read");
  });

  function adapterRequest(input: {
    turnId: string;
    contactId: string | null;
    at: number;
    origin?: string | null;
  }): void {
    recordSessionEvent({
      sessionKey: "agent:a:chat:chat_1",
      sessionName: "replay-test",
      agentId: "a",
      turnId: input.turnId,
      eventType: "adapter.request",
      eventGroup: "adapter",
      status: "ok",
      contactId: input.contactId,
      canonicalChatId: "chat_1",
      payloadJson: { turn_provenance: { origin: input.origin === undefined ? "human" : input.origin } },
      timestamp: input.at,
      createdAt: input.at,
    });
  }

  it("lists a direct person turn that has no decision event apart, and never counts it as parity", () => {
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    adapterRequest({ turnId: "before", contactId: "c1", at: NOW - 3000 });
    adapterRequest({ turnId: "recorded", contactId: "c1", at: NOW - 2000 });
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash, at: NOW - 2000, turnId: "recorded" });
    adapterRequest({ turnId: "lost", contactId: "c2", at: NOW - 1000 });
    adapterRequest({ turnId: "cron-turn", contactId: "c3", at: NOW - 900, origin: "cron" });
    adapterRequest({ turnId: "no-person", contactId: null, at: NOW - 800 });

    const report = replayPermissionDecisions({ source, days: 30, now: NOW });
    expect(report.recordingStartedAt).toBe(NOW - 2000);
    expect(report.compared).toBe(1);
    expect(report.same).toBe(1);
    // Only the turn after the first recorded decision, from a person, of origin human, with no decision of its own.
    expect(report.missingDecision.map((row) => row.turnId)).toEqual(["lost"]);
    expect(report.missingDecision[0]).toMatchObject({ contactId: "c2", chatId: "chat_1", agentId: "a" });
  });

  it("before anything was recorded the window has nothing to compare and says so, instead of listing every turn as missing", () => {
    adapterRequest({ turnId: "old", contactId: "c1", at: NOW - 1000 });
    const { missing, recordingStartedAt } = listMissingDecisions(NOW - DAY);
    expect(recordingStartedAt).toBeNull();
    expect(missing).toEqual([]);
    const report = replayPermissionDecisions({ source: sourceWithHash(), days: 30, now: NOW });
    expect(report).toMatchObject({ compared: 0, recordingStartedAt: null, missingDecision: [] });
  });

  it("with the real local source and a real person, the hash the source decides now is what a replay compares to", () => {
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363400000005001@g.us",
      chatType: "group",
      title: "Replay",
    });
    const ana = createContact({ phone: "5511900005001", name: "Ana", status: "allowed" });
    const source = createLocalPermissionSource({
      turnAuthority: (input) => ({
        today: [{ permission: "use", objectType: "tool", objectId: input.agentId }],
        ceiling: [],
      }),
    });
    const hash = source.decide({
      kind: "person-turn",
      agentId: "replay-agent",
      contactId: ana.id,
      chatId: chat.id,
    }).hash;
    record({ agentId: "replay-agent", contactId: ana.id, chatId: chat.id, hash });
    const report = replayPermissionDecisions({ source, days: 30, now: NOW + 1 });
    expect(report).toMatchObject({ compared: 1, same: 1 });
  });
});
