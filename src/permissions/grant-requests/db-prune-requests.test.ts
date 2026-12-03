import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { APPROVAL_TEST_SLACK_OWNER_PHONE, seedApprovalContact } from "../../approval/test-support.js";
import { addContactTag } from "../../contacts.js";
import { setPermissionAuditPublisherForTest } from "../denials.js";
import { describeOwnerPlan, ownerOutcomeText } from "./describe-app.js";
import {
  GRANT_REQUEST_TTL_MS,
  decideGrantRequest,
  requestGrant,
  type GrantRequestServiceDependencies,
} from "./service.js";
import { getGrantRequest } from "./store.js";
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
    const calls: { vacuum: boolean; walCheckpoint: boolean; dryRun: boolean }[] = [];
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
    expect(calls.at(-1)).toEqual({ vacuum: true, walCheckpoint: false, dryRun: false });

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

  it("the real prune runs against the isolated state database", async () => {
    const { request } = await requestGrant(
      { plan: await buildDbPrunePlan({ vacuum: false, checkpoint: false }), requester },
      deps(),
    );
    approve(request.id);
    expect((await settled(request.id)).outcome).toBe("applied");
  });
});
