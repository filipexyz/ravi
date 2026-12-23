import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { openStateDatabase } from "../db/state-boundary.js";
import { prepareThreadFence } from "../threads/schema-fence.js";
import { enqueueTraceExportBatch } from "../session-trace/cloud-trace-export.js";
import { recordSessionEvent } from "../session-trace/session-trace-db.js";
import { getSyncCursor } from "../sync/db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { createReadWatchdog } from "../db/read-watchdog.js";
import {
  dbCreateAgent,
  dbListActiveContactSessions,
  dbUpsertSessionParticipant,
  trackReadIterator,
  dbCreateChatReadingList,
  dbCreateContext,
  dbGetContext,
  dbUpdateContextRuntimeState,
  dbDeleteChannel,
  dbDeleteInstance,
  dbDeleteSettingIfValue,
  dbGetAgent,
  dbGetChannel,
  dbGetChatReadingList,
  dbGetSetting,
  dbListChannels,
  dbListContexts,
  dbPruneContexts,
  dbGetShadowVerdict,
  dbListShadowObservations,
  dbPruneShadowObservations,
  dbPruneStaleRows,
  dbRecordShadowObservation,
  dbSaveShadowVerdict,
  dbSetSetting,
  dbUpdateAgent,
  dbUpdateChannel,
  dbUpsertChannel,
  dbUpsertChat,
  dbUpsertChatMessage,
  dbUpsertInstance,
  closeRouterDb,
  ensureAgentDefaultsCapability,
  getDb,
  warnBackfilledSlackChannelsWithoutConnection,
} from "./router-db.js";
import { getOrCreateSession } from "./sessions.js";
import { createRuntimeModelPreset } from "../runtime/model-preset-store.js";

let stateDir: string | null = null;

const DAY = 24 * 60 * 60 * 1000;

function createContext(input: {
  id: string;
  agentId?: string;
  sessionKey?: string;
  kind?: "agent-runtime" | "turn-runtime" | "child-task" | "tool-call";
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
}) {
  dbCreateContext({
    contextId: input.id,
    contextKey: `key-${input.id}`,
    kind: input.kind ?? "turn-runtime",
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    capabilities: [],
    createdAt: input.createdAt,
    ...(input.expiresAt != null ? { expiresAt: input.expiresAt } : {}),
    ...(input.revokedAt != null ? { revokedAt: input.revokedAt } : {}),
  });
}

