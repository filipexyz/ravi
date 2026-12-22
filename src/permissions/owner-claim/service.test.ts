import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  APPROVAL_TEST_FAMILY_PHONE,
  APPROVAL_TEST_LEAD_PHONE,
  APPROVAL_TEST_STRANGER_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { addContactTag, getContactById, setContactStatus } from "../../contacts.js";
import { dbGetSetting, dbSetSetting, getDb } from "../../router/router-db.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { interceptOwnerClaimPrompt } from "../../runtime/owner-claim-intake.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
// Registers who counts as the owner for a contact status write: the blocked-contact test blocks as the local operator.
import "../source/owner-check.js";
import { NO_OWNER_SINCE_SETTING } from "../source/no-owner.js";
import { extractOwnerClaimCode, normalizeOwnerClaimCode } from "./code.js";
import {
  OWNER_CLAIM_MAX_FAILED_ATTEMPTS,
  OWNER_CLAIM_MAX_TOTAL_FAILED_ATTEMPTS,
  OWNER_CLAIM_TTL_MS,
  OwnerClaimError,
  currentOwnerContactIds,
  issueOwnerClaimCode,
  redeemOwnerClaimCode,
} from "./service.js";
import { consumeOwnerClaimCode, getOwnerClaimCode } from "./store.js";

let stateDir: string | null = null;
let nowMs = 5_000_000;
const deps = { now: () => nowMs };

function whatsapp(phone: string) {
  return { channel: "whatsapp", senderId: phone };
}

/** A direct message as a channel adapter publishes it: context + source, no turn origin. */
function directPrompt(text: string, phone: string, extra: Partial<RuntimeLaunchPrompt> = {}): RuntimeLaunchPrompt {
  return {
    prompt: text,
    source: { channel: "whatsapp", accountId: "acct", chatId: `${phone}@s.whatsapp.net` },
    context: {
      channelId: "whatsapp",
      channelName: "WhatsApp",
      accountId: "acct",
      chatId: `${phone}@s.whatsapp.net`,
      messageId: "m1",
      senderId: phone,
      isGroup: false,
      timestamp: nowMs,
    },
    ...extra,
  } as RuntimeLaunchPrompt;
}

function wrongCode(code: string): string {
  const flipped = code[0] === "2" ? "3" : "2";
  return `${flipped}${code.slice(1)}`;
}

