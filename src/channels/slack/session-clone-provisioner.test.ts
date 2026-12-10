import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { routeChatToAgent } from "../../cli/channel-agent.js";
import { sessionCloneSeedPublisher } from "../../cli/commands/sessions.js";
import { configStore } from "../../config-store.js";
import { SessionPromptPublishTimeoutError } from "../../omni/session-stream.js";
import { commitMatchedRoute, matchRoute } from "../../router/resolver.js";
import { getOrCreateSession, getSessionByName } from "../../router/sessions.js";
import type { SessionEntry } from "../../router/types.js";
import { runSessionClone, type SessionCloneDeps, SessionCloneError } from "../../sessions/clone.js";
import { buildSessionRecap } from "../../sessions/recap.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { createSlackSessionCloneProvisioner } from "./session-clone-provisioner.js";

const INPUT = {
  name: "pesquisa",
  agentId: "main",
  origin: { channel: "slack", accountId: "ravi-slack", chatId: "D0C8BEV8QUR" },
  inviteActorIds: ["U0BAA2B1LTS", "not-a-slack-user"],
};

function created(route: Record<string, unknown>, invite?: Record<string, unknown>) {
  return { item: { id: "C0NEW" }, route, ...(invite ? { invite } : {}) };
}

describe("the Slack clone provisioner", () => {
  it("creates a private channel routed to the same agent, invites only Slack users, and names the session", async () => {
    const calls: unknown[] = [];
    const provisioner = createSlackSessionCloneProvisioner({
      channelsCreate: async (input) => {
        calls.push(input);
        return created({ status: "created", accountId: "ravi-slack-acct" }, { status: "invited" });
      },
      sessionKeyFor: ({ chatId, routeAccountId }) => `agent:main:slack:${routeAccountId}:group:${chatId}`,
    });
    const result = await provisioner.provision(INPUT);
    expect(calls).toEqual([{ name: "pesquisa", raviChannel: "ravi-slack", inviteCsv: "U0BAA2B1LTS", agentId: "main" }]);
    expect(result).toEqual({
      chatId: "C0NEW",
      sessionKey: "agent:main:slack:ravi-slack-acct:group:C0NEW",
      source: { channel: "slack", accountId: "ravi-slack", chatId: "C0NEW" },
      invited: 1,
      inviteFailed: false,
    });
  });

  it("reports a failed invite without failing the clone", async () => {
    const provisioner = createSlackSessionCloneProvisioner({
      channelsCreate: async () => created({ status: "created", accountId: "a" }, { status: "failed" }),
      sessionKeyFor: () => "k",
    });
    expect(await provisioner.provision(INPUT)).toMatchObject({ invited: 0, inviteFailed: true });
  });

  it("refuses a channel it could not route: no clone without a route to the agent", async () => {
    const provisioner = createSlackSessionCloneProvisioner({
      channelsCreate: async () => created({ status: "failed", reason: "db locked" }),
      sessionKeyFor: () => "k",
    });
    await expect(provisioner.provision(INPUT)).rejects.toThrow(SessionCloneError);
    await expect(provisioner.provision(INPUT)).rejects.toThrow(/C0NEW.*not routed.*db locked/);
    // The channel exists: the refusal says which one, so nobody is sent to create a second one.
    const error = await provisioner.provision(INPUT).catch((caught: unknown) => caught);
    expect((error as SessionCloneError).created).toEqual({ stage: "chat", chatId: "C0NEW", inviteFailed: true });
  });

  it("refuses when Slack returns no channel id or the router cannot see the route", async () => {
    const noId = createSlackSessionCloneProvisioner({
      channelsCreate: async () => ({ route: { status: "created", accountId: "a" } }),
      sessionKeyFor: () => "k",
    });
    await expect(noId.provision(INPUT)).rejects.toThrow(/channel id/);
    const unseen = createSlackSessionCloneProvisioner({
      channelsCreate: async () => created({ status: "created", accountId: "a" }),
      sessionKeyFor: () => null,
    });
    await expect(unseen.provision(INPUT)).rejects.toThrow(/not visible/);
    const error = await unseen.provision(INPUT).catch((caught: unknown) => caught);
    expect((error as SessionCloneError).created).toEqual({ stage: "route", chatId: "C0NEW", inviteFailed: true });
    const noIdError = await noId.provision(INPUT).catch((caught: unknown) => caught);
    expect((noIdError as SessionCloneError).created).toBeUndefined();
  });

  it("keeps the created and routed channel when reading its route back throws", async () => {
    const provisioner = createSlackSessionCloneProvisioner({
      channelsCreate: async () => created({ status: "created", accountId: "a" }, { status: "invited" }),
      sessionKeyFor: () => {
        throw new Error("database is locked");
      },
    });
    const error = await provisioner.provision(INPUT).catch((caught: unknown) => caught);
    expect((error as SessionCloneError).code).toBe("CLONE_PROVISION_FAILED");
    expect((error as SessionCloneError).created).toEqual({ stage: "route", chatId: "C0NEW", inviteFailed: false });
  });
});

