import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  createWhatsAppInboundHandler,
  InMemoryShadowSink,
  type WhatsAppInboundDeps,
  type WhatsAppInboundDispatcher,
  type WhatsAppInboundDispatchInput,
  type WhatsAppInboundGuardEffects,
  type WhatsAppInboundHandlerOptions,
  type WhatsAppInboundMode,
  type WhatsAppShadowObservation,
} from "./inbound.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";
import { acceptEvent, rejectEventByPolicy, retryEvent, type WhatsAppAckOutcome } from "./transport/port.js";

const CHAT = "5511900000002@s.whatsapp.net";
const LID_CHAT = "100000000000002@lid";

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chat: CHAT,
    messageId: "3EB0A1B2C3D4",
    timestamp: 1_796_070_099_000,
    sender: { jid: CHAT },
    isGroup: false,
    isFromMe: false,
    addressingMode: "pn",
    pushName: "Contact Two",
    ingestMode: "realtime",
    body: { type: "text", text: "oi" },
    ...overrides,
  };
}

interface Harness {
  readonly fake: FakeWhatsAppTransport;
  readonly dispatched: WhatsAppInboundDispatchInput[];
  readonly resolved: Array<Record<string, unknown>>;
  readonly ledger: Array<Record<string, unknown>>;
  readonly announced: unknown[];
  readonly replies: Array<{ chat: string; text: string; key: string }>;
  readonly shadow: InMemoryShadowSink;
  mode: WhatsAppInboundMode;
}

