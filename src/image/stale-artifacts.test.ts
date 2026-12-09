import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { createArtifact, getArtifact, listArtifactEvents, updateArtifact } from "../artifacts/store.js";
import {
  IMAGE_PENDING_DEADLINE_MS,
  IMAGE_RUNNING_DEADLINE_MS,
  describeStaleImageArtifact,
  reapStaleImageArtifacts,
} from "./stale-artifacts.js";

let stateDir: string | null = null;

function imageArtifact(status: string, extra: Record<string, unknown> = {}) {
  return createArtifact({
    kind: "image",
    status,
    title: "a cat",
    provider: "openai",
    sessionName: "owner-session",
    ...extra,
  });
}

describe("stale image artifacts", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-image-reaper-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("closes a pending artifact past its deadline as failed and tells the owner once", async () => {
    const artifact = imageArtifact("pending");
    const sent: Array<{ target: string; message: string }> = [];
    const now = () => artifact.updatedAt + IMAGE_PENDING_DEADLINE_MS + 1;

    const reaped = await reapStaleImageArtifacts({
      now,
      notifyOwner: async (target, message) => {
        sent.push({ target, message });
      },
    });

    expect(reaped).toHaveLength(1);
    expect(reaped[0]).toMatchObject({ id: artifact.id, previousStatus: "pending", notified: true });
    expect(getArtifact(artifact.id)?.status).toBe("failed");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target).toBe("owner-session");
    expect(sent[0]?.message).toContain("nothing was billed");
    const kinds = listArtifactEvents(artifact.id).map((event) => event.eventType);
    expect(kinds).toContain("failed");
    expect(kinds).toContain("notified");

    // A second sweep finds nothing: the owner is not told twice.
    const again = await reapStaleImageArtifacts({
      now,
      notifyOwner: async (target, message) => {
        sent.push({ target, message });
      },
    });
    expect(again).toHaveLength(0);
    expect(sent).toHaveLength(1);
  });

  it("does not touch an artifact that is still inside its deadline", async () => {
    const pending = imageArtifact("pending");
    const running = imageArtifact("running");
    const reaped = await reapStaleImageArtifacts({
      now: () => Math.min(pending.updatedAt, running.updatedAt) + IMAGE_PENDING_DEADLINE_MS - 1,
    });
    expect(reaped).toHaveLength(0);
    expect(getArtifact(pending.id)?.status).toBe("pending");
    expect(getArtifact(running.id)?.status).toBe("running");
  });

  it("gives a running artifact the longer deadline and warns that the provider may have billed", async () => {
    const running = imageArtifact("running");
    const sent: string[] = [];
    const early = await reapStaleImageArtifacts({ now: () => running.updatedAt + IMAGE_PENDING_DEADLINE_MS + 1 });
    expect(early).toHaveLength(0);

    const late = await reapStaleImageArtifacts({
      now: () => running.updatedAt + IMAGE_RUNNING_DEADLINE_MS + 1,
      notifyOwner: async (_target, message) => {
        sent.push(message);
      },
    });
    expect(late).toHaveLength(1);
    expect(late[0]?.previousStatus).toBe("running");
    expect(getArtifact(running.id)?.status).toBe("failed");
    expect(sent[0]).toContain("may already have generated and billed");
  });

  it("leaves finished artifacts, other kinds and other statuses alone", async () => {
    const completed = imageArtifact("completed");
    const failed = imageArtifact("failed");
    const active = imageArtifact("active");
    const otherKind = createArtifact({ kind: "report", status: "pending", title: "r" });
    const reaped = await reapStaleImageArtifacts({ now: () => Date.now() + 365 * 24 * 60 * 60 * 1000 });
    expect(reaped).toHaveLength(0);
    expect(getArtifact(completed.id)?.status).toBe("completed");
    expect(getArtifact(failed.id)?.status).toBe("failed");
    expect(getArtifact(active.id)?.status).toBe("active");
    expect(getArtifact(otherKind.id)?.status).toBe("pending");
  });

  it("keeps a worker's late result: an artifact updated after the listing is not closed", async () => {
    const artifact = imageArtifact("pending");
    const later = updateArtifact(artifact.id, { status: "completed" });
    const reaped = await reapStaleImageArtifacts({ now: () => later.updatedAt + IMAGE_RUNNING_DEADLINE_MS * 2 });
    expect(reaped).toHaveLength(0);
    expect(getArtifact(artifact.id)?.status).toBe("completed");
  });

  it("does not close an artifact a worker moved to running between the listing and the write", async () => {
    const artifact = imageArtifact("pending");
    let moved = false;
    const reaped = await reapStaleImageArtifacts({
      now: () => {
        // The first deadline check runs after the listing: this is the worker starting at the last second.
        if (!moved) {
          moved = true;
          updateArtifact(artifact.id, { status: "running" });
        }
        return artifact.updatedAt + IMAGE_PENDING_DEADLINE_MS + 1;
      },
    });
    expect(reaped).toHaveLength(0);
    expect(getArtifact(artifact.id)?.status).toBe("running");
  });

  it("still closes the artifact when the notification fails, and records why", async () => {
    const artifact = imageArtifact("pending");
    const reaped = await reapStaleImageArtifacts({
      now: () => artifact.updatedAt + IMAGE_PENDING_DEADLINE_MS + 1,
      notifyOwner: async () => {
        throw new Error("nats down");
      },
    });
    expect(reaped[0]).toMatchObject({ id: artifact.id, notified: false });
    expect(getArtifact(artifact.id)?.status).toBe("failed");
    const events = listArtifactEvents(artifact.id);
    expect(events.find((event) => event.eventType === "notification_failed")?.message).toContain("nats down");
  });

  it("closes without telling anyone when the artifact has no owner session", async () => {
    const artifact = imageArtifact("pending", { sessionName: undefined });
    let calls = 0;
    const reaped = await reapStaleImageArtifacts({
      now: () => artifact.updatedAt + IMAGE_PENDING_DEADLINE_MS + 1,
      notifyOwner: async () => {
        calls++;
      },
    });
    expect(reaped).toHaveLength(1);
    expect(calls).toBe(0);
    expect(getArtifact(artifact.id)?.status).toBe("failed");
  });

  it("describes the cause in plain words with the age in minutes", () => {
    const artifact = imageArtifact("pending");
    const text = describeStaleImageArtifact(artifact, "pending", 7 * 60_000);
    expect(text).toContain("7 min");
    expect(text).toContain(artifact.id);
    expect(text).not.toMatch(/sk-|api[_-]?key/i);
  });
});
