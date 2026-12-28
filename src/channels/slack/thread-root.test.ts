import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { closeRouterDb, getDb } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { getOrCreateSession } from "../../router/index.js";
import { renameSessionName } from "../../router/sessions.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import { dbUpsertChat } from "../../router/router-db.js";
import { reconcileSlackThreadLifecycle } from "./thread-lifecycle.js";
import { READ_RENDERERS } from "../../cli/agent-text-reads.js";
import { channelOutboundRequestFingerprint, CHANNEL_OUTBOUND_MAX_AGE_MS } from "../outbound-stream.js";
import {
  claimChannelOutboundReceipt,
  recordChannelOutboundSent,
  releaseChannelOutboundReceiptClaimAsFinal,
} from "../outbound-receipts.js";
import {
  ensureChannelOutboundPublishOutboxSchema,
  getChannelOutboundPublishJob,
  markChannelOutboundPublishJobPublished,
  markChannelOutboundPublishJobSuppressed,
  reconcileDueChannelOutboundPublishes,
} from "../outbound-publish-outbox.js";
import {
  createSlackThreadLifecycle,
  getSlackThreadLifecycle,
  listLiveReviewThreadLifecycles,
  markSlackThreadRootDelivered,
} from "./thread-lifecycle-store.js";
import { acceptSlackThreadRoot, reconcileQueuedRoots, rootIssueFor } from "./thread-root.js";

let stateDir: string | null = null;
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-thread-root-");
}, 20_000);
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function request(requestId: string) {
  return {
    requestId,
    parentSessionKey: "agent:ravi:main",
    parentSessionName: "parent",
    accountId: "a",
    instanceId: "i",
    platformChatId: "C1",
    rootCanonicalChatId: "c1",
    initialPrompt: "Check the branch",
    requestedBy: "display only",
    initiatorContextId: "verified-origin",
  };
}

function claim(
  root: ReturnType<typeof acceptSlackThreadRoot>,
  fingerprint = channelOutboundRequestFingerprint(root.job!),
) {
  const input = {
    idempotencyKey: root.idempotencyKey,
    requestFingerprint: fingerprint,
    owner: "worker",
    jobId: root.job!.jobId,
    requestId: root.lifecycle.requestId,
    provider: "slack",
    sessionName: root.lifecycle.parentSessionName,
  };
  expect(claimChannelOutboundReceipt(input).status).toBe("acquired");
  return input;
}

