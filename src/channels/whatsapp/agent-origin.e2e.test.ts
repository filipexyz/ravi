import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { configStore } from "../../config-store.js";
import { upsertAgentPlatformIdentity, upsertContactFromPlatformIdentity } from "../../contacts.js";
import {
  dbCreateAgent,
  dbCreateRoute,
  dbRecordChannelSentMessage,
  dbUpsertChannel,
  dbUpsertInstance,
  dbWasMessageSentByRavi,
} from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { setChannelBackendPromptPublisherForTests } from "../backend.js";
import { createWhatsAppInboundHandler, type WhatsAppInboundDeps } from "./inbound.js";
import { directMessagePorts, NeutralInboundDispatcher } from "./neutral-dispatcher.js";
import { resolveInboundChat } from "./semantics/inbound-ledger.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";

/**
 * WA-3: a person's number that ANOTHER live instance registered as its agent's (`omni_instance_connected`, a personal
 * phone connected as an agent account) used to make every direct message of that person "agent-origin": acked and
 * dropped before the route. Ravi now decides by what it wrote: the message is the agent's only when its provider id is
 * in Ravi's send record. Real ledger, identity, route, policy and channel backend; only the transport is fake and the
 * prompt publisher is captured. Every number, LID and id here is fake.
 */

const LINE = "line";
const OWNER_PN = "5500000000301";
const OWNER = `${OWNER_PN}@s.whatsapp.net`;
const AGENT_PN = "5500000000302";
const AGENT_JID = `${AGENT_PN}@s.whatsapp.net`;

let stateDir: string | null = null;
let published: Array<{ sessionName: string; prompt: string }> = [];

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-wa-agent-origin-");
  published = [];
  setChannelBackendPromptPublisherForTests(async (sessionName, payload) => {
    published.push({ sessionName, prompt: String((payload as { prompt?: unknown }).prompt ?? "") });
  });
  dbCreateAgent({ id: "wa-agent", name: "Line agent", cwd: "/tmp/ravi-wa-agent-origin" });
  dbCreateAgent({ id: "omni-agent", name: "Omni agent", cwd: "/tmp/ravi-wa-agent-origin-omni" });
  // The line's shape in production: DMs closed on the account, one open route for the owner.
  dbUpsertChannel({
    name: LINE,
    provider: "whatsapp",
    mode: "active",
    defaults: { account: { agent: "wa-agent", dmPolicy: "closed", groupPolicy: "closed" } },
  });
  dbCreateRoute({ pattern: OWNER_PN, accountId: LINE, agent: "wa-agent", policy: "open", channel: "whatsapp" });
  dbCreateRoute({ pattern: AGENT_PN, accountId: LINE, agent: "wa-agent", policy: "open", channel: "whatsapp" });
  upsertContactFromPlatformIdentity({
    channel: "whatsapp",
    platformUserId: OWNER_PN,
    instanceId: LINE,
    name: "Owner",
    status: "allowed",
  });
  // A LIVE Omni instance whose connected phone is the owner's: the auto-link made the owner's number its agent's.
  dbUpsertInstance({ name: "live-omni", instanceId: "live-omni-uuid", channel: "whatsapp" });
  upsertAgentPlatformIdentity({
    agentId: "omni-agent",
    channel: "whatsapp",
    instanceId: "live-omni-uuid",
    platformUserId: OWNER_PN,
    linkedBy: "omni_instance_connected",
  });
  // A dedicated agent number of another live instance (an agent account of Ravi, not anyone's phone).
  dbUpsertInstance({ name: "bot-omni", instanceId: "bot-omni-uuid", channel: "whatsapp" });
  upsertAgentPlatformIdentity({
    agentId: "omni-agent",
    channel: "whatsapp",
    instanceId: "bot-omni-uuid",
    platformUserId: AGENT_PN,
    linkedBy: "omni_instance_connected",
  });
  configStore.refresh();
});

