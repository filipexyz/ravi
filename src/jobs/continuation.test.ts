import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { enforceCliCommandAccess } from "../cli/command-access.js";
import { JobsCommands } from "../cli/commands/jobs.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { dispatchRemote } from "../cli/remote-gateway.js";
import { createGatewayHandlerContext, handleGatewayRequest } from "../sdk/gateway/server.js";
import { runWithContext } from "../cli/context.js";
import { dbGetContext, getDb, type ContextRecord } from "../router/router-db.js";
import { createRuntimeContext, resolveRuntimeContext } from "../runtime/context-registry.js";
import { isRuntimeContextLive } from "../runtime/context-liveness.js";
import {
  cleanupIsolatedRaviState,
  createIsolatedRaviState,
  RAVI_RUNTIME_CONTEXT_ENV_KEYS,
} from "../test/ravi-state.js";
import {
  holdTurnContextForLiveJobs,
  JOB_CONTINUATION_DENIED,
  JOB_CONTINUATION_MAX_MS,
  JOB_CONTINUATION_RELEASED_REASON,
  jobContinuationAllowsCommand,
  readJobContinuation,
  recordJobAuthDenial,
  releaseJobContinuation,
  sweepJobContinuations,
} from "./continuation.js";
import { buildJobOutcomeSummary, JobsRunner } from "./runner.js";
import { dbFinishJob, dbGetJob, dbRegisterJob } from "./store.js";

let stateDir: string | null = null;
const savedEnv: Record<string, string | undefined> = {};
let seq = 0;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-job-continuation-test-");
  for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const key of RAVI_RUNTIME_CONTEXT_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function turnContext(): ContextRecord {
  return createRuntimeContext({
    kind: "turn-runtime",
    agentId: "main",
    sessionName: "main",
    capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
    metadata: { authorityMode: "agent-identity" },
    ttlMs: 60_000,
  });
}

function registerJob(contextId: string | null, pid: number | null = process.pid) {
  seq += 1;
  return dbRegisterJob({
    id: `job_cont_${Date.now()}_${seq}`,
    contextId,
    sessionName: "main",
    agentId: "main",
    command: "sleep 600",
    cwd: null,
    logPath: join(tmpdir(), `ravi-job-cont-${Date.now()}-${seq}.log`),
    pid,
  });
}

const alive = () => true;
const dead = () => false;

