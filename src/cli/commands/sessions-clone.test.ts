import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { getOrCreateSession } from "../../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runWithContext, type ToolContext } from "../context.js";
import { type PublishSessionPromptOptions, SessionPromptPublishTimeoutError } from "../../omni/session-stream.js";
import { SESSION_CLONE_SEED_BUDGET_MS, SESSION_CLONE_SEED_RETRY_DELAYS_MS } from "../../sessions/clone-seed-retry.js";
import { SessionCommands, sessionCloneSeedPublisher } from "./sessions.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-sessions-clone-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const AGENT_TURN: ToolContext = {
  contextId: "ctx_main",
  agentId: "main",
  sessionKey: "agent:main:main",
  sessionName: "main",
  context: {
    contextId: "ctx_main",
    contextKey: "rctx_main",
    kind: "agent-runtime",
    agentId: "main",
    sessionKey: "agent:main:main",
    sessionName: "main",
    capabilities: [{ permission: "*", objectType: "*", objectId: "*", source: "test" }],
    createdAt: 0,
  },
};

describe("ravi sessions clone --invite", () => {
  it("is refused from a turn: the copied history must not reach people a turn chose", async () => {
    getOrCreateSession("agent:main:main", "main", "/tmp/main", { name: "main" });
    let error: unknown;
    await runWithContext(AGENT_TURN, async () => {
      try {
        await new SessionCommands().clone("pesquisa", "main", undefined, "U0OTHER", true, true);
      } catch (caught) {
        error = caught;
      }
    });
    expect((error as { code?: string } | undefined)?.code).toBe("CLONE_INVITE_REQUIRES_OPERATOR");
  });
});

describe("the clone seed under a busy daemon", () => {
  const seedInput = {
    sessionKey: "agent:main:slack:acct:group:C0NEW",
    agentId: "main",
    sessionName: "pesquisa",
    prompt: "[System] Inform: clone",
    source: { channel: "testchat", accountId: "acct", chatId: "C0NEW" },
  };

  beforeEach(() => {
    // The seed turn carries a context bound to the new session: the row exists before the seed, as in a clone.
    getOrCreateSession(seedInput.sessionKey, "main", "/tmp/main", { name: seedInput.sessionName });
  });

  function clock() {
    let at = 1_000_000;
    const waits: number[] = [];
    return {
      waits,
      now: () => at,
      delay: async (ms: number) => {
        waits.push(ms);
        at += ms;
      },
      advance: (ms: number) => {
        at += ms;
      },
    };
  }

  function busy(): SessionPromptPublishTimeoutError {
    return new SessionPromptPublishTimeoutError({
      phase: "infrastructure",
      attempts: 0,
      messageId: undefined,
      waitedMs: 7_000,
      cause: new Error("TIMEOUT"),
    });
  }

  it("retries a setup check that timed out, with one stable message id, and delivers", async () => {
    const time = clock();
    const calls: Array<PublishSessionPromptOptions | undefined> = [];
    await sessionCloneSeedPublisher(
      { type: "agent", id: "main" },
      async (_name, _payload, options) => {
        calls.push(options);
        if (calls.length < 3) throw busy();
      },
      time,
    )(seedInput);
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((options) => options?.messageId))).toEqual(
      new Set([`clone-seed:${seedInput.sessionKey}`]),
    );
    expect(calls.every((options) => options?.repeatable === true && typeof options.deadlineAt === "number")).toBe(true);
    expect(time.waits).toEqual(SESSION_CLONE_SEED_RETRY_DELAYS_MS.slice(0, 2));
  });

  it("stops inside the budget the stream keeps a message id for, and says the stream was busy", async () => {
    const time = clock();
    const startedAt = time.now();
    const attempts: Array<{ at: number; deadlineAt: number | undefined }> = [];
    let error: unknown;
    try {
      await sessionCloneSeedPublisher(
        { type: "agent", id: "main" },
        async (_name, _payload, options) => {
          attempts.push({ at: time.now(), deadlineAt: options?.deadlineAt });
          time.advance(10_000);
          throw busy();
        },
        time,
      )(seedInput);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SessionPromptPublishTimeoutError);
    expect(attempts.length).toBeGreaterThan(1);
    // Every attempt starts inside the budget and is told the same deadline, so none outlives the id's window.
    for (const attempt of attempts) {
      expect(attempt.at - startedAt).toBeLessThan(SESSION_CLONE_SEED_BUDGET_MS);
      expect(attempt.deadlineAt).toBe(startedAt + SESSION_CLONE_SEED_BUDGET_MS);
    }
  });

  it("does not retry what is not a timeout", async () => {
    let calls = 0;
    await expect(
      sessionCloneSeedPublisher(
        { type: "agent", id: "main" },
        async () => {
          calls++;
          throw new Error("refused");
        },
        clock(),
      )(seedInput),
    ).rejects.toThrow("refused");
    expect(calls).toBe(1);
  });
});
