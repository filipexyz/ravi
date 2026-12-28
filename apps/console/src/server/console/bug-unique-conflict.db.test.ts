import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { db, schema } from "@/server/db";
import { runAgainstHeldConflict } from "@/server/db/unique-conflict.test-helpers";

import { createBugReportComment } from "./bug-report-comments";
import { BUG_TRIAGE_API_BASE_ENV, BUG_TRIAGE_API_KEY_ENV } from "./bug-triage-config";
import { ensureBugTriageJob } from "./bug-reports";

// Two requests on one idempotency key (a comment) or one active job (a triage run) both pass the "is it there?" read; the
// loser's INSERT meets the unique index. The code is written for that: it reads what the winner stored and answers with
// it (the comment is reused, the job is the winner's). The violation reaches it wrapped by Drizzle (the driver error is
// the `cause`, the wrapper's own `code` is null), so the check has to read the chain, or the loser answers a server
// error. Each test stops the race at the INSERT: another transaction holds the winner's row, uncommitted. Runs only with
// BUG_TRIAGE_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.BUG_TRIAGE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const reporter = { id: randomUUID(), email: `uniq-bug-${suffix}@example.test` };
const bug = randomUUID();
const triageBug = randomUUID();

describeDb("bug reports: the loser of a race on a unique key", () => {
  const previousEnv = { base: process.env[BUG_TRIAGE_API_BASE_ENV], key: process.env[BUG_TRIAGE_API_KEY_ENV] };

  beforeAll(async () => {
    process.env[BUG_TRIAGE_API_BASE_ENV] = "http://triage.invalid";
    process.env[BUG_TRIAGE_API_KEY_ENV] = "test-key";
    await db.insert(schema.users).values({ id: reporter.id, primaryEmail: reporter.email });
    await db.insert(schema.bugReports).values([
      { id: bug, reporterUserId: reporter.id, title: "Comment race", summary: "Two comments on one key", severity: "low" },
      { id: triageBug, reporterUserId: reporter.id, title: "Triage race", summary: "Two triage runs", severity: "low" },
    ]);
  });

  afterAll(async () => {
    if (previousEnv.base === undefined) delete process.env[BUG_TRIAGE_API_BASE_ENV];
    else process.env[BUG_TRIAGE_API_BASE_ENV] = previousEnv.base;
    if (previousEnv.key === undefined) delete process.env[BUG_TRIAGE_API_KEY_ENV];
    else process.env[BUG_TRIAGE_API_KEY_ENV] = previousEnv.key;
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.targetId, bug));
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.targetId, triageBug));
    await db.delete(schema.bugReports).where(eq(schema.bugReports.id, bug));
    await db.delete(schema.bugReports).where(eq(schema.bugReports.id, triageBug));
    await db.delete(schema.users).where(eq(schema.users.id, reporter.id));
  });

  test("comment: the loser of a race on one idempotency key answers the winner's comment, reused", async () => {
    const idempotencyKey = `race-key-${suffix}`;
    const winner = randomUUID();
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.bugReportComments).values({
          id: winner,
          bugReportId: bug,
          authorUserId: reporter.id,
          source: "cli",
          text: "the winner",
          payloadJson: {},
          idempotencyKey,
        });
      },
      () =>
        createBugReportComment({
          id: bug,
          body: { text: "the loser", payload: {}, source: "cli", idempotencyKey },
          requestId: `req-${randomUUID()}`,
          reporterUserId: reporter.id,
        }),
    );

    expect(settled).toMatchObject({ status: "fulfilled", value: { commentId: winner, reused: true, text: "the winner" } });
    expect(await db.select().from(schema.bugReportComments).where(eq(schema.bugReportComments.bugReportId, bug))).toHaveLength(1);
  });

  test("triage: the loser of a race on the active job answers the winner's job", async () => {
    const winner = randomUUID();
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.bugTriageJobs).values({ id: winner, bugReportId: triageBug, status: "queued", trigger: "manual", requestId: "winner" });
      },
      () => ensureBugTriageJob({ id: triageBug, requestId: `req-${randomUUID()}`, trigger: "manual" }),
    );

    expect(settled).toMatchObject({ status: "fulfilled", value: { triageJob: { id: winner } } });
    expect(await db.select().from(schema.bugTriageJobs).where(eq(schema.bugTriageJobs.bugReportId, triageBug))).toHaveLength(1);
  });
});
