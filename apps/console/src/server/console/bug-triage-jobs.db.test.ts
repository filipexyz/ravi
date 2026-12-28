import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { schema } from "@/server/db";
import { claimBugTriageJobs, runBugTriageJobs } from "./bug-triage-jobs";

// Opt-in, disposable local PostgreSQL ONLY. Creates/drops a dedicated database;
// the production migration for the job table is exercised without customer data.
const url = process.env.BUG_TRIAGE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;
const databaseName = `bug_triage_test_${randomUUID().replaceAll("-", "")}`;
const now = new Date("2026-10-31T12:00:00Z");
let control: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let workerClient: ReturnType<typeof postgres>;
let database: ReturnType<typeof drizzle<typeof schema>>;
let workerDatabase: typeof database;

describeDb("bug triage PostgreSQL claims", () => {
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
      throw new Error("BUG_TRIAGE_TEST_DATABASE_URL must target a disposable local server");
    }
    control = postgres(url!, { max: 1 });
    await control.unsafe(`CREATE DATABASE "${databaseName}"`);
    parsed.pathname = `/${databaseName}`;
    client = postgres(parsed.toString(), { max: 4, prepare: false });
    workerClient = postgres(parsed.toString(), { max: 1, prepare: false, connection: { application_name: databaseName } });
    database = drizzle(client, { schema });
    workerDatabase = drizzle(workerClient, { schema });
    await client`CREATE TABLE bug_reports (id uuid PRIMARY KEY)`;
    const migration = await readFile(new URL("../../../drizzle/0041_bug_triage_jobs.sql", import.meta.url), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) await client.unsafe(statement);
    }
  });

  beforeEach(async () => {
    await client`DELETE FROM bug_reports`;
  });

  afterAll(async () => {
    await workerClient?.end();
    await client?.end();
    if (control) {
      await control.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
      await control.end();
    }
  });

  async function seed(status = "queued", attempts = 0, lockedUntil: Date | null = null) {
    const id = randomUUID();
    const reportId = randomUUID();
    await client`INSERT INTO bug_reports (id) VALUES (${reportId})`;
    await client`INSERT INTO bug_triage_jobs (id, bug_report_id, status, trigger, attempts, locked_until)
      VALUES (${id}, ${reportId}, ${status}, 'create', ${attempts}, ${lockedUntil?.toISOString() ?? null})`;
    return id;
  }

  test("concurrent workers claim each eligible job once and respect the batch bound", async () => {
    for (let index = 0; index < 8; index++) await seed();
    const batches = await Promise.all(Array.from({ length: 6 }, () => claimBugTriageJobs({ limit: 2, now }, database)));
    const ids = batches.flat().map((job) => job.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(batches.every((batch) => batch.length <= 2)).toBe(true);
    const rows = await client`SELECT status, attempts FROM bug_triage_jobs`;
    for (const row of rows) expect(row.attempts).toBe(row.status === "running" ? 1 : 0);
  });

  test("excludes exhausted, completed, running and leased jobs; a retry increments once", async () => {
    const retry = await seed("failed", 4);
    await seed("failed", 5);
    await seed("completed", 1);
    await seed("running", 1, new Date(now.getTime() - 1));
    await seed("queued", 0, new Date(now.getTime() + 60_000));
    const jobs = await claimBugTriageJobs({ limit: 25, now }, database);
    expect(jobs.map((job) => job.id)).toEqual([retry]);
    expect(jobs[0]!.attempts).toBe(5);
  });

  test("stale snapshot cannot reclaim a job after a competing attempt fails", async () => {
    const id = await seed("queued", 4);
    let pending: ReturnType<typeof claimBugTriageJobs> | undefined;
    await client.begin(async (tx) => {
      await tx`SELECT id FROM bug_triage_jobs WHERE id = ${id} FOR UPDATE`;
      pending = claimBugTriageJobs({ limit: 1, now }, workerDatabase);
      // Wait until the real worker UPDATE is blocked on our row lock. Its
      // preceding SELECT observed attempts=4. Commit the rival's failed attempt.
      let blocked = false;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const rows = await client`SELECT 1 FROM pg_stat_activity
          WHERE application_name = ${databaseName} AND wait_event_type = 'Lock'`;
        if (rows.length) { blocked = true; break; }
        await Bun.sleep(10);
      }
      expect(blocked).toBe(true);
      await tx`UPDATE bug_triage_jobs SET status = 'failed', attempts = 5 WHERE id = ${id}`;
    });
    expect(await pending).toEqual([]);
    const [row] = await client`SELECT status, attempts FROM bug_triage_jobs WHERE id = ${id}`;
    expect(row).toMatchObject({ status: "failed", attempts: 5 });
  });

  test("missing engine leaves the entire queued batch untouched", async () => {
    for (let index = 0; index < 30; index++) await seed();
    const before = await client`SELECT * FROM bug_triage_jobs ORDER BY id`;
    const oldBase = process.env.RAVI_BUG_TRIAGE_API_BASE;
    const oldKey = process.env.RAVI_BUG_TRIAGE_API_KEY;
    delete process.env.RAVI_BUG_TRIAGE_API_BASE;
    delete process.env.RAVI_BUG_TRIAGE_API_KEY;
    try {
      await expect(runBugTriageJobs({ limit: 25 }, {
        claim: (input) => claimBugTriageJobs(input, database),
      })).rejects.toMatchObject({ status: 503, payload: { error: "triage_engine_not_configured" } });
      expect(Array.from(await client`SELECT * FROM bug_triage_jobs ORDER BY id`)).toEqual(Array.from(before));
    } finally {
      if (oldBase === undefined) delete process.env.RAVI_BUG_TRIAGE_API_BASE;
      else process.env.RAVI_BUG_TRIAGE_API_BASE = oldBase;
      if (oldKey === undefined) delete process.env.RAVI_BUG_TRIAGE_API_KEY;
      else process.env.RAVI_BUG_TRIAGE_API_KEY = oldKey;
    }
  });
});
