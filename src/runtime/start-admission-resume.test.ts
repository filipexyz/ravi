import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import { getDb } from "../router/router-db.js";
import {
  claimLocalInboxItem,
  listLocalInboxEvents,
  listLocalInboxItems,
  markLocalInboxItem,
  readLocalInboxItem,
  upsertLocalInboxItem,
} from "../inbox/local-db.js";
import { getOrCreateSession, renameSessionName } from "../router/sessions.js";
import { preserveRejectedRuntimeStart } from "./start-admission-inbox.js";
import { RuntimeStartCapacityError, type RuntimeStartCapacitySnapshot } from "./start-admission.js";
import {
  RETAINED_START_TTL_MS,
  claimRetainedStart,
  classifyRetainedStart,
  listRetainedStarts,
  promptLane,
  resumeRetainedStarts,
} from "./start-admission-resume.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { buildSessionRelayTurnOrigin } from "./turn-origin.js";

const capacity: RuntimeStartCapacitySnapshot = {
  lane: "background",
  reason: "interactive_reserved_capacity",
  active: 8,
  reserved: 0,
  max: 12,
  backgroundLimit: 8,
  queuePosition: null,
  occupants: [],
  largestConsumer: null,
};

let stateDir: string;
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-start-resume-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
});

function save(sessionName: string, prompt: RuntimeLaunchPrompt, key = `runtime-start:${sessionName}:${prompt.prompt}`) {
  return preserveRejectedRuntimeStart({ key, sessionName, prompt, capacity }).item;
}

function backdate(itemId: string, occurredAt: number) {
  getDb().prepare("UPDATE inbox_items SET occurred_at = ? WHERE id = ?").run(occurredAt, itemId);
}

function recordTurn(sessionKey: string, startedAt: number, id = `${startedAt}`) {
  getDb()
    .prepare(
      `INSERT INTO session_turns (turn_id, session_key, status, started_at, updated_at)
       VALUES (?, ?, 'completed', ?, ?)`,
    )
    .run(`turn-${sessionKey}-${id}`, sessionKey, startedAt, startedAt);
}

function harness(run: (sessionName: string, prompt: RuntimeLaunchPrompt) => Promise<void> = async () => {}) {
  const runs: Array<{ sessionName: string; prompt: string }> = [];
  const emits: Array<{ topic: string; payload: Record<string, unknown> }> = [];
  return {
    runs,
    emits,
    deps: {
      runOnce: async (sessionName: string, prompt: RuntimeLaunchPrompt) => {
        runs.push({ sessionName, prompt: prompt.prompt });
        await run(sessionName, prompt);
      },
      emit: async (topic: string, payload: Record<string, unknown>) => {
        emits.push({ topic, payload });
      },
    },
  };
}

function statusOf(id: string) {
  return listLocalInboxItems({ includeArchived: true, sourceDomain: "system" }).find((item) => item.id === id)?.status;
}

