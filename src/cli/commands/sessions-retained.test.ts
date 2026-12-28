import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { getDb } from "../../router/router-db.js";
import {
  claimLocalInboxItem,
  listLocalInboxEvents,
  listLocalInboxItems,
  markLocalInboxItem,
  peekLocalInboxItem,
  readLocalInboxItem,
} from "../../inbox/local-db.js";
import { buildChannelTurnOrigin } from "../../runtime/turn-origin.js";
import { preserveRejectedRuntimeStart } from "../../runtime/start-admission-inbox.js";
import {
  RETAINED_START_TTL_MS,
  claimRetainedStart,
  resumeRetainedStarts,
} from "../../runtime/start-admission-resume.js";
import { ContractError } from "../agent-contract.js";
import { runWithContext } from "../context.js";
import { getCommandAccessMetadata } from "../decorators.js";
import { SessionRetainedCommands } from "./sessions-retained.js";

let stateDir: string;
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-sessions-retained-");
  spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  mock.restore();
  await cleanupIsolatedRaviState(stateDir);
});

function save(sessionName: string, prompt: string) {
  return preserveRejectedRuntimeStart({
    key: `runtime-start:${sessionName}:${prompt}`,
    sessionName,
    prompt: { prompt },
    capacity: {
      lane: "background",
      reason: "concurrency_limit",
      active: 1,
      reserved: 0,
      max: 1,
      backgroundLimit: 1,
      queuePosition: null,
      occupants: [],
      largestConsumer: null,
    },
  }).item;
}

function command() {
  const published: Array<{ sessionName: string; prompt: unknown }> = [];
  return {
    published,
    cmd: new SessionRetainedCommands({
      publishSessionPrompt: async (sessionName, payload) => {
        published.push({ sessionName, prompt: payload.prompt });
      },
    }),
  };
}

function codeOf(error: unknown): string | undefined {
  return error instanceof ContractError ? error.code : undefined;
}

async function contractError(run: () => Promise<unknown> | unknown) {
  let caught: unknown;
  try {
    await runWithContext({}, () => run());
  } catch (error) {
    caught = error;
  }
  return caught;
}

