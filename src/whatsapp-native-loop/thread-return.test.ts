import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { upsertContactFromPlatformIdentity } from "../contacts.js";
import {
  closeSlackThread,
  finalizeSlackThreadCreation,
  reportSlackThreadProgress,
} from "../channels/slack/thread-lifecycle.js";
import { createSlackThreadLifecycle, markSlackThreadRootDelivered } from "../channels/slack/thread-lifecycle-store.js";
import { getOrCreateSession, getSession, listSessionSubscriptions } from "../router/index.js";
import { dbCreateRoute, dbGetChat, dbUpsertChat } from "../router/router-db.js";
import { listSessions } from "../router/sessions.js";
import { FullLoop, startTestNats, type LineConfig, type TestNats } from "./harness.js";

/**
 * A Slack thread asked for from a WhatsApp DM session that has no Slack chat of its own (#1369): the thread lives in the
 * operator's Slack, and its completion must come back to the WhatsApp DM that asked, as exactly one message. Every
 * Ravi component is real (session prompts on a test NATS, the runtime with the test agent, the output resolver, the
 * channel runner and the WhatsApp driver); only the WhatsApp server is fake, and the Slack root post is recorded as
 * delivered (no Slack adapter runs here: what is measured is the way back to WhatsApp).
 *
 * Every number, LID and id here is fake.
 */

const LINE = "line";
const OWNER_PN = "5500000000303";
const OWNER = `${OWNER_PN}@s.whatsapp.net`;
const AGENT = "wa-agent";
const LINE_CONFIG: LineConfig = {
  instance: LINE,
  agentId: AGENT,
  account: { dmPolicy: "closed", groupPolicy: "closed" },
};
const LOOP_START_TIMEOUT_MS = 180_000;
const LOOP_TEST_TIMEOUT_MS = 240_000;

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