describe("resumeRetainedStarts", () => {
  it("settles a request invalidated after claim without recording a successful start", async () => {
    const item = save("old", { prompt: "old request" });
    const { deps } = harness();
    const pass = () => resumeRetainedStarts({ ...deps, runOnce: async () => "superseded" as const });
    expect((await pass()).map((row) => row.outcome)).toEqual(["superseded"]);
    expect(statusOf(item.id)).toBe("done");
    expect(await pass()).toEqual([]);
  });

  it("runs a saved request once when capacity frees up and closes its alert", async () => {
    const item = save("child", { prompt: "pedido" });
    const h = harness();
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["resumed"]);
    expect(h.runs).toEqual([{ sessionName: "child", prompt: "pedido" }]);
    expect(statusOf(item.id)).toBe("done");
    expect(listLocalInboxEvents(item.id).map((e) => e.eventType)).toContain("resume_resumed");
    // A second pass finds nothing to run: the same request never runs twice.
    await resumeRetainedStarts(h.deps);
    expect(h.runs).toHaveLength(1);
  });

  it("keeps the request open on a capacity refusal and stops that lane for the pass", async () => {
    const first = save("a", { prompt: "um" });
    backdate(first.id, Date.now() - 2_000);
    const second = save("b", { prompt: "dois" });
    const h = harness(async () => {
      throw new RuntimeStartCapacityError({ ...capacity, lane: "interactive", reason: "pool_full" });
    });
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["deferred"]);
    expect(h.runs.map((r) => r.sessionName)).toEqual(["a"]);
    expect(statusOf(first.id)).toBe("open");
    expect(statusOf(second.id)).toBe("open");
    expect(listRetainedStarts({ resumableOnly: true }).map((i) => i.id)).toEqual([first.id, second.id]);
  });

  it("a background refusal does not hide an interactive request that reserved slots can still admit", async () => {
    const cron = save("cron", {
      prompt: "[Cron: x] rotina",
      _cron: true,
      _jobId: "c1",
    } as unknown as RuntimeLaunchPrompt);
    backdate(cron.id, Date.now() - 3_000);
    const cron2 = save("cron2", {
      prompt: "[Cron: y] rotina",
      _cron: true,
      _jobId: "c2",
    } as unknown as RuntimeLaunchPrompt);
    backdate(cron2.id, Date.now() - 2_000);
    const person = save("dm", { prompt: "pedido de gente" });
    const h = harness(async (sessionName) => {
      if (sessionName.startsWith("cron")) throw new RuntimeStartCapacityError(capacity);
    });
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["deferred", "resumed"]);
    expect(h.runs.map((r) => r.sessionName)).toEqual(["cron", "dm"]);
    expect(statusOf(cron2.id)).toBe("open");
    expect(statusOf(person.id)).toBe("done");
  });

  it("admits a new request past 27 stash continuations and drains each deferred input once", async () => {
    const source = { channel: "slack", accountId: "a", chatId: "c", actorType: "user" as const };
    const names = Array.from({ length: 27 }, (_, i) => "saved-" + i);
    const now = Date.now();
    for (const [i, name] of names.entries()) {
      const item = save(name, { prompt: name, source, _resumeStashedMessages: true });
      backdate(item.id, now - 1000 + i);
    }
    save("new", { prompt: "human", source });
    const admitted: string[] = [];
    let busy = true;
    const h = harness(async (name) => {
      if (busy && name !== "new") throw new RuntimeStartCapacityError(capacity);
      admitted.push(name);
    });
    await resumeRetainedStarts(h.deps);
    expect(h.runs.map((r) => r.sessionName)).toEqual([names[0], "new"]);
    expect(admitted).toEqual(["new"]);
    busy = false;
    await resumeRetainedStarts(h.deps);
    expect(await resumeRetainedStarts(h.deps)).toEqual([]);
    expect(admitted).toEqual(["new", ...names]);
  });

  it("a background refusal does not hide a retained voice turn that the interactive reserve can still admit", async () => {
    const cron = save("cron", {
      prompt: "[Cron: x] rotina",
      _cron: true,
      _jobId: "c1",
    } as unknown as RuntimeLaunchPrompt);
    backdate(cron.id, Date.now() - 3_000);
    const voice = save("ravi-voice", {
      prompt: "[voice surface] This turn came from a voice call.",
      _interactiveWait: true,
      _turnOrigin: buildSessionRelayTurnOrigin("send", { contextId: "ctx_device" }),
    } as unknown as RuntimeLaunchPrompt);
    const h = harness(async (sessionName) => {
      if (sessionName === "cron") throw new RuntimeStartCapacityError(capacity);
    });
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["deferred", "resumed"]);
    expect(h.runs.map((r) => r.sessionName)).toEqual(["cron", "ravi-voice"]);
    expect(statusOf(voice.id)).toBe("done");
  });

  it("a waiting turn's pass lane is the one admission gives it, and nothing else's", () => {
    const relay = buildSessionRelayTurnOrigin("send", { contextId: "ctx_device" });
    const waiting = { prompt: "v", _interactiveWait: true, _turnOrigin: relay };
    expect(promptLane(waiting as unknown as RuntimeLaunchPrompt)).toBe("interactive");
    expect(promptLane({ ...waiting, _resumeStashedMessages: true })).toBe("background");
    expect(promptLane({ ...waiting, _interactiveWait: undefined } as unknown as RuntimeLaunchPrompt)).toBe(
      "background",
    );
    const ask = { ...waiting, _turnOrigin: buildSessionRelayTurnOrigin("ask", { contextId: "ctx_device" }) };
    expect(promptLane(ask as unknown as RuntimeLaunchPrompt)).toBe("background");
  });

  it("reads only saved refusals oldest first, however many other system items exist", async () => {
    const item = save("child", { prompt: "pedido" });
    backdate(item.id, Date.now() - 60_000);
    for (let i = 0; i < 520; i++) {
      upsertLocalInboxItem({
        sourceDomain: "system",
        sourceType: "cron_failure",
        sourceId: `noise-${i}`,
        dedupeKey: `noise-${i}`,
        title: "noise",
        status: "open",
        priority: "urgent",
        occurredAt: Date.now(),
        actorType: "system",
      });
    }
    expect(listRetainedStarts({ resumableOnly: true }).map((i) => i.id)).toEqual([item.id]);
  });

  it("a claim survives an inbox read that turns the item back to seen", async () => {
    const item = save("child", { prompt: "pedido" });
    expect(claimLocalInboxItem(item.id, ["open", "seen"], "assigned", { eventType: "resume_claimed" })).toBe(true);
    readLocalInboxItem(item.id);
    expect(statusOf(item.id)).toBe("seen");
    const h = harness();
    await resumeRetainedStarts(h.deps);
    expect(h.runs).toHaveLength(0);
    expect(listRetainedStarts({ resumableOnly: true })).toHaveLength(0);
    // A capacity deferral releases the claim: the request is runnable again.
    markLocalInboxItem(item.id, "open", { eventType: "resume_deferred" });
    await resumeRetainedStarts(h.deps);
    expect(h.runs).toHaveLength(1);
  });

  it("the claim itself refuses a fenced item whose status went back to seen", () => {
    const item = save("child", { prompt: "pedido" });
    expect(claimRetainedStart(item.id, ["open", "seen"], "resume_claimed")).toBe(true);
    readLocalInboxItem(item.id);
    expect(statusOf(item.id)).toBe("seen");
    // A runner that listed the item before the read still loses the compare-and-set.
    expect(claimRetainedStart(item.id, ["open", "seen"], "resume_requeue_claimed")).toBe(false);
    markLocalInboxItem(item.id, "open", { eventType: "resume_deferred" });
    expect(claimRetainedStart(item.id, ["open", "seen"], "resume_claimed")).toBe(true);
  });

  it("re-checks supersession inside the session lane, after the live work queued ahead of it", async () => {
    const item = save("child", { prompt: "velho" });
    const refusedAt = Date.now() - 60_000;
    backdate(item.id, refusedAt);
    const sessionKey = (item.metadata as { sessionKey: string }).sessionKey;
    const h = harness();
    const decisions = await resumeRetainedStarts({
      ...h.deps,
      // A live prompt queued in the lane records its turn before the saved request gets its turn.
      inLane: async (_sessionName, work) => {
        recordTurn(sessionKey, Date.now());
        await work();
      },
    });
    expect(decisions.map((d) => d.outcome)).toEqual(["superseded"]);
    expect(h.runs).toHaveLength(0);
    expect(statusOf(item.id)).toBe("done");
  });

  it("the turn one saved request's resume starts does not supersede the next saved request of the same session", async () => {
    const first = save("child", { prompt: "primeiro" });
    const second = save("child", { prompt: "segundo" });
    backdate(first.id, Date.now() - 120_000);
    backdate(second.id, Date.now() - 60_000);
    const sessionKey = (first.metadata as { sessionKey: string }).sessionKey;
    let turns = 0;
    // The resumed prompt starts a turn the way production records it, before the next item is classified.
    const h = harness(async () => {
      recordTurn(sessionKey, Date.now(), `resumed-${++turns}`);
    });
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["resumed", "resumed"]);
    expect(h.runs.map((r) => r.prompt)).toEqual(["primeiro", "segundo"]);
    expect(statusOf(second.id)).toBe("done");
  });

  it("a request deferred for capacity still runs on the next pass after a sibling's resumed turn", async () => {
    const first = save("child", { prompt: "primeiro" });
    const second = save("child", { prompt: "segundo" });
    backdate(first.id, Date.now() - 120_000);
    backdate(second.id, Date.now() - 60_000);
    const sessionKey = (first.metadata as { sessionKey: string }).sessionKey;
    let turns = 0;
    let refuse = false;
    const h = harness(async () => {
      if (refuse) throw new RuntimeStartCapacityError({ ...capacity, lane: "interactive" });
      recordTurn(sessionKey, Date.now(), `resumed-${++turns}`);
      refuse = true;
    });
    expect((await resumeRetainedStarts(h.deps)).map((d) => d.outcome)).toEqual(["resumed", "deferred"]);
    refuse = false;
    expect((await resumeRetainedStarts(h.deps)).map((d) => d.outcome)).toEqual(["resumed"]);
    expect(h.runs.map((r) => r.prompt)).toEqual(["primeiro", "segundo", "segundo"]);
    expect(statusOf(second.id)).toBe("done");
  });

  it("order A(S) < X(T) < B(S): B skipped behind X's refusal still runs on the next pass after A's turn", async () => {
    const a = save("s", { prompt: "A" });
    const x = save("t", { prompt: "X" });
    const b = save("s", { prompt: "B" });
    const now = Date.now();
    backdate(a.id, now - 180_000);
    backdate(x.id, now - 120_000);
    backdate(b.id, now - 60_000);
    const sessionKey = (a.metadata as { sessionKey: string }).sessionKey;
    let turns = 0;
    let poolFull = true;
    const h = harness(async (sessionName) => {
      if (sessionName === "t" && poolFull) throw new RuntimeStartCapacityError({ ...capacity, lane: "interactive" });
      if (sessionName === "s") recordTurn(sessionKey, Date.now(), `resumed-${++turns}`);
    });
    // Pass 1: A runs and starts its turn; X is refused again and blocks the lane, so B is not reached.
    expect((await resumeRetainedStarts(h.deps)).map((d) => d.outcome)).toEqual(["resumed", "deferred"]);
    poolFull = false;
    // Pass 2: A's turn is in session_turns, after B's refusal; it must not close B as superseded.
    expect((await resumeRetainedStarts(h.deps)).map((d) => [d.sessionName, d.outcome])).toEqual([
      ["t", "resumed"],
      ["s", "resumed"],
    ]);
    expect(h.runs.map((r) => r.prompt)).toEqual(["A", "X", "X", "B"]);
    expect(statusOf(b.id)).toBe("done");
  });

  it("a live turn before a sibling's resume still supersedes the later saved request", async () => {
    const first = save("child", { prompt: "primeiro" });
    const second = save("child", { prompt: "segundo" });
    const now = Date.now();
    backdate(first.id, now - 120_000);
    backdate(second.id, now - 60_000);
    const sessionKey = (first.metadata as { sessionKey: string }).sessionKey;
    // The person wrote again after the second refusal and got a live turn, before any resume.
    recordTurn(sessionKey, now - 30_000, "live");
    const decisions = await resumeRetainedStarts(harness().deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["superseded", "superseded"]);
  });

  it("re-checks the TTL with the current clock inside the session lane", async () => {
    const item = save("child", { prompt: "pedido" });
    const refusedAt = Date.now() - RETAINED_START_TTL_MS + 1_000;
    backdate(item.id, refusedAt);
    let now = Date.now();
    const h = harness();
    const decisions = await resumeRetainedStarts({
      ...h.deps,
      now: () => now,
      inLane: async (_sessionName, work) => {
        now += 5_000;
        await work();
      },
    });
    expect(decisions.map((d) => d.outcome)).toEqual(["expired"]);
    expect(h.runs).toHaveLength(0);
    expect(statusOf(item.id)).toBe("archived");
  });

  it("runs a saved request under the session's current name after a rename", async () => {
    const sessionKey = "agent:main:renamed-test";
    getOrCreateSession(sessionKey, "main", "/tmp", { name: "old-name" });
    const item = save("old-name", { prompt: "pedido" });
    expect((item.metadata as { sessionKey: string }).sessionKey).toBe(sessionKey);
    renameSessionName(sessionKey, "new-name");
    const h = harness();
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["resumed"]);
    expect(h.runs).toEqual([{ sessionName: "new-name", prompt: "pedido" }]);
  });

  it("refuses to move a request bound to the old name by its admission owner", async () => {
    const sessionKey = "agent:main:bound-test";
    getOrCreateSession(sessionKey, "main", "/tmp", { name: "old-bound" });
    const item = save("old-bound", { prompt: "tarefa", _taskAssignmentId: "asg-1" } as unknown as RuntimeLaunchPrompt);
    renameSessionName(sessionKey, "new-bound");
    const h = harness();
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["invalid"]);
    expect(h.runs).toHaveLength(0);
    expect(statusOf(item.id)).toBe("archived");
  });

  it("never runs a request twice after a failure that may have reached the provider", async () => {
    const item = save("child", { prompt: "pedido" });
    const h = harness(async () => {
      throw new Error("provider crashed mid-turn");
    });
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["failed"]);
    expect(statusOf(item.id)).toBe("done");
    await resumeRetainedStarts(h.deps);
    expect(h.runs).toHaveLength(1);
  });

  it("skips a request whose session already started another turn after the refusal", async () => {
    const item = save("child", { prompt: "velho" });
    const refusedAt = Date.now() - 60_000;
    backdate(item.id, refusedAt);
    const sessionKey = (item.metadata as { sessionKey: string }).sessionKey;
    recordTurn(sessionKey, refusedAt - 5_000); // earlier turn: does not count
    const h = harness();
    expect(classifyRetainedStart(statusItem(item.id), Date.now()).outcome).toBe("resumed");
    recordTurn(sessionKey, refusedAt + 5_000);
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["superseded"]);
    expect(h.runs).toHaveLength(0);
    expect(statusOf(item.id)).toBe("done");
  });

  it("expires an old request without running it and tells the person who asked", async () => {
    const person = save("dm", {
      prompt: "pedido de gente",
      source: { channel: "whatsapp", accountId: "main", chatId: "5511@s.whatsapp.net" },
    } as RuntimeLaunchPrompt);
    const cron = save("cron", {
      prompt: "[Cron: x] rotina",
      _cron: true,
      _jobId: "c1",
      source: { channel: "whatsapp", accountId: "main", chatId: "120@g.us" },
    } as unknown as RuntimeLaunchPrompt);
    for (const id of [person.id, cron.id]) backdate(id, Date.now() - RETAINED_START_TTL_MS - 60_000);
    const h = harness();
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome).sort()).toEqual(["expired", "expired"]);
    expect(h.runs).toHaveLength(0);
    expect(statusOf(person.id)).toBe("archived");
    expect(statusOf(cron.id)).toBe("archived");
    const replies = h.emits.filter((e) => e.topic.endsWith(".response"));
    expect(replies.map((e) => e.topic)).toEqual(["ravi.session.dm.response"]);
    expect(String(replies[0]!.payload.response)).toContain(person.id);
  });

  it("does not run a request another runner already claimed", async () => {
    const item = save("child", { prompt: "pedido" });
    markLocalInboxItem(item.id, "assigned", { eventType: "resume_claimed" });
    const h = harness();
    await resumeRetainedStarts(h.deps);
    expect(h.runs).toHaveLength(0);
    expect(statusOf(item.id)).toBe("assigned");
    expect(listRetainedStarts().map((i) => i.id)).toEqual([item.id]);
  });

  it("claims an item only while it is still in an expected status", () => {
    const item = save("child", { prompt: "pedido" });
    expect(claimLocalInboxItem(item.id, ["open", "seen"], "assigned")).toBe(true);
    expect(claimLocalInboxItem(item.id, ["open", "seen"], "assigned")).toBe(false);
    expect(statusOf(item.id)).toBe("assigned");
  });

  it("archives a saved item with no usable envelope instead of looping on it", async () => {
    const item = save("child", { prompt: "pedido" });
    getDb().prepare("UPDATE inbox_items SET metadata_json = '{}' WHERE id = ?").run(item.id);
    const h = harness();
    const decisions = await resumeRetainedStarts(h.deps);
    expect(decisions.map((d) => d.outcome)).toEqual(["invalid"]);
    expect(statusOf(item.id)).toBe("archived");
  });
});

