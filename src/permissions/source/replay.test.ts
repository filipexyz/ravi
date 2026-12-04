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
  channel?: string;
  accountId?: string;
  taskSelf?: boolean;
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
    ...(input.channel ? { sourceChannel: input.channel } : {}),
    ...(input.accountId ? { sourceAccountId: input.accountId } : {}),
    payloadJson: {
      ...(input.noHash ? {} : { hash: input.hash }),
      capabilityCount: 1,
      turnOrigin: input.origin === undefined ? "human" : input.origin,
      ...(input.taskSelf === undefined ? {} : { taskSelf: input.taskSelf }),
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
    // A human decision with no hash is not compared, and it is not silently dropped either.
    expect(report.missingDecision).toHaveLength(1);
    expect(report.missingDecision[0]).toMatchObject({ contactId: "c4", reason: "decision_without_hash" });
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

  it("pins the replay to the permission-replay index and spells the event types it covers", () => {
    expect(TURN_PERMISSION_DECISION_EVENT).toBe("permissions.decision");
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash });
    adapterRequest({ turnId: "t", contactId: "c1", at: NOW });
    // All three queries run against the real schema; INDEXED BY fails loudly if the index is not there.
    expect(() => replayPermissionDecisions({ source, days: 30, now: NOW + 1 })).not.toThrow();
    const db = require("../../router/router-db.js").getDb();
    const plan = (
      db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT 1 FROM session_events INDEXED BY idx_session_events_permission_replay WHERE event_type = 'adapter.request' AND timestamp >= ?",
        )
        .all(NOW - DAY) as { detail: string }[]
    )
      .map((row) => row.detail)
      .join("\n");
    expect(plan).toContain("idx_session_events_permission_replay (event_type=? AND timestamp>?)");
  });

  it("a short window is not covered by a recording that began inside it: the tolerance is a tenth of the window, at most a day", () => {
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    const HOUR = DAY / 24;
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash, at: NOW - HOUR });
    // One hour of recording says nothing about one day.
    expect(replayPermissionDecisions({ source, days: 1, now: NOW }).windowCovered).toBe(false);
    // A first decision 2 hours after the window start (inside a tenth of a day) still covers it.
    record({ agentId: "a", contactId: "c2", chatId: "chat_1", hash, at: NOW - 22 * HOUR });
    expect(replayPermissionDecisions({ source, days: 1, now: NOW }).windowCovered).toBe(true);
    // 7 days: a tenth is 16.8 h, so a recording that began 2 days ago does not cover it and one from 6.9 days ago does.
    expect(replayPermissionDecisions({ source, days: 7, now: NOW }).windowCovered).toBe(false);
    record({ agentId: "a", contactId: "c3", chatId: "chat_1", hash, at: NOW - 6.9 * DAY });
    expect(replayPermissionDecisions({ source, days: 7, now: NOW }).windowCovered).toBe(true);
  });

  it("leaves out turns that carried a task's capabilities, counts them, and still compares the person's other turns", () => {
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    // The person's older normal turn is the one compared: a newer task turn (a hash the ids cannot rebuild) is left out.
    record({
      agentId: "a",
      contactId: "c1",
      chatId: "chat_1",
      hash,
      at: NOW - 3000,
      turnId: "normal",
      taskSelf: false,
    });
    record({
      agentId: "a",
      contactId: "c1",
      chatId: "chat_1",
      hash: "7".repeat(64),
      at: NOW - 1000,
      turnId: "task-1",
      taskSelf: true,
    });
    record({
      agentId: "a",
      contactId: "c2",
      chatId: "chat_1",
      hash: "8".repeat(64),
      at: NOW - 2000,
      turnId: "task-2",
      taskSelf: true,
    });
    // A decision from before the field existed has no taskSelf: it is compared, as it always was.
    record({ agentId: "a", contactId: "c3", chatId: "chat_1", hash, at: NOW - 500, turnId: "old-shape" });
    const report = replayPermissionDecisions({ source, days: 30, now: NOW });
    expect(report.excludedTaskSelf).toBe(2);
    expect(report.compared).toBe(2);
    expect(report.same).toBe(2);
    expect(report.different).toEqual([]);
    // A person with only task turns has nothing compared and nothing reported as missing or different.
    expect(report.missingDecision).toEqual([]);
  });

  it("a window with nothing compared is never ready to move an area, even when nothing differs", () => {
    const source = sourceWithHash();
    record({
      agentId: "a",
      contactId: "c1",
      chatId: "chat_1",
      hash: "7".repeat(64),
      at: NOW - 3 * DAY,
      turnId: "t1",
      taskSelf: true,
    });
    record({
      agentId: "a",
      contactId: "c2",
      chatId: "chat_1",
      hash: "8".repeat(64),
      at: NOW - 1000,
      turnId: "t2",
      taskSelf: true,
    });
    const empty = replayPermissionDecisions({ source, days: 3, now: NOW });
    expect(empty).toMatchObject({
      compared: 0,
      excludedTaskSelf: 2,
      different: [],
      windowCovered: true,
      readyToMove: false,
    });

    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    record({ agentId: "a", contactId: "c3", chatId: "chat_1", hash, at: NOW - 2000, turnId: "t3" });
    expect(replayPermissionDecisions({ source, days: 3, now: NOW })).toMatchObject({ compared: 1, readyToMove: true });
    record({ agentId: "a", contactId: "c4", chatId: "chat_1", hash: "9".repeat(64), at: NOW - 1500, turnId: "t4" });
    expect(replayPermissionDecisions({ source, days: 3, now: NOW }).readyToMove).toBe(false);
  });

  it("a payload it cannot read does not stop the replay: the turn is reported with its reason", () => {
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    record({ agentId: "a", contactId: "good", chatId: "chat_1", hash, at: NOW - 5000, turnId: "ok" });
    // A decision whose payload is not JSON, for a human turn: no usable decision.
    record({
      agentId: "a",
      contactId: "c1",
      chatId: "chat_1",
      hash: "1".repeat(64),
      at: NOW - 4000,
      turnId: "bad-decision",
    });
    adapterRequest({ turnId: "bad-decision", contactId: "c1", at: NOW - 4000 });
    // A request whose own payload is not JSON: its origin is unknown, so it is never assumed not to be a person turn.
    adapterRequest({ turnId: "bad-request", contactId: "c2", at: NOW - 3000 });
    const db = require("../../router/router-db.js").getDb();
    db.prepare("UPDATE session_events SET payload_json = ? WHERE turn_id = ? AND event_type = ?").run(
      "{not json",
      "bad-decision",
      TURN_PERMISSION_DECISION_EVENT,
    );
    db.prepare("UPDATE session_events SET payload_json = ? WHERE turn_id = ? AND event_type = 'adapter.request'").run(
      "{not json",
      "bad-request",
    );
    const report = replayPermissionDecisions({ source, days: 30, now: NOW });
    expect(report.same).toBe(1);
    const byTurn = Object.fromEntries(report.missingDecision.map((row) => [row.turnId, row.reason]));
    // The unreadable decision is named as such (one line, not also "no decision"); the unreadable request is its own line.
    expect(byTurn).toEqual({ "bad-decision": "decision_unreadable", "bad-request": "request_unreadable" });
  });

  it("a broken decision is listed even when its turn has no request in the window", () => {
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    record({ agentId: "a", contactId: "good", chatId: "chat_1", hash, at: NOW - 5000, turnId: "ok" });
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash: "1".repeat(64), at: NOW - 4000, turnId: "orphan" });
    require("../../router/router-db.js")
      .getDb()
      .prepare("UPDATE session_events SET payload_json = ? WHERE turn_id = ? AND event_type = ?")
      .run("{not json", "orphan", TURN_PERMISSION_DECISION_EVENT);
    const report = replayPermissionDecisions({ source, days: 30, now: NOW });
    expect(report.missingDecision).toEqual([
      expect.objectContaining({ turnId: "orphan", reason: "decision_unreadable", contactId: "c1" }),
    ]);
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

  describe("readyToMove needs every one of its conditions", () => {
    // A window that is ready on every condition. Each case below breaks exactly one and reads the others back as still true.
    function readyWindow(): { source: PermissionSource; hash: string } {
      const source = sourceWithHash();
      const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
      record({ agentId: "a", contactId: "c0", chatId: "chat_1", hash, at: NOW - 2.95 * DAY, turnId: "first" });
      record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash, at: NOW - 1000, turnId: "recent" });
      return { source, hash };
    }

    it("is ready when something was compared, nothing differs or failed or is missing, the window is covered and the scan was whole", () => {
      const { source } = readyWindow();
      expect(replayPermissionDecisions({ source, days: 3, now: NOW })).toMatchObject({
        compared: 2,
        different: [],
        unavailable: [],
        missingDecision: [],
        windowCovered: true,
        truncated: false,
        readyToMove: true,
      });
    });

    it("is not ready when a read failed, even if everything else holds", () => {
      const { source, hash } = readyWindow();
      record({ agentId: "a", contactId: "c2", chatId: "chat_1", hash, at: NOW - 900, turnId: "unreadable" });
      const failingForC2: PermissionSource = {
        ...source,
        decide: ((query: { contactId?: string }) => {
          if (query.contactId === "c2") throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "database is locked");
          return (source.decide as (q: unknown) => unknown)(query);
        }) as PermissionSource["decide"],
      };
      expect(replayPermissionDecisions({ source: failingForC2, days: 3, now: NOW })).toMatchObject({
        different: [],
        missingDecision: [],
        windowCovered: true,
        truncated: false,
        unavailable: [{ contactId: "c2" }],
        readyToMove: false,
      });
    });

    it("is not ready when a direct person turn has no decision of its own, even if everything else holds", () => {
      const { source } = readyWindow();
      adapterRequest({ turnId: "lost", contactId: "c3", at: NOW - 500 });
      expect(replayPermissionDecisions({ source, days: 3, now: NOW })).toMatchObject({
        different: [],
        unavailable: [],
        windowCovered: true,
        truncated: false,
        missingDecision: [{ turnId: "lost" }],
        readyToMove: false,
      });
    });

    it("is not ready when the recording began inside the window, even if everything else holds", () => {
      const source = sourceWithHash();
      const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
      record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash, at: NOW - 1000, turnId: "only" });
      expect(replayPermissionDecisions({ source, days: 3, now: NOW })).toMatchObject({
        compared: 1,
        different: [],
        unavailable: [],
        missingDecision: [],
        truncated: false,
        windowCovered: false,
        readyToMove: false,
      });
    });

    it("is not ready when the scan was cut, even if everything else holds", () => {
      const { source } = readyWindow();
      expect(replayPermissionDecisions({ source, days: 3, now: NOW, maxEvents: 1 })).toMatchObject({
        compared: 1,
        different: [],
        unavailable: [],
        missingDecision: [],
        windowCovered: true,
        truncated: true,
        readyToMove: false,
      });
    });
  });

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

  it("hands the turn's channel and account to the source, so a chat that only resolves with them is not a false difference", () => {
    const asked: unknown[] = [];
    const spy: PermissionSource = {
      kind: "local",
      decide: ((query: unknown) => {
        asked.push(query);
        return { hash: "9".repeat(64) };
      }) as never,
      ownerPresence() {
        throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "not asked by the replay");
      },
      status: () => ({ kind: "local", reads: 0, failures: 0, lastReadAt: null, lastFailure: null }),
    };
    record({
      agentId: "a",
      contactId: "c1",
      chatId: "chat_1",
      hash: "9".repeat(64),
      channel: "whatsapp",
      accountId: "main",
    });
    record({ agentId: "a", contactId: "c2", chatId: "chat_1", hash: "9".repeat(64) });
    const report = replayPermissionDecisions({ source: spy, days: 30, now: NOW + 1 });
    expect(report.same).toBe(2);
    expect(asked).toContainEqual({
      kind: "person-turn",
      agentId: "a",
      contactId: "c1",
      chatId: "chat_1",
      channel: "whatsapp",
      accountId: "main",
    });
    expect(asked).toContainEqual({ kind: "person-turn", agentId: "a", contactId: "c2", chatId: "chat_1" });
  });

  it("the scan limit counts only the turns the replay compares: newer events of other origins do not push them out", () => {
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    record({ agentId: "a", contactId: "human1", chatId: "chat_1", hash, at: NOW - 5000 });
    for (let i = 0; i < 6; i++) {
      record({
        agentId: "a",
        contactId: `cron${i}`,
        chatId: "chat_1",
        hash: "1".repeat(64),
        origin: "cron",
        at: NOW - i,
      });
    }
    const { rows, truncated } = listReplayRows(NOW - DAY, 3);
    expect(rows.map((row) => row.contactId)).toEqual(["human1"]);
    expect(truncated).toBe(false);
    // And a window with more person turns than the scan reads says so.
    for (let i = 0; i < 4; i++) record({ agentId: "a", contactId: `h${i}`, chatId: "chat_1", hash, at: NOW - 100 - i });
    expect(listReplayRows(NOW - DAY, 3).truncated).toBe(true);
  });

  it("the missing list is filtered by origin before its limit, and says when it was cut", () => {
    record({
      agentId: "a",
      contactId: "c0",
      chatId: "chat_1",
      hash: "1".repeat(64),
      at: NOW - 10_000,
      turnId: "first",
    });
    for (let i = 0; i < 6; i++) adapterRequest({ turnId: `bot${i}`, contactId: "c9", at: NOW - i, origin: "cron" });
    adapterRequest({ turnId: "mine", contactId: "c1", at: NOW - 5000 });
    const found = listMissingDecisions(NOW - DAY, 3);
    expect(found.missing.map((row) => row.turnId)).toEqual(["mine"]);
    expect(found.truncated).toBe(false);
    for (let i = 0; i < 4; i++) adapterRequest({ turnId: `lost${i}`, contactId: "c2", at: NOW - 100 - i });
    expect(listMissingDecisions(NOW - DAY, 3).truncated).toBe(true);
    expect(replayPermissionDecisions({ source: sourceWithHash(), days: 30, now: NOW, maxEvents: 3 }).truncated).toBe(
      true,
    );
  });

  it("a human turn whose decision event does not say human is missing: neither compared nor silently dropped", () => {
    adapterRequest({ turnId: "odd", contactId: "c1", at: NOW - 1000 });
    record({
      agentId: "a",
      contactId: "c1",
      chatId: "chat_1",
      hash: "1".repeat(64),
      at: NOW - 1000,
      turnId: "odd",
      origin: null,
    });
    record({ agentId: "a", contactId: "c0", chatId: "chat_1", hash: "2".repeat(64), at: NOW - 3000, turnId: "anchor" });
    const report = replayPermissionDecisions({ source: sourceWithHash(), days: 30, now: NOW });
    expect(report.compared).toBe(1);
    expect(report.missingDecision.map((row) => row.turnId)).toEqual(["odd"]);
  });

  it("says how much of the window the recording covers, and only a full cover proves the window", () => {
    const source = sourceWithHash();
    const hash = source.decide({ kind: "person-turn", agentId: "a", contactId: "c", chatId: "x" }).hash;
    record({ agentId: "a", contactId: "c1", chatId: "chat_1", hash, at: NOW - 2 * DAY });
    const short = replayPermissionDecisions({ source, days: 30, now: NOW });
    expect(short.coveredDays).toBe(2);
    expect(short.windowCovered).toBe(false);

    record({ agentId: "a", contactId: "c2", chatId: "chat_1", hash, at: NOW - 29.5 * DAY });
    const full = replayPermissionDecisions({ source, days: 30, now: NOW });
    expect(full.windowCovered).toBe(true);
    expect(full.coveredDays).toBeGreaterThanOrEqual(29.5);

    const none = replayPermissionDecisions({ source, days: 30, now: NOW - 60 * DAY });
    expect(none).toMatchObject({ coveredDays: 0, windowCovered: false });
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
