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
});