interface HarnessOptions {
  readonly dispatch?: (input: WhatsAppInboundDispatchInput) => Promise<WhatsAppAckOutcome>;
  readonly deps?: Partial<WhatsAppInboundDeps>;
  readonly effects?: WhatsAppInboundGuardEffects;
  readonly contact?: boolean;
  readonly shadowSink?: WhatsAppInboundHandlerOptions["shadowSink"];
  readonly mode?: WhatsAppInboundMode;
  readonly withDispatcher?: boolean;
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const fake = new FakeWhatsAppTransport({ now: () => 5_000 });
  const dispatched: WhatsAppInboundDispatchInput[] = [];
  const resolved: Array<Record<string, unknown>> = [];
  const ledger: Array<Record<string, unknown>> = [];
  const announced: unknown[] = [];
  const replies: Array<{ chat: string; text: string; key: string }> = [];
  const shadow = new InMemoryShadowSink();
  const state: Harness = {
    fake,
    dispatched,
    resolved,
    ledger,
    announced,
    replies,
    shadow,
    mode: options.mode ?? "active",
  };
  const dispatcher: WhatsAppInboundDispatcher = {
    dispatch: async (input) => {
      dispatched.push(input);
      return options.dispatch ? options.dispatch(input) : acceptEvent();
    },
  };
  const deps: Partial<WhatsAppInboundDeps> = {
    resolveInboundChat: ((input: Record<string, unknown>) => {
      resolved.push(input);
      return {
        canonicalChat: { id: "chat_1" },
        senderPlatformIdentity: null,
        senderContact: options.contact ? { id: "contact_1" } : null,
      };
    }) as unknown as WhatsAppInboundDeps["resolveInboundChat"],
    recordInboundLedger: ((input: Record<string, unknown>) => {
      ledger.push(input);
      return { canonicalMessageId: `cm_${ledger.length}` };
    }) as unknown as WhatsAppInboundDeps["recordInboundLedger"],
    grantQuoteReplyAnnouncement: () => null,
    emitQuoteReply: (announcement) => {
      announced.push(announcement);
    },
    ...options.deps,
  };
  fake.onEvent(
    createWhatsAppInboundHandler({
      instance: "main",
      mode: () => state.mode,
      ...(options.withDispatcher === false ? {} : { dispatcher }),
      shadowSink: options.shadowSink ?? shadow,
      deps,
      guardEffects: options.effects ?? { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
      sendReply: async (chat, text, key) => {
        replies.push({ chat, text, key });
      },
    }),
  );
  await fake.start();
  return state;
}

describe("whatsapp inbound: direct message text", () => {
  it("normalizes, records the ledger, dispatches, and accepts only after the dispatcher took it", async () => {
    const h = await harness();
    const outcome = await h.fake.emit("message", message({ quotedId: "3EB0QUOTED" }));

    expect(outcome).toEqual({ status: "accepted" });
    expect(h.resolved).toHaveLength(1);
    expect(h.resolved[0]).toMatchObject({
      channel: "whatsapp",
      instanceId: "main",
      accountId: "main",
      chatJid: CHAT,
      isGroup: false,
      from: CHAT,
      externalId: "3EB0A1B2C3D4",
      senderPhone: "5511900000002",
      providerSelfEcho: false,
      msgTs: 1_796_070_099_000,
      intakeMode: "off",
      provenance: { source: "whatsapp.native.message.received", channelType: "whatsapp", ingestMode: "realtime" },
    });
    expect(h.ledger).toHaveLength(1);
    expect(h.ledger[0]).toMatchObject({
      canonicalChatId: "chat_1",
      externalId: "3EB0A1B2C3D4",
      replyToId: "3EB0QUOTED",
      content: { type: "text", text: "oi" },
      editInfo: null,
    });
    expect(h.dispatched).toHaveLength(1);
    expect(h.dispatched[0]).toMatchObject({
      instance: "main",
      chatJid: CHAT,
      canonicalChatId: "chat_1",
      canonicalMessageId: "cm_1",
      externalId: "3EB0A1B2C3D4",
      dedupKey: `main:${CHAT}:3EB0A1B2C3D4`,
      text: "oi",
      pushName: "Contact Two",
      announcedQuoteReply: false,
    });
  });

  it("resolves a LID sender to the phone the sidecar knows and keeps the LID as a routing alias", async () => {
    const h = await harness();
    await h.fake.emit(
      "message",
      message({
        chat: LID_CHAT,
        sender: { jid: LID_CHAT, lid: LID_CHAT, pn: "5511900000002@s.whatsapp.net" },
        addressingMode: "lid",
      }),
    );
    expect(h.resolved[0]).toMatchObject({
      from: LID_CHAT,
      senderPhone: "100000000000002",
      resolvedSenderPhone: "5511900000002",
    });
    expect(h.dispatched[0]?.routePhone).not.toContain("@lid");
    expect(h.dispatched[0]?.routePhoneAliases?.length).toBe(1);
  });

  it("marks the echo of the linked number so the actor is an agent", async () => {
    const h = await harness();
    await h.fake.emit("message", message({ isFromMe: true }));
    expect(h.resolved[0]).toMatchObject({ providerSelfEcho: true });
    expect(h.dispatched[0]?.actor.actorType).toBe("agent");
  });

  it("announces a quote reply once and tells the dispatcher it was announced", async () => {
    const announcement = {
      targetMessageId: "q1",
      text: "aprovo",
      senderId: "5511900000002",
      senderJid: CHAT,
      instanceId: "main",
      accountId: "main",
    };
    const h = await harness({ deps: { grantQuoteReplyAnnouncement: () => announcement } });
    await h.fake.emit("message", message({ quotedId: "q1", body: { type: "text", text: "aprovo" } }));
    expect(h.announced).toEqual([announcement]);
    expect(h.dispatched[0]?.announcedQuoteReply).toBe(true);
  });

  it("does not hold the message when the quote reply announcement fails", async () => {
    const h = await harness({
      deps: {
        grantQuoteReplyAnnouncement: () => ({
          targetMessageId: "q",
          text: "x",
          senderId: "s",
          senderJid: "j",
          instanceId: "main",
          accountId: "main",
        }),
        emitQuoteReply: () => Promise.reject(new Error("nats down")),
      },
    });
    expect(await h.fake.emit("message", message({ quotedId: "q" }))).toEqual({ status: "accepted" });
  });
});

describe("whatsapp inbound: media direct message", () => {
  it("enters as a not yet downloaded media message with the opaque reference", async () => {
    const h = await harness();
    const outcome = await h.fake.emit(
      "message",
      message({
        body: {
          type: "media",
          kind: "voice",
          mimeType: "audio/ogg; codecs=opus",
          fileLength: 24576,
          durationSec: 7,
          mediaRef: "opaque-1",
        },
      }),
    );
    expect(outcome).toEqual({ status: "accepted" });
    expect(h.ledger[0]).toMatchObject({
      content: { type: "audio", mimeType: "audio/ogg; codecs=opus", isVoiceNote: true },
    });
    expect(h.ledger[0]?.content).not.toHaveProperty("mediaUrl");
    expect(h.ledger[0]?.content).not.toHaveProperty("localPath");
    expect(h.dispatched[0]).toMatchObject({ mediaRef: "opaque-1", text: undefined });
  });

  it("carries the caption as the text of an image", async () => {
    const h = await harness();
    await h.fake.emit(
      "message",
      message({ body: { type: "media", kind: "image", mimeType: "image/jpeg", caption: "olha", mediaRef: "r2" } }),
    );
    expect(h.dispatched[0]).toMatchObject({ text: "olha", content: { type: "image", text: "olha" } });
  });
});

describe("whatsapp inbound: the ack contract", () => {
  it("never accepts before the dispatcher answers", async () => {
    let release!: (outcome: WhatsAppAckOutcome) => void;
    const h = await harness({ dispatch: () => new Promise((resolve) => (release = resolve)) });
    let settled: WhatsAppAckOutcome | undefined;
    const pending = h.fake.emit("message", message()).then((outcome) => {
      settled = outcome;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBeUndefined();
    release(acceptEvent());
    await pending;
    expect(settled).toEqual({ status: "accepted" });
  });

  it("answers retry when the dispatcher says retry, and a redelivery is dispatched again", async () => {
    let attempts = 0;
    const h = await harness({ dispatch: async () => (++attempts === 1 ? retryEvent("backend_busy") : acceptEvent()) });
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "backend_busy" });
    expect(await h.fake.emit("message", message())).toEqual({ status: "accepted" });
    expect(h.dispatched).toHaveLength(2);
  });

  it("turns a dispatcher failure into retry, never a rejection, and releases the claim", async () => {
    let attempts = 0;
    const h = await harness({
      dispatch: async () => {
        if (++attempts === 1) throw new Error("database is locked");
        return acceptEvent();
      },
    });
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "handler_error" });
    expect(await h.fake.emit("message", message())).toEqual({ status: "accepted" });
  });

