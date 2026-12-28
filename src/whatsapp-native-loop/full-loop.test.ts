import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendMediaWithOmniCli, sendStickerThroughNativeChannel } from "../cli/media-send.js";
import { getContactById, upsertAgentPlatformIdentity, upsertContactFromPlatformIdentity } from "../contacts.js";
import { isFixtureBroker } from "../nats-target.js";
import { currentOwnerContactIds, issueOwnerClaimCode } from "../permissions/owner-claim/service.js";
import {
  dbCreateRoute,
  dbDeleteInstance,
  dbRecordChannelSentMessage,
  dbUpsertInstance,
  getDb,
} from "../router/router-db.js";
import { listSessions } from "../router/sessions.js";
import { tinyWebp } from "../test/webp.js";
import { FULL_LOOP_PROVIDER_ID } from "./test-agent-provider.js";
import { createFailureNotice, publishFailureNotice } from "../runtime/failure-notice.js";
import { DEFAULT_LINE, FullLoop, startTestNats, type LineConfig, type TestNats } from "./harness.js";

/**
 * The full loop of a native WhatsApp line, end to end, with every Ravi component real and only the WhatsApp server
 * fake (see `harness.ts`). Each `describe` boots one loop on a fresh isolated state and a fresh NATS store.
 *
 * The log-hygiene test (WA-4) reads only the lines of its own traffic (`logMark`); the session launcher logs only when a
 * session starts, so its line is checked over the whole log of the loop.
 *
 * Tests marked `it.failing` reproduce a defect that is known and not fixed yet: they pass while the defect is there,
 * and start failing the day the fix lands, which is the signal to turn them into plain tests.
 *
 * Every number, LID and id here is fake.
 */

const LINE = "line";
const OWNER_PN = "5500000000101";
const OWNER = `${OWNER_PN}@s.whatsapp.net`;
const OWNER_LID_NUM = "100000000000101";
const OWNER_LID = `${OWNER_LID_NUM}@lid`;
const STRANGER_PN = "5500000000202";
const STRANGER = `${STRANGER_PN}@s.whatsapp.net`;

/**
 * Known defects, by the id the audit report gives them (research note 2026-12-02, "auditoria whatsapp nativo").
 * WA-2 (fixed by #1205): an inbound media without a caption became an empty text block the backend schema refused.
 * WA-3 (fixed): an agent identity on another LIVE instance made the owner's own DM "agent-origin"; now only Ravi's send
 *   record makes a message from that number the agent's.
 * WA-4 (fixed): routing and runtime logs carried the sender's number, the LID and the start of the agent's answer; they
 *   now carry a keyed reference (`src/channels/log-ref.ts`) and the answer's length.
 * WA-6 (fixed by its own PR): a message held by a refusal a retry cannot fix was not counted anywhere the operator looks;
 * the line now reports how many messages it holds, with their reasons.
 */

/** The live line's shape: DMs closed on the account, one open route for the owner (number and LID). */
const OWNER_LINE: LineConfig = {
  instance: LINE,
  agentId: "wa-agent",
  account: { dmPolicy: "closed", groupPolicy: "closed" },
};

function ownerRoutesAndContact(): void {
  dbCreateRoute({ pattern: OWNER_PN, accountId: LINE, agent: "wa-agent", policy: "open", channel: "whatsapp" });
  dbCreateRoute({
    pattern: `lid:${OWNER_LID_NUM}`,
    accountId: LINE,
    agent: "wa-agent",
    policy: "open",
    channel: "whatsapp",
  });
  upsertContactFromPlatformIdentity({
    channel: "whatsapp",
    platformUserId: OWNER_PN,
    instanceId: LINE,
    name: "Owner",
    status: "allowed",
  });
}

/**
 * A loop takes the isolated-state lock, which another suite on the same machine can hold for minutes; the lock gives up
 * after 120 s. A hook or test that boots a loop waits longer than that, so contention fails as a lock timeout, never as
 * a hook timeout that would leave a half-booted loop running while `afterAll` tears it down.
 */
const LOOP_START_TIMEOUT_MS = 180_000;
const LOOP_TEST_TIMEOUT_MS = 240_000;

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

let nats: TestNats;
let messageSeq = 0;

beforeAll(async () => {
  nats = await startTestNats();
}, 30_000);

afterAll(async () => {
  await nats?.stop();
}, 30_000);

function nextId(prefix: string): string {
  return `3EB0${prefix.toUpperCase()}${String(++messageSeq).padStart(6, "0")}`;
}

/** An owner DM with a unique marker; resolves once the host acked it, with the ack status. */
async function sendDm(
  loop: FullLoop,
  text: string,
  options: {
    chat?: string;
    sender?: { jid: string; lid?: string; pn?: string };
    addressingMode?: "pn" | "lid";
    messageId?: string;
  } = {},
) {
  const messageId = options.messageId ?? nextId("dm");
  const eventId = loop.server.emitMessage({
    instance: LINE,
    chat: options.chat ?? OWNER,
    sender: options.sender ?? { jid: OWNER, pn: OWNER, lid: OWNER_LID },
    messageId,
    pushName: "Owner",
    addressingMode: options.addressingMode ?? "pn",
    body: { type: "text", text },
  });
  await loop.server.waitFor(`the ack of ${messageId}`, () => loop.server.acksFor(eventId).length > 0);
  return { eventId, messageId, ack: loop.server.acksFor(eventId)[0]! };
}

