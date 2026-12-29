import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { dbUpsertChat, dbUpsertChatMessage, getDb } from "../router/router-db.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { getOrCreateSession, getSession } from "../router/index.js";
import { createSlackThreadLifecycle, markSlackThreadRootDelivered } from "../channels/slack/thread-lifecycle-store.js";
import { finalizeSlackThreadCreation } from "../channels/slack/thread-lifecycle.js";
import {
  askDecision,
  assertDecisionWaitOwner,
  decisionHistory,
  REPORT_AMBIGUOUS_OWNER_ACTION,
  resolveDecisionAnswerSource,
  resolveDecisionOrigin,
} from "./service.js";
import { askDecisionRecord, getDecision, listDecisions } from "./store.js";
import { decisionDeliveries, reconcileDecisionDeliveries, type DecisionDeliveryDeps } from "./delivery.js";
import { createContact } from "../contacts.js";
import { createRuntimeContext } from "../runtime/context-registry.js";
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

/** A decision stored before the rule: no owner, written at the store level the way `decisions ask` recorded it. */
function storeUnowned(origin: DecisionOrigin, key: string): string {
  return askDecisionRecord(origin, { key, ask: "Pergunta antiga?", ownerType: "unassigned", ownerId: null }).decision
    .id;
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

  it("a report refused for several owners names the step that exists, never a --owner the report does not take", () => {
    let refused: unknown;
    try {
      assertDecisionWaitOwner(deps([OWNER, OTHER_OWNER], PERSON));
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({ code: "DECISION_OWNER_AMBIGUOUS", exitCode: 2 });
    const action = String((refused as { suggestedAction?: string }).suggestedAction);
    expect(action).toBe(REPORT_AMBIGUOUS_OWNER_ACTION);
    expect(action).toContain("ravi decisions ask --thread");
    expect(action).not.toContain("Pass --owner");
    // The other refusals keep their own advice.
    let none: unknown;
    try {
      assertDecisionWaitOwner(deps([], PERSON));
    } catch (error) {
      none = error;
    }
    expect(none).toMatchObject({ code: "DECISION_NO_OWNER", exitCode: 3 });
    expect(String((none as { suggestedAction?: string }).suggestedAction)).toContain("ravi owner claim");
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

  it("a legacy row (no revised_at) keeps its answer cutoff: a direct message written before the reconcile still answers", async () => {
    const origin = await thread();
    const first = storeUnowned(origin, "legada1");
    const second = storeUnowned(origin, "legada2");
    const asked = Date.now() - 3_600_000;
    // As stored before `revised_at` existed: revision 1 reads its cutoff from asked_at, a re-asked one from updated_at.
    runThreadMutation(
      getDb(),
      "UPDATE decisions SET revised_at=NULL,asked_at=?,updated_at=? WHERE id=?",
      asked,
      asked + 10,
      first,
    );
    runThreadMutation(
      getDb(),
      "UPDATE decisions SET revised_at=NULL,revision=2,asked_at=?,updated_at=? WHERE id=?",
      asked,
      asked + 60_000,
      second,
    );
    const cutoffs = [getDecision(first)!.revisedAt, getDecision(second)!.revisedAt];
    expect(cutoffs).toEqual([asked, asked + 60_000]);
    reconcileUnownedThreadDecisions({ ownerPresence: owners(OWNER) });
    expect([getDecision(first)!.revisedAt, getDecision(second)!.revisedAt]).toEqual(cutoffs);
    const dm = dbUpsertChat({ channel: "slack", instanceId: "fixture-slack", platformChatId: "D778", chatType: "dm" });
    const msg = dbUpsertChatMessage({
      chatId: dm.id,
      channel: "slack",
      instanceId: "fixture-slack",
      providerMessageId: "m-owner-legacy",
      providerTimestamp: asked + 120_000,
      rawChatId: "D778",
      actorType: "contact",
      contactId: OWNER,
      agentId: null,
      content: { text: "pode seguir" },
    }).message;
    expect(resolveDecisionAnswerSource(getDecision(first)!, msg.id, "pode seguir").contactId).toBe(OWNER);
    expect(resolveDecisionAnswerSource(getDecision(second)!, msg.id, "pode seguir").contactId).toBe(OWNER);
  });

  it("skips a decision whose thread is closed, so it never takes the batch (review N3)", async () => {
    const closedOrigin = await thread("2");
    const closed = storeUnowned(closedOrigin, "fechada");
    runThreadMutation(
      getDb(),
      "UPDATE slack_thread_lifecycle SET status='closed',closed_at=? WHERE request_id=?",
      Date.now(),
      closedOrigin.id,
    );
    expect(reconcileUnownedThreadDecisions({ ownerPresence: owners(OWNER) })).toEqual({
      assigned: [],
      left: 0,
      refused: null,
    });
    expect(getDecision(closed)!.ownerType).toBe("unassigned");
    const open = storeUnowned(await thread("3"), "aberta");
    expect(reconcileUnownedThreadDecisions({ ownerPresence: owners(OWNER) }).assigned.map((d) => d.id)).toEqual([open]);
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

// Review B2 (#1604): the production paths, not the helpers. The reconciler runs from the delivery pass the daemon
// calls (`reconcileDecisionDeliveries` with no id), and the caller comes from `resolveConnectorTurn` on a real turn.
describe("through the production paths", () => {
  const transport: DecisionDeliveryDeps = {
    publishPrompt: async () => {},
    publishOutbound: async () => ({ ok: true }),
  };
  const ownerContact = (phone: string) =>
    createContact({ phone, name: "Owner", tags: ["permission-owner"], status: "allowed" }).id;

  it("the delivery pass with no id gives a stored decision without an owner the single owner; a pass for one id does not", async () => {
    const owner = ownerContact("5511900007701");
    const origin = await thread();
    const id = storeUnowned(origin, "passe");
    await reconcileDecisionDeliveries(transport, id);
    expect(getDecision(id)!.ownerType).toBe("unassigned");
    await reconcileDecisionDeliveries(transport);
    const after = getDecision(id)!;
    expect(after.ownerType).toBe("human");
    expect(after.ownerId).toBe(owner);
    expect(decisionHistory(id).at(-1)?.actor).toBe(OWNER_FALLBACK_ACTOR);
    expect(decisionDeliveries(id).some((d) => d.kind === "question" && d.revision === after.revision)).toBe(true);
  });

  it("the delivery pass still delivers the rest when the owner rule refuses (several owners), and leaves the row as it was", async () => {
    ownerContact("5511900007702");
    ownerContact("5511900007703");
    const origin = await thread();
    const id = storeUnowned(origin, "ambiguo");
    const agentOwned = askDecisionRecord(origin, { key: "agente", ask: "Agente?", ownerType: "agent", ownerId: "main" })
      .decision.id;
    await reconcileDecisionDeliveries(transport);
    expect(getDecision(id)!.ownerType).toBe("unassigned");
    expect(decisionDeliveries(agentOwned).find((d) => d.kind === "question")?.status).toBe("delivered");
  });

  it("a tagged owner that is not allowed (pending) is no owner: the allowed one is chosen, never an ambiguity", async () => {
    const owner = ownerContact("5511900007704");
    createContact({ phone: "5511900007705", name: "Pending", tags: ["permission-owner"], status: "pending" });
    const origin = await thread();
    const id = storeUnowned(origin, "pendente");
    await reconcileDecisionDeliveries(transport);
    expect(getDecision(id)!.ownerId).toBe(owner);
    expect(resolveThreadDecisionOwner({ callerContactId: () => null })).toEqual({
      kind: "single_owner",
      ownerId: owner,
    });
  });

  describe("the caller read from the daemon's record of the turn", () => {
    const CONSOLE_OWNER = {
      activeUserId: "user_luis",
      activeOrgId: "org_1",
      ownerName: "Luis",
      getContactStatus: () => "allowed",
    };
    function turnOf(metadata: Record<string, unknown>, sessionKey?: string, sessionName = "decision-owner-turn") {
      if (sessionKey) getOrCreateSession(sessionKey, "main", state!, undefined, { triggerRunner: true });
      const context = createRuntimeContext({
        kind: "turn-runtime",
        agentId: "main",
        ...(sessionKey ? { sessionKey } : {}),
        sessionName,
        metadata: { actorResolution: "resolved", executorAgentId: "main", ...metadata },
      });
      return { ...CONSOLE_OWNER, env: { RAVI_CONTEXT_KEY: context.contextKey } };
    }

    it("an owner's own turn picks that owner among several", () => {
      const turn = turnOf(
        {
          actorPrincipal: "contact:c_luis",
          consoleUserId: "user_luis",
          consoleOrgId: "org_1",
          agentIdentityCompartment: "dm:5511999999999@s.whatsapp.net",
        },
        "agent:main:whatsapp:wa-main:dm:5511999999999",
        "luis-dm",
      );
      expect(resolveThreadDecisionOwner({ ownerPresence: owners(OTHER_OWNER, "c_luis"), turn })).toEqual({
        kind: "caller",
        ownerId: "c_luis",
      });
    });

    it("a turn the connector rule refuses still names who asked (candidate), and that person is chosen only as an owner", () => {
      const turn = turnOf({
        actorPrincipal: "contact:c_ana",
        consoleUserId: "user_ana",
        consoleOrgId: "org_1",
        agentIdentityCompartment: "dm:5511888888888@s.whatsapp.net",
      });
      expect(resolveThreadDecisionOwner({ ownerPresence: owners(OTHER_OWNER, "c_ana"), turn })).toEqual({
        kind: "caller",
        ownerId: "c_ana",
      });
      expect(resolveThreadDecisionOwner({ ownerPresence: owners(OTHER_OWNER), turn })).toEqual({
        kind: "single_owner",
        ownerId: OTHER_OWNER,
      });
    });

    it("the terminal (no turn context) has no caller: the single owner, or a refusal with several", () => {
      const terminal = { ...CONSOLE_OWNER, env: {} };
      expect(resolveThreadDecisionOwner({ ownerPresence: owners(OWNER), turn: terminal })).toEqual({
        kind: "single_owner",
        ownerId: OWNER,
      });
      expect(resolveThreadDecisionOwner({ ownerPresence: owners(OWNER, OTHER_OWNER), turn: terminal }).kind).toBe(
        "refused",
      );
    });
  });
});
