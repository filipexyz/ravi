/**
 * A Ravi Command of the agent, reached from Slack in the two ways a person has: the message
 * `#name args` and the slash command `/ravi name args`. The second is the first, typed another
 * way: the same person, the same agent, the same session, metadata and trace, and a turn only
 * when the first would be one.
 *
 * Specs: channels/slack/commands ("Invocation of a command of the agent"), commands.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dbBindCloudThreadRun } from "../../cloud-agents/chat-db.js";
import {
  createContact,
  linkContactIdentity,
  listAccountPendingChats,
  listAccountPendingContacts,
} from "../../contacts.js";
import { nats } from "../../nats.js";
import { getOrCreateSession, getSessionByName } from "../../router/index.js";
import { dbUpsertChat, getDb } from "../../router/router-db.js";
import type { InstanceConfig } from "../../router/router-db.js";
import type { RouterConfig } from "../../router/types.js";
import { buildRuntimeRequestContext } from "../../runtime/runtime-request-context.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  claimSlackThreadCreation,
  completeSlackThreadCreation,
  createSlackThreadLifecycle,
  markSlackThreadRootDelivered,
} from "./thread-lifecycle-store.js";
import { SLACK_COMMAND_MAX_TEXT_LENGTH } from "./slash-commands.js";
import { SlackSocketModeService, type SlackSocketModeServiceOptions } from "./socket-mode.js";
import type { SlackNormalizedMessage, SlackSocketEnvelope } from "./types.js";

const ACCOUNT = "ravi-slack";
const RESPONSE_URL = "https://hooks.slack.com/commands/T1/B1/slash-secret";
const AUTHORIZED = "U0AUTH";
const STRANGER = "U0NONE";
const CONTROL_WORDS = ["help", "?", "status", "threads", "close", "stop", "clone"];

interface Published {
  readonly sessionName: string;
  readonly payload: Record<string, unknown>;
}

function seedAgent(id: string, cwd: string): void {
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO agents (id, name, cwd, dm_scope, created_at, updated_at)
       VALUES (?, ?, ?, 'per-peer', ?, ?)
       ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd, updated_at = excluded.updated_at`,
    )
    .run(id, id, cwd, now, now);
}

function writeCommand(cwd: string, name: string, body: string): void {
  const dir = join(cwd, ".ravi", "commands");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), body);
}

function count(table: string): number {
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

describe("Slack: a command of the agent, typed as a message or as /ravi", () => {
  let stateDir: string | null = null;
  let workspace: string;
  let alphaCwd: string;
  let betaCwd: string;
  let published: Published[];
  let events: Array<{ topic: string; payload: Record<string, unknown> }>;
  let posts: Array<{ url: string; body: Record<string, unknown> }>;
  let fetchSpy: ReturnType<typeof spyOn> | null = null;
  let emitSpy: ReturnType<typeof spyOn> | null = null;
  let publishPrompt: SlackSocketModeServiceOptions["publishPrompt"];
  let logged: string[];
  /** What Slack says about a conversation: by default the app is a member of a channel and has a DM with the typist. */
  let conversationInfo: (channel: string, typist: string) => Promise<unknown>;
  let typist = AUTHORIZED;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-slack-agent-command-");
    workspace = mkdtempSync(join(tmpdir(), "ravi-slack-agent-command-ws-"));
    alphaCwd = join(workspace, "alpha");
    betaCwd = join(workspace, "beta");
    mkdirSync(alphaCwd, { recursive: true });
    mkdirSync(betaCwd, { recursive: true });
    seedAgent("alpha", alphaCwd);
    seedAgent("beta", betaCwd);
    writeCommand(alphaCwd, "resumo", "Resuma em tres linhas: $ARGUMENTS");
    writeCommand(alphaCwd, "ambos", "ALPHA responde: $ARGUMENTS");
    writeCommand(betaCwd, "ambos", "BETA responde: $ARGUMENTS");
    writeCommand(alphaCwd, "status", "Um comando do agente com o nome de um controle: $ARGUMENTS");
    writeCommand(alphaCwd, "fechado", "---\ndisabled: true\n---\nNunca roda: $ARGUMENTS");
    published = [];
    events = [];
    posts = [];
    logged = [];
    typist = AUTHORIZED;
    conversationInfo = async (channel, who) => ({
      ok: true,
      channel: channel.startsWith("D") ? { is_im: true, user: who } : { is_member: true },
    });
    publishPrompt = async (sessionName, payload) => {
      published.push({ sessionName, payload: payload as unknown as Record<string, unknown> });
    };
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: unknown, init?: { body?: string }) => {
      posts.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
      return new Response("ok", { status: 200 });
    }) as never);
    emitSpy = spyOn(nats, "emit").mockResolvedValue(undefined as never);
    // The chats Ravi knows: the ones its bot is in, because a message there reached it.
    for (const chat of ["C1", "C2", "D0DM"]) knowChat(chat);
  });

  afterEach(async () => {
    fetchSpy?.mockRestore();
    emitSpy?.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function knowChat(id: string): void {
    dbUpsertChat({
      channel: "slack",
      instanceId: ACCOUNT,
      platformChatId: id,
      chatType: id.startsWith("D") ? "dm" : "group",
      title: id,
    });
  }

  function instance(overrides: Partial<InstanceConfig> = {}): InstanceConfig {
    return {
      name: ACCOUNT,
      instanceId: ACCOUNT,
      channel: "slack",
      dmPolicy: "open",
      groupPolicy: "open",
      contactIntakeMode: "off",
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    };
  }

  function config(overrides: { instance?: Partial<InstanceConfig> } = {}) {
    const route = (pattern: string, agent: string): RouterConfig["routes"][number] => ({
      pattern,
      accountId: ACCOUNT,
      agent,
      priority: 100,
      policy: "open",
      channel: "slack",
    });
    return {
      agents: {
        alpha: { id: "alpha", cwd: alphaCwd, dmScope: "per-peer" },
        beta: { id: "beta", cwd: betaCwd, dmScope: "per-peer" },
      },
      routes: [route("group:C1", "alpha"), route("group:C2", "beta")],
      defaultAgent: "alpha",
      defaultDmScope: "per-peer",
      accountAgents: { [ACCOUNT]: "alpha" },
      instanceToAccount: { [ACCOUNT]: ACCOUNT },
      instances: { [ACCOUNT]: instance(overrides.instance) },
    } satisfies RouterConfig;
  }

  function service(
    routerConfig: RouterConfig = config(),
    extra: Partial<SlackSocketModeServiceOptions> = {},
  ): SlackSocketModeService {
    return new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: ACCOUNT,
      routeAccountId: ACCOUNT,
      instanceId: ACCOUNT,
      getRouterConfig: () => routerConfig,
      publishPrompt: (sessionName, payload) => publishPrompt!(sessionName, payload),
      publishInteraction: async (topic, payload) => {
        events.push({ topic, payload });
      },
      webClient: {
        authTest: async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }),
        usersInfo: async () => ({ ok: true, user: { id: AUTHORIZED, profile: { display_name: "Pessoa" } } }),
        conversationsInfo: async (input: { channel: string }) => conversationInfo(input.channel, typist),
      } as never,
      ...extra,
    });
  }

  function slashEnvelope(
    id: string,
    text: string,
    input: { channel?: string; user?: string; accepts?: boolean } = {},
  ): SlackSocketEnvelope {
    return {
      envelope_id: id,
      type: "slash_commands",
      accepts_response_payload: input.accepts ?? true,
      payload: {
        team_id: "T1",
        channel_id: input.channel ?? "C1",
        user_id: input.user ?? AUTHORIZED,
        command: "/ravi",
        text,
        api_app_id: "A0RAVI",
        response_url: RESPONSE_URL,
        trigger_id: `trigger-${id}`,
      },
    } as unknown as SlackSocketEnvelope;
  }

  function messageEnvelope(
    id: string,
    text: string,
    input: { channel?: string; channelType?: string; user?: string; ts?: string; threadTs?: string } = {},
  ): SlackSocketEnvelope {
    return {
      envelope_id: id,
      payload: {
        team_id: "T1",
        event_id: `Ev-${id}`,
        event_time: 1_713_000_000,
        event: {
          ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
          type: "message",
          channel: input.channel ?? "C1",
          channel_type: input.channelType ?? "channel",
          user: input.user ?? AUTHORIZED,
          text,
          ts: input.ts ?? "1713000000.000100",
        },
      },
    } as unknown as SlackSocketEnvelope;
  }

  function ackRecorder() {
    const calls: Array<{ envelopeId: string; payload?: Record<string, unknown> }> = [];
    return {
      calls,
      ack: async (envelopeId: string, payload?: Record<string, unknown>) => {
        calls.push({ envelopeId, payload });
      },
    };
  }

  async function slash(
    runner: SlackSocketModeService,
    id: string,
    text: string,
    input: { channel?: string; user?: string; accepts?: boolean } = {},
  ) {
    const recorder = ackRecorder();
    typist = input.user ?? AUTHORIZED;
    const result = await runner.handleEnvelope(slashEnvelope(id, text, input), recorder.ack);
    return { result, calls: recorder.calls };
  }

  function sentToPerson(): string[] {
    return posts.map((post) => String(post.body.text ?? ""));
  }

  function traceEvents(eventType: string): Array<Record<string, unknown>> {
    return getDb().prepare("SELECT * FROM session_events WHERE event_type = ? ORDER BY id").all(eventType) as Array<
      Record<string, unknown>
    >;
  }

  function commandsOf(prompt: Published | undefined): Array<Record<string, unknown>> {
    return (prompt?.payload.commands ?? []) as Array<Record<string, unknown>>;
  }

  /** Everything the conversation of a chat would keep: nothing of it may exist after a refusal. */
  function conversationFootprint() {
    return {
      messages: count("chat_messages"),
      receipts: count("channel_backend_ingress_receipts"),
      sessions: count("sessions"),
      prompts: published.length,
    };
  }

  it("runs the command of the agent as a turn of the person who typed the slash command", async () => {
    const runner = service();
    const { result, calls } = await slash(runner, "env-run", "resumo a reuniao");

    expect(result).toBe("processed");
    // Acked at once and empty: the registry is read after the ack, never before it.
    expect(calls).toEqual([{ envelopeId: "env-run", payload: undefined }]);
    expect(published).toHaveLength(1);
    const turn = published[0]!;
    expect(String(turn.payload.prompt)).toContain("Resuma em tres linhas: a reuniao");
    expect(String(turn.payload.prompt)).toContain(`<@${AUTHORIZED}>`);
    expect(commandsOf(turn)).toHaveLength(1);
    expect(commandsOf(turn)[0]).toMatchObject({ id: "resumo", scope: "agent", originalText: "#resumo a reuniao" });
    // The person's identity is the one Slack verified; the agent is the route's.
    const source = turn.payload.source as Record<string, unknown>;
    const context = turn.payload.context as Record<string, unknown>;
    expect(source).toMatchObject({ channel: "slack", chatId: "C1", normalizedSenderId: AUTHORIZED });
    expect(context).toMatchObject({ senderId: AUTHORIZED, chatId: "C1" });
    expect(source.actorType).toBe("unknown");
    // No Slack message exists to react to or to anchor a status on.
    expect(source.sourceMessageId).toBeUndefined();
    expect(turn.sessionName).toContain("alpha");
    // The command was said to nobody and published for nobody: it is a message, not a control.
    expect(events.filter((event) => event.topic === "ravi.inbound.command")).toEqual([]);
    expect(posts).toEqual([]);
    expect(traceEvents("command.invoked")).toHaveLength(1);
  });

  it("is the very message `#name args`: the same prompt, metadata, trace and ceiling", async () => {
    await service().handleEnvelope(messageEnvelope("env-typed", "#resumo a reuniao"));
    await slash(service(), "env-slash", "resumo a reuniao");

    expect(published).toHaveLength(2);
    const [asMessage, asSlash] = published as [Published, Published];
    expect(commandsOf(asSlash)).toEqual(commandsOf(asMessage));
    expect(asSlash.sessionName).toBe(asMessage.sessionName);
    const body = (turn: Published) => String(turn.payload.prompt).split("\n").slice(1).join("\n");
    expect(body(asSlash)).toBe(body(asMessage));
    expect(traceEvents("command.invoked")).toHaveLength(2);

    // The authority the turn is born with: the same principal and the same capabilities for both.
    const effective = (turn: Published) => {
      const { runtimeContext } = buildRuntimeRequestContext({
        dbSessionKey: getSessionByName(turn.sessionName)!.sessionKey,
        sessionName: turn.sessionName,
        sessionCwd: alphaCwd,
        agent: { id: "alpha", cwd: alphaCwd },
        prompt: {
          prompt: String(turn.payload.prompt),
          source: turn.payload.source as never,
          context: turn.payload.context as never,
        },
        runtimeProviderId: "codex",
        model: "gpt-5",
        runtimeResolution: {
          options: {},
          sources: { model: null, effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
        resolvedSource: turn.payload.source as never,
      });
      return {
        actor: runtimeContext.metadata?.actorResolution,
        capabilities: JSON.stringify(runtimeContext.capabilities ?? null),
      };
    };
    expect(effective(asSlash)).toEqual(effective(asMessage));
  });

  it("keeps what the person typed, character for character, in the arguments and the trace", async () => {
    const typed = "resumo  <@U0AUTH>  a   b \nlinha dois  ";
    await service().handleEnvelope(messageEnvelope("env-raw-typed", `#${typed}`));
    await slash(service(), "env-raw-slash", typed);

    expect(published).toHaveLength(2);
    const [asMessage, asSlash] = published as [Published, Published];
    for (const turn of [asMessage, asSlash]) {
      const [metadata] = commandsOf(turn);
      // The mention is the envelope's own `<@U0AUTH>`, not the profile name a reader sees; the spaces are all there.
      expect(metadata?.originalText).toBe(`#${typed}`);
      expect(metadata?.arguments).toBe("<@U0AUTH>  a   b \nlinha dois  ");
    }
    expect(commandsOf(asSlash)).toEqual(commandsOf(asMessage));
    expect(String(asSlash.payload.prompt)).not.toContain("@Pessoa");
  });

  it("answers in a DM too, in the session of the person's DM", async () => {
    const runner = service();
    await slash(runner, "env-dm", "resumo x", { channel: "D0DM" });
    await runner.handleEnvelope(messageEnvelope("env-dm-typed", "#resumo y", { channel: "D0DM", channelType: "im" }));

    expect(published).toHaveLength(2);
    expect(String(published[0]!.payload.prompt)).toContain("Resuma em tres linhas: x");
    expect(String(published[1]!.payload.prompt)).toContain("Resuma em tres linhas: y");
    expect(published[0]!.sessionName).toBe(published[1]!.sessionName);
    expect((published[0]!.payload.source as Record<string, unknown>).chatId).toBe("D0DM");
  });

  it("uses the command of the agent the chat's route resolves when two agents have the same name", async () => {
    const runner = service();
    await slash(runner, "env-c1", "ambos pergunta", { channel: "C1" });
    await slash(runner, "env-c2", "ambos pergunta", { channel: "C2" });

    expect(published).toHaveLength(2);
    expect(String(published[0]!.payload.prompt)).toContain("ALPHA responde: pergunta");
    expect(String(published[0]!.payload.prompt)).not.toContain("BETA");
    expect(published[0]!.sessionName).toContain("alpha");
    expect(String(published[1]!.payload.prompt)).toContain("BETA responde: pergunta");
    expect(String(published[1]!.payload.prompt)).not.toContain("ALPHA");
    expect(published[1]!.sessionName).toContain("beta");
  });

  it("opens no turn and says nothing private to a person the chat does not admit", async () => {
    const closed = config({ instance: { dmPolicy: "pairing" } });
    const authorized = createContact({ phone: "5511900000010", name: "Autorizada", status: "allowed" });
    linkContactIdentity(authorized.id, { channel: "slack", platformUserId: AUTHORIZED, instanceId: ACCOUNT });
    knowChat("D0OK");
    knowChat("D0NO");

    const runner = service(closed);
    await slash(runner, "env-ok", "resumo a", { channel: "D0OK" });
    expect(published).toHaveLength(1);
    expect(sentToPerson()).toEqual([]);

    const before = conversationFootprint();
    const { calls } = await slash(runner, "env-no", "resumo b", { channel: "D0NO", user: STRANGER });

    expect(calls).toEqual([{ envelopeId: "env-no", payload: undefined }]);
    expect(conversationFootprint().prompts).toBe(before.prompts);
    const said = sentToPerson();
    expect(said).toHaveLength(1);
    // One neutral sentence: nothing of the route, the agent, or what its commands are called or do.
    expect(said[0]).not.toMatch(/resumo|alpha|beta|tres linhas/i);
    expect(posts[0]?.body.response_type).toBe("ephemeral");
    expect(events.filter((event) => event.topic === "ravi.inbound.command")).toEqual([]);
  });

  it("does not run in a conversation Ravi does not know: a private channel it is not in, or a DM of two other people", async () => {
    const runner = service();
    const before = conversationFootprint();
    for (const [index, channel] of ["C0PRIVATE", "D0OTHERS"].entries()) {
      await slash(runner, `env-unknown-chat-${index}`, "resumo a", { channel });
    }

    expect(conversationFootprint()).toEqual(before);
    expect(sentToPerson()).toHaveLength(2);
    for (const said of sentToPerson()) expect(said).not.toMatch(/resumo|alpha|beta/i);
    // A conversation Ravi knows does run.
    await slash(runner, "env-known-chat", "resumo a", { channel: "C1" });
    expect(published).toHaveLength(1);
  });

  describe("only a conversation the app is in (conversations.info, after the ack, closed on doubt)", () => {
    const policies: Array<Partial<InstanceConfig>> = [{}, { groupPolicy: "allowlist", dmPolicy: "pairing" }];

    for (const policy of policies) {
      it(`leaves nothing behind for a channel without the app or a DM of two other people (${JSON.stringify(policy)})`, async () => {
        knowChat("C0STALE");
        knowChat("D0HUMANS");
        conversationInfo = async (channel) => ({
          ok: true,
          channel: channel.startsWith("D") ? { is_im: true, user: "U0SOMEONEELSE" } : { is_member: false },
        });
        const runner = service(config({ instance: policy }));
        const tables = ["chats", "chat_messages", "chat_participants", "channel_backend_ingress_receipts", "sessions"];
        const before = tables.map(count);
        for (const [index, channel] of ["C0STALE", "D0HUMANS"].entries()) {
          const { calls } = await slash(runner, `env-nomember-${index}-${policy.groupPolicy ?? "open"}`, "resumo a", {
            channel,
          });
          expect(calls).toEqual([
            { envelopeId: `env-nomember-${index}-${policy.groupPolicy ?? "open"}`, payload: undefined },
          ]);
        }
        expect(tables.map(count)).toEqual(before);
        expect(published).toEqual([]);
        expect(listAccountPendingContacts(ACCOUNT)).toEqual([]);
        expect(listAccountPendingChats(ACCOUNT)).toEqual([]);
        expect(sentToPerson()).toHaveLength(2);
        for (const said of sentToPerson()) expect(said).not.toMatch(/resumo|alpha|beta/i);
      });
    }

    it("refuses when Slack cannot say, whether it fails, says nothing or the client has no such call", async () => {
      const runner = service();
      const answers: Array<() => Promise<unknown>> = [
        async () => {
          throw new Error("ratelimited");
        },
        async () => ({ ok: true }),
        async () => ({ ok: true, channel: {} }),
      ];
      for (const [index, answer] of answers.entries()) {
        conversationInfo = answer;
        await slash(runner, `env-doubt-${index}`, "resumo a", { channel: "C1" });
      }
      expect(published).toEqual([]);
      expect(sentToPerson()).toHaveLength(3);
      // The neutral sentence, not an answer about the agent's commands: nothing was read for them.
      for (const said of sentToPerson()) expect(said).toContain("não responde a você neste chat");
      const noCall = new SlackSocketModeService({
        appToken: "xapp-test",
        botToken: "xoxb-test",
        accountId: ACCOUNT,
        routeAccountId: ACCOUNT,
        instanceId: ACCOUNT,
        getRouterConfig: () => config(),
        publishPrompt: async () => {
          published.push({ sessionName: "x", payload: {} });
        },
        publishInteraction: async () => {},
        webClient: {
          authTest: async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }),
        } as never,
      });
      await slash(noCall, "env-nocall", "resumo a");
      expect(published).toEqual([]);
    });

    it("remembers a confirmed membership for a minute and asks Slack again after that", async () => {
      let asked = 0;
      let now = 1_000_000;
      conversationInfo = async (_channel, who) => {
        asked += 1;
        return { ok: true, channel: { is_im: true, user: who } };
      };
      const runner = service(config(), { now: () => now });
      // A DM: a channel's name is also asked of Slack when the turn is built, and would be counted here.
      const dm = { channel: "D0DM" };
      await slash(runner, "env-mem-1", "resumo a", dm);
      now += 30_000;
      await slash(runner, "env-mem-2", "resumo b", dm);
      expect(asked).toBe(1);
      now += 61_000;
      await slash(runner, "env-mem-3", "resumo c", dm);
      expect(asked).toBe(2);
      expect(published).toHaveLength(3);
    });
  });

  it("sends a slash command to the agent, not to a cloud run the person has bound in another thread of the chat", async () => {
    const person = createContact({ phone: "5511900000020", name: "Pessoa", status: "allowed" });
    linkContactIdentity(person.id, { channel: "slack", platformUserId: AUTHORIZED, instanceId: ACCOUNT });
    dbBindCloudThreadRun({
      threadKey: `slack:${ACCOUNT}:C1:1713000000.000900`,
      runId: "run_1",
      channel: "slack",
      accountId: ACCOUNT,
      instanceId: ACCOUNT,
      chatId: "C1",
      threadTs: "1713000000.000900",
      sessionName: "alpha",
      agentName: "triage",
      promptSummary: null,
      actorUserId: "user-1",
      actorContactId: person.id,
      actorName: "Pessoa",
      cardMessageId: null,
      status: "running",
    });
    await slash(service(), "env-cloud", "resumo a");
    expect(published).toHaveLength(1);
    expect(commandsOf(published[0])).toHaveLength(1);
  });

  it("takes the kind of a conversation from the one Ravi stored, not from its id", async () => {
    // A group DM and a private channel are not `D…` ids with a DM's rules, nor the other way round.
    knowChat("G0PRIVATE");
    await slash(service(), "env-private", "resumo a", { channel: "G0PRIVATE" });
    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as Record<string, unknown>;
    expect(source.chatId).toBe("G0PRIVATE");
  });

  it("keeps a control a control, whatever a command of the agent is called", async () => {
    const runner = service();
    const words = [...CONTROL_WORDS, "Status", "STÁTUS", "THREADS", "Close"];
    for (const [index, word] of words.entries()) {
      const { calls } = await slash(runner, `env-control-${index}`, word);
      expect(calls).toHaveLength(1);
    }
    // Not one of them reached the model, and the agent's own `status` command never ran.
    expect(published).toEqual([]);
    expect(traceEvents("command.invoked")).toEqual([]);
    expect(events.filter((event) => event.topic === "ravi.inbound.command")).toHaveLength(words.length);
  });

  it("takes only the bare name: `#status` and `##resumo` are no command name at all", async () => {
    const runner = service();
    for (const [index, text] of ["#status a", "#resumo a", "##resumo a", "/resumo a"].entries()) {
      const { calls } = await slash(runner, `env-bare-${index}`, text);
      expect(JSON.stringify(calls[0]?.payload)).toContain("I don't know");
    }
    expect(published).toEqual([]);
    // Each was answered as the help, in the ack; the daemon only audits it.
    expect(events.every((event) => event.payload.ackedWithHelp === true)).toBe(true);
  });

  it("opens no turn for a disabled command and tells only the person", async () => {
    const runner = service();
    const before = conversationFootprint();
    await slash(runner, "env-off", "fechado a");

    expect(conversationFootprint()).toEqual(before);
    expect(sentToPerson()).toHaveLength(1);
    expect(sentToPerson()[0]).toContain("desativado");
    expect(sentToPerson()[0]).not.toContain("Nunca roda");
  });

  it("does not answer 'unknown' in the ack, and a refused slash leaves nothing of a conversation behind", async () => {
    const runner = service();
    const before = conversationFootprint();
    const { calls } = await slash(runner, "env-unknown", "naoexiste a");

    expect(calls).toEqual([{ envelopeId: "env-unknown", payload: undefined }]);
    expect(conversationFootprint()).toEqual(before);
    expect(sentToPerson()).toHaveLength(1);
    expect(sentToPerson()[0]).toContain("naoexiste");
    expect(events.filter((event) => event.topic === "ravi.inbound.command")).toEqual([]);

    // A word that cannot be a command name is not asked of the agent: it is the help, in the ack.
    const help = await slash(runner, "env-not-a-name", "foo_bar");
    expect(JSON.stringify(help.calls[0]?.payload)).toContain("I don't know");
    expect(published).toEqual([]);
  });

  it("prepares the command once: one that disappears while the person is admitted opens no turn and stores nothing", async () => {
    const runner = service();
    rmSync(join(alphaCwd, ".ravi", "commands", "resumo.md"));
    const before = conversationFootprint();
    await slash(runner, "env-gone", "resumo a");
    expect(conversationFootprint()).toEqual(before);
    expect(sentToPerson()[0]).toContain("não tem o comando");
  });

  it("counts the argument alone, in Unicode characters, up to the limit and not past it", async () => {
    const runner = service();
    const cases: Array<{ name: string; args: string; runs: boolean }> = [
      { name: "resumo", args: "x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH - 1), runs: true },
      { name: "resumo", args: "x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH), runs: true },
      { name: "resumo", args: "x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH + 1), runs: false },
      { name: "ambos", args: "y".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH), runs: true },
      { name: "ambos", args: "y".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH + 1), runs: false },
      // Each emoji is two UTF-16 units and one character: 500 of them are exactly at the limit.
      { name: "resumo", args: "😀".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH), runs: true },
      { name: "resumo", args: "😀".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH + 1), runs: false },
    ];
    for (const [index, { name, args, runs }] of cases.entries()) {
      const publishedBefore = published.length;
      const postsBefore = posts.length;
      const { calls } = await slash(runner, `env-limit-${index}`, `${name} ${args}`);
      // Whatever the answer, the ack is empty: the person is told on the response URL, once the agent was asked.
      expect(calls).toEqual([{ envelopeId: `env-limit-${index}`, payload: undefined }]);
      if (runs) {
        expect(published).toHaveLength(publishedBefore + 1);
        expect(String(published.at(-1)!.payload.prompt)).toContain(args);
        expect(posts).toHaveLength(postsBefore);
      } else {
        expect(published).toHaveLength(publishedBefore);
        expect(posts).toHaveLength(postsBefore + 1);
        expect(String(posts.at(-1)!.body.text)).toContain(String(SLACK_COMMAND_MAX_TEXT_LENGTH));
        expect(String(posts.at(-1)!.body.text)).toContain("não foi enviado");
      }
    }
  });

  it("refuses a long argument on the response URL whether or not Slack takes a payload in the ack", async () => {
    const runner = service();
    const long = `resumo ${"x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH + 1)}`;
    for (const [index, accepts] of [true, false].entries()) {
      const { calls } = await slash(runner, `env-accepts-${index}`, long, { accepts });
      expect(calls[0]?.payload).toBeUndefined();
    }
    expect(published).toEqual([]);
    expect(sentToPerson()).toHaveLength(2);
  });

  it("treats a repeated envelope as one command, in memory and after a restart, even if the registry changed", async () => {
    const runner = service();
    await expect(slash(runner, "env-twice", "resumo a").then((r) => r.result)).resolves.toBe("processed");
    await expect(slash(runner, "env-twice", "resumo a").then((r) => r.result)).resolves.toBe("duplicate");
    expect(published).toHaveLength(1);
    expect(traceEvents("command.invoked")).toHaveLength(1);

    for (const change of [
      () => writeCommand(alphaCwd, "resumo", "Texto novo: $ARGUMENTS"),
      () => rmSync(join(alphaCwd, ".ravi", "commands", "resumo.md")),
    ]) {
      change();
      // A runner that restarted has forgotten the envelope; the receipt still names it.
      const { result } = await slash(service(), "env-twice", "resumo a");
      expect(result).toBe("duplicate");
    }
    expect(published).toHaveLength(1);
    expect(count("channel_backend_ingress_receipts")).toBe(1);
    expect(traceEvents("command.invoked")).toHaveLength(1);
    // Nobody was told a false refusal.
    expect(sentToPerson()).toEqual([]);
  });

  it("recognises a command already accepted before it asks Slack anything, even if Slack now says the app left", async () => {
    await slash(service(), "env-replay", "resumo a");
    expect(published).toHaveLength(1);
    posts.length = 0;

    // After a restart, with Slack failing, saying nothing, or saying the app is no longer there.
    const answers: Array<() => Promise<unknown>> = [
      async () => {
        throw new Error("timed out");
      },
      async () => ({ ok: true, channel: { is_member: false } }),
    ];
    for (const answer of answers) {
      conversationInfo = answer;
      const { result } = await slash(service(), "env-replay", "resumo a");
      expect(result).toBe("duplicate");
    }
    expect(published).toHaveLength(1);
    expect(sentToPerson()).toEqual([]);
    expect(traceEvents("command.invoked")).toHaveLength(1);
  });

  it("answers a thread as the agent the thread was opened with, and never sends one agent's command to another", async () => {
    const runner = service();
    await runner.handleEnvelope(messageEnvelope("env-parent", "oi", { ts: "1713000000.000650" }));
    const parentName = published[0]!.sessionName;
    const parent = getSessionByName(parentName)!;
    const threadTs = "1713000000.000700";
    const threadKey = `${parent.sessionKey}:thread:${threadTs}`;
    const lifecycle = createSlackThreadLifecycle({
      parentSessionKey: parent.sessionKey,
      parentSessionName: parentName,
      accountId: ACCOUNT,
      instanceId: ACCOUNT,
      platformChatId: "C1",
      initialPrompt: "review",
      childAgentId: "beta",
    });
    markSlackThreadRootDelivered({ requestId: lifecycle.requestId, providerThreadId: threadTs });
    const claim = claimSlackThreadCreation({ requestId: lifecycle.requestId });
    completeSlackThreadCreation({
      requestId: lifecycle.requestId,
      claimId: claim!.creationClaimId!,
      childSessionKey: threadKey,
      childSessionName: `${parentName}-beta-child`,
      threadCanonicalChatId: "chat_thread_beta",
    });
    getOrCreateSession(threadKey, "beta", betaCwd, { name: `${parentName}-beta-child` });

    await runner.handleEnvelope(messageEnvelope("env-child", "#ambos pergunta", { ts: "1713000000.000710", threadTs }));
    const turn = published.at(-1)!;
    // The route is alpha's; the thread runs as beta: beta's command, in beta's session, and never alpha's template.
    expect(String(turn.payload.prompt)).toContain("BETA responde: pergunta");
    expect(published.map((p) => String(p.payload.prompt)).join("\n")).not.toContain("ALPHA responde");
    expect(turn.sessionName).toBe(`${parentName}-beta-child`);
  });

  it("writes the trace of a command once, by the intake that accepted it", async () => {
    // Two runners over one base, both past the receipt check before either accepted: only one is accepted.
    const first = service();
    const second = service();
    await Promise.all([slash(first, "env-race", "resumo a"), slash(second, "env-race", "resumo a")]);
    expect(count("channel_backend_ingress_receipts")).toBe(1);
    expect(published).toHaveLength(1);
    expect(traceEvents("command.invoked")).toHaveLength(1);
  });

  it("does not let a message of a bot or text that is only quoted invoke a command", async () => {
    const runner = service();
    await runner.handleEnvelope(messageEnvelope("env-quote", "> #resumo a\nconcordo", { ts: "1713000000.000200" }));
    await runner.handleEnvelope(messageEnvelope("env-late", "olha o #resumo a", { ts: "1713000000.000300" }));
    expect(published).toHaveLength(2);
    expect(published.every((turn) => commandsOf(turn).length === 0)).toBe(true);

    // A bot's own message, through the envelope Slack sends for it (the installation proof is the local bot's).
    const botEnvelope = {
      envelope_id: "env-bot",
      payload: {
        team_id: "T1",
        event_id: "Ev-bot",
        event_time: 1_713_000_000,
        authorizations: [{ team_id: "T1", user_id: "ULOCAL" }],
        event: {
          type: "message",
          subtype: "bot_message",
          channel: "C1",
          channel_type: "channel",
          bot_id: "BOTHER",
          text: "#resumo a",
          ts: "1713000000.000400",
          team: "T1",
          source_team: "T1",
        },
      },
    } as unknown as SlackSocketEnvelope;
    await runner.handleEnvelope(botEnvelope);
    expect(published).toHaveLength(3);
    expect(commandsOf(published[2])).toEqual([]);
    expect(String(published[2]!.payload.prompt)).toContain("#resumo a");
    expect(String(published[2]!.payload.prompt)).not.toContain("Resuma em tres linhas");

    // An identity that is an agent's, writing as a person: also never an invocation.
    const agentMessage: SlackNormalizedMessage = {
      teamId: "T1",
      authorizedTeamIds: ["T1"],
      channelId: "C1",
      channelType: "channel",
      userId: "UAGENTBETA",
      slackUserId: "UAGENTBETA",
      senderKind: "user",
      text: "#resumo a",
      files: [],
      ts: "1713000000.000500",
      thread: {},
      eventTimeMs: 1_713_000_000_000,
      rawEnvelope: {} as SlackSocketEnvelope,
    };
    await (runner as unknown as { routeMessage(message: SlackNormalizedMessage): Promise<void> }).routeMessage(
      agentMessage,
    );
    expect(published.length).toBeGreaterThanOrEqual(3);
  });

  it("says a typed command that cannot render in the chat and opens no turn; a hashtag stays text", async () => {
    const runner = service();
    await runner.handleEnvelope(messageEnvelope("env-disabled", "#fechado a", { ts: "1713000000.000500" }));
    expect(published).toEqual([]);
    const topics = ((emitSpy?.mock.calls ?? []) as unknown[][]).map((call) => String(call[0]));
    expect(topics.some((topic: string) => topic.endsWith(".response"))).toBe(true);
    expect(traceEvents("command.failed")).toHaveLength(1);

    // A name that is valid and unknown is a hashtag; one that cannot be a command name is text as well.
    for (const [index, text] of [
      "#semcomando a",
      "#urgente! olha",
      "#é-isso",
      "#a_b c",
      "#bug: o deploy caiu",
      "#dúvida como faço X?",
    ].entries()) {
      await runner.handleEnvelope(messageEnvelope(`env-tag-${index}`, text, { ts: `1713000000.00060${index}` }));
    }
    expect(published).toHaveLength(6);
    for (const turn of published) expect(commandsOf(turn)).toEqual([]);
    expect(String(published[4]!.payload.prompt)).toContain("#bug: o deploy caiu");
    expect(String(published[5]!.payload.prompt)).toContain("#dúvida como faço X?");
    // Nobody was told "Invalid command name" in the chat.
    expect(
      ((emitSpy?.mock.calls ?? []) as unknown[][])
        .map((call) => String(call[0]))
        .filter((t) => t.endsWith(".response")),
    ).toHaveLength(1);
    expect(String(published[1]!.payload.prompt)).toContain("#urgente! olha");
    expect(String(published[2]!.payload.prompt)).toContain("#é-isso");
  });

  it("never reads a command argument as the code that makes a person the owner", async () => {
    const consumeOwnerClaim = mock((_input: unknown) => ({ handled: false }) as const);
    const runner = service(config(), { consumeOwnerClaim: consumeOwnerClaim as never });
    await slash(runner, "env-claim-slash", "resumo ABCD-EFGH-IJKL", { channel: "D0DM" });
    await runner.handleEnvelope(
      messageEnvelope("env-claim-typed", "ABCD-EFGH-IJKL", { channel: "D0DM", channelType: "im" }),
    );

    expect(consumeOwnerClaim).toHaveBeenCalledTimes(2);
    const [slashCall, typedCall] = consumeOwnerClaim.mock.calls.map((call) => call[0] as Record<string, unknown>);
    expect(slashCall?.verifiedHumanSender).toBe(false);
    expect(typedCall?.verifiedHumanSender).toBe(true);
  });

  it("says nothing about a slash command when an ordinary message is refused by policy", async () => {
    // The logger writes to the process streams: read both, for the whole refusal.
    const lines: string[] = [];
    const capture = (chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    };
    const out = spyOn(process.stdout, "write").mockImplementation(capture as never);
    const err = spyOn(process.stderr, "write").mockImplementation(capture as never);
    try {
      knowChat("D0CLOSED");
      await service(config({ instance: { dmPolicy: "closed" } })).handleEnvelope(
        messageEnvelope("env-closed", "ola", { channel: "D0CLOSED", channelType: "im", user: STRANGER }),
      );
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    logged = lines;
    expect(published).toEqual([]);
    expect(posts).toEqual([]);
    // The refusal itself is logged (so the capture is live), and it names no slash command and raised no error.
    expect(logged.join("")).toContain("rejected by closed instance policy");
    expect(logged.join("")).not.toMatch(/slash command|TypeError/i);
  });

  describe("when the delivery to the agent fails after the ack", () => {
    it("tells the person to try again only when nothing was accepted", async () => {
      const runner = service();
      (runner as unknown as { routeMessage: () => Promise<void> }).routeMessage = mock(async () => {
        throw new Error("boom");
      });
      await expect(slash(runner, "env-boom", "resumo a").then((r) => r.result)).resolves.toBe("ignored");
      expect(published).toEqual([]);
      expect(count("channel_backend_ingress_receipts")).toBe(0);
      expect(sentToPerson()).toHaveLength(1);
      expect(sentToPerson()[0]).toContain("nada rodou");
      expect(sentToPerson()[0]).toContain("Tente de novo");
    });

    it("does not tell the person to send it again when it was accepted and only the publication failed", async () => {
      let failing = true;
      publishPrompt = async (sessionName, payload) => {
        if (failing) throw new Error("nats down");
        published.push({ sessionName, payload: payload as unknown as Record<string, unknown> });
      };
      const runner = service();
      await slash(runner, "env-pending", "resumo a");

      // The receipt is durable and the publication is pending: the reconciler will publish it, once.
      expect(count("channel_backend_ingress_receipts")).toBe(1);
      expect(published).toEqual([]);
      // And the command is traced from the durable acceptance, not from the publication that failed.
      expect(traceEvents("command.invoked")).toHaveLength(1);
      expect(sentToPerson()).toHaveLength(1);
      expect(sentToPerson()[0]).toContain("não envie de novo");
      expect(sentToPerson()[0]).not.toContain("Tente de novo");

      // And the person who did not read it and sends the same command again opens no second turn.
      failing = false;
      const { resumePendingChannelIngressPublications } = await import("../backend.js");
      await resumePendingChannelIngressPublications({
        publishPrompt: async (sessionName, payload) => {
          published.push({ sessionName, payload: payload as unknown as Record<string, unknown> });
        },
      });
      await slash(service(), "env-pending", "resumo a");
      expect(published).toHaveLength(1);
      expect(count("channel_backend_ingress_receipts")).toBe(1);
      // One trace for the command, whether published at once, republished by the reconciler or repeated.
      expect(traceEvents("command.invoked")).toHaveLength(1);
    });
  });
});