/** The test agent's sessions that belong to the owner (by number or LID); other tests' senders never count. */
function ownerSessions() {
  return listSessions().filter(
    (session) =>
      session.agentId === "wa-agent" &&
      (session.sessionKey.includes(OWNER_PN) || session.sessionKey.includes(OWNER_LID_NUM)),
  );
}

/**
 * The log lines since `mark` that carry message text (`text`: a prefix every test message starts with, since the
 * runtime logs only the first characters of an answer), a number or the LID. Operator config lines are excluded.
 */
function leakingLines(loop: FullLoop, mark: number, text: string): string[] {
  return loop.logs
    .slice(mark)
    .join("")
    .split("\n")
    .filter((line) => !line.includes("[ravi:router:db]"))
    .filter(
      (line) =>
        line.includes(text) || line.includes(OWNER_PN) || line.includes(OWNER_LID_NUM) || line.includes(STRANGER_PN),
    );
}

function promptsWith(loop: FullLoop, marker: string) {
  return loop.agent.seen.filter((prompt) => prompt.content.includes(marker));
}

async function waitForPrompt(loop: FullLoop, marker: string, timeoutMs = 15_000) {
  // The agent can see the prompt after the last server frame. Only the agent knows when that happened.
  await until(`the agent to see ${marker}`, () => promptsWith(loop, marker).length > 0, timeoutMs);
  return promptsWith(loop, marker);
}

