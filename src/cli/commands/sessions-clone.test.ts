import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { getOrCreateSession } from "../../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runWithContext, type ToolContext } from "../context.js";
import { type PublishSessionPromptOptions, SessionPromptPublishTimeoutError } from "../../omni/session-stream.js";
import {
  SESSION_CLONE_BUDGET_MS,
  SESSION_CLONE_REMOTE_TIMEOUT_MS,
  SESSION_CLONE_SEED_BUDGET_MS,
  SESSION_CLONE_SEED_RETRY_DELAYS_MS,
  SessionCloneSeedDeliveryError,
} from "../../sessions/clone-seed-retry.js";
import { SessionCloneError } from "../../sessions/clone.js";
import { SessionCommands, sessionCloneCliError, sessionCloneSeedPublisher } from "./sessions.js";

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
    deadlineAt: 1_000_000 + SESSION_CLONE_SEED_BUDGET_MS,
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

  function busy(phase: "infrastructure" | "publish" = "infrastructure"): SessionPromptPublishTimeoutError {
    return new SessionPromptPublishTimeoutError({
      phase,
      attempts: phase === "publish" ? 3 : 0,
      messageId: undefined,
      waitedMs: 7_000,
      cause: new Error("TIMEOUT"),
    });
  }

  it("retries a setup check that timed out, with one message id for the whole clone, and delivers", async () => {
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
    const ids = new Set(calls.map((options) => options?.messageId));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toStartWith(`clone-seed:${seedInput.sessionKey}:`);
    expect(calls.every((options) => options?.deadlineAt === seedInput.deadlineAt)).toBe(true);
    expect(time.waits).toEqual(SESSION_CLONE_SEED_RETRY_DELAYS_MS.slice(0, 2));
  });

  it("draws an id nobody can publish in advance: two clones of the same session key get different ids", async () => {
    const ids: Array<string | undefined> = [];
    const publish = sessionCloneSeedPublisher({ type: "agent", id: "main" }, async (_name, _payload, options) => {
      ids.push(options?.messageId);
    });
    const live = { ...seedInput, deadlineAt: Date.now() + 60_000 };
    await publish(live);
    await publish(live);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]?.length).toBeGreaterThan(`clone-seed:${seedInput.sessionKey}:`.length + 30);
  });

  it("stops at the clone's deadline and says whether an attempt may have queued the seed", async () => {
    const time = clock();
    const attempts: Array<{ at: number; deadlineAt: number | undefined }> = [];
    const failures = [busy("publish"), busy(), busy(), busy()];
    let error: unknown;
    try {
      await sessionCloneSeedPublisher(
        { type: "agent", id: "main" },
        async (_name, _payload, options) => {
          attempts.push({ at: time.now(), deadlineAt: options?.deadlineAt });
          time.advance(10_000);
          throw failures.shift() ?? busy();
        },
        time,
      )(seedInput);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SessionCloneSeedDeliveryError);
    // The first attempt published and lost its ack; the later ones failed before sending. Still "may arrive".
    expect((error as SessionCloneSeedDeliveryError).mayHaveRun).toBe(true);
    expect(attempts.length).toBeGreaterThan(1);
    for (const attempt of attempts) {
      expect(attempt.at).toBeLessThan(seedInput.deadlineAt);
      expect(attempt.deadlineAt).toBe(seedInput.deadlineAt);
    }
  });

  it("does not retry what is not a timeout", async () => {
    let calls = 0;
    const error = await sessionCloneSeedPublisher(
      { type: "agent", id: "main" },
      async () => {
        calls++;
        throw new Error("refused");
      },
      clock(),
    )(seedInput).catch((caught: unknown) => caught);
    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(SessionCloneSeedDeliveryError);
    expect((error as SessionCloneSeedDeliveryError).busy).toBe(false);
  });
});

describe("ravi sessions clone through a remote gateway", () => {
  it("declares a wait that covers the whole clone, so the caller does not give up before it ends", async () => {
    const { getCommandsMetadata } = await import("../decorators.js");
    const clone = getCommandsMetadata(SessionCommands).find((command) => command.name === "clone");
    expect(clone?.remoteTimeoutMs).toBe(SESSION_CLONE_REMOTE_TIMEOUT_MS);
    // Default remote wait is 30 s: the clone needs more.
    expect(SESSION_CLONE_REMOTE_TIMEOUT_MS).toBeGreaterThan(SESSION_CLONE_BUDGET_MS);
    const { idleSecondsForRemoteWait } = await import("../../sdk/gateway/http-serve.js");
    expect(idleSecondsForRemoteWait(SESSION_CLONE_REMOTE_TIMEOUT_MS) * 1000).toBeGreaterThanOrEqual(
      SESSION_CLONE_REMOTE_TIMEOUT_MS,
    );
  });
});

describe("a clone refusal at the CLI", () => {
  it("exits 1 when the clone wrote something and 2 when it stopped before any write", () => {
    expect(sessionCloneCliError(new SessionCloneError("CLONE_NAME_TAKEN", "taken")).exitCode).toBe(2);
    expect(sessionCloneCliError(new SessionCloneError("CLONE_PROVISION_FAILED", "no id")).exitCode).toBe(1);
    const seed = new SessionCloneError("CLONE_SEED_NOT_DELIVERED", "lost", {
      stage: "session",
      chatId: "C0NEW",
      sessionName: "pesquisa",
      inviteFailed: false,
      seedMayArrive: false,
      seedFailure: "busy",
    });
    expect(sessionCloneCliError(seed).exitCode).toBe(1);
    expect(sessionCloneCliError(seed).code).toBe("CLONE_SEED_NOT_DELIVERED");
  });

  it("tells the operator what to do about what exists, and nothing when nothing was created", () => {
    expect(
      sessionCloneCliError(new SessionCloneError("CLONE_PROVISION_FAILED", "no id")).suggestedAction,
    ).toBeUndefined();
    const lost = sessionCloneCliError(
      new SessionCloneError("CLONE_SEED_NOT_DELIVERED", "lost", {
        stage: "session",
        chatId: "C0NEW",
        sessionName: "pesquisa",
        inviteFailed: false,
        seedMayArrive: false,
        seedFailure: "busy",
      }),
    ).suggestedAction;
    expect(lost).toContain("Do not clone again");
    expect(lost).toContain("paste");
    const pending = sessionCloneCliError(
      new SessionCloneError("CLONE_SEED_NOT_DELIVERED", "maybe", {
        stage: "session",
        chatId: "C0NEW",
        sessionName: "pesquisa",
        inviteFailed: false,
        seedMayArrive: true,
        seedFailure: "busy",
      }),
    ).suggestedAction;
    expect(pending).toContain("may still arrive");
    const unrouted = sessionCloneCliError(
      new SessionCloneError("CLONE_PROVISION_FAILED", "not routed", {
        stage: "chat",
        chatId: "C0NEW",
        inviteFailed: false,
      }),
    ).suggestedAction;
    expect(unrouted).toContain("C0NEW");
    expect(unrouted).toContain("route it");
  });
});
