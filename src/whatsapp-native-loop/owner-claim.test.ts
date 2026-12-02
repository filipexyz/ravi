import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { getContactById } from "../contacts.js";
import { currentOwnerContactIds, issueOwnerClaimCode } from "../permissions/owner-claim/service.js";
import { DEFAULT_LINE, FullLoop, startTestNats, type TestNats } from "./harness.js";

/**
 * The owner claim on a real native line (spec permissions/owner-claim): an installation with no owner, a line
 * with the default DM policy of a new installation (`open`), the operator issues a code, a person who never wrote
 * to this bot sends it in a DM, and becomes the owner. Every Ravi component is real; only the WhatsApp server is
 * fake. Every number here is fake. On a line with DMs closed, a sender with no route is held for review before the
 * session dispatcher and the claim is not read: known limit, written in the spec.
 */

const NEW_PN = "5500000000303";
const NEW_PERSON = `${NEW_PN}@s.whatsapp.net`;

let nats: TestNats;
let loop: FullLoop;
let seq = 0;

beforeAll(async () => {
  nats = await startTestNats();
  loop = new FullLoop(nats, DEFAULT_LINE);
  await loop.start();
}, 120_000);

afterAll(async () => {
  await loop?.stop();
  await nats?.stop();
}, 60_000);

async function dm(text: string) {
  const messageId = `3EB0CLAIM${String(++seq).padStart(6, "0")}`;
  const eventId = loop.server.emitMessage({
    instance: DEFAULT_LINE.instance,
    chat: NEW_PERSON,
    sender: { jid: NEW_PERSON, pn: NEW_PERSON },
    messageId,
    pushName: "New owner",
    addressingMode: "pn",
    body: { type: "text", text },
  });
  await loop.server.waitFor(`the ack of ${messageId}`, () => loop.server.acksFor(eventId).length > 0);
  return loop.server.acksFor(eventId)[0]!;
}

describe("owner claim on a native line of an installation with no owner", () => {
  it("a person who never wrote before sends the code in a DM and becomes the owner; the agent never sees it", async () => {
    expect(currentOwnerContactIds()).toEqual([]);
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" });

    const ack = await dm(issued.code);
    expect(ack.status).toBe("accepted");
    const deadline = Date.now() + 30_000;
    while (currentOwnerContactIds().length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    const owners = currentOwnerContactIds();
    expect(owners).toHaveLength(1);
    const owner = getContactById(owners[0]!);
    expect(owner?.status).toBe("allowed");
    expect(owner?.tags).toContain("permission-owner");
    // No model handled the code.
    expect(loop.agent.seen.filter((prompt) => prompt.content.includes(issued.code))).toHaveLength(0);
    expect(JSON.stringify(loop.server.sentTo(NEW_PERSON))).not.toContain(issued.code);
  }, 90_000);
});
