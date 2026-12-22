import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  CHANNEL_OUTBOUND_PUBLISH_RETENTION_MS,
  ChannelOutboundPublishHandoffError,
  ChannelOutboundPublishReconciler,
  type ChannelOutboundPublishResult,
  channelOutboundPublishRequestFingerprint,
  getChannelOutboundPublishJob,
  getChannelOutboundPublishOutboxSummary,
  markChannelOutboundPublishJobPublished,
  markChannelOutboundPublishJobSuppressed,
  markChannelOutboundPublishJobSuperseded,
  publishChannelOutboundJobDurably,
  recordChannelOutboundPublishJobFailure,
  prunePublishedChannelOutboundPublishJobs,
  reconcileDueChannelOutboundPublishes,
  saveChannelOutboundPublishJob,
  sqliteChannelOutboundPublishOutboxStore,
} from "./outbound-publish-outbox.js";
import { processChannelOutboundJob, resetUnrecordedFinalRefusalsForTests } from "./outbound-consumer.js";
import {
  getChannelOutboundReceipt,
  sqliteChannelOutboundReceiptStore,
  getChannelOutboundFinalFailure,
  recordChannelOutboundFinalFailure,
} from "./outbound-receipts.js";
import {
  CHANNEL_OUTBOUND_MAX_AGE_MS,
  channelOutboundRequestFingerprint,
  type ChannelOutboundJob,
} from "./outbound-stream.js";
import {
  createFailureNotice,
  publishFailureNotice,
  observeFailureNoticeDelivery,
  trackFailureRecovery,
} from "../runtime/failure-notice.js";
import { formatUserFacingTurnFailure } from "../runtime/public-failure.js";
import { openStateDatabase } from "../db/state-boundary.js";
import { closeRouterDb, getDb, getRaviDbPath } from "../router/router-db.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-channel-publish-outbox-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("channel outbound publish outbox retention", () => {
  it("includes a prior publication even after suppression and without pending jobs", () => {
    const key = "published-before-suppression";
    saveChannelOutboundPublishJob(makeJob(key, "summary"), 100);
    markChannelOutboundPublishJobPublished(key, 101);
    markChannelOutboundPublishJobSuppressed(key, "policy", 102);
    expect(getChannelOutboundPublishOutboxSummary()).toEqual({ pendingCount: 0, lastPublishedAt: 101 });
  });

  it("channels refuses an unprepared publication schema without creating or rebuilding tables", () => {
    const database = getDb();
    const before = database.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
    const version = database.prepare("PRAGMA schema_version").get();
    const argv = process.argv;
    process.argv = [argv[0], argv[1], "channels", "run"];
    try {
      expect(() => getChannelOutboundPublishJob("absent")).toThrow("STATE_SCHEMA_NOT_READY: channel-outbound-publish");
      expect(() => prunePublishedChannelOutboundPublishJobs(100, 100)).toThrow(
        "STATE_SCHEMA_NOT_READY: channel-outbound-publish",
      );
    } finally {
      process.argv = argv;
    }
    expect(database.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(before);
    expect(database.prepare("PRAGMA schema_version").get()).toEqual(version);
  });

  it("upgrades an existing publication table without losing pending or published rows", () => {
    const database = getDb();
    database.exec(`CREATE TABLE channel_outbound_publish_jobs (
      idempotency_key TEXT PRIMARY KEY, request_fingerprint TEXT NOT NULL,
      job_id TEXT NOT NULL, session_name TEXT NOT NULL, channel_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','published')), payload_json TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
      last_error_message TEXT, last_error_at INTEGER, published_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    for (const status of ["pending", "published"] as const) {
      database
        .prepare(`INSERT INTO channel_outbound_publish_jobs
        (idempotency_key,request_fingerprint,job_id,session_name,channel_id,status,payload_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(
          status,
          "legacy-fingerprint",
          status,
          "session",
          "slack",
          status,
          JSON.stringify(makeJob(status, status)),
          100,
          100,
        );
    }
    expect(getChannelOutboundPublishJob("published")).toMatchObject({
      status: "published",
      requestFingerprint: "legacy-fingerprint",
    });
    expect(markChannelOutboundPublishJobSuppressed("pending", "policy", 200)).toMatchObject({
      status: "suppressed",
      suppressionReason: "policy",
      createdAt: 100,
    });
    expect(getChannelOutboundPublishJob("pending")?.publishedAt).toBeUndefined();
  });

  it("keeps policy suppression terminal across publication retries and elapsed cooldown", async () => {
    const key = "runtime:ravi-channels:suppressed:slack:T1:C123:root";
    const job = makeJob(key, "suppressed");
    saveChannelOutboundPublishJob(job, 100);
    const closed = markChannelOutboundPublishJobSuppressed(key, "slack_bot_reply_cooldown", 200);
    expect(closed).toMatchObject({ status: "suppressed", suppressionReason: "slack_bot_reply_cooldown" });
    expect(closed.publishedAt).toBeUndefined();
    expect(markChannelOutboundPublishJobPublished(key, 300)).toEqual(closed);
    expect(recordChannelOutboundPublishJobFailure(key, new Error("late failure"), 400)).toEqual(closed);
    const calls: ChannelOutboundJob[] = [];
    const publisher = async (candidate: ChannelOutboundJob) => {
      calls.push(candidate);
    };
    const retried = await publishChannelOutboundJobDurably(job, { publisher, now: () => 900_000 });
    expect(retried).toMatchObject({
      ok: true,
      disposition: "suppressed",
      publishedNow: false,
      record: { status: "suppressed" },
    });
    expect(await reconcileDueChannelOutboundPublishes({ publisher, now: () => 900_000 })).toMatchObject({
      attempted: 0,
      published: 0,
      failed: 0,
    });
    expect(calls).toHaveLength(0);
  });

  it("prunes suppressed payloads but keeps permanent tombstones through restart and explicit retry", async () => {
    const key = "suppressed-forever";
    const job = makeJob(key, key, { text: "content eligible for removal" });
    saveChannelOutboundPublishJob(job, 100);
    const suppressed = markChannelOutboundPublishJobSuppressed(key, "slack_bot_reply_cooldown", 101);
    if (suppressed.status !== "suppressed") throw new Error("expected terminal suppression");
    const now = 30 * 24 * 60 * 60 * 1_000;
    expect(prunePublishedChannelOutboundPublishJobs(now - CHANNEL_OUTBOUND_PUBLISH_RETENTION_MS, now)).toBe(1);
    expect(
      getDb().prepare("SELECT payload_json FROM channel_outbound_publish_jobs WHERE idempotency_key = ?").get(key),
    ).toBeNull();
    const columns = getDb().prepare("PRAGMA table_info(channel_outbound_publish_suppressions)").all() as Array<{
      name: string;
    }>;
    expect(columns.map(({ name }) => name)).not.toContain("payload_json");
    closeRouterDb();
    expect(getChannelOutboundPublishJob(key)).toEqual(suppressed);
    expect(getChannelOutboundPublishJob(key)).not.toHaveProperty("job");
    const calls: ChannelOutboundJob[] = [];
    const publisher = async (candidate: ChannelOutboundJob) => {
      calls.push(candidate);
    };
    expect(await publishChannelOutboundJobDurably(job, { publisher, now: () => now })).toEqual({
      ok: true,
      disposition: "suppressed",
      record: suppressed,
      publishedNow: false,
    });
    expect(saveChannelOutboundPublishJob(job, now)).toEqual(suppressed);
    expect(() => saveChannelOutboundPublishJob(makeJob(key, key, { text: "changed content" }), now)).toThrow(
      "conflict",
    );
    expect(markChannelOutboundPublishJobPublished(key, now)).toEqual(suppressed);
    expect(recordChannelOutboundPublishJobFailure(key, new Error("late failure"), now)).toEqual(suppressed);
    expect(await reconcileDueChannelOutboundPublishes({ publisher, now: () => now })).toMatchObject({ attempted: 0 });
    expect(calls).toHaveLength(0);
    expect(
      getDb().prepare("SELECT COUNT(*) AS count FROM channel_outbound_publish_jobs WHERE idempotency_key = ?").get(key),
    ).toEqual({ count: 0 });
  });

  it("backfills compact tombstones from already-suppressed rows before pruning their payload", () => {
    const key = "suppressed-before-tombstone-schema";
    saveChannelOutboundPublishJob(makeJob(key, key), 100);
    markChannelOutboundPublishJobSuppressed(key, "policy", 101);
    // Reproduce the preceding schema: terminal rows exist, tombstones do not.
    getDb().exec("DROP TABLE channel_outbound_publish_suppressions");
    closeRouterDb();
    expect(getChannelOutboundPublishJob(key)).toMatchObject({ status: "suppressed", suppressionReason: "policy" });
    expect(prunePublishedChannelOutboundPublishJobs(200, 201)).toBe(1);
    closeRouterDb();
    expect(getChannelOutboundPublishJob(key)).toMatchObject({ status: "suppressed", suppressionReason: "policy" });
  });

  it("rolls back suppression if its permanent tombstone cannot be written", () => {
    const key = "atomic-suppression";
    saveChannelOutboundPublishJob(makeJob(key, key), 100);
    getDb().exec(`CREATE TRIGGER reject_tombstone BEFORE INSERT ON channel_outbound_publish_suppressions
      BEGIN SELECT RAISE(ABORT, 'injected tombstone failure'); END`);
    expect(() => markChannelOutboundPublishJobSuppressed(key, "policy", 101)).toThrow("injected tombstone failure");
    expect(getChannelOutboundPublishJob(key)?.status).toBe("pending");
    getDb().exec("DROP TRIGGER reject_tombstone");
    expect(markChannelOutboundPublishJobSuppressed(key, "policy", 102).status).toBe("suppressed");
  });

  it("returns terminal suppression when it races an in-flight publisher success or failure", async () => {
    for (const fail of [false, true]) {
      const key = `publisher-race-${fail}`;
      const job = makeJob(key, key);
      const result = await publishChannelOutboundJobDurably(job, {
        now: () => 100,
        publisher: async () => {
          markChannelOutboundPublishJobSuppressed(key, "policy", 101);
          if (fail) throw new Error("late transport failure");
        },
      });
      expect(result).toMatchObject({
        ok: true,
        disposition: "suppressed",
        publishedNow: false,
        record: { status: "suppressed" },
      });
    }
  });

  it("removes expired published jobs while preserving old pending jobs", () => {
    const now = Date.UTC(2026, 6, 22);
    const expired = now - CHANNEL_OUTBOUND_PUBLISH_RETENTION_MS - 1;
    const pendingKey = "runtime:ravi-channels:pending-old:slack:T1:C123:root";
    const publishedKey = "runtime:ravi-channels:published-old:slack:T1:C123:root";

    saveChannelOutboundPublishJob(makeJob(pendingKey, "pending-old"), expired);
    saveChannelOutboundPublishJob(makeJob(publishedKey, "published-old"), expired);
    markChannelOutboundPublishJobPublished(publishedKey, expired);

    expect(prunePublishedChannelOutboundPublishJobs(now - CHANNEL_OUTBOUND_PUBLISH_RETENTION_MS, now)).toBe(1);

    expect(getChannelOutboundPublishJob(publishedKey)).toBeNull();
    expect(getChannelOutboundPublishJob(pendingKey)).toMatchObject({
      idempotencyKey: pendingKey,
      status: "pending",
      createdAt: expired,
    });
  });

  it("preserves published jobs inside the retention window", () => {
    const now = Date.UTC(2026, 6, 22);
    const recent = now - CHANNEL_OUTBOUND_PUBLISH_RETENTION_MS + 1;
    const recentKey = "runtime:ravi-channels:published-recent:slack:T1:C123:root";

    saveChannelOutboundPublishJob(makeJob(recentKey, "published-recent"), recent);
    markChannelOutboundPublishJobPublished(recentKey, recent);

    expect(prunePublishedChannelOutboundPublishJobs(now - CHANNEL_OUTBOUND_PUBLISH_RETENTION_MS, now)).toBe(0);
    expect(getChannelOutboundPublishJob(recentKey)).toMatchObject({
      idempotencyKey: recentKey,
      status: "published",
      publishedAt: recent,
    });
  });
});

