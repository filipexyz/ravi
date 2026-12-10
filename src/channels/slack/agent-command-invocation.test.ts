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
import { createContact, linkContactIdentity } from "../../contacts.js";
import { nats } from "../../nats.js";
import { getDb } from "../../router/router-db.js";
import type { InstanceConfig } from "../../router/router-db.js";
import type { RouterConfig } from "../../router/types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { SLACK_COMMAND_MAX_TEXT_LENGTH } from "./slash-commands.js";
import { SlackSocketModeService } from "./socket-mode.js";
import type { SlackNormalizedMessage, SlackSocketEnvelope } from "./types.js";

const ACCOUNT = "ravi-slack";
const RESPONSE_URL = "https://hooks.slack.com/commands/T1/B1/slash-secret";
const AUTHORIZED = "U0AUTH";
const STRANGER = "U0NONE";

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
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: unknown, init?: { body?: string }) => {
      posts.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
      return new Response("ok", { status: 200 });
    }) as never);
    emitSpy = spyOn(nats, "emit").mockResolvedValue(undefined as never);
  });

  afterEach(async () => {
    fetchSpy?.mockRestore();
    emitSpy?.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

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

  function config(overrides: { instance?: Partial<InstanceConfig>; routes?: RouterConfig["routes"] } = {}) {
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
      routes: overrides.routes ?? [route("group:C1", "alpha"), route("group:C2", "beta")],
      defaultAgent: "alpha",
      defaultDmScope: "per-peer",
      accountAgents: { [ACCOUNT]: "alpha" },
      instanceToAccount: { [ACCOUNT]: ACCOUNT },
      instances: { [ACCOUNT]: instance(overrides.instance) },
    } satisfies RouterConfig;
  }

  function service(routerConfig: RouterConfig = config()): SlackSocketModeService {
    return new SlackSocketModeService({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      accountId: ACCOUNT,
      routeAccountId: ACCOUNT,
      instanceId: ACCOUNT,
      getRouterConfig: () => routerConfig,
      publishPrompt: async (sessionName, payload) => {
        published.push({ sessionName, payload: payload as unknown as Record<string, unknown> });
      },
      publishInteraction: async (topic, payload) => {
        events.push({ topic, payload });
      },
      webClient: {
        authTest: async () => ({ ok: true, bot_id: "BLOCAL", user_id: "ULOCAL", team_id: "T1" }),
        usersInfo: async () => ({ ok: true, user: { id: AUTHORIZED, profile: { display_name: "Pessoa" } } }),
      } as never,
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
    input: { channel?: string; channelType?: string; user?: string; ts?: string } = {},
  ): SlackSocketEnvelope {
    return {
      envelope_id: id,
      payload: {
        team_id: "T1",
        event_id: `Ev-${id}`,
        event_time: 1_713_000_000,
        event: {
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

  it("runs the command of the agent as a turn of the person who typed the slash command", async () => {
    const runner = service();
    const { calls, ack } = ackRecorder();

    await expect(runner.handleEnvelope(slashEnvelope("env-run", "resumo a reuniao"), ack)).resolves.toBe("processed");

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
    expect(source.actorType).not.toBe("agent");
    // No Slack message exists to react to or to anchor a status on.
    expect(source.sourceMessageId).toBeUndefined();
    expect(turn.sessionName).toContain("alpha");
    // The command was said to nobody and published for nobody: it is a message, not a control.
    expect(events.filter((event) => event.topic === "ravi.inbound.command")).toEqual([]);
    expect(posts).toEqual([]);
    expect(traceEvents("command.invoked")).toHaveLength(1);
  });

  it("is the very message `#name args`: the same prompt, command metadata and trace", async () => {
    const typed = service();
    await typed.handleEnvelope(messageEnvelope("env-typed", "#resumo a reuniao"));
    const slashed = service();
    await slashed.handleEnvelope(slashEnvelope("env-slash", "resumo a reuniao"), ackRecorder().ack);

    expect(published).toHaveLength(2);
    const [asMessage, asSlash] = published as [Published, Published];
    expect(commandsOf(asSlash)).toEqual(commandsOf(asMessage));
    expect(asSlash.sessionName).toBe(asMessage.sessionName);
    const body = (turn: Published) => String(turn.payload.prompt).split("\n").slice(1).join("\n");
    expect(body(asSlash)).toBe(body(asMessage));
    expect(traceEvents("command.invoked")).toHaveLength(2);
  });

  it("answers in a DM too, in the session of the person's DM", async () => {
    const runner = service();
    await runner.handleEnvelope(slashEnvelope("env-dm", "resumo x", { channel: "D0DM" }), ackRecorder().ack);
    await runner.handleEnvelope(messageEnvelope("env-dm-typed", "#resumo y", { channel: "D0DM", channelType: "im" }));

    expect(published).toHaveLength(2);
    expect(String(published[0]!.payload.prompt)).toContain("Resuma em tres linhas: x");
    expect(String(published[1]!.payload.prompt)).toContain("Resuma em tres linhas: y");
    expect(published[0]!.sessionName).toBe(published[1]!.sessionName);
    expect((published[0]!.payload.source as Record<string, unknown>).chatId).toBe("D0DM");
  });

  it("uses the command of the agent the chat's route resolves when two agents have the same name", async () => {
    const runner = service();
    await runner.handleEnvelope(slashEnvelope("env-c1", "ambos pergunta", { channel: "C1" }), ackRecorder().ack);
    await runner.handleEnvelope(slashEnvelope("env-c2", "ambos pergunta", { channel: "C2" }), ackRecorder().ack);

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

    const runner = service(closed);
    await runner.handleEnvelope(slashEnvelope("env-ok", "resumo a", { channel: "D0OK" }), ackRecorder().ack);
    expect(published).toHaveLength(1);
    expect(sentToPerson()).toEqual([]);

    const { calls, ack } = ackRecorder();
    await runner.handleEnvelope(slashEnvelope("env-no", "resumo b", { channel: "D0NO", user: STRANGER }), ack);

    expect(published).toHaveLength(1);
    expect(calls).toEqual([{ envelopeId: "env-no", payload: undefined }]);
    const said = sentToPerson();
    expect(said).toHaveLength(1);
    // One neutral sentence: nothing of the route, the agent, or what its commands are called or do.
    expect(said[0]).not.toMatch(/resumo|alpha|beta|tres linhas/i);
    expect(posts[0]?.body.response_type).toBe("ephemeral");
    expect(events.filter((event) => event.topic === "ravi.inbound.command")).toEqual([]);
  });

  it("keeps a control a control, whatever a command of the agent is called", async () => {
    const runner = service();
    for (const [index, text] of ["status", "Status", "threads", "stop", "help"].entries()) {
      const { calls, ack } = ackRecorder();
      await runner.handleEnvelope(slashEnvelope(`env-control-${index}`, text), ack);
      expect(calls).toHaveLength(1);
    }
    expect(published).toEqual([]);
    // Every control word went to the daemon (help only for the audit); the agent's `status` command never ran.
    expect(events.filter((event) => event.topic === "ravi.inbound.command")).toHaveLength(5);
    expect(traceEvents("command.invoked")).toEqual([]);
  });

  it("opens no turn for a disabled command and tells only the person", async () => {
    const runner = service();
    await runner.handleEnvelope(slashEnvelope("env-off", "fechado a"), ackRecorder().ack);

    expect(published).toEqual([]);
    expect(sentToPerson()).toHaveLength(1);
    expect(sentToPerson()[0]).toContain("desativado");
    expect(sentToPerson()[0]).not.toContain("Nunca roda");
  });

  it("does not answer 'unknown' in the ack and opens no turn for a name the agent has no command for", async () => {
    const runner = service();
    const { calls, ack } = ackRecorder();
    await runner.handleEnvelope(slashEnvelope("env-unknown", "naoexiste a"), ack);

    expect(calls).toEqual([{ envelopeId: "env-unknown", payload: undefined }]);
    expect(published).toEqual([]);
    expect(sentToPerson()).toHaveLength(1);
    expect(sentToPerson()[0]).toContain("naoexiste");
    expect(events).toEqual([]);

    // A word that cannot be a command name is not asked of the agent: it is the help, in the ack.
    const help = ackRecorder();
    await runner.handleEnvelope(slashEnvelope("env-not-a-name", "foo_bar"), help.ack);
    expect(JSON.stringify(help.calls[0]?.payload)).toContain("I don't know");
    expect(published).toEqual([]);
  });

  it("passes an argument up to the limit whole, and refuses a longer one without cutting it", async () => {
    const runner = service();
    const header = "resumo ";
    const exact = "x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH - header.length);
    await runner.handleEnvelope(slashEnvelope("env-exact", `${header}${exact}`), ackRecorder().ack);
    expect(published).toHaveLength(1);
    expect(String(published[0]!.payload.prompt)).toContain(`Resuma em tres linhas: ${exact}`);

    const { calls, ack } = ackRecorder();
    await runner.handleEnvelope(slashEnvelope("env-long", `${header}${exact}y`), ack);
    expect(published).toHaveLength(1);
    expect(JSON.stringify(calls[0]?.payload)).toContain(String(SLACK_COMMAND_MAX_TEXT_LENGTH));
    expect(JSON.stringify(calls[0]?.payload)).toContain("não foi enviado");

    // When Slack takes no payload in the ack, the person is told on the response URL instead.
    const quiet = ackRecorder();
    await runner.handleEnvelope(slashEnvelope("env-long-quiet", `${header}${exact}y`, { accepts: false }), quiet.ack);
    expect(published).toHaveLength(1);
    expect(sentToPerson()).toHaveLength(1);
    expect(sentToPerson()[0]).toContain("não foi enviado");
  });

  it("treats a repeated envelope as one command, in memory and after a restart", async () => {
    const runner = service();
    await expect(runner.handleEnvelope(slashEnvelope("env-twice", "resumo a"), ackRecorder().ack)).resolves.toBe(
      "processed",
    );
    await expect(runner.handleEnvelope(slashEnvelope("env-twice", "resumo a"), ackRecorder().ack)).resolves.toBe(
      "duplicate",
    );
    expect(published).toHaveLength(1);

    // A runner that restarted has forgotten the envelope; the ingress key still names it.
    const restarted = service();
    await restarted.handleEnvelope(slashEnvelope("env-twice", "resumo a"), ackRecorder().ack);
    expect(published).toHaveLength(1);
  });

  it("does not let a message of a bot or text that is only quoted invoke a command", async () => {
    const runner = service();
    await runner.handleEnvelope(messageEnvelope("env-quote", "> #resumo a\nconcordo", { ts: "1713000000.000200" }));
    await runner.handleEnvelope(messageEnvelope("env-late", "olha o #resumo a", { ts: "1713000000.000300" }));
    expect(published).toHaveLength(2);
    expect(published.every((turn) => commandsOf(turn).length === 0)).toBe(true);

    const bot: SlackNormalizedMessage = {
      teamId: "T1",
      authorizedTeamIds: ["T1"],
      channelId: "C1",
      channelType: "channel",
      userId: "BOTHER",
      botId: "BOTHER",
      senderKind: "bot",
      text: "#resumo a",
      files: [],
      ts: "1713000000.000400",
      thread: {},
      eventTimeMs: 1_713_000_000_000,
      rawEnvelope: {} as SlackSocketEnvelope,
    };
    await (runner as unknown as { routeMessage(message: SlackNormalizedMessage): Promise<void> }).routeMessage(bot);
    expect(published).toHaveLength(3);
    expect(commandsOf(published[2])).toEqual([]);
    expect(String(published[2]!.payload.prompt)).toContain("#resumo a");
    expect(String(published[2]!.payload.prompt)).not.toContain("Resuma em tres linhas");
  });

  it("says a typed command that cannot render in the chat, opens no turn, and leaves a typed hashtag alone", async () => {
    const runner = service();
    await runner.handleEnvelope(messageEnvelope("env-disabled", "#fechado a", { ts: "1713000000.000500" }));
    expect(published).toEqual([]);
    const topics = ((emitSpy?.mock.calls ?? []) as unknown[][]).map((call) => String(call[0]));
    expect(topics.some((topic: string) => topic.endsWith(".response"))).toBe(true);

    await runner.handleEnvelope(messageEnvelope("env-tag", "#semcomando a", { ts: "1713000000.000600" }));
    expect(published).toHaveLength(1);
    expect(commandsOf(published[0])).toEqual([]);
    expect(String(published[0]!.payload.prompt)).toContain("#semcomando a");
  });

  it("opens no turn when the intake itself fails after the ack, and tells the person", async () => {
    const runner = service();
    (runner as unknown as { routeMessage: () => Promise<void> }).routeMessage = mock(async () => {
      throw new Error("boom");
    });
    await expect(runner.handleEnvelope(slashEnvelope("env-boom", "resumo a"), ackRecorder().ack)).resolves.toBe(
      "ignored",
    );
    expect(published).toEqual([]);
    expect(sentToPerson()).toHaveLength(1);
    expect(sentToPerson()[0]).toContain("nada rodou");
  });
});
