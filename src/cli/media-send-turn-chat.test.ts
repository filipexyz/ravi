import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithContext, type ToolContext } from "./context.js";
import { CliExpectedError } from "./expected-error.js";
import {
  MEDIA_TARGET_NOT_TURN_CHAT,
  assertMediaTargetIsTurnChat,
  mediaTargetLockedToTurnChat,
} from "./media-send-turn-chat.js";
import { sendMediaWithOmniCli, sendStickerThroughNativeChannel } from "./media-send.js";

// Synthetic ids only: no real chat, account or person.
const TURN_CHAT = { channel: "slack", accountId: "acct-a", chatId: "C-TURN", threadId: "111.222" };
const OTHER_CHAT = "C-OTHER";
const dir = mkdtempSync(join(tmpdir(), "media-turn-chat-"));
const file = join(dir, "note.pdf");
writeFileSync(file, "%PDF-1.4 synthetic\n");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Metadata = Record<string, unknown>;

function turn(metadata: Metadata, source: ToolContext["source"] = TURN_CHAT): ToolContext {
  return {
    contextId: "ctx-test",
    agentId: "agent-test",
    sessionName: "session-test",
    source,
    context: { contextId: "ctx-test", metadata, capabilities: [], source: TURN_CHAT } as unknown as NonNullable<
      ToolContext["context"]
    >,
  };
}

const CONTACT_TURN: Metadata = { actorPrincipal: "contact:person-1", actorResolution: "resolved" };
const OWNER_TURN: Metadata = {
  actorPrincipal: "contact:owner-1",
  actorResolution: "resolved",
  ownerAuthority: "contact:owner-1",
};
const AGENT_TURN: Metadata = { actorPrincipal: "agent:agent-test", actorResolution: "resolved" };

function slackSender() {
  const calls: Array<{ accountId: string; chatId: string; threadId?: string }> = [];
  return {
    calls,
    deps: {
      sendSlackMedia: async (input: { accountId: string; chatId: string; threadId?: string }) => {
        calls.push({
          accountId: input.accountId,
          chatId: input.chatId,
          ...(input.threadId ? { threadId: input.threadId } : {}),
        });
        return { transport: "slack-native", success: true } as never;
      },
    },
  };
}

async function refusal(run: () => Promise<unknown>): Promise<CliExpectedError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(CliExpectedError);
    return error as CliExpectedError;
  }
  throw new Error("expected a refusal");
}

describe("who is held to the turn's chat", () => {
  it("holds a contact's turn and a relay a contact's turn produced", () => {
    expect(mediaTargetLockedToTurnChat(turn(CONTACT_TURN).context)).toBe(true);
    expect(
      mediaTargetLockedToTurnChat(
        turn({
          actorPrincipal: "agent:agent-test",
          relayNarrowing: true,
          relayCallerUnrestricted: true,
          relayCallerContactId: "person-1",
        }).context,
      ),
    ).toBe(true);
  });

  it("holds a turn confined to the session workspace even without a contact principal", () => {
    expect(
      mediaTargetLockedToTurnChat(turn({ actorPrincipal: "agent:agent-test", relayNarrowing: true }).context),
    ).toBe(true);
  });

  it("does not hold the owner acting with the owner's authority, nor a relay of the owner", () => {
    expect(mediaTargetLockedToTurnChat(turn(OWNER_TURN).context)).toBe(false);
    expect(
      mediaTargetLockedToTurnChat(
        turn({
          actorPrincipal: "agent:agent-test",
          relayNarrowing: true,
          relayCallerUnrestricted: true,
          relayCallerContactId: "owner-1",
          ownerAuthority: "contact:owner-1",
        }).context,
      ),
    ).toBe(false);
  });

  it("does not hold a turn no person is behind (a routine, a trigger)", () => {
    expect(mediaTargetLockedToTurnChat(turn(AGENT_TURN).context)).toBe(false);
    expect(mediaTargetLockedToTurnChat(undefined)).toBe(false);
  });
});