describe("a Slack clone, with the real route, router and session store", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-slack-clone-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  /** The Slack API is the only fake: the route is written to the real store, as `channels-create --agent` does. */
  function realProvisioner(chatId: string) {
    return createSlackSessionCloneProvisioner({
      channelsCreate: async (input) => ({
        item: { id: chatId },
        route: routeChatToAgent({
          pattern: `group:${chatId.toLowerCase()}`,
          agent: input.agentId,
          accountId: input.raviChannel,
          channel: "slack",
        }),
        invite: { status: "invited", count: 1 },
      }),
    });
  }

  function origin(): SessionEntry {
    const row = getOrCreateSession("agent:main:slack:ravi-slack:dm:u0luis", "main", "/tmp/main", { name: "origem" });
    return { ...row, lastChannel: "slack", lastTo: "D0LUIS", lastAccountId: "ravi-slack" };
  }

  function cloneDeps(
    chatId: string,
    transport: (sessionName: string, payload: Record<string, unknown>) => Promise<void>,
  ): SessionCloneDeps {
    return {
      loadRecap: (session) =>
        buildSessionRecap({
          session,
          tailLimit: 20,
          history: {
            available: true,
            source: "chat-db",
            totalMessages: 1,
            messages: [{ role: "user", text: "magenta-realtime numa gpu?", time: "16:50" }],
          },
        }),
      sessionNameTaken: (name) => getSessionByName(name) !== null,
      createSession: ({ sessionKey, agentId, agentCwd, name }) =>
        getOrCreateSession(sessionKey, agentId, agentCwd, { name }),
      publishSeed: sessionCloneSeedPublisher({ type: "agent", id: "main" }, transport, {
        delay: async () => {},
        deadline: () => new Promise<void>(() => {}),
      }),
      provisioner: () => realProvisioner(chatId),
    };
  }

  /** What Slack Socket Mode does with the first message a person posts in the new channel. */
  function firstMessageLandsIn(chatId: string) {
    configStore.refresh();
    const matched = matchRoute(configStore.getConfig(), {
      phone: "U0LUIS",
      channel: "slack",
      accountId: "ravi-slack",
      isGroup: true,
      groupId: chatId,
      peerKind: "group",
    });
    if (!matched) throw new Error("the new channel has no route");
    return commitMatchedRoute(matched, { phone: "U0LUIS", isGroup: true, groupId: chatId, peerKind: "group" });
  }

  it("delivers a seed that the busy stream lost once, to the session the first message lands in", async () => {
    const seeds: string[] = [];
    let calls = 0;
    const plan = await runSessionClone(
      { origin: origin(), name: "ravi-music", messages: 20, inviteActorIds: ["U0LUIS"], execute: true },
      cloneDeps("C0MUSIC", async (sessionName) => {
        calls++;
        if (calls === 1) {
          throw new SessionPromptPublishTimeoutError({
            phase: "infrastructure",
            attempts: 0,
            messageId: undefined,
            waitedMs: 7_000,
            cause: new Error("TIMEOUT"),
          });
        }
        seeds.push(sessionName);
      }),
    );
    expect(plan.status).toBe("cloned");
    expect(calls).toBe(2);
    const first = firstMessageLandsIn("C0MUSIC");
    expect(first.sessionKey).toBe(plan.clone?.sessionKey as string);
    expect(first.createdSession).toBeFalsy();
    // The seed and the first message share one session prompt stream: the seed answers in the same turn order.
    expect(seeds).toEqual([first.sessionName]);
    expect(first.sessionName).toBe("ravi-music");
  });

  it("routes the first message to the clone's session even when the seed never arrived", async () => {
    const error = await runSessionClone(
      { origin: origin(), name: "ravi-music", messages: 20, inviteActorIds: ["U0LUIS"], execute: true },
      cloneDeps("C0MUSIC", async () => {
        throw new SessionPromptPublishTimeoutError({
          phase: "infrastructure",
          attempts: 0,
          messageId: undefined,
          waitedMs: 7_000,
          cause: new Error("TIMEOUT"),
        });
      }),
    ).catch((caught: unknown) => caught);
    expect((error as SessionCloneError).code).toBe("CLONE_SEED_NOT_DELIVERED");
    expect((error as SessionCloneError).created).toMatchObject({
      stage: "session",
      chatId: "C0MUSIC",
      sessionName: "ravi-music",
      seed: "not_sent",
    });
    const first = firstMessageLandsIn("C0MUSIC");
    expect(first.sessionName).toBe("ravi-music");
    expect(first.createdSession).toBeFalsy();
    expect(getSessionByName("ravi-music")?.sessionKey).toBe(first.sessionKey);
  });
});
