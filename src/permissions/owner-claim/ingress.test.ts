import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  APPROVAL_TEST_FAMILY_PHONE,
  APPROVAL_TEST_LEAD_PHONE,
  APPROVAL_TEST_STRANGER_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { findContactsByTag, getAllContacts, setContactStatus } from "../../contacts.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { consumeOwnerClaimAtIngress, type OwnerClaimIngressInput } from "./ingress.js";
import { currentOwnerContactIds, issueOwnerClaimCode } from "./service.js";
import { getOwnerClaimCode } from "./store.js";

let stateDir: string | null = null;
let nowMs = 7_000_000;
const deps = { now: () => nowMs };

function dm(code: string, phone: string, extra: Partial<OwnerClaimIngressInput> = {}): OwnerClaimIngressInput {
  return {
    text: code,
    isDirectMessage: true,
    verifiedHumanSender: true,
    sender: { channel: "whatsapp", senderId: phone },
    ...extra,
  };
}

describe("owner claim at the channel's first point", () => {
  let future: ReturnType<typeof seedApprovalContact>;
  let admin: ReturnType<typeof seedApprovalContact>;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-owner-claim-ingress-");
    nowMs = 7_000_000;
    future = seedApprovalContact({ phone: APPROVAL_TEST_STRANGER_PHONE, name: "Future owner", tags: [] });
    setContactStatus(future.id, "pending");
    admin = seedApprovalContact({ phone: APPROVAL_TEST_FAMILY_PHONE, name: "Admin", tags: ["permission.admin"] });
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("makes the verified sender of a direct message the owner and answers in that chat", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const result = consumeOwnerClaimAtIngress(dm(issued.code, APPROVAL_TEST_STRANGER_PHONE), deps);
    expect(result.handled).toBe(true);
    expect(result.handled && result.result.kind).toBe("claimed");
    expect(result.handled && result.reply).toContain("dona ou o dono");
    expect(currentOwnerContactIds()).toEqual([future.id]);
    expect(getOwnerClaimCode(issued.id)?.status).toBe("consumed");
  });

  it("reads a code that arrives after the channel's own prompt header, and one after a fixed word", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const result = consumeOwnerClaimAtIngress(
      dm(`[WhatsApp acct id:1] Future owner: código ${issued.code}`, APPROVAL_TEST_STRANGER_PHONE),
      deps,
    );
    expect(result.handled && result.result.kind).toBe("claimed");
  });

  it("never reads a group, an echo, an agent identity or a bot: the code stays live", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    for (const refused of [
      dm(issued.code, APPROVAL_TEST_STRANGER_PHONE, { isDirectMessage: false }),
      dm(issued.code, APPROVAL_TEST_STRANGER_PHONE, { verifiedHumanSender: false }),
    ]) {
      expect(consumeOwnerClaimAtIngress(refused, deps)).toEqual({ handled: false });
    }
    expect(getOwnerClaimCode(issued.id)?.status).toBe("active");
    expect(currentOwnerContactIds()).toEqual([]);
  });

  it("leaves a message that is more than a code, or too long, to the normal path and spends no attempt", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(
      consumeOwnerClaimAtIngress(dm(`oi, o código é ${issued.code} ok?`, APPROVAL_TEST_STRANGER_PHONE), deps),
    ).toEqual({
      handled: false,
    });
    expect(
      consumeOwnerClaimAtIngress(dm(`${issued.code}${" x".repeat(300)}`, APPROVAL_TEST_STRANGER_PHONE), deps),
    ).toEqual({
      handled: false,
    });
    expect(getOwnerClaimCode(issued.id)?.status).toBe("active");
  });

  it("does not take a note that merely ends with a code: the person's own words before it make it no claim", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(
      consumeOwnerClaimAtIngress(dm(`Keep this for reference\n${issued.code}`, APPROVAL_TEST_STRANGER_PHONE), deps),
    ).toEqual({ handled: false });
    expect(getOwnerClaimCode(issued.id)?.status).toBe("active");
    expect(currentOwnerContactIds()).toEqual([]);
  });

  it("does nothing while no code is live", () => {
    expect(consumeOwnerClaimAtIngress(dm("ABCD-EFGH-JKMN", APPROVAL_TEST_STRANGER_PHONE), deps)).toEqual({
      handled: false,
    });
  });

  it("answers a wrong code (it counts as an attempt) without becoming owner", () => {
    issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const result = consumeOwnerClaimAtIngress(dm("ABCD-EFGH-JKMN", APPROVAL_TEST_STRANGER_PHONE), deps);
    expect(result.handled).toBe(true);
    expect(result.handled && result.result).toMatchObject({ kind: "refused", reason: "wrong_code" });
    expect(currentOwnerContactIds()).toEqual([]);
  });

  it("a code bound to someone, sent by a stranger with no contact, is refused WITHOUT creating a pending contact", () => {
    const issued = issueOwnerClaimCode({ kind: "contact", contactId: admin.id }, deps);
    const owners = findContactsByTag("permission-owner").length;
    const contactsBefore = getAllContacts().length;
    const result = consumeOwnerClaimAtIngress(dm(issued.code, "5511900001234"), deps);
    expect(result.handled && result.result).toMatchObject({ kind: "refused", reason: "not_your_code" });
    expect(findContactsByTag("permission-owner").length).toBe(owners);
    // The stranger left no contact behind (a pending contact would be one more).
    expect(getAllContacts().length).toBe(contactsBefore);
    expect(currentOwnerContactIds()).toEqual([]);
    // The person the code was meant for still can.
    const rightful = consumeOwnerClaimAtIngress(dm(issued.code, APPROVAL_TEST_FAMILY_PHONE), deps);
    expect(rightful.handled && rightful.result.kind).toBe("claimed");
  });

  it("is a no-op for a sender without a platform id", () => {
    issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(
      consumeOwnerClaimAtIngress(dm("ABCD-EFGH-JKMN", "", { sender: { channel: "whatsapp", senderId: "" } }), deps),
    ).toEqual({ handled: false });
    expect(APPROVAL_TEST_LEAD_PHONE).toBeTruthy();
  });
});
