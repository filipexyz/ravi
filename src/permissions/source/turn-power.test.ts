// What a turn is issued, asked of the source directly (PR 1b-1, from the review of 1b-0c): every point of
// `deriveTurnPower` that only the old runtime suite and the goldens killed has a test here, so the proof lives next to the
// code. One mutant per point; the goldens keep proving the whole issued set.
import "./owner-check.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createContact } from "../../contacts.js";
import { dbCreateAgent, dbUpsertChat, type ContextCapability } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateTagDefinition } from "../../tags/index.js";
import { runApprovedBreakGlassGrant } from "../break-glass.js";
import { canWithCapabilities } from "../capability-snapshot.js";
import { dbEnsureContactChatGrant } from "../contact-chat-grants.js";
import { resolveContactChatOverlay } from "../contact-policy-permissions-provider.js";
import type { RelayCaller } from "./relay-caller.js";
import { deriveTurnPower, type TurnPowerInput } from "./turn-power.js";

let stateDir: string | null = null;
const AGENT = "turn-power-agent";

const cap = (permission: string, objectType: string, objectId: string, source?: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  ...(source ? { source } : {}),
});

function chatNamed(platformChatId: string) {
  return dbUpsertChat({
    channel: "whatsapp",
    instanceId: "main",
    platformChatId,
    chatType: "group",
    title: platformChatId,
  });
}

/** The facts the runtime hands in for a person's turn in a chat; the test overrides what it is about. */
function turnOf(contactId: string, chatId: string, overrides: Partial<TurnPowerInput> = {}): TurnPowerInput {
  return {
    agentId: AGENT,
    capabilities: [cap("mutate", "image", "generate")],
    observationCapabilities: [],
    compartment: { type: "chat", id: chatId },
    actorPrincipal: { subjectType: "contact", subjectId: contactId },
    actorResolution: "resolved",
    surfacePrincipal: { subjectType: "chat", subjectId: chatId },
    relayCaller: () => ({}),
    ...overrides,
  };
}

function has(capabilities: readonly ContextCapability[], permission: string, objectType: string, objectId: string) {
  return capabilities.some(
    (c) => c.permission === permission && c.objectType === objectType && c.objectId === objectId,
  );
}

