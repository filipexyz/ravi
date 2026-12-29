import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { dbUpsertChat, dbUpsertChatMessage, getDb } from "../router/router-db.js";
import { getOrCreateSession, getSession } from "../router/index.js";
import { createSlackThreadLifecycle, markSlackThreadRootDelivered } from "../channels/slack/thread-lifecycle-store.js";
import { finalizeSlackThreadCreation } from "../channels/slack/thread-lifecycle.js";
import { askDecision, decisionHistory, resolveDecisionAnswerSource, resolveDecisionOrigin } from "./service.js";
import { getDecision, listDecisions } from "./store.js";
import { decisionDeliveries } from "./delivery.js";
import {
  OWNER_FALLBACK_ACTOR,
  reconcileUnownedThreadDecisions,
  resolveThreadDecisionOwner,
  turnCallerContactId,
  type DecisionOwnerDeps,
} from "./owner-resolution.js";
import type { OwnerReading } from "../permissions/source/no-owner.js";
import type { DecisionOrigin } from "./types.js";

let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-decision-owner-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(state);
  state = null;
});

const OWNER = "contact-owner";
const OTHER_OWNER = "contact-owner-2";
const PERSON = "contact-person";
const PARENT = "decision-owner-parent";

const owners =
  (...ids: string[]): (() => OwnerReading) =>
  () =>
    ids.length
      ? { kind: "owner", ownerContactIds: ids, blockedOwnerCount: 0 }
      : { kind: "no_owner", blockedOwnerCount: 0 };
const deps = (ids: string[], callerId: string | null): DecisionOwnerDeps => ({
  ownerPresence: owners(...ids),
  callerContactId: () => callerId,
});

function caller(sessionKey: string): ToolContext {
  const session = getSession(sessionKey);
  return {
    agentId: "main",
    sessionKey,
    sessionName: session?.name ?? sessionKey,
    context: {
      contextId: `ctx_${sessionKey}`,
      contextKey: "fixture",
      kind: "agent-runtime",
      agentId: "main",
      sessionKey,
      sessionName: session?.name ?? sessionKey,
      capabilities: [{ permission: "execute", objectType: "group", objectId: "decisions" }],
      createdAt: Date.now(),
    },
  };
}

async function thread(suffix = "1"): Promise<DecisionOrigin> {
  getOrCreateSession(PARENT, "main", state!, { name: PARENT, chatType: "channel" });
  const root = dbUpsertChat({
    channel: "slack",
    instanceId: "fixture-slack",
    platformChatId: "C123",
    chatType: "channel",
  });
  const id = `thread-owner-${suffix}`;
  createSlackThreadLifecycle({
    requestId: id,
    parentSessionKey: PARENT,
    parentSessionName: PARENT,
    accountId: "fixture-slack",
    instanceId: "fixture-slack",
    platformChatId: "C123",
    rootCanonicalChatId: root.id,
    initialPrompt: "Decide\nA thread that asks a decision.",
  });
  markSlackThreadRootDelivered({
    requestId: id,
    providerThreadId: `1713000000.100${suffix.padStart(3, "0")}`,
    canonicalRootMessageId: `root-${suffix}`,
  });
  const result = await finalizeSlackThreadCreation(id, { publishPrompt: async () => {}, publishEvent: async () => {} });
  return resolveDecisionOrigin(undefined, result.childSessionName!);
}

/** `decisions ask --thread` as the main session asked dec_bb95…: no --owner given. */
async function askWithoutOwner(origin: DecisionOrigin, ownerDeps: DecisionOwnerDeps, key = "pergunta") {
  return runWithContext(caller(PARENT), () =>
    askDecision(origin, { key, ask: "Tiro o shell?", ownerType: "unassigned", ownerId: null }, undefined, ownerDeps),
  );
}

/** A decision stored before the rule: no owner, as `decisions ask` recorded it until now. */
function storeUnowned(origin: DecisionOrigin, key: string): string {
  const id = `dec_legacy${key.replace(/[^a-z0-9]/g, "")}`.padEnd(36, "0");
  const now = Date.now() - 60_000;
  getDb()
    .query(
      `INSERT INTO decisions(id,origin_type,origin_id,chat_id,session_key,key,status,owner_type,owner_id,ask,asked_by,asked_at,revised_at,blocks,scope_type,scope_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'open','unassigned',NULL,?,?,?,?,0,'origin',NULL,?,?)`,
    )
    .run(
      id,
      origin.type,
      origin.id,
      origin.chatId,
      origin.sessionKey,
      key,
      "Pergunta antiga?",
      "main",
      now,
      now,
      now,
      now,
    );
  return id;
}

