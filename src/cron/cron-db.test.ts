import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getDb } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  dbCreateCronJob,
  dbDeferShellJobForOwner,
  dbGetCronJob,
  dbMarkJobDispatched,
  dbRecordJobOutcome,
  dbUpdateCronJob,
  dbUpdateJobState,
} from "./cron-db.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-cron-db-test-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("dbUpdateCronJob", () => {
  it("persists shell execution fields", () => {
    const created = dbCreateCronJob({
      name: `test-shell-cron-${Date.now()}`,
      schedule: { type: "every", every: 60_000 },
      message: "",
      executionType: "shell",
      shellCommand: "printf ok",
      shellTimeoutMs: 30_000,
      shellEnvFile: "/tmp/job.env",
      onError: "notify-session:ops",
    });

    const reloaded = dbGetCronJob(created.id);
    expect(reloaded).toMatchObject({
      executionType: "shell",
      message: "",
      shellCommand: "printf ok",
      shellTimeoutMs: 30_000,
      shellEnvFile: "/tmp/job.env",
      onError: "notify-session:ops",
    });
  });

  it("clears nullable fields when explicitly updated to undefined", () => {
    const created = dbCreateCronJob({
      name: `test-cron-${Date.now()}`,
      schedule: { type: "every", every: 60_000 },
      message: "noop",
      agentId: "test-agent",
      accountId: "test-account",
      description: "test description",
      replySession: "agent:main:main",
      sessionTarget: "main",
    });

    const updated = dbUpdateCronJob(created.id, {
      accountId: undefined,
      description: undefined,
      replySession: undefined,
      shellCommand: undefined,
      shellTimeoutMs: undefined,
      shellEnvFile: undefined,
      onError: undefined,
    });

    expect(updated.accountId).toBeUndefined();
    expect(updated.description).toBeUndefined();
    expect(updated.replySession).toBeUndefined();
    expect(updated.shellCommand).toBeUndefined();
    expect(updated.shellTimeoutMs).toBeUndefined();
    expect(updated.shellEnvFile).toBeUndefined();
    expect(updated.onError).toBeUndefined();

    const reloaded = dbGetCronJob(created.id);
    expect(reloaded?.accountId).toBeUndefined();
    expect(reloaded?.description).toBeUndefined();
    expect(reloaded?.replySession).toBeUndefined();
    expect(reloaded?.shellCommand).toBeUndefined();
    expect(reloaded?.shellTimeoutMs).toBeUndefined();
    expect(reloaded?.shellEnvFile).toBeUndefined();
    expect(reloaded?.onError).toBeUndefined();
  });
});

describe("cron owner principal", () => {
  it("persists the owner set at creation and leaves legacy jobs NULL", () => {
    const owned = dbCreateCronJob({
      name: `test-owner-cron-${Date.now()}`,
      schedule: { type: "every", every: 60_000 },
      message: "noop",
      ownerPrincipal: "operator",
    });
    const legacy = dbCreateCronJob({
      name: `test-owner-legacy-${Date.now()}`,
      schedule: { type: "every", every: 60_000 },
      message: "noop",
    });

    expect(dbGetCronJob(owned.id)?.ownerPrincipal).toBe("operator");
    expect(dbGetCronJob(legacy.id)?.ownerPrincipal).toBeUndefined();
    const raw = getDb().prepare("SELECT owner_principal FROM cron_jobs WHERE id = ?").get(legacy.id) as {
      owner_principal: string | null;
    };
    expect(raw.owner_principal).toBeNull();
  });

  it("updates the owner when the job is re-owned", () => {
    const created = dbCreateCronJob({
      name: `test-owner-update-${Date.now()}`,
      schedule: { type: "every", every: 60_000 },
      message: "noop",
      ownerPrincipal: "operator",
    });

    const updated = dbUpdateCronJob(created.id, { ownerPrincipal: "contact:c_bob" });

    expect(updated.ownerPrincipal).toBe("contact:c_bob");
    expect(dbGetCronJob(created.id)?.ownerPrincipal).toBe("contact:c_bob");
  });
});

