import { afterEach, expect, it, setSystemTime } from "bun:test";
import { followFingerprint, requireFollowRuntime } from "./follow-health.js";
import type { Trigger } from "../triggers/types.js";

it("requires both live consumers and the current loaded follow, independently of fireCount", async () => {
  const trigger = {
    id: "trg_1",
    enabled: true,
    topic: "ravi.watch.github.>",
    replySession: "publisher",
    fireCount: 0,
  } as Trigger;
  await requireFollowRuntime(trigger, async (id) => {
    expect(id).toBe(trigger.id);
    return { running: true, producerRunning: true, fingerprint: followFingerprint(trigger) };
  });
  expect(followFingerprint({ ...trigger, fireCount: 10 })).toBe(followFingerprint(trigger));
  expect(followFingerprint({ ...trigger, replySession: "elsewhere" })).not.toBe(followFingerprint(trigger));
});

it("refuses old, unreachable, stopped, malformed and producer-less runtimes before mutation", async () => {
  for (const probe of [
    async () => {
      throw new Error("private transport diagnostic");
    },
    async () => ({}),
    async () => ({ running: false, producerRunning: true, fingerprint: null }),
    async () => ({ running: true, producerRunning: false, fingerprint: null }),
  ])
    await expect(requireFollowRuntime(undefined, probe)).rejects.toMatchObject({ code: "FOLLOW_RUNTIME_UNAVAILABLE" });
});

it.each([
  { cooldownMs: 30_000, debounceMs: 0 },
  { cooldownMs: 0, debounceMs: 2_000 },
])("waits for the runner to load the repaired follow delivery policy %j", async (stalePolicy) => {
  const desired = {
    id: "trg_burst",
    enabled: true,
    topic: "ravi.watch.github.>",
    replySession: "publisher",
    cooldownMs: 0,
    debounceMs: 0,
  } as Trigger;
  let probes = 0;
  await requireFollowRuntime(desired, async () => ({
    running: true,
    producerRunning: true,
    fingerprint: followFingerprint(++probes === 1 ? { ...desired, ...stalePolicy } : desired),
  }));
  expect(probes).toBe(2);
});

it("treats omitted debounce as disabled when verifying the loaded follow", () => {
  const desired = { id: "trg_burst", cooldownMs: 0, debounceMs: 0 };
  expect(followFingerprint({ ...desired, debounceMs: undefined })).toBe(followFingerprint(desired));
});

afterEach(() => setSystemTime());

// #1122 (30/11): the follow was written, the runner took longer than 5 s to load it under load, publish
// failed with FOLLOW_RUNTIME_UNAVAILABLE and the same command passed on a rerun. The wait now covers it.
it("keeps waiting while a loaded runner is slow to pick up the new follow", async () => {
  const trigger = { id: "trg_slow", enabled: true, topic: "ravi.watch.github.>", replySession: "p" } as Trigger;
  const start = Date.now();
  let probes = 0;
  await requireFollowRuntime(trigger, async () => {
    probes += 1;
    setSystemTime(new Date(start + probes * 1_000)); // each probe stands for one second under load
    return {
      running: true,
      producerRunning: true,
      fingerprint: probes >= 8 ? followFingerprint(trigger) : null,
    };
  });
  expect(probes).toBe(8);
});

it("still fails when the runner never loads the follow", async () => {
  const trigger = { id: "trg_dead", enabled: true, topic: "ravi.watch.github.>", replySession: "p" } as Trigger;
  const start = Date.now();
  let probes = 0;
  await expect(
    requireFollowRuntime(trigger, async () => {
      probes += 1;
      setSystemTime(new Date(start + probes * 5_000));
      return { running: true, producerRunning: true, fingerprint: null };
    }),
  ).rejects.toMatchObject({ code: "FOLLOW_RUNTIME_UNAVAILABLE", details: { retryable: true } });
  expect(probes).toBeLessThanOrEqual(5);
});