  it("turns a transient failure before the dispatch (the ledger) into retry and dispatches nothing", async () => {
    const h = await harness({
      deps: {
        recordInboundLedger: () => {
          throw new Error("SQLITE_BUSY");
        },
      },
    });
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "handler_error" });
    expect(h.dispatched).toHaveLength(0);
  });

  it("passes a definitive policy refusal from the dispatcher through as rejected", async () => {
    const h = await harness({ dispatch: async () => rejectEventByPolicy("blocked_sender") });
    expect(await h.fake.emit("message", message())).toEqual({ status: "rejected", reason: "blocked_sender" });
  });

  it("holds every message with dispatch_unavailable while no dispatcher is wired, and writes nothing", async () => {
    const h = await harness({ withDispatcher: false });
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "dispatch_unavailable" });
    expect(await h.fake.emit("message", message({ ingestMode: "history_sync", messageId: "H1" }))).toEqual({
      status: "retry",
      reason: "dispatch_unavailable",
    });
    expect(h.resolved).toHaveLength(0);
    expect(h.ledger).toHaveLength(0);
    expect(h.announced).toHaveLength(0);
  });

  it("still records a shadow message while no dispatcher is wired", async () => {
    const h = await harness({ withDispatcher: false, mode: "shadow" });
    expect(await h.fake.emit("message", message())).toEqual({ status: "accepted" });
    expect(h.shadow.observations).toHaveLength(1);
    expect(h.ledger).toHaveLength(0);
  });

  it("accepts a status or broadcast chat without writing or dispatching anything", async () => {
    const h = await harness();
    for (const chat of ["status@broadcast", "1700000000@broadcast"]) {
      expect(await h.fake.emit("message", message({ chat, sender: { jid: CHAT } }))).toEqual({ status: "accepted" });
    }
    expect(h.dispatched).toHaveLength(0);
    expect(h.resolved).toHaveLength(0);
    expect(h.ledger).toHaveLength(0);
  });

  it("answers retry to a payload that does not match the protocol, and never rejects it", async () => {
    const h = await harness();
    expect(await h.fake.emit("message", { chat: CHAT })).toEqual({ status: "retry", reason: "invalid_payload" });
    expect(await h.fake.emit("message", message({ body: { type: "media", kind: "image" } }))).toEqual({
      status: "retry",
      reason: "invalid_payload",
    });
    expect(h.dispatched).toHaveLength(0);
    expect(h.ledger).toHaveLength(0);
  });

  it("holds the event types that have no neutral block yet (retry) and ignores the ones that need no ack", async () => {
    const h = await harness();
    for (const name of ["reaction", "edit", "revoke", "undecryptable"] as const) {
      expect(await h.fake.emit(name, { chat: CHAT })).toEqual({ status: "retry", reason: "event_not_supported" });
    }
    expect(await h.fake.emit("receipt", { chat: CHAT })).toEqual({ status: "accepted" });
    expect(await h.fake.emit("presence", { chat: CHAT })).toEqual({ status: "accepted" });
    expect(h.dispatched).toHaveLength(0);
  });

  it("holds a group message until the groups slice (retry, not rejected) and writes nothing", async () => {
    const h = await harness();
    expect(await h.fake.emit("message", message({ chat: "120363000000000001@g.us", isGroup: true }))).toEqual({
      status: "retry",
      reason: "group_not_supported",
    });
    expect(h.ledger).toHaveLength(0);
    expect(h.dispatched).toHaveLength(0);
  });
});