describe("channel outbound durable handoff recovery", () => {
  it("distinguishes completed missing saves with a typed SQLite code from arbitrary errors", async () => {
    const cases = [
      {
        name: "busy",
        error: Object.assign(new Error("controlled pre-save refusal"), { code: "SQLITE_BUSY" }),
        disposition: "finished_pre_save_missing",
        code: "SQLITE_BUSY",
      },
      {
        name: "locked",
        error: Object.assign(new Error("controlled pre-save refusal"), { code: "SQLITE_LOCKED" }),
        disposition: "finished_pre_save_missing",
        code: "SQLITE_LOCKED",
      },
      {
        name: "message-only",
        error: new Error("SQLITE_BUSY: database is locked and unavailable"),
        disposition: "unknown",
        code: "OUTBOX_SAVE_FAILED",
      },
      {
        name: "unrecognized-code",
        error: Object.assign(new Error("controlled pre-save refusal"), { code: "SQLITE_BUSY_CUSTOM" }),
        disposition: "unknown",
        code: "OUTBOX_SAVE_FAILED",
      },
    ] as const;
    for (const scenario of cases) {
      const job = makeJob(`pre-save-${scenario.name}`, `pre-save-${scenario.name}`);
      let saves = 0;
      let readbacks = 0;
      let publications = 0;
      const error = await capturePublishHandoffFailure(
        publishChannelOutboundJobDurably(job, {
          store: {
            ...sqliteChannelOutboundPublishOutboxStore,
            save() {
              saves++;
              throw scenario.error;
            },
            get(key) {
              readbacks++;
              return getChannelOutboundPublishJob(key);
            },
          },
          publisher: async () => {
            publications++;
          },
          now: () => 100,
        }),
      );
      expect<unknown>(error.evidence).toEqual({
        disposition: scenario.disposition,
        code: scenario.code,
        idempotencyKey: job.request.idempotencyKey,
        requestFingerprint: channelOutboundPublishRequestFingerprint(job),
        operationFinished: true,
      });
      expect(saves).toBe(1);
      expect(readbacks).toBe(1);
      expect(publications).toBe(0);
      expect(getChannelOutboundPublishJob(job.request.idempotencyKey)).toBeNull();
    }
  });

  it("does not infer absence when readback fails after a typed pre-save refusal", async () => {
    const job = makeJob("readback-unknown", "readback-unknown");
    let saves = 0;
    let readbacks = 0;
    let publications = 0;
    const error = await capturePublishHandoffFailure(
      publishChannelOutboundJobDurably(job, {
        store: {
          ...sqliteChannelOutboundPublishOutboxStore,
          save() {
            saves++;
            throw Object.assign(new Error("controlled save refusal"), { code: "SQLITE_BUSY" });
          },
          get() {
            readbacks++;
            throw new Error("controlled unavailable readback");
          },
        },
        publisher: async () => {
          publications++;
        },
        now: () => 100,
      }),
    );
    expect(error.evidence).toMatchObject({
      disposition: "unknown",
      code: "OUTBOX_READBACK_FAILED",
      operationFinished: true,
      requestFingerprint: channelOutboundPublishRequestFingerprint(job),
    });
    expect(saves).toBe(1);
    expect(readbacks).toBe(1);
    expect(publications).toBe(0);
  });

  it("confirms a save that committed then threw without publishing the matching pending job again", async () => {
    const job = makeJob("saved-before-throw", "saved-before-throw");
    let saves = 0;
    let readbacks = 0;
    let publications = 0;
    const saveError = Object.assign(new Error("controlled exception after durable save"), { code: "SQLITE_BUSY" });
    const result = await publishChannelOutboundJobDurably(job, {
      store: {
        ...sqliteChannelOutboundPublishOutboxStore,
        save(candidate, at) {
          saves++;
          saveChannelOutboundPublishJob(candidate, at);
          throw saveError;
        },
        get(key) {
          readbacks++;
          return getChannelOutboundPublishJob(key);
        },
      },
      publisher: async () => {
        publications++;
      },
      now: () => 100,
    });
    expect(result).toMatchObject({
      ok: false,
      disposition: "deferred",
      error: saveError,
      record: {
        status: "pending",
        requestFingerprint: channelOutboundPublishRequestFingerprint(job),
        attemptCount: 0,
      },
      nextAttemptAt: 0,
    });
    expect(saves).toBe(1);
    expect(readbacks).toBe(1);
    expect(publications).toBe(0);
    expect(getChannelOutboundPublishJob(job.request.idempotencyKey)).toEqual(result.record);
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM channel_outbound_publish_jobs").get()).toEqual({ count: 1 });
  });

  it("returns immutable conflict evidence with the actual attempted fingerprint and keeps the original request", async () => {
    const original = makeJob("immutable-request", "immutable-request", { text: "first bytes" });
    const changed = makeJob("immutable-request", "immutable-request", { text: "changed bytes", chatId: "C999" });
    const saved = saveChannelOutboundPublishJob(original, 100);
    let publications = 0;
    const error = await capturePublishHandoffFailure(
      publishChannelOutboundJobDurably(changed, {
        publisher: async () => {
          publications++;
        },
        now: () => 200,
      }),
    );
    expect(error.evidence).toEqual({
      disposition: "conflict",
      code: "REQUEST_FINGERPRINT_CONFLICT",
      idempotencyKey: changed.request.idempotencyKey,
      requestFingerprint: channelOutboundPublishRequestFingerprint(changed),
      operationFinished: true,
    });
    expect(error.evidence.requestFingerprint).not.toBe(saved.requestFingerprint);
    expect(Object.isFrozen(error.evidence)).toBe(true);
    expect(publications).toBe(0);
    expect(getChannelOutboundPublishJob(original.request.idempotencyKey)).toEqual(saved);
  });

  it("leaves a committed-then-thrown save unknown when the matching row cannot be read back", async () => {
    const job = makeJob("saved-but-unreadable", "saved-but-unreadable");
    let saves = 0;
    let publications = 0;
    const error = await capturePublishHandoffFailure(
      publishChannelOutboundJobDurably(job, {
        store: {
          ...sqliteChannelOutboundPublishOutboxStore,
          save(candidate, at) {
            saves++;
            saveChannelOutboundPublishJob(candidate, at);
            throw Object.assign(new Error("controlled exception after commit"), { code: "SQLITE_BUSY" });
          },
          get() {
            throw new Error("controlled unavailable readback");
          },
        },
        publisher: async () => {
          publications++;
        },
        now: () => 100,
      }),
    );
    expect(error.evidence).toMatchObject({ disposition: "unknown", code: "OUTBOX_READBACK_FAILED" });
    expect(saves).toBe(1);
    expect(publications).toBe(0);
    expect(getChannelOutboundPublishJob(job.request.idempotencyKey)).toMatchObject({
      status: "pending",
      requestFingerprint: channelOutboundPublishRequestFingerprint(job),
    });
  });

  it("uses request equality when equivalent job wrappers have different timestamps", () => {
    const first = makeJob("same-request-new-time", "same-request-new-time");
    const later = { ...structuredClone(first), createdAt: first.createdAt + 100, updatedAt: first.updatedAt + 500 };
    expect(later).not.toEqual(first);
    expect(later.request).toEqual(first.request);
    expect(channelOutboundPublishRequestFingerprint(later)).toBe(channelOutboundPublishRequestFingerprint(first));
    const saved = saveChannelOutboundPublishJob(first, 100);
    expect(saveChannelOutboundPublishJob(later, 500)).toEqual(saved);
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM channel_outbound_publish_jobs").get()).toEqual({ count: 1 });
  });

  it("retains saved proof if publisher or marking fails and both failure bookkeeping and readback throw", async () => {
    for (const failurePhase of ["publisher", "markPublished"] as const) {
      const job = makeJob(`post-save-${failurePhase}`, `post-save-${failurePhase}`);
      let publications = 0;
      let marks = 0;
      let failures = 0;
      let readbacks = 0;
      const result = await publishChannelOutboundJobDurably(job, {
        store: {
          ...sqliteChannelOutboundPublishOutboxStore,
          markPublished() {
            marks++;
            throw new Error("controlled marking refusal");
          },
          recordFailure() {
            failures++;
            throw new Error("controlled failure-bookkeeping refusal");
          },
          get() {
            readbacks++;
            throw new Error("controlled unavailable readback");
          },
        },
        publisher: async () => {
          publications++;
          if (failurePhase === "publisher") throw new Error("controlled publisher refusal");
        },
        now: () => 100,
      });
      expect(result).toMatchObject({
        ok: false,
        disposition: "deferred",
        bookkeepingUncertain: true,
        nextAttemptAt: 0,
        record: {
          status: "pending",
          requestFingerprint: channelOutboundPublishRequestFingerprint(job),
          attemptCount: 0,
        },
      });
      expect(result).not.toHaveProperty("publishedNow");
      expect(result.record).not.toHaveProperty("publishedAt");
      expect(publications).toBe(1);
      expect(marks).toBe(failurePhase === "publisher" ? 0 : 1);
      expect(failures).toBe(1);
      expect(readbacks).toBe(1);
      expect(getChannelOutboundPublishJob(job.request.idempotencyKey)).toEqual(result.record);
    }
  });

  it("reports a confirmed published readback after markPublished committed then threw", async () => {
    const job = makeJob("published-before-throw", "published-before-throw");
    let publications = 0;
    const result = await publishChannelOutboundJobDurably(job, {
      store: {
        ...sqliteChannelOutboundPublishOutboxStore,
        markPublished(key, at) {
          markChannelOutboundPublishJobPublished(key, at);
          throw new Error("controlled exception after publication marking");
        },
        recordFailure() {
          throw new Error("controlled failure-bookkeeping refusal");
        },
      },
      publisher: async () => {
        publications++;
      },
      now: () => 100,
    });
    expect(result).toMatchObject({
      ok: true,
      disposition: "published",
      publishedNow: false,
      record: { status: "published", publishedAt: 100 },
    });
    expect(publications).toBe(1);
    expect(getChannelOutboundPublishJob(job.request.idempotencyKey)).toEqual(result.record);
  });

  it("reads terminal suppression even when post-publication bookkeeping fails", async () => {
    const job = makeJob("suppressed-during-publish", "suppressed-during-publish");
    let publications = 0;
    const result = await publishChannelOutboundJobDurably(job, {
      store: {
        ...sqliteChannelOutboundPublishOutboxStore,
        markPublished() {
          throw new Error("controlled marking refusal");
        },
        recordFailure() {
          throw new Error("controlled failure-bookkeeping refusal");
        },
      },
      publisher: async () => {
        publications++;
        markChannelOutboundPublishJobSuppressed(job.request.idempotencyKey, "outbound_policy", 101);
      },
      now: () => 100,
    });
    expect(result).toMatchObject({
      ok: true,
      disposition: "suppressed",
      publishedNow: false,
      record: { status: "suppressed", suppressionReason: "outbound_policy" },
    });
    expect(publications).toBe(1);
    expect(getChannelOutboundPublishJob(job.request.idempotencyKey)).toEqual(result.record);
  });

  it("confirms a compact suppression tombstone after save throws without restoring payload or publishing", async () => {
    const job = makeJob("readback-tombstone", "readback-tombstone");
    saveChannelOutboundPublishJob(job, 100);
    const tombstone = markChannelOutboundPublishJobSuppressed(job.request.idempotencyKey, "outbound_policy", 101);
    expect(prunePublishedChannelOutboundPublishJobs(200, 201)).toBe(1);
    closeRouterDb();
    let saves = 0;
    let publications = 0;
    const result = await publishChannelOutboundJobDurably(job, {
      store: {
        ...sqliteChannelOutboundPublishOutboxStore,
        save() {
          saves++;
          throw Object.assign(new Error("controlled save refusal"), { code: "SQLITE_LOCKED" });
        },
      },
      publisher: async () => {
        publications++;
      },
      now: () => 300,
    });
    if (tombstone.status !== "suppressed") throw new Error("Expected suppression tombstone");
    expect(result).toEqual({ ok: true, disposition: "suppressed", record: tombstone, publishedNow: false });
    expect(result.record).not.toHaveProperty("job");
    expect(saves).toBe(1);
    expect(publications).toBe(0);
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM channel_outbound_publish_jobs").get()).toEqual({ count: 0 });
    expect(getChannelOutboundPublishJob(job.request.idempotencyKey)).toEqual(tombstone);
  });

  it("does not reopen a coalesced publication when its exact request is presented again", async () => {
    const job = makeJob("coalesced-terminal", "coalesced-terminal");
    saveChannelOutboundPublishJob(makeJob("kept-publication", "kept-publication"), 99);
    saveChannelOutboundPublishJob(job, 100);
    const terminal = markChannelOutboundPublishJobSuperseded(job.request.idempotencyKey, "kept-publication", 101);
    let publications = 0;
    const result = await publishChannelOutboundJobDurably(job, {
      publisher: async () => {
        publications++;
      },
      now: () => 200,
    });
    if (terminal.status !== "published") throw new Error("Expected completed publication");
    expect(result).toEqual({ ok: true, disposition: "published", record: terminal, publishedNow: false });
    expect(result.record.supersededBy).toBe("kept-publication");
    expect(publications).toBe(0);
    expect(getChannelOutboundPublishJob(job.request.idempotencyKey)).toEqual(terminal);
  });
});

