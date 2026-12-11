import { describe, expect, it } from "bun:test";
import type { listDecisions } from "../decisions/store.js";
import type { listHandoffs } from "../handoffs/store.js";
import type { dbListTriggers } from "../triggers/triggers-db.js";
import { readThreadWaitsBatch, type ThreadWaitBatchSources } from "./wait.js";

const FOLLOWERS = 500;

// Private sources: the batch never reads the shard's shared database, so the counts below are exact.
function sources(): ThreadWaitBatchSources & { triggerQueries: number } {
  const state = {
    triggerQueries: 0,
    handoffs: () => [] as ReturnType<typeof listHandoffs>,
    decisions: () => [] as ReturnType<typeof listDecisions>,
    tasks: () => [],
    triggers: () => {
      state.triggerQueries += 1;
      return Array.from({ length: FOLLOWERS }, (_, index) => ({
        name: `gh-follow:filipexyz/ravi#${index + 1}`,
        replySession: `agent:main:follow:${index}`,
        createdAt: 1_000 + index,
        enabled: true,
      })) as unknown as ReturnType<typeof dbListTriggers>;
    },
  };
  return state;
}

describe("batched thread waits", () => {
  it("reads every trigger once per call, not once per followed session (500 followers)", () => {
    const source = sources();
    const waits = readThreadWaitsBatch(Date.now(), (reply) => reply, source);
    expect(source.triggerQueries).toBe(1);
    expect(waits.size).toBe(FOLLOWERS);
    expect(waits.get("agent:main:follow:7")).toEqual({ kind: "ci", ref: "filipexyz/ravi#8", since: 1_007 });
  });

  it("a follow whose reply session resolves to no key is skipped, never attributed elsewhere", () => {
    const waits = readThreadWaitsBatch(Date.now(), () => null, sources());
    expect(waits.size).toBe(0);
  });

  it("one session with every kind of wait follows readThreadWait's precedence: handoff, decision, CI, task", () => {
    const key = "agent:main:all-waits";
    const all = {
      handoff: [{ childSessionKey: key, kind: "review", ref: "abc", createdAt: 4 }],
      decision: [{ id: "dec_1", origin: { type: "thread", sessionKey: key }, createdAt: 3 }],
      follow: [{ name: "gh-follow:filipexyz/ravi#7", replySession: key, createdAt: 2, enabled: true }],
      task: [{ session_key: key, task_id: "task_1", started_at: 1 }],
    };
    const read = (present: (keyof typeof all)[]) =>
      readThreadWaitsBatch(Date.now(), (reply) => reply, {
        handoffs: () => (present.includes("handoff") ? all.handoff : []) as never,
        decisions: () => (present.includes("decision") ? all.decision : []) as never,
        triggers: () => (present.includes("follow") ? all.follow : []) as never,
        tasks: () => (present.includes("task") ? all.task : []),
      }).get(key);
    expect(read(["handoff", "decision", "follow", "task"])).toEqual({ kind: "review", ref: "abc", since: 4 });
    expect(read(["decision", "follow", "task"])).toEqual({ kind: "decision", ref: "dec_1", since: 3 });
    expect(read(["follow", "task"])).toEqual({ kind: "ci", ref: "filipexyz/ravi#7", since: 2 });
    expect(read(["task"])).toEqual({ kind: "task", ref: "task_1", since: 1 });
    expect(read([])).toBeUndefined();
  });
});