describe("job continuation: a turn that ends with a running detached job", () => {
  it("holds the turn context for the job instead of revoking it", () => {
    const ctx = turnContext();
    const job = registerJob(ctx.contextId);
    const now = Date.now();

    expect(holdTurnContextForLiveJobs(ctx.contextId, "turn_context_completed", { now, isAlive: alive })).toBe(true);

    const held = dbGetContext(ctx.contextId)!;
    expect(held.revokedAt ?? null).toBeNull();
    expect(held.expiresAt).toBe(now + JOB_CONTINUATION_MAX_MS);
    expect(readJobContinuation(held.metadata)).toMatchObject({
      jobIds: [job.id],
      turnEndedReason: "turn_context_completed",
    });
  });

  it("is dead to every consumer except the CLI command gate", () => {
    const ctx = turnContext();
    registerJob(ctx.contextId);
    holdTurnContextForLiveJobs(ctx.contextId, "turn_context_superseded", { isAlive: alive });

    // Broker, apps, MCP, host tools and child issue resolve keys and check
    // liveness without opting in: for them the held context is revoked.
    expect(resolveRuntimeContext(ctx.contextKey, { touch: false })).toBeNull();
    expect(isRuntimeContextLive(dbGetContext(ctx.contextId)!)).toBe(false);
    // The gateway opts in, and only to reach the command gate.
    expect(resolveRuntimeContext(ctx.contextKey, { touch: false, allowJobContinuation: true })?.contextId).toBe(
      ctx.contextId,
    );
    expect(isRuntimeContextLive(dbGetContext(ctx.contextId)!, Date.now(), { allowJobContinuation: true })).toBe(true);
  });

  it("never holds for an eligibility revocation, a turn with no job, or a dead job", () => {
    const ctx = turnContext();
    registerJob(ctx.contextId);
    expect(holdTurnContextForLiveJobs(ctx.contextId, "turn_actor_no_longer_eligible", { isAlive: alive })).toBe(false);
    expect(holdTurnContextForLiveJobs(ctx.contextId, "turn_context_not_live", { isAlive: alive })).toBe(false);
    expect(holdTurnContextForLiveJobs(ctx.contextId, "turn_context_completed", { isAlive: dead })).toBe(false);

    const other = turnContext();
    expect(holdTurnContextForLiveJobs(other.contextId, "turn_context_completed", { isAlive: alive })).toBe(false);
    expect(readJobContinuation(dbGetContext(ctx.contextId)!.metadata)).toBeNull();
  });

  it("allows the named reads and the job's own commands by id, never by the read label", () => {
    const continuation = { jobIds: ["job_mine"], heldAt: 1, turnEndedReason: "turn_context_completed" };
    const allows = (group: string, command: string, input?: Record<string, unknown>) =>
      jobContinuationAllowsCommand({ group, command, input, continuation });
    expect(allows("contacts", "find")).toBe(true);
    expect(allows("daemon", "status")).toBe(true);
    // Declared `read`, but reads other conversations: not on the list.
    expect(allows("sessions", "read")).toBe(false);
    expect(allows("sessions", "trace")).toBe(false);
    expect(allows("jobs", "finish", { id: "job_mine" })).toBe(true);
    expect(allows("jobs", "tail", { id: "job_mine" })).toBe(true);
    expect(allows("jobs", "finish", { id: "job_someone_else" })).toBe(false);
    expect(allows("jobs", "show", {})).toBe(false);
    expect(allows("jobs", "list")).toBe(false);
    expect(allows("jobs", "kill", { id: "job_mine" })).toBe(false);
    expect(allows("contacts", "tag")).toBe(false);
    expect(jobContinuationAllowsCommand({ group: "contacts", command: "find", continuation: null })).toBe(false);
  });

  it("the CLI gate lets a read through and refuses a write with a typed reason", () => {
    const ctx = turnContext();
    const job = registerJob(ctx.contextId);
    holdTurnContextForLiveJobs(ctx.contextId, "turn_context_completed", { isAlive: alive });
    const record = resolveRuntimeContext(ctx.contextKey, { touch: false, allowJobContinuation: true })!;

    const read = runWithContext({ agentId: "main", context: record }, () =>
      enforceCliCommandAccess({
        group: "contacts",
        command: "find",
        access: { kind: "read", resource: "contacts", action: "find", risk: "low" },
        source: "gateway",
      }),
    );
    expect(read.allowed).toBe(true);

    const write = runWithContext({ agentId: "main", context: record }, () =>
      enforceCliCommandAccess({
        group: "contacts",
        command: "tag",
        access: { kind: "mutate", resource: "contacts", action: "tag", risk: "medium" },
        source: "gateway",
      }),
    );
    expect(write.allowed).toBe(false);
    expect(write.denialDetails).toMatchObject({ reason: JOB_CONTINUATION_DENIED, contextId: ctx.contextId });
    expect(write.errorMessage).toContain("contacts tag");

    const finish = (id: string) =>
      runWithContext({ agentId: "main", context: record }, () =>
        enforceCliCommandAccess({
          group: "jobs",
          command: "finish",
          access: { kind: "mutate", resource: "jobs", action: "finish", risk: "low" },
          input: { id },
          source: "gateway",
        }),
      );
    expect(finish(job.id).allowed).toBe(true);
    expect(finish("job_someone_else").allowed).toBe(false);
  });

  it("releases the context when the last job holding it finishes", () => {
    const ctx = turnContext();
    const first = registerJob(ctx.contextId);
    const second = registerJob(ctx.contextId);
    holdTurnContextForLiveJobs(ctx.contextId, "turn_context_completed", { isAlive: alive });

    dbFinishJob(first.id, { status: "succeeded", exitCode: 0, signal: null });
    expect(dbGetContext(ctx.contextId)!.revokedAt ?? null).toBeNull();

    dbFinishJob(second.id, { status: "succeeded", exitCode: 0, signal: null });
    const revoked = dbGetContext(ctx.contextId)!;
    expect(revoked.revokedAt).toBeGreaterThan(0);
    expect(revoked.metadata?.revocationReason ?? JOB_CONTINUATION_RELEASED_REASON).toBe(
      JOB_CONTINUATION_RELEASED_REASON,
    );
  });

  it("the reconcile sweep releases a continuation whose job died without finish", () => {
    const ctx = turnContext();
    registerJob(ctx.contextId);
    holdTurnContextForLiveJobs(ctx.contextId, "turn_context_completed", { isAlive: alive });

    expect(sweepJobContinuations({ isAlive: alive })).toBe(0);
    expect(sweepJobContinuations({ isAlive: dead })).toBe(1);
    expect(dbGetContext(ctx.contextId)!.revokedAt).toBeGreaterThan(0);
    expect(releaseJobContinuation(ctx.contextId, { isAlive: dead })).toBe(false);
  });

  it("projects only live candidate IDs in creation order and revalidates the marker before releasing", () => {
    const db = getDb();
    const now = Date.now();
    const mark = db.prepare(
      "UPDATE contexts SET metadata_json = ?, created_at = ?, expires_at = ?, revoked_at = ? WHERE context_id = ?",
    );
    const held = '{"jobContinuation":{"jobIds":[]}}';
    let created = 0;
    function seed(metadata: string | null, expiry: number | null, revoked: number | null = null) {
      const { contextId } = turnContext();
      mark.run(metadata, ++created, expiry, revoked, contextId);
      return contextId;
    }
    const first = seed(held, null);
    const escaped = seed(String.raw`{"job\u0043ontinuation":{}}`, 0, 0);
    const last = seed(held, now + 60_000);
    const nested = seed('{"other":{"jobContinuation":{}}}', null);
    const invalid = seed('{"jobContinuation":[]}', null);
    const malformed = seed('{"jobContinuation":', null);
    const expired = seed(held, now - 1);
    const revoked = seed(held, null, now - 1);
    const ordinary = seed('{"other":true}', null);
    seed(null, null);

    const prepare = spyOn(db, "prepare");
    let sql: string;
    try {
      expect(sweepJobContinuations({ isAlive: dead })).toBe(3);
      sql = prepare.mock.calls.find(([query]) => query.includes("FROM contexts"))![0];
    } finally {
      prepare.mockRestore();
    }
    for (const id of [first, escaped, last]) expect(dbGetContext(id)?.revokedAt).toBeGreaterThan(0);
    for (const id of [nested, invalid, malformed, expired, ordinary])
      expect(dbGetContext(id)?.revokedAt).toBeUndefined();
    expect(dbGetContext(revoked)?.revokedAt).toBe(now - 1);

    // Replay the selection at its original cutoff, before the sweep's revocations.
    const ids = db.prepare(sql).all(now - 1, now - 1, '"jobContinuation"');
    expect(ids).toEqual([malformed, invalid, nested, last, escaped, first].map((context_id) => ({ context_id })));
  });

  it("charges a refused poll only to its caller, independently of exit and delivery", async () => {
    const ctx = turnContext();
    const publisher = registerJob(ctx.contextId);
    const poller = registerJob(ctx.contextId);
    holdTurnContextForLiveJobs(ctx.contextId, "turn_context_completed", { isAlive: alive });
    const gateway = createGatewayHandlerContext({ registry: buildRegistry([JobsCommands]) });
    const previous = process.env.RAVI_DETACHED_JOB_ID;
    const poll = async () => {
      const result = await dispatchRemote({
        config: { url: "http://fixture.local", source: "env" },
        contextKey: ctx.contextKey,
        groupSegments: ["jobs"],
        command: "list",
        body: {},
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          if (typeof url !== "string") throw new Error("expected a CLI URL string");
          const response = await handleGatewayRequest(new Request(url, init), gateway);
          if (!response) throw new Error("missing fixture route");
          return response;
        }) as typeof fetch,
      });
      expect(result.status).toBe(403);
      expect(result.body).toContain(JOB_CONTINUATION_DENIED);
    };
    try {
      delete process.env.RAVI_DETACHED_JOB_ID;
      await poll();
      process.env.RAVI_DETACHED_JOB_ID = "invalid\nheader";
      await poll();
      process.env.RAVI_DETACHED_JOB_ID = poller.id;
      await poll();
    } finally {
      if (previous === undefined) delete process.env.RAVI_DETACHED_JOB_ID;
      else process.env.RAVI_DETACHED_JOB_ID = previous;
    }
    for (const job of [publisher, poller]) dbFinishJob(job.id, { status: "succeeded", exitCode: 0, signal: null });
    expect(dbGetJob(publisher.id)).toMatchObject({ status: "succeeded", exitCode: 0, authDenials: 0 });
    expect(dbGetJob(poller.id)).toMatchObject({ status: "failed", exitCode: 0, authDenials: 1 });
    const runner = new JobsRunner({
      notifySession: async (job) => {
        if (job.id === publisher.id) throw new Error("fixture delivery failed");
      },
    });
    await runner.handleJobFinished(publisher.id);
    await runner.handleJobFinished(poller.id);
    expect(dbGetJob(publisher.id)).toMatchObject({
      status: "succeeded",
      deliveryState: "pending",
      deliveryAttempts: 1,
    });
    expect(dbGetJob(poller.id)).toMatchObject({ status: "failed", deliveryState: "notified" });
  });

  it("a job whose ravi call was refused closes failed with the reason, even on exit 0", () => {
    const ctx = turnContext();
    const job = registerJob(ctx.contextId);
    expect(recordJobAuthDenial(ctx.contextId, job.id, "contacts tag", JOB_CONTINUATION_DENIED)).toBe(1);

    dbFinishJob(job.id, { status: "succeeded", exitCode: 0, signal: null });
    const finished = dbGetJob(job.id)!;
    expect(finished.status).toBe("failed");
    expect(finished.exitCode).toBe(0);
    expect(finished.authDenials).toBe(1);
    expect(buildJobOutcomeSummary(finished)).toContain("foram recusadas porque o turno que o lançou terminou");
    expect(buildJobOutcomeSummary(finished)).toContain("contacts tag");
  });

  it("never guesses from the context, follows a foreign id or changes a finished job", () => {
    const ctx = turnContext();
    const job = registerJob(ctx.contextId);
    const foreign = registerJob(turnContext().contextId);
    const refuse = (id?: string) => recordJobAuthDenial(ctx.contextId, id, "jobs list", JOB_CONTINUATION_DENIED);
    expect(refuse()).toBe(0);
    expect(refuse("job_missing")).toBe(0);
    expect(refuse(foreign.id)).toBe(0);
    dbFinishJob(job.id, { status: "succeeded", exitCode: 0, signal: null });
    expect(refuse(job.id)).toBe(0);
    expect(dbGetJob(job.id)?.authDenials).toBe(0);
    expect(dbGetJob(foreign.id)?.authDenials).toBe(0);
  });

  it("a job without refusals keeps its real outcome", () => {
    const ctx = turnContext();
    const job = registerJob(ctx.contextId);
    dbFinishJob(job.id, { status: "succeeded", exitCode: 0, signal: null });
    const finished = dbGetJob(job.id)!;
    expect(finished.status).toBe("succeeded");
    expect(buildJobOutcomeSummary(finished)).not.toContain("recusadas");
  });

  it("a context revoked under a running job still marks it failed when its call is refused", () => {
    const ctx = turnContext();
    const job = registerJob(ctx.contextId);
    const record = { ...dbGetContext(ctx.contextId)!, revokedAt: 1 };
    const result = runWithContext({ agentId: "main", context: record }, () =>
      enforceCliCommandAccess({
        callerJobId: job.id,
        group: "contacts",
        command: "find",
        access: { kind: "read", resource: "contacts", action: "find", risk: "low" },
        source: "gateway",
      }),
    );
    expect(result.allowed).toBe(false);
    expect(result.denialDetails).toMatchObject({ reason: "runtime_context_inactive" });
    dbFinishJob(job.id, { status: "succeeded", exitCode: 0, signal: null });
    expect(dbGetJob(job.id)!.status).toBe("failed");
  });
});