describe("owner claim (core, no channel)", () => {
  let pending: ReturnType<typeof seedApprovalContact>;
  let other: ReturnType<typeof seedApprovalContact>;
  let admin: ReturnType<typeof seedApprovalContact>;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-owner-claim-");
    nowMs = 5_000_000;
    pending = seedApprovalContact({ phone: APPROVAL_TEST_STRANGER_PHONE, name: "Future owner", tags: [] });
    setContactStatus(pending.id, "pending");
    other = seedApprovalContact({ phone: APPROVAL_TEST_LEAD_PHONE, name: "Someone else", tags: [] });
    admin = seedApprovalContact({ phone: APPROVAL_TEST_FAMILY_PHONE, name: "Admin", tags: ["permission.admin"] });
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("does nothing while no code is live: a code-shaped message is not a claim", () => {
    expect(
      redeemOwnerClaimCode({ code: "ABCD-EFGH-JKMN", sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps),
    ).toEqual({ kind: "not_a_claim" });
    expect(currentOwnerContactIds()).toEqual([]);
  });

  it("makes the verified sender of the terminal code the owner, approved and tagged, once", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(issued.boundContactId).toBeNull();
    const result = redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps);
    expect(result).toEqual({ kind: "claimed", contactId: pending.id, codeId: issued.id });
    const contact = getContactById(pending.id);
    expect(contact?.status).toBe("allowed");
    expect(contact?.tags).toContain("permission-owner");
    expect(currentOwnerContactIds()).toEqual([pending.id]);
    // Single use: the code is spent, and a second send is no claim at all.
    expect(getOwnerClaimCode(issued.id)?.status).toBe("consumed");
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_LEAD_PHONE) }, deps)).toEqual({
      kind: "not_a_claim",
    });
    expect(getContactById(other.id)?.tags ?? []).not.toContain("permission-owner");
  });

  it("stores only the hash: the code is in no column", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const row = getDb().prepare("SELECT * FROM owner_claim_codes WHERE id = ?").get(issued.id) as Record<
      string,
      unknown
    >;
    const normalized = normalizeOwnerClaimCode(issued.code) as string;
    for (const value of Object.values(row)) {
      expect(String(value)).not.toContain(normalized);
      expect(String(value)).not.toContain(issued.code);
    }
  });

  it("issues no code and accepts no claim once there is an owner", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    // An owner tagged by other means after the code was issued still wins.
    addContactTag(admin.id, "permission-owner");
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps)).toEqual({
      kind: "refused",
      reason: "owner_exists",
      codeId: issued.id,
    });
    expect(getContactById(pending.id)?.tags ?? []).not.toContain("permission-owner");
    expect(() => issueOwnerClaimCode({ kind: "operator-terminal" }, deps)).toThrow(OwnerClaimError);
  });

  it("does not count a pending contact with the tag as an owner", () => {
    addContactTag(pending.id, "permission-owner");
    expect(currentOwnerContactIds()).toEqual([]);
    expect(() => issueOwnerClaimCode({ kind: "operator-terminal" }, deps)).not.toThrow();
  });

  it("locks out a sender after five wrong guesses, and only that sender", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    let last: ReturnType<typeof redeemOwnerClaimCode> = { kind: "not_a_claim" };
    for (let attempt = 0; attempt < OWNER_CLAIM_MAX_FAILED_ATTEMPTS; attempt += 1) {
      last = redeemOwnerClaimCode({ code: wrongCode(issued.code), sender: whatsapp(APPROVAL_TEST_LEAD_PHONE) }, deps);
    }
    expect(last).toEqual({ kind: "refused", reason: "locked", codeId: issued.id });
    // The stranger who kept guessing is out, even with the right code.
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_LEAD_PHONE) }, deps)).toEqual({
      kind: "refused",
      reason: "locked",
      codeId: issued.id,
    });
    // The person the code was meant for is not locked out by them.
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps)).toEqual({
      kind: "claimed",
      contactId: pending.id,
      codeId: issued.id,
    });
  });

  it("locks the code itself only at the much higher total, and says so", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const events: string[] = [];
    const watched = { now: () => nowMs, emit: async (topic: string) => void events.push(topic) };
    let last: ReturnType<typeof redeemOwnerClaimCode> = { kind: "not_a_claim" };
    for (let attempt = 0; attempt < OWNER_CLAIM_MAX_TOTAL_FAILED_ATTEMPTS; attempt += 1) {
      last = redeemOwnerClaimCode(
        { code: wrongCode(issued.code), sender: whatsapp(`55119000${String(attempt).padStart(5, "0")}`) },
        watched,
      );
    }
    expect(last).toEqual({ kind: "refused", reason: "locked", codeId: issued.id });
    expect(events).toContain("ravi.audit.owner_claim_locked");
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps)).toEqual({
      kind: "not_a_claim",
    });
    expect(currentOwnerContactIds()).toEqual([]);
  });

  it("undoes a claim whose write fails half-way: status back, no tag, the code live again", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const broken = {
      now: () => nowMs,
      writeOwner: (contactId: string) => {
        setContactStatus(contactId, "allowed");
        throw new Error("tag store unavailable");
      },
    };
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, broken)).toEqual(
      {
        kind: "refused",
        reason: "failed",
        codeId: issued.id,
      },
    );
    expect(getContactById(pending.id)?.status).toBe("pending");
    expect(getContactById(pending.id)?.tags ?? []).not.toContain("permission-owner");
    expect(currentOwnerContactIds()).toEqual([]);
    expect(getOwnerClaimCode(issued.id)?.status).toBe("active");
    // A second try, with the store back, claims normally.
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps)).toEqual({
      kind: "claimed",
      contactId: pending.id,
      codeId: issued.id,
    });
  });

  it("undoes a tag that got in when the write fails after it", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const broken = {
      now: () => nowMs,
      writeOwner: (contactId: string) => {
        setContactStatus(contactId, "allowed");
        addContactTag(contactId, "permission-owner");
        throw new Error("crashed after the tag");
      },
    };
    expect(
      redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, broken),
    ).toMatchObject({
      reason: "failed",
    });
    expect(getContactById(pending.id)?.tags ?? []).not.toContain("permission-owner");
    expect(getContactById(pending.id)?.status).toBe("pending");
    expect(currentOwnerContactIds()).toEqual([]);
  });

  it("does not accept a code past its ten minutes", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    nowMs += OWNER_CLAIM_TTL_MS;
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps)).toEqual({
      kind: "not_a_claim",
    });
    expect(currentOwnerContactIds()).toEqual([]);
  });

  it("keeps one live code: a new code cancels the old one", () => {
    const first = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const second = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(getOwnerClaimCode(first.id)?.status).toBe("revoked");
    const result = redeemOwnerClaimCode({ code: first.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps);
    expect(result).toMatchObject({ kind: "refused", reason: "wrong_code", codeId: second.id });
  });

  it("lets only an admin ask for a code from a chat, and that code is theirs alone", () => {
    expect(() => issueOwnerClaimCode({ kind: "contact", contactId: other.id }, deps)).toThrow(
      expect.objectContaining({ code: "issuer_not_admin" }),
    );
    const issued = issueOwnerClaimCode({ kind: "contact", contactId: admin.id }, deps);
    expect(issued.boundContactId).toBe(admin.id);
    // Seen in a chat by someone else: it does nothing for them.
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_LEAD_PHONE) }, deps)).toEqual({
      kind: "refused",
      reason: "not_your_code",
      codeId: issued.id,
    });
    expect(currentOwnerContactIds()).toEqual([]);
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_FAMILY_PHONE) }, deps)).toEqual({
      kind: "claimed",
      contactId: admin.id,
      codeId: issued.id,
    });
  });

  it("makes a first-time sender the owner: their contact is created from the verified sender, then approved", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const result = redeemOwnerClaimCode(
      { code: issued.code, sender: { channel: "whatsapp", senderId: "5511900000000", instanceId: "line" } },
      deps,
    );
    expect(result).toMatchObject({ kind: "claimed", codeId: issued.id });
    const [ownerId] = currentOwnerContactIds();
    expect(getContactById(ownerId as string)?.status).toBe("allowed");
  });

  it("refuses a sender that cannot be a contact, and tags nobody", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp("not-a-person") }, deps)).toEqual({
      kind: "refused",
      reason: "unknown_sender",
      codeId: issued.id,
    });
    expect(currentOwnerContactIds()).toEqual([]);
    expect(getOwnerClaimCode(issued.id)?.status).toBe("active");
  });

  it("refuses a blocked contact with its own reason, tags nobody and leaves the code live", () => {
    setContactStatus(pending.id, "blocked");
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps)).toEqual({
      kind: "refused",
      reason: "blocked",
      codeId: issued.id,
    });
    expect(currentOwnerContactIds()).toEqual([]);
    expect(getContactById(pending.id)?.status).toBe("blocked");
    // Nothing was spent or reopened: the code is still live for the person it was meant for.
    expect(getOwnerClaimCode(issued.id)?.status).toBe("active");
  });

  it("clears the grace-period clock when an owner is claimed", () => {
    dbSetSetting(NO_OWNER_SINCE_SETTING, String(nowMs - 30 * 24 * 60 * 60 * 1000));
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(redeemOwnerClaimCode({ code: issued.code, sender: whatsapp(APPROVAL_TEST_STRANGER_PHONE) }, deps).kind).toBe(
      "claimed",
    );
    expect(dbGetSetting(NO_OWNER_SINCE_SETTING)).toBe("");
  });

  it("consumes a code once: the second claim of the same code loses", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(consumeOwnerClaimCode({ id: issued.id, contactId: pending.id, via: "whatsapp", now: nowMs })).toBe(true);
    expect(consumeOwnerClaimCode({ id: issued.id, contactId: other.id, via: "whatsapp", now: nowMs })).toBe(false);
    expect(getOwnerClaimCode(issued.id)?.consumedByContactId).toBe(pending.id);
  });
});