afterEach(async () => {
  setChannelBackendPromptPublisherForTests();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

let seq = 0;

async function line(deps: Partial<WhatsAppInboundDeps> = {}) {
  const fake = new FakeWhatsAppTransport({ now: () => 5_000 });
  const dispatcher = new NeutralInboundDispatcher(directMessagePorts(async () => {}));
  fake.onEvent(
    createWhatsAppInboundHandler({
      instance: LINE,
      dispatcher,
      deps: { sentRecordWaitMs: 300, ...deps },
      guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
    }),
  );
  await fake.start();
  return fake;
}

function dm(from: string, text: string, overrides: Record<string, unknown> = {}) {
  seq += 1;
  return {
    chat: from,
    messageId: `3EB0WA3${String(seq).padStart(6, "0")}`,
    timestamp: Date.now(),
    sender: { jid: from },
    isGroup: false,
    isFromMe: false,
    addressingMode: "pn",
    pushName: "Someone",
    ingestMode: "realtime",
    body: { type: "text", text },
    ...overrides,
  };
}

const promptsWith = (marker: string) => published.filter((entry) => entry.prompt.includes(marker));

describe("WA-3: a person's number that another live instance registered as an agent's", () => {
  it("is the person's direct message: it passes the route and the closed DM policy and opens a turn", async () => {
    const fake = await line();
    const message = dm(OWNER, "oi m-wa3-person");

    expect(await fake.emit("message", message)).toEqual({ status: "accepted" });
    expect(promptsWith("m-wa3-person")).toHaveLength(1);
    // The turn runs as the person, never as the agent whose account uses the number.
    expect(dbWasMessageSentByRavi(message.messageId)).toBe(false);
  });

  it("is the agent's when Ravi's send record has the message: dropped as agent-origin, no turn", async () => {
    const fake = await line();
    const message = dm(OWNER, "eco m-wa3-sent");
    dbRecordChannelSentMessage({
      providerMessageId: message.messageId,
      instanceId: "live-omni-uuid",
      channel: "whatsapp",
    });

    expect(await fake.emit("message", message)).toEqual({ status: "accepted" });
    expect(promptsWith("m-wa3-sent")).toHaveLength(0);
  });

  it("waits for a send record that lands after the copy arrives, and then drops it as the agent's", async () => {
    let checks = 0;
    let messageId = "";
    const fake = await line({
      // The sending account writes its record right after its send returns: here, on the third look.
      wasSentByRavi: (id) => {
        checks += 1;
        if (checks === 3) dbRecordChannelSentMessage({ providerMessageId: messageId, instanceId: "live-omni-uuid" });
        return dbWasMessageSentByRavi(id);
      },
      sleep: async () => {},
    });
    const message = dm(OWNER, "eco m-wa3-late");
    messageId = message.messageId;

    expect(await fake.emit("message", message)).toEqual({ status: "accepted" });
    expect(promptsWith("m-wa3-late")).toHaveLength(0);
  });

  it("keeps an agent account of Ravi from answering another: a dedicated agent number with a send record opens no turn", async () => {
    const fake = await line();
    const message = dm(AGENT_JID, "resposta m-wa3-loop");
    dbRecordChannelSentMessage({
      providerMessageId: message.messageId,
      instanceId: "bot-omni-uuid",
      channel: "whatsapp",
    });

    expect(await fake.emit("message", message)).toEqual({ status: "accepted" });
    expect(promptsWith("m-wa3-loop")).toHaveLength(0);
  });

  it("never turns the account's own echo into a turn, record or not", async () => {
    const fake = await line();
    const message = dm(OWNER, "eu mesmo m-wa3-echo", { isFromMe: true });

    expect(await fake.emit("message", message)).toEqual({ status: "accepted" });
    expect(promptsWith("m-wa3-echo")).toHaveLength(0);
  });

  it("does not wait for a person whose number no other instance registered as an agent's", async () => {
    const waits: number[] = [];
    upsertContactFromPlatformIdentity({
      channel: "whatsapp",
      platformUserId: "5500000000303",
      instanceId: LINE,
      name: "Other",
      status: "allowed",
    });
    dbCreateRoute({
      pattern: "5500000000303",
      accountId: LINE,
      agent: "wa-agent",
      policy: "open",
      channel: "whatsapp",
    });
    configStore.refresh();
    const fake = await line({
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    expect(await fake.emit("message", dm("5500000000303@s.whatsapp.net", "oi m-wa3-plain"))).toEqual({
      status: "accepted",
    });
    expect(promptsWith("m-wa3-plain")).toHaveLength(1);
    expect(waits).toEqual([]);
  });
});

describe("WA-3: where the number alone still decides", () => {
  const chatInput = (isGroup: boolean) => ({
    channel: "whatsapp",
    instanceId: LINE,
    accountId: LINE,
    chatJid: isGroup ? "120363000000000301@g.us" : OWNER,
    isGroup,
    isNonDmChannel: false,
    from: OWNER,
    externalId: "3EB0WA3GROUP1",
    rawPayload: {},
    senderPhone: OWNER_PN,
    resolvedSenderPhone: OWNER_PN,
    normalizedSenderId: OWNER_PN,
    providerSelfEcho: false,
    msgTs: Date.now(),
    provenance: {
      source: "whatsapp.native.message.received",
      eventId: "evt-wa3",
      subject: "whatsapp.native",
      channelType: "whatsapp",
      ingestMode: "realtime" as const,
    },
    intakeMode: "off" as const,
    defaultContactTags: null,
    foreignAgentProof: () => false,
  });

  it("keeps a group with the agent account's number: sibling accounts of Ravi in a group never answer each other", () => {
    expect(resolveInboundChat(chatInput(true)).senderPlatformIdentity?.ownerType).toBe("agent");
  });

  it("reads the proof in a direct chat", () => {
    expect(resolveInboundChat(chatInput(false)).senderPlatformIdentity?.ownerType).not.toBe("agent");
  });
});
