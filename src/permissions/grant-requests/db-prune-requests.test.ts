import { spawn } from "bun";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { APPROVAL_TEST_SLACK_OWNER_PHONE, seedApprovalContact } from "../../approval/test-support.js";
import { addContactTag } from "../../contacts.js";
import { setPermissionAuditPublisherForTest } from "../denials.js";
import { describeOwnerPlan, ownerOutcomeText } from "./describe-app.js";
import {
  GRANT_REQUEST_TTL_MS,
  decideGrantRequest,
  getGrantRequestStatus,
  processIsAlive,
  thisProcessStartedAt,
  requestGrant,
  type GrantRequestServiceDependencies,
} from "./service.js";
import { getGrantRequest, markGrantRequestRunning } from "./store.js";
import type { GrantApprovalChannelAdapter, GrantRequestRecord } from "./types.js";
import type { DbPruneResult } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { buildDbPrunePlan, setDbPruneRunnerForTest } from "../../db/prune-owner-command.js";

let stateDir: string;
const oldCwd = process.cwd();
const oldStateDir = process.env.RAVI_STATE_DIR;
let nowMs = 1_000_000;

const counts = (n: number): DbPruneResult => ({
  messageMetadata: n,
  sessionEvents: n,
  sessionTraceBlobs: 0,
  auditLog: 0,
  costEvents: 0,
  expiredSessions: 0,
  vacuumed: false,
  walCheckpointed: false,
});

async function settled(id: string): Promise<GrantRequestRecord> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const request = getGrantRequest(id);
    if (request?.outcome) return request;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the background prune never recorded its outcome");
}