describe("router context queries", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-context-query-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("lists contexts with SQL-backed filters and excludes inactive contexts by default", () => {
    const now = Date.now();
    dbCreateAgent({ id: "agent-a", cwd: "/tmp/ravi-agent-a" });
    dbCreateAgent({ id: "agent-b", cwd: "/tmp/ravi-agent-b" });
    getOrCreateSession("agent:agent-a:main", "agent-a", "/tmp/ravi-agent-a", { name: "agent-a-main" });
    getOrCreateSession("agent:agent-b:main", "agent-b", "/tmp/ravi-agent-b", { name: "agent-b-main" });

    createContext({
      id: "matching-live",
      agentId: "agent-a",
      sessionKey: "agent:agent-a:main",
      kind: "turn-runtime",
      createdAt: now - 3 * DAY,
      expiresAt: now + DAY,
    });
    createContext({
      id: "matching-expired",
      agentId: "agent-a",
      sessionKey: "agent:agent-a:main",
      kind: "turn-runtime",
      createdAt: now - 2 * DAY,
      expiresAt: now - DAY,
    });
    createContext({
      id: "other-agent",
      agentId: "agent-b",
      sessionKey: "agent:agent-b:main",
      kind: "turn-runtime",
      createdAt: now - DAY,
      expiresAt: now + DAY,
    });
    createContext({
      id: "other-kind",
      agentId: "agent-a",
      sessionKey: "agent:agent-a:main",
      kind: "child-task",
      createdAt: now,
      expiresAt: now + DAY,
    });

    expect(
      dbListContexts({
        agentId: "agent-a",
        sessionKey: "agent:agent-a:main",
        kind: "turn-runtime",
      }).map((context) => context.contextId),
    ).toEqual(["matching-live"]);

    expect(
      dbListContexts({
        agentId: "agent-a",
        sessionKey: "agent:agent-a:main",
        kind: "turn-runtime",
        includeInactive: true,
      }).map((context) => context.contextId),
    ).toEqual(["matching-expired", "matching-live"]);
  });

  it("prunes inactive contexts in the database while preserving active contexts", () => {
    const now = Date.now();
    createContext({ id: "active", createdAt: now - 30 * DAY, expiresAt: now + DAY });
    createContext({ id: "expired-old", createdAt: now - 30 * DAY, expiresAt: now - 10 * DAY });
    createContext({ id: "revoked-old", createdAt: now - 30 * DAY, revokedAt: now - 10 * DAY });
    createContext({ id: "expired-recent", createdAt: now - DAY, expiresAt: now - 1000 });

    expect(dbPruneContexts({ olderThanMs: 7 * DAY })).toEqual({ matched: 2, pruned: 0 });
    expect(dbPruneContexts({ apply: true, olderThanMs: 7 * DAY })).toEqual({ matched: 2, pruned: 2 });

    expect(
      dbListContexts({ includeInactive: true })
        .map((context) => context.contextId)
        .sort(),
    ).toEqual(["active", "expired-recent"]);
  });

  it("does not let a stale trace export cursor block the local retention TTL", async () => {
    recordSessionEvent({
      sessionKey: "agent:dev",
      eventType: "turn.complete",
      eventGroup: "runtime",
      timestamp: 1,
    });
    recordSessionEvent({
      sessionKey: "agent:dev",
      eventType: "turn.complete",
      eventGroup: "runtime",
      timestamp: 2,
    });
    enqueueTraceExportBatch({ limit: 1, now: 3 });

    expect(getSyncCursor("runtime_trace", "session_events_enqueued")?.cursorValue).toBe("1");
    expect((await dbPruneStaleRows({ dryRun: true, now: 10 * DAY })).sessionEvents).toBe(2);
  });

  it("keeps SQLite temp_store on DEFAULT so multi-GB databases do not scratch in RAM", () => {
    const db = getDb();
    const tempStore = db.query("PRAGMA temp_store").get() as { temp_store: number } | number | null;
    const value = typeof tempStore === "number" ? tempStore : tempStore?.temp_store;
    // 0 = DEFAULT, 1 = FILE, 2 = MEMORY. Product default must not be MEMORY.
    expect(value).toBe(0);
    expect(value).not.toBe(2);
  });

  it("indexes both reconciliation and expiry of native task notices", () => {
    const db = getDb();
    const indexes = db.query("PRAGMA index_list(native_task_wakes)").all() as { name: string }[];
    expect(indexes.map((row) => row.name)).toContain("native_task_wakes_due");
    expect(indexes.map((row) => row.name)).toContain("native_task_wakes_expiry");
    db.query("INSERT INTO native_task_wakes(id,binding,payload,retry_at) VALUES ('pending','{}','{}',10)").run();
    db.query("INSERT INTO native_task_wakes(id,binding,expires_at) VALUES ('accepted','{}',10)").run();
    db.query("DELETE FROM native_task_wakes WHERE expires_at<=10").run();
    expect(db.query("SELECT id FROM native_task_wakes WHERE retry_at<=10").all()).toEqual([{ id: "pending" }]);
  });

  it("creates trace indexes, shell trigger columns, and the reaction ledger during schema bootstrap", () => {
    const db = getDb();
    const sessionEventIndexes = new Set(
      (db.prepare("PRAGMA index_list(session_events)").all() as Array<{ name: string }>).map((row) => row.name),
    );
    const contextIndexes = new Set(
      (db.prepare("PRAGMA index_list(contexts)").all() as Array<{ name: string }>).map((row) => row.name),
    );
    const triggerColumns = new Set(
      (db.prepare("PRAGMA table_info(triggers)").all() as Array<{ name: string }>).map((row) => row.name),
    );
    const reactionColumns = new Set(
      (db.prepare("PRAGMA table_info(reaction_actions)").all() as Array<{ name: string }>).map((row) => row.name),
    );
    const reactionIndexes = new Set(
      (db.prepare("PRAGMA index_list(reaction_actions)").all() as Array<{ name: string }>).map((row) => row.name),
    );

    expect(sessionEventIndexes).toContain("idx_session_events_key_time_seq_id");
    expect(sessionEventIndexes).toContain("idx_session_events_visible_key_time_seq_id");
    expect(sessionEventIndexes).toContain("idx_session_events_key_type_id");
    expect(sessionEventIndexes).toContain("idx_session_events_rollup_turns_cover");
    // Legacy trace fallback: the (session_key IN (?) OR session_name IN (?))
    // query is ordered by timestamp and cannot use a key-leading index; this
    // covering index keeps it off the table (8.6s -> 0.25s, measured 2026-10-25).
    expect(sessionEventIndexes).toContain("idx_session_events_visible_order_cover");
    expect(contextIndexes).toContain("idx_contexts_kind_created");
    expect(triggerColumns).toContain("execution_type");
    expect(triggerColumns).toContain("shell_command");
    expect(triggerColumns).toContain("shell_timeout_ms");
    expect(triggerColumns).toContain("shell_env_file");
    expect(triggerColumns).toContain("on_error");
    expect(triggerColumns).toContain("filter_reject_count");
    expect(triggerColumns).toContain("last_filter_reject_at");
    expect(reactionColumns).toEqual(
      new Set([
        "idempotency_key_hash",
        "key_source",
        "action_type",
        "action_fingerprint",
        "rule_id",
        "source_turn_ids_json",
        "target_type",
        "target_id",
        "created_at",
        "completed_at",
      ]),
    );
    expect(reactionIndexes).toContain("idx_reaction_actions_source");
  });

  it("adds the cron owner column to legacy cron tables and keeps old rows as operator (NULL)", () => {
    const db = getDb();
    db.exec("ALTER TABLE cron_jobs DROP COLUMN owner_principal");
    db.prepare(
      `INSERT INTO cron_jobs (id, name, schedule_type, schedule_every, payload_text, created_at, updated_at)
       VALUES ('legacy-cron', 'legacy', 'every', 60000, 'noop', 1, 1)`,
    ).run();

    closeRouterDb();
    const reopened = getDb();

    const cronColumns = new Set(
      (reopened.prepare("PRAGMA table_info(cron_jobs)").all() as Array<{ name: string }>).map((row) => row.name),
    );
    expect(cronColumns).toContain("owner_principal");
    const legacy = reopened.prepare("SELECT owner_principal FROM cron_jobs WHERE id = 'legacy-cron'").get() as {
      owner_principal: string | null;
    };
    expect(legacy.owner_principal).toBeNull();
  });

  it("rebuilds a first automation run table (headless only) once, rows kept, so a run can be a Slack thread", () => {
    const db = getDb();
    db.exec("DROP TABLE automation_child_runs");
    db.exec(`CREATE TABLE automation_child_runs (
      id TEXT PRIMARY KEY,
      origin_kind TEXT NOT NULL CHECK(origin_kind IN ('cron', 'trigger')),
      origin_id TEXT NOT NULL, origin_name TEXT NOT NULL, agent_id TEXT NOT NULL,
      parent_session_key TEXT NOT NULL, parent_session_name TEXT NOT NULL,
      child_session_key TEXT NOT NULL UNIQUE, child_session_name TEXT NOT NULL,
      surface TEXT NOT NULL CHECK(surface IN ('headless')),
      status TEXT NOT NULL CHECK(status IN ('open', 'closed')),
      return_state TEXT NOT NULL CHECK(return_state IN ('none', 'pending', 'returned', 'silent', 'error')),
      return_kind TEXT CHECK(return_kind IS NULL OR return_kind IN ('result', 'auto', 'error')),
      return_text TEXT, closed_at INTEGER, parent_notified_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    db.query(`INSERT INTO automation_child_runs (id, origin_kind, origin_id, origin_name, agent_id, parent_session_key,
      parent_session_name, child_session_key, child_session_name, surface, status, return_state, created_at, updated_at)
      VALUES ('old-run', 'cron', 'job', 'job', 'main', 'agent:main:main', 'main', 'agent:main:cron:job:run:old',
      'main-run-old', 'headless', 'closed', 'returned', 1, 1)`).run();
    closeRouterDb();
    const reopened = getDb();

    expect(reopened.query("SELECT id, surface, surface_ref, launch_json FROM automation_child_runs").all()).toEqual([
      { id: "old-run", surface: "headless", surface_ref: null, launch_json: null },
    ]);
    reopened
      .query(`INSERT INTO automation_child_runs (id, origin_kind, origin_id, origin_name, agent_id, parent_session_key,
        parent_session_name, child_session_key, child_session_name, surface, surface_ref, status, return_state,
        created_at, updated_at) VALUES ('slack-run', 'cron', 'job', 'job', 'main', 'agent:main:main', 'main',
        'pending:slack-run', 'pending:slack-run', 'slack-thread', 'slack-thread:slack-run', 'open', 'none', 1, 1)`)
      .run();
    expect(reopened.query("SELECT COUNT(*) AS n FROM automation_child_runs").get()).toEqual({ n: 2 });
  });

  it("creates the automation child-run table on reopen, refusing unknown states", () => {
    const db = getDb();
    db.exec("DROP TABLE automation_child_runs");
    closeRouterDb();
    const reopened = getDb();
    const insert = (status: string) =>
      reopened
        .query(`INSERT INTO automation_child_runs (id, origin_kind, origin_id, origin_name, agent_id,
          parent_session_key, parent_session_name, child_session_key, child_session_name, surface,
          status, return_state, created_at, updated_at)
          VALUES (?, 'cron', 'job', 'job', 'main', 'agent:main:main', 'main', ?, ?, 'headless', ?, 'none', 1, 1)`)
        .run(`run-${status}`, `agent:main:cron:job:run:${status}`, `main-run-${status}`, status);
    insert("open");
    expect(reopened.query("SELECT status, return_state FROM automation_child_runs").all()).toEqual([
      { status: "open", return_state: "none" },
    ]);
    expect(() => insert("running")).toThrow();
  });

  it("migrates an outstanding admission without replay or changing past successes", () => {
    const db = getDb();
    db.exec(`DROP INDEX idx_cron_awaiting_delivery;
      ALTER TABLE cron_jobs DROP COLUMN last_run_id;
      ALTER TABLE cron_runs DROP COLUMN turn_status;
      ALTER TABLE cron_runs DROP COLUMN delivery_status;
      ALTER TABLE cron_runs DROP COLUMN delivery_reason;
      ALTER TABLE cron_runs DROP COLUMN pending_emits;
      ALTER TABLE cron_runs DROP COLUMN queued_jobs;
      INSERT INTO cron_jobs (id, name, schedule_type, schedule_every, payload_text, created_at, updated_at, last_run_at, last_status)
        VALUES ('legacy', 'legacy', 'every', 60000, 'noop', 1, 1, 10, NULL), ('done', 'done', 'every', 60000, 'noop', 1, 1, 10, 'ok');
      UPDATE cron_jobs SET next_run_at = 60010 WHERE id = 'legacy';
      INSERT INTO cron_jobs (id, name, schedule_type, schedule_at, payload_text, created_at, updated_at, last_run_at, next_run_at)
        VALUES ('once', 'once', 'at', 90, 'noop', 1, 1, 10, 90);
      INSERT INTO cron_runs (id, job_id, session_name, admitted_at, notification_json, status)
        VALUES ('manual', 'once', 's', 10, '{}', 'pending'), ('earlier', 'legacy', 's', 10, '{}', 'pending'), ('later', 'legacy', 's', 10, '{}', 'pending'), ('past', 'done', 's', 10, '{}', 'ok')`);
    closeRouterDb();
    const migrated = getDb();
    expect(migrated.query("SELECT last_run_id, next_run_at FROM cron_jobs WHERE id='legacy'").get()).toEqual({
      last_run_id: "later",
      next_run_at: 60010,
    });
    expect(migrated.query("SELECT last_run_id, next_run_at FROM cron_jobs WHERE id='once'").get()).toEqual({
      last_run_id: "manual",
      next_run_at: null,
    });
    expect(migrated.query("SELECT last_status, last_run_id FROM cron_jobs WHERE id='done'").get()).toEqual({
      last_status: "ok",
      last_run_id: null,
    });
    expect(migrated.query("SELECT status, turn_status, delivery_status FROM cron_runs WHERE id='past'").get()).toEqual({
      status: "ok",
      turn_status: null,
      delivery_status: null,
    });
  });

  it("creates the durable cron run ledger on reopen without replaying legacy jobs and retains admitted owners after deletion", () => {
    const db = getDb();
    db.exec("DROP TABLE cron_runs");
    db.query(`INSERT INTO cron_jobs (id, name, schedule_type, schedule_every, payload_text, created_at, updated_at)
      VALUES ('legacy-ledger-job', 'legacy', 'every', 60000, 'noop', 1, 1)`).run();
    closeRouterDb();
    const migrated = getDb();
    expect(migrated.query("SELECT id FROM cron_jobs WHERE id='legacy-ledger-job'").get()).toEqual({
      id: "legacy-ledger-job",
    });
    expect(migrated.query("SELECT * FROM cron_runs").all()).toEqual([]);
    const notification = JSON.stringify({
      id: "legacy-ledger-job",
      ownerPrincipal: "contact:admitted-owner",
      runId: "admitted-run",
    });
    migrated
      .query(`INSERT INTO cron_runs (id,job_id,session_name,admitted_at,notification_json,status)
      VALUES ('admitted-run','legacy-ledger-job','cron-session',42,?,'pending')`)
      .run(notification);
    migrated.query("DELETE FROM cron_jobs WHERE id='legacy-ledger-job'").run();
    closeRouterDb();
    const reopened = getDb();
    expect(
      reopened
        .query(
          "SELECT job_id,session_name,admitted_at,notification_json,status,reported FROM cron_runs WHERE id='admitted-run'",
        )
        .get(),
    ).toEqual({
      job_id: "legacy-ledger-job",
      session_name: "cron-session",
      admitted_at: 42,
      notification_json: notification,
      status: "pending",
      reported: 0,
    });
    expect(() => reopened.query("UPDATE cron_runs SET status='delivered' WHERE id='admitted-run'").run()).toThrow();
    expect(
      (reopened.query("PRAGMA index_list(cron_runs)").all() as Array<{ name: string }>).map((row) => row.name),
    ).toContain("idx_cron_runs_job");
  });

  it("scopes Console inbox item idempotency by Console and organization", () => {
    const db = getDb();
    const insert = db.prepare(
      `INSERT INTO console_inbox_items (
         console_url,
         organization_id,
         subscription_id,
         item_id,
         sequence,
         event_type,
         category,
         severity,
         dedupe_key,
         nats_subject,
         nats_payload_json,
         created_at,
         updated_at
       ) VALUES (?, ?, ?, 'shared-item', 1, 'task.created', 'task', 'info', ?, 'ravi.console.inbox.item', '{}', 1, 1)`,
    );
    const insertScope = (consoleUrl: string, organizationId: string) =>
      insert.run(
        consoleUrl,
        organizationId,
        `subscription:${consoleUrl}:${organizationId}`,
        `dedupe:${consoleUrl}:${organizationId}`,
      );

    insertScope("https://console-a.ravi.bot", "org-a");
    insertScope("https://console-a.ravi.bot", "org-b");
    insertScope("https://console-b.ravi.bot", "org-a");

    expect(() => insertScope("https://console-a.ravi.bot", "org-a")).toThrow(/UNIQUE constraint failed/);
    expect(
      db
        .prepare(
          `SELECT console_url AS consoleUrl, organization_id AS organizationId, item_id AS itemId
           FROM console_inbox_items
           ORDER BY console_url, organization_id`,
        )
        .all(),
    ).toEqual([
      { consoleUrl: "https://console-a.ravi.bot", organizationId: "org-a", itemId: "shared-item" },
      { consoleUrl: "https://console-a.ravi.bot", organizationId: "org-b", itemId: "shared-item" },
      { consoleUrl: "https://console-b.ravi.bot", organizationId: "org-a", itemId: "shared-item" },
    ]);
  });

  it("gets reading lists by exact primary-key id without falling back to name", () => {
    const missingId = "crl_0123456789abcdef01234567";
    const list = dbCreateChatReadingList({
      name: missingId,
      ownerType: "system",
      ownerId: "billing",
      visibility: "private",
      mode: "dynamic",
      selector: { chatIds: ["chat-safe"] },
    });

    expect(dbGetChatReadingList({ id: missingId })).toBeNull();
    expect(dbGetChatReadingList({ id: list.id })?.id).toBe(list.id);
    expect(dbGetChatReadingList({ id: list.id, ownerType: "system", ownerId: "other" })).toBeNull();
  });

  it("preserves retired permission tables while another process may still use them", () => {
    const legacyDb = openStateDatabase(join(stateDir!, "ravi.db"));
    prepareThreadFence(legacyDb);
    legacyDb.exec(`
      CREATE TABLE relations (id INTEGER PRIMARY KEY, marker TEXT NOT NULL);
      CREATE TABLE permission_policy_rules (id TEXT PRIMARY KEY, marker TEXT NOT NULL);
      CREATE TABLE permission_policy_materializations (id TEXT PRIMARY KEY, marker TEXT NOT NULL);
      INSERT INTO relations (id, marker) VALUES (1, 'relation');
      INSERT INTO permission_policy_rules (id, marker) VALUES ('rule-1', 'rule');
      INSERT INTO permission_policy_materializations (id, marker) VALUES ('materialization-1', 'materialization');
    `);
    legacyDb.close();

    const db = getDb();
    const tables = db
      .prepare(
        `SELECT name
         FROM sqlite_master
         WHERE type = 'table'
           AND name IN ('relations', 'permission_policy_rules', 'permission_policy_materializations')
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;

    expect(tables.map((row) => row.name)).toEqual([
      "permission_policy_materializations",
      "permission_policy_rules",
      "relations",
    ]);
    expect(db.prepare("SELECT marker FROM relations WHERE id = 1").get()).toEqual({ marker: "relation" });
    expect(db.prepare("SELECT marker FROM permission_policy_rules WHERE id = 'rule-1'").get()).toEqual({
      marker: "rule",
    });
    expect(
      db.prepare("SELECT marker FROM permission_policy_materializations WHERE id = 'materialization-1'").get(),
    ).toEqual({ marker: "materialization" });
  });

  it("adds library_agents.listed and keeps listed only the agents already open to requests", () => {
    const legacyDb = openStateDatabase(join(stateDir!, "ravi.db"));
    prepareThreadFence(legacyDb);
    legacyDb.exec(`
      CREATE TABLE library_agents (
        agent_id             TEXT PRIMARY KEY,
        description          TEXT,
        accepts_requests     INTEGER NOT NULL DEFAULT 0 CHECK(accepts_requests IN (0,1)),
        origin_ref           TEXT,
        origin_version       INTEGER,
        origin_content_hash  TEXT,
        agents_md_sha256     TEXT,
        heartbeat_md_sha256  TEXT,
        origin_profile       TEXT,
        origin_skills_json   TEXT,
        installed_at         INTEGER,
        updated_at           INTEGER NOT NULL
      );
      INSERT INTO library_agents (agent_id, description, accepts_requests, updated_at)
      VALUES ('aberto', 'Answers', 1, 100), ('descrito', 'Only described', 0, 100);
    `);
    legacyDb.close();

    const rows = getDb()
      .prepare("SELECT agent_id, listed, accepts_requests FROM library_agents ORDER BY agent_id")
      .all();
    expect(rows).toEqual([
      { agent_id: "aberto", listed: 1, accepts_requests: 1 },
      { agent_id: "descrito", listed: 0, accepts_requests: 0 },
    ]);
  });

  it("persists native Slack instanceId and canonicalChatId on context source", () => {
    dbCreateAgent({ id: "agent-a", cwd: "/tmp/ravi-agent-a" });
    getOrCreateSession("agent:agent-a:slack:hana-slack:C123", "agent-a", "/tmp/ravi-agent-a", {
      name: "hana-slack",
    });

    const created = dbCreateContext({
      contextId: "ctx_native_slack",
      contextKey: "key-ctx_native_slack",
      kind: "turn-runtime",
      agentId: "agent-a",
      sessionKey: "agent:agent-a:slack:hana-slack:C123",
      sessionName: "hana-slack",
      source: {
        channel: "slack",
        accountId: "hana-slack",
        chatId: "C123",
        instanceId: "hana-slack",
        canonicalChatId: "chat_slack_C123",
      },
      capabilities: [],
    });

    expect(created.source).toEqual({
      channel: "slack",
      accountId: "hana-slack",
      chatId: "C123",
      instanceId: "hana-slack",
      canonicalChatId: "chat_slack_C123",
    });
    expect(dbGetContext("ctx_native_slack")?.source).toEqual(created.source);

    const updated = dbUpdateContextRuntimeState("ctx_native_slack", {
      sessionName: "hana-slack",
      source: {
        channel: "slack",
        accountId: "hana-slack-secret",
        chatId: "C123",
        instanceId: "hana-slack",
        canonicalChatId: "chat_slack_C123",
      },
    });
    expect(updated.source).toMatchObject({
      instanceId: "hana-slack",
      canonicalChatId: "chat_slack_C123",
      accountId: "hana-slack-secret",
    });
  });

  it("persists native channel credential connection references through router schema bootstrap", () => {
    const db = getDb();
    const channelColumns = new Set(
      (db.prepare("PRAGMA table_info(channels)").all() as Array<{ name: string }>).map((row) => row.name),
    );
    expect(channelColumns).toContain("provider");
    expect(channelColumns).toContain("credential_connection");

    const created = dbUpsertChannel({
      name: "ravi-rbbt-slack",
      provider: "slack",
      credentialConnection: "rbbt-secret",
    });
    expect(created.credentialConnection).toBe("rbbt-secret");

    const preserved = dbUpdateChannel("ravi-rbbt-slack", { enabled: false });
    expect(preserved.enabled).toBe(false);
    expect(preserved.credentialConnection).toBe("rbbt-secret");

    const cleared = dbUpdateChannel("ravi-rbbt-slack", { credentialConnection: null });
    expect(cleared.credentialConnection).toBeUndefined();
    expect(dbGetChannel("ravi-rbbt-slack")?.provider).toBe("slack");
  });

  it("stores a channel mode, keeps it when an upsert omits it, and starts a new row in the provider's default", () => {
    // A provider the reference path also delivers starts in shadow: a row created by mistake takes nothing over.
    const created = dbUpsertChannel({ name: "wa-mode", provider: "whatsapp" });
    expect(created.mode).toBe("shadow");
    expect(dbUpsertChannel({ name: "slack-mode", provider: "slack" }).mode).toBe("active");
    expect(dbUpsertChannel({ name: "slack-shadow", provider: "slack", mode: "shadow" }).mode).toBe("shadow");

    expect(dbUpdateChannel("wa-mode", { mode: "active" }).mode).toBe("active");
    // A live row keeps a mode that is not the provider's default when an upsert names none.
    expect(dbUpsertChannel({ name: "wa-mode", provider: "whatsapp", credentialConnection: "file:y" }).mode).toBe(
      "active",
    );
    expect(dbUpdateChannel("wa-mode", { mode: "shadow" }).mode).toBe("shadow");
    // A plain `channels create` names no mode and must not flip a shadow row back to active.
    expect(dbUpsertChannel({ name: "wa-mode", provider: "whatsapp", credentialConnection: "file:x" }).mode).toBe(
      "shadow",
    );
    expect(dbUpdateChannel("wa-mode", { enabled: false }).mode).toBe("shadow");
    expect(dbUpsertChannel({ name: "wa-mode", provider: "whatsapp", mode: "active" }).mode).toBe("active");

    // Recreating a deleted row starts over: it does not inherit the mode the row had when it was deleted.
    expect(dbDeleteChannel("wa-mode")).toBe(true);
    expect(dbUpsertChannel({ name: "wa-mode", provider: "whatsapp" }).mode).toBe("shadow");
    expect(dbDeleteChannel("wa-mode")).toBe(true);
    expect(dbUpsertChannel({ name: "wa-mode", provider: "whatsapp", mode: "active" }).mode).toBe("active");
    dbDeleteChannel("slack-mode");
    expect(dbUpsertChannel({ name: "slack-mode", provider: "slack" }).mode).toBe("active");

    expect(dbUpsertChannel({ name: "new-shadow", provider: "whatsapp", mode: "shadow" }).mode).toBe("shadow");
    expect(dbListChannels().find((channel) => channel.name === "new-shadow")?.mode).toBe("shadow");
    expect(() => dbUpsertChannel({ name: "bad-mode", provider: "whatsapp", mode: "paused" as never })).toThrow();
    expect(() => dbUpdateChannel("wa-mode", { mode: "paused" as never })).toThrow();
    expect(dbGetChannel("bad-mode")).toBeNull();
  });

  it("adds the mode column to a channels table that predates it, and old rows read as active", () => {
    const db = getDb();
    db.exec(`
      DROP TABLE channels;
      CREATE TABLE channels (
        name         TEXT PRIMARY KEY,
        provider     TEXT NOT NULL,
        enabled      INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
        credential_connection TEXT,
        defaults     TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL,
        deleted_at   INTEGER
      );
      INSERT INTO channels (name, provider, enabled, credential_connection, created_at, updated_at)
      VALUES ('old-slack', 'slack', 1, 'old-slack-secret', 1, 1);
    `);

    closeRouterDb();
    const reopened = getDb();

    const columns = reopened.prepare("PRAGMA table_info(channels)").all() as Array<{
      name: string;
      dflt_value: string;
    }>;
    expect(columns.find((column) => column.name === "mode")?.dflt_value).toBe("'active'");
    expect(dbGetChannel("old-slack")).toMatchObject({ provider: "slack", mode: "active" });
    expect(dbUpdateChannel("old-slack", { mode: "shadow" }).mode).toBe("shadow");
    expect(() => reopened.exec("UPDATE channels SET mode = 'paused' WHERE name = 'old-slack'")).toThrow();
  });

  it("backfills legacy Slack instances into channel configs without overwriting explicit channels", () => {
    dbUpsertInstance({ name: "legacy-slack", channel: "slack" });
    dbUpsertInstance({
      name: "legacy-slack-disabled",
      channel: "slack",
      enabled: false,
      defaults: { credentials: { slackConnection: "legacy-slack-secret" } },
    });
    dbUpsertInstance({ name: "legacy-whatsapp", channel: "whatsapp" });
    dbUpsertInstance({ name: "legacy-slack-deleted", channel: "slack" });
    dbDeleteInstance("legacy-slack-deleted");
    dbUpsertInstance({ name: "deleted-channel-slack", channel: "slack" });
    dbUpsertChannel({
      name: "deleted-channel-slack",
      provider: "slack",
      credentialConnection: "deleted-channel-secret",
    });
    dbDeleteChannel("deleted-channel-slack");

    dbUpsertInstance({
      name: "configured-slack",
      channel: "slack",
      defaults: { slackCredentialConnection: "legacy-connection" },
    });
    const configured = dbUpsertChannel({
      name: "configured-slack",
      provider: "slack",
      enabled: false,
      credentialConnection: "explicit-connection",
      defaults: { subscriptionScope: "chat_and_thread" },
    });

    closeRouterDb();
    getDb();

    expect(dbGetChannel("legacy-slack")).toMatchObject({
      name: "legacy-slack",
      provider: "slack",
      enabled: true,
      credentialConnection: "legacy-slack",
    });
    expect(dbGetChannel("legacy-slack")?.defaults).toBeUndefined();
    expect(dbGetChannel("legacy-slack-disabled")).toMatchObject({
      name: "legacy-slack-disabled",
      provider: "slack",
      enabled: false,
      credentialConnection: "legacy-slack-secret",
    });
    expect(dbGetChannel("legacy-whatsapp")).toBeNull();
    expect(dbGetChannel("legacy-slack-deleted")).toBeNull();
    expect(dbGetChannel("deleted-channel-slack")).toBeNull();
    expect(dbGetChannel("configured-slack")).toEqual(configured);

    const firstPass = dbListChannels();
    closeRouterDb();
    getDb();
    expect(dbListChannels()).toEqual(firstPass);
  });

  it("names backfilled Slack channels whose broker connection is missing or disabled", () => {
    const missing = warnBackfilledSlackChannelsWithoutConnection(
      [
        { name: "slack-a", credentialConnection: "slack-a", enabled: true },
        { name: "slack-b", credentialConnection: "slack-b", enabled: true },
        { name: "slack-c", credentialConnection: "slack-c", enabled: true },
        { name: "slack-off", credentialConnection: "slack-off", enabled: false },
        { name: "slack-bad", credentialConnection: "bad id", enabled: true },
      ],
      (_provider, connection) => {
        if (connection === "slack-a") return { status: "active" };
        if (connection === "slack-b") return { status: "disabled" };
        if (connection === "bad id") throw new Error("invalid connection");
        return null;
      },
    );
    expect(missing).toEqual(["slack-b", "slack-c", "slack-bad"]);
  });
});

