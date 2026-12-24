import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { openStateDatabase } from "../db/state-boundary.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { getOrCreateSession, renameSessionName } from "./sessions.js";
import { prepareThreadFence } from "../threads/schema-fence.js";
import {
  closeRouterDb,
  getDb,
  dbDeferUpdateQueue,
  dbListDeferredUpdateQueues,
  dbRecordDaemonRestartSessionSnapshot,
  dbGetDaemonRestartPendingMessages,
  dbGetDaemonRestartResumeDelivery,
  dbGetDaemonRestartSessionSnapshot,
  dbHasDaemonRestartResumeDelivery,
  dbMarkDaemonRestartResumeDelivered,
  dbUpsertDaemonRestartEpoch,
} from "./router-db.js";

describe("daemon restart delivery ledger", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("daemon-restart-delivery-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("keeps deferred data but never wakes a 40-day-old queue or expired ephemeral session", () => {
    const now = Date.now(),
      sessionKey = "agent:main:reserved",
      sessionName = "reserved",
      restartEpoch = "original";
    getOrCreateSession(sessionKey, "main", stateDir!, { name: sessionName });
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "update" });
    dbRecordDaemonRestartSessionSnapshot({
      restartEpoch,
      sessionKey,
      sessionName,
      agentId: "main",
      activity: "active",
      nonIdle: true,
      stoppedAt: now,
      lastActivityAt: now,
      pendingMessages: [{ pendingId: "later" }],
    });
    dbDeferUpdateQueue(restartEpoch, sessionKey, []);
    expect(dbListDeferredUpdateQueues(now + 3600000)).toHaveLength(1);
    expect(dbListDeferredUpdateQueues(now + 3600001)).toEqual([]);
    expect(dbListDeferredUpdateQueues(now + 40 * 86400000)).toEqual([]);
    getDb()
      .query("UPDATE sessions SET ephemeral=1,expires_at=? WHERE session_key=?")
      .run(now + 10, sessionKey);
    expect(dbListDeferredUpdateQueues(now + 9)).toHaveLength(1);
    expect(dbListDeferredUpdateQueues(now + 10)).toEqual([]);
    expect(dbGetDaemonRestartPendingMessages(restartEpoch, sessionKey)).toEqual([{ pendingId: "later" }]);
    expect(dbHasDaemonRestartResumeDelivery(restartEpoch, sessionKey)).toBe(false);
  });
  it("reopens only the original undelivered approval queue with its exclusions and owner", () => {
    const sessionKey = "agent:main:test:held";
    const sessionName = "approval-owner";
    getOrCreateSession(sessionKey, "main", stateDir!, { name: sessionName });
    for (const restartEpoch of ["paired", "following"]) {
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "supervised_restart" });
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch,
        sessionKey,
        sessionName,
        agentId: "main",
        activity: "active",
        nonIdle: true,
        stoppedAt: Date.now(),
        lastActivityAt: Date.now(),
        pendingMessages: [{ pendingId: "held" }, { pendingId: "later" }],
        metadata: { updateHold: true },
      });
      if (restartEpoch === "paired") dbDeferUpdateQueue(restartEpoch, sessionKey, ["held"]);
    }
    const queues = dbListDeferredUpdateQueues();
    expect(queues.map((s) => s.restartEpoch)).toEqual(["paired"]);
    expect(queues[0]?.metadata).toMatchObject({ updateHold: true, approvalDeferredExcludeIds: ["held"] });
    expect(dbGetDaemonRestartPendingMessages("paired", sessionKey)).toEqual([
      { pendingId: "held" },
      { pendingId: "later" },
    ]);
    renameSessionName(sessionKey, "changed");
    expect(dbListDeferredUpdateQueues()).toEqual([]);
    renameSessionName(sessionKey, sessionName);
    expect(dbListDeferredUpdateQueues()).toHaveLength(1);
    dbMarkDaemonRestartResumeDelivered({ restartEpoch: "paired", sessionKey, sessionName, deliveryKind: "resume" });
    expect(dbListDeferredUpdateQueues()).toEqual([]);
  });

  it("receipts only the matching interrupted attempt and leaves the successor delivery slot free", () => {
    const base = { restartEpoch: "epoch-loop", sessionKey: "agent:main:main", sessionName: "main" };
    dbUpsertDaemonRestartEpoch({ restartEpoch: base.restartEpoch, reason: "test", createdAt: 1 });
    const successor = { pendingId: "successor", message: { role: "user", content: "next" } };
    dbRecordDaemonRestartSessionSnapshot({
      ...base,
      activity: "running",
      nonIdle: true,
      stoppedAt: 2,
      lastActivityAt: 2,
      metadata: { live: true, crashRecoveryAttemptId: "verification" },
      pendingMessages: [successor],
    });
    const notice = {
      ...base,
      deliveryKind: "notice" as const,
      decisionReason: "resume_loop",
      separateNoticeAttemptId: "verification",
    };
    expect(dbMarkDaemonRestartResumeDelivered({ ...notice, separateNoticeAttemptId: "other" })).toBe(false);
    expect(dbMarkDaemonRestartResumeDelivered({ ...notice, sessionKey: "other" })).toBe(false);
    expect(dbMarkDaemonRestartResumeDelivered({ ...notice, restartEpoch: "other" })).toBe(false);
    expect(dbMarkDaemonRestartResumeDelivered(notice)).toBe(true);
    expect(dbMarkDaemonRestartResumeDelivered(notice)).toBe(false);
    expect(dbGetDaemonRestartSessionSnapshot(base.restartEpoch, base.sessionKey)?.metadata).toMatchObject({
      live: true,
      crashRecoveryAttemptId: "verification",
      loopNoticeDeliveredFor: "verification",
    });
    expect(dbGetDaemonRestartPendingMessages(base.restartEpoch, base.sessionKey)).toEqual([successor]);
    expect(dbHasDaemonRestartResumeDelivery(base.restartEpoch, base.sessionKey)).toBe(false);
    expect(
      dbMarkDaemonRestartResumeDelivered({ ...base, deliveryKind: "resume", decisionReason: "pending_only" }),
    ).toBe(true);
    expect(dbGetDaemonRestartResumeDelivery(base.restartEpoch, base.sessionKey)?.deliveryKind).toBe("resume");
  });

  it("records whether a restart delivered a resume or only a notice", () => {
    dbUpsertDaemonRestartEpoch({ restartEpoch: "epoch-kind", reason: "version update", createdAt: 1 });

    expect(
      dbMarkDaemonRestartResumeDelivered({
        restartEpoch: "epoch-kind",
        sessionKey: "agent:main:main",
        sessionName: "main",
        deliveryKind: "notice",
        decisionReason: "unsafe_snapshot",
        deliveredAt: 10,
      }),
    ).toBe(true);
    expect(
      dbMarkDaemonRestartResumeDelivered({
        restartEpoch: "epoch-kind",
        sessionKey: "agent:dev:dev",
        sessionName: "dev",
        deliveryKind: "resume",
        decisionReason: "continue",
        deliveredAt: 11,
      }),
    ).toBe(true);

    expect(dbGetDaemonRestartResumeDelivery("epoch-kind", "agent:main:main")).toEqual({
      restartEpoch: "epoch-kind",
      sessionKey: "agent:main:main",
      sessionName: "main",
      deliveryKind: "notice",
      decisionReason: "unsafe_snapshot",
      deliveredAt: 10,
    });
    expect(dbGetDaemonRestartResumeDelivery("epoch-kind", "agent:dev:dev")).toMatchObject({
      deliveryKind: "resume",
      decisionReason: "continue",
    });
  });

  it("keeps the first delivery record for an epoch and session", () => {
    dbUpsertDaemonRestartEpoch({ restartEpoch: "epoch-idempotent", reason: "test", createdAt: 1 });
    const base = { restartEpoch: "epoch-idempotent", sessionKey: "agent:main:main", sessionName: "main" };

    expect(dbMarkDaemonRestartResumeDelivered({ ...base, deliveryKind: "notice", deliveredAt: 5 })).toBe(true);
    expect(dbMarkDaemonRestartResumeDelivered({ ...base, deliveryKind: "resume", deliveredAt: 6 })).toBe(false);

    expect(dbGetDaemonRestartResumeDelivery("epoch-idempotent", "agent:main:main")).toMatchObject({
      deliveryKind: "notice",
      deliveredAt: 5,
    });
  });

  it("returns nothing for a session that was never delivered", () => {
    dbUpsertDaemonRestartEpoch({ restartEpoch: "epoch-empty", reason: "test", createdAt: 1 });

    expect(dbHasDaemonRestartResumeDelivery("epoch-empty", "agent:main:main")).toBe(false);
    expect(dbGetDaemonRestartResumeDelivery("epoch-empty", "agent:main:main")).toBeNull();
  });

  it("migrates paused restart inputs without inventing an owner and preserves new bindings on reopen", () => {
    if (!stateDir) throw new Error("missing isolated state dir");
    const legacy = openStateDatabase(join(stateDir, "ravi.db"));
    try {
      prepareThreadFence(legacy);
      legacy.exec(`
        CREATE TABLE work_pause_inputs (
          receipt TEXT PRIMARY KEY, pause_id TEXT, session_key TEXT NOT NULL,
          session_created_at INTEGER, payload TEXT NOT NULL, admitted INTEGER NOT NULL, state TEXT NOT NULL
        );
        INSERT INTO work_pause_inputs VALUES ('old', NULL, 'session', 42, '{"prompt":"old"}', 1, 'waiting');
      `);
    } finally {
      legacy.close();
    }

    const binding = JSON.stringify({
      owner: { sessionKey: "session", createdAt: 42, agentId: "configured", executorId: "fallback" },
      pendingId: "original",
    });
    getDb()
      .query(`INSERT INTO work_pause_inputs
      (receipt, session_key, session_created_at, payload, admitted, state, queue_binding)
      VALUES ('new', 'session', 42, '{"prompt":"new"}', 1, 'waiting', ?)`)
      .run(binding);
    closeRouterDb();
    expect(
      getDb()
        .query(`SELECT receipt, session_created_at, payload, admitted, state, queue_binding, retained_pending_id
      FROM work_pause_inputs ORDER BY rowid`)
        .all(),
    ).toEqual([
      {
        receipt: "old",
        session_created_at: 42,
        payload: '{"prompt":"old"}',
        admitted: 1,
        state: "waiting",
        retained_pending_id: null,
        queue_binding: null,
      },
      {
        receipt: "new",
        session_created_at: 42,
        payload: '{"prompt":"new"}',
        admitted: 1,
        state: "waiting",
        retained_pending_id: null,
        queue_binding: binding,
      },
    ]);
  });

  it("upgrades the pause ledger without inferring a run from old payloads or clearing host evidence on reopen", () => {
    if (!stateDir) throw new Error("missing isolated state dir");
    const legacy = openStateDatabase(join(stateDir, "ravi.db"));
    const payload = JSON.stringify({
      taskBarrierTaskId: "t",
      _inheritedTaskBarrierTaskId: "t",
      savedInheritedContact: { runId: "serialized-claim" },
    });
    try {
      prepareThreadFence(legacy);
      legacy.exec(`CREATE TABLE work_pause_inputs (
        receipt TEXT PRIMARY KEY, pause_id TEXT, session_key TEXT NOT NULL,
        session_created_at INTEGER, payload TEXT NOT NULL, admitted INTEGER NOT NULL, state TEXT NOT NULL
          CHECK(state IN ('waiting','recorded','claimed','accepted'))
      )`);
      legacy
        .query("INSERT INTO work_pause_inputs(receipt,session_key,payload,admitted,state) VALUES(?,?,?,1,'waiting')")
        .run("old", "agent:main:main", payload);
    } finally {
      legacy.close();
    }

    const read = () =>
      getDb().query("SELECT receipt,payload,state,inherited_run_id FROM work_pause_inputs ORDER BY receipt").all();
    const original = { receipt: "old", payload, state: "waiting", inherited_run_id: null };
    expect(read()).toEqual([original]);
    getDb()
      .query(`INSERT INTO work_pause_inputs(receipt,session_key,payload,admitted,state,inherited_run_id)
      VALUES(?,?,?,1,'waiting',?)`)
      .run("verified", "agent:main:main", payload, "host-run");
    closeRouterDb();
    expect(read()).toEqual([original, { ...original, receipt: "verified", inherited_run_id: "host-run" }]);
  });

  it("migrates a legacy delivery table and reads its rows as resume deliveries", () => {
    if (!stateDir) throw new Error("missing isolated state dir");
    const legacy = openStateDatabase(join(stateDir, "ravi.db"));
    prepareThreadFence(legacy);
    legacy.exec(`
      CREATE TABLE daemon_restart_epochs (
        restart_epoch TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        caller_session_name TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE daemon_restart_resume_deliveries (
        restart_epoch TEXT NOT NULL,
        session_key TEXT NOT NULL,
        session_name TEXT,
        delivered_at INTEGER NOT NULL,
        PRIMARY KEY (restart_epoch, session_key),
        FOREIGN KEY(restart_epoch) REFERENCES daemon_restart_epochs(restart_epoch) ON DELETE CASCADE
      );
      INSERT INTO daemon_restart_epochs VALUES ('epoch-legacy', 'legacy', NULL, 1, 1);
      INSERT INTO daemon_restart_resume_deliveries VALUES ('epoch-legacy', 'agent:main:main', 'main', 5);
    `);
    legacy.close();

    expect(dbGetDaemonRestartResumeDelivery("epoch-legacy", "agent:main:main")).toEqual({
      restartEpoch: "epoch-legacy",
      sessionKey: "agent:main:main",
      sessionName: "main",
      deliveryKind: "resume",
      decisionReason: undefined,
      deliveredAt: 5,
    });
    expect(
      dbMarkDaemonRestartResumeDelivered({
        restartEpoch: "epoch-legacy",
        sessionKey: "agent:dev:dev",
        deliveryKind: "notice",
        decisionReason: "missing_snapshot",
      }),
    ).toBe(true);
    expect(dbGetDaemonRestartResumeDelivery("epoch-legacy", "agent:dev:dev")).toMatchObject({
      deliveryKind: "notice",
      decisionReason: "missing_snapshot",
    });
  });
});