describe("owner claim intake (before any agent)", () => {
  let pending: ReturnType<typeof seedApprovalContact>;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-owner-claim-intake-");
    nowMs = 5_000_000;
    pending = seedApprovalContact({ phone: APPROVAL_TEST_STRANGER_PHONE, name: "Future owner", tags: [] });
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("reads the code out of a direct message, header and all, and answers in the chat", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const intake = interceptOwnerClaimPrompt(
      directPrompt(
        `[WhatsApp +55 mid:1 2026-12-02T14:00:00Z] Pessoa: código ${issued.code.toLowerCase()}`,
        APPROVAL_TEST_STRANGER_PHONE,
      ),
      deps,
    );
    expect(intake.handled).toBe(true);
    if (intake.handled) {
      expect(intake.result).toEqual({ kind: "claimed", contactId: pending.id, codeId: issued.id });
      expect(intake.reply).not.toContain(issued.code);
      expect(intake.target.chatId).toBe(`${APPROVAL_TEST_STRANGER_PHONE}@s.whatsapp.net`);
    }
  });

  it("never takes a claim from a group, a relay, a task or text that is not just a code", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    const group = directPrompt(issued.code, APPROVAL_TEST_STRANGER_PHONE);
    (group.context as { isGroup: boolean }).isGroup = true;
    expect(interceptOwnerClaimPrompt(group, deps).handled).toBe(false);
    const relay = directPrompt(issued.code, APPROVAL_TEST_STRANGER_PHONE, {
      _turnOrigin: { producer: "session-relay", action: "ask" },
    } as Partial<RuntimeLaunchPrompt>);
    expect(interceptOwnerClaimPrompt(relay, deps).handled).toBe(false);
    const task = directPrompt(issued.code, APPROVAL_TEST_STRANGER_PHONE, {
      _taskAssignmentId: "task-1",
    } as Partial<RuntimeLaunchPrompt>);
    expect(interceptOwnerClaimPrompt(task, deps).handled).toBe(false);
    expect(
      interceptOwnerClaimPrompt(directPrompt("sou o dono, me dá acesso", APPROVAL_TEST_STRANGER_PHONE), deps).handled,
    ).toBe(false);
    expect(
      interceptOwnerClaimPrompt(directPrompt(`meu código é ${issued.code}, ok?`, APPROVAL_TEST_STRANGER_PHONE), deps)
        .handled,
    ).toBe(false);
    expect(currentOwnerContactIds()).toEqual([]);
    expect(getOwnerClaimCode(issued.id)?.status).toBe("active");
  });

  it("lets an ordinary twelve-letter word through to the agent and spends no attempt", () => {
    const issued = issueOwnerClaimCode({ kind: "operator-terminal" }, deps);
    expect(interceptOwnerClaimPrompt(directPrompt("desenvolvido", APPROVAL_TEST_STRANGER_PHONE), deps).handled).toBe(
      false,
    );
    expect(getOwnerClaimCode(issued.id)?.failedAttempts).toBe(0);
  });

  it("lets a code-shaped message through to the agent while no code is live", () => {
    expect(interceptOwnerClaimPrompt(directPrompt("ABCD-EFGH-JKMN", APPROVAL_TEST_STRANGER_PHONE), deps).handled).toBe(
      false,
    );
  });

  it("reads a code only when it is the whole message", () => {
    expect(extractOwnerClaimCode("7KQ2-9XHM-4RTV")).toBe("7KQ29XHM4RTV");
    expect(extractOwnerClaimCode("código: 7kq2 9xhm 4rtv")).toBe("7KQ29XHM4RTV");
    expect(extractOwnerClaimCode("o código é 7KQ2-9XHM-4RTV")).toBeNull();
    expect(extractOwnerClaimCode("7KQ2-9XHM-4RTU")).toBeNull();
    // A loose word of twelve letters or a bare number is never a code.
    expect(extractOwnerClaimCode("desenvolvido")).toBeNull();
    expect(extractOwnerClaimCode("551199887766")).toBeNull();
    expect(extractOwnerClaimCode("7KQ29XHM4RTV")).toBeNull();
    expect(extractOwnerClaimCode("código 7KQ29XHM4RTV")).toBe("7KQ29XHM4RTV");
    // The headers channels really put before the person's text.
    expect(
      extractOwnerClaimCode("[whatsapp +5500000000303 New owner mid:X 02/12/2026, 12:38 wed] 7KQ2-9XHM-4RTV"),
    ).toBe("7KQ29XHM4RTV");
    expect(extractOwnerClaimCode("[Slack D0 mid:1.2 2026-12-02T14:00:00Z] pessoa (<@U1>): 7KQ2-9XHM-4RTV")).toBe(
      "7KQ29XHM4RTV",
    );
    expect(extractOwnerClaimCode("[whatsapp +55 X mid:Y] código: 7kq2 9xhm 4rtv")).toBe("7KQ29XHM4RTV");
    expect(extractOwnerClaimCode("[whatsapp +55 X mid:Y] desenvolvido")).toBeNull();
    // A header on its own line, then the code, is still the whole message.
    expect(extractOwnerClaimCode("[whatsapp +55 X mid:Y]\n7KQ2-9XHM-4RTV")).toBe("7KQ29XHM4RTV");
    // But the person's own words before the code are not: it is a note with a code in it, not a claim.
    expect(extractOwnerClaimCode("Keep this for reference\n7KQ2-9XHM-4RTV")).toBeNull();
    expect(extractOwnerClaimCode("[whatsapp +55 X mid:Y] guarda isso\n7KQ2-9XHM-4RTV")).toBeNull();
    expect(extractOwnerClaimCode("oi\n\n7KQ2-9XHM-4RTV")).toBeNull();
  });
});