describe("mcp registry schema", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-mcp-schema-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("creates the MCP tables, refuses rows outside their grammar and cascades attachments", () => {
    const db = getDb();
    const now = Date.now();
    const insert = db.prepare(
      "INSERT INTO mcp_servers (name, transport, url_display, command, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insert.run("github", "http", "https://mcp.example.com/mcp", null, now, now);
    // A transport row must carry exactly its own target, and enums are checked.
    expect(() => insert.run("both", "http", "https://h.example", "cmd", now, now)).toThrow();
    expect(() => insert.run("none", "stdio", null, null, now, now)).toThrow();
    expect(() => insert.run("odd", "websocket", "wss://h.example", null, now, now)).toThrow();
    // url_secret defaults to 0 and holds only 0 or 1.
    expect(db.prepare("SELECT url_secret FROM mcp_servers WHERE name = 'github'").get()).toEqual({ url_secret: 0 });
    expect(() => db.prepare("UPDATE mcp_servers SET url_secret = 2 WHERE name = 'github'").run()).toThrow();

    db.prepare("INSERT INTO mcp_agent_servers (agent_id, server, created_at) VALUES ('main', 'github', ?)").run(now);
    const attachment = db.prepare("SELECT audience, uploads FROM mcp_agent_servers").get() as {
      audience: string;
      uploads: number;
    };
    expect(attachment).toEqual({ audience: "operator", uploads: 0 });
    expect(() =>
      db.prepare("INSERT INTO mcp_agent_servers (agent_id, server, created_at) VALUES ('main', 'missing', ?)").run(now),
    ).toThrow();

    db.prepare("DELETE FROM mcp_servers WHERE name = 'github'").run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_agent_servers").get()).toEqual({ n: 0 });
  });

  it("creates the background MCP call table with its state and outcome grammar, outliving its server", () => {
    const db = getDb();
    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO mcp_calls
        (id, server, tool, agent_id, session_name, surface, detach_reason, state, expires_at, created_at, updated_at)
        VALUES (?, 'console', 'publish', 'main', 'main-session', 'cli', 'task', ?, ?, ?, ?)`,
    );
    insert.run("mc_1", "task", now + 1_000, now, now);
    expect(
      db.prepare("SELECT state, outcome, origin_json, input_rounds, delivery_attempts FROM mcp_calls").get(),
    ).toEqual({ state: "task", outcome: null, origin_json: "{}", input_rounds: 0, delivery_attempts: 0 });
    // No foreign key: a call of an unregistered server keeps its row (its result is discarded, not lost).
    expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_servers WHERE name = 'console'").get()).toEqual({ n: 0 });
    expect(() => insert.run("mc_2", "maybe", now + 1_000, now, now)).toThrow();
    expect(() => db.prepare("UPDATE mcp_calls SET outcome = 'unknown'").run()).toThrow();
    expect(() => db.prepare("UPDATE mcp_calls SET detach_reason = 'other'").run()).toThrow();
    db.prepare("UPDATE mcp_calls SET state = 'delivered', outcome = 'lost'").run();
    expect(db.prepare("SELECT state, outcome FROM mcp_calls").get()).toEqual({ state: "delivered", outcome: "lost" });

    db.prepare(
      "INSERT INTO mcp_server_rate_limits (server, limited_at, limited_until, method) VALUES ('console', ?, ?, 'tasks')",
    ).run(now, now + 30_000);
    expect(db.prepare("SELECT method FROM mcp_server_rate_limits").get()).toEqual({ method: "tasks" });
  });

  it("creates the elicitation request table with its own status and mode grammar", () => {
    const db = getDb();
    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO mcp_elicitation_requests
        (id, account_id, chat_id, user_id, contact_id, server, tool, mode, request_json, created_at, expires_at)
        VALUES (?, 'ws', 'C0ABC123', 'U0OWNER1', 'c_owner', 'console', 'write_row', ?, '{"fields":[]}', ?, ?)`,
    );
    insert.run("sme_1", "form", now, now + 1_000);
    expect(db.prepare("SELECT status, view_id, settled_at FROM mcp_elicitation_requests").get()).toEqual({
      status: "open",
      view_id: null,
      settled_at: null,
    });
    // Only the two modes and the six states this flow uses.
    expect(() => insert.run("sme_2", "sampling", now, now + 1_000)).toThrow();
    expect(() => db.prepare("UPDATE mcp_elicitation_requests SET status = 'maybe'").run()).toThrow();
    db.prepare("UPDATE mcp_elicitation_requests SET status = 'answered', settled_at = ?").run(now + 1);
    expect(db.prepare("SELECT status FROM mcp_elicitation_requests").get()).toEqual({ status: "answered" });
  });
});