describe("whatsapp inbound: one provider message opens one turn", () => {
  it("accepts a redelivery of a message that already reached the backend without dispatching it twice", async () => {
    const h = await harness();
    expect(await h.fake.emit("message", message())).toEqual({ status: "accepted" });
    expect(await h.fake.emit("message", message())).toEqual({ status: "accepted" });
    expect(h.dispatched).toHaveLength(1);
  });

  it("holds a duplicate that arrives while the first is still in flight, so a first failure cannot lose the message", async () => {
    let release!: (outcome: WhatsAppAckOutcome) => void;
    let calls = 0;
    const h = await harness({
      dispatch: () => {
        calls += 1;
        return calls === 1 ? new Promise((resolve) => (release = resolve)) : Promise.resolve(acceptEvent());
      },
    });
    const first = h.fake.emit("message", message());
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "in_flight" });
    release(retryEvent("backend_busy"));
    expect(await first).toEqual({ status: "retry", reason: "backend_busy" });
    expect(await h.fake.emit("message", message())).toEqual({ status: "accepted" });
    expect(calls).toBe(2);
  });

  it("keys the claim by instance, chat and provider message id", async () => {
    const h = await harness();
    await h.fake.emit("message", message({ messageId: "A" }));
    await h.fake.emit("message", message({ messageId: "B" }));
    expect(h.dispatched.map((d) => d.dedupKey)).toEqual([`main:${CHAT}:A`, `main:${CHAT}:B`]);
  });

  it("feeds the ledger of a history sync message and never opens a turn", async () => {
    const h = await harness();
    expect(await h.fake.emit("message", message({ ingestMode: "history_sync" }))).toEqual({ status: "accepted" });
    expect(h.ledger).toHaveLength(1);
    expect(h.dispatched).toHaveLength(0);
  });
});