async function until(what: string, test: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

let nats: TestNats;
let loop: FullLoop | null = null;
let seq = 0;

beforeAll(async () => {
  nats = await startTestNats();
  loop = new FullLoop(nats, LINE_CONFIG);
  await loop.start(() => {
    dbCreateRoute({ pattern: OWNER_PN, accountId: LINE, agent: AGENT, policy: "open", channel: "whatsapp" });
    upsertContactFromPlatformIdentity({
      channel: "whatsapp",
      platformUserId: OWNER_PN,
      instanceId: LINE,
      name: "Owner",
      status: "allowed",
    });
  });
}, LOOP_START_TIMEOUT_MS);

afterAll(async () => {
  await loop?.stop();
  await nats?.stop();
}, 60_000);

/** The owner's WhatsApp DM session, created by a real inbound DM; returns its key and the DM chat. */
async function ownerWhatsAppSession() {
  const current = loop!;
  const messageId = `3EB0TR${String(++seq).padStart(6, "0")}`;
  const sentBefore = current.server.sentTo(OWNER).length;
  const eventId = current.server.emitMessage({
    instance: LINE,
    chat: OWNER,
    sender: { jid: OWNER, pn: OWNER },
    messageId,
    pushName: "Owner",
    addressingMode: "pn",
    body: { type: "text", text: `oi tr-${seq}` },
  });
  await current.server.waitFor(`the ack of ${messageId}`, () => current.server.acksFor(eventId).length > 0);
  await until("the owner's session", () =>
    listSessions().some((session) => session.agentId === AGENT && session.sessionKey.includes(OWNER_PN)),
  );
  const session = listSessions().find((entry) => entry.agentId === AGENT && entry.sessionKey.includes(OWNER_PN))!;
  // Wait for the agent's answer to the greeting, so the sends counted below are only the thread's.
  await until("the greeting answer", () => current.server.sentTo(OWNER).length > sentBefore);
  await sleep(1_000);
  const subscription = listSessionSubscriptions(session.sessionKey).find((entry) => dbGetChat(entry.chatId));
  const chat = dbGetChat(subscription!.chatId)!;
  return { session, chat };
}

/** A thread the owner asked for from that DM, opened in the operator's Slack DM of the main session, started. */
async function threadAskedFromWhatsApp(requestId: string, options: { teamId?: string } = {}) {
  const { session, chat } = await ownerWhatsAppSession();
  const main = getOrCreateSession(`agent:${AGENT}:main`, AGENT, loop!.stateDir, { name: `${AGENT}-main` });
  const slackDm = dbUpsertChat({
    channel: "slack",
    instanceId: "slack-home",
    // One Slack chat per thread: a chat upsert keeps the provenance (team) another test recorded.
    platformChatId: `D0OPERATOR${String(seq).padStart(2, "0")}`,
    chatType: "dm",
    title: "operator",
    ...(options.teamId ? { rawProvenance: { source: "slack.socket_mode", teamId: options.teamId } } : {}),
  });
  createSlackThreadLifecycle({
    requestId,
    parentSessionKey: main.sessionKey,
    parentSessionName: main.name ?? main.sessionKey,
    initiatorSessionKey: session.sessionKey,
    initiatorSessionName: session.name ?? session.sessionKey,
    accountId: "slack-home",
    instanceId: "slack-home",
    platformChatId: slackDm.platformChatId,
    rootCanonicalChatId: slackDm.id,
    initialPrompt: "Pesquisa em background",
    origin: {
      channel: "whatsapp",
      accountId: LINE,
      instanceId: chat.instanceId,
      chatId: chat.platformChatId,
      canonicalChatId: chat.id,
    },
  });
  const threadTs = `1796500000.${String(seq).padStart(6, "0")}`;
  markSlackThreadRootDelivered({ requestId, providerThreadId: threadTs, canonicalRootMessageId: `cm_${requestId}` });
  // The child's first prompt is not what this test measures: it is recorded, not sent to the runtime.
  await finalizeSlackThreadCreation(requestId, { publishPrompt: async () => {}, publishEvent: async () => {} });
  const child = getSession(`${main.sessionKey}:thread:${threadTs}`)!;
  return { child, ownerChat: chat.platformChatId };
}

const textsTo = (chat: string) => loop!.server.sentTo(chat).map((message) => JSON.stringify(message.args));

describe("a Slack thread asked for from the owner's WhatsApp DM", () => {
  it(
    "sends exactly one WhatsApp message, with the result and the thread link, after a report and a close with a result",
    async () => {
      const { child, ownerChat } = await threadAskedFromWhatsApp("slack-thread:tr-result", { teamId: "T0WORKSPACE" });
      const before = loop!.server.sentTo(ownerChat).length;

      await reportSlackThreadProgress(child, "metade pronta");
      await sleep(2_000);
      expect(loop!.server.sentTo(ownerChat).length).toBe(before);

      await closeSlackThread(child, "Trabalho pronto");
      await until("the completion on WhatsApp", () => loop!.server.sentTo(ownerChat).length > before);
      await sleep(2_000);
      expect(loop!.server.sentTo(ownerChat).length).toBe(before + 1);
      const sent = textsTo(ownerChat).at(-1)!;
      expect(sent).toContain("Trabalho pronto");
      expect(sent).toContain("slack://channel?team=T0WORKSPACE");
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  it(
    "sends exactly one WhatsApp message when the thread closes without a result, saying why there is no link",
    async () => {
      const { child, ownerChat } = await threadAskedFromWhatsApp("slack-thread:tr-no-result");
      const before = loop!.server.sentTo(ownerChat).length;

      await closeSlackThread(child);
      await until("the completion notice on WhatsApp", () => loop!.server.sentTo(ownerChat).length > before);
      await sleep(2_000);
      expect(loop!.server.sentTo(ownerChat).length).toBe(before + 1);
      const sent = textsTo(ownerChat).at(-1)!;
      expect(sent).toContain("A thread terminou");
      expect(sent).toContain("Link indisponível");
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  it(
    "retries a completion WhatsApp refused (not connected) and still delivers exactly one message",
    async () => {
      const { child, ownerChat } = await threadAskedFromWhatsApp("slack-thread:tr-retry");
      const before = loop!.server.sentTo(ownerChat).length;
      const sendsBefore = loop!.server.requestsOf("sendText").length;
      loop!.server.failNext("sendText", { code: "not_connected", message: "phone offline", retryable: true });

      await closeSlackThread(child, "Trabalho pronto depois de reconectar");
      await until("the retried completion on WhatsApp", () => loop!.server.sentTo(ownerChat).length > before, 120_000);
      await sleep(2_000);
      expect(loop!.server.requestsOf("sendText").length - sendsBefore).toBeGreaterThanOrEqual(2);
      expect(loop!.server.sentTo(ownerChat).length).toBe(before + 1);
      expect(textsTo(ownerChat).at(-1)).toContain("Trabalho pronto depois de reconectar");
    },
    LOOP_TEST_TIMEOUT_MS,
  );
});
