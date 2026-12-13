import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Socket } from "node:net";
import { upsertContactFromPlatformIdentity } from "../contacts.js";
import {
  closeSlackThread,
  finalizeSlackThreadCreation,
  readSlackThreadCompletionDelivery,
  reconcileSlackThreadLifecycle,
  reconcileThreadCompletionDeliveries,
  reportSlackThreadProgress,
} from "../channels/slack/thread-lifecycle.js";
import { getSlackThreadLifecycle } from "../channels/slack/thread-lifecycle-store.js";
import { THREAD_COMPLETION_HELD_AFTER_MS } from "../channels/slack/thread-completion-delivery.js";
import { getChannelOutboundReceipt } from "../channels/outbound-receipts.js";
import { listInboxItems } from "../session-inbox/store.js";
import { createSlackThreadLifecycle, markSlackThreadRootDelivered } from "../channels/slack/thread-lifecycle-store.js";
import { getOrCreateSession, getSession, listSessionSubscriptions } from "../router/index.js";
import { dbCreateRoute, dbGetChat, dbUpsertChat } from "../router/router-db.js";
import { listSessions } from "../router/sessions.js";
import { FakeWhatsAppServer } from "./fake-whatsapp-server.js";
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
  return { child, ownerChat: chat.platformChatId, slackChat: slackDm.platformChatId, threadTs };
}

const pendingCompletionTitles = () =>
  listInboxItems({ targetSessionName: `${AGENT}-main`, states: ["pending"] })
    .filter((item) => item.title.includes(": conclusão"))
    .map((item) => item.title.split(": ").at(-1));

const lifecycleDefaults = () => ({
  publishPrompt: async () => {},
  publishEvent: async () => {},
});

const textsTo = (chat: string) => loop!.server.sentTo(chat).map((message) => JSON.stringify(message.args));