describe("resolveThreadDecisionOwner", () => {
  it("the caller is the owner when they own the installation", () => {
    expect(resolveThreadDecisionOwner(deps([OWNER, OTHER_OWNER], OTHER_OWNER))).toEqual({
      kind: "caller",
      ownerId: OTHER_OWNER,
    });
  });

  it("a caller who is not an owner never becomes one: the single owner answers", () => {
    expect(resolveThreadDecisionOwner(deps([OWNER], PERSON))).toEqual({ kind: "single_owner", ownerId: OWNER });
  });

  it("with no caller (terminal, agent relay) the single owner answers", () => {
    expect(resolveThreadDecisionOwner(deps([OWNER], null))).toEqual({ kind: "single_owner", ownerId: OWNER });
  });

  it("no owner, an unreadable owner set and several owners without the caller are refusals, never 'unassigned'", () => {
    const code = (d: DecisionOwnerDeps) => {
      const resolved = resolveThreadDecisionOwner(d);
      return resolved.kind === "refused" ? resolved.error.code : resolved.kind;
    };
    expect(code(deps([], OWNER))).toBe("DECISION_NO_OWNER");
    expect(code({ ownerPresence: () => ({ kind: "unreadable", cause: "x" }), callerContactId: () => OWNER })).toBe(
      "DECISION_OWNER_UNREADABLE",
    );
    expect(code(deps([OWNER, OTHER_OWNER], PERSON))).toBe("DECISION_OWNER_AMBIGUOUS");
  });

  it("a caller that cannot be read only loses the preference", () => {
    const resolved = resolveThreadDecisionOwner({
      ownerPresence: owners(OWNER),
      callerContactId: () => {
        throw new Error("turn unreadable");
      },
    });
    expect(resolved).toEqual({ kind: "single_owner", ownerId: OWNER });
  });

  it("the caller comes from the turn's speaker, owner or contact, never an agent", () => {
    const turn = (kind: "owner" | "contact" | "agent" | "terminal", contactId?: string) =>
      ({ ok: true, turn: { speaker: { kind, contactId }, conversation: "dm", actorPrincipal: "x" } }) as never;
    expect(turnCallerContactId(turn("owner", OWNER))).toBe(OWNER);
    expect(turnCallerContactId(turn("contact", PERSON))).toBe(PERSON);
    expect(turnCallerContactId(turn("agent", "agent-x"))).toBeNull();
    expect(turnCallerContactId(turn("terminal"))).toBeNull();
  });
});

describe("a thread decision asked without an owner", () => {
  it("goes to the caller when the caller owns the installation", async () => {
    const origin = await thread();
    const { decision } = await askWithoutOwner(origin, deps([OWNER, OTHER_OWNER], OTHER_OWNER));
    expect(decision.ownerType).toBe("human");
    expect(decision.ownerId).toBe(OTHER_OWNER);
  });

  it("goes to the installation's owner when a contact who is not an owner asked", async () => {
    const origin = await thread();
    const { decision } = await askWithoutOwner(origin, deps([OWNER], PERSON));
    expect(decision.ownerType).toBe("human");
    expect(decision.ownerId).toBe(OWNER);
  });

  it("is refused with nothing recorded when the installation has no owner", async () => {
    const origin = await thread();
    await expect(askWithoutOwner(origin, deps([], null))).rejects.toMatchObject({ code: "DECISION_NO_OWNER" });
    expect(listDecisions({ type: "thread", id: origin.id })).toEqual([]);
  });

  it("an explicit human owner is kept as given", async () => {
    const origin = await thread();
    const { decision } = await runWithContext(caller(PARENT), () =>
      askDecision(
        origin,
        { key: "x", ask: "Pergunta?", ownerType: "human", ownerId: PERSON },
        undefined,
        deps([OWNER], null),
      ),
    );
    expect(decision.ownerId).toBe(PERSON);
  });

  it("an answer the owner wrote in a direct chat after the question is a valid source", async () => {
    const origin = await thread();
    const { decision } = await askWithoutOwner(origin, deps([OWNER], null));
    const dm = dbUpsertChat({ channel: "slack", instanceId: "fixture-slack", platformChatId: "D777", chatType: "dm" });
    const msg = dbUpsertChatMessage({
      chatId: dm.id,
      channel: "slack",
      instanceId: "fixture-slack",
      providerMessageId: "m-owner-1",
      providerTimestamp: decision.askedAt + 1_000,
      rawChatId: "D777",
      actorType: "contact",
      contactId: OWNER,
      agentId: null,
      content: { text: "fechou, é isso\n1" },
    }).message;
    const source = resolveDecisionAnswerSource(decision, msg.id, "fechou, é isso");
    expect(source.contactId).toBe(OWNER);
  });
});

describe("reconcileUnownedThreadDecisions", () => {
  it("gives a stored decision without an owner the single owner and delivers it again, keeping the time it was asked", async () => {
    const origin = await thread();
    const id = storeUnowned(origin, "antiga");
    const before = getDecision(id)!;
    const result = reconcileUnownedThreadDecisions({ ownerPresence: owners(OWNER) });
    expect(result.assigned.map((d) => d.id)).toEqual([id]);
    const after = getDecision(id)!;
    expect(after.ownerType).toBe("human");
    expect(after.ownerId).toBe(OWNER);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.revisedAt).toBe(before.revisedAt);
    expect(after.askedAt).toBe(before.askedAt);
    expect(decisionHistory(id).at(-1)?.actor).toBe(OWNER_FALLBACK_ACTOR);
    expect(decisionDeliveries(id).some((d) => d.kind === "question" && d.revision === after.revision)).toBe(true);
  });

  it("leaves them as they are and says why when there is no single owner", async () => {
    const origin = await thread();
    const id = storeUnowned(origin, "semdono");
    expect(reconcileUnownedThreadDecisions({ ownerPresence: owners() })).toEqual({
      assigned: [],
      left: 1,
      refused: "DECISION_NO_OWNER",
    });
    expect(reconcileUnownedThreadDecisions({ ownerPresence: owners(OWNER, OTHER_OWNER) }).refused).toBe(
      "DECISION_OWNER_AMBIGUOUS",
    );
    expect(getDecision(id)!.ownerType).toBe("unassigned");
  });

  it("does nothing a second time", async () => {
    const origin = await thread();
    storeUnowned(origin, "uma");
    reconcileUnownedThreadDecisions({ ownerPresence: owners(OWNER) });
    expect(reconcileUnownedThreadDecisions({ ownerPresence: owners(OWNER) })).toEqual({
      assigned: [],
      left: 0,
      refused: null,
    });
  });
});
