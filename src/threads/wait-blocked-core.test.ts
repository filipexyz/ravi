import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { closeRouterDb, getDb } from "../router/router-db.js";
import { closeSessionStore, getOrCreateSession, resolveSession } from "../router/sessions.js";
import type { RuntimeLaunchPrompt } from "../runtime/message-types.js";
import { RuntimeStartCapacityError } from "../runtime/start-admission.js";
import { buildChannelTurnOrigin } from "../runtime/turn-origin.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbCreateTrigger } from "../triggers/triggers-db.js";
import { admitThreadWaitBlocked, recordThreadWaitBlockedEmission } from "./wait-blocked-admission.js";
import {
  getThreadWaitBlocked,
  reconcileThreadWaitBlocked,
  THREAD_WAIT_BLOCKED_MAX_NOTICES,
  type ThreadWaitBlockedSubject,
} from "./wait-blocked.js";

/**
 * The blocked-wait rule and the parent's receipt with NO channel at all (S0.1 of tasks/attempts): the thread has no
 * Slack record, the "surface" is a function in this file, and the opaque request id is whatever its opener minted.
 * A surface only has to (1) record the emission, (2) publish a prompt carrying `_threadWaitBlocked`.
 */
const H = 3_600_000;

describe("the blocked-wait reminder end to end with no channel", () => {
  let stateDir: string | null = null;
  const requestId = "opaque-thread-7";
  const childKey = "core-child";
  let parentKey = "";
  let stored: RuntimeLaunchPrompt[] = [];
  let admitted: string[] = [];
  let refuse = false;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-wait-blocked-core-");
    parentKey = getOrCreateSession("core-parent", "main", "/tmp/ravi", { name: "core-parent" }).sessionKey;
    getOrCreateSession(childKey, "main", "/tmp/ravi", { name: childKey });
    dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#9001",
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: childKey,
    });
    stored = [];
    admitted = [];
    refuse = false;
  });
  afterEach(async () => {
    closeRouterDb();
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function subject(failedAt: number): ThreadWaitBlockedSubject {
    return {
      requestId,
      open: true,
      childSessionKey: childKey,
      childSessionName: childKey,
      turn: { turnId: "t-failed", startedAt: failedAt - 5_000, completedAt: failedAt },
      health: { state: "attention", reason: "failed", turnId: "t-failed", since: failedAt },
      queuedPrompt: false,
      retained: false,
    };
  }

  // The whole surface: record the emission, then store the prompt the way a transport would.
  const informParent = async (input: { eventId: string }) => {
    recordThreadWaitBlockedEmission({ eventId: input.eventId, requestId, parentSessionKey: parentKey });
    stored.push({
      prompt: "[System] Inform: espera bloqueada",
      _turnOrigin: buildChannelTurnOrigin("session.return", { type: "agent", id: "main" }, "ctx_failed_turn"),
      _threadWaitBlocked: { eventId: input.eventId, requestId, parentSessionKey: parentKey },
    } as unknown as RuntimeLaunchPrompt);
    return "sent" as const;
  };

  const consume = (copy: RuntimeLaunchPrompt) =>
    admitThreadWaitBlocked("core-parent", copy, async (accepted) => {
      if (refuse) throw new RuntimeStartCapacityError({ reason: "no_slot", active: 1, reserved: 0, max: 1 } as never);
      admitted.push(String(accepted._threadWaitBlocked?.eventId));
    });

  async function tick(now: number, failedAt: number) {
    await reconcileThreadWaitBlocked(subject(failedAt), { now, informParent });
  }

  it("emits once per reminder, and the parent admits each copy exactly once: refusal, resume, restart, replay", async () => {
    const failedAt = 1_800_000_000_000;
    const first = failedAt + 7 * H;
    await tick(first, failedAt);
    expect(stored).toHaveLength(1);
    expect(getThreadWaitBlocked(requestId)).toMatchObject({ notices: 1, pendingNotice: null });
    // The same tick again emits nothing new; the reminder does not depend on any channel record.
    await tick(first + 30_000, failedAt);
    expect(stored).toHaveLength(1);

    // Capacity refuses the first handoff: nothing is admitted, the emission is not spent.
    refuse = true;
    await expect(consume(stored[0]!)).rejects.toBeInstanceOf(RuntimeStartCapacityError);
    expect(admitted).toEqual([]);
    expect(getDb().prepare("SELECT status FROM thread_wait_blocked_emissions").all()).toEqual([{ status: "emitted" }]);

    // After a restart the retained copy is resumed: one admission; a replay and the next copy consume nothing.
    refuse = false;
    closeRouterDb();
    closeSessionStore();
    getOrCreateSession("core-parent", "main", "/tmp/ravi", { name: "core-parent" });
    expect(resolveSession("core-parent")?.sessionKey).toBe(parentKey);
    expect(await consume(stored[0]!)).toBe(true);
    expect(await consume(stored[0]!)).toBe(true);
    expect(admitted).toHaveLength(1);

    // The next reminder (12 h later) is its own delivery id and its own admission.
    await tick(first + 13 * H, failedAt);
    expect(stored).toHaveLength(2);
    await consume(stored[1]!);
    expect(admitted).toHaveLength(2);
    expect(new Set(admitted).size).toBe(2);
  });

  it("stops after the cap and never calls a channel: the surface port is the only way out", async () => {
    const failedAt = 1_800_000_000_000;
    let now = failedAt + 7 * H;
    for (let i = 0; i < THREAD_WAIT_BLOCKED_MAX_NOTICES + 2; i++) {
      await tick(now, failedAt);
      now += 49 * H;
    }
    expect(stored).toHaveLength(THREAD_WAIT_BLOCKED_MAX_NOTICES);
  });

  it("names no channel in the core files of the rule, the receipt and the event", () => {
    for (const file of ["wait-blocked.ts", "wait-blocked-admission.ts", "wait-blocked-event.ts"]) {
      const text = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      expect(text.match(/slack|whatsapp|telegram|discord/gi) ?? []).toEqual([]);
    }
  });
});