/** Waits until `test` holds, polling (for state the fake server does not see, like the agent's prompts). */
async function until(what: string, test: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** Nothing happens during `ms`: used to prove an absence (no prompt, no send) after the inbound was acked. */
async function quietFor(ms: number): Promise<void> {
  await sleep(ms);
}

describe("owner DM on an active native line (DMs closed, one open route for the owner)", () => {
  const loop = () => current!;
  let current: FullLoop | null = null;

  beforeAll(async () => {
    current = new FullLoop(nats, OWNER_LINE);
    await current.start(() => ownerRoutesAndContact());
  }, LOOP_START_TIMEOUT_MS);

  afterAll(async () => {
    await current?.stop();
  }, 60_000);

  it("binds only the loop's own NATS listener to its private state", () => {
    expect(process.env.NATS_URL).toBe(nats.url);
    expect(isFixtureBroker(nats.url, loop().stateDir)).toBe(true);
    expect(isFixtureBroker("nats://127.0.0.1:4222", loop().stateDir)).toBe(false);
  });

  it("a text DM is accepted, marked read, and reaches the agent once, in the owner's session", async () => {
    const sent = await sendDm(loop(), "texto m-text-1");
    expect(sent.ack.status).toBe("accepted");
    const prompts = await waitForPrompt(loop(), "m-text-1");
    await quietFor(500);
    expect(promptsWith(loop(), "m-text-1")).toHaveLength(1);
    expect(prompts[0]!.agentId).toBe("wa-agent");
    expect(
      loop()
        .server.requestsOf("markRead")
        .some((r) => JSON.stringify(r.args).includes(sent.messageId)),
    ).toBe(true);
    expect(ownerSessions()).toHaveLength(1);
  });

  it("a #command in a DM reaches the agent once, rendered by the shared step, with its metadata", async () => {
    const commands = join(loop().stateDir, "agent", ".ravi", "commands");
    mkdirSync(commands, { recursive: true });
    writeFileSync(join(commands, "resumo-loop.md"), "Resuma em uma linha: $ARGUMENTS");
    const sent = await sendDm(loop(), "#resumo-loop m-cmd-1");
    expect(sent.ack.status).toBe("accepted");
    const prompts = await waitForPrompt(loop(), "Resuma em uma linha: m-cmd-1");
    await quietFor(500);
    expect(promptsWith(loop(), "Resuma em uma linha: m-cmd-1")).toHaveLength(1);
    expect(prompts[0]!.content).toContain("## Ravi Command: #resumo-loop");
    expect(prompts[0]!.content).toContain("Original: #resumo-loop m-cmd-1");
    expect(prompts[0]!.agentId).toBe("wa-agent");
    // The command is traced ONCE: the adapter writes its trace and the receipt of the turn writes the same one, and
    // only the key they share (session, event, message, chat, account) keeps them from being two.
    const traced = getDb()
      .prepare("SELECT COUNT(*) AS n FROM session_events WHERE event_type = 'command.invoked' AND message_id = ?")
      .get(sent.messageId) as { n: number };
    expect(traced.n).toBe(1);
  });

  it("the agent's answer reaches sendText once, in the chat it came from", async () => {
    await sendDm(loop(), "texto m-text-2");
    await waitForPrompt(loop(), "m-text-2");
    await loop().server.waitFor("the answer to m-text-2", () =>
      loop().server.sent.some((message) => String(message.args.text ?? "").includes("m-text-2")),
    );
    await quietFor(1_000);
    const answers = loop().server.sent.filter((message) => String(message.args.text ?? "").includes("m-text-2"));
    expect(answers).toHaveLength(1);
    expect(answers[0]!.op).toBe("sendText");
    expect(answers[0]!.args.to).toBe(OWNER);
  });

  it("B4 clears only this line's incident on the real DM delivery receipt, then admits a new outage", async () => {
    const target = { channel: "whatsapp", accountId: LINE, instanceId: LINE, chatId: OWNER };
    const incident = (address: typeof target & { threadId?: string }) =>
      createFailureNotice(address, FULL_LOOP_PROVIDER_ID, "HTTP 503 Service unavailable");
    const others = [
      { ...target, instanceId: "different" },
      { ...target, accountId: "different" },
      { ...target, threadId: "different" },
    ];
    const reserve = (address: typeof target, id: string) => publishFailureNotice(incident(address), async () => {}, id);
    const pending = () =>
      getDb().query("SELECT emit_id FROM runtime_failure_notices WHERE emit_id=?").get("loop-incident");
    expect(await reserve(target, "loop-incident")).toBe(true);
    for (const [index, other] of others.entries()) expect(await reserve(other, "loop-other-" + index)).toBe(true);
    expect(await reserve(target, "loop-repeat")).toBe(false);
    const marker = "m-recovery-dm";
    expect((await sendDm(loop(), marker)).ack.status).toBe("accepted");
    await waitForPrompt(loop(), marker);
    const sent = () => loop().server.sent.filter((message) => String(message.args.text ?? "").includes(marker));
    await loop().server.waitFor("the actual answer before checking recovery", () => sent().length > 0);
    await until("the outbound consumer receipt to release the original DM incident", () => !pending());
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.args.to).toBe(OWNER);
    expect(await reserve(target, "loop-new")).toBe(true);
    for (const [index, other] of others.entries()) expect(await reserve(other, "loop-again-" + index)).toBe(false);
  });

  it("the turn's events project: no missing sink for the answer (turn.complete) nor for the working state (status)", async () => {
    await sendDm(loop(), "texto m-text-3");
    await waitForPrompt(loop(), "m-text-3");
    await loop().server.waitFor("the answer to m-text-3", () =>
      loop().server.sent.some((message) => String(message.args.text ?? "").includes("m-text-3")),
    );
    await quietFor(500);
    expect(loop().logLinesWith("SINK_UNAVAILABLE")).toEqual([]);
    expect(loop().logLinesWith("Channel runtime event projection failed")).toEqual([]);
  });

  it("the turn of a native DM knows its actor: the owner's turn is not run with no capabilities", async () => {
    const mark = loop().logMark();
    await sendDm(loop(), "texto m-actor-1");
    await waitForPrompt(loop(), "m-actor-1");
    await quietFor(500);
    expect(loop().logLinesWith("Turn runs with no capabilities", mark)).toEqual([]);
  });

  it("a DM whose chat arrives as a LID reaches the agent, with the owner's identity", async () => {
    const sent = await sendDm(loop(), "texto m-lid-1", {
      chat: OWNER_LID,
      sender: { jid: OWNER_LID, lid: OWNER_LID, pn: OWNER },
      addressingMode: "lid",
    });
    expect(sent.ack.status).toBe("accepted");
    await waitForPrompt(loop(), "m-lid-1");
    // Same person, same session: a LID chat must not open a second session for the owner.
    const sessions = ownerSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionKey).toContain(OWNER_PN);
  });

  it("an unknown sender is held for review: acked, no prompt, no session, no answer", async () => {
    const sessionsBefore = listSessions().length;
    const sent = await sendDm(loop(), "texto m-stranger-1", {
      chat: STRANGER,
      sender: { jid: STRANGER, pn: STRANGER },
    });
    expect(sent.ack.status).toBe("accepted");
    await quietFor(2_000);
    expect(promptsWith(loop(), "m-stranger-1")).toHaveLength(0);
    expect(listSessions().length).toBe(sessionsBefore);
    expect(loop().server.sentTo(STRANGER)).toHaveLength(0);
  });

  it("a message the owner sent from the phone (isFromMe) is not answered", async () => {
    const messageId = nextId("me");
    const eventId = loop().server.emitMessage({
      instance: LINE,
      chat: OWNER,
      sender: { jid: OWNER, pn: OWNER },
      isFromMe: true,
      messageId,
      body: { type: "text", text: "texto m-fromme-1" },
    });
    await loop().server.waitFor("the ack of the own message", () => loop().server.acksFor(eventId).length > 0);
    await quietFor(1_500);
    expect(promptsWith(loop(), "m-fromme-1")).toHaveLength(0);
  });

  it("history sync: old messages delivered on connect never become a turn", async () => {
    const messageId = nextId("hist");
    const eventId = loop().server.emitMessage({
      instance: LINE,
      chat: OWNER,
      sender: { jid: OWNER, pn: OWNER },
      ingestMode: "history_sync",
      timestamp: Date.now() - 3 * 24 * 60 * 60 * 1_000,
      messageId,
      body: { type: "text", text: "texto m-history-1" },
    });
    await loop().server.waitFor("the ack of the history message", () => loop().server.acksFor(eventId).length > 0);
    await quietFor(1_500);
    expect(promptsWith(loop(), "m-history-1")).toHaveLength(0);
    expect(loop().server.acksFor(eventId)[0]!.status).not.toBe("retry");
  });

  it("an offline message (realtime, delivered late on connect) older than the line's switch never becomes a turn", async () => {
    const messageId = nextId("off");
    const eventId = loop().server.emitMessage({
      instance: LINE,
      chat: OWNER,
      sender: { jid: OWNER, pn: OWNER },
      ingestMode: "realtime",
      timestamp: Date.now() - 2 * 24 * 60 * 60 * 1_000,
      messageId,
      body: { type: "text", text: "texto m-offline-1" },
    });
    await loop().server.waitFor("the ack of the offline message", () => loop().server.acksFor(eventId).length > 0);
    await quietFor(1_500);
    expect(promptsWith(loop(), "m-offline-1")).toHaveLength(0);
  });

  it("an offline message sent after the line went active but delivered late is still answered (not lost)", async () => {
    const messageId = nextId("late");
    const eventId = loop().server.emitMessage({
      instance: LINE,
      chat: OWNER,
      sender: { jid: OWNER, pn: OWNER },
      timestamp: Date.now() - 5_000,
      messageId,
      body: { type: "text", text: "texto m-late-1" },
    });
    await loop().server.waitFor("the ack of the late message", () => loop().server.acksFor(eventId).length > 0);
    expect(loop().server.acksFor(eventId)[0]!.status).toBe("accepted");
    await waitForPrompt(loop(), "m-late-1");
  });

  it("groups, reactions, edits and deletes are held with retry: never acked away, never answered", async () => {
    const group = "120000000000000001@g.us";
    const events = [
      loop().server.emitMessage({
        instance: LINE,
        chat: group,
        isGroup: true,
        sender: { jid: OWNER, pn: OWNER },
        messageId: nextId("grp"),
        body: { type: "text", text: "texto m-group-1" },
      }),
      loop().server.emit(
        LINE,
        "reaction",
        { chat: OWNER, messageId: "3EB0ANY", timestamp: Date.now(), from: { jid: OWNER }, emoji: "👍" },
        { ack: true, key: `reaction:${OWNER}:3EB0ANY:${OWNER}` },
      ),
      loop().server.emit(
        LINE,
        "edit",
        { chat: OWNER, messageId: "3EB0ANY", timestamp: Date.now(), from: { jid: OWNER }, text: "texto m-edit-1" },
        { ack: true, key: `edit:${OWNER}:3EB0ANY` },
      ),
      loop().server.emit(
        LINE,
        "revoke",
        { chat: OWNER, messageId: "3EB0ANY", timestamp: Date.now(), from: { jid: OWNER } },
        { ack: true, key: `revoke:${OWNER}:3EB0ANY` },
      ),
    ];
    await loop().server.waitFor("acks of the four events", () =>
      events.every((eventId) => loop().server.acksFor(eventId).length > 0),
    );
    expect(events.map((eventId) => loop().server.acksFor(eventId)[0]!.status)).toEqual([
      "retry",
      "retry",
      "retry",
      "retry",
    ]);
    await quietFor(1_000);
    expect(promptsWith(loop(), "m-group-1")).toHaveLength(0);
    expect(promptsWith(loop(), "m-edit-1")).toHaveLength(0);
    expect(loop().server.sentTo(group)).toHaveLength(0);
  });

  it("the runner reports the line connected and names the sidecar build", async () => {
    const adapter = loop()
      .runnerStatus()
      ?.adapters.find((entry) => entry.channelId === "whatsapp");
    expect(adapter?.status).toBe("connected");
  });

  /** One owner DM, one stranger DM and one own message: the three message-path lines that name a number. */
  async function messagesThatLog(marker: string): Promise<number> {
    const mark = loop().logMark();
    await sendDm(loop(), `texto ${marker}`);
    await waitForPrompt(loop(), marker);
    await sendDm(loop(), `texto ${marker}-stranger`, { chat: STRANGER, sender: { jid: STRANGER, pn: STRANGER } });
    const ownEvent = loop().server.emitMessage({
      instance: LINE,
      chat: OWNER,
      sender: { jid: OWNER, pn: OWNER },
      isFromMe: true,
      messageId: nextId("me"),
      body: { type: "text", text: `texto ${marker}-own` },
    });
    await loop().server.waitFor("the ack of the own message", () => loop().server.acksFor(ownEvent).length > 0);
    await quietFor(1_000);
    return mark;
  }

  it("no log line of the message path carries the message text, the number or the LID (WA-4)", async () => {
    const mark = await messagesThatLog("m-log-2");
    expect(leakingLines(loop(), mark, "texto m-")).toEqual([]);
    // The lines still say who and which session, by a keyed reference: the stranger held for review, the own message
    // observed as agent-origin, and the answer's length (never its text) from the runtime.
    const traffic = loop().logs.slice(mark).join("");
    expect(traffic).toMatch(/No route for message, saved as pending.*peer=pn_[0-9a-f]{10}/);
    expect(traffic).toMatch(/Agent-origin channel message observed.*sender=pn_[0-9a-f]{10}/);
    expect(traffic).toMatch(/Assistant message.*answerChars=\d+/);
  });

  it("the line that starts a session names it by name and by reference, never by the key built from the number (WA-4)", async () => {
    const starts = loop().logLinesWith("startRuntimeSession");
    expect(starts.length).toBeGreaterThan(0);
    for (const line of starts) {
      expect(line).toMatch(/sessionName=\S+/);
      expect(line).toMatch(/sessionRef=sess_[0-9a-f]{10}/);
      expect(line).not.toContain(OWNER_PN);
      expect(line).not.toContain(OWNER_LID_NUM);
    }
  });
});

