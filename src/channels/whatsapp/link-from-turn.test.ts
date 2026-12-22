import { describe, expect, it } from "bun:test";
import type { ConnectorTurnResult } from "../../link/connector-turn.js";
import type { NativeChannelControlResult } from "../native/driver.js";
import { createPrivateNoticeResolver } from "../private-notice.js";
import { slackPrivateNotice } from "../slack/private-notice.js";
import {
  LinkRefusal,
  type LinkFromTurnDependencies,
  type PrivateNotice,
  buildLinkOutcomeInform,
  linkReason,
  startLinkFromTurn,
  watchLink,
} from "./link-from-turn.js";
import { authorizeLinkFromTurn } from "./link-from-turn-authority.js";

const SECRET = "ZX9QK2LM";
const SOURCE = { channel: "slack", accountId: "ravi-slack", chatId: "C0TEST", threadId: "1.2" };

function ok(result: Record<string, unknown>): NativeChannelControlResult {
  return {
    protocol: "ravi.native-channel-driver",
    schemaVersion: 1,
    requestId: "r",
    ok: true,
    result,
    completedAt: new Date(0).toISOString(),
  } as unknown as NativeChannelControlResult;
}

function refused(code: string): NativeChannelControlResult {
  return {
    protocol: "ravi.native-channel-driver",
    schemaVersion: 1,
    requestId: "r",
    ok: false,
    error: { code, message: code, retryable: false },
    completedAt: new Date(0).toISOString(),
  } as unknown as NativeChannelControlResult;
}

interface Harness {
  deps: LinkFromTurnDependencies;
  calls: Array<{ action: string; args: Record<string, unknown> }>;
  sent: string[];
  scrubbed: string[];
  informs: Array<{ session: string; prompt: string }>;
  logs: string[];
}

function harness(
  options: {
    polls?: NativeChannelControlResult[];
    start?: NativeChannelControlResult;
    notice?: PrivateNotice | null;
    sendFails?: boolean;
    authorize?: () => { actorPrincipal: string; contactId: string };
    deadlineMs?: number;
  } = {},
): Harness {
  const calls: Harness["calls"] = [];
  const sent: string[] = [];
  const scrubbed: string[] = [];
  const informs: Harness["informs"] = [];
  const logs: string[] = [];
  const polls = [...(options.polls ?? [])];
  let clock = 0;
  const notice: PrivateNotice | null =
    options.notice === undefined
      ? {
          channel: "slack",
          async send(text) {
            if (options.sendFails) throw new Error("ephemeral refused");
            sent.push(text);
            return {
              async scrub(replacement) {
                scrubbed.push(replacement);
              },
            };
          },
        }
      : options.notice;
  const deps: LinkFromTurnDependencies = {
    authorize: options.authorize ?? (() => ({ actorPrincipal: "contact:owner", contactId: "owner" })),
    caller: () => ({ sessionName: "operator-dm", source: SOURCE }),
    resolveNotice: () => notice,
    getChannel: (name) => (name === "hana" ? { provider: "whatsapp", enabled: true } : null),
    async control(_channel, action, args) {
      calls.push({ action, args });
      if (action === "whatsapp.pair.start") return options.start ?? ok({ state: "waiting", seq: 1, mode: "code" });
      if (action === "whatsapp.pair.poll") return polls.shift() ?? ok({ state: "expired", seq: 1 });
      return ok({ state: "cancelled" });
    },
    readSecret: () => SECRET,
    async informSession(session, prompt) {
      informs.push({ session, prompt });
    },
    log: {
      info: (message, fields) => logs.push(`${message} ${JSON.stringify(fields)}`),
      warn: (message, fields) => logs.push(`${message} ${JSON.stringify(fields)}`),
    },
    sleep: async () => {
      clock += 1_000;
    },
    now: () => clock,
    pollIntervalMs: 1_000,
    deadlineMs: options.deadlineMs ?? 200_000,
    activeLinks: new Map(),
  };
  return { deps, calls, sent, scrubbed, informs, logs };
}