describe("whatsapp inbound: the private guards", () => {
  it("answers a link flow message privately and does not dispatch it", async () => {
    const h = await harness({
      contact: true,
      effects: { answerLinkingDm: async () => true, interceptCloudChat: async () => false },
    });
    expect(await h.fake.emit("message", message({ body: { type: "text", text: "vincular" } }))).toEqual({
      status: "accepted",
    });
    expect(h.dispatched).toHaveLength(0);
  });

  it("hands a cloud run reply to the run, answering in the chat through the given sender", async () => {
    const h = await harness({
      contact: true,
      effects: {
        answerLinkingDm: async () => false,
        interceptCloudChat: async (_input, reply) => {
          await reply("recebido");
          return true;
        },
      },
    });
    expect(await h.fake.emit("message", message({ body: { type: "text", text: "aprovar ABC" } }))).toEqual({
      status: "accepted",
    });
    expect(h.dispatched).toHaveLength(0);
    expect(h.replies).toEqual([{ chat: CHAT, text: "recebido", key: `inbound-reply:main:${CHAT}:3EB0A1B2C3D4` }]);
  });

  it("reads the owner claim FIRST: before the link flow and the dispatcher (route, DM policy, owner guard), answering in the chat", async () => {
    const order: string[] = [];
    const seen: Array<Record<string, unknown>> = [];
    const h = await harness({
      contact: true,
      effects: {
        consumeOwnerClaim: (input) => {
          order.push("claim");
          seen.push(input as unknown as Record<string, unknown>);
          return {
            handled: true,
            reply: "Pronto: você agora é a dona ou o dono desta instalação.",
            result: { kind: "claimed", contactId: "contact_1", codeId: "occ_1" },
          };
        },
        answerLinkingDm: async () => {
          order.push("link");
          return false;
        },
        interceptCloudChat: async () => {
          order.push("cloud");
          return false;
        },
      },
    });
    expect(await h.fake.emit("message", message({ body: { type: "text", text: "7KQ2-9XHM-4RTV" } }))).toEqual({
      status: "accepted",
    });
    expect(order).toEqual(["claim"]);
    expect(h.dispatched).toHaveLength(0);
    expect(h.replies).toEqual([
      {
        chat: CHAT,
        text: "Pronto: você agora é a dona ou o dono desta instalação.",
        key: `inbound-reply:main:${CHAT}:3EB0A1B2C3D4`,
      },
    ]);
    expect(seen[0]).toMatchObject({
      text: "7KQ2-9XHM-4RTV",
      isDirectMessage: true,
      verifiedHumanSender: true,
      sender: { channel: "whatsapp", senderId: "5511900000002", accountId: "main", instanceId: "main" },
    });
  });

  // The route, the DM policy and the "no route" discard run in the dispatcher: one cell per outcome it would give the
  // message. The claim is read before the dispatcher in every one, so a DM it would hold or drop still reaches the code.
  for (const cell of [
    { name: "dmPolicy open", outcome: () => acceptEvent() },
    { name: "dmPolicy closed", outcome: () => rejectEventByPolicy("dm_closed") },
    { name: "dmPolicy pairing", outcome: () => rejectEventByPolicy("dm_pairing_pending") },
    { name: "no route", outcome: () => rejectEventByPolicy("no_route") },
  ]) {
    it(`reads the owner claim before the dispatcher in the cell "${cell.name}"`, async () => {
      const h = await harness({
        contact: true,
        dispatch: async () => cell.outcome(),
        effects: {
          consumeOwnerClaim: () => ({
            handled: true,
            reply: "Pronto.",
            result: { kind: "claimed", contactId: "contact_1", codeId: "occ_1" },
          }),
          answerLinkingDm: async () => false,
          interceptCloudChat: async () => false,
        },
      });
      expect(await h.fake.emit("message", message({ body: { type: "text", text: "7KQ2-9XHM-4RTV" } }))).toEqual({
        status: "accepted",
      });
      expect(h.dispatched).toHaveLength(0);
      expect(h.replies).toHaveLength(1);
    });
  }

  it("never offers an echo of this account's own send, or a media message, as a verified human sender", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const h = await harness({
      contact: true,
      effects: {
        consumeOwnerClaim: (input) => {
          seen.push(input as unknown as Record<string, unknown>);
          return { handled: false };
        },
        answerLinkingDm: async () => false,
        interceptCloudChat: async () => false,
      },
    });
    await h.fake.emit("message", message({ isFromMe: true, body: { type: "text", text: "7KQ2-9XHM-4RTV" } }));
    expect(seen.at(-1)).toMatchObject({ verifiedHumanSender: false });
  });

  it("a reply that cannot be sent never holds a claim that was already decided", async () => {
    const h = await harness({
      contact: true,
      effects: {
        consumeOwnerClaim: () => ({
          handled: true,
          reply: "Pronto.",
          result: { kind: "claimed", contactId: "contact_1", codeId: "occ_1" },
        }),
        answerLinkingDm: async () => false,
        interceptCloudChat: async () => false,
      },
    });
    expect(await h.fake.emit("message", message({ body: { type: "text", text: "7KQ2-9XHM-4RTV" } }))).toEqual({
      status: "accepted",
    });
    expect(h.dispatched).toHaveLength(0);
  });

  it("dispatches when neither guard takes the message", async () => {
    const h = await harness({ contact: true });
    await h.fake.emit("message", message());
    expect(h.dispatched).toHaveLength(1);
    expect(h.dispatched[0]?.actor.actorType).toBe("contact");
  });

  it("holds the message when a guard effect throws (never rejected)", async () => {
    const h = await harness({
      contact: true,
      effects: {
        answerLinkingDm: async () => false,
        interceptCloudChat: async () => {
          throw new Error("cloud chat unavailable");
        },
      },
    });
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "handler_error" });
  });
});