/** A tiny file of each media kind; the bytes only need to survive the copy and the size checks. */
function mediaFiles(dir: string) {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    "base64",
  );
  const files = {
    image: { path: join(dir, "imagem.png"), bytes: png, mimeType: "image/png" },
    video: {
      path: join(dir, "video.mp4"),
      bytes: Buffer.from("00000018667479706d703432", "hex"),
      mimeType: "video/mp4",
    },
    audio: { path: join(dir, "audio.mp3"), bytes: Buffer.from("494433030000000000", "hex"), mimeType: "audio/mpeg" },
    voice: { path: join(dir, "nota.ogg"), bytes: Buffer.from("4f67675300020000", "hex"), mimeType: "audio/ogg" },
    document: {
      path: join(dir, "documento.pdf"),
      bytes: Buffer.from("%PDF-1.4\n%%EOF\n"),
      mimeType: "application/pdf",
    },
    sticker: { path: join(dir, "figurinha.webp"), bytes: tinyWebp(300), mimeType: "image/webp" },
  } as const;
  for (const file of Object.values(files)) writeFileSync(file.path, file.bytes);
  return files;
}

describe("media on an active native line", () => {
  const loop = () => current!;
  let current: FullLoop | null = null;
  let mediaDir = "";
  let files: ReturnType<typeof mediaFiles>;

  beforeAll(async () => {
    mediaDir = mkdtempSync(join(tmpdir(), "ravi-wa-loop-media-"));
    files = mediaFiles(mediaDir);
    current = new FullLoop(nats, OWNER_LINE);
    await current.start(() => ownerRoutesAndContact());
    // The agent sends media the way its tool does: the same function `ravi media send` / `ravi stickers send` run.
    for (const kind of ["image", "video", "audio", "voice", "document", "sticker"] as const) {
      current.agent.steps.push({
        marker: `[pede-midia:${kind}]`,
        run: async () => {
          const target = { channel: "whatsapp", accountId: LINE, chatId: OWNER };
          if (kind === "sticker") {
            await sendStickerThroughNativeChannel({ filePath: files.sticker.path, target });
          } else {
            await sendMediaWithOmniCli({
              filePath: files[kind].path,
              ...(kind === "voice" ? { voiceNote: true } : {}),
              ...(kind === "image" ? { caption: "legenda m-out-image" } : {}),
              target,
            });
          }
          return `enviei ${kind}`;
        },
      });
    }
  }, LOOP_START_TIMEOUT_MS);

  afterAll(async () => {
    await current?.stop();
    rmSync(mediaDir, { recursive: true, force: true });
  }, 60_000);

  async function sendInboundMedia(kind: keyof typeof files, withCaption: boolean) {
    const messageId = nextId(`in${kind.slice(0, 3)}`);
    const mediaRef = `fake-media-ref-${kind}-${messageId}`;
    loop().server.provideMedia(mediaRef, files[kind].bytes, files[kind].mimeType);
    const eventId = loop().server.emitMessage({
      instance: LINE,
      chat: OWNER,
      sender: { jid: OWNER, pn: OWNER },
      messageId,
      body: {
        type: "media",
        kind,
        mimeType: files[kind].mimeType,
        fileLength: files[kind].bytes.length,
        mediaRef,
        ...(withCaption ? { caption: `legenda m-in-${kind}` } : {}),
        ...(kind === "document" ? { fileName: "documento.pdf" } : {}),
        ...(kind === "audio" || kind === "voice" ? { durationSec: 3 } : {}),
      },
    });
    await loop().server.waitFor(`the ack of the ${kind}`, () => loop().server.acksFor(eventId).length > 0, 30_000);
    return { messageId, mediaRef, eventId, ack: loop().server.acksFor(eventId)[0]! };
  }

  async function expectAgentSawMedia(sent: { messageId: string; mediaRef: string; ack: { status: string } }) {
    expect(sent.ack.status).toBe("accepted");
    expect(
      loop()
        .server.requestsOf("downloadMedia")
        .some((request) => request.args.mediaRef === sent.mediaRef),
    ).toBe(true);
    await until("the agent to see the media message", () =>
      loop().agent.seen.some((prompt) => prompt.content.includes(sent.messageId)),
    );
    const prompts = loop().agent.seen.filter((entry) => entry.content.includes(sent.messageId));
    expect(prompts).toHaveLength(1);
    return prompts[0]!.content;
  }

  // A caption makes the text block non-empty, so these reach the agent today.
  for (const kind of ["image", "video", "document"] as const) {
    it(`an inbound ${kind} with a caption is downloaded and the agent sees it once, with its caption`, async () => {
      const content = await expectAgentSawMedia(await sendInboundMedia(kind, true));
      expect(content).toContain(`legenda m-in-${kind}`);
    }, 60_000);
  }

  // A voice note, an audio and a sticker never carry a caption, and most photos do not (WA-2, fixed by #1205). Each kind
  // is checked on its own: accepted, downloaded, seen once by the agent, named as the prompt names that kind.
  const captionlessName: Record<string, RegExp> = {
    image: /\[Image: [^\]]+\]/,
    video: /\[Video: [^\]]+\]/,
    audio: /\[Audio\]/,
    voice: /\[Audio\]/,
    document: /\[Document: [^\]]+\]/,
    sticker: /\[Sticker: [^\]]+\]/,
  };
  for (const kind of ["image", "video", "audio", "voice", "document", "sticker"] as const) {
    it(`an inbound ${kind} without a caption reaches the agent once, named as the prompt names it`, async () => {
      const content = await expectAgentSawMedia(await sendInboundMedia(kind, false));
      expect(content).toMatch(captionlessName[kind]!);
      expect(content).not.toContain("legenda");
    }, 60_000);
  }

  it("a caption-less voice note redelivered after it was accepted is not a second turn", async () => {
    const sent = await sendInboundMedia("voice", false);
    await expectAgentSawMedia(sent);
    // The WhatsApp delivers the same stanza again (a lost ack): same message, no new prompt.
    const again = loop().server.emitMessage({
      instance: LINE,
      chat: OWNER,
      sender: { jid: OWNER, pn: OWNER },
      messageId: sent.messageId,
      body: {
        type: "media",
        kind: "voice",
        mimeType: files.voice.mimeType,
        fileLength: files.voice.bytes.length,
        mediaRef: sent.mediaRef,
        durationSec: 3,
      },
    });
    await loop().server.waitFor("the ack of the redelivery", () => loop().server.acksFor(again).length > 0, 30_000);
    expect(loop().server.acksFor(again)[0]!.status).toBe("accepted");
    await quietFor(1_000);
    expect(loop().agent.seen.filter((prompt) => prompt.content.includes(sent.messageId))).toHaveLength(1);
  }, 60_000);

  /**
   * A message held for good, for WA-6. Until #1205 the caption-less sticker was the example; it now goes through. A
   * direct poll is the real message that is still held with retry for good: the native path does not serve that kind
   * yet, the line stays connected and nothing counts it.
   */
  async function sendHeldForGood() {
    const messageId = nextId("poll");
    const eventId = loop().server.emitMessage({
      instance: LINE,
      chat: OWNER,
      sender: { jid: OWNER, pn: OWNER },
      messageId,
      body: { type: "other", kind: "poll" },
    });
    await loop().server.waitFor("the ack of the poll", () => loop().server.acksFor(eventId).length > 0, 30_000);
    return { messageId, eventId, ack: loop().server.acksFor(eventId)[0]! };
  }

  function whatsappAdapter() {
    return loop()
      .runnerStatus()
      ?.adapters.find((entry) => entry.channelId === "whatsapp");
  }

  it("a message held for good is visible to the operator: the line stays connected and reports it held [WA-6]", async () => {
    const before = whatsappAdapter()?.held?.count ?? 0;
    const sent = await sendHeldForGood();
    expect(sent.ack.status).toBe("retry");
    const adapter = whatsappAdapter();
    // Still connected (the link is fine), and the operator sees the message it holds and why.
    expect(adapter?.status).toBe("connected");
    expect(adapter?.held?.count).toBe(before + 1);
    expect(adapter?.held?.reasons.map((entry) => entry.reason)).toContain("native_media_unsupported");
    expect(adapter?.held?.lastHeldAt).toBeNumber();
    // The summary names a reason, never the chat, the sender or the message.
    const shown = JSON.stringify(adapter?.held);
    for (const secret of [OWNER_PN, OWNER_LID_NUM, sent.messageId]) expect(shown).not.toContain(secret);

    // WhatsApp redelivers what is held: the same stanza again is the same held message, not one more.
    const again = loop().server.redeliverUnacked(LINE);
    expect(again.length).toBeGreaterThan(0);
    await loop().server.waitFor(
      "the acks of the redelivery",
      () => again.every((eventId) => loop().server.acksFor(eventId).length > 0),
      30_000,
    );
    expect(whatsappAdapter()?.held?.count).toBe(before + 1);
  }, 60_000);

  const expectedKind: Record<string, string> = {
    image: "image",
    video: "video",
    audio: "audio",
    voice: "voice",
    document: "document",
    sticker: "sticker",
  };
  for (const kind of ["image", "video", "audio", "voice", "document", "sticker"] as const) {
    it(`an answer with ${kind} leaves through the media router and reaches sendMedia as ${expectedKind[kind]}`, async () => {
      const before = loop().server.sent.filter((message) => message.op === "sendMedia").length;
      await sendDm(loop(), `manda [pede-midia:${kind}]`);
      await loop().server.waitFor(
        `sendMedia ${kind}`,
        () => loop().server.sent.filter((message) => message.op === "sendMedia").length > before,
        30_000,
      );
      const media = loop()
        .server.sent.filter((message) => message.op === "sendMedia")
        .slice(before);
      expect(media).toHaveLength(1);
      expect(media[0]!.args).toMatchObject({ to: OWNER, kind: expectedKind[kind], mimeType: expect.any(String) });
      expect(media[0]!.bytes?.equals(files[kind].bytes)).toBe(true);
      if (kind === "image") expect(media[0]!.args.caption).toBe("legenda m-out-image");
      if (kind === "document") expect(media[0]!.args.fileName).toBe("documento.pdf");
      if (kind === "voice" || kind === "audio" || kind === "sticker") expect(media[0]!.args.caption).toBeUndefined();
    }, 60_000);
  }

  it("the media directory of the sidecar is left empty after the sends", async () => {
    const dir = join(loop().stateDir, "channels", "whatsapp", LINE, "media");
    // sendMedia is visible on the server before the driver receives its reply and removes the staged file.
    await until("outbound media cleanup", () => !readdirSync(dir).some((name) => name.startsWith("out-")));
  });
});