describe("agent model preset persistence", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-agent-preset-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("round-trips model_preset_id and keeps direct model and preset mutually exclusive", () => {
    createRuntimeModelPreset({ id: "fast-sonnet", provider: "anthropic", model: "sonnet" });

    const withPreset = dbCreateAgent({ id: "dev", cwd: "/tmp/ravi-dev", modelPresetId: "fast-sonnet" });
    expect(withPreset.modelPresetId).toBe("fast-sonnet");
    expect(withPreset.model).toBeUndefined();
    expect(dbGetAgent("dev")?.modelPresetId).toBe("fast-sonnet");

    // Writing a direct model clears the preset in the same update.
    const direct = dbUpdateAgent("dev", { model: "opus", modelPresetId: null });
    expect(direct.model).toBe("opus");
    expect(direct.modelPresetId).toBeUndefined();
    const afterDirect = dbGetAgent("dev");
    expect(afterDirect?.model).toBe("opus");
    expect(afterDirect?.modelPresetId).toBeUndefined();

    // Assigning a preset clears the direct model in the same update.
    const rePreset = dbUpdateAgent("dev", { modelPresetId: "fast-sonnet", model: null });
    expect(rePreset.modelPresetId).toBe("fast-sonnet");
    expect(rePreset.model).toBeUndefined();
    const afterPreset = dbGetAgent("dev");
    expect(afterPreset?.modelPresetId).toBe("fast-sonnet");
    expect(afterPreset?.model).toBeUndefined();
  });
});