async function refusalOf(promise: Promise<unknown>): Promise<LinkRefusal> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LinkRefusal) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("ravi whatsapp link: before anything opens", () => {
  it("refuses a turn that is not the operator's and never reaches the runner", async () => {
    const h = harness({
      authorize: () => {
        throw new LinkRefusal("LINK_NOT_OPERATOR", "Only the operator can link a WhatsApp account.");
      },
    });
    const refusal = await refusalOf(startLinkFromTurn({ account: "hana", phone: "5511999999999" }, h.deps));
    expect(refusal.code).toBe("LINK_NOT_OPERATOR");
    expect(h.calls).toEqual([]);
  });

  it("requires --phone and refuses one that is not digits, with the reason", async () => {
    const missing = harness();
    expect((await refusalOf(startLinkFromTurn({ account: "hana" }, missing.deps))).code).toBe("PHONE_REQUIRED");
    const mangled = harness();
    const refusal = await refusalOf(
      startLinkFromTurn({ account: "hana", phone: "“<tel:+5511999999999|+5511999999999>”" }, mangled.deps),
    );
    expect(refusal.code).toBe("INVALID_PHONE");
    expect(refusal.usage).toBe(true);
    expect([...missing.calls, ...mangled.calls]).toEqual([]);
  });

  it("refuses a chat with no private notice and opens nothing", async () => {
    const h = harness({ notice: null });
    const refusal = await refusalOf(startLinkFromTurn({ account: "hana", phone: "5511999999999" }, h.deps));
    expect(refusal.code).toBe("PRIVATE_NOTICE_UNAVAILABLE");
    expect(h.calls).toEqual([]);
  });

  it("names the runner's refusal instead of failing silently", async () => {
    const h = harness({ start: refused("ALREADY_PAIRED") });
    const refusal = await refusalOf(startLinkFromTurn({ account: "hana", phone: "5511999999999" }, h.deps));
    expect(refusal.code).toBe("ALREADY_PAIRED");
    expect(refusal.message).toContain("already paired");
    expect(h.sent).toEqual([]);
  });

  it("refuses a missing channel by name", async () => {
    const h = harness();
    const refusal = await refusalOf(startLinkFromTurn({ account: "nope", phone: "5511999999999" }, h.deps));
    expect(refusal.code).toBe("CHANNEL_NOT_FOUND");
    expect(h.calls).toEqual([]);
  });

  it("opens the window in code mode with the normalized digits and answers without the code", async () => {
    const h = harness({ polls: [ok({ state: "paired", seq: 1, jid: "000@s.whatsapp.net" })] });
    const started = await startLinkFromTurn({ account: "hana", phone: "+55 11 99999-9999" }, h.deps);
    expect(h.calls[0]).toEqual({ action: "whatsapp.pair.start", args: { phone: "5511999999999" } });
    expect(started).toMatchObject({ state: "waiting", account: "hana", mode: "code", session: "operator-dm" });
    expect(JSON.stringify(started)).not.toContain(SECRET);
  });
});

describe("ravi whatsapp link: one watcher per account", () => {
  async function settled(h: Harness): Promise<void> {
    for (let i = 0; i < 200 && h.informs.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 1));
  }

  it("joins a window already watched: the runner is asked once, the code goes out once, one outcome", async () => {
    const h = harness({ polls: [ok({ state: "waiting", seq: 1, mode: "code" }), ok({ state: "paired", seq: 1 })] });
    const first = await startLinkFromTurn({ account: "hana", phone: "5511999999999" }, h.deps);
    const second = await startLinkFromTurn({ account: "hana", phone: "5511999999999" }, h.deps);
    expect(second).toEqual(first);
    await settled(h);
    expect(h.calls.filter((c) => c.action === "whatsapp.pair.start").length).toBe(1);
    expect(h.sent.length).toBe(1);
    expect(h.informs.length).toBe(1);

    // Once the window closed, a new link opens a new one.
    await startLinkFromTurn({ account: "hana", phone: "5511999999999" }, h.deps);
    expect(h.calls.filter((c) => c.action === "whatsapp.pair.start").length).toBe(2);
  });

  it("refuses a window the terminal opened in QR mode and sends nothing", async () => {
    const h = harness({ start: ok({ state: "waiting", seq: 1, mode: "qr" }) });
    const refusal = await refusalOf(startLinkFromTurn({ account: "hana", phone: "5511999999999" }, h.deps));
    expect(refusal.code).toBe("PAIRING_WINDOW_BUSY");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(h.sent).toEqual([]);
    expect(h.informs).toEqual([]);
    expect(h.deps.activeLinks?.size).toBe(0);
  });
});