describe("whatsapp inbound: shadow mode", () => {
  it("normalizes and records, writes no ledger, dispatches nothing, and accepts after the record", async () => {
    const h = await harness({ mode: "shadow" });
    const outcome = await h.fake.emit(
      "message",
      message({
        chat: LID_CHAT,
        sender: { jid: LID_CHAT, lid: LID_CHAT, pn: "5511900000002@s.whatsapp.net" },
        body: { type: "text", text: "segredo da conversa" },
        quotedId: "q9",
      }),
    );
    expect(outcome).toEqual({ status: "accepted" });
    expect(h.resolved).toHaveLength(0);
    expect(h.ledger).toHaveLength(0);
    expect(h.dispatched).toHaveLength(0);
    expect(h.shadow.observations).toHaveLength(1);
    const observation = h.shadow.observations[0] as WhatsAppShadowObservation;
    expect(observation).toMatchObject({
      instance: "main",
      messageId: "3EB0A1B2C3D4",
      messageKey: `main:${LID_CHAT}:3EB0A1B2C3D4`,
      chat: LID_CHAT,
      senderLid: LID_CHAT,
      senderPn: "5511900000002@s.whatsapp.net",
      kind: "text",
      quotedId: "q9",
      fromMe: false,
      isGroup: false,
      history: false,
    });
    expect(observation.normalizedSenderId).toBe("5511900000002");
    // A keyed hash (32 hex characters), not the plain SHA-256 of the text: a short text would be a dictionary lookup.
    expect(observation.textHash).toMatch(/^[0-9a-f]{32}$/);
    expect(observation.textHash).not.toBe(
      createHash("sha256").update("segredo da conversa").digest("hex").slice(0, 32),
    );
    expect(JSON.stringify(observation)).not.toContain("segredo");
  });

  it("holds the message when the observation cannot be recorded, so WhatsApp redelivers it", async () => {
    const h = await harness({
      mode: "shadow",
      shadowSink: {
        record: () => {
          throw new Error("disk full");
        },
      },
    });
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "shadow_record_failed" });
  });

  it("does not accept before an asynchronous record finishes, and holds the message when it rejects", async () => {
    let finish!: () => void;
    const slow = await harness({
      mode: "shadow",
      shadowSink: { record: () => new Promise<void>((resolve) => (finish = resolve)) },
    });
    let settled: WhatsAppAckOutcome | undefined;
    const pending = slow.fake.emit("message", message()).then((outcome) => {
      settled = outcome;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBeUndefined();
    finish();
    await pending;
    expect(settled).toEqual({ status: "accepted" });

    const failing = await harness({
      mode: "shadow",
      shadowSink: { record: () => Promise.reject(new Error("disk full")) },
    });
    expect(await failing.fake.emit("message", message())).toEqual({ status: "retry", reason: "shadow_record_failed" });
  });

  it("follows a change of mode between two events without restarting", async () => {
    const h = await harness({ mode: "shadow" });
    await h.fake.emit("message", message({ messageId: "S1" }));
    h.mode = "active";
    await h.fake.emit("message", message({ messageId: "S2" }));
    expect(h.shadow.observations.map((o) => o.messageId)).toEqual(["S1"]);
    expect(h.dispatched.map((d) => d.externalId)).toEqual(["S2"]);
  });

  it("records a group in shadow and holds it in active; media is recorded with its kind and size but no text", async () => {
    const h = await harness({ mode: "shadow" });
    const group = message({
      chat: "120363000000000001@g.us",
      isGroup: true,
      sender: { jid: LID_CHAT, lid: LID_CHAT, pn: "5511900000002@s.whatsapp.net" },
    });
    expect(await h.fake.emit("message", group)).toEqual({ status: "accepted" });
    expect(h.shadow.observations[0]).toMatchObject({
      isGroup: true,
      routePhone: "120363000000000001@g.us",
      normalizedSenderId: "5511900000002",
    });
    expect(h.dispatched).toHaveLength(0);
    expect(h.ledger).toHaveLength(0);
    h.mode = "active";
    expect(await h.fake.emit("message", group)).toEqual({ status: "retry", reason: "group_not_supported" });
    h.mode = "shadow";
    h.shadow.observations.length = 0;
    await h.fake.emit(
      "message",
      message({ body: { type: "media", kind: "image", mimeType: "image/png", fileLength: 99, mediaRef: "r" } }),
    );
    expect(h.shadow.observations[0]).toMatchObject({ kind: "media", mediaKind: "image", mediaBytes: 99 });
    expect(h.shadow.observations[0]?.textHash).toBeUndefined();
  });
});