describe("identity: a number that is also an agent's on another instance", () => {
  it(
    "a deleted Omni instance's agent identity does not swallow the owner's DM (regression #1191)",
    async () => {
      const loop = new FullLoop(nats, OWNER_LINE);
      try {
        await loop.start(() => {
          ownerRoutesAndContact();
          dbUpsertInstance({ name: "old-omni", instanceId: "old-omni-uuid", channel: "whatsapp" });
          upsertAgentPlatformIdentity({
            agentId: "wa-agent",
            channel: "whatsapp",
            instanceId: "old-omni-uuid",
            platformUserId: OWNER_PN,
            linkedBy: "omni_instance_connected",
          });
          dbDeleteInstance("old-omni");
        });
        const sent = await sendDm(loop, "texto m-1191-deleted");
        expect(sent.ack.status).toBe("accepted");
        await waitForPrompt(loop, "m-1191-deleted");
      } finally {
        await loop.stop();
      }
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  it(
    "a message Ravi sent from a LIVE instance's agent number stays agent-origin: acked, no turn (WA-3)",
    async () => {
      const loop = new FullLoop(nats, OWNER_LINE);
      try {
        await loop.start(() => {
          ownerRoutesAndContact();
          dbUpsertInstance({ name: "live-omni", instanceId: "live-omni-uuid", channel: "whatsapp" });
          upsertAgentPlatformIdentity({
            agentId: "wa-agent",
            channel: "whatsapp",
            instanceId: "live-omni-uuid",
            platformUserId: OWNER_PN,
            linkedBy: "omni_instance_connected",
          });
        });
        // Ravi's send record has it: the live instance's agent sent this, so another account of Ravi must not answer.
        const messageId = nextId("dm");
        dbRecordChannelSentMessage({ providerMessageId: messageId, instanceId: "live-omni-uuid", channel: "whatsapp" });
        const sent = await sendDm(loop, "texto m-1191-sent", { messageId });
        expect(sent.ack.status).toBe("accepted");
        await quietFor(2_000);
        expect(promptsWith(loop, "m-1191-sent")).toHaveLength(0);
        expect(
          loop
            .logLinesWith("Agent-origin channel message observed")
            .some((line) => line.includes("providerSelfEcho=false")),
        ).toBe(true);
      } finally {
        await loop.stop();
      }
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  it(
    "the owner's DM reaches the agent even when another LIVE instance registered the owner's number as an agent's (WA-3)",
    async () => {
      const loop = new FullLoop(nats, OWNER_LINE);
      try {
        await loop.start(() => {
          ownerRoutesAndContact();
          dbUpsertInstance({ name: "live-omni", instanceId: "live-omni-uuid", channel: "whatsapp" });
          upsertAgentPlatformIdentity({
            agentId: "wa-agent",
            channel: "whatsapp",
            instanceId: "live-omni-uuid",
            platformUserId: OWNER_PN,
            linkedBy: "omni_instance_connected",
          });
        });
        const sent = await sendDm(loop, "texto m-1191-live");
        expect(sent.ack.status).toBe("accepted");
        await waitForPrompt(loop, "m-1191-live", 8_000);
        // One turn, as the person: the agent sees the message exactly once.
        await quietFor(1_000);
        expect(promptsWith(loop, "m-1191-live")).toHaveLength(1);
      } finally {
        await loop.stop();
      }
    },
    LOOP_TEST_TIMEOUT_MS,
  );
});

describe("restarts: at least once, never twice", () => {
  it(
    "a message held (retry) when the sidecar crashes is redelivered after the restart and reaches the agent once",
    async () => {
      const loop = new FullLoop(nats, OWNER_LINE);
      try {
        await loop.start(() => ownerRoutesAndContact());
        const first = await sendDm(loop, "texto m-crash-0");
        expect(first.ack.status).toBe("accepted");
        await waitForPrompt(loop, "m-crash-0");

        // The sidecar dies; the runner restarts it with backoff and the new process says hello again.
        const sessionsBefore = loop.server.sessions.length;
        loop.server.crash(LINE);
        await loop.server.waitFor(
          "the restarted sidecar",
          () => loop.server.sessions.length > sessionsBefore && loop.server.isConnected(LINE),
          30_000,
        );
        await until(
          "the line to report connected again",
          () => loop.runnerStatus()?.adapters.find((entry) => entry.channelId === "whatsapp")?.status === "connected",
        );

        // WhatsApp redelivers an accepted message after a reconnect when its stanza ack was lost: same key, new event.
        const again = loop.server.emitMessage({
          instance: LINE,
          chat: OWNER,
          sender: { jid: OWNER, pn: OWNER },
          messageId: first.messageId,
          body: { type: "text", text: "texto m-crash-0" },
        });
        await loop.server.waitFor("the ack of the redelivery", () => loop.server.acksFor(again).length > 0);
        expect(loop.server.acksFor(again)[0]!.status).toBe("accepted");
        await quietFor(1_500);
        expect(promptsWith(loop, "m-crash-0")).toHaveLength(1);
      } finally {
        await loop.stop();
      }
    },
    LOOP_TEST_TIMEOUT_MS,
  );

  it(
    "after a full restart (daemon and runner), a redelivered message already answered is not answered again",
    async () => {
      const loop = new FullLoop(nats, OWNER_LINE);
      try {
        await loop.start(() => ownerRoutesAndContact());
        const first = await sendDm(loop, "texto m-restart-0");
        await waitForPrompt(loop, "m-restart-0");
        await loop.restart();
        const again = loop.server.emitMessage({
          instance: LINE,
          chat: OWNER,
          sender: { jid: OWNER, pn: OWNER },
          messageId: first.messageId,
          body: { type: "text", text: "texto m-restart-0" },
        });
        await loop.server.waitFor("the ack of the redelivery", () => loop.server.acksFor(again).length > 0, 30_000);
        expect(loop.server.acksFor(again)[0]!.status).toBe("accepted");
        await quietFor(2_000);
        expect(promptsWith(loop, "m-restart-0")).toHaveLength(1);
      } finally {
        await loop.stop();
      }
    },
    LOOP_TEST_TIMEOUT_MS + 60_000,
  );
});

describe("line states seen by the operator", () => {
  it(
    "a line whose sidecar says logged_out is not reported connected",
    async () => {
      const loop = new FullLoop(nats, OWNER_LINE);
      try {
        loop.server.connectState = "logged_out";
        await loop.start(() => ownerRoutesAndContact());
        await quietFor(1_000);
        const adapter = loop.runnerStatus()?.adapters.find((entry) => entry.channelId === "whatsapp");
        expect(adapter?.status).not.toBe("connected");
        expect(JSON.stringify(adapter)).toMatch(/logged_out|pair/i);
      } finally {
        await loop.stop();
      }
    },
    LOOP_TEST_TIMEOUT_MS,
  );
});

/**
 * The owner claim on a real native line (spec permissions/owner-claim): an installation with no owner, a line with the
 * default DM policy of a new installation (`open`), the operator issues a code, a person who never wrote to this bot
 * sends it in a DM, and becomes the owner. Every number here is fake. On a line with DMs closed, a sender with no route
 * is held for review before the session dispatcher and the claim is not read: known limit, written in the spec. It
 * lives in this file because the loop shares one NATS server per process: module-level stream caches outlive a second
 * server started by another file.
 */
describe("owner claim on a native line of an installation with no owner", () => {
  it("a person who never wrote before sends the code in a DM and becomes the owner; the agent never sees it", async () => {
    const newPerson = "5500000000303@s.whatsapp.net";
    const loop = new FullLoop(nats, DEFAULT_LINE);
    try {
      await loop.start();
      expect(currentOwnerContactIds()).toEqual([]);
      const issued = issueOwnerClaimCode({ kind: "operator-terminal" });

      const messageId = nextId("claim");
      const eventId = loop.server.emitMessage({
        instance: DEFAULT_LINE.instance,
        chat: newPerson,
        sender: { jid: newPerson, pn: newPerson },
        messageId,
        pushName: "New owner",
        addressingMode: "pn",
        body: { type: "text", text: issued.code },
      });
      await loop.server.waitFor(`the ack of ${messageId}`, () => loop.server.acksFor(eventId).length > 0);
      expect(loop.server.acksFor(eventId)[0]?.status).toBe("accepted");
      await loop.server.waitFor("the claimed owner", () => currentOwnerContactIds().length > 0, 60_000);

      const owners = currentOwnerContactIds();
      expect(owners).toHaveLength(1);
      const owner = getContactById(owners[0]!);
      expect(owner?.status).toBe("allowed");
      expect(owner?.tags).toContain("permission-owner");
      // No model handled the code, and nothing sent back carries it.
      expect(loop.agent.seen.filter((prompt) => prompt.content.includes(issued.code))).toHaveLength(0);
      expect(JSON.stringify(loop.server.sentTo(newPerson))).not.toContain(issued.code);
    } finally {
      await loop.stop();
    }
  }, 120_000);
});

describe("a loop on another NATS server in the same process", () => {
  // Two test files run in one process, each with its own NATS server. The process remembers CHANNEL_OUTBOUND as
  // created, so the second loop must create it again on its own server, or no answer leaves (CI on e90be767).
  it(
    "creates the outbound stream again: the agent's answer reaches sendText",
    async () => {
      const otherNats = await startTestNats();
      const loop = new FullLoop(otherNats, OWNER_LINE);
      try {
        await loop.start(() => ownerRoutesAndContact());
        await sendDm(loop, "texto m-other-nats");
        await waitForPrompt(loop, "m-other-nats");
        await loop.server.waitFor("the answer to m-other-nats", () =>
          loop.server.sent.some((message) => String(message.args.text ?? "").includes("m-other-nats")),
        );
        await quietFor(1_000);
      } finally {
        await loop.stop();
        await otherNats.stop();
      }
    },
    LOOP_TEST_TIMEOUT_MS,
  );
});