describe("media send from a contact's turn", () => {
  it("refuses --to another chat and sends nothing", async () => {
    const sender = slackSender();
    const error = await refusal(() =>
      runWithContext(turn(CONTACT_TURN), () =>
        sendMediaWithOmniCli({ filePath: file, target: { chatId: OTHER_CHAT } }, sender.deps),
      ),
    );
    expect(error.code).toBe(MEDIA_TARGET_NOT_TURN_CHAT);
    expect(error.exitCode).toBe(3);
    expect(error.details).toEqual({ field: "to" });
    expect(error.message).toContain("nada foi enviado");
    expect(sender.calls).toEqual([]);
  });

  it("without a target, sends to the turn's own chat", async () => {
    const sender = slackSender();
    await runWithContext(turn(CONTACT_TURN), () => sendMediaWithOmniCli({ filePath: file }, sender.deps));
    expect(sender.calls).toEqual([{ accountId: "acct-a", chatId: "C-TURN", threadId: "111.222" }]);
  });

  it("with --to equal to the turn's chat, sends", async () => {
    const sender = slackSender();
    await runWithContext(turn(CONTACT_TURN), () =>
      sendMediaWithOmniCli({ filePath: file, target: { chatId: "C-TURN" } }, sender.deps),
    );
    expect(sender.calls).toEqual([{ accountId: "acct-a", chatId: "C-TURN", threadId: "111.222" }]);
  });

  it("refuses another accountId, another channel and another threadId", async () => {
    for (const [target, field] of [
      [{ accountId: "acct-b", chatId: "C-TURN" }, "account"],
      [{ channel: "whatsapp" }, "channel"],
      [{ threadId: "999.000" }, "thread"],
    ] as const) {
      const sender = slackSender();
      const error = await refusal(() =>
        runWithContext(turn(CONTACT_TURN), () => sendMediaWithOmniCli({ filePath: file, target }, sender.deps)),
      );
      expect(error.code).toBe(MEDIA_TARGET_NOT_TURN_CHAT);
      expect(error.details).toEqual({ field });
      expect(sender.calls).toEqual([]);
    }
  });

  it("refuses when the command's source is not the turn's recorded chat (a source from the environment)", () => {
    const spoofed = turn(CONTACT_TURN, { ...TURN_CHAT, chatId: OTHER_CHAT });
    expect(() => assertMediaTargetIsTurnChat({}, spoofed)).toThrow(CliExpectedError);
  });

  it("refuses any target when the turn recorded no chat of its own", () => {
    const relay = turn(CONTACT_TURN);
    (relay.context as unknown as { source?: unknown }).source = undefined;
    expect(() => assertMediaTargetIsTurnChat({ chatId: OTHER_CHAT }, relay)).toThrow(CliExpectedError);
  });

  it("refuses a send with no target when the turn recorded no chat, before any plan", () => {
    const relay = turn(CONTACT_TURN);
    relay.source = undefined;
    (relay.context as unknown as { source?: unknown }).source = undefined;
    const error = (() => {
      try {
        assertMediaTargetIsTurnChat({ channel: "whatsapp" }, relay);
      } catch (caught) {
        return caught as CliExpectedError;
      }
      return null;
    })();
    expect(error?.code).toBe(MEDIA_TARGET_NOT_TURN_CHAT);
    expect(error?.details).toEqual({ field: "source" });
  });

  it("compares a fully resolved target without a thread (`null`) as no thread, not as the source's thread", () => {
    expect(() =>
      assertMediaTargetIsTurnChat(
        { channel: "slack", accountId: "acct-a", chatId: "C-TURN", threadId: null },
        turn(CONTACT_TURN),
      ),
    ).toThrow(CliExpectedError);
    expect(() =>
      assertMediaTargetIsTurnChat(
        { channel: "slack", accountId: "acct-a", chatId: "C-TURN", threadId: "111.222" },
        turn(CONTACT_TURN),
      ),
    ).not.toThrow();
  });

  it("compares the account literally: another case of the same name is refused (declared limit)", () => {
    expect(() => assertMediaTargetIsTurnChat({ accountId: "ACCT-A", chatId: "C-TURN" }, turn(CONTACT_TURN))).toThrow(
      CliExpectedError,
    );
  });

  it("refuses a sticker to another chat before the route is read", async () => {
    let routed = 0;
    const error = await refusal(() =>
      runWithContext(turn(CONTACT_TURN), () =>
        sendStickerThroughNativeChannel(
          { filePath: file, target: { channel: "slack", accountId: "acct-a", chatId: OTHER_CHAT } },
          {
            routeMedia: (() => {
              routed += 1;
              return { kind: "event" };
            }) as never,
          },
        ),
      ),
    );
    expect(error.code).toBe(MEDIA_TARGET_NOT_TURN_CHAT);
    expect(routed).toBe(0);
  });
});