describe("ravi sessions retained", () => {
  it("resumes an explicit cold start and a first instruction without guessing a generation", async () => {
    const cold = save("new", "create");
    expect(cold.metadata.coldStart).toBeTrue();
    const first = preserveRejectedRuntimeStart({
      key: "bootstrap",
      sessionName: "child",
      prompt: {
        prompt: "first",
        _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "owner" }, "ctx"),
      },
    }).item;
    expect(first.metadata.coldStart).toBeUndefined();
    const { cmd } = command();
    expect(cmd.list(true).items.map((item) => item.plan)).toEqual(["resumed", "resumed"]);
    const runOnce = mock(async () => {});
    await resumeRetainedStarts({ runOnce, emit: async () => {} });
    expect(runOnce).toHaveBeenCalledTimes(2);
  });

  for (const status of ["open", "seen"]) {
    it(`isolates pre-upgrade refusals without identity — ${status}`, async () => {
      const { getOrCreateSession } = await import("../../router/sessions.js");
      getOrCreateSession("agent:main:original", "main", stateDir, { name: "old" });
      const item = save("old", "unverified");
      // Exact old metadata shape, with no indication whether a session existed at intake.
      getDb()
        .query(
          "UPDATE inbox_items SET status=?, metadata_json=json_remove(metadata_json,'$.sessionCreatedAt','$.coldStart') WHERE id=?",
        )
        .run(status, item.id);
      const before = peekLocalInboxItem(item.id)!;
      const { cmd, published } = command();
      const runOnce = mock(async () => {});
      await resumeRetainedStarts({ runOnce, emit: async () => {} });
      expect(runOnce).not.toHaveBeenCalled();
      expect(cmd.list(true).items[0]).toMatchObject({
        itemId: item.id,
        plan: "deferred",
        preview: "[Verify original session before resubmitting] unverified",
      });
      for (const force of [false, true]) {
        expect(codeOf(await contractError(() => cmd.resume(item.id, force, true, true)))).toBe(
          "RETAINED_START_UNVERIFIED",
        );
      }
      expect(claimRetainedStart(item.id, [before.status], "resume_claimed", { sessionName: "old" })).toBe(false);
      expect(published).toHaveLength(0);
      await resumeRetainedStarts({ runOnce, emit: async () => {}, now: () => Date.now() + 2 * RETAINED_START_TTL_MS });
      expect(peekLocalInboxItem(item.id)).toEqual(before);
    });
  }

  it.each([false, true])("rejects a forced expired bootstrap before publication, archived=%s", async (archived) => {
    const item = preserveRejectedRuntimeStart({
      key: "first",
      sessionName: "child",
      prompt: {
        prompt: "first",
        _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "owner" }, "ctx"),
      },
    }).item;
    getDb().prepare("UPDATE inbox_items SET occurred_at=1 WHERE id=?").run(item.id);
    if (archived) markLocalInboxItem(item.id, "archived", { eventType: "resume_expired" });
    const { cmd, published } = command();
    expect(codeOf(await contractError(() => cmd.resume(item.id, true, true, true)))).toBe("RETAINED_BOOTSTRAP_EXPIRED");
    expect(published).toEqual([]);
    expect(listLocalInboxEvents(item.id).some((e) => e.eventType === "resume_requeue_claimed")).toBe(false);
  });

  it("shows deferred dependents and preserves their snooze when inspected", () => {
    const root = preserveRejectedRuntimeStart({
      key: "first",
      sessionName: "child",
      prompt: {
        prompt: "first",
        _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "owner" }, "ctx"),
      },
    }).item;
    const saved = preserveRejectedRuntimeStart({
      key: "second",
      sessionName: "child",
      waitingForBootstrap: root.id,
      prompt: { prompt: "second" },
    }).item;
    expect(
      command()
        .cmd.list(true)
        .items.find((i) => i.itemId === saved.id)?.plan,
    ).toBe("deferred");
    const snoozedUntil = Date.now() + 30000;
    markLocalInboxItem(saved.id, "snoozed", { snoozedUntil });
    expect(readLocalInboxItem(saved.id).item).toMatchObject({ status: "snoozed", snoozedUntil });
  });

  it("lists saved refusals oldest first with what the daemon will do", () => {
    const old = save("a", "velho");
    getDb()
      .prepare("UPDATE inbox_items SET occurred_at = ? WHERE id = ?")
      .run(Date.now() - RETAINED_START_TTL_MS - 1, old.id);
    const fresh = save("b", "novo");
    const payload = command().cmd.list(true);
    expect(payload.items.map((item) => [item.itemId, item.plan])).toEqual([
      [old.id, "expired"],
      [fresh.id, "resumed"],
    ]);
  });

  it("lists a request a resume already claimed as claimed, not failed", () => {
    const item = save("a", "pedido");
    expect(claimRetainedStart(item.id, ["open", "seen"], "resume_claimed")).toBe(true);
    // An inbox read turns it back to seen; the claim still owns it.
    readLocalInboxItem(item.id);
    expect(
      command()
        .cmd.list(true)
        .items.map((i) => [i.itemId, i.plan]),
    ).toEqual([[item.id, "claimed"]]);
  });

  it("resume is a dry-run by default: exit 3, nothing published, item still open", async () => {
    const item = save("a", "pedido");
    const { cmd, published } = command();
    const error = await contractError(() => cmd.resume(item.id, false, true, false));
    expect(error).toBeInstanceOf(ContractError);
    expect((error as ContractError).exitCode).toBe(3);
    expect(published).toEqual([]);
    expect(listLocalInboxItems({ sourceDomain: "system" }).map((i) => i.id)).toEqual([item.id]);
    expect(getCommandAccessMetadata(SessionRetainedCommands).get("resume")?.requiresConfirmation).toBe(true);
  });

  it("resume --execute requeues the saved prompt on its session and closes the alert", async () => {
    const item = save("a", "pedido");
    const { cmd, published } = command();
    const result = await runWithContext({}, () => cmd.resume(item.id, false, true, true));
    expect(result).toMatchObject({ ok: true, itemId: item.id, sessionName: "a" });
    expect(published).toEqual([{ sessionName: "a", prompt: "pedido" }]);
    expect(listLocalInboxItems({ sourceDomain: "system" })).toHaveLength(0);
  });

  it("never detaches a dependent by manual requeue, including force", async () => {
    const item = preserveRejectedRuntimeStart({
      key: "dependent",
      sessionName: "s",
      prompt: { prompt: "follow" },
      waitingForBootstrap: "first",
    }).item;
    const { cmd, published } = command();
    for (const force of [false, true])
      expect(codeOf(await contractError(() => cmd.resume(item.id, force, true, true)))).toBe(
        "RETAINED_START_DEPENDENT",
      );
    expect(published).toEqual([]);
    expect(peekLocalInboxItem(item.id)?.status).toBe("open");
  });

  it("refuses an expired request without --force", async () => {
    const item = save("a", "velho");
    getDb()
      .prepare("UPDATE inbox_items SET occurred_at = ? WHERE id = ?")
      .run(Date.now() - RETAINED_START_TTL_MS - 1, item.id);
    const { cmd, published } = command();
    expect(codeOf(await contractError(() => cmd.resume(item.id, false, true, true)))).toBe("RETAINED_START_EXPIRED");
    expect(published).toEqual([]);
    await runWithContext({}, () => cmd.resume(item.id, true, true, true));
    expect(published).toHaveLength(1);
  });

  it("never requeues a request a resume already claimed, even with --force", async () => {
    const item = save("a", "pedido");
    markLocalInboxItem(item.id, "assigned", { eventType: "resume_claimed" });
    const { cmd, published } = command();
    expect(codeOf(await contractError(() => cmd.resume(item.id, true, true, true)))).toBe("RETAINED_START_CLAIMED");
    expect(published).toEqual([]);
  });

  it("a claim survives an inbox read: the item looks seen but is still never requeued", async () => {
    const item = save("a", "pedido");
    expect(claimLocalInboxItem(item.id, ["open", "seen"], "assigned", { eventType: "resume_claimed" })).toBe(true);
    readLocalInboxItem(item.id);
    expect(peekLocalInboxItem(item.id)?.status).toBe("seen");
    const { cmd, published } = command();
    expect(codeOf(await contractError(() => cmd.resume(item.id, true, true, true)))).toBe("RETAINED_START_CLAIMED");
    expect(published).toEqual([]);
  });

  it("claims the request before publishing, so a daemon pass during the publish does not run it too", async () => {
    const item = save("a", "pedido");
    const daemonRuns: string[] = [];
    const published: string[] = [];
    const cmd = new SessionRetainedCommands({
      publishSessionPrompt: async (sessionName) => {
        // Capacity frees up while the broker publish is pending: the daemon pass runs now.
        await resumeRetainedStarts({
          runOnce: async (name) => {
            daemonRuns.push(name);
          },
          emit: async () => {},
        });
        published.push(sessionName);
      },
    });
    await runWithContext({}, () => cmd.resume(item.id, false, true, true));
    expect(published).toEqual(["a"]);
    expect(daemonRuns).toEqual([]);
    expect(peekLocalInboxItem(item.id)?.status).toBe("done");
  });

  it("keeps the claim when the publish fails, since it may have reached the broker", async () => {
    const item = save("a", "pedido");
    const cmd = new SessionRetainedCommands({
      publishSessionPrompt: async () => {
        throw new Error("broker timeout");
      },
    });
    expect(await contractError(() => cmd.resume(item.id, false, true, true))).toBeInstanceOf(Error);
    const daemonRuns: string[] = [];
    await resumeRetainedStarts({ runOnce: async (name) => void daemonRuns.push(name), emit: async () => {} });
    expect(daemonRuns).toEqual([]);
    expect(listLocalInboxEvents(item.id).map((e) => e.eventType)).toContain("resume_requeue_failed");
  });

  it("--force requeues a request the daemon already closed as expired or superseded", async () => {
    const item = save("a", "velho");
    getDb()
      .prepare("UPDATE inbox_items SET occurred_at = ? WHERE id = ?")
      .run(Date.now() - RETAINED_START_TTL_MS - 1, item.id);
    await resumeRetainedStarts({ runOnce: async () => {}, emit: async () => {} });
    expect(peekLocalInboxItem(item.id)?.status).toBe("archived");
    const { cmd, published } = command();
    expect(codeOf(await contractError(() => cmd.resume(item.id, false, true, true)))).toBe("RETAINED_START_EXPIRED");
    await runWithContext({}, () => cmd.resume(item.id, true, true, true));
    expect(published).toEqual([{ sessionName: "a", prompt: "velho" }]);
    expect(peekLocalInboxItem(item.id)?.status).toBe("done");
  });

  it("never requeues a request the daemon closed after running it, even with --force", async () => {
    const item = save("a", "pedido");
    await resumeRetainedStarts({ runOnce: async () => {}, emit: async () => {} });
    expect(peekLocalInboxItem(item.id)?.status).toBe("done");
    const { cmd, published } = command();
    expect(codeOf(await contractError(() => cmd.resume(item.id, true, true, true)))).toBe("RETAINED_START_CLOSED");
    expect(published).toEqual([]);
  });

  it("reports an unknown id with a stable code", async () => {
    const { cmd } = command();
    expect(codeOf(await contractError(() => cmd.resume("inbox_item_nope", true, true, true)))).toBe(
      "RETAINED_START_NOT_FOUND",
    );
  });
});
