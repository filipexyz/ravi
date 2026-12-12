import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  OWNER_COPY_MAX,
  OWNER_COPY_MIN_INTERVAL_MS,
  OWNER_COPY_REMIND_AFTER_MESSAGES,
  OWNER_COPY_TTL_MS,
  beginOwnerCopyAction,
  insertOwnerCopy,
  listOwnerCopies,
  markOwnerCopyPosted,
  ownerCopyDue,
  ownerCopyInForce,
  ownerCopyTarget,
  type OwnerCopy,
} from "./owner-copies.js";
import { askDecisionRecord, getDecision } from "./store.js";
import type { Decision, DecisionOrigin } from "./types.js";

let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-decision-owner-copies-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(state);
  state = null;
});

const THREAD: DecisionOrigin = { type: "thread", id: "thread-card", chatId: "chat-thread", sessionKey: "sk-child" };
const WHERE = { accountId: "a", instanceId: "i", conversationRef: "D0OWNER", canonicalChatId: "chat-dm" };
const key = (id: string) => `post:${id}`;

function askHuman(ask = "Qual cor?", blocks = true) {
  return askDecisionRecord(THREAD, { key: "cor", ask, ownerType: "human", ownerId: "contact-owner", blocks }).decision;
}

const decision = (over: Partial<Decision> = {}) =>
  ({
    id: "dec_x",
    status: "open",
    blocks: true,
    origin: THREAD,
    ownerType: "human",
    ownerId: "contact-owner",
    revision: 1,
    askedAt: 0,
    revisedAt: 0,
    supersededBy: null,
    ...over,
  }) as Decision;

const copy = (over: Partial<OwnerCopy>) =>
  ({
    id: "c",
    phase: "live",
    revision: 1,
    seq: 1,
    recipientContactId: "contact-owner",
    postedAt: 0,
    ...over,
  }) as OwnerCopy;

describe("when a new copy is due (per decision)", () => {
  const T = 60 * 60_000;
  it("D1 not while the place the person last saw it is near the end; yes once pushed up by 5 messages", () => {
    expect(ownerCopyDue(decision(), [], { anchorAt: 1, messagesAfter: OWNER_COPY_REMIND_AFTER_MESSAGES - 1 }, T)).toBe(
      false,
    );
    expect(ownerCopyDue(decision(), [], { anchorAt: 1, messagesAfter: OWNER_COPY_REMIND_AFTER_MESSAGES }, T)).toBe(
      true,
    );
  });

  it("D2 at once when the decision is not visible in that conversation", () => {
    expect(ownerCopyDue(decision(), [], { anchorAt: null, messagesAfter: 0 }, T)).toBe(true);
  });

  it("D14 never sooner than 15 min after the last post of any revision, never past 6 copies of any revision", () => {
    const pushed = { anchorAt: null, messagesAfter: 99 };
    const old = [copy({ revision: 1, postedAt: T, phase: "gone" })];
    expect(ownerCopyDue(decision({ revision: 2 }), old, pushed, T + OWNER_COPY_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(ownerCopyDue(decision({ revision: 2 }), old, pushed, T + OWNER_COPY_MIN_INTERVAL_MS)).toBe(true);
    const many = Array.from({ length: OWNER_COPY_MAX }, (_, i) => copy({ revision: i + 1, phase: "failed" }));
    expect(ownerCopyDue(decision({ revision: 9 }), many, pushed, T)).toBe(false);
    expect(ownerCopyDue(decision(), [copy({ phase: "posting", postedAt: 0 })], pushed, T)).toBe(false);
  });

  it("D13 never after 24 h since first asked, whatever the wording; D16 never when it does not block", () => {
    const pushed = { anchorAt: null, messagesAfter: 99 };
    expect(ownerCopyDue(decision({ revisedAt: OWNER_COPY_TTL_MS }), [], pushed, OWNER_COPY_TTL_MS)).toBe(false);
    expect(ownerCopyDue(decision({ blocks: false }), [], pushed, T)).toBe(false);
    expect(ownerCopyDue(decision({ status: "answered" }), [], pushed, T)).toBe(false);
  });
});

describe("what each live copy must show", () => {
  it("D8 wanted: the highest live sequence of this revision, for this owner, shows the open card; every other live copy is removed", () => {
    const d = decision({ revision: 2 });
    const copies = [
      copy({ id: "a", seq: 1, revision: 2 }),
      copy({ id: "b", seq: 2, revision: 2 }),
      copy({ id: "c", seq: 3, revision: 1 }),
      copy({ id: "d", seq: 4, revision: 2, recipientContactId: "other" }),
      copy({ id: "e", seq: 5, revision: 2, phase: "posting" }),
    ];
    expect(ownerCopyInForce(d, copies)?.id).toBe("b");
    expect(copies.map((c) => ownerCopyTarget(c, d, copies, 1).kind)).toEqual([
      "delete",
      "open",
      "delete",
      "delete",
      "delete",
    ]);
  });

  it("D9/D10/D13 not wanted any more: every live copy shows the final note (answered, withdrawn, superseded, expired)", () => {
    const one = [copy({})];
    expect(ownerCopyTarget(one[0]!, decision({ status: "answered" }), one, 1)).toEqual({
      kind: "final",
      state: "answered",
    });
    expect(ownerCopyTarget(one[0]!, decision({ status: "superseded" }), one, 1)).toEqual({
      kind: "final",
      state: "withdrawn",
    });
    expect(ownerCopyTarget(one[0]!, decision({ status: "superseded", supersededBy: "dec_y" }), one, 1)).toEqual({
      kind: "final",
      state: "superseded",
    });
    expect(ownerCopyTarget(one[0]!, decision(), one, OWNER_COPY_TTL_MS)).toEqual({ kind: "final", state: "expired" });
    expect(ownerCopyTarget(one[0]!, null, one, 1)).toEqual({ kind: "final", state: "withdrawn" });
    expect(ownerCopyTarget(one[0]!, decision({ blocks: false }), one, 1)).toEqual({ kind: "delete" });
  });
});

describe("rows are compare-and-set", () => {
  it("D20 two passes taking the same next copy: only one inserts it; one action at a time per copy", () => {
    const d = askHuman();
    const first = insertOwnerCopy(d, WHERE, key, 1);
    expect(first?.seq).toBe(1);
    // Another pass that read the same rows takes the same sequence: it inserts nothing, so it posts nothing.
    expect(insertOwnerCopy(d, WHERE, key, 1, 1)).toBeNull();
    expect(listOwnerCopies(d.id)).toHaveLength(1);
    expect(markOwnerCopyPosted(first!.id, "1.1", 2)).toBe(true);
    expect(markOwnerCopyPosted(first!.id, "1.2", 3)).toBe(false);
    expect(beginOwnerCopyAction(first!.id, "open:1", "k1", 4)).toBe(true);
    expect(beginOwnerCopyAction(first!.id, "open:1", "k2", 5)).toBe(false);
    expect(listOwnerCopies(d.id)[0]).toMatchObject({ messageRef: "1.1", actionKey: "k1", conversationRef: "D0OWNER" });
    expect(getDecision(d.id)?.status).toBe("open");
  });
});