describe("agent job dispatch and outcome state", () => {
  it("dbMarkJobDispatched advances the schedule and clears the previous outcome", () => {
    const created = dbCreateCronJob({
      name: `test-dispatch-${Date.now()}`,
      schedule: { type: "every", every: 60_000 },
      message: "noop",
    });

    dbUpdateJobState(created.id, {
      lastRunAt: 1_000,
      lastStatus: "ok",
      lastDurationMs: 12,
      nextRunAt: 61_000,
      lastExitCode: 0,
    });

    dbMarkJobDispatched(created.id, { lastRunAt: 61_000, nextRunAt: 121_000 });

    const job = dbGetCronJob(created.id);
    expect(job?.lastRunAt).toBe(61_000);
    expect(job?.nextRunAt).toBe(121_000);
    expect(job?.lastStatus).toBeUndefined();
    expect(job?.lastError).toBeUndefined();
    expect(job?.lastDurationMs).toBeUndefined();
    expect(job?.lastExitCode).toBeUndefined();
  });

  it("dbRecordJobOutcome writes the turn result without touching the schedule", () => {
    const created = dbCreateCronJob({
      name: `test-outcome-${Date.now()}`,
      schedule: { type: "every", every: 60_000 },
      message: "noop",
    });

    dbMarkJobDispatched(created.id, { lastRunAt: 5_000, nextRunAt: 65_000 });

    expect(
      dbRecordJobOutcome(created.id, {
        lastStatus: "error",
        lastError: "400 model not supported",
        lastDurationMs: 2_345,
      }),
    ).toBe(true);

    const failed = dbGetCronJob(created.id);
    expect(failed).toMatchObject({
      lastRunAt: 5_000,
      nextRunAt: 65_000,
      lastStatus: "error",
      lastError: "400 model not supported",
      lastDurationMs: 2_345,
    });

    expect(dbRecordJobOutcome(created.id, { lastStatus: "ok", lastDurationMs: 900 })).toBe(true);
    const recovered = dbGetCronJob(created.id);
    expect(recovered?.lastStatus).toBe("ok");
    expect(recovered?.lastError).toBeUndefined();
    expect(recovered?.lastDurationMs).toBe(900);
  });

  it("dbRecordJobOutcome reports false for jobs that no longer exist", () => {
    expect(dbRecordJobOutcome("missing-job", { lastStatus: "ok" })).toBe(false);
  });
});

describe("dbDeferShellJobForOwner", () => {
  const shellJob = (ownerPrincipal: string, enabled = true) => {
    const job = dbCreateCronJob({
      name: `defer-${Math.random().toString(36).slice(2)}`,
      schedule: { type: "every", every: 600_000 },
      message: "",
      executionType: "shell",
      shellCommand: "true",
      ownerPrincipal,
    });
    dbUpdateJobState(job.id, { lastRunAt: 123, lastStatus: "ok", nextRunAt: 1_000 });
    if (!enabled) dbUpdateCronJob(job.id, { enabled: false });
    return dbGetCronJob(job.id)!;
  };

  it("pushes a due enabled shell job back without recording a run or disabling it", () => {
    const job = shellJob("contact:c_luis");
    expect(dbDeferShellJobForOwner(job, 5_000)).toBe(true);
    const after = dbGetCronJob(job.id)!;
    expect(after.nextRunAt).toBe(5_000);
    expect(after.enabled).toBe(true);
    expect(after.lastRunAt).toBe(123);
    expect(after.lastStatus).toBe("ok");
  });

  it("only moves the next run later", () => {
    const job = shellJob("contact:c_luis");
    expect(dbDeferShellJobForOwner(job, 1_000)).toBe(false);
    expect(dbDeferShellJobForOwner(job, 500)).toBe(false);
    expect(dbGetCronJob(job.id)?.nextRunAt).toBe(1_000);
  });

  it("does nothing when the owner changed since it was read", () => {
    const job = shellJob("contact:c_luis");
    dbUpdateCronJob(job.id, { ownerPrincipal: "operator" });
    expect(dbDeferShellJobForOwner(job, 5_000)).toBe(false);
    expect(dbGetCronJob(job.id)?.nextRunAt).toBe(1_000);
  });

  it("does nothing to a disabled job", () => {
    const job = shellJob("contact:c_luis", false);
    expect(dbDeferShellJobForOwner(job, 5_000)).toBe(false);
  });
});
