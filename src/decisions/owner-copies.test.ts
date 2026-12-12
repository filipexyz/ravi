import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createContact } from "../contacts.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  OWNER_COPY_REMIND_AFTER_MESSAGES,
  OWNER_COPY_TTL_MS,
  decisionWantsOwnerCopy,
  latestLiveOwnerCopy,
  ownerCopyPushedUp,
  type OwnerCopy,
} from "./owner-copies.js";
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
    ...over,
  }) as Decision;
const YES = () => true;

describe("which decision may get a reminder", () => {
  it("R7 open, blocking, thread, person, within 24 h; never answered, non-blocking, agent-owned, task or past the TTL", () => {
    expect(decisionWantsOwnerCopy(decision(), 1, YES)).toBe(true);
    for (const d of [
      decision({ status: "answered" }),
      decision({ blocks: false }),
      decision({ ownerType: "agent" }),
      decision({ origin: { type: "task", id: "t", chatId: null, sessionKey: null } }),
    ])
      expect(decisionWantsOwnerCopy(d, 1, YES)).toBe(false);
    expect(decisionWantsOwnerCopy(decision(), OWNER_COPY_TTL_MS - 1, YES)).toBe(true);
    expect(decisionWantsOwnerCopy(decision(), OWNER_COPY_TTL_MS, YES)).toBe(false);
  });

  it("R7 (B1) only when its owner is the installation's owner now: tagged owner AND allowed (not pending); --owner authorizes nothing", () => {
    const owner = createContact({
      phone: "5511900000991",
      name: "Dono",
      tags: ["permission-owner"],
      status: "allowed",
    }).id;
    const blocked = createContact({
      phone: "5511900000992",
      name: "Pend",
      tags: ["permission-owner"],
      status: "pending",
    }).id;
    const member = createContact({ phone: "5511900000993", name: "Membro", status: "allowed" }).id;
    expect(decisionWantsOwnerCopy(decision({ ownerId: owner }), 1)).toBe(true);
    expect(decisionWantsOwnerCopy(decision({ ownerId: blocked }), 1)).toBe(false);
    expect(decisionWantsOwnerCopy(decision({ ownerId: member }), 1)).toBe(false);
  });
});

describe("when the place the person last saw it was pushed up", () => {
  it("R1 by 5 messages, or at once when not visible in that conversation", () => {
    expect(ownerCopyPushedUp({ anchorAt: 1, messagesAfter: OWNER_COPY_REMIND_AFTER_MESSAGES - 1 })).toBe(false);
    expect(ownerCopyPushedUp({ anchorAt: 1, messagesAfter: OWNER_COPY_REMIND_AFTER_MESSAGES })).toBe(true);
    expect(ownerCopyPushedUp({ anchorAt: null, messagesAfter: 0 })).toBe(true);
  });

  it("R1 the anchor is the latest named reminder of the current revision", () => {
    const copy = (over: Partial<OwnerCopy>) => ({ id: "c", phase: "live", revision: 2, seq: 1, ...over }) as OwnerCopy;
    const copies = [
      copy({ id: "a", seq: 1 }),
      copy({ id: "b", seq: 2 }),
      copy({ id: "c", seq: 3, revision: 1 }),
      copy({ id: "d", seq: 4, phase: "posting" }),
      copy({ id: "e", seq: 5, phase: "failed" }),
    ];
    expect(latestLiveOwnerCopy(decision({ revision: 2 }), copies)?.id).toBe("b");
  });
});
