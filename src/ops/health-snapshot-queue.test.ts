import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { preserveRejectedRuntimeStart } from "../runtime/start-admission-inbox.js";
import { claimRetainedStart } from "../runtime/start-admission-resume.js";
import type { RuntimeStartCapacitySnapshot } from "../runtime/start-admission.js";
import type { RuntimeLaunchPrompt } from "../runtime/message-types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { readQueueHealth } from "./health-snapshot.js";

const capacity: RuntimeStartCapacitySnapshot = {
  lane: "background",
  reason: "interactive_reserved_capacity",
  active: 12,
  reserved: 4,
  max: 16,
  backgroundLimit: 12,
  queuePosition: null,
  occupants: [],
  largestConsumer: null,
};
const uuid = "0b4f6c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
let stateDir: string;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-ops-queue-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
});

function save(sessionName: string) {
  const prompt = { prompt: `work for ${sessionName}` } as RuntimeLaunchPrompt;
  return preserveRejectedRuntimeStart({ key: `runtime-start:${sessionName}`, sessionName, prompt, capacity }).item;
}

describe("ops queue health over the real saved refusals", () => {
  it("lists a saved refusal with the pool occupancy at the refusal", () => {
    save("main-t-1");
    const queue = readQueueHealth();
    expect(queue.total).toBe(1);
    expect(queue.waiting.map((item) => item.sessionName)).toEqual(["main-t-1"]);
    expect(queue.lastCapacity).toMatchObject({ active: 12, max: 16, backgroundLimit: 12 });
  });

  it("leaves the reserved human bridge sessions out of the list, the count and the capacity", () => {
    save(`console-${uuid}`);
    const onlyBridge = readQueueHealth();
    expect(onlyBridge.total).toBe(0);
    expect(onlyBridge.waiting).toEqual([]);
    expect(onlyBridge.lastCapacity).toBeNull();

    save("main-t-2");
    const mixed = readQueueHealth();
    expect(mixed.total).toBe(1);
    expect(mixed.waiting.map((item) => item.sessionName)).toEqual(["main-t-2"]);
    expect(JSON.stringify(mixed)).not.toContain(uuid);
  });

  it("does not count a claimed request (running, or stuck after a crash mid-resume) as waiting, nor in the age alert", () => {
    const claimed = save("main-t-running");
    expect(claimRetainedStart(claimed.id, ["open", "seen"], "resume_claimed")).toBe(true);
    const onlyClaimed = readQueueHealth();
    expect(onlyClaimed.total).toBe(0);
    expect(onlyClaimed.waiting).toEqual([]);
    expect(onlyClaimed.lastCapacity).toBeNull();

    save("main-t-waiting");
    const mixed = readQueueHealth();
    expect(mixed.total).toBe(1);
    expect(mixed.waiting.map((item) => item.sessionName)).toEqual(["main-t-waiting"]);
  });
});
