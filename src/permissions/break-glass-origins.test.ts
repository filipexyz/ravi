// Registers who counts as the owner for a contact status write: these tests block contacts as the local operator.
import "./source/owner-check.js";
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { ContactsCommands } from "../cli/commands/contacts.js";
import { PermissionsCommands } from "../cli/commands/permissions.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { addContactTag, allowContact, blockContact, closeContacts, getContact, upsertContact } from "../contacts.js";
import type { ContextCapability } from "../router/router-db.js";
import { dbUpsertChat } from "../router/router-db.js";
import { dbCreateTagDefinition } from "../tags/index.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbEnsureContactChatGrant } from "./contact-chat-grants.js";
import { contactBreakGlassOrigins, contactBreakGlassReasons } from "./privileged-contact-writes.js";

setDefaultTimeout(20_000);

// The NBA case of 01/12: a blocked contact still held `permission-global-admin`
// through a grant in ANOTHER chat. `contacts approve` from an agent was refused
// with "the contact holds break-glass power (admin:system:*)", and neither the
// refusal nor `permissions list --chat <dm>` nor `materialize` showed where the
// power was. Three agents and a person tried for ~4 h. These tests pin that the
// refusal names the origin and the exact revoke, that `list --to contact:<id>`
// with no scope shows every scope, and that `materialize` shows chat grants,
// while the guard itself refuses exactly what it refused before.

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-break-glass-origins-");
});