describe("ravi whatsapp link: the window", () => {
  it("shows each code once, privately, then scrubs and reports the outcome without the code", async () => {
    const h = harness({
      polls: [
        ok({ state: "waiting", seq: 1, mode: "code" }),
        ok({ state: "waiting", seq: 2, mode: "code" }),
        ok({ state: "paired", seq: 2, jid: "000@s.whatsapp.net" }),
      ],
    });
    const notice = h.deps.resolveNotice({ source: SOURCE, contactId: "owner" }) as PrivateNotice;
    const outcome = await watchLink(
      { account: "hana", sessionName: "operator-dm", notice, first: { state: "waiting", seq: 1, mode: "code" } },
      h.deps,
    );
    expect(outcome).toEqual({ state: "paired", jid: "000@s.whatsapp.net" });
    expect(h.sent.length).toBe(2);
    expect(h.sent[0]).toContain("ZX9Q-K2LM");
    expect(h.scrubbed.length).toBe(2);
    expect(h.scrubbed.join("\n")).not.toContain("ZX9Q");
    expect(h.informs).toEqual([{ session: "operator-dm", prompt: buildLinkOutcomeInform("hana", outcome) }]);
    // The code never reaches the session, the logs or the runner's arguments.
    for (const text of [...h.informs.map((i) => i.prompt), ...h.logs, JSON.stringify(h.calls)]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("ZX9Q-K2LM");
    }
  });

  it("cancels the window when the operator cannot be shown the code", async () => {
    const h = harness({ sendFails: true });
    const notice = h.deps.resolveNotice({ source: SOURCE, contactId: "owner" }) as PrivateNotice;
    const outcome = await watchLink(
      { account: "hana", sessionName: "operator-dm", notice, first: { state: "waiting", seq: 1, mode: "code" } },
      h.deps,
    );
    expect(outcome).toEqual({ state: "failed", reason: "private_notice_failed" });
    expect(h.calls.map((c) => c.action)).toContain("whatsapp.pair.cancel");
    expect(h.informs[0]?.prompt).toContain("reason: private_notice_failed");
  });

  it("gives a stable reason for a failed window", async () => {
    const h = harness({ polls: [ok({ state: "failed", seq: 1, reason: "TRANSPORT_DEVICE_LOCKED" })] });
    const notice = h.deps.resolveNotice({ source: SOURCE, contactId: "owner" }) as PrivateNotice;
    const outcome = await watchLink(
      { account: "hana", sessionName: "operator-dm", notice, first: { state: "waiting", seq: 1, mode: "code" } },
      h.deps,
    );
    expect(outcome).toEqual({ state: "failed", reason: "device_locked" });
    expect(h.informs[0]?.prompt).toContain("failed (reason: device_locked)");
  });

  it("closes the window at the deadline and says it expired", async () => {
    const waiting = ok({ state: "waiting", seq: 1, mode: "code" });
    const h = harness({ polls: Array.from({ length: 50 }, () => waiting), deadlineMs: 5_000 });
    const notice = h.deps.resolveNotice({ source: SOURCE, contactId: "owner" }) as PrivateNotice;
    const outcome = await watchLink(
      { account: "hana", sessionName: "operator-dm", notice, first: { state: "waiting", seq: 1, mode: "code" } },
      h.deps,
    );
    expect(outcome).toEqual({ state: "expired" });
    expect(h.sent.length).toBe(1);
    expect(h.calls.map((c) => c.action)).toContain("whatsapp.pair.cancel");
  });

  it("normalizes runner and transport codes to lower-snake reasons", () => {
    expect(linkReason("TRANSPORT_DEVICE_LOCKED")).toBe("device_locked");
    expect(linkReason("CHANNEL_NOT_RUNNING")).toBe("channel_not_running");
    expect(linkReason(undefined)).toBe("unknown");
  });
});