/** Runs the lifecycle reconciliation (the gateway runs it every 30 s) until the completion has an outcome. */
async function completionOutcome(requestId: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await reconcileSlackThreadLifecycle();
    const delivery = readSlackThreadCompletionDelivery(getSlackThreadLifecycle(requestId)!);
    if (delivery && delivery.state !== "pending") return delivery;
    if (Date.now() > deadline) throw new Error(`timed out waiting for the completion outcome of ${requestId}`);
    await sleep(500);
  }
}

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
      expect((await completionOutcome("slack-thread:tr-result")).state).toBe("delivered");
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
      expect((await completionOutcome("slack-thread:tr-retry")).state).toBe("delivered");
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  it(
    "records a completion WhatsApp refuses for good as refused, with the cause, and tells the operator once",
    async () => {
      const requestId = "slack-thread:tr-refused";
      const { child, ownerChat } = await threadAskedFromWhatsApp(requestId);
      const before = loop!.server.sentTo(ownerChat).length;
      const sendsBefore = loop!.server.requestsOf("sendText").length;
      loop!.server.failNext("sendText", { code: "invalid_args", message: "recipient refused", retryable: false });

      await closeSlackThread(child, "Trabalho que não vai chegar");
      const outcome = await completionOutcome(requestId);
      await reconcileSlackThreadLifecycle();
      await sleep(2_000);

      expect(loop!.server.requestsOf("sendText").length - sendsBefore).toBe(1);
      expect(loop!.server.sentTo(ownerChat).length).toBe(before);
      expect(outcome.state).toBe("refused");
      expect(outcome.cause).toContain("recipient refused");
      // Terminal: a pass past the hold time never turns the refusal into "held".
      await reconcileThreadCompletionDeliveries({
        ...lifecycleDefaults(),
        now: () => Date.now() + THREAD_COMPLETION_HELD_AFTER_MS + 60_000,
      });
      expect(readSlackThreadCompletionDelivery(getSlackThreadLifecycle(requestId)!)!.state).toBe("refused");
      const notices = listInboxItems({ targetSessionName: `${AGENT}-main` }).filter((item) =>
        item.title.includes("conclusão não entregue"),
      );
      expect(notices.filter((item) => item.body.includes("recipient refused"))).toHaveLength(1);
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  it("receives the same JSON line at every UTF-8 split in the fake server", () => {
    const server = new FakeWhatsAppServer();
    const socket = new Socket();
    socket.write = () => true; // Ignore replies. Emit data directly so TCP cannot merge the chunks.
    try {
      server.accept(socket);
      socket.emit("data", Buffer.from('{"deviceDb":"/fake/line/db","pid":1}\n'));
      const text = "ç漢🐝";
      const frame = Buffer.from(
        JSON.stringify({ v: 1, t: "req", op: "sendText", id: "1", args: { to: OWNER, text } }) + "\n",
      );
      const start = frame.indexOf(text);
      for (let offset = 0; offset <= Buffer.byteLength(text); offset++) {
        socket.emit("data", frame.subarray(0, start + offset));
        socket.emit("data", frame.subarray(start + offset));
        expect(server.sent).toHaveLength(offset + 1);
        expect(server.sent[offset].args.text).toBe(text);
      }
    } finally {
      socket.destroy();
    }
  });

  for (const aligned of [false, true]) {
    it(
      `cuts a result too large for WhatsApp so the completion still arrives as one message with the link (aligned=${aligned})`,
      async () => {
        const requestId = aligned ? "slack-thread:tr-large-aligned" : "slack-thread:tr-large";
        const { child, ownerChat, slackChat, threadTs } = await threadAskedFromWhatsApp(requestId, {
          teamId: "T0WORKSPACE",
        });
        const before = loop!.server.sentTo(ownerChat).length;
        // Shift the two-byte characters by one byte without changing the input size.
        const result = aligned ? "x" + "çã".repeat(16_369) + "çx" : "çã".repeat(16_370);
        expect(new TextEncoder().encode(result).length).toBe(65_480);

        await closeSlackThread(child, result);
        expect((await completionOutcome(requestId)).state).toBe("delivered");
        expect(loop!.server.sentTo(ownerChat).length).toBe(before + 1);
        const text = String(loop!.server.sentTo(ownerChat).at(-1)!.args.text);
        const bytes = new TextEncoder().encode(text).length;
        if (bytes > 64_000) {
          throw new Error(
            `completion of ${bytes} bytes, ${text.length} chars, ${text.split("\uFFFD").length - 1} replacements`,
          );
        }
        expect(bytes).toBe(aligned ? 64_000 : 63_999);
        expect(text).not.toContain("\uFFFD");
        const head = 'Thread "Pesquisa em background" concluída.\n';
        const tail = `\n… (resultado cortado aqui; a íntegra está na thread do Slack)\nLink: slack://channel?team=T0WORKSPACE&id=${slackChat}&thread_ts=${threadTs}`;
        // The 193-byte envelope leaves 63,807 bytes: 15,951 pairs, one ç and optionally the leading x.
        const prefix = (aligned ? "x" : "") + "çã".repeat(15_951) + "ç";
        expect(text).toBe(head + prefix + tail);
      },
      LOOP_TEST_TIMEOUT_MS,
    );
  }

  it(
    "reports a completion WhatsApp holds as held, then withdraws the hold when it arrives late",
    async () => {
      const requestId = "slack-thread:tr-late";
      const { child, ownerChat } = await threadAskedFromWhatsApp(requestId);
      const server = loop!.server;
      const before = server.sentTo(ownerChat).length;
      const delivery = () => readSlackThreadCompletionDelivery(getSlackThreadLifecycle(requestId)!)!;
      // The server has accepted the text, but the consumer cannot record a send until it gets the reply.
      const release = server.holdNextTextReply();
      try {
        await closeSlackThread(child, "Trabalho que chega tarde");
        await server.waitFor(
          "the completion accepted before its reply",
          () => server.sentTo(ownerChat).length > before,
        );
        const { handedOffAt, idempotencyKey } = delivery();
        expect(handedOffAt).toBeNumber();
        expect(getChannelOutboundReceipt(idempotencyKey)?.state).toBe("claimed");
        await reconcileThreadCompletionDeliveries({
          ...lifecycleDefaults(),
          now: () => handedOffAt! + THREAD_COMPLETION_HELD_AFTER_MS,
        });
        expect(delivery().state).toBe("held");
        expect(pendingCompletionTitles()).toContain("conclusão retida");
      } finally {
        release();
      }

      // sentAt survives the transition from sent to persisted to complete. One pass with that evidence must suffice.
      const held = delivery();
      await until(
        "the completion's send receipt",
        () => getChannelOutboundReceipt(held.idempotencyKey)?.sentAt != null,
      );
      await reconcileThreadCompletionDeliveries({ ...lifecycleDefaults(), now: () => held.heldAt! });
      expect(delivery().state).toBe("delivered");
      expect(server.sentTo(ownerChat).length).toBe(before + 1);
      expect(pendingCompletionTitles()).not.toContain("conclusão retida");
      expect(pendingCompletionTitles()).toContain("conclusão entregue");
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  // Last: it restarts the whole loop.
  it(
    "shows one message when WhatsApp accepted the completion but the reply was lost and the loop restarted",
    async () => {
      const requestId = "slack-thread:tr-restart";
      const { child, ownerChat } = await threadAskedFromWhatsApp(requestId);
      const acceptsBefore = loop!.server.sentTo(ownerChat).length;
      const shownBefore = loop!.server.shownIn(ownerChat).length;
      loop!.server.acceptThenCrashNext("sendText");

      await closeSlackThread(child, "Trabalho pronto antes do reinício");
      await until("the accept whose reply is lost", () => loop!.server.sentTo(ownerChat).length > acceptsBefore);
      await loop!.restart();
      await until(
        "the resend after the restart",
        () => loop!.server.sentTo(ownerChat).length > acceptsBefore + 1,
        180_000,
      );
      await sleep(2_000);

      // The host sent it again (it never learned of the first accept) under the same id: the phone keeps one.
      expect(loop!.server.sentTo(ownerChat).length).toBe(acceptsBefore + 2);
      const [first, second] = loop!.server.sentTo(ownerChat).slice(acceptsBefore);
      expect(second!.messageId).toBe(first!.messageId);
      expect(loop!.server.shownIn(ownerChat).length).toBe(shownBefore + 1);
      expect((await completionOutcome(requestId)).state).toBe("delivered");
    },
    LOOP_TEST_TIMEOUT_MS,
  );
});
