// Registers who counts as the owner for a status write: the terminal test below blocks as the local operator.
import "../permissions/source/owner-check.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  addContactTag,
  allowContact,
  blockContact,
  closeContacts,
  getContact,
  listContactEvents,
  removeContactTag,
  setContactReplyMode,
  setOptOut,
  updateContact,
  upsertContact,
} from "../contacts.js";
import { grantContactProfile } from "../permissions/apply-grant.js";
import { setInteractiveTerminalProbeForTests } from "../permissions/break-glass.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { resolveContactPolicyActor } from "./contact-policy-actor.js";
import { runWithContext, type ToolContext } from "./context.js";

let stateDir: string | null = null;

function turn(metadata: Record<string, unknown>, extra: Partial<ToolContext> = {}): ToolContext {
  return {
    contextId: "ctx_turn",
    agentId: "nba-admin",
    sessionKey: "agent:nba-admin:whatsapp:group:grp1",
    sessionName: "nba-admin-grupo",
    source: { channel: "whatsapp", accountId: "nba", chatId: "grp1", canonicalChatId: "chat_grp1" },
    context: {
      contextId: "ctx_turn",
      contextKey: "rctx_turn",
      kind: "turn-runtime",
      agentId: "nba-admin",
      capabilities: [],
      metadata,
      createdAt: 0,
    },
    ...extra,
  };
}

function policyEvents(contactId: string, type: string) {
  return listContactEvents(contactId, { limit: 50 }).items.filter((event) => event.eventType === type);
}

