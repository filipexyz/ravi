/**
 * A Ravi Command of the agent, reached from Slack in the two ways a person has: the message
 * `#name args` and the slash command `/ravi name args`. The second is the first, typed another
 * way: the same person, the same agent, the same session, metadata and trace, and a turn only
 * when the first would be one.
 *
 * Specs: channels/slack/commands ("Invocation of a command of the agent"), commands.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dbBindCloudThreadRun } from "../../cloud-agents/chat-db.js";
import {
  createContact,
  linkContactIdentity,
  listAccountPendingChats,
  listAccountPendingContacts,
  upsertAgentPlatformIdentity,
} from "../../contacts.js";
import { nats } from "../../nats.js";
import { getOrCreateSession, getSessionByName } from "../../router/index.js";
import { resumePendingChannelIngressPublications } from "../backend.js";
import * as inboundCore from "../../commands/inbound.js";
import * as childAgent from "../../threads/child-agent.js";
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
import { SLACK_COMMAND_MAX_TEXT_LENGTH, SLACK_COMMAND_RAW_TEXT_CAP } from "./slash-commands.js";
import { SlackApiError } from "./client.js";
import { pruneProcessedSlackInboundEnvelopes } from "./inbound-inbox.js";
import { SlackSocketModeService, type SlackSocketModeServiceOptions } from "./socket-mode.js";
import type { SlackSocketEnvelope } from "./types.js";

const ACCOUNT = "ravi-slack";
const RESPONSE_URL = "https://hooks.slack.com/commands/T1/B1/slash-secret";
const AUTHORIZED = "U0AUTH";
const STRANGER = "U0NONE";
/** The neutral sentence a person gets for a conversation or a route that does not admit them. */
const SLASH_NOT_ADMITTED_EXPECTED =
  "O Ravi não responde a você neste chat, então o comando não foi enviado a nenhum agente.";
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
  /** What the bot said in a chat (not privately to a person). */
  let chatPosts: Array<Record<string, unknown>>;
  /** A switch for the configuration the service reads. */
  let configFails = false;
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
    chatPosts = [];
    configFails = false;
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
        postMessage: async (input: Record<string, unknown>) => {
          chatPosts.push(input);
          return { ok: true, ts: "1713000000.999999" };
        },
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
    const person = createContact({ phone: "5511900000031", name: "Pessoa Admitida", status: "allowed" });
    linkContactIdentity(person.id, { channel: "slack", platformUserId: AUTHORIZED, instanceId: ACCOUNT });
    // In the person's DM, both ways: the message as an IM and the slash command in the same conversation.
    await service().handleEnvelope(
      messageEnvelope("env-typed", "#resumo a reuniao", { channel: "D0DM", channelType: "im" }),
    );
    await slash(service(), "env-slash", "resumo a reuniao", { channel: "D0DM" });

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
        principal: runtimeContext.metadata?.actorPrincipal,
        // The ceiling as a collection of what is allowed, not as a string whose length could hide a difference.
        capabilities: (runtimeContext.capabilities ?? [])
          .map((capability) => `${capability.permission}:${capability.objectType}:${capability.objectId}`)
          .sort(),
      };
    };
    expect(effective(asSlash)).toEqual(effective(asMessage));
    // The effective principal is the contact that was linked to the Slack user, built from the fixture's own id,
    // and not whatever both ways happen to resolve to.
    expect(effective(asMessage).principal).toBe(`contact:${person.id}`);
    expect(effective(asSlash).principal).toBe(`contact:${person.id}`);
    // The principal is the contact that was linked to the Slack user, and nobody else's, for both ways of typing.
    for (const turn of [asMessage, asSlash]) {
      const source = turn.payload.source as Record<string, unknown>;
      expect(source).toMatchObject({ actorType: "contact", contactId: person.id });
    }
    // The ceiling of that person is not empty, and is the same whichever way the command arrived.
    expect(effective(asSlash).capabilities.length).toBeGreaterThan(10);
    expect(new Set(effective(asSlash).capabilities)).toEqual(new Set(effective(asMessage).capabilities));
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

  it("takes the kind of a conversation from what Ravi stored, not from the shape of its id", async () => {
    // A direct conversation whose id does not look like one: the stored kind says it is a DM.
    dbUpsertChat({
      channel: "slack",
      instanceId: ACCOUNT,
      platformChatId: "C0ODDDM",
      chatType: "dm",
      title: "C0ODDDM",
    });
    conversationInfo = async (_channel, who) => ({ ok: true, channel: { is_im: true, user: who } });
    await slash(service(), "env-stored-kind", "resumo a", { channel: "C0ODDDM" });
    expect(published).toHaveLength(1);
    expect((published[0]!.payload.context as Record<string, unknown>).isGroup).toBe(false);
  });

  it("reads a typed command at the start of the body that follows a delivery prefix, and not later in the text", async () => {
    const runner = service();
    await runner.handleEnvelope(
      messageEnvelope("env-prefix", ">> #resumo depois do prefixo", { ts: "1713000000.000990" }),
    );
    expect(published).toHaveLength(1);
    expect(commandsOf(published[0])).toHaveLength(1);
    expect(String(published[0]!.payload.prompt)).toContain("Resuma em tres linhas: depois do prefixo");
    // A hashtag later in the text is no invocation.
    await runner.handleEnvelope(messageEnvelope("env-late", "olha isso #resumo a", { ts: "1713000000.000991" }));
    expect(commandsOf(published[1])).toEqual([]);
  });

  it("uses the originally prepared slash definition when the registry changes during users.info", async () => {
    writeCommand(alphaCwd, "resumo", "MARCADOR-A: $ARGUMENTS");
    let replacements = 0;
    const prepared = spyOn(inboundCore, "prepareInboundRaviCommand");
    try {
      // The registry changes AFTER the command was prepared and the subscription exists (the profile read of the
      // person happens later in the intake): what the turn carries is what was prepared, never a second reading.
      const runner = service(config(), {
        webClient: {
          authTest: async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }),
          usersInfo: async () => {
            if (replacements === 0) {
              replacements += 1;
              writeCommand(alphaCwd, "resumo", "MARCADOR-B: $ARGUMENTS");
            }
            return { ok: true, user: { id: AUTHORIZED, profile: { display_name: "Pessoa" } } };
          },
          conversationsInfo: async (input: { channel: string }) => conversationInfo(input.channel, typist),
          postMessage: async (input: Record<string, unknown>) => {
            chatPosts.push(input);
            return { ok: true, ts: "1713000000.999999" };
          },
        } as never,
      });
      await slash(runner, "env-reread", "resumo texto");
      expect(replacements).toBe(1);
      expect(published).toHaveLength(1);
      expect(String(published[0]!.payload.prompt)).toContain("MARCADOR-A: texto");
      expect(String(published[0]!.payload.prompt)).not.toContain("MARCADOR-B");
      // One reading of the registry for the command, and no second one.
      expect(prepared).toHaveBeenCalledTimes(1);
    } finally {
      prepared.mockRestore();
    }
  });

  it("ignores a thread timestamp in the raw slash payload when setting the reply target", async () => {
    const envelope = slashEnvelope("env-extra-thread", "resumo texto");
    (envelope.payload as Record<string, unknown>).thread_ts = "1713000000.000900";
    await service().handleEnvelope(envelope);
    expect(published).toHaveLength(1);
    const source = published[0]!.payload.source as Record<string, unknown>;
    expect(source.chatId).toBe("C1");
    expect(source.threadId).toBeUndefined();
  });

  it("carries the skip-turn mark of a `!!` prefix with the command, and a quote still invokes nothing", async () => {
    const runner = service();
    await runner.handleEnvelope(messageEnvelope("env-skip", "!! #resumo calado", { ts: "1713000000.000992" }));
    expect(published).toHaveLength(1);
    expect(commandsOf(published[0])).toHaveLength(1);
    expect(String(published[0]!.payload.prompt)).toContain("Resuma em tres linhas: calado");
    expect(published[0]!.payload._skipTurn).toBe(true);
    expect(traceEvents("command.invoked")).toHaveLength(1);
    // A quote, as it is typed and as Slack escapes it on the wire.
    await runner.handleEnvelope(messageEnvelope("env-quote", "> #resumo citado", { ts: "1713000000.000993" }));
    await runner.handleEnvelope(messageEnvelope("env-quote-esc", "&gt; #resumo citado", { ts: "1713000000.000994" }));
    expect(commandsOf(published[1])).toEqual([]);
    expect(commandsOf(published[2])).toEqual([]);
    expect(traceEvents("command.invoked")).toHaveLength(1);
  });

  it("acks an agent command before membership returns and before the command is prepared", async () => {
    const prepare = spyOn(inboundCore, "prepareInboundRaviCommand");
    let entered!: () => void;
    const enteredMembership = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const releaseMembership = new Promise<void>((resolve) => {
      release = resolve;
    });
    // What was acked at the very moment Slack is asked (synchronously, not after a continuation).
    const atEntry: { acks: Array<[string, unknown, number, number]> | null } = { acks: null };
    conversationInfo = async () => {
      atEntry.acks = [...acks];
      entered();
      await releaseMembership;
      return { ok: true, channel: { is_member: true } };
    };
    const acks: Array<[string, unknown, number, number]> = [];
    let processing: Promise<unknown> = Promise.resolve();
    try {
      processing = service().handleEnvelope(slashEnvelope("env-ack-order", "resumo texto"), async (id, payload) => {
        acks.push([id, payload, prepare.mock.calls.length, published.length]);
      });
      await enteredMembership;
      // Slack is still being asked: the ack is already out, empty, with nothing prepared and nothing published.
      expect(acks).toEqual([["env-ack-order", undefined, 0, 0]]);
      expect(atEntry.acks).toEqual([["env-ack-order", undefined, 0, 0]]);
    } finally {
      release();
    }
    try {
      await processing;
      expect(acks).toHaveLength(1);
      expect(published).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }
  });

  it("uses the entire raw allowance including separators before counting the argument", async () => {
    // The allowance the spec states, as a literal: a constant changed in the code must not move the test with it.
    expect(SLACK_COMMAND_RAW_TEXT_CAP).toBe(4000);
    const runner = service();
    // Exactly the allowance of the raw text, with a one-character argument after a long run of separators.
    await slash(runner, "env-raw-exact", `resumo${" ".repeat(SLACK_COMMAND_RAW_TEXT_CAP - 7)}a`);
    expect(published).toHaveLength(1);
    expect(commandsOf(published[0])[0]?.arguments).toBe("a");
    expect(sentToPerson()).toEqual([]);
    // One more separator is past the allowance: refused, privately, and nothing more is published.
    await slash(runner, "env-raw-over", `resumo${" ".repeat(SLACK_COMMAND_RAW_TEXT_CAP - 6)}a`);
    expect(published).toHaveLength(1);
    // The WHOLE text is too long (the argument is one letter): its own sentence, said only privately.
    expect(sentToPerson()).toEqual([
      "O texto completo do comando ultrapassa o limite aceito. Encurte o texto e tente novamente.",
    ]);
    expect(chatPosts).toEqual([]);
  });

  describe("the raw allowance of a slash text, in UTF-16 code units, whitespace included", () => {
    const WHOLE_TEXT_TOO_LONG =
      "O texto completo do comando ultrapassa o limite aceito. Encurte o texto e tente novamente.";
    const daemonCommands = () => events.filter((event) => event.topic === "ravi.inbound.command").length;
    let counter = 0;

    /** One refused delivery: an empty ack, ONE private sentence, nothing in the chat, nothing published or sent to the daemon. */
    async function expectWholeTextRefused(text: string, accepts: boolean) {
      counter += 1;
      const before = { published: published.length, said: sentToPerson().length, chat: chatPosts.length };
      const commandsBefore = daemonCommands();
      const { calls } = await slash(service(), `env-whole-${counter}`, text, { accepts });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.payload).toBeUndefined();
      expect(sentToPerson().slice(before.said)).toEqual([WHOLE_TEXT_TOO_LONG]);
      expect(chatPosts).toHaveLength(before.chat);
      expect(published).toHaveLength(before.published);
      expect(daemonCommands()).toBe(commandsBefore);
    }

    /** One accepted delivery: a single new turn whose argument is as typed, and nothing said privately. */
    async function expectRuns(text: string, argumentText: string) {
      counter += 1;
      const before = { published: published.length, said: sentToPerson().length };
      await slash(service(), `env-whole-${counter}`, text);
      expect(published).toHaveLength(before.published + 1);
      expect(commandsOf(published.at(-1))[0]?.arguments).toBe(argumentText);
      expect(sentToPerson()).toHaveLength(before.said);
    }

    for (const accepts of [true, false]) {
      it(`refuses the whole text when the argument is also past 500 (accepts_response_payload=${accepts})`, async () => {
        // 4,001 units and a 3,994 code-point argument: the whole text wins.
        await expectWholeTextRefused(`resumo ${"x".repeat(3994)}`, accepts);
      });
    }

    it("counts the whitespace before the name and the whitespace after the argument", async () => {
      await expectWholeTextRefused(`${" ".repeat(3993)}resumo a`, true);
      await expectWholeTextRefused(`resumo a${" ".repeat(3993)}`, true);
    });

    it("counts UTF-16 code units, not bytes and not code points", async () => {
      // Exactly 4,000 units: one turn, the argument is the single character, nothing said.
      await expectRuns(`resumo${" ".repeat(3993)}中`, "中");
      await expectRuns(`resumo${" ".repeat(3992)}😀`, "😀");
      // One more unit (the emoji is two): the whole text is past the allowance.
      await expectWholeTextRefused(`resumo${" ".repeat(3993)}😀`, true);
    });

    it("measures the original Slack text before Unicode or newline normalization", async () => {
      // 4,001 units as typed ("e" plus a combining accent), 4,000 once composed: the typed text decides.
      const spaces = " ".repeat(3993);
      await expectWholeTextRefused(`resumo${spaces}é`, true);
      await expectRuns(`resumo${spaces}é`, "é");

      // 4,001 units with CRLF (two), 4,000 with a lone LF: the typed line break decides.
      const separators = " ".repeat(3991);
      await expectWholeTextRefused(`resumo${separators}\r\naX`, true);
      await expectRuns(`resumo${separators}\naX`, "aX");
    });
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
    let askedSlack = 0;
    conversationInfo = async (channel, who) => {
      askedSlack += 1;
      return { ok: true, channel: channel.startsWith("D") ? { is_im: true, user: who } : { is_member: true } };
    };
    for (const [index, channel] of ["C0PRIVATE", "D0OTHERS"].entries()) {
      await slash(runner, `env-unknown-chat-${index}`, "resumo a", { channel });
    }

    expect(conversationFootprint()).toEqual(before);
    expect(sentToPerson()).toHaveLength(2);
    for (const said of sentToPerson()) expect(said).not.toMatch(/resumo|alpha|beta/i);
    // The neutral sentence, and Slack is not even asked about a conversation Ravi does not know.
    for (const said of sentToPerson()) expect(said).toBe(SLASH_NOT_ADMITTED_EXPECTED);
    expect(askedSlack).toBe(0);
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

    it("says it could not confirm, and claims nothing, when Slack cannot say: it fails, says nothing, or the client has no such call", async () => {
      const runner = service();
      const answers: Array<() => Promise<unknown>> = [
        async () => {
          throw new Error("ratelimited");
        },
        async () => ({ ok: true }),
        async () => ({ ok: true, channel: {} }),
        async () => ({ ok: true, channel: { is_im: true } }),
      ];
      for (const [index, answer] of answers.entries()) {
        conversationInfo = answer;
        await slash(runner, `env-doubt-${index}`, "resumo a", { channel: "C1" });
      }
      expect(published).toEqual([]);
      expect(sentToPerson()).toHaveLength(4);
      // Said only on the response URL: nothing of it reaches the chat.
      expect(chatPosts).toEqual([]);
      // The unconfirmed sentence, never the neutral one ("Ravi does not answer you here" would be a claim), and
      // no invitation to send it again right now.
      for (const said of sentToPerson()) {
        expect(said).toContain("Não consegui confirmar o estado deste comando");
        expect(said).toContain("Não envie de novo agora");
        expect(said).not.toContain("não responde a você neste chat");
      }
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
          postMessage: async (input: Record<string, unknown>) => {
            chatPosts.push(input);
            return { ok: true, ts: "1713000000.999998" };
          },
        } as never,
      });
      posts.length = 0;
      await slash(noCall, "env-nocall", "resumo a");
      expect(published).toEqual([]);
      expect(chatPosts).toEqual([]);
      expect(sentToPerson()).toHaveLength(1);
      expect(sentToPerson()[0]).toContain("Não consegui confirmar o estado deste comando");
    });

    it("says the neutral sentence only when Slack says the app is not there: not a member, or cannot see it", async () => {
      const runner = service();
      const answers: Array<() => Promise<unknown>> = [
        async () => ({ ok: true, channel: { is_member: false } }),
        async () => ({ ok: true, channel: { is_im: true, user: "U0SOMEONEELSE" } }),
        async () => {
          throw new SlackApiError("conversations.info", "channel_not_found");
        },
      ];
      for (const [index, answer] of answers.entries()) {
        conversationInfo = answer;
        await slash(runner, `env-absent-${index}`, "resumo a", { channel: "C1" });
      }
      expect(published).toEqual([]);
      expect(sentToPerson()).toHaveLength(3);
      for (const said of sentToPerson()) {
        expect(said).toContain("não responde a você neste chat");
        expect(said).not.toContain("Não consegui confirmar");
      }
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
    // The limit the spec states, as a literal: a constant changed in the code must not move the test with it.
    expect(SLACK_COMMAND_MAX_TEXT_LENGTH).toBe(500);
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
    // The ARGUMENT is past 500 characters: the sentence about the argument, said only privately, both times.
    const argumentTooLong =
      "O argumento depois do nome do comando em `/ravi` passa de 500 caracteres e não foi enviado a ninguém. Encurte, ou mande como mensagem normal começando com `#nome`.";
    expect(sentToPerson()).toEqual([argumentTooLong, argumentTooLong]);
    expect(chatPosts).toEqual([]);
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
    it("never invites the person to send it again: nothing accepted is a state that could not be confirmed", async () => {
      const runner = service();
      (runner as unknown as { routeMessage: () => Promise<void> }).routeMessage = mock(async () => {
        throw new Error("boom");
      });
      await expect(slash(runner, "env-boom", "resumo a").then((r) => r.result)).resolves.toBe("ignored");
      expect(published).toEqual([]);
      expect(count("channel_backend_ingress_receipts")).toBe(0);
      expect(sentToPerson()).toHaveLength(1);
      expect(sentToPerson()[0]).toContain("Não consegui confirmar o estado deste comando");
      expect(sentToPerson()[0]).toContain("Não envie de novo agora");
      expect(sentToPerson()[0]).not.toContain("Tente de novo");
      expect(sentToPerson()[0]).not.toContain("nada rodou");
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

  describe("the three classes of defect of the review, over the whole flow", () => {
    // Class 1: an effect written BEFORE the decision. Class 2: a weak key of deduplication. Class 3: a failure outside
    // the handling that answers the person.

    const FOOTPRINT_TABLES = ["chat_messages", "chat_participants", "channel_backend_ingress_receipts", "sessions"];

    it("[class 1] writes nothing when the agent that answers is not the one the command was prepared from", async () => {
      const runner = service();
      const threadTs = "1713000000.000800";
      // The thread has no agent of its own, but the preparation is made to read one (beta) and the commit reads none
      // (alpha, the route's): a change between the two readings. Nothing may be written, nothing sent.
      const reads = spyOn(childAgent, "chosenThreadChildAgentId").mockImplementationOnce(() => "beta");
      const sessionsBefore = count("sessions");
      const before = FOOTPRINT_TABLES.map(count);
      const eventsBefore = events.length;
      try {
        await runner.handleEnvelope(
          messageEnvelope("env-diverge", "#ambos pergunta", { ts: "1713000000.000810", threadTs }),
        );
      } finally {
        reads.mockRestore();
      }
      expect(FOOTPRINT_TABLES.map(count)).toEqual(before);
      expect(count("sessions")).toBe(sessionsBefore);
      expect(published).toEqual([]);
      expect(events.length).toBe(eventsBefore);
      expect(traceEvents("command.invoked")).toEqual([]);
      // The person who typed it in the chat is told, and nothing else is said.
      expect(chatPosts).toHaveLength(1);
      expect(String(chatPosts[0]?.text)).toContain("Nada foi enviado");
    });

    it("[class 2] keeps the trace of two chats that feed one session, and adds none for a repeat", async () => {
      const shared: RouterConfig = {
        ...config(),
        routes: [
          {
            pattern: "group:C1",
            accountId: ACCOUNT,
            agent: "alpha",
            session: "shared-alpha",
            priority: 100,
            policy: "open",
            channel: "slack",
          },
          {
            pattern: "group:C3",
            accountId: ACCOUNT,
            agent: "alpha",
            session: "shared-alpha",
            priority: 100,
            policy: "open",
            channel: "slack",
          },
        ],
      };
      const runner = service(shared);
      const ts = "1713000000.000900";
      await runner.handleEnvelope(messageEnvelope("env-shared-1", "#resumo primeiro", { channel: "C1", ts }));
      await runner.handleEnvelope(messageEnvelope("env-shared-2", "#resumo segundo", { channel: "C3", ts }));
      expect(published).toHaveLength(2);
      expect(published[0]!.sessionName).toBe(published[1]!.sessionName);
      expect(count("channel_backend_ingress_receipts")).toBe(2);
      expect(traceEvents("command.invoked")).toHaveLength(2);

      // The same message again (a redelivery with its own envelope): no new turn, no new trace.
      await runner.handleEnvelope(messageEnvelope("env-shared-1-again", "#resumo primeiro", { channel: "C1", ts }));
      expect(count("channel_backend_ingress_receipts")).toBe(2);
      expect(traceEvents("command.invoked")).toHaveLength(2);
    });

    it("[class 2] writes the trace of a typed command that cannot render once, and keeps it per chat", async () => {
      const runner = service();
      const ts = "1713000000.000950";
      await runner.handleEnvelope(messageEnvelope("env-fail-1", "#fechado a", { ts }));
      await runner.handleEnvelope(messageEnvelope("env-fail-1-again", "#fechado a", { ts }));
      expect(traceEvents("command.failed")).toHaveLength(1);
    });

    it("[class 1] recovers the trace of a command accepted by a runner that died before writing it", async () => {
      let failing = true;
      publishPrompt = async (sessionName, payload) => {
        if (failing) throw new Error("runner died here");
        published.push({ sessionName, payload: payload as unknown as Record<string, unknown> });
      };
      await slash(service(), "env-died", "resumo a");
      expect(count("channel_backend_ingress_receipts")).toBe(1);
      // The runner died after the receipt and before anything else of its own: no trace exists.
      getDb().prepare("DELETE FROM session_events WHERE event_type = 'command.invoked'").run();
      expect(traceEvents("command.invoked")).toEqual([]);

      failing = false;
      const publisher = async (sessionName: string, payload: unknown) => {
        published.push({ sessionName, payload: payload as unknown as Record<string, unknown> });
      };
      getDb().prepare("UPDATE channel_backend_ingress_receipts SET publish_claim_expires_at = 0").run();
      await resumePendingChannelIngressPublications({ publishPrompt: publisher as never, now: Date.now() + 3_600_000 });
      await resumePendingChannelIngressPublications({ publishPrompt: publisher as never, now: Date.now() + 3_600_000 });
      const { result } = await slash(service(), "env-died", "resumo a");
      expect(result).toBe("duplicate");
      expect(published).toHaveLength(1);
      expect(traceEvents("command.invoked")).toHaveLength(1);
      expect(sentToPerson().filter((said) => /não envie de novo/i.test(said))).toHaveLength(1);
    });

    describe("[class 3] a failure before the intake has the command is answered, once, in private", () => {
      const cases: Array<{ name: string; break: () => () => void }> = [
        {
          name: "the configuration cannot be read",
          break: () => {
            configFails = true;
            return () => {
              configFails = false;
            };
          },
        },
        {
          name: "the receipt cannot be read",
          break: () => {
            getDb().exec("ALTER TABLE channel_backend_ingress_receipts RENAME TO receipts_hidden");
            return () => getDb().exec("ALTER TABLE receipts_hidden RENAME TO channel_backend_ingress_receipts");
          },
        },
        {
          name: "the chat cannot be read",
          break: () => {
            getDb().exec("ALTER TABLE chats RENAME TO chats_hidden");
            return () => getDb().exec("ALTER TABLE chats_hidden RENAME TO chats");
          },
        },
      ];
      for (const [index, broken] of cases.entries()) {
        it(`when ${broken.name}`, async () => {
          const runner = service(config(), {
            getRouterConfig: () => {
              if (configFails) throw new Error("config unreadable");
              return config();
            },
          });
          const restore = broken.break();
          let result: string;
          let calls: Array<{ envelopeId: string; payload?: Record<string, unknown> }>;
          try {
            ({ result, calls } = await slash(runner, `env-prefail-${index}`, "resumo a"));
          } finally {
            restore();
          }
          expect(result).toBe("ignored");
          expect(calls).toEqual([{ envelopeId: `env-prefail-${index}`, payload: undefined }]);
          expect(published).toEqual([]);
          expect(count("channel_backend_ingress_receipts")).toBe(0);
          expect(sentToPerson()).toHaveLength(1);
          expect(sentToPerson()[0]).toContain("Não envie de novo agora");
          expect(sentToPerson()[0]).not.toContain("Tente de novo");
        });
      }
    });

    describe("[round 4] faults injected into each write and read of the flow", () => {
      /** A SQLite trigger that refuses the write: the fault is in the database, as a real failure of it would be. */
      function refuse(name: string, event: "INSERT" | "UPDATE", table: string, when = ""): () => void {
        getDb().exec(
          `CREATE TRIGGER ${name} BEFORE ${event} ON ${table} ${when ? `WHEN ${when}` : ""} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
        );
        return () => getDb().exec(`DROP TRIGGER IF EXISTS ${name}`);
      }
      const refuseInboxMark = () => {
        // The inbox creates its table on first use: use it once so the fault has a table to live on.
        pruneProcessedSlackInboundEnvelopes({ scopeId: ACCOUNT, olderThan: 0 });
        return refuse("refuse_inbox_mark", "UPDATE", "slack_inbound_envelopes", "NEW.state = 'processed'");
      };
      const refuseCommandTrace = () =>
        refuse("refuse_command_trace", "INSERT", "session_events", "NEW.event_type = 'command.invoked'");
      /** The warnings said to a chat: the response of the session, which is what a typed failure becomes. */
      function chatWarnings(): number {
        return ((emitSpy?.mock.calls ?? []) as unknown[][]).filter((call) => String(call[0]).endsWith(".response"))
          .length;
      }
      async function settle(runner: SlackSocketModeService, envelope: SlackSocketEnvelope): Promise<void> {
        try {
          await runner.handleEnvelope(envelope);
        } catch {
          // A failure the runner raises is what makes the inbox keep the envelope for another attempt.
        }
      }
      const reconcileAll = async () => {
        getDb().prepare("UPDATE channel_backend_ingress_receipts SET publish_claim_expires_at = 0").run();
        return resumePendingChannelIngressPublications({
          publishPrompt: (async (sessionName: string, payload: unknown) => {
            published.push({ sessionName, payload: payload as unknown as Record<string, unknown> });
          }) as never,
          now: Date.now() + 3_600_000,
        });
      };

      it("[B8] a slash command whose trace cannot be written is not published: the receipt waits and the next attempt traces, then publishes", async () => {
        const lift = refuseCommandTrace();
        const { calls } = await slash(service(), "env-b8-slash", "resumo a");
        expect(calls).toEqual([{ envelopeId: "env-b8-slash", payload: undefined }]);
        // Accepted durably, traced nowhere, published nowhere, and the person told it is queued.
        expect(count("channel_backend_ingress_receipts")).toBe(1);
        expect(published).toEqual([]);
        expect(traceEvents("command.invoked")).toEqual([]);
        expect(sentToPerson()).toHaveLength(1);
        expect(sentToPerson()[0]).toContain("não envie de novo");

        lift();
        const outcome = await reconcileAll();
        expect(outcome.published).toBe(1);
        expect(published).toHaveLength(1);
        expect(traceEvents("command.invoked")).toHaveLength(1);
        // A repeat of the envelope, in another service, is the same command: no second publication, no second trace.
        const { result } = await slash(service(), "env-b8-slash", "resumo a");
        expect(result).toBe("duplicate");
        await reconcileAll();
        expect(published).toHaveLength(1);
        expect(traceEvents("command.invoked")).toHaveLength(1);
        expect(count("channel_backend_ingress_receipts")).toBe(1);
      });

      it("[B8] a typed command whose trace cannot be written is not published either, and is traced then published by the next attempt", async () => {
        const lift = refuseCommandTrace();
        const runner = service();
        await settle(runner, messageEnvelope("env-b8-typed", "#resumo a", { ts: "1713000000.001100" }));
        expect(count("channel_backend_ingress_receipts")).toBe(1);
        expect(published).toEqual([]);
        expect(traceEvents("command.invoked")).toEqual([]);

        lift();
        await reconcileAll();
        expect(published).toHaveLength(1);
        expect(traceEvents("command.invoked")).toHaveLength(1);
        // The inbox still holds the envelope: its redelivery adds neither a turn nor a trace nor a warning.
        await service().resumePendingInboundEnvelopes();
        await reconcileAll();
        expect(published).toHaveLength(1);
        expect(traceEvents("command.invoked")).toHaveLength(1);
        expect(count("channel_backend_ingress_receipts")).toBe(1);
        expect(chatWarnings()).toBe(0);
      });

      // B11 (decision: the atomicity of this sequence is a separate decision of the core): a write of the
      // infrastructure that fails in the middle of the sequence leaves exactly what was already written, and never
      // a prompt, a receipt, a trace or an event of a turn; the person is told the state could not be confirmed;
      // a new invocation is a new invocation. The residue is asserted by QUANTITY, per table, in the two databases
      // (the state database and the contacts one) and in the notifications published before the receipt.
      type Counts = Record<string, number>;
      const HANDLE = (kind: "slash" | "typed") =>
        kind === "slash" ? "slack_interaction_response_urls" : "slack_inbound_envelopes";
      function countsOf(database: Database): Counts {
        const names = (
          database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
        ).map((row) => row.name);
        return Object.fromEntries(
          names
            // The counters of AUTOINCREMENT tables are not state anyone reads. The instance's workspace record
            // (`slack_instance_teams`) is written by the bot-identity lookup (auth.test) whenever it resolves, one row
            // per instance and independent of any turn, so it is not part of the residue of a sequence.
            .filter((name) => name !== "sqlite_sequence" && name !== "slack_instance_teams")
            .map((name) => [name, (database.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]),
        );
      }
      function contactsCounts(): Counts {
        // The contacts database is created on first use: touch it so the snapshot never mistakes its creation for a write.
        listAccountPendingContacts(ACCOUNT);
        const file = join(stateDir ?? "", "chat.db");
        if (!existsSync(file)) return {};
        const database = new Database(file, { readonly: true });
        try {
          return countsOf(database);
        } finally {
          database.close();
        }
      }
      function snapshot() {
        return { state: countsOf(getDb()), contacts: contactsCounts(), topics: events.length };
      }
      /** The tables whose row count changed since `before`, with by how much; the counters excluded. */
      function deltaSince(before: ReturnType<typeof snapshot>) {
        const diff = (was: Counts, now: Counts): Counts =>
          Object.fromEntries(
            Object.keys({ ...was, ...now })
              .filter((name) => (now[name] ?? 0) !== (was[name] ?? 0))
              .sort()
              .map((name) => [name, (now[name] ?? 0) - (was[name] ?? 0)]),
          );
        const now = snapshot();
        return {
          state: diff(before.state, now.state),
          contacts: diff(before.contacts, now.contacts),
          topics: events
            .slice(before.topics)
            .map((event) => event.topic)
            .filter((topic) => topic.startsWith("ravi.inbound.") && topic.endsWith(".created")),
        };
      }

      const SEQUENCE_TABLES = [
        "sessions",
        "session_chat_subscriptions",
        "chat_messages",
        "chat_participants",
        "channel_backend_ingress_receipts",
      ];
      /** Exactly what each refused write leaves in the state database (the handle row depends on the kind). */
      const EXPECTED_STATE: Record<string, (kind: "slash" | "typed") => Counts> = {
        sessions: (kind) => ({ [HANDLE(kind)]: 1 }),
        session_chat_subscriptions: (kind) => ({ sessions: 1, [HANDLE(kind)]: 1 }),
        chat_messages: (kind) => ({ session_chat_subscriptions: 1, sessions: 1, [HANDLE(kind)]: 1 }),
        chat_participants: (kind) => ({
          chat_messages: 1,
          session_chat_subscriptions: 1,
          sessions: 1,
          [HANDLE(kind)]: 1,
        }),
        channel_backend_ingress_receipts: (kind) => ({
          chat_messages: 1,
          chat_participants: 1,
          session_chat_subscriptions: 1,
          sessions: 1,
          [HANDLE(kind)]: 1,
        }),
      };
      /** The creation of the session is announced before the receipt, so only the refused receipt leaves it announced. */
      const EXPECTED_TOPICS: Record<string, string[]> = {
        sessions: [],
        session_chat_subscriptions: [],
        chat_messages: [],
        chat_participants: [],
        channel_backend_ingress_receipts: ["ravi.inbound.session.created"],
      };
      /** How many creations of the session are announced once the retry is done: one, and never two. */
      const ANNOUNCED_AFTER_RETRY: Record<string, number> = {
        sessions: 1,
        session_chat_subscriptions: 0,
        chat_messages: 0,
        chat_participants: 0,
        channel_backend_ingress_receipts: 1,
      };
      /** Canonical messages once a NEW slash invocation follows the fault: the residue's one (if any) plus its own. */
      const MESSAGES_AFTER_NEW_INVOCATION: Record<string, number> = {
        sessions: 1,
        session_chat_subscriptions: 1,
        chat_messages: 1,
        chat_participants: 2,
        channel_backend_ingress_receipts: 2,
      };
      const SORTED = (counts: Counts): Counts =>
        Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));

      for (const table of SEQUENCE_TABLES) {
        it(`[B11] a slash command whose write to ${table} leaves exactly the listed residue and says it could not confirm`, async () => {
          const runner = service();
          const before = snapshot();
          const lift = refuse(`refuse_${table}`, "INSERT", table);
          const { calls } = await slash(runner, `env-b11-${table}`, "resumo a");
          lift();
          expect(calls).toEqual([{ envelopeId: `env-b11-${table}`, payload: undefined }]);
          const left = deltaSince(before);
          expect(SORTED(left.state)).toEqual(SORTED(EXPECTED_STATE[table]!("slash")));
          expect(left.contacts).toEqual({});
          expect(left.topics).toEqual(EXPECTED_TOPICS[table]);
          expect(published).toEqual([]);
          expect(count("channel_backend_ingress_receipts")).toBe(0);
          expect(traceEvents("command.invoked")).toEqual([]);
          expect(sentToPerson()).toHaveLength(1);
          expect(sentToPerson()[0]).toContain("Não consegui confirmar o estado deste comando");
          expect(sentToPerson()[0]).toContain("Não envie de novo agora");
          expect(sentToPerson()[0]).not.toContain("Tente de novo");

          // A new invocation, after the fault is gone, is a new invocation: one turn, one receipt, one trace, one
          // session and one subscription, and the creation of the session is announced once.
          await slash(service(), `env-b11-${table}-again`, "resumo a");
          expect(published).toHaveLength(1);
          expect(count("channel_backend_ingress_receipts")).toBe(1);
          expect(traceEvents("command.invoked")).toHaveLength(1);
          expect(count("sessions")).toBe(1);
          expect(count("session_chat_subscriptions")).toBe(1);
          // What is NEW with each slash invocation (its own handle and its own canonical message) sits next to the
          // residue of the previous one; what is shared (session, subscription) is not doubled.
          expect(count("chat_messages")).toBe(MESSAGES_AFTER_NEW_INVOCATION[table]!);
          expect(count("slack_interaction_response_urls")).toBe(2);
          // The person is ONE participant of the chat, whatever the recovery (the shared entity is not doubled).
          expect(count("chat_participants")).toBe(1);
          // Never announced twice: what the failed attempt announced stays announced, and a session it created before
          // announcing it is not announced by the retry (the retry finds the session already there).
          expect(events.filter((event) => event.topic === "ravi.inbound.session.created")).toHaveLength(
            ANNOUNCED_AFTER_RETRY[table],
          );
        });

        it(`[B11] a typed command whose write to ${table} leaves exactly the listed residue and is delivered by its redelivery`, async () => {
          const runner = service();
          const before = snapshot();
          const lift = refuse(`refuse_${table}_typed`, "INSERT", table);
          await settle(runner, messageEnvelope(`env-b11-typed-${table}`, "#resumo a", { ts: "1713000000.001200" }));
          lift();
          const left = deltaSince(before);
          expect(SORTED(left.state)).toEqual(SORTED(EXPECTED_STATE[table]!("typed")));
          expect(left.contacts).toEqual({});
          expect(left.topics).toEqual(EXPECTED_TOPICS[table]);
          expect(published).toEqual([]);
          expect(count("channel_backend_ingress_receipts")).toBe(0);
          expect(traceEvents("command.invoked")).toEqual([]);
          expect(chatWarnings()).toBe(0);

          // The inbox kept the envelope: its redelivery is the one turn, with the one session, message and subscription.
          await service().resumePendingInboundEnvelopes();
          expect(published).toHaveLength(1);
          expect(count("channel_backend_ingress_receipts")).toBe(1);
          expect(traceEvents("command.invoked")).toHaveLength(1);
          expect(count("sessions")).toBe(1);
          // The redelivery of the SAME event keeps one canonical message and one inbox row.
          expect(count("chat_messages")).toBe(1);
          expect(count("slack_inbound_envelopes")).toBe(1);
          expect(count("session_chat_subscriptions")).toBe(1);
          // The person is ONE participant of the chat, whatever the recovery (the shared entity is not doubled).
          expect(count("chat_participants")).toBe(1);
          // Never announced twice: what the failed attempt announced stays announced, and a session it created before
          // announcing it is not announced by the retry (the retry finds the session already there).
          expect(events.filter((event) => event.topic === "ravi.inbound.session.created")).toHaveLength(
            ANNOUNCED_AFTER_RETRY[table],
          );
        });
      }

      // Root reads a directory whatever its mode: where the mode cannot deny the read, the case cannot be staged.
      const canDenyDirectoryRead = (() => {
        const probe = mkdtempSync(join(tmpdir(), "ravi-perm-probe-"));
        try {
          chmodSync(probe, 0o000);
          try {
            readdirSync(probe);
            return false;
          } catch {
            return true;
          }
        } finally {
          chmodSync(probe, 0o755);
          rmSync(probe, { recursive: true, force: true });
        }
      })();

      it.skipIf(!canDenyDirectoryRead)(
        "[reads] a slash command whose registry cannot be read is answered as unconfirmed and leaves no turn",
        async () => {
          const dir = join(alphaCwd, ".ravi", "commands");
          chmodSync(dir, 0o000);
          try {
            await slash(service(), "env-read-registry", "resumo a");
          } finally {
            chmodSync(dir, 0o755);
          }
          expect(published).toEqual([]);
          expect(count("channel_backend_ingress_receipts")).toBe(0);
          expect(traceEvents("command.invoked")).toEqual([]);
          expect(sentToPerson()).toHaveLength(1);
          expect(sentToPerson()[0]).toContain("Não envie de novo agora");
          expect(sentToPerson()[0]).not.toContain(workspace);
        },
      );

      it("[reads] a typed command whose receipt cannot be read leaves no turn and is delivered by its redelivery", async () => {
        const runner = service();
        getDb().exec("ALTER TABLE channel_backend_ingress_receipts RENAME TO receipts_hidden");
        try {
          await settle(runner, messageEnvelope("env-read-receipt", "#resumo a", { ts: "1713000000.001250" }));
        } finally {
          getDb().exec("ALTER TABLE receipts_hidden RENAME TO channel_backend_ingress_receipts");
        }
        expect(published).toEqual([]);
        expect(count("channel_backend_ingress_receipts")).toBe(0);
        expect(chatWarnings()).toBe(0);
        await service().resumePendingInboundEnvelopes();
        expect(published).toHaveLength(1);
        expect(count("channel_backend_ingress_receipts")).toBe(1);
        expect(traceEvents("command.invoked")).toHaveLength(1);
      });

      for (const kind of ["slash", "typed"] as const) {
        it(`[B11] with the contacts intake on, a refused receipt of a ${kind} command leaves exactly the contact it captured, once`, async () => {
          const intake = () => service(config({ instance: { contactIntakeMode: "discovered" } }));
          // Somebody else's first message: the one-time bookkeeping of the contacts database is not this person's.
          await intake().handleEnvelope(
            messageEnvelope("env-b11-warm", "oi", { channel: "C2", user: "U0WARM", ts: "1713000000.001390" }),
          );
          published.length = 0;
          const before = snapshot();
          const lift = refuse(`refuse_receipts_discovered_${kind}`, "INSERT", "channel_backend_ingress_receipts");
          if (kind === "slash") await slash(intake(), "env-b11-contact", "resumo a");
          else await settle(intake(), messageEnvelope("env-b11-contact", "#resumo a", { ts: "1713000000.001400" }));
          lift();
          const left = deltaSince(before);
          expect(SORTED(left.state)).toEqual(
            SORTED({
              chat_messages: 1,
              chat_participants: 1,
              session_chat_subscriptions: 1,
              sessions: 1,
              [HANDLE(kind)]: 1,
            }),
          );
          // The person the intake captured: one contact, its platform identity, its policy and the events of both.
          expect(SORTED(left.contacts)).toEqual(
            SORTED({
              contact_events: 2,
              contact_policies: 1,
              contacts: 1,
              identity_link_events: 1,
              platform_identities: 1,
            }),
          );
          expect(left.topics).toEqual(["ravi.inbound.session.created"]);
          expect(published).toEqual([]);

          // A new invocation or the redelivery adds the turn and nothing of the above: not a second contact, not a
          // second notification.
          const afterFault = snapshot();
          if (kind === "slash") await slash(intake(), "env-b11-contact-again", "resumo a");
          else await intake().resumePendingInboundEnvelopes();
          const retry = deltaSince(afterFault);
          expect(retry.contacts).toEqual({});
          expect(retry.topics).toEqual([]);
          expect(published).toHaveLength(1);
          expect(retry.state.channel_backend_ingress_receipts).toBe(1);
          expect(traceEvents("command.invoked")).toHaveLength(1);
        });
      }

      it("[B11] a typed command in a thread leaves exactly the lifecycle row and the notifications it published", async () => {
        const parentTs = "1713000000.001500";
        await service().handleEnvelope(messageEnvelope("env-b11-parent", "oi", { ts: parentTs }));
        published.length = 0;
        const before = snapshot();
        const lift = refuse("refuse_receipts_thread", "INSERT", "channel_backend_ingress_receipts");
        await settle(
          service(),
          messageEnvelope("env-b11-thread", "#resumo a", { ts: "1713000000.001510", threadTs: parentTs }),
        );
        lift();
        const left = deltaSince(before);
        expect(SORTED(left.state)).toEqual(
          SORTED({
            chat_messages: 1,
            chat_participants: 1,
            chats: 1,
            session_chat_subscriptions: 1,
            sessions: 1,
            slack_inbound_envelopes: 1,
            slack_thread_lifecycle: 1,
          }),
        );
        expect(left.contacts).toEqual({});
        expect(left.topics).toEqual(["ravi.inbound.thread.created", "ravi.inbound.session.created"]);
        const lifecycle = getDb()
          .prepare("SELECT source, status FROM slack_thread_lifecycle ORDER BY rowid DESC LIMIT 1")
          .get() as { source: string; status: string };
        expect(lifecycle).toEqual({ source: "inbound", status: "open" });
        expect(published).toEqual([]);

        const afterFault = snapshot();
        await service().resumePendingInboundEnvelopes();
        const retry = deltaSince(afterFault);
        // The turn, and nothing that was already written or announced.
        expect(retry.state.slack_thread_lifecycle).toBeUndefined();
        expect(retry.state.sessions).toBeUndefined();
        expect(retry.topics).toEqual([]);
        expect(published).toHaveLength(1);
        expect(retry.state.channel_backend_ingress_receipts).toBe(1);
        expect(traceEvents("command.invoked")).toHaveLength(1);
      });

      it("[B14] an ordinary message keeps its best-effort bookkeeping when the subscription cannot be written", async () => {
        const lift = refuse("refuse_subscription_plain", "INSERT", "session_chat_subscriptions");
        await service().handleEnvelope(messageEnvelope("env-b14-plain", "oi", { ts: "1713000000.001600" }));
        lift();
        expect(published).toHaveLength(1);
        expect(count("session_chat_subscriptions")).toBe(0);
        expect(count("channel_backend_ingress_receipts")).toBe(1);
      });

      it("[B15] a redelivery of an accepted typed command does not route again, even when the route has moved to another ADMITTED agent", async () => {
        const lift = refuseInboxMark();
        await settle(service(), messageEnvelope("env-b15", "#ambos oi", { ts: "1713000000.001700" }));
        expect(published).toHaveLength(1);
        lift();
        // Between the deliveries the chat is detached from the session and the route points to the other agent.
        getDb().prepare("DELETE FROM session_chat_subscriptions").run();
        const rerouted = config();
        rerouted.routes = [{ ...rerouted.routes[0]!, agent: "beta" }, ...rerouted.routes.slice(1)];
        const before = snapshot();
        await service(rerouted).resumePendingInboundEnvelopes();
        const left = deltaSince(before);
        // The inbox is concluded and nothing else changes: no session, subscription, message or notification.
        expect(left.state.sessions).toBeUndefined();
        expect(left.state.session_chat_subscriptions).toBeUndefined();
        expect(left.state.chat_messages).toBeUndefined();
        expect(left.topics).toEqual([]);
        expect(count("sessions")).toBe(1);
        expect(count("session_chat_subscriptions")).toBe(0);
        expect(published).toHaveLength(1);
        expect(count("channel_backend_ingress_receipts")).toBe(1);
        expect(chatWarnings()).toBe(0);
      });

      it("[B16] a refusal already said is not turned into a run by a redelivery, and a new message reads the registry", async () => {
        const lift = refuseInboxMark();
        await settle(service(), messageEnvelope("env-b16", "#fechado oi", { ts: "1713000000.001800" }));
        lift();
        expect(chatWarnings()).toBe(1);
        expect(published).toEqual([]);
        // The definition is enabled, and the SAME message arrives again in another service.
        writeCommand(alphaCwd, "fechado", "Agora roda: $ARGUMENTS");
        await service().resumePendingInboundEnvelopes();
        expect(published).toEqual([]);
        expect(count("channel_backend_ingress_receipts")).toBe(0);
        expect(traceEvents("command.invoked")).toEqual([]);
        expect(traceEvents("command.failed")).toHaveLength(1);
        expect(chatWarnings()).toBe(1);
        // A NEW message (another id) uses the definition as it is now.
        await service().handleEnvelope(messageEnvelope("env-b16-new", "#fechado outra", { ts: "1713000000.001810" }));
        expect(published).toHaveLength(1);
        expect(String(published[0]!.payload.prompt)).toContain("Agora roda: outra");
        expect(traceEvents("command.invoked")).toHaveLength(1);
        expect(chatWarnings()).toBe(1);
      });

      /** A slash envelope without its `envelope_id`, with or without a `trigger_id`. */
      function bareSlashEnvelope(withTrigger: boolean): SlackSocketEnvelope {
        const envelope = slashEnvelope("unused", "resumo a") as unknown as {
          envelope_id?: string;
          payload: Record<string, unknown>;
        };
        envelope.envelope_id = undefined;
        if (!withTrigger) envelope.payload.trigger_id = undefined;
        return envelope as unknown as SlackSocketEnvelope;
      }

      it("[B17] a slash command with no envelope id is named by its trigger id: one turn for two services", async () => {
        const first = await service().handleEnvelope(bareSlashEnvelope(true), async () => {});
        const second = await service().handleEnvelope(bareSlashEnvelope(true), async () => {});
        expect([first, second]).toEqual(["processed", "duplicate"]);
        expect(published).toHaveLength(1);
        expect(count("channel_backend_ingress_receipts")).toBe(1);
        expect(traceEvents("command.invoked")).toHaveLength(1);
      });

      it("[B17] a slash command with neither envelope id nor trigger id does not run, in any service", async () => {
        const first = await service().handleEnvelope(bareSlashEnvelope(false), async () => {});
        const second = await service().handleEnvelope(bareSlashEnvelope(false), async () => {});
        expect([first, second]).toEqual(["ignored", "ignored"]);
        expect(published).toEqual([]);
        expect(count("channel_backend_ingress_receipts")).toBe(0);
        expect(traceEvents("command.invoked")).toEqual([]);
        expect(sentToPerson()).toHaveLength(2);
        for (const said of sentToPerson()) expect(said).toContain("Não consegui identificar esse comando");
      });

      it("[B12] says a typed failure once for one Slack event, whichever envelope carries it", async () => {
        const runner = service();
        const ts = "1713000000.001300";
        await runner.handleEnvelope(messageEnvelope("env-w-1", "#fechado a", { ts }));
        await runner.handleEnvelope(messageEnvelope("env-w-2", "#fechado a", { ts }));
        await service().handleEnvelope(messageEnvelope("env-w-3", "#fechado a", { ts }));
        expect(traceEvents("command.failed")).toHaveLength(1);
        expect(chatWarnings()).toBe(1);
      });

      it("[B12] says a typed failure once when the inbox cannot mark the envelope done and another service takes it again", async () => {
        const lift = refuseInboxMark();
        const first = service();
        await settle(first, messageEnvelope("env-w-mark", "#fechado a", { ts: "1713000000.001310" }));
        expect(chatWarnings()).toBe(1);
        lift();
        // The same envelope, the same event, in another service over the same database.
        await service().resumePendingInboundEnvelopes();
        expect(traceEvents("command.failed")).toHaveLength(1);
        expect(chatWarnings()).toBe(1);
        expect(published).toEqual([]);
      });

      const REGISTRY_CHANGES: Array<{ name: string; change: () => void }> = [
        { name: "unchanged", change: () => {} },
        { name: "altered", change: () => writeCommand(alphaCwd, "resumo", "Outro texto: $ARGUMENTS") },
        { name: "removed", change: () => rmSync(join(alphaCwd, ".ravi", "commands", "resumo.md")) },
        {
          name: "disabled",
          change: () => writeCommand(alphaCwd, "resumo", "---\ndisabled: true\n---\nNunca roda: $ARGUMENTS"),
        },
      ];
      for (const [index, registry] of REGISTRY_CHANGES.entries()) {
        it(`[B13] never announces an accepted typed command as refused when its definition is ${registry.name} and the inbox redelivers it`, async () => {
          const lift = refuseInboxMark();
          const first = service();
          await settle(
            first,
            messageEnvelope(`env-b13-${registry.name}`, "#resumo a", { ts: `1713000000.00140${index}` }),
          );
          // Accepted and published once; only the inbox could not say so.
          expect(published).toHaveLength(1);
          expect(traceEvents("command.invoked")).toHaveLength(1);
          lift();
          registry.change();
          await service().resumePendingInboundEnvelopes();
          expect(published).toHaveLength(1);
          expect(count("channel_backend_ingress_receipts")).toBe(1);
          expect(traceEvents("command.invoked")).toHaveLength(1);
          expect(traceEvents("command.failed")).toEqual([]);
          expect(chatWarnings()).toBe(0);
          expect(chatPosts).toEqual([]);
        });
      }
    });

    it("sends a typed command with a duplicate definition without the paths of the agent's workspace", async () => {
      writeCommand(alphaCwd, "dup", "primeira");
      mkdirSync(join(alphaCwd, ".ravi", "commands", "sub"), { recursive: true });
      writeFileSync(join(alphaCwd, ".ravi", "commands", "sub", "dup.md"), "segunda");
      await service().handleEnvelope(messageEnvelope("env-dup", "#dup x", { ts: "1713000000.000960" }));
      expect(published).toEqual([]);
      const said = ((emitSpy?.mock.calls ?? []) as unknown[][])
        .filter((call) => String(call[0]).endsWith(".response"))
        .map((call) => JSON.stringify(call[1]));
      expect(said).toHaveLength(1);
      expect(said[0]).not.toContain(alphaCwd);
      expect(said[0]).not.toContain(workspace);
      expect(said[0]).toContain("existe em mais de um lugar");
      // And the slash command says it only to the person, the same way.
      await slash(service(), "env-dup-slash", "dup x");
      expect(sentToPerson().at(-1)).not.toContain(workspace);
      expect(sentToPerson().at(-1)).toContain("existe em mais de um lugar");
    });

    it("never invokes a command for a message of a bot: it is no person's message", async () => {
      const envelope = messageEnvelope("env-bot-msg", "#resumo a", { ts: "1713000000.000975" }) as unknown as {
        payload: { event: Record<string, unknown> };
      };
      envelope.payload.event.bot_id = "B0OTHERBOT";
      envelope.payload.event.subtype = "bot_message";
      await service().handleEnvelope(envelope as unknown as SlackSocketEnvelope);
      expect(traceEvents("command.invoked")).toEqual([]);
      for (const turn of published) {
        expect(commandsOf(turn)).toEqual([]);
        expect(String(turn.payload.prompt)).not.toContain("Resuma em tres linhas");
      }
    });

    it("never invokes a command for an identity that is an agent's, by the real envelope", async () => {
      upsertAgentPlatformIdentity({
        agentId: "beta",
        channel: "slack",
        instanceId: ACCOUNT,
        platformUserId: "UAGENTBETA",
        displayName: "Beta",
      } as never);
      await service().handleEnvelope(
        messageEnvelope("env-agent-id", "#resumo a", { user: "UAGENTBETA", ts: "1713000000.000970" }),
      );
      expect(published).toHaveLength(1);
      const turn = published[0]!;
      expect((turn.payload.source as Record<string, unknown>).actorType).toBe("agent");
      expect(commandsOf(turn)).toEqual([]);
      expect(String(turn.payload.prompt)).toContain("#resumo a");
      expect(String(turn.payload.prompt)).not.toContain("Resuma em tres linhas");
      expect(traceEvents("command.invoked")).toEqual([]);
    });
  });
});