describe("canonical message receipts", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-message-receipt-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("returns stable canonical identity and the latest supplied provider timestamp", () => {
    const chat = dbUpsertChat({
      channel: "slack",
      instanceId: "slack-main",
      platformChatId: "C123",
      chatType: "group",
    });
    const input = {
      chatId: chat.id,
      channel: "slack",
      instanceId: "slack-main",
      providerMessageId: "1713000000.000100",
      rawChatId: "C123",
      actorType: "agent",
      agentId: "main",
      messageType: "text",
      content: { type: "text", text: "hello" },
      providerTimestamp: 1_713_000_000_000,
    } as const;

    const first = dbUpsertChatMessage(input);
    const repeated = dbUpsertChatMessage({ ...input, providerTimestamp: 1_713_000_000_999 });

    expect(first).toMatchObject({
      created: true,
      canonicalMessageId: first.message.id,
      providerMessageId: "1713000000.000100",
      providerTimestamp: 1_713_000_000_000,
    });
    expect(repeated).toMatchObject({
      created: false,
      canonicalMessageId: first.message.id,
      providerMessageId: "1713000000.000100",
      providerTimestamp: 1_713_000_000_999,
    });
  });
});

describe("long read watchdog", () => {
  it("reports an iterator that stays open past the threshold exactly once", async () => {
    const reports: Array<{ state: string; ms: number; sql: string }> = [];
    const source = {
      next: () => ({ done: false, value: 1 }) as IteratorResult<number>,
      return: () => ({ done: true, value: undefined }) as IteratorResult<number>,
      [Symbol.iterator]() {
        return this;
      },
    };
    const tracked = trackReadIterator(source, {
      sql: "SELECT * FROM tasks",
      caller: "test-caller",
      warnMs: 5,
      intervalMs: 2,
      onLongRead: (report) => reports.push({ state: report.state, ms: report.ms, sql: report.sql }),
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.state).toBe("open");
    expect(reports[0]?.sql).toContain("FROM tasks");

    expect(tracked.next().done).toBe(false);
    (tracked as { return?: () => unknown }).return?.();
    expect(reports).toHaveLength(1);
  });

  it("does not report an iterator that closes before the threshold", async () => {
    const reports: unknown[] = [];
    const source = {
      next: () => ({ done: false, value: 1 }) as IteratorResult<number>,
      return: () => ({ done: true, value: undefined }) as IteratorResult<number>,
      [Symbol.iterator]() {
        return this;
      },
    };
    const tracked = trackReadIterator(source, {
      sql: "SELECT 1",
      caller: "test-caller",
      warnMs: 1_000,
      intervalMs: 50,
      onLongRead: (report) => reports.push(report),
    });
    tracked.next();
    (tracked as { return?: () => unknown }).return?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(reports).toHaveLength(0);
  });
});

describe("read watchdog", () => {
  it("reports operations still open after the warn threshold", () => {
    const reports: number[][] = [];
    const watchdog = createReadWatchdog({
      warnMs: 0,
      startTimer: false,
      onLongOperations: (operations) => reports.push(operations.map((operation) => operation.ms)),
    });
    const operation = watchdog.begin("statement", "SELECT 1", "test-caller");
    watchdog.scan(Date.now() + 30_000);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toHaveLength(1);
    watchdog.finish(operation);
    watchdog.scan(Date.now() + 30_000);
    expect(reports).toHaveLength(1);
    watchdog.dispose();
  });

  it("flags a pinned WAL once a mark stalls while the frame count grows", () => {
    const pinned: Array<{ lagFrames: number; marks: number[] }> = [];
    let marks = { mxFrame: 100, backfill: 0, marks: [100] };
    const watchdog = createReadWatchdog({
      dbPath: "/tmp/fake-read-watchdog.db",
      marksReader: () => marks,
      startTimer: false,
      onLongOperations: () => {},
      onPinnedWal: (report) => pinned.push({ lagFrames: report.lagFrames, marks: report.marks }),
    });
    const start = 1_000_000;
    watchdog.scan(start);
    marks = { mxFrame: 700, backfill: 0, marks: [100] };
    watchdog.scan(start + 5_000);
    expect(pinned).toHaveLength(0);
    marks = { mxFrame: 900, backfill: 0, marks: [100] };
    watchdog.scan(start + 30_000);
    expect(pinned).toHaveLength(1);
    expect(pinned[0]?.lagFrames).toBe(800);
    expect(pinned[0]?.marks).toEqual([100]);
    watchdog.dispose();
  });
});

describe("read watchdog checkpoint probe", () => {
  it("flags a passive checkpoint that stays busy while the log grows", () => {
    const pinned: number[] = [];
    let probe = { busy: 1, log: 1200, checkpointed: 0 };
    const watchdog = createReadWatchdog({
      startTimer: false,
      checkpointProbe: () => probe,
      onLongOperations: () => {},
      onPinnedWal: (report) => pinned.push(report.lagFrames),
    });
    const start = 1_000_000;
    watchdog.scan(start);
    probe = { busy: 1, log: 1400, checkpointed: 0 };
    watchdog.scan(start + 5_000);
    expect(pinned).toHaveLength(0);
    probe = { busy: 0, log: 1700, checkpointed: 0 };
    watchdog.scan(start + 30_000);
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toBe(1700);
    watchdog.dispose();
  });
});

describe("settings compare-and-delete", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-settings-compare-delete-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("deletes a setting only while it still holds the value the caller read", () => {
    dbSetSetting("test.compare-and-delete", "first");

    // A value another writer saved in the meantime is left alone.
    dbSetSetting("test.compare-and-delete", "second");
    expect(dbDeleteSettingIfValue("test.compare-and-delete", "first")).toBe(false);
    expect(dbGetSetting("test.compare-and-delete")).toBe("second");

    // The caller that read the current value removes it, once.
    expect(dbDeleteSettingIfValue("test.compare-and-delete", "second")).toBe(true);
    expect(dbGetSetting("test.compare-and-delete")).toBeNull();
    expect(dbDeleteSettingIfValue("test.compare-and-delete", "second")).toBe(false);
  });

  it("does not touch other settings", () => {
    dbSetSetting("test.keeps", "value");
    dbSetSetting("test.removed", "value");

    expect(dbDeleteSettingIfValue("test.removed", "value")).toBe(true);
    expect(dbGetSetting("test.keeps")).toBe("value");
    expect(dbDeleteSettingIfValue("test.missing", "value")).toBe(false);
  });
});