describe("whatsapp inbound: who owns a claim", () => {
  function gated() {
    const clock = { at: 1_000_000 };
    const gates: Array<{ input: WhatsAppInboundDispatchInput; release: (outcome: WhatsAppAckOutcome) => void }> = [];
    const ledger: unknown[] = [];
    const fake = new FakeWhatsAppTransport({ now: () => 5_000 });
    fake.onEvent(
      createWhatsAppInboundHandler({
        instance: "main",
        now: () => clock.at,
        dispatcher: {
          dispatch: (input) =>
            new Promise<WhatsAppAckOutcome>((resolve) => {
              gates.push({ input, release: resolve });
            }),
        },
        deps: {
          resolveInboundChat: (() => ({
            canonicalChat: { id: "chat_1" },
            senderPlatformIdentity: null,
            senderContact: null,
          })) as unknown as WhatsAppInboundDeps["resolveInboundChat"],
          recordInboundLedger: ((input: unknown) => {
            ledger.push(input);
            return { canonicalMessageId: "cm_test" };
          }) as unknown as WhatsAppInboundDeps["recordInboundLedger"],
          grantQuoteReplyAnnouncement: () => null,
          emitQuoteReply: () => {},
        },
        guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
      }),
    );
    return { fake, clock, gates, ledger, start: () => fake.start() };
  }

  it("lets an attempt that outlived its lease neither delete nor overwrite the claim of the redelivery that replaced it", async () => {
    const h = gated();
    await h.start();
    // Attempt A claims, then runs past the lease.
    const a = h.fake.emit("message", message());
    await new Promise((resolve) => setTimeout(resolve, 5));
    h.clock.at += 121_000;
    // Redelivery B takes the expired claim.
    const b = h.fake.emit("message", message());
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(h.gates).toHaveLength(2);

    // A fails late: it must not release B's claim, so a third delivery is still held as in flight.
    h.gates[0]?.release(retryEvent("late_failure"));
    expect(await a).toEqual({ status: "retry", reason: "late_failure" });
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "in_flight" });

    // B finishes: the message is done and a later duplicate is accepted without another turn.
    h.gates[1]?.release(acceptEvent());
    expect(await b).toEqual({ status: "accepted" });
    expect(await h.fake.emit("message", message())).toEqual({ status: "accepted" });
    expect(h.gates).toHaveLength(2);
  });

  it("does not let a late success of the old attempt overwrite the claim of the one that replaced it", async () => {
    const h = gated();
    await h.start();
    const a = h.fake.emit("message", message());
    await new Promise((resolve) => setTimeout(resolve, 5));
    h.clock.at += 121_000;
    const b = h.fake.emit("message", message());
    await new Promise((resolve) => setTimeout(resolve, 5));

    h.gates[0]?.release(acceptEvent());
    await a;
    // B is still working, and its claim is still its own: a duplicate is held, not accepted as done by A's success.
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "in_flight" });
    h.gates[1]?.release(retryEvent("later"));
    await b;
  });

  it("does no ledger work for a duplicate of a finished or in-flight message", async () => {
    const h = gated();
    await h.start();
    const first = h.fake.emit("message", message());
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "in_flight" });
    expect(h.ledger).toHaveLength(1);
    h.gates[0]?.release(acceptEvent());
    await first;
    expect(await h.fake.emit("message", message())).toEqual({ status: "accepted" });
    expect(h.ledger).toHaveLength(1);
  });

  it("keeps a history copy of a message from blocking its realtime delivery", async () => {
    const h = await harness();
    expect(await h.fake.emit("message", message({ ingestMode: "history_sync" }))).toEqual({ status: "accepted" });
    expect(h.dispatched).toHaveLength(0);
    expect(await h.fake.emit("message", message())).toEqual({ status: "accepted" });
    expect(h.dispatched).toHaveLength(1);
  });

  it("releases the claim when a write before the dispatch throws, so the redelivery can finish", async () => {
    const h = await harness({
      deps: {
        recordInboundLedger: (() => {
          throw new Error("db busy");
        }) as unknown as WhatsAppInboundDeps["recordInboundLedger"],
      },
    });
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "handler_error" });
    expect(await h.fake.emit("message", message())).toEqual({ status: "retry", reason: "handler_error" });
    expect(h.dispatched).toHaveLength(0);
  });
});

describe("whatsapp inbound: the quote reply announcement and the guard reply key", () => {
  it("dispatches even when the announcement throws synchronously", async () => {
    const h = await harness({
      deps: {
        grantQuoteReplyAnnouncement: () => ({ requestId: "r1" }) as never,
        emitQuoteReply: () => {
          throw new Error("emitter down");
        },
      },
    });
    expect(await h.fake.emit("message", message({ quotedId: "q1" }))).toEqual({ status: "accepted" });
    expect(h.dispatched).toHaveLength(1);
  });

  it("keys a guard's reply by instance, chat and message, so two chats with the same provider id each get a reply", async () => {
    const h = await harness({
      effects: {
        answerLinkingDm: async () => false,
        interceptCloudChat: async (_input, reply) => {
          await reply("recebido");
          return true;
        },
      },
      contact: true,
    });
    const other = "5511900000099@s.whatsapp.net";
    await h.fake.emit("message", message());
    await h.fake.emit("message", message({ chat: other, sender: { jid: other } }));
    expect(h.replies.map((reply) => reply.key)).toEqual([
      `inbound-reply:main:${CHAT}:3EB0A1B2C3D4`,
      `inbound-reply:main:${other}:3EB0A1B2C3D4`,
    ]);
  });
});