describe("ravi whatsapp link: who may ask", () => {
  const owner = (conversation: "dm" | "group" | "terminal" | "automation", contactId?: string) =>
    ({
      ok: true,
      turn: {
        actorPrincipal: "contact:owner",
        conversation,
        speaker: { kind: "owner", ...(contactId ? { contactId } : {}) },
      },
    }) as unknown as ConnectorTurnResult;

  it("accepts the operator in their direct chat and in a group (the code goes to them alone)", () => {
    expect(authorizeLinkFromTurn({}, () => owner("dm", "c1")).contactId).toBe("c1");
    expect(authorizeLinkFromTurn({}, () => owner("group", "c1")).contactId).toBe("c1");
    const blockedInGroup = {
      ok: false,
      actorPrincipal: "contact:owner",
      candidate: {
        actorPrincipal: "contact:owner",
        conversation: "group",
        speaker: { kind: "owner", contactId: "c1" },
      },
    } as unknown as ConnectorTurnResult;
    expect(authorizeLinkFromTurn({}, () => blockedInGroup).contactId).toBe("c1");
  });

  it("refuses a contact, a relay with no person in the chat, and a turn it cannot classify", () => {
    const contact = {
      ok: true,
      turn: { actorPrincipal: "contact:x", conversation: "dm", speaker: { kind: "contact", contactId: "x" } },
    } as unknown as ConnectorTurnResult;
    for (const resolve of [() => contact, () => owner("terminal"), () => owner("dm")]) {
      expect(() => authorizeLinkFromTurn({}, resolve)).toThrow(LinkRefusal);
    }
    expect(() =>
      authorizeLinkFromTurn({}, () => {
        throw new Error("no context");
      }),
    ).toThrow("could not tell who asked");
    // The cause of an unclassifiable turn travels with the refusal (error-cause ratchet), never into its message.
    const unclassified = (() => {
      try {
        authorizeLinkFromTurn({}, () => {
          throw new Error("no context");
        });
      } catch (error) {
        return error as LinkRefusal;
      }
      throw new Error("expected a refusal");
    })();
    expect((unclassified.cause as Error).message).toBe("no context");
    expect(unclassified.message).not.toContain("no context");
  });
});

describe("Slack private notice", () => {
  const surface = { accountId: "ravi-slack", chatId: "C0TEST", userId: "U0OWNER", threadTs: "1.2" };

  it("sends an ephemeral card to the one person and has nothing to scrub", async () => {
    const sends: unknown[] = [];
    const updates: unknown[] = [];
    const notice = slackPrivateNotice(
      { source: SOURCE, contactId: "owner" },
      {
        resolveSurface: () => surface,
        sendCards: (async (input: unknown) => {
          sends.push(input);
          return {
            deliveries: [{ userId: "U0OWNER", kind: "ephemeral", chatId: "C0TEST", messageId: "1.3" }],
            failures: [],
          };
        }) as never,
        updateText: (async (input: unknown) => {
          updates.push(input);
          return {} as never;
        }) as never,
      },
    );
    const delivery = await notice?.send("secret text");
    await delivery?.scrub("closed");
    expect(sends).toMatchObject([{ userIds: ["U0OWNER"], chatId: "C0TEST", threadId: "1.2" }]);
    expect(updates).toEqual([]);
  });

  it("scrubs the DM copy Slack keeps when the ephemeral was refused", async () => {
    const updates: Array<{ messageId: string; text: string }> = [];
    const notice = slackPrivateNotice(
      { source: SOURCE, contactId: "owner" },
      {
        resolveSurface: () => surface,
        sendCards: (async () => ({
          deliveries: [{ userId: "U0OWNER", kind: "dm", chatId: "D0DM", messageId: "9.9" }],
          failures: [],
        })) as never,
        updateText: (async (input: { messageId: string; text: string }) => {
          updates.push(input);
          return {} as never;
        }) as never,
      },
    );
    const delivery = await notice?.send("secret text");
    await delivery?.scrub("closed");
    expect(updates).toMatchObject([{ messageId: "9.9", text: "closed" }]);
  });

  it("has no notice for a person Slack cannot name, and fails a delivery Slack did not confirm", async () => {
    expect(slackPrivateNotice({ source: SOURCE, contactId: "owner" }, { resolveSurface: () => null })).toBeNull();
    const notice = slackPrivateNotice(
      { source: SOURCE, contactId: "owner" },
      { resolveSurface: () => surface, sendCards: (async () => ({ deliveries: [], failures: [] })) as never },
    );
    await expect(notice?.send("secret text")).rejects.toThrow("did not deliver");
  });
});

describe("private notice port", () => {
  it("resolves by the channel of the turn and has nothing for a channel without an adapter", () => {
    const notice = { channel: "demo", send: async () => ({ scrub: async () => {} }) };
    const resolve = createPrivateNoticeResolver({ Demo: () => notice });
    expect(resolve({ source: { ...SOURCE, channel: "DEMO" }, contactId: "owner" })).toBe(notice);
    expect(resolve({ source: { ...SOURCE, channel: "whatsapp" }, contactId: "owner" })).toBeNull();
    expect(resolve({ source: { ...SOURCE, channel: "" }, contactId: "owner" })).toBeNull();
  });
});
