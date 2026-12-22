import { afterEach, beforeEach, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbCreateCronJob, dbGetCronJob, dbUpdateJobState } from "./cron-db.js";
import { trackCronDelivery } from "./delivery.js";
import {
  admitCronRun,
  expectCronDelivery,
  reconcileCronDelivery,
  getCronRun,
  recordCronDelivery,
  settleCronRun,
  pendingCronDeliveries,
} from "./run-db.js";

let stateDir: string | null = null;
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("cron-delivery-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function fixture() {
  const job = dbCreateCronJob({ name: "fixture", message: "check", schedule: { type: "every", every: 60_000 } });
  const ref = { jobId: job.id, runId: "first" };
  admitCronRun(ref.runId, job, "shared", 100, 60_100);
  expect(expectCronDelivery(ref, "shared", "reply")).toBe(true);
  return { job, ref };
}

it("requires admission, job, session and emission even at equal timestamps", () => {
  const { job, ref } = fixture();
  admitCronRun("second", job, "shared", 100, 60_100);
  for (const [binding, session, emit] of [
    [{ ...ref, runId: "second" }, "shared", "reply"],
    [{ ...ref, jobId: "other" }, "shared", "reply"],
    [ref, "elsewhere", "reply"],
    [ref, "shared", "different"],
  ] as const) {
    expect(recordCronDelivery(binding, session, emit, { status: "dropped", reason: "missing_instance" })).toBeNull();
  }
  expect(getCronRun("first")?.delivery_status).toBe("pending");
  settleCronRun("second", "shared", { lastStatus: "ok" }, 112);
  settleCronRun("first", "shared", { lastStatus: "ok" }, 130);
  expect(recordCronDelivery(ref, "shared", "reply", { status: "dropped", reason: "missing_instance" })?.status).toBe(
    "error",
  );
  expect(dbGetCronJob(job.id)).toMatchObject({ lastStatus: "ok", lastDurationMs: 12, nextRunAt: 60_100 });
});

it("requires every reply and never treats duplicate evidence as a second response", () => {
  const { job, ref } = fixture();
  expectCronDelivery(ref, "shared", "second");
  settleCronRun("first", "shared", { lastStatus: "ok" }, 120);
  for (let i = 0; i < 2; i++) expect(recordCronDelivery(ref, "shared", "second", { status: "delivered" })).toBeNull();
  expect(dbGetCronJob(job.id)?.lastStatus).toBeUndefined();
  expect(recordCronDelivery(ref, "shared", "reply", { status: "delivered" })?.status).toBe("ok");
  expect(dbGetCronJob(job.id)).toMatchObject({ lastStatus: "ok", lastDeliveryStatus: "delivered", lastDurationMs: 20 });
});

it.each(["silent", "empty_response", "duplicate_media", "library_request", "knowledge_curator"])(
  "skips %s without a false failure",
  async (reason) => {
    const { job, ref } = fixture();
    const tracker = trackCronDelivery(ref, "shared", "reply");
    tracker.observe({ status: "dropped", reason });
    await tracker.finish();
    settleCronRun("first", "shared", { lastStatus: "ok" });
    expect(dbGetCronJob(job.id)).toMatchObject({ lastStatus: "ok", lastDeliveryStatus: "skipped" });
  },
);

it("keeps the concrete drop when a different reply could not be registered", () => {
  const { ref } = fixture();
  recordCronDelivery(ref, "shared", "reply", { status: "dropped", reason: "missing_instance" });
  expect(settleCronRun(ref.runId, "shared", { lastStatus: "ok" }, 150, "unconfirmed")).toMatchObject({
    status: "error",
    turn_status: "ok",
    delivery_status: "dropped",
    delivery_reason: "missing_instance",
  });
});

it("keeps an execution failure when the response is also lost", () => {
  const { job, ref } = fixture();
  settleCronRun("first", "shared", { lastStatus: "error", lastError: "turn failed" });
  expect(recordCronDelivery(ref, "shared", "reply", { status: "failed", reason: "send_error" })).toBeNull();
  expect(dbGetCronJob(job.id)).toMatchObject({
    lastStatus: "error",
    lastTurnStatus: "error",
    lastDeliveryStatus: "failed",
    lastError: "turn failed",
  });
});