describe("pre-root requests", () => {
  it("rolls back acceptance if the durable publication cannot be staged", () => {
    ensureChannelOutboundPublishOutboxSchema();
    getDb().exec(
      "CREATE TRIGGER stop_stage BEFORE INSERT ON channel_outbound_publish_jobs BEGIN SELECT RAISE(ABORT,'stage refused'); END",
    );
    expect(() => acceptSlackThreadRoot(request("rollback"))).toThrow();
    expect(getSlackThreadLifecycle("rollback")).toBeNull();
    getDb().exec("DROP TRIGGER stop_stage");
    expect(acceptSlackThreadRoot(request("rollback")).job).toBeDefined();
  });
  it("survives a crash before immediate publish with one frozen job and its original caller", async () => {
    const first = acceptSlackThreadRoot(request("new"));
    expect(getChannelOutboundPublishJob(first.idempotencyKey)?.status).toBe("pending");
    closeRouterDb();
    const second = acceptSlackThreadRoot({
      ...request("new"),
      parentSessionName: "renamed",
      initiatorContextId: "other",
    });
    expect(second.job).toEqual(first.job);
    expect(second.lifecycle.initiatorContextId).toBe("verified-origin");
    const publisher = mock(async () => {});
    const pass = () => reconcileDueChannelOutboundPublishes({ publisher });
    expect((await pass()).published).toBe(1);
    expect((await pass()).attempted).toBe(0);
    expect(publisher).toHaveBeenCalledTimes(1);
    expect(reconcileQueuedRoots(Date.now())).toBe(0);
    expect(getSlackThreadLifecycle("new")?.status).toBe("queued");
  });
  it("does not reconstruct a legacy request without delivery proof or change it on restart", () => {
    const old = { ...request("old"), createdAt: Date.now() - CHANNEL_OUTBOUND_MAX_AGE_MS - 1 };
    const original = createSlackThreadLifecycle(old);
    closeRouterDb();
    expect(acceptSlackThreadRoot(old).job).toBeNull();
    expect(reconcileQueuedRoots(Date.now())).toBe(0);
    expect(getSlackThreadLifecycle("old")).toEqual(original);
    expect(rootIssueFor(original, Date.now())).toBe("unconfirmed");
  });
  it("keeps an unconfirmed review out of provider replacement until a root lands", () => {
    const review = createSlackThreadLifecycle({ ...request("review"), initialPrompt: "Revisão independente: branch" });
    expect(listLiveReviewThreadLifecycles()).toHaveLength(0);
    expect(rootIssueFor(review, review.createdAt + 299_999)).toBeUndefined();
    expect(rootIssueFor(review, review.createdAt + 300_000)).toBe("unconfirmed");
    const delivered = markSlackThreadRootDelivered({
      requestId: review.requestId,
      providerThreadId: "1713000000.000123",
    });
    expect(rootIssueFor(delivered, review.createdAt + 300_001)).toBeUndefined();
    expect(listLiveReviewThreadLifecycles().map((row) => row.requestId)).toEqual(["review"]);
  });
  it("distinguishes backoff, broker ack, live claim and final refusal without exporting provider text", () => {
    const root = acceptSlackThreadRoot(request("refused"));
    const now = Date.now() + 301_000;
    expect(rootIssueFor(root.lifecycle, now)).toBe("retrying");
    markChannelOutboundPublishJobPublished(root.idempotencyKey);
    expect(rootIssueFor(root.lifecycle, now)).toBe("unconfirmed");
    const acquired = claim(root);
    expect(reconcileQueuedRoots(now)).toBe(0);
    expect(getSlackThreadLifecycle("refused")?.status).toBe("queued");
    releaseChannelOutboundReceiptClaimAsFinal({ ...acquired, error: "private provider diagnostic" });
    closeRouterDb();
    expect(reconcileQueuedRoots(now)).toBe(0);
    const result = getSlackThreadLifecycle("refused")!;
    expect(result).toMatchObject({ status: "failed", failureReason: "root_refused" });
    expect(rootIssueFor(result, now)).toBe("refused");
    markSlackThreadRootDelivered({ requestId: "refused", providerThreadId: "123.45" });
    expect(getSlackThreadLifecycle("refused")).toEqual(result);
  });
  it("settles suppression, ignores incompatible evidence and never takes an existing root back", () => {
    const suppressed = acceptSlackThreadRoot(request("suppressed"));
    markChannelOutboundPublishJobSuppressed(suppressed.idempotencyKey, "policy");
    const other = acceptSlackThreadRoot(request("other"));
    recordChannelOutboundSent({ ...claim(other, "different"), platformMessageId: "123.45", sentAt: Date.now() });
    const existing = acceptSlackThreadRoot(request("existing"));
    markSlackThreadRootDelivered({ requestId: "existing", providerThreadId: "123.99" });
    markChannelOutboundPublishJobSuppressed(existing.idempotencyKey, "policy");
    expect(reconcileQueuedRoots(Date.now())).toBe(0);
    expect(getSlackThreadLifecycle("suppressed")?.failureReason).toBe("root_suppressed");
    expect(getSlackThreadLifecycle("other")?.status).toBe("queued");
    expect(rootIssueFor(other.lifecycle, Date.now())).toBe("conflict");
    expect(getSlackThreadLifecycle("existing")?.status).toBe("root_delivered");
  });
  it("rotates past pending rows and restores an exact sent receipt only once", () => {
    for (let i = 0; i < 100; i++) createSlackThreadLifecycle(request("a-" + i));
    const root = acceptSlackThreadRoot(request("z"));
    recordChannelOutboundSent({ ...claim(root), platformMessageId: "1713000000.000100", sentAt: Date.now() });
    closeRouterDb();
    const now = Date.now();
    expect(reconcileQueuedRoots(now)).toBe(0);
    expect(getSlackThreadLifecycle("z")?.status).toBe("queued");
    expect(reconcileQueuedRoots(now)).toBe(0);
    const restored = getSlackThreadLifecycle("z");
    expect(restored).toMatchObject({
      status: "root_delivered",
      providerThreadId: "1713000000.000100",
      initiatorContextId: "verified-origin",
    });
    expect(reconcileQueuedRoots(now + 1)).toBe(0);
    expect(getSlackThreadLifecycle("z")).toEqual(restored);
  });
  it("uses normal bootstrap once after a sent receipt, without treating the display label as a person", async () => {
    getOrCreateSession("ravi-parent", "ravi", "/tmp/ravi", { name: "ravi-parent", chatType: "channel" });
    const chat = dbUpsertChat({
      channel: "slack",
      instanceId: "i",
      platformChatId: "C123",
      chatType: "channel",
      title: "C123",
    });
    const root = acceptSlackThreadRoot({
      ...request("bootstrap"),
      parentSessionName: "ravi-parent",
      parentSessionKey: "ravi-parent",
      initiatorSessionKey: "ravi-parent",
      platformChatId: "C123",
      rootCanonicalChatId: chat.id,
      initiatorContextId: undefined,
    });
    recordChannelOutboundSent({ ...claim(root), platformMessageId: "1713000000.000123", sentAt: Date.now() });
    const prompts: Record<string, unknown>[] = [];
    const deps = {
      publishPrompt: async (_name: string, payload: Record<string, unknown>) => {
        prompts.push(payload);
      },
      publishEvent: mock(async () => {}),
    };
    expect((await reconcileSlackThreadLifecycle(deps)).creations).toBe(1);
    expect((await reconcileSlackThreadLifecycle(deps)).creations).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!._turnOrigin).toMatchObject({
      action: "session.bootstrap",
      principal: { type: "agent", id: "ravi" },
    });
    expect(getSlackThreadLifecycle("bootstrap")?.status).toBe("open");
  });
  it("keeps the staged root verifiable after the parent is renamed, for new and older rows", () => {
    getOrCreateSession("ravi-parent", "ravi", "/tmp/ravi", { name: "ravi-parent", chatType: "channel" });
    const input = { ...request("renamed"), parentSessionKey: "ravi-parent", parentSessionName: "ravi-parent" };
    const first = acceptSlackThreadRoot(input);
    const legacy = acceptSlackThreadRoot({ ...input, requestId: "renamed-legacy" });
    // A row accepted before the frozen column existed.
    getDb()
      .transaction(() =>
        runThreadMutation(
          getDb(),
          "UPDATE slack_thread_lifecycle SET root_session_name = NULL WHERE request_id = ?",
          "renamed-legacy",
        ),
      )
      .immediate();
    renameSessionName("ravi-parent", "parent-renamed");
    const stored = getSlackThreadLifecycle("renamed")!;
    expect(stored).toMatchObject({ parentSessionName: "parent-renamed", rootSessionName: "ravi-parent" });
    // A replay through the renamed parent still offers the pending job it staged.
    expect(acceptSlackThreadRoot({ ...input, parentSessionName: "parent-renamed" }).job).toEqual(first.job);
    expect(
      acceptSlackThreadRoot({ ...input, requestId: "renamed-legacy", parentSessionName: "parent-renamed" }).job,
    ).toEqual(legacy.job);
    recordChannelOutboundSent({ ...claim(first), platformMessageId: "1713000000.000200", sentAt: Date.now() });
    recordChannelOutboundSent({ ...claim(legacy), platformMessageId: "1713000000.000201", sentAt: Date.now() });
    expect(reconcileQueuedRoots(Date.now())).toBe(0);
    expect(getSlackThreadLifecycle("renamed")).toMatchObject({
      status: "root_delivered",
      providerThreadId: "1713000000.000200",
    });
    expect(getSlackThreadLifecycle("renamed-legacy")?.providerThreadId).toBe("1713000000.000201");
    // A receipt written under another session is still divergent evidence.
    const other = acceptSlackThreadRoot({ ...input, requestId: "renamed-other" });
    renameSessionName("ravi-parent", "parent-again");
    recordChannelOutboundSent({
      ...claim(other),
      platformMessageId: "1713000000.000202",
      sentAt: Date.now(),
    });
    getDb()
      .prepare("UPDATE channel_outbound_receipts SET session_name = 'another-session' WHERE idempotency_key = ?")
      .run(other.idempotencyKey);
    expect(reconcileQueuedRoots(Date.now())).toBe(0);
    expect(getSlackThreadLifecycle("renamed-other")?.status).toBe("queued");
    expect(rootIssueFor(getSlackThreadLifecycle("renamed-other")!, Date.now())).toBe("conflict");
  });
  it("never settles a refusal from a runner whose claim was taken over, in either arrival order", () => {
    const now = Date.now();
    const takeover = (id: string) => {
      const root = acceptSlackThreadRoot(request(id));
      const base = {
        idempotencyKey: root.idempotencyKey,
        requestFingerprint: channelOutboundRequestFingerprint(root.job!),
        jobId: root.job!.jobId,
        requestId: id,
        provider: "slack",
        sessionName: "parent",
      };
      expect(claimChannelOutboundReceipt({ ...base, owner: "stale", now: now - 120_000, leaseMs: 1_000 }).status).toBe(
        "acquired",
      );
      expect(claimChannelOutboundReceipt({ ...base, owner: "current", now, leaseMs: 60_000 }).status).toBe("acquired");
      return { root, base };
    };
    // Refusal of the stale owner first, then the current owner confirms delivery.
    const late = takeover("late-refusal");
    releaseChannelOutboundReceiptClaimAsFinal({
      ...late.base,
      owner: "stale",
      error: "stale refusal",
      releasedAt: now,
    });
    expect(reconcileQueuedRoots(now + 301_000)).toBe(0);
    expect(getSlackThreadLifecycle("late-refusal")?.status).toBe("queued");
    expect(rootIssueFor(getSlackThreadLifecycle("late-refusal")!, now + 301_000)).not.toBe("refused");
    recordChannelOutboundSent({ ...late.base, owner: "current", platformMessageId: "1713000000.000300", sentAt: now });
    expect(reconcileQueuedRoots(now + 301_000)).toBe(0);
    expect(getSlackThreadLifecycle("late-refusal")).toMatchObject({
      status: "root_delivered",
      providerThreadId: "1713000000.000300",
    });
    // Delivery first, then the stale refusal: the sent receipt wins.
    const early = takeover("early-send");
    recordChannelOutboundSent({ ...early.base, owner: "current", platformMessageId: "1713000000.000301", sentAt: now });
    releaseChannelOutboundReceiptClaimAsFinal({
      ...early.base,
      owner: "stale",
      error: "stale refusal",
      releasedAt: now,
    });
    expect(reconcileQueuedRoots(now + 301_000)).toBe(0);
    expect(getSlackThreadLifecycle("early-send")?.providerThreadId).toBe("1713000000.000301");
    // The owner that holds the claim refusing still settles the request.
    const owned = takeover("owned-refusal");
    releaseChannelOutboundReceiptClaimAsFinal({ ...owned.base, owner: "current", error: "refused", releasedAt: now });
    expect(reconcileQueuedRoots(now + 301_000)).toBe(0);
    expect(getSlackThreadLifecycle("owned-refusal")).toMatchObject({ status: "failed", failureReason: "root_refused" });
  });
  it("shows the issue next to the status and drops it when the root arrives", () => {
    const render = READ_RENDERERS["sessions threads"]!;
    const waiting = { requestId: "root", status: "queued", rootIssue: "unconfirmed" };
    expect(String(render({ threads: [waiting] }, {}))).toContain("queued · raiz sem confirmação");
    expect(String(render({ threads: [{ requestId: "root", status: "open" }] }, {}))).not.toContain(
      "raiz sem confirmação",
    );
  });
});