// Spec permissions/break-glass, "sinks": dbUpdateAgent is where every writer of
// agent runtime permissions lands, so a hypothetical new writer is refused too.
describe("agent defaults break-glass sink", () => {
  let sinkStateDir: string | null = null;

  beforeEach(async () => {
    sinkStateDir = await createIsolatedRaviState("ravi-router-break-glass-sink-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(sinkStateDir);
    sinkStateDir = null;
  });

  const adminAgent: ToolContext = {
    contextId: "ctx_sink",
    agentId: "sink-admin",
    sessionKey: "agent:sink-admin:main",
    sessionName: "sink-admin-main",
    context: {
      contextId: "ctx_sink",
      contextKey: "rctx_sink",
      kind: "agent-runtime",
      agentId: "sink-admin",
      sessionKey: "agent:sink-admin:main",
      sessionName: "sink-admin-main",
      capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
      createdAt: 0,
    },
  };

  function refused(fn: () => unknown): unknown {
    try {
      fn();
    } catch (error) {
      return error;
    }
    return null;
  }

  it("refuses raising another agent from an agent turn, in either stored form", () => {
    dbCreateAgent({ id: "sink-victim", cwd: "/tmp" });
    runWithContext(adminAgent, () => {
      expect(
        refused(() => dbUpdateAgent("sink-victim", { defaults: { runtimePermissions: { profile: "Full-Access" } } })),
      ).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
      expect(
        refused(() => dbUpdateAgent("sink-victim", { defaults: { runtimePermissions: "full-access" } })),
      ).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
      expect(
        refused(() =>
          dbUpdateAgent("sink-victim", {
            defaults: { runtimePermissions: { profile: "explicit-only", capabilities: ["execute:executable:*"] } },
          }),
        ),
      ).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
      dbUpdateAgent("sink-victim", { defaults: { tts_voice: "abc" } });
    });
    // A stored chat-only config confers nothing, so it does not count as already break-glass.
    dbUpdateAgent("sink-victim", {
      defaults: { runtimePermissions: { profile: "chat-only", capabilities: ["admin:system:*"] } },
    });
    runWithContext(adminAgent, () => {
      expect(
        refused(() => dbUpdateAgent("sink-victim", { defaults: { runtimePermissions: { profile: "full-access" } } })),
      ).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
    });
    expect(JSON.stringify(dbGetAgent("sink-victim")?.defaults ?? {})).not.toContain("ull-");

    // B4: planting dormant break-glass (chat-only with admin:system:*) is refused from an agent turn.
    dbCreateAgent({ id: "sink-plant", cwd: "/tmp" });
    runWithContext(adminAgent, () => {
      expect(
        refused(() =>
          dbUpdateAgent("sink-plant", {
            defaults: { runtimePermissions: { profile: "chat-only", capabilities: ["admin:system:*"] } },
          }),
        ),
      ).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
    });
    expect(JSON.stringify(dbGetAgent("sink-plant")?.defaults ?? {})).not.toContain("admin");

    // A dormant one already stored (by the operator) is not woken by an agent, but can be adjusted.
    dbUpdateAgent("sink-plant", {
      defaults: { runtimePermissions: { profile: "chat-only", capabilities: ["admin:system:*"] } },
    });
    runWithContext(adminAgent, () => {
      expect(
        refused(() =>
          dbUpdateAgent("sink-plant", {
            defaults: { runtimePermissions: { profile: "bootstrap", capabilities: ["admin:system:*"] } },
          }),
        ),
      ).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
      dbUpdateAgent("sink-plant", {
        defaults: {
          tts_voice: "abc",
          runtimePermissions: { profile: "chat-only", capabilities: ["admin:system:*"] },
        },
      });
    });
    expect(JSON.stringify(dbGetAgent("sink-plant")?.defaults ?? {})).toContain("tts_voice");

    dbUpdateAgent("sink-victim", { defaults: { runtimePermissions: { profile: "full-access" } } });
    expect(JSON.stringify(dbGetAgent("sink-victim")?.defaults ?? {})).toContain("full-access");
  });
});

// Review N9: ensureAgentDefaultsCapability writes agents.defaults by SQL,
// outside dbUpdateAgent, so it runs the same break-glass rule.
describe("agent defaults capability writer keeps the break-glass rule", () => {
  let writerStateDir: string | null = null;

  beforeEach(async () => {
    writerStateDir = await createIsolatedRaviState("ravi-router-defaults-writer-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(writerStateDir);
    writerStateDir = null;
  });

  it("refuses a break-glass capability from an agent turn and keeps view capabilities", () => {
    dbCreateAgent({ id: "writer-victim", cwd: "/tmp" });
    const agentTurn: ToolContext = {
      contextId: "ctx_writer",
      agentId: "writer-admin",
      sessionKey: "agent:writer-admin:main",
      sessionName: "writer-admin-main",
      context: {
        contextId: "ctx_writer",
        contextKey: "rctx_writer",
        kind: "agent-runtime",
        agentId: "writer-admin",
        sessionKey: "agent:writer-admin:main",
        sessionName: "writer-admin-main",
        capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
        createdAt: 0,
      },
    };
    runWithContext(agentTurn, () => {
      let error: unknown = null;
      try {
        ensureAgentDefaultsCapability(getDb(), "writer-victim", {
          permission: "admin",
          objectType: "system",
          objectId: "*",
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
      expect(
        ensureAgentDefaultsCapability(getDb(), "writer-victim", {
          permission: "view",
          objectType: "agent",
          objectId: "*",
        }),
      ).toBe(true);
    });
    expect(JSON.stringify(dbGetAgent("writer-victim")?.defaults ?? {})).not.toContain("admin");
  });
});

describe("active contacts per session (authority parity report)", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-active-contacts-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("lists contacts seen since a time, with each session's agent; agents and old activity are left out", () => {
    const now = Date.now();
    dbCreateAgent({ id: "agent-a", cwd: "/tmp/ravi-agent-a" });
    dbCreateAgent({ id: "agent-b", cwd: "/tmp/ravi-agent-b" });
    getOrCreateSession("agent:agent-a:main", "agent-a", "/tmp/ravi-agent-a", { name: "agent-a-main" });
    getOrCreateSession("agent:agent-b:main", "agent-b", "/tmp/ravi-agent-b", { name: "agent-b-main" });
    dbUpsertSessionParticipant({
      sessionKey: "agent:agent-a:main",
      ownerType: "contact",
      ownerId: "c-1",
      seenAt: now - DAY,
    });
    dbUpsertSessionParticipant({
      sessionKey: "agent:agent-b:main",
      ownerType: "contact",
      ownerId: "c-1",
      seenAt: now - 2 * DAY,
    });
    dbUpsertSessionParticipant({
      sessionKey: "agent:agent-a:main",
      ownerType: "contact",
      ownerId: "c-old",
      seenAt: now - 40 * DAY,
    });
    dbUpsertSessionParticipant({
      sessionKey: "agent:agent-a:main",
      ownerType: "agent",
      ownerId: "agent-b",
      seenAt: now - DAY,
    });

    expect(dbListActiveContactSessions(now - 30 * DAY)).toEqual([
      { contactId: "c-1", sessionKey: "agent:agent-a:main", agentId: "agent-a", lastSeenAt: now - DAY },
      { contactId: "c-1", sessionKey: "agent:agent-b:main", agentId: "agent-b", lastSeenAt: now - 2 * DAY },
    ]);
  });
});

describe("channel shadow tables", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-shadow-tables-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const observation = (
    source: "native" | "reference",
    messageKey: string,
    observedAt: number,
    fingerprintJson = "{}",
  ) => ({
    account: "luis",
    source,
    messageKey,
    fingerprintJson,
    observedAt,
  });

  it("keeps the first observation of a source and message key; the other source and other keys are distinct", () => {
    expect(dbRecordShadowObservation(observation("native", "luis:55:a", 100, '{"v":1}'))).toBe(true);
    expect(dbRecordShadowObservation(observation("native", "luis:55:a", 200, '{"v":2}'))).toBe(false);
    expect(dbRecordShadowObservation(observation("reference", "luis:55:a", 150))).toBe(true);
    expect(dbRecordShadowObservation(observation("native", "luis:55:b", 120))).toBe(true);

    const rows = dbListShadowObservations("luis", 0);
    expect(rows.map((r) => [r.source, r.messageKey, r.observedAt])).toEqual([
      ["native", "luis:55:a", 100],
      ["native", "luis:55:b", 120],
      ["reference", "luis:55:a", 150],
    ]);
    expect(rows[0]?.fingerprintJson).toBe('{"v":1}');
  });

  it("lists one account since a time, and prunes only what is older than the cutoff", () => {
    dbRecordShadowObservation(observation("native", "luis:55:old", 100));
    dbRecordShadowObservation(observation("native", "luis:55:new", 300));
    dbRecordShadowObservation({ ...observation("native", "other:55:x", 300), account: "other" });

    expect(dbListShadowObservations("luis", 200).map((r) => r.messageKey)).toEqual(["luis:55:new"]);
    expect(dbPruneShadowObservations(200)).toBe(1);
    expect(dbListShadowObservations("luis", 0).map((r) => r.messageKey)).toEqual(["luis:55:new"]);
    expect(dbListShadowObservations("other", 0)).toHaveLength(1);
  });

  it("keeps one verdict per account and the last write wins", () => {
    expect(dbGetShadowVerdict("luis")).toBeNull();
    dbSaveShadowVerdict({ account: "luis", passed: false, reportJson: '{"n":1}', generatedAt: 10 });
    dbSaveShadowVerdict({ account: "luis", passed: true, reportJson: '{"n":2}', generatedAt: 20 });
    dbSaveShadowVerdict({ account: "other", passed: false, reportJson: "{}", generatedAt: 5 });

    expect(dbGetShadowVerdict("luis")).toEqual({
      account: "luis",
      passed: true,
      reportJson: '{"n":2}',
      generatedAt: 20,
    });
    expect(dbGetShadowVerdict("other")?.passed).toBe(false);
  });
});