for (const order of ["queue-first", "terminal-first"] as const) {
  it.each(["sent", "refused", "expired"] as const)(
    `settles delivery after a failed turn without reporting it again, ${order} (%s)`,
    async (outcome) => {
      const { claimChannelOutboundReceipt, recordChannelOutboundSent, releaseChannelOutboundReceiptClaimAsFinal } =
        await import("../channels/outbound-receipts.js");
      const { job, ref } = fixture();
      const fail = () => settleCronRun(ref.runId, "shared", { lastStatus: "error", lastError: "turn failed" }, 150);
      const queue = () => recordCronDelivery(ref, "shared", "reply", { status: "queued" }, ["publication"]);
      if (order === "queue-first") expect(queue()).toBeNull();
      expect(fail()).toMatchObject({ status: "error", error: "turn failed" });
      if (order === "terminal-first") expect(queue()).toBeNull();
      expect(pendingCronDeliveries()).toEqual([ref.runId]);
      expect(reconcileCronDelivery(ref.runId, 149)).toBeNull();
      expect(dbGetCronJob(job.id)?.lastDeliveryStatus).toBe("queued");
      const claim = {
        idempotencyKey: "fixture",
        jobId: "publication",
        requestId: "fixture",
        requestFingerprint: "fixture",
        sessionName: "shared",
        provider: "fixture",
        owner: "sender",
      };
      claimChannelOutboundReceipt(claim);
      if (outcome === "sent") recordChannelOutboundSent({ ...claim, sentAt: Date.now() });
      if (outcome === "refused") releaseChannelOutboundReceiptClaimAsFinal({ ...claim, error: "fixture" });
      expect(reconcileCronDelivery(ref.runId, outcome === "expired" ? 150 : 149)).toBeNull();
      expect(pendingCronDeliveries()).toEqual([]);
      expect(dbGetCronJob(job.id)).toMatchObject({
        lastStatus: "error",
        lastTurnStatus: "error",
        lastError: "turn failed",
        lastDeliveryStatus: outcome === "sent" ? "delivered" : outcome === "expired" ? "unknown" : "failed",
      });
      expect(getCronRun(ref.runId)).toMatchObject({ error: "turn failed", finished_at: 150, queued_jobs: null });
    },
  );
}

it("expires missing evidence once, without overwriting a newer dispatch failure", () => {
  const { job } = fixture();
  settleCronRun("first", "shared", { lastStatus: "ok" }, 150);
  expect(pendingCronDeliveries()).toEqual(["first"]);
  expect(reconcileCronDelivery("first", 149)).toBeNull();
  dbUpdateJobState(job.id, { lastRunAt: 155, lastStatus: "error", lastError: "dispatch failed" });
  expect(reconcileCronDelivery("first", 150)).toMatchObject({ status: "error", delivery_status: "unknown" });
  expect(reconcileCronDelivery("first", 150)).toBeNull();
  expect(dbGetCronJob(job.id)?.lastError).toBe("dispatch failed");
});

it.each(["delivered", "suppressed", "refused", "lost claim"])(
  "waits for the native receipt across restart (%s)",
  async (result) => {
    const {
      claimChannelOutboundReceipt,
      recordChannelOutboundSent,
      markChannelOutboundReceiptSuppressed,
      releaseChannelOutboundReceiptClaimAsFinal,
    } = await import("../channels/outbound-receipts.js");
    const { closeRouterDb } = await import("../router/router-db.js");
    const { job, ref } = fixture();
    const tracker = trackCronDelivery(ref, "shared", "reply");
    tracker.observe({ status: "queued", jobId: "outgoing" });
    await tracker.finish();
    expect(settleCronRun(ref.runId, "shared", { lastStatus: "ok" }, 150)?.status).toBe("pending");
    const claim = {
      idempotencyKey: "fixture-key",
      requestFingerprint: "fixture-hash",
      owner: "sender",
      jobId: "outgoing",
      requestId: "request",
      sessionName: "shared",
      provider: "fixture",
    };
    claimChannelOutboundReceipt(claim);
    expect(reconcileCronDelivery(ref.runId, 149)).toBeNull();
    if (result === "lost claim") {
      releaseChannelOutboundReceiptClaimAsFinal({ ...claim, owner: "former-owner", error: "stale refusal" });
      expect(reconcileCronDelivery(ref.runId, 149)).toBeNull();
    }
    const delivered = result === "delivered" || result === "lost claim";
    if (delivered) recordChannelOutboundSent({ ...claim, sentAt: Date.now() });
    if (result === "suppressed") markChannelOutboundReceiptSuppressed({ ...claim, reason: "policy" });
    if (result === "refused") releaseChannelOutboundReceiptClaimAsFinal({ ...claim, error: "private fixture" });
    closeRouterDb();
    expect(reconcileCronDelivery(ref.runId, 149)?.status).toBe(delivered ? "ok" : "error");
    expect(dbGetCronJob(job.id)?.lastDeliveryStatus).toBe(
      delivered ? "delivered" : result === "suppressed" ? "dropped" : "failed",
    );
    expect(reconcileCronDelivery(ref.runId, 150)).toBeNull();
  },
);