describe("channel names compare by their canonical id", () => {
  const WHATSAPP_TURN = { channel: "whatsapp-baileys", accountId: "acct-w", chatId: "TURN-CHAT@s.whatsapp.net" };
  function whatsappTurn(): ToolContext {
    return {
      contextId: "ctx-test",
      agentId: "agent-test",
      sessionName: "session-test",
      source: WHATSAPP_TURN,
      context: {
        contextId: "ctx-test",
        metadata: CONTACT_TURN,
        capabilities: [],
        source: WHATSAPP_TURN,
      } as unknown as NonNullable<ToolContext["context"]>,
    };
  }

  it("a sticker to the same chat spelled `whatsapp` from a `whatsapp-baileys` turn reaches the route", async () => {
    let routed = 0;
    const result = await runWithContext(whatsappTurn(), () =>
      sendStickerThroughNativeChannel(
        { filePath: file, target: { channel: "whatsapp", accountId: "acct-w", chatId: "TURN-CHAT@s.whatsapp.net" } },
        {
          routeMedia: (() => {
            routed += 1;
            return { kind: "event" };
          }) as never,
        },
      ),
    );
    expect(result).toBeNull();
    expect(routed).toBe(1);
  });

  it("an explicit `whatsapp` channel on the same chat passes; another channel or chat is still refused", () => {
    expect(() => assertMediaTargetIsTurnChat({ channel: "whatsapp" }, whatsappTurn())).not.toThrow();
    expect(() => assertMediaTargetIsTurnChat({ channel: "WhatsApp Baileys" }, whatsappTurn())).not.toThrow();
    expect(() => assertMediaTargetIsTurnChat({ channel: "slack" }, whatsappTurn())).toThrow(CliExpectedError);
    expect(() =>
      assertMediaTargetIsTurnChat({ channel: "whatsapp", chatId: "OTHER@s.whatsapp.net" }, whatsappTurn()),
    ).toThrow(CliExpectedError);
  });
});

describe("media send outside a person's turn is unchanged", () => {
  it("the owner's turn sends to any chat", async () => {
    const sender = slackSender();
    await runWithContext(turn(OWNER_TURN), () =>
      sendMediaWithOmniCli({ filePath: file, target: { chatId: OTHER_CHAT } }, sender.deps),
    );
    expect(sender.calls).toEqual([{ accountId: "acct-a", chatId: OTHER_CHAT, threadId: "111.222" }]);
  });

  it("an agent's own turn sends to any chat", async () => {
    const sender = slackSender();
    await runWithContext(turn(AGENT_TURN), () =>
      sendMediaWithOmniCli({ filePath: file, target: { chatId: OTHER_CHAT } }, sender.deps),
    );
    expect(sender.calls.map((call) => call.chatId)).toEqual([OTHER_CHAT]);
  });

  it("the operator with no runtime turn sends to any chat", async () => {
    const sender = slackSender();
    await runWithContext({ source: TURN_CHAT }, () =>
      sendMediaWithOmniCli({ filePath: file, target: { chatId: OTHER_CHAT } }, sender.deps),
    );
    expect(sender.calls.map((call) => call.chatId)).toEqual([OTHER_CHAT]);
  });
});