function statusItem(id: string) {
  return listLocalInboxItems({ includeArchived: true, sourceDomain: "system" }).find((item) => item.id === id)!;
}

it("does not take an old request from the inbox while its human pause is active", async () => {
  const sessionKey = "agent:main:paused";
  getOrCreateSession(sessionKey, "main", "/tmp", { name: "paused" });
  const item = save("paused", { prompt: "old work" });
  const h = harness();
  const { applyWorkControl } = await import("./work-pause.js");
  const pause = applyWorkControl(sessionKey, "owner", "inbound-1", "!pause");
  await resumeRetainedStarts(h.deps);
  expect(h.runs).toHaveLength(0);
  expect(statusOf(item.id)).toBe("open");
  applyWorkControl(sessionKey, "owner", "inbound-2", `!resume ${pause.id}`);
  await resumeRetainedStarts(h.deps);
  await resumeRetainedStarts(h.deps);
  expect(h.runs).toHaveLength(1);
});

it("reaches the next eligible lane after a full page of held inbox requests", async () => {
  const { applyWorkControl } = await import("./work-pause.js");
  const key = "agent:main:blocked";
  getOrCreateSession(key, "main", "/tmp", { name: "blocked" });
  applyWorkControl(key, "owner", "pause-page", "!pause");
  const seed = save("blocked", { prompt: "held" });
  getDb()
    .query(`WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n<4999)
    INSERT INTO inbox_items(id,source_domain,source_type,source_id,dedupe_key,status,priority,occurred_at,metadata_json,created_at,updated_at)
    SELECT 'held-'||n,source_domain,source_type,'held-'||n,'held-'||n,status,priority,occurred_at,
      json_set(metadata_json,'$.prompt.prompt','held-'||n),created_at,updated_at FROM inbox_items,sequence WHERE id=?`)
    .run(seed.id);
  save("eligible", { prompt: "ready" });
  const h = harness();
  await resumeRetainedStarts(h.deps);
  expect(h.runs).toHaveLength(1);
  expect(h.runs[0]?.sessionName).toBe("eligible");
  expect(
    getDb()
      .query("SELECT count(*) AS n FROM inbox_items WHERE status='open' AND source_type='runtime_start_rejected'")
      .get(),
  ).toEqual({ n: 5000 });
});