describe("contact policy events name who changed the policy", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-contact-policy-actor-");
  });
  afterEach(async () => {
    closeContacts();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("an agent turn written by a verified person records that person as the actor, with the agent as provenance", () => {
    upsertContact("5511999990001", "Alvo", "allowed", "manual");
    const target = getContact("5511999990001")!;

    runWithContext(turn({ actorPrincipal: "contact:person_raphael" }), () => {
      updateContact(target.id, { status: "pending" }, resolveContactPolicyActor());
      updateContact(target.id, { allowedAgents: [] }, resolveContactPolicyActor());
    });

    const [status] = policyEvents(target.id, "policy.status_changed").filter(
      (event) => (event.payload as { status?: string }).status === "pending",
    );
    expect(status).toMatchObject({
      actorType: "contact",
      actorId: "person_raphael",
      sessionKey: "agent:nba-admin:whatsapp:group:grp1",
    });
    expect(status!.evidence).toMatchObject({ via: "runtime-turn", executorAgentId: "nba-admin" });

    const [agents] = policyEvents(target.id, "policy.allowed_agents_changed");
    expect(agents).toMatchObject({ actorType: "contact", actorId: "person_raphael" });
  });

  it("covers the whole class: status, reply mode, opt-out, allowed agents and tag add/remove", () => {
    upsertContact("5511999990002", "Alvo2", "pending", "manual");
    const target = getContact("5511999990002")!;

    runWithContext(turn({ actorPrincipal: "contact:person_raphael" }), () => {
      const actor = resolveContactPolicyActor();
      allowContact(target.id, actor);
      setContactReplyMode(target.id, "mention", actor);
      setOptOut(target.id, true, actor);
      addContactTag(target.id, "vip", actor);
      removeContactTag(target.id, "vip", actor);
    });

    for (const type of [
      "policy.status_changed",
      "policy.reply_mode_changed",
      "policy.opt_out_changed",
      "profile.tag_added",
      "profile.tag_removed",
    ]) {
      const events = policyEvents(target.id, type).filter((event) => event.actorId === "person_raphael");
      expect(events.length, type).toBeGreaterThan(0);
      expect(events[0]!.actorType, type).toBe("contact");
    }
  });

  it("a relay a person's turn produced still names that person", () => {
    upsertContact("5511999990003", "Alvo3", "allowed", "manual");
    const target = getContact("5511999990003")!;

    runWithContext(turn({ relayCallerContactId: "person_relay" }), () => {
      updateContact(target.id, { status: "pending" }, resolveContactPolicyActor());
    });

    const events = policyEvents(target.id, "policy.status_changed").filter(
      (event) => (event.payload as { status?: string }).status === "pending",
    );
    expect(events[0]).toMatchObject({ actorType: "contact", actorId: "person_relay" });
    expect(events[0]!.evidence).toMatchObject({ relayCallerContactId: "person_relay" });
  });

  it("an agent turn no person wrote records the agent", () => {
    upsertContact("5511999990004", "Alvo4", "allowed", "manual");
    const target = getContact("5511999990004")!;

    runWithContext(turn({}), () => {
      updateContact(target.id, { status: "pending" }, resolveContactPolicyActor());
    });

    const events = policyEvents(target.id, "policy.status_changed").filter(
      (event) => (event.payload as { status?: string }).status === "pending",
    );
    expect(events[0]).toMatchObject({ actorType: "agent", actorId: "nba-admin" });
  });

  it("an interactive terminal is the operator; a daemon-internal caller that passes nothing stays system", () => {
    upsertContact("5511999990005", "Alvo5", "allowed", "manual");
    const target = getContact("5511999990005")!;

    const restore = setInteractiveTerminalProbeForTests(() => true);
    try {
      expect(resolveContactPolicyActor()).toMatchObject({ actorType: "user", actorId: null });
      blockContact(target.id, resolveContactPolicyActor());
    } finally {
      restore();
    }
    allowContact(target.id);

    const events = policyEvents(target.id, "policy.status_changed");
    const blocked = events.find((event) => (event.payload as { status?: string }).status === "blocked");
    const allowed = events.find(
      (event) =>
        (event.payload as { status?: string; previousStatus?: string }).status === "allowed" &&
        (event.payload as { previousStatus?: string }).previousStatus === "blocked",
    );
    expect(blocked).toMatchObject({ actorType: "user", actorId: null });
    expect(allowed).toMatchObject({ actorType: "system", actorId: null });
  });

  it("never reads the actor from text or from environment values the shell could change", () => {
    const previous = process.env.RAVI_CONTACT_ID;
    process.env.RAVI_CONTACT_ID = "person_forged";
    try {
      runWithContext(turn({ actorPrincipal: "contact:person_real" }), () => {
        expect(resolveContactPolicyActor()).toMatchObject({ actorType: "contact", actorId: "person_real" });
      });
    } finally {
      if (previous === undefined) delete process.env.RAVI_CONTACT_ID;
      else process.env.RAVI_CONTACT_ID = previous;
    }
  });

  it("a non-interactive caller with no runtime turn (a script, the default credential) is not recorded as a person", () => {
    const restore = setInteractiveTerminalProbeForTests(() => false);
    try {
      expect(resolveContactPolicyActor()).toMatchObject({ actorType: "system", actorId: null });
      runWithContext({ contextOrigin: "default-credential" }, () => {
        expect(resolveContactPolicyActor()).toMatchObject({ actorType: "system", actorId: null });
      });
    } finally {
      restore();
    }
  });

  it("name and email changes carry the actor like the policy events", () => {
    upsertContact("5511999990006", "Alvo6", "allowed", "manual");
    const target = getContact("5511999990006")!;

    runWithContext(turn({ actorPrincipal: "contact:person_raphael" }), () => {
      updateContact(target.id, { name: "Novo Nome", email: "novo@example.com" }, resolveContactPolicyActor());
    });

    for (const type of ["profile.name_changed", "profile.email_changed"]) {
      const [event] = policyEvents(target.id, type);
      expect(event, type).toMatchObject({ actorType: "contact", actorId: "person_raphael" });
    }
  });

  it("the global permission profile tag a grant applies names who applied it", () => {
    upsertContact("5511999990007", "Alvo7", "allowed", "manual");
    const target = getContact("5511999990007")!;

    const result = grantContactProfile({
      contactId: target.id,
      profile: "permission-chat-admin",
      scope: { type: "global" },
      createdBy: "permissions.allow",
      policyActor: { actorType: "contact", actorId: "person_approver", evidence: { via: "permissions.request" } },
    });
    expect(result.status).toBe("applied");

    const [tagged] = policyEvents(target.id, "profile.tag_added");
    expect(tagged).toMatchObject({ actorType: "contact", actorId: "person_approver" });
    expect(tagged!.evidence).toMatchObject({ via: "permissions.request" });
  });
});