afterEach(async () => {
  closeContacts();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function agentCtx(agentId: string, capabilities: string[]): ToolContext {
  const caps: ContextCapability[] = capabilities.map((value) => {
    const [permission, objectType, objectId] = value.split(":");
    return { permission: permission!, objectType: objectType!, objectId: objectId!, source: "test" };
  });
  return {
    contextId: `ctx_${agentId}`,
    agentId,
    sessionKey: `agent:${agentId}:main`,
    sessionName: `${agentId}-main`,
    context: {
      contextId: `ctx_${agentId}`,
      contextKey: `rctx_${agentId}`,
      kind: "agent-runtime",
      agentId,
      sessionKey: `agent:${agentId}:main`,
      sessionName: `${agentId}-main`,
      capabilities: caps,
      createdAt: 0,
    },
  };
}

const ADMIN_AGENT = agentCtx("nba-oraculo-like", ["admin:system:*"]);

function caught(fn: () => unknown): Record<string, unknown> {
  try {
    fn();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error("expected a refusal");
}

/** The NBA shape: legacy admin profile, granted in a group, contact then blocked. */
function seedNbaCase() {
  dbCreateTagDefinition({
    slug: "permission-global-admin",
    label: "Global admin (legacy)",
    kind: "system",
    source: "permissions",
    metadata: { permissions: { capabilities: ["admin:system:*"] } },
  });
  dbCreateTagDefinition({
    slug: "permission-diretoria",
    label: "Diretoria",
    kind: "system",
    source: "permissions",
    metadata: { permissions: { capabilities: ["use:tool:Read"] } },
  });
  upsertContact("5511900008101", "Gustavo-like");
  allowContact("5511900008101");
  const contact = getContact("5511900008101")!;
  const devGroup = dbUpsertChat({
    channel: "whatsapp",
    instanceId: "main",
    platformChatId: "nba-dev-group-like",
    chatType: "group",
    title: "Workspace Dev",
  });
  const dm = dbUpsertChat({
    channel: "whatsapp",
    instanceId: "main",
    platformChatId: "nba-dm-like",
    chatType: "dm",
    title: "DM",
  });
  const admin = dbEnsureContactChatGrant({
    contactId: contact.id,
    profileSlug: "permission-global-admin",
    scopeType: "chat",
    scopeId: devGroup.id,
  }).grant;
  dbEnsureContactChatGrant({
    contactId: contact.id,
    profileSlug: "permission-diretoria",
    scopeType: "chat",
    scopeId: dm.id,
  });
  blockContact("5511900008101");
  return { contact, devGroup, dm, adminGrantId: admin.id };
}

describe("the break-glass refusal says where the power is", () => {
  it("names the grant, its chat and profile, and the exact revoke, for a blocked contact", () => {
    const { contact, devGroup, adminGrantId } = seedNbaCase();
    upsertContact("5511900008199", "Operator-like");
    allowContact("5511900008199");
    addContactTag("5511900008199", "permission-owner");

    const error = runWithContext(ADMIN_AGENT, () =>
      caught(() => new ContactsCommands().approve(contact.id, undefined, undefined, true)),
    );
    expect(error).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED", exitCode: 3 });
    const revoke = `ravi permissions deny permission-global-admin --to contact:${contact.id} --chat ${devGroup.id} --apply`;
    expect(String(error.message)).toContain(`grant ${adminGrantId}: permission-global-admin in chat:${devGroup.id}`);
    expect(String(error.message)).toContain("admin:system:*");
    const advice = String(error.suggestedAction);
    expect(advice).toContain(revoke);
    // Revoking is a person's decision, never a retry step (review N1 on #1188).
    expect(advice).toContain("Do not revoke this on your own");
    expect(advice).toContain("Ask them first. Only if they explicitly want that power removed");
    // The revoke is the owner's write; another agent turn is refused (review of #1565, round 8 N2).
    expect(advice).toContain("another agent turn is refused");
    // The grant is the only one in the dev group: revoking it widens access there.
    expect(advice).toContain(`last contact grant in chat:${devGroup.id}`);
    expect(advice).toContain("WIDENS access");
    // The owner's identity stays out of the free text (review N2 on #1188).
    const owner = getContact("5511900008199")!;
    for (const text of [String(error.message), advice]) {
      expect(text).not.toContain("Operator-like");
      expect(text).not.toContain(owner.id);
    }
    const details = error.details as {
      suggestions: string[];
      refusal: { origins: Array<Record<string, unknown>>; ownerContacts?: string[]; revokeNeedsDecision?: boolean };
    };
    expect(details.suggestions).toEqual([revoke]);
    expect(details.refusal.ownerContacts).toEqual([`contact:${owner.id}`]);
    expect(details.refusal.revokeNeedsDecision).toBe(true);
    expect(details.refusal.origins).toEqual([
      {
        contact: `contact:${contact.id}`,
        source: "contact-chat-grant",
        profile: "permission-global-admin",
        scope: `chat:${devGroup.id}`,
        grantId: adminGrantId,
        reasons: ["admin:system:*"],
        widensChatAccess: true,
      },
    ]);
    // The grant without break-glass is not an origin.
    expect(contactBreakGlassOrigins(contact.id)).toHaveLength(1);
  });

  it("does not warn about widening when another contact grant still governs the chat", () => {
    const { contact, devGroup } = seedNbaCase();
    upsertContact("5511900008104", "Other member");
    allowContact("5511900008104");
    dbEnsureContactChatGrant({
      contactId: getContact("5511900008104")!.id,
      profileSlug: "permission-diretoria",
      scopeType: "chat",
      scopeId: devGroup.id,
    });
    const error = runWithContext(ADMIN_AGENT, () =>
      caught(() => new ContactsCommands().approve(contact.id, undefined, undefined, true)),
    );
    expect(String(error.suggestedAction)).not.toContain("WIDENS access");
    const origins = (error.details as { refusal: { origins: Array<Record<string, unknown>> } }).refusal.origins;
    expect(origins[0]?.widensChatAccess).toBeUndefined();
  });

  it("the revoke it names is what unblocks the approval, and nothing else changed", () => {
    const { contact, devGroup } = seedNbaCase();
    // Operator terminal (no agent context) runs the revoke the refusal printed.
    new PermissionsCommands().deny(
      "permission-global-admin",
      `contact:${contact.id}`,
      devGroup.id,
      undefined,
      false,
      true,
      true,
    );
    expect(contactBreakGlassReasons(contact.id)).toEqual([]);
    // The break-glass refusal is gone; the contact still holds other grants, so its activation stays the owner's
    // (review of #1565, round 7), and an agent never lifts a block either.
    runWithContext(ADMIN_AGENT, () => {
      const refusal = caught(() => new ContactsCommands().approve(contact.id, undefined, undefined, true));
      expect(String(refusal.message)).not.toContain("break-glass");
      expect(["FULL_ACCESS_APPROVAL_REQUIRED", "OWNER_REQUIRED_TO_UNBLOCK"]).toContain(String(refusal.code));
    });
    expect(getContact(contact.id)?.status).toBe("blocked");
    // The operator at the terminal (the owner) lifts it.
    new ContactsCommands().approve(contact.id, undefined, undefined, true);
    expect(getContact(contact.id)?.status).toBe("allowed");
  });

  it("a global admin tag is an origin with the --force revoke", () => {
    upsertContact("5511900008102", "Dormant tag admin", "pending");
    addContactTag("5511900008102", "permission-admin");
    const contact = getContact("5511900008102")!;
    const error = runWithContext(ADMIN_AGENT, () => caught(() => new ContactsCommands().allow(contact.id, true)));
    expect(error).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
    expect((error.details as { suggestions: string[] }).suggestions).toEqual([
      `ravi permissions deny permission-admin --to contact:${contact.id} --force --apply`,
    ]);
    expect(String(error.message)).toContain("tag permission-admin (global)");
    // The printed revoke works: the operator runs it, the agent's approval then passes.
    new PermissionsCommands().deny("permission-admin", `contact:${contact.id}`, undefined, undefined, true, true, true);
    expect(contactBreakGlassReasons(contact.id)).toEqual([]);
    runWithContext(ADMIN_AGENT, () => {
      new ContactsCommands().allow(contact.id, true);
    });
    expect(getContact(contact.id)?.status).toBe("allowed");
  });

  it("a contact that holds only a narrow grant is not break-glass, and its activation is the owner's (round 7)", () => {
    dbCreateTagDefinition({
      slug: "permission-reader",
      label: "Reader",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:Read"] } },
    });
    upsertContact("5511900008103", "Plain", "pending");
    const contact = getContact("5511900008103")!;
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "plain-chat",
      chatType: "group",
    });
    dbEnsureContactChatGrant({
      contactId: contact.id,
      profileSlug: "permission-reader",
      scopeType: "chat",
      scopeId: chat.id,
    });
    expect(contactBreakGlassOrigins(contact.id)).toEqual([]);
    const refusal = runWithContext(ADMIN_AGENT, () =>
      caught(() => new ContactsCommands().approve(contact.id, undefined, undefined, true)),
    );
    expect(refusal).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
    expect(String(refusal.message)).not.toContain("break-glass");
    expect(getContact(contact.id)?.status).toBe("pending");
    new ContactsCommands().approve(contact.id, undefined, undefined, true);
    expect(getContact(contact.id)?.status).toBe("allowed");
  });
});

describe("the diagnostics the refusal points at show the grant", () => {
  it("permissions list --to contact:<id> with no scope lists every scope, with the revoke hint", () => {
    const { contact, devGroup, dm } = seedNbaCase();
    const payload = new PermissionsCommands().list(
      `contact:${contact.id}`,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(payload.everyScope).toBe(true);
    expect(payload.grants.map((grant) => `${grant.profile}@${grant.scope}`).sort()).toEqual(
      [`permission-diretoria@chat:${dm.id}`, `permission-global-admin@chat:${devGroup.id}`].sort(),
    );
    expect(payload.scopes.map((scope) => scope.label).sort()).toEqual([`chat:${dm.id}`, `chat:${devGroup.id}`].sort());
    expect(payload.confirmation.message).toContain("in every scope");
    const hints = payload.hints.join("\n");
    expect(hints).toContain(
      `ravi permissions deny permission-global-admin --to contact:${contact.id} --chat ${devGroup.id} --apply`,
    );
    expect(hints).toContain("decision of the person responsible");
  });

  it("permissions list --chat <dm> still shows one chat, and no --to keeps the scope required", () => {
    const { contact, dm } = seedNbaCase();
    const payload = new PermissionsCommands().list(
      `contact:${contact.id}`,
      dm.id,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(payload.everyScope).toBeUndefined();
    expect(payload.grants.map((grant) => grant.profile)).toEqual(["permission-diretoria"]);
    const error = caught(() =>
      new PermissionsCommands().list(undefined, undefined, undefined, false, undefined, undefined, undefined, true),
    );
    expect(JSON.stringify(error)).toContain("CHAT_SCOPE_REQUIRED");
  });

  it("permissions materialize of a contact shows its grants in chats and the break-glass they carry", () => {
    const { contact, devGroup, adminGrantId } = seedNbaCase();
    const payload = new PermissionsCommands().materialize("contact", contact.id, true) as {
      capabilities: unknown[];
      chatGrants?: Array<Record<string, unknown>>;
    };
    // Blocked: no global capabilities, which is what misled everyone.
    expect(payload.capabilities).toEqual([]);
    expect(payload.chatGrants).toContainEqual({
      grantId: adminGrantId,
      profile: "permission-global-admin",
      scope: `chat:${devGroup.id}`,
      scopeType: "chat",
      capabilities: ["admin:system:*"],
      breakGlass: ["admin:system:*"],
    });
    const agentPayload = new PermissionsCommands().materialize("agent", "main", true) as { chatGrants?: unknown };
    expect(agentPayload.chatGrants).toBeUndefined();
  });
});