/** Captures the typed refusal while rejecting accidental fulfilled handoffs. */
async function capturePublishHandoffFailure(
  publication: Promise<ChannelOutboundPublishResult>,
): Promise<ChannelOutboundPublishHandoffError> {
  try {
    await publication;
  } catch (error) {
    expect(error).toBeInstanceOf(ChannelOutboundPublishHandoffError);
    if (error instanceof ChannelOutboundPublishHandoffError) return error;
    throw error;
  }
  throw new Error("Expected a typed channel outbound handoff refusal");
}

function makeJob(
  idempotencyKey: string,
  emitId: string,
  options: { text?: string; chatId?: string; threadId?: string; accountId?: string } = {},
): ChannelOutboundJob {
  const accountId = options.accountId ?? "T1";
  return {
    jobId: `runtime:ravi-channels:${emitId}`,
    status: "queued",
    attemptCount: 0,
    createdAt: 1782920000000,
    updatedAt: 1782920000000,
    request: {
      requestId: `runtime:ravi-channels:${emitId}`,
      channelId: "slack",
      instanceId: "slack-main",
      accountId,
      targetChatId: options.chatId ?? "C123",
      ...(options.threadId ? { targetThreadId: options.threadId } : {}),
      origin: {
        sessionName: "ravi-channels",
        emitId,
      },
      content: {
        type: "text",
        text: options.text ?? "hello Slack",
      },
      idempotencyKey,
      target: {
        channel: "slack",
        accountId,
        instanceId: "slack-main",
        chatId: options.chatId ?? "C123",
        ...(options.threadId ? { threadId: options.threadId } : {}),
      },
    },
  };
}

