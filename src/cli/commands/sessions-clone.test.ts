import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { getOrCreateSession, getSessionByName } from "../../router/sessions.js";
import { buildSessionRecap } from "../../sessions/recap.js";
import { runSessionClone, SessionCloneError } from "../../sessions/clone.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runWithContext, type ToolContext } from "../context.js";
import { SessionCommands, sessionCloneSummaryLines } from "./sessions.js";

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

describe("ravi sessions clone --execute output", () => {
  const plan = (seedDelivered: boolean) => ({
    status: "cloned" as const,
    name: "ravi-music",
    origin: { sessionKey: "agent:main:main", sessionName: "main", channel: "slack" },
    agentId: "main",
    seed: { messages: 20, redacted: true, truncated: false },
    clone: {
      chatId: "C0CS87TG708",
      sessionKey: "agent:main:slack:group:C0CS87TG708",
      sessionName: "ravi-music",
      invited: 0,
      inviteFailed: false,
      seedDelivered,
    },
  });

  it("an unconfirmed seed shows where the clone went and the warning, not a context count", () => {
    expect(sessionCloneSummaryLines(plan(false))).toEqual([
      "Cloned main → ravi-music (chat C0CS87TG708)",
      "  context: Não consegui confirmar que o resumo chegou; confira o canal.",
    ]);
  });

  it("a delivered seed shows the context count", () => {
    expect(sessionCloneSummaryLines(plan(true))).toEqual([
      "Cloned main → ravi-music (chat C0CS87TG708)",
      "  context: 20 messages, secrets masked",
    ]);
  });
});

describe("runSessionClone on the real session store", () => {
  it("does not send the origin's recap to another session that took the clone's name meanwhile", async () => {
    const origin = getOrCreateSession("agent:main:main", "main", "/tmp/main", { name: "main" });
    const from = { ...origin, lastChannel: "testchat", lastTo: "room-1", lastAccountId: "acct" };
    const seeds: string[] = [];
    let caught: unknown;
    try {
      await runSessionClone(
        { origin: from, name: "x", messages: 20, inviteActorIds: [], execute: true },
        {
          loadRecap: () =>
            buildSessionRecap({
              session: from,
              tailLimit: 40,
              history: {
                available: true,
                source: "chat-db",
                totalMessages: 1,
                messages: [{ role: "user", text: "SEGREDO-DA-ORIGEM", time: "10:00" }],
              },
            }),
          sessionNameTaken: (name) => getSessionByName(name) !== null,
          createSession: ({ sessionKey, agentId, agentCwd, name }) =>
            getOrCreateSession(sessionKey, agentId, agentCwd, { name }),
          publishSeed: async (input) => {
            seeds.push(`${input.sessionName}|${input.prompt}`);
          },
          provisioner: () => ({
            channel: "testchat",
            provision: async () => {
              // Someone else takes the name while the chat is provisioned.
              getOrCreateSession("agent:other:elsewhere", "other", "/tmp/other", { name: "x" });
              return {
                chatId: "room-2",
                sessionKey: "agent:main:testchat:group:room-2",
                source: { channel: "testchat", accountId: "acct", chatId: "room-2" },
                invited: 0,
                inviteFailed: false,
              };
            },
          }),
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionCloneError);
    expect((caught as SessionCloneError).code).toBe("CLONE_PROVISION_FAILED");
    expect((caught as SessionCloneError).chatId).toBe("room-2");
    expect(seeds).toEqual([]);
    expect(getSessionByName("x")?.sessionKey).toBe("agent:other:elsewhere");
  });
});