describe("db prune asked from a turn is approved by the owner and runs in the background", () => {
  let owner: ReturnType<typeof seedApprovalContact>;
  const delivered: string[] = [];
  const adapter: GrantApprovalChannelAdapter = {
    channel: "chan-a",
    listReachableContacts: () => [{ contactId: owner.id, address: {} }],
    deliver: async ({ contactId }) => {
      delivered.push(contactId);
      return { ref: { messageId: `m-${delivered.length}` } };
    },
  };
  const deps = (): GrantRequestServiceDependencies => ({
    now: () => nowMs,
    adapters: () => [adapter],
    ttlMs: GRANT_REQUEST_TTL_MS,
  });
  const requester = { agentId: "ops", sessionName: "ops-dm", channel: "whatsapp" };
  const approve = (requestId: string) =>
    decideGrantRequest(
      {
        requestId,
        decision: "approve",
        actor: { channel: "whatsapp", senderId: APPROVAL_TEST_SLACK_OWNER_PHONE },
        deliveredTo: owner.id,
      },
      deps(),
    );

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-db-prune-owner-");
    process.chdir(stateDir);
    process.env.RAVI_STATE_DIR = stateDir;
    setPermissionAuditPublisherForTest(async () => {});
    nowMs = 1_000_000;
    delivered.length = 0;
    owner = seedApprovalContact({ phone: APPROVAL_TEST_SLACK_OWNER_PHONE, name: "Owner", tags: ["permission.admin"] });
    addContactTag(owner.id, "permission-owner");
  });

  afterEach(async () => {
    setDbPruneRunnerForTest();
    process.chdir(oldCwd);
    if (oldStateDir === undefined) delete process.env.RAVI_STATE_DIR;
    else process.env.RAVI_STATE_DIR = oldStateDir;
    setPermissionAuditPublisherForTest();
    await cleanupIsolatedRaviState(stateDir);
  });

  it("asks only the owner with the dry-run counts; the approval starts the prune and records applied when it ends", async () => {
    const calls: { vacuum: boolean; walCheckpoint: boolean; dryRun: boolean; maxRows?: number }[] = [];
    let finish: (value: DbPruneResult) => void = () => {};
    setDbPruneRunnerForTest((options) => {
      calls.push(options);
      if (options.dryRun) return Promise.resolve(counts(7));
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const plan = await buildDbPrunePlan({ vacuum: true, checkpoint: false });
    const card = describeOwnerPlan(plan, requester, "pt").lines.join("\n");
    expect(card).toContain("No pedido seriam 14 linha(s): message_metadata 7, session_events 7");
    expect(card).toContain("VACUUM (lento)");
    expect(card).toContain("Não dá para desfazer");
    const { request } = await requestGrant({ plan, requester }, deps());
    expect(request.grantorContactIds).toEqual([owner.id]);
    expect(calls.filter((call) => !call.dryRun)).toEqual([]);

    const decided = approve(request.id);
    if (decided.kind !== "decided") throw new Error("not decided");
    // Approved, still running: the owner reads that it started, not that it is done.
    expect(decided.request.status).toBe("approved");
    expect(decided.request.outcome).toBeNull();
    expect(ownerOutcomeText(describeOwnerPlan(plan, requester, "pt"), decided.request.outcome)).toContain("começou");
    // The approval counts again (the ceiling check), then deletes with the pinned options.
    for (let attempt = 0; attempt < 200 && calls.at(-1)?.dryRun !== false; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(calls.slice(-2)).toEqual([
      { vacuum: false, walCheckpoint: false, dryRun: true },
      { vacuum: true, walCheckpoint: false, dryRun: false, maxRows: 1028 },
    ]);

    finish(counts(3));
    const done = await settled(request.id);
    expect(done.outcome).toBe("applied");
  });

  it("a prune that fails in the background records failed with its cause", async () => {
    setDbPruneRunnerForTest((options) =>
      options.dryRun ? Promise.resolve(counts(1)) : Promise.reject(new Error("SQLITE_BUSY: database is locked")),
    );
    const { request } = await requestGrant(
      { plan: await buildDbPrunePlan({ vacuum: false, checkpoint: true }), requester },
      deps(),
    );
    approve(request.id);
    const done = await settled(request.id);
    expect(done.outcome).toBe("failed");
    expect(done.reason).toContain("SQLITE_BUSY");
  });

  it("review N3 of #1253: more rows past retention at approval than the request covers deletes nothing", async () => {
    let real = 0;
    let dryRuns = 0;
    setDbPruneRunnerForTest((options) => {
      if (!options.dryRun) real += 1;
      else dryRuns += 1;
      // When asked: 5 rows. At approval: far more.
      return Promise.resolve(counts(options.dryRun && dryRuns === 1 ? 5 : 5000));
    });
    const plan = await buildDbPrunePlan({ vacuum: false, checkpoint: false });
    expect(plan.pins.ceiling).toBe(1020);
    expect(describeOwnerPlan(plan, requester, "pt").lines.join("\n")).toContain("até 1020");
    const { request } = await requestGrant({ plan, requester }, deps());
    approve(request.id);
    const done = await settled(request.id);
    expect(done.outcome).toBe("failed");
    expect(done.reason).toContain("The database changed after the request");
    expect(real).toBe(0);
  });

  it("review N2 of #1253: a second approved prune while the first runs is refused", async () => {
    let finish: () => void = () => {};
    setDbPruneRunnerForTest((options) =>
      options.dryRun
        ? Promise.resolve(counts(1))
        : new Promise((resolve) => {
            finish = () => resolve(counts(1));
          }),
    );
    const first = await requestGrant(
      { plan: await buildDbPrunePlan({ vacuum: false, checkpoint: false }), requester },
      deps(),
    );
    const second = await requestGrant(
      { plan: await buildDbPrunePlan({ vacuum: true, checkpoint: false }), requester },
      deps(),
    );
    approve(first.request.id);
    approve(second.request.id);
    const refused = await settled(second.request.id);
    expect(refused.outcome).toBe("failed");
    expect(refused.reason).toContain("Another approved database prune is still running");
    for (let attempt = 0; attempt < 200 && getGrantRequest(first.request.id)?.outcome === null; attempt += 1) {
      finish();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect((await settled(first.request.id)).outcome).toBe("applied");
  });

  it("review N1 of #1253: a prune whose process stopped is marked failed as interrupted; a live one is left alone", async () => {
    let finish: () => void = () => {};
    setDbPruneRunnerForTest((options) =>
      options.dryRun
        ? Promise.resolve(counts(1))
        : new Promise((resolve) => {
            finish = () => resolve(counts(1));
          }),
    );
    const { request } = await requestGrant(
      { plan: await buildDbPrunePlan({ vacuum: false, checkpoint: false }), requester },
      deps(),
    );
    approve(request.id);
    // Running in this process: the reconciliation leaves it alone.
    expect(getGrantRequest(request.id)?.reason).toContain(`running in process ${process.pid}`);
    expect(getGrantRequestStatus(request.id)?.request.status).toBe("approved");
    // The same request as if a process that has exited (a restart) had been running it.
    const gone = spawn(["true"]);
    await gone.exited;
    markGrantRequestRunning(request.id, gone.pid, nowMs, Date.now());
    const status = getGrantRequestStatus(request.id)?.request;
    expect(status?.status).toBe("failed");
    expect(status?.outcome).toBe("failed");
    expect(status?.reason).toContain("Interrupted");
    expect(status?.reason).toContain("run it again");
    // The work that was really running here finishes later and cannot overwrite the recorded outcome.
    finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getGrantRequest(request.id)?.outcome).toBe("failed");
  });

  it("review N2 of #1254: the deletes stop at the approved ceiling and the outcome says how many rows remain", async () => {
    const real: (number | undefined)[] = [];
    let dryRuns = 0;
    setDbPruneRunnerForTest((options) => {
      if (options.dryRun) {
        dryRuns += 1;
        // Asked: 10. At approval: 1000 (within the ceiling of 1020). After the capped run: 15 left.
        return Promise.resolve(counts(dryRuns === 1 ? 5 : dryRuns === 2 ? 500 : 15 / 2));
      }
      real.push(options.maxRows);
      return Promise.resolve({ ...counts(510), limitReached: true });
    });
    const { request } = await requestGrant(
      { plan: await buildDbPrunePlan({ vacuum: false, checkpoint: false }), requester },
      deps(),
    );
    approve(request.id);
    const done = await settled(request.id);
    expect(real).toEqual([1020]);
    expect(done.outcome).toBe("applied");
    expect(done.reason).toContain("Deleted 1020 rows, the ceiling this approval covers; 15 rows past retention remain");
  });

  it("review N1 of #1254: a live pid that started at another time (reused) counts as interrupted", async () => {
    // The real run stays busy briefly, long enough for the checks below, then ends by itself.
    setDbPruneRunnerForTest((options) =>
      options.dryRun ? Promise.resolve(counts(1)) : new Promise((resolve) => setTimeout(() => resolve(counts(1)), 30)),
    );
    const { request } = await requestGrant(
      { plan: await buildDbPrunePlan({ vacuum: false, checkpoint: false }), requester },
      deps(),
    );
    approve(request.id);
    try {
      // This process, with its real start time: still running.
      expect(getGrantRequest(request.id)?.reason).toContain(`running in process ${process.pid} (started `);
      expect(processIsAlive(process.pid, thisProcessStartedAt())).toBe(true);
      expect(getGrantRequestStatus(request.id)?.request.status).toBe("approved");
      // Same pid, but recorded as started long ago: another process reused it.
      markGrantRequestRunning(request.id, process.pid, nowMs, Date.parse("2020-01-01T00:00:00Z"));
      const status = getGrantRequestStatus(request.id)?.request;
      expect(status?.status).toBe("failed");
      expect(status?.reason).toContain("Interrupted");
    } finally {
      // Let the prune finish, so the next test does not meet it still running.
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  });

  it("the real prune runs against the isolated state database", async () => {
    const { request } = await requestGrant(
      { plan: await buildDbPrunePlan({ vacuum: false, checkpoint: false }), requester },
      deps(),
    );
    approve(request.id);
    const done = await settled(request.id);
    expect(done.reason ?? "").toBe("");
    expect(done.outcome).toBe("applied");
  });
});