describe("what a turn is issued, derived in the source", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-turn-power-test-");
    dbCreateAgent({ id: AGENT, cwd: "/tmp/turn-power-agent" });
    dbCreateTagDefinition({
      slug: "permission-image",
      label: "Image",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["mutate:image:generate"] } },
    });
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("names the task a task turn carries, and counts its self grants", () => {
    const chat = chatNamed("120363400000005001@g.us");
    const ana = createContact({ phone: "5511900005001", name: "Ana", status: "allowed" });
    const task = turnOf(ana.id, chat.id, {
      capabilities: [
        cap("mutate", "image", "generate"),
        cap("read", "task", "task_1", "task-runtime:self:task_1"),
        cap("mutate", "task", "task_1", "task-runtime:self:task_1"),
      ],
    });
    expect(deriveTurnPower(task).metadata).toMatchObject({ taskSelfCapabilityCount: 2, taskSelfTaskId: "task_1" });
    const plain = deriveTurnPower(turnOf(ana.id, chat.id)).metadata;
    expect(plain.taskSelfCapabilityCount).toBeUndefined();
    expect(plain.taskSelfTaskId).toBeUndefined();
  });

  it("records the Console user and organisation of the actor, each only when it has one", () => {
    const chat = chatNamed("120363400000005002@g.us");
    const ana = createContact({ phone: "5511900005002", name: "Ana", status: "allowed" });
    const both = deriveTurnPower(
      turnOf(ana.id, chat.id, { consoleBinding: { consoleUserId: "user_1", consoleOrgId: "org_1" } }),
    ).metadata;
    expect(both).toMatchObject({ consoleUserId: "user_1", consoleOrgId: "org_1" });
    const onlyUser = deriveTurnPower(turnOf(ana.id, chat.id, { consoleBinding: { consoleUserId: "user_1" } })).metadata;
    expect(onlyUser.consoleUserId).toBe("user_1");
    expect(onlyUser.consoleOrgId).toBeUndefined();
    const onlyOrg = deriveTurnPower(turnOf(ana.id, chat.id, { consoleBinding: { consoleOrgId: "org_1" } })).metadata;
    expect(onlyOrg.consoleOrgId).toBe("org_1");
    expect(onlyOrg.consoleUserId).toBeUndefined();
    expect(deriveTurnPower(turnOf(ana.id, chat.id)).metadata.consoleOrgId).toBeUndefined();
  });

  it("withholds break-glass from a person with no overlay, and not from one a chat governs", () => {
    const fullAccess = [cap("admin", "system", "*")];
    const chat = chatNamed("120363400000005003@g.us");
    const ana = createContact({ phone: "5511900005003", name: "Ana", status: "allowed" });
    const ungoverned = deriveTurnPower(turnOf(ana.id, chat.id, { capabilities: fullAccess }));
    expect(has(ungoverned.capabilities, "deny_admin", "system", "*")).toBe(true);
    expect(ungoverned.metadata.actorBreakGlassWithheld).toEqual(expect.arrayContaining(["admin:system:*"]));

    // A chat grant that holds full access never lifts the overlay, so the turn is governed by it and holds break-glass:
    // what the overlay holds is the person's power here, and it is not withheld on top.
    dbEnsureContactChatGrant({
      contactId: ana.id,
      profileSlug: "permission-full-access",
      scopeType: "chat",
      scopeId: chat.id,
    });
    const overlay = resolveContactChatOverlay({ contactId: ana.id, chatId: chat.id });
    const governed = deriveTurnPower(turnOf(ana.id, chat.id, { capabilities: fullAccess, contactOverlay: overlay }));
    // The overlay is the person's whole power here: nothing is withheld on top of it, and nothing is lent beyond it.
    expect(governed.metadata.actorBreakGlassWithheld).toBeUndefined();
    expect(has(governed.capabilities, "deny_admin", "system", "*")).toBe(false);
    expect(governed.metadata).toMatchObject({ userOverlay: "active", actorAuthorizationMode: "user-overlay" });
  });

  it("stamps a relay unrestricted only when its caller's ceiling still covers the agent's own authority", () => {
    const chat = chatNamed("120363400000005004@g.us");
    const ana = createContact({ phone: "5511900005004", name: "Ana", status: "allowed" });
    const relay = (narrowing: ContextCapability[]): RelayCaller => ({
      narrowing,
      unrestricted: true,
      contactId: ana.id,
    });
    // A caller that carries the whole of what the agent holds here: the relay narrows its lineage, not its power.
    const covers = deriveTurnPower(
      turnOf(ana.id, chat.id, { relayCaller: () => relay([cap("mutate", "image", "generate")]) }),
    ).metadata;
    expect(covers).toMatchObject({ relayNarrowing: true, relayCallerUnrestricted: true });
    // A caller that carries less: still a relay of the same kind, but held.
    const reduces = deriveTurnPower(
      turnOf(ana.id, chat.id, { relayCaller: () => relay([cap("read", "task", "task_1")]) }),
    ).metadata;
    expect(reduces.relayNarrowing).toBe(true);
    expect(reduces.relayCallerUnrestricted).toBeUndefined();
  });

  it("keeps the agent's own denies out of the owner's authority, and keeps them in the ceiling of everyone else", () => {
    const agentWithDeny = [
      cap("execute", "executable", "git"),
      cap("mutate", "image", "generate"),
      cap("deny_use", "tool", "WebSearch"),
    ];
    const chat = chatNamed("120363400000005005@g.us");
    const owner = runApprovedBreakGlassGrant("test: owner fixture", () =>
      createContact({ phone: "5511900005005", name: "Owner", status: "allowed", tags: ["permission-owner"] }),
    );
    const ana = createContact({ phone: "5511900005006", name: "Ana", status: "allowed" });
    const ownerPower = deriveTurnPower(
      turnOf(owner.id, chat.id, { capabilities: [cap("mutate", "image", "generate")] }),
    );
    expect(ownerPower.metadata.ownerAuthority).toBe(`contact:${owner.id}`);
    // The agent's own `deny_*` is part of its ceiling, which the owner is not under: kept, it would cut what the owner's
    // own power grants.
    expect(canWithCapabilities(ownerPower.capabilities, "use", "tool", "WebSearch")).toBe(true);
    expect(canWithCapabilities(ownerPower.capabilities, "execute", "executable", "codex")).toBe(true);
    const anaPower = deriveTurnPower(turnOf(ana.id, chat.id, { capabilities: agentWithDeny }));
    expect(anaPower.metadata.ownerAuthority).toBeUndefined();
    // Not the owner: no owner authority, so the agent's ceiling is what cuts her power, not the owner's own.
    expect(anaPower.agentIdentityCapabilities.some((c) => c.permission === "deny_use")).toBe(true);
  });
});