describe("channel outbound publish outbox coalescing", () => {
  it("pins only the matching live notice atomically with the first text save", () => {
    const db = getDb();
    getChannelOutboundPublishJob("initialize");
    db.exec(`
      INSERT INTO runtime_failure_notices(scope,state,emit_id,delivered,expires_at) VALUES
        ('one','wait','pending',0,2000),('two','wait','other',0,2000),
        ('three','wait','done',1,2000),('four','wait','expired',0,1000);
      CREATE TEMP TRIGGER refuse_notice BEFORE UPDATE ON runtime_failure_notices
        BEGIN SELECT RAISE(ABORT,'simulated notice failure'); END;
    `);
    const media = makeJob("media", "pending");
    saveChannelOutboundPublishJob(
      {
        ...media,
        request: {
          ...media.request,
          content: {
            type: "media",
            media: {
              kind: "document",
              filename: "sample.txt",
              stagedRef: "sample.txt",
              size: 1,
              sha256: "0".repeat(64),
            },
          },
        },
      },
      1000,
    );
    expect(db.query("SELECT expires_at FROM runtime_failure_notices WHERE emit_id='pending'").get()).toEqual({
      expires_at: 2000,
    });
    const job = makeJob("key", "pending");
    expect(() => saveChannelOutboundPublishJob(job, 1000)).toThrow("simulated notice failure");
    expect(getChannelOutboundPublishJob("key")).toBeNull();
    db.exec("DROP TRIGGER refuse_notice");
    saveChannelOutboundPublishJob(job, 1000);
    saveChannelOutboundPublishJob(job, 1500);
    db.run("INSERT INTO runtime_failure_notices(scope,state,emit_id,expires_at) VALUES ('long','wait','long',?)", [
      2000 + CHANNEL_OUTBOUND_MAX_AGE_MS,
    ]);
    for (const id of ["done", "expired", "long"]) saveChannelOutboundPublishJob(makeJob(id, id), 1000);
    expect(db.query("SELECT emit_id,expires_at FROM runtime_failure_notices ORDER BY emit_id").all()).toEqual([
      { emit_id: "done", expires_at: 2000 },
      { emit_id: "expired", expires_at: 1000 },
      { emit_id: "long", expires_at: 2000 + CHANNEL_OUTBOUND_MAX_AGE_MS },
      { emit_id: "other", expires_at: 2000 },
      { emit_id: "pending", expires_at: 1000 + CHANNEL_OUTBOUND_MAX_AGE_MS },
    ]);
  });

  // The chat line a transport failure maps to (public-failure.ts), as it is delivered.
  const unavailableText = formatUserFacingTurnFailure("Connection error.");

  it("rejects stale or self supersession and leaves delivered and expired links alone", () => {
    const db = getDb();
    for (const id of ["x", "y", "z"]) saveChannelOutboundPublishJob(makeJob(id, id, { text: unavailableText }), 1000);
    db.exec(`
      INSERT INTO runtime_failure_notices(scope,state,emit_id,delivered,expires_at,coalesced_into) VALUES
        ('one','wait','x',0,5000,NULL), ('two','wait','z',0,5000,NULL),
        ('three','wait','done',1,5000,'z'), ('four','wait','expired',0,1100,'z');
    `);
    const before = getChannelOutboundPublishJob("y");
    if (!before) throw new Error("Missing self-supersession fixture");
    expect(markChannelOutboundPublishJobSuperseded("y", "y", 1100)).toEqual(before);
    expect(getChannelOutboundPublishJob("y")?.status).toBe("pending");
    markChannelOutboundPublishJobPublished("x", 1100);
    markChannelOutboundPublishJobSuperseded("x", "y", 1100);
    expect(markChannelOutboundPublishJobSuperseded("z", "y", 1100).supersededBy).toBe("y");
    expect(db.query("SELECT emit_id,coalesced_into FROM runtime_failure_notices ORDER BY emit_id").all()).toEqual([
      { emit_id: "done", coalesced_into: "z" },
      { emit_id: "expired", coalesced_into: "z" },
      { emit_id: "x", coalesced_into: null },
      { emit_id: "z", coalesced_into: "y" },
    ]);
  });

  for (const limit of [1, 2]) {
    for (const stale of ["representative", "copy"] as const) {
      it(`refuses a stale ${stale} inside supersession after selection (limit ${limit})`, async () => {
        const db = getDb();
        for (const id of ["first", "next"]) {
          saveChannelOutboundPublishJob(makeJob(id, id, { text: unavailableText }), id === "first" ? 1000 : 1001);
        }
        db.exec(
          "INSERT INTO runtime_failure_notices(scope,state,emit_id,expires_at) VALUES ('new','wait','next',5000)",
        );
        const sent: string[] = [];
        let attempts = 0;
        const result = await reconcileDueChannelOutboundPublishes({
          store: {
            ...sqliteChannelOutboundPublishOutboxStore,
            supersede(key, kept, at) {
              attempts++;
              recordChannelOutboundFinalFailure({
                idempotencyKey: stale === "representative" ? kept : key,
                error: "refused",
                failedAt: at,
              });
              return markChannelOutboundPublishJobSuperseded(key, kept, at);
            },
          },
          now: () => 1100,
          limit,
          publisher: async (job) => {
            sent.push(job.request.idempotencyKey);
          },
          emitEvent: async () => {},
        });
        expect(attempts).toBeGreaterThan(0);
        expect(result.coalesced).toBe(0);
        expect(sent).toEqual(["first"]);
        expect(getChannelOutboundPublishJob("next")?.status).toBe("pending");
        expect(
          db.query("SELECT coalesced_into,expires_at FROM runtime_failure_notices WHERE emit_id='next'").get(),
        ).toEqual({ coalesced_into: null, expires_at: 5000 });
        const nextTick = await reconcileDueChannelOutboundPublishes({
          now: () => 1200,
          limit,
          publisher: async (job) => {
            sent.push(job.request.idempotencyKey);
          },
          emitEvent: async () => {},
        });
        expect(nextTick.coalesced).toBe(0);
        // Publication replay is independent. A known refusal still prevents another provider send.
        expect(sent).toEqual(["first", "next"]);
        expect(getChannelOutboundPublishJob("next")?.supersededBy).toBeUndefined();
      });
    }
  }

  for (const writer of ["separate connection", "receipt store", "active claim"] as const) {
    it(`rechecks an ineligible due candidate after the backlog scan (${writer})`, async () => {
      const release = writer !== "active claim";
      const outbox = sqliteChannelOutboundPublishOutboxStore;
      const receipts = sqliteChannelOutboundReceiptStore;
      const copy = makeJob("copy", "copy", { text: unavailableText });
      const kept = makeJob("kept", "kept", { text: unavailableText });
      saveChannelOutboundPublishJob(copy, 1000);
      saveChannelOutboundPublishJob(kept, 1001);
      const claim = {
        idempotencyKey: "copy",
        requestFingerprint: channelOutboundRequestFingerprint(copy),
        owner: "other-runner",
      };
      const acquired = receipts.claim({
        ...claim,
        jobId: copy.jobId,
        requestId: copy.request.requestId,
        sessionName: copy.request.origin.sessionName,
        provider: "slack",
        now: 1050,
        leaseMs: 5000,
      });
      expect(acquired.status).toBe("acquired");
      expect(outbox.canCoalesce(copy)).toBe(false);

      const queued: ChannelOutboundJob[] = [];
      const calls: string[] = [];
      let scans = 0;
      const result = await reconcileDueChannelOutboundPublishes({
        store: {
          ...outbox,
          listPendingNoticeCandidates(scope) {
            // Interleave the release after due selection and before reading the backlog.
            scans++;
            if (writer === "separate connection") {
              // Commit the same conditional write as releaseClaim from another SQLite connection.
              const other = openStateDatabase(getRaviDbPath());
              try {
                const update = other
                  .prepare(
                    `UPDATE channel_outbound_receipts
                     SET claim_expires_at = 1100, last_error_phase = 'send', last_error_message = 'retry',
                         last_error_at = 1100, updated_at = 1100
                     WHERE idempotency_key = ? AND request_fingerprint = ?
                       AND state = 'claimed' AND claim_owner = ?`,
                  )
                  .run(claim.idempotencyKey, claim.requestFingerprint, claim.owner);
                expect(update.changes).toBe(1);
              } finally {
                other.close();
              }
            } else if (writer === "receipt store") {
              receipts.releaseClaim({ ...claim, error: "retry", releasedAt: 1100 });
            }
            expect(outbox.canCoalesce(copy)).toBe(release);
            return outbox.listPendingNoticeCandidates(scope);
          },
        },
        limit: 2,
        now: () => 1100,
        publisher: async (job) => {
          queued.push(job);
        },
        emitEvent: async () => {},
      });
      expect(scans).toBe(1);
      expect(outbox.get("copy")?.supersededBy).toBe(release ? "kept" : undefined);
      const consume = (job: ChannelOutboundJob) =>
        processChannelOutboundJob(job, {
          now: () => 1200,
          deliveries: [
            {
              channelId: "slack",
              supports: () => true,
              deliverText: async ({ emitId = "missing" }) => {
                calls.push(emitId);
                return { provider: "slack", messageId: "msg-" + emitId, platformMessageId: "ts-" + emitId };
              },
            },
          ],
          knowledgeGuard: () => null,
          persistDeliveredMessage: () => ({}),
          recordDeliveryTrace: () => null,
          flushNats: async () => {},
          emitEvent: async () => {},
        });
      const statuses: string[] = [];
      for (const job of queued) statuses.push((await consume(job)).disposition);
      expect(calls).toEqual(["kept"]);
      expect(statuses).toEqual(release ? ["ack"] : ["nak", "ack"]);
      expect(queued.map((job) => job.request.idempotencyKey)).toEqual(release ? ["kept"] : ["copy", "kept"]);
      expect(result).toEqual({ attempted: 2, published: release ? 1 : 2, coalesced: release ? 1 : 0, failed: 0 });
      expect((await consume(kept)).disposition).toBe("ack");
      expect(calls).toEqual(["kept"]);
    });
  }

  for (const batch of ["due", "backlog"] as const) {
    for (const prior of ["refused", "complete", "transient", "repair-deliver", "repair-refuse"] as const) {
      const repair = prior === "repair-deliver" || prior === "repair-refuse";
      const refuseB = prior === "complete" || prior === "repair-refuse";
      it(`receipt before coalescing: ${prior} A with B in ${batch} after SQLite reopen`, async () => {
        const source = { channel: "slack", accountId: "T1", instanceId: "slack-main", chatId: "C123" };
        const notice = (id: string) => createFailureNotice(source, id, "Connection error.");
        const start = Date.now();
        const clock = spyOn(Date, "now").mockReturnValue(start);
        const calls: string[] = [];
        const delivered: string[] = [];
        const events: string[] = [];
        const eligibilityAtDelivery: boolean[] = [];
        const accepted: ChannelOutboundJob[] = [];
        const consume = (job: ChannelOutboundJob) =>
          processChannelOutboundJob(job, {
            deliveries: [
              {
                channelId: "slack",
                supports: () => true,
                deliverText: async ({ emitId = "missing" }) => {
                  calls.push(emitId);
                  if ((emitId === "A" && (prior === "refused" || repair)) || (emitId === "B" && refuseB))
                    throw new Error("Slack chat.postMessage failed: account_inactive");
                  if (emitId === "A" && prior === "transient" && calls.length === 1)
                    throw new Error("slack unavailable");
                  delivered.push(emitId);
                  return { provider: "slack", messageId: "msg-" + emitId, platformMessageId: "ts-" + emitId };
                },
              },
            ],
            knowledgeGuard: () => null,
            recordDeliveryTrace: () => null,
            persistDeliveredMessage: () => ({}),
            flushNats: async () => {},
            emitEvent: async (topic, data) => {
              if (topic.endsWith(".delivery")) {
                const receipt = data as Record<string, unknown>;
                events.push(String(receipt.emitId));
                if (receipt.status === "delivered")
                  eligibilityAtDelivery.push(sqliteChannelOutboundPublishOutboxStore.canCoalesce(job));
                observeFailureNoticeDelivery(receipt);
              }
            },
          });
        const send = async (id: string) => {
          const result = await publishChannelOutboundJobDurably(makeJob(id, id, { text: unavailableText }), {
            store: {
              ...sqliteChannelOutboundPublishOutboxStore,
              markPublished() {
                throw new Error("lost publication update");
              },
            },
            publisher: async (job) => {
              if (id === "B") throw new Error("offline before acceptance");
              accepted.push(job);
            },
          });
          expect(result.disposition).toBe("deferred");
        };
        try {
          expect(await publishFailureNotice(notice("A"), send, "A")).toBe(true);
          expect(accepted).toHaveLength(1);
          const original = accepted.shift()!;
          if (repair) {
            // Fail only the final insert, after the UPDATE. Both must roll back.
            getDb().exec(`CREATE TEMP TRIGGER reject_a BEFORE INSERT ON channel_outbound_final_failures
              WHEN NEW.idempotency_key = 'A' BEGIN SELECT RAISE(ABORT, 'refusal write failed'); END`);
          }
          const first = await consume(original);
          if (repair) {
            getDb().exec("DROP TRIGGER reject_a");
            expect(first).toMatchObject({ disposition: "nak", status: "failed", retryable: false });
            expect(getChannelOutboundReceipt("A")?.lastErrorPhase).toBeUndefined();
          }
          expect(first.retryable).toBe(prior === "transient");
          expect(events).toEqual(["A"]);
          expect(getChannelOutboundReceipt("A")?.state).toBe(prior === "complete" ? "complete" : "claimed");
          expect(Boolean(getChannelOutboundFinalFailure("A"))).toBe(prior === "refused");
          const reservation = (key: string) =>
            getDb()
              .query("SELECT delivered,coalesced_into,expires_at FROM runtime_failure_notices WHERE emit_id=?")
              .get(key);
          if (prior === "refused" || repair) expect(reservation("A")).toBeNull();
          else expect(reservation("A")).toMatchObject({ delivered: Number(prior === "complete") });
          clock.mockReturnValue(start + 100);
          expect(await publishFailureNotice(notice("B"), send, "B")).toBe(true);
          closeRouterDb();
          const a = getChannelOutboundPublishJob("A")!;
          const b = getChannelOutboundPublishJob("B")!;
          expect([a.status, b.status]).toEqual(["pending", "pending"]);
          expect(a.nextAttemptAt).toBeLessThan(b.nextAttemptAt);
          const before = reservation("B");
          const tick = async (now: number) => {
            clock.mockReturnValue(now);
            return reconcileDueChannelOutboundPublishes({
              now: () => now,
              publisher: async (job) => {
                accepted.push(job);
              },
              emitEvent: async () => {},
            });
          };
          const result = await tick(batch === "due" ? b.nextAttemptAt : a.nextAttemptAt);
          if (prior === "transient") {
            expect(result.coalesced).toBe(1);
            expect(reservation("B")).toMatchObject({ coalesced_into: "A" });
            expect(accepted.map((j) => j.request.origin.emitId)).toEqual(["A"]);
            await consume(accepted.shift()!);
            expect(reservation("B")).toMatchObject({ delivered: 1 });
            expect(delivered).toEqual(["A"]);
          } else {
            // Same consumer process, after reconciliation and before processing the accepted replays.
            if (repair) expect(getChannelOutboundFinalFailure("A")).toBeNull();
            expect((await consume(original)).disposition).toBe("ack");
            if (repair) expect(getChannelOutboundFinalFailure("A")?.error).toContain("account_inactive");
            expect(events).toEqual(["A"]);
            expect(calls).toEqual(["A"]);
            expect(result.coalesced).toBe(0);
            expect(reservation("B")).toEqual(before);
            if (batch === "backlog") {
              expect(getChannelOutboundPublishJob("B")?.status).toBe("pending");
              await tick(b.nextAttemptAt);
            }
            expect(accepted.filter((j) => j.request.origin.emitId === "B")).toHaveLength(1);
            for (const job of accepted.splice(0)) await consume(job);
            expect(calls).toEqual(["A", "B"]);
            expect(events).toEqual(["A", "B"]);
            expect(delivered).toEqual(prior === "repair-refuse" ? [] : [refuseB ? "A" : "B"]);
            if (refuseB) {
              expect(reservation("B")).toBeNull();
              expect(await publishFailureNotice(notice("B"), async () => {}, "B-new")).toBe(true);
            } else expect(reservation("B")).toMatchObject({ delivered: 1 });
          }
          expect(eligibilityAtDelivery).toEqual(prior === "repair-refuse" ? [] : [false]);
          await tick(b.nextAttemptAt + 60000);
          expect(accepted).toHaveLength(0);
        } finally {
          if (repair) resetUnrecordedFinalRefusalsForTests();
          clock.mockRestore();
        }
      });
    }
  }

  it("requires a released retryable send on the current claim even after the lease expires", () => {
    const store = sqliteChannelOutboundReceiptStore;
    const canGroup = sqliteChannelOutboundPublishOutboxStore.canCoalesce;
    const job = makeJob("claim", "notice", { text: unavailableText });
    const claim = { idempotencyKey: "claim", requestFingerprint: "fingerprint", owner: "first" };
    const input = {
      ...claim,
      jobId: job.jobId,
      requestId: job.request.requestId,
      sessionName: job.request.origin.sessionName,
      provider: "slack",
      now: 1000,
      leaseMs: 100,
    };
    expect(canGroup(job)).toBe(true);
    expect(store.claim(input).status).toBe("acquired");
    expect(canGroup(job)).toBe(false);
    store.releaseClaim({ ...claim, error: "transient", releasedAt: 1050 });
    expect(canGroup(job)).toBe(true);
    expect(store.claim({ ...input, owner: "second", now: 1051 }).status).toBe("acquired");
    expect(canGroup(job)).toBe(false);
    store.recordError("claim", "adapter_lookup", "unavailable", 1151);
    expect(canGroup(job)).toBe(false);
    store.recordError("claim", "send", "diagnostic without release", 1152);
    expect(canGroup(job)).toBe(false);
    getDb().exec(
      "UPDATE channel_outbound_receipts SET claim_expires_at=NULL,last_error_at=NULL WHERE idempotency_key='claim'",
    );
    expect(canGroup(job)).toBe(false);
  });

  it("releases an already linked group on refusal even when the consumer repairs its record later", async () => {
    const db = getDb();
    const job = makeJob("original", "original", { text: unavailableText });
    const copy = makeJob("copy", "copy", { text: unavailableText });
    for (const entry of [job, copy]) {
      const id = entry.request.idempotencyKey;
      db.run("INSERT INTO runtime_failure_notices(scope,state,emit_id,expires_at) VALUES (?,'wait',?,?)", [
        id,
        id,
        Date.now() + 300_000,
      ]);
      saveChannelOutboundPublishJob(entry);
    }
    expect(markChannelOutboundPublishJobSuperseded("copy", "original").supersededBy).toBe("original");
    db.exec(`CREATE TEMP TRIGGER reject_original BEFORE INSERT ON channel_outbound_final_failures
      WHEN NEW.idempotency_key = 'original' BEGIN SELECT RAISE(ABORT, 'refusal write failed'); END`);
    let attempts = 0;
    let events = 0;
    const consume = () =>
      processChannelOutboundJob(job, {
        deliveries: [
          {
            channelId: "slack",
            supports: () => true,
            deliverText: async () => {
              attempts++;
              throw new Error("Slack chat.postMessage failed: account_inactive");
            },
          },
        ],
        knowledgeGuard: () => null,
        recordDeliveryTrace: () => null,
        flushNats: async () => {},
        emitEvent: async (topic, data) => {
          if (!topic.endsWith(".delivery")) return;
          events++;
          observeFailureNoticeDelivery(data as Record<string, unknown>);
        },
      });
    try {
      expect(await consume()).toMatchObject({ disposition: "nak", retryable: false });
      expect(getChannelOutboundFinalFailure("original")).toBeNull();
      expect(db.query("SELECT emit_id FROM runtime_failure_notices").all()).toEqual([]);
      db.exec("DROP TRIGGER reject_original");
      expect(await consume()).toMatchObject({ disposition: "ack", status: "failed" });
      expect(getChannelOutboundFinalFailure("original")?.error).toContain("account_inactive");
      expect([attempts, events]).toEqual([1, 1]);
    } finally {
      resetUnrecordedFinalRefusalsForTests();
    }
  });

  for (const outcome of ["delivered", "failed", "dropped"] as const) {
    it(`settles both due and backlog reservations on the retained notice's ${outcome} receipt`, async () => {
      const now = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(now);
      const source = { channel: "slack", accountId: "T1", instanceId: "slack-main", chatId: "C123" };
      const providers = ["first", "second", "third"];
      const notice = (provider: string) => createFailureNotice(source, provider, "Connection error.");
      const sent: string[] = [];
      try {
        for (const [index, provider] of providers.entries()) {
          expect(
            await publishFailureNotice(
              notice(provider),
              async (id) => {
                saveChannelOutboundPublishJob(makeJob(id, id, { text: unavailableText }), now + index);
              },
              provider,
            ),
          ).toBe(true);
        }
        const result = await reconcileDueChannelOutboundPublishes({
          limit: 2,
          now: () => now + 50,
          publisher: async (job) => {
            sent.push(job.request.origin.emitId);
          },
          emitEvent: async () => {},
        });
        expect(result.coalesced).toBe(2);
        expect(sent).toEqual(["first"]);
        closeRouterDb();
        clock.mockReturnValue(now + 600_000);
        const retry = async (provider: string) =>
          publishFailureNotice(notice(provider), async () => {}, "next-" + provider);
        observeFailureNoticeDelivery({ emitId: "second", status: "failed", retryable: false });
        observeFailureNoticeDelivery({ emitId: "third", status: "delivered" });
        observeFailureNoticeDelivery({ emitId: "first", status: "failed", retryable: true });
        for (const provider of providers) expect(await retry(provider)).toBe(false);
        observeFailureNoticeDelivery({ emitId: "first", status: outcome, retryable: false });
        for (const provider of providers) expect(await retry(provider)).toBe(outcome !== "delivered");
        if (outcome === "delivered") {
          expect(trackFailureRecovery("second", source, "reply", true)).toBe(true);
          observeFailureNoticeDelivery({ emitId: "reply", status: "delivered", target: source });
          expect(await retry("second")).toBe(true);
          // Checking by retry would itself extend the four-hour quiet window.
          const until = now + 600_000 + 4 * 3_600_000;
          expect(
            getDb().query("SELECT delivered, expires_at FROM runtime_failure_notices WHERE emit_id='third'").get(),
          ).toEqual({ delivered: 1, expires_at: until });
          clock.mockReturnValue(until);
          expect(await retry("third")).toBe(true);
        } else {
          observeFailureNoticeDelivery({ emitId: "first", status: "delivered" });
          expect(getDb().query("SELECT count(*) n FROM runtime_failure_notices WHERE delivered=0").get()).toEqual({
            n: 3,
          });
        }
      } finally {
        clock.mockRestore();
      }
    });
  }

  it("rolls back failed supersession and moves a whole group twice", () => {
    const db = getDb();
    db.exec(`
      INSERT INTO runtime_failure_notices(scope,state,emit_id,expires_at) VALUES
        ('one','wait','a',5000), ('two','wait','b',5000), ('three','wait','c',5000);
    `);
    closeRouterDb();
    for (const key of ["a", "b", "c"])
      saveChannelOutboundPublishJob(makeJob(key, key, { text: unavailableText }), 1000);
    getDb().exec(`CREATE TEMP TRIGGER reject_link BEFORE UPDATE OF coalesced_into ON runtime_failure_notices
      BEGIN SELECT RAISE(ABORT,'simulated link failure'); END;`);
    expect(() => markChannelOutboundPublishJobSuperseded("c", "b", 1100)).toThrow("simulated link failure");
    expect(getChannelOutboundPublishJob("c")?.status).toBe("pending");
    getDb().exec("DROP TRIGGER reject_link");
    markChannelOutboundPublishJobSuperseded("c", "b", 1200);
    markChannelOutboundPublishJobSuperseded("b", "a", 1300);
    expect(markChannelOutboundPublishJobSuperseded("a", "b", 1400).status).toBe("pending");
    observeFailureNoticeDelivery({ emitId: "b", status: "failed" });
    expect(getDb().query("SELECT count(*) n FROM runtime_failure_notices").get()).toEqual({ n: 3 });
    observeFailureNoticeDelivery({ emitId: "a", status: "failed" });
    expect(getDb().query("SELECT count(*) n FROM runtime_failure_notices").get()).toEqual({ n: 0 });
  });

  it("discards duplicate provider-unavailable notices for the same channel and chat", async () => {
    const now = Date.UTC(2026, 9, 27, 13, 36);
    const keys = [1, 2, 3].map((n) => `runtime:ravi-channels:burst-${n}:slack:T1:C123:root`);
    keys.forEach((key, index) => {
      saveChannelOutboundPublishJob(makeJob(key, `burst-${index + 1}`, { text: unavailableText }), now - 1_000 + index);
    });

    const published: string[] = [];
    const result = await reconcileDueChannelOutboundPublishes({
      now: () => now + 60_000,
      publisher: async (job) => {
        published.push(job.request.requestId);
      },
      emitEvent: async () => {},
    });

    expect(published).toEqual(["runtime:ravi-channels:burst-1"]);
    expect(result).toEqual({ attempted: 1, published: 1, failed: 0, coalesced: 2 });
    expect(getChannelOutboundPublishJob(keys[0]!)).toMatchObject({ status: "published" });
    for (const key of keys.slice(1)) {
      expect(getChannelOutboundPublishJob(key!)).toMatchObject({
        status: "published",
        supersededBy: keys[0]!,
      });
    }
  });

  it("never coalesces ordinary chat text that happens to repeat", async () => {
    const now = Date.UTC(2026, 9, 27, 13, 36);
    const keys = [1, 2].map((n) => `runtime:ravi-channels:same-${n}:slack:T1:C123:root`);
    keys.forEach((key, index) => {
      saveChannelOutboundPublishJob(makeJob(key, `same-${index + 1}`, { text: "oi" }), now - 1_000 + index);
    });

    const published: string[] = [];
    const result = await reconcileDueChannelOutboundPublishes({
      now: () => now + 60_000,
      publisher: async (job) => {
        published.push(job.request.requestId);
      },
      emitEvent: async () => {},
    });

    expect(published).toHaveLength(2);
    expect(result).toEqual({ attempted: 2, published: 2, failed: 0, coalesced: 0 });
  });

  it("keeps provider-unavailable notices for different chats and different texts", async () => {
    const now = Date.UTC(2026, 9, 27, 13, 36);
    saveChannelOutboundPublishJob(
      makeJob("runtime:ravi-channels:chat-a:slack:T1:C123:root", "chat-a", { text: unavailableText, chatId: "C123" }),
      now - 1_000,
    );
    saveChannelOutboundPublishJob(
      makeJob("runtime:ravi-channels:chat-b:slack:T1:C999:root", "chat-b", { text: unavailableText, chatId: "C999" }),
      now - 999,
    );
    saveChannelOutboundPublishJob(
      makeJob("runtime:ravi-channels:other-text:slack:T1:C123:root", "other-text", {
        text: "outra falha",
        chatId: "C123",
      }),
      now - 998,
    );

    const published: string[] = [];
    const result = await reconcileDueChannelOutboundPublishes({
      now: () => now + 60_000,
      publisher: async (job) => {
        published.push(job.request.requestId);
      },
      emitEvent: async () => {},
    });

    expect(published).toHaveLength(3);
    expect(result).toEqual({ attempted: 3, published: 3, failed: 0, coalesced: 0 });
  });

  it("keeps provider-unavailable notices for different threads of the same chat", async () => {
    const now = Date.UTC(2026, 9, 27, 13, 36);
    saveChannelOutboundPublishJob(
      makeJob("runtime:ravi-channels:thread-a:slack:T1:C123:root", "thread-a", {
        text: unavailableText,
        threadId: "1111.2222",
      }),
      now - 1_000,
    );
    saveChannelOutboundPublishJob(
      makeJob("runtime:ravi-channels:thread-b:slack:T1:C123:root", "thread-b", {
        text: unavailableText,
        threadId: "3333.4444",
      }),
      now - 999,
    );

    const published: string[] = [];
    const result = await reconcileDueChannelOutboundPublishes({
      now: () => now + 60_000,
      publisher: async (job) => {
        published.push(job.request.requestId);
      },
      emitEvent: async () => {},
    });

    expect(published).toHaveLength(2);
    expect(result).toEqual({ attempted: 2, published: 2, failed: 0, coalesced: 0 });
  });

  it("keeps provider-unavailable notices for different Slack accounts sharing a chat id", async () => {
    const now = Date.UTC(2026, 9, 27, 13, 36);
    saveChannelOutboundPublishJob(
      makeJob("runtime:ravi-channels:account-a:slack:T1:C123:root", "account-a", {
        text: unavailableText,
        accountId: "T1",
      }),
      now - 1_000,
    );
    saveChannelOutboundPublishJob(
      makeJob("runtime:ravi-channels:account-b:slack:T2:C123:root", "account-b", {
        text: unavailableText,
        accountId: "T2",
      }),
      now - 999,
    );

    const published: string[] = [];
    const result = await reconcileDueChannelOutboundPublishes({
      now: () => now + 60_000,
      publisher: async (job) => {
        published.push(job.request.requestId);
      },
      emitEvent: async () => {},
    });

    expect(published).toHaveLength(2);
    expect(result).toEqual({ attempted: 2, published: 2, failed: 0, coalesced: 0 });
  });

  it("coalesces a notice backlog larger than one due batch across two reconciles", async () => {
    const now = Date.UTC(2026, 9, 27, 13, 36);
    const keys = Array.from(
      { length: 26 },
      (_, index) => `runtime:ravi-channels:backlog-${index + 1}:slack:T1:C123:root`,
    );
    keys.forEach((key, index) => {
      saveChannelOutboundPublishJob(
        makeJob(key, `backlog-${index + 1}`, { text: unavailableText }),
        now - 1_000 + index,
      );
    });

    const published: string[] = [];
    const publisher = async (job: ChannelOutboundJob) => {
      published.push(job.request.requestId);
    };

    const first = await reconcileDueChannelOutboundPublishes({
      now: () => now + 60_000,
      publisher,
      emitEvent: async () => {},
    });
    const second = await reconcileDueChannelOutboundPublishes({
      now: () => now + 120_000,
      publisher,
      emitEvent: async () => {},
    });

    expect(published).toEqual(["runtime:ravi-channels:backlog-1"]);
    expect(first).toEqual({ attempted: 1, published: 1, failed: 0, coalesced: 25 });
    expect(second).toEqual({ attempted: 0, published: 0, failed: 0, coalesced: 0 });
    expect(getChannelOutboundPublishJob(keys[25]!)).toMatchObject({
      status: "published",
      supersededBy: keys[0]!,
    });
  });
});

describe("outbound publication drain", () => {
  it("waits for admitted publication before stopping", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const reconciler = new ChannelOutboundPublishReconciler({
      reconcile: async () => {
        await pending;
        return { attempted: 1, published: 1, failed: 0, coalesced: 0 };
      },
    });
    reconciler.start();
    let stopped = false;
    const stopping = reconciler.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(stopped).toBe(true);
  });

  it("does not turn caught reconciliation errors into drain proof", async () => {
    const reconciler = new ChannelOutboundPublishReconciler({
      reconcile: async () => {
        throw new Error("outbox receipt write failed");
      },
    });
    reconciler.start();
    await expect(reconciler.stop()).rejects.toThrow("WORK_DRAIN_UNPROVEN");
  });
});
