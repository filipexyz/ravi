import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runWithContext, type ToolContext } from "../../cli/context.js";
import { ContactsCommands } from "../../cli/commands/contacts.js";
import {
  addContactTag,
  allowContact,
  blockContact,
  closeContacts,
  createContact,
  deleteContact,
  ensureContactFromInbound,
  getContact,
  getContactDetails,
  unlinkContactIdentity,
  updateContact,
  upsertContact,
} from "../../contacts.js";
import type { ContextCapability } from "../../router/router-db.js";
import { dbSetSetting } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateTagDefinition } from "../../tags/index.js";
import { applyBlockRevocation, planBlockRevocation } from "./block-revocation.js";
import { dbEnsureContactChatGrant, dbListContactChatGrants } from "../contact-chat-grants.js";

setDefaultTimeout(20_000);

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-block-policy-");
  ownerContactId = createContact({
    phone: "5511900008100",
    name: "Dona",
    status: "allowed",
    tags: ["permission-owner"],
  }).id;
  const breno = createContact({ phone: "5511900008101", name: "Breno", status: "allowed" });
  OWNER = ctx(["admin:system:*"], ownerContactId, false, { directHumanTurn: true });
  ADMIN_NOT_OWNER = ctx(["admin:system:*"], breno.id, false, { directHumanTurn: true });
  dbCreateTagDefinition({
    slug: "permission-chat-reader",
    label: "chat reader",
    kind: "system",
    source: "permissions",
    metadata: { permissions: { capabilities: ["view:chat:*"] } },
  });
});

afterEach(async () => {
  closeContacts();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function ctx(
  capabilities: string[],
  actorContactId?: string,
  projected = false,
  extraMetadata: Record<string, unknown> = {},
): ToolContext {
  const caps: ContextCapability[] = capabilities.map((value) => {
    const [permission, objectType, objectId] = value.split(":");
    return { permission: permission!, objectType: objectType!, objectId: objectId!, source: "test" };
  });
  return {
    contextId: "ctx_block",
    agentId: "crm",
    sessionKey: "agent:crm:main",
    sessionName: "crm-main",
    context: {
      contextId: "ctx_block",
      contextKey: "rctx_block",
      kind: "agent-runtime",
      agentId: "crm",
      sessionKey: "agent:crm:main",
      sessionName: "crm-main",
      capabilities: caps,
      ...(actorContactId
        ? {
            metadata: {
              actorPrincipal: `contact:${actorContactId}`,
              ...(projected ? { actorProjection: { source: "thread" } } : {}),
              ...extraMetadata,
            },
          }
        : {}),
      createdAt: 0,
    },
  };
}

const LIMITED = ctx(["mutate:contacts:*", "write_contacts:system:*"]);
let ownerContactId = "";
let OWNER: ToolContext;
// A contact that holds admin:system:* through a chat-scoped full-access grant is not the owner.
let ADMIN_NOT_OWNER: ToolContext;

function seed(phone: string, name: string) {
  upsertContact(phone, name);
  allowContact(phone);
  const contact = getContact(phone);
  if (!contact) throw new Error("seed failed");
  return contact;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe("there is no switch: a stale value of the retired setting changes nothing", () => {
  it("a limited turn cannot block and the block takes the access, even with the old setting written as off", () => {
    dbSetSetting("permissions.block.revokes", "off");
    const contact = seed("5511900008201", "Pedro");
    dbEnsureContactChatGrant({
      contactId: contact.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_a",
    });
    runWithContext(LIMITED, () => {
      expect(codeOf(() => blockContact(contact.phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
    expect(getContact(contact.phone)?.status).toBe("allowed");
    runWithContext(OWNER, () => {
      const plan = planBlockRevocation(contact.id);
      expect(plan.grants).toHaveLength(1);
      applyBlockRevocation(plan, contact.phone);
      blockContact(contact.phone);
    });
    expect(getContact(contact.phone)?.status).toBe("blocked");
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(0);
  });
});

describe("blocking takes the access away", () => {
  it("plans and applies the removal of every chat grant and permission tag, idempotently", () => {
    const contact = seed("5511900008202", "Pedro");
    dbEnsureContactChatGrant({
      contactId: contact.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_a",
    });
    dbEnsureContactChatGrant({
      contactId: contact.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_b",
    });
    addContactTag(contact.phone, "permission-chat-reader");
    const plan = planBlockRevocation(contact.id);
    expect(plan.grants).toHaveLength(2);
    expect(plan.tags).toEqual(["permission-chat-reader"]);

    const first = applyBlockRevocation(plan, contact.phone);
    expect(first).toMatchObject({ grantsRevoked: 2, tagsRemoved: 1 });
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(0);
    expect(getContactDetails(contact.id)?.policy?.tags ?? []).not.toContain("permission-chat-reader");

    // A run that stopped half way is finished by running it again.
    const second = applyBlockRevocation(plan, contact.phone);
    expect(second.grantsRevoked).toBe(0);
  });

  it("the block command previews with --dry-run and applies by default", () => {
    const contact = seed("5511900008203", "Pedro");
    dbEnsureContactChatGrant({
      contactId: contact.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_a",
    });
    const commands = new ContactsCommands();
    runWithContext(OWNER, () => {
      expect(codeOf(() => commands.block(contact.id, true, true))).toBe("WRITE_REQUIRES_EXECUTE");
    });
    expect(getContact(contact.phone)?.status).toBe("allowed");
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(1);

    runWithContext(OWNER, () => commands.block(contact.id, true));
    expect(getContact(contact.phone)?.status).toBe("blocked");
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(0);
  });
});

describe("only the owner blocks, and the owner is never blocked", () => {
  it("refuses a limited turn blocking", () => {
    const contact = seed("5511900008204", "Pedro");
    runWithContext(LIMITED, () => {
      expect(codeOf(() => blockContact(contact.phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
    expect(getContact(contact.phone)?.status).toBe("allowed");
  });

  it("a refused block through the command leaves nothing half done: the grants stay and the contact stays allowed", () => {
    const contact = seed("5511900008216", "Pedro");
    dbEnsureContactChatGrant({
      contactId: contact.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_a",
    });
    runWithContext(LIMITED, () => {
      expect(codeOf(() => new ContactsCommands().block(contact.phone, true))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
    // The judgement runs BEFORE the access is taken away: a refusal that came after would have revoked the grant.
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(1);
    expect(getContact(contact.phone)?.status).toBe("allowed");
  });

  it("refuses a limited turn blocking a contact that is already blocked: that block would still take its access away", () => {
    const contact = seed("5511900008217", "Pedro");
    runWithContext(OWNER, () => blockContact(contact.phone));
    dbEnsureContactChatGrant({
      contactId: contact.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_a",
    });
    runWithContext(LIMITED, () => {
      expect(codeOf(() => new ContactsCommands().block(contact.phone, true))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(1);
  });

  it("refuses to block the installation owner, even for the owner", () => {
    const owner = getContact(ownerContactId)!;
    runWithContext(OWNER, () => {
      expect(codeOf(() => blockContact(owner.phone))).toBe("OWNER_PROTECTED");
    });
    expect(getContact(owner.phone)?.status).toBe("allowed");
  });
});

describe("only the owner lifts a block, through every door", () => {
  function blocked(phone: string) {
    const contact = seed(phone, "Pedro");
    runWithContext(OWNER, () => blockContact(contact.phone));
    expect(getContact(contact.phone)?.status).toBe("blocked");
    return contact;
  }

  it("allow", () => {
    const contact = blocked("5511900008211");
    runWithContext(LIMITED, () => {
      expect(codeOf(() => allowContact(contact.phone))).toBe("OWNER_REQUIRED_TO_UNBLOCK");
    });
    expect(getContact(contact.phone)?.status).toBe("blocked");
  });

  it("approve and the status written by an update", () => {
    const contact = blocked("5511900008212");
    const commands = new ContactsCommands();
    runWithContext(LIMITED, () => {
      expect(codeOf(() => commands.approve(contact.id, undefined, undefined, true))).toBe("OWNER_REQUIRED_TO_UNBLOCK");
      expect(codeOf(() => updateContact(contact.id, { status: "allowed" }))).toBe("OWNER_REQUIRED_TO_UNBLOCK");
      expect(codeOf(() => updateContact(contact.id, { status: "pending" }))).toBe("OWNER_REQUIRED_TO_UNBLOCK");
    });
    expect(getContact(contact.phone)?.status).toBe("blocked");
  });

  it("unlinking and linking an identity of a blocked contact", () => {
    const contact = blocked("5511900008213");
    const details = getContactDetails(contact.id);
    const identityId = details?.platformIdentities[0]?.id;
    expect(identityId).toBeTruthy();
    expect(codeOf(() => unlinkContactIdentity(identityId!))).toBe("IDENTITY_OF_BLOCKED_CONTACT");
    runWithContext(OWNER, () => {
      expect(codeOf(() => new ContactsCommands().link(contact.id, "slack", "U123", undefined, undefined, true))).toBe(
        "IDENTITY_OF_BLOCKED_CONTACT",
      );
    });
  });

  it("merging into or out of a blocked contact", () => {
    const contact = blocked("5511900008216");
    const other = seed("5511900008217", "Outro");
    runWithContext(ADMIN_NOT_OWNER, () => {
      const commands = new ContactsCommands();
      expect(codeOf(() => commands.merge(other.id, contact.id, true, true))).toBe("IDENTITY_OF_BLOCKED_CONTACT");
      expect(codeOf(() => commands.merge(contact.id, other.id, true, true))).toBe("IDENTITY_OF_BLOCKED_CONTACT");
    });
  });

  it("the owner can lift it", () => {
    const contact = blocked("5511900008214");
    runWithContext(OWNER, () => allowContact(contact.phone));
    expect(getContact(contact.phone)?.status).toBe("allowed");
  });
});

describe("holding admin:system:* is not being the owner", () => {
  it("a contact with a chat-scoped full-access grant cannot block or lift a block", () => {
    const victim = seed("5511900008301", "Pedro");
    runWithContext(ADMIN_NOT_OWNER, () => {
      expect(codeOf(() => blockContact(victim.phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
    runWithContext(OWNER, () => blockContact(victim.phone));
    runWithContext(ADMIN_NOT_OWNER, () => {
      expect(codeOf(() => allowContact(victim.phone))).toBe("OWNER_REQUIRED_TO_UNBLOCK");
    });
    expect(getContact(victim.phone)?.status).toBe("blocked");
  });

  it("the local operator, with no turn, is the owner", () => {
    const victim = seed("5511900008302", "Pedro");
    blockContact(victim.phone);
    allowContact(victim.phone);
    expect(getContact(victim.phone)?.status).toBe("allowed");
  });

  it("a turn with no contact actor is refused even with admin", () => {
    const victim = seed("5511900008303", "Pedro");
    runWithContext(ctx(["admin:system:*"]), () => {
      expect(codeOf(() => blockContact(victim.phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
  });
});

describe("the other doors out of a block", () => {
  function blockedContact(phone: string) {
    const contact = seed(phone, "Pedro");
    runWithContext(OWNER, () => blockContact(contact.phone));
    return contact;
  }

  it("removing a blocked contact is refused, so the person cannot come back as a new one", () => {
    const contact = blockedContact("5511900008311");
    expect(codeOf(() => deleteContact(contact.phone))).toBe("IDENTITY_OF_BLOCKED_CONTACT");
    expect(getContact(contact.phone)?.status).toBe("blocked");
  });

  it("an inbound message never lifts a block", () => {
    const contact = blockedContact("5511900008312");
    ensureContactFromInbound({
      channel: "whatsapp",
      platformSenderId: "5511900008312",
      contactIdentity: "5511900008312",
      intakeMode: "allowed",
    } as never);
    expect(getContact(contact.phone)?.status).toBe("blocked");
  });

  it("the owner merges a blocked contact and the result stays blocked and holds no access", () => {
    const contact = blockedContact("5511900008313");
    const other = seed("5511900008314", "Outro");
    dbEnsureContactChatGrant({
      contactId: other.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_z",
    });
    runWithContext(ADMIN_NOT_OWNER, () => {
      // Both rules refuse it: the block keeps the identities, and the other contact's grant is its authority (#1565).
      expect(["IDENTITY_OF_BLOCKED_CONTACT", "FULL_ACCESS_APPROVAL_REQUIRED"]).toContain(
        String(codeOf(() => new ContactsCommands().merge(other.id, contact.id, true, true))),
      );
    });
    runWithContext(OWNER, () => new ContactsCommands().merge(other.id, contact.id, true, true));
    expect(getContact(contact.phone)?.status).toBe("blocked");
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(0);

    // The blocked contact merged INTO an allowed one: the survivor ends blocked, with none of the access.
    const third = seed("5511900008315", "Terceiro");
    dbEnsureContactChatGrant({
      contactId: third.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_y",
    });
    const fourth = seed("5511900008316", "Quarto");
    runWithContext(OWNER, () => blockContact(fourth.phone));
    runWithContext(OWNER, () => new ContactsCommands().merge(fourth.id, third.id, true, true));
    expect(getContact(third.phone)?.status).toBe("blocked");
    expect(dbListContactChatGrants({ contactId: third.id })).toHaveLength(0);
  });
});

describe("merging a blocked contact and the owner", () => {
  it("the owner contact survives with its mark and status when a blocked duplicate merges into it", () => {
    const duplicate = seed("5511900008401", "Dona duplicada");
    runWithContext(OWNER, () => blockContact(duplicate.phone));
    const owner = getContact(ownerContactId)!;
    // Merging the owner contact's own identities is a terminal act (break-glass): no turn, the local operator.
    new ContactsCommands().merge(duplicate.id, owner.id, true, true);
    const survivor = getContact(owner.phone);
    expect(survivor?.status).toBe("allowed");
    expect(getContactDetails(owner.id)?.policy?.tags ?? []).toContain("permission-owner");
  });

  it("refuses to fold the owner contact into a blocked one, and merges nothing", () => {
    const blockedOne = seed("5511900008402", "Bloqueado");
    runWithContext(OWNER, () => blockContact(blockedOne.phone));
    const owner = getContact(ownerContactId)!;
    expect(codeOf(() => new ContactsCommands().merge(owner.id, blockedOne.id, true, true))).toBe("OWNER_PROTECTED");
    expect(getContact(owner.phone)?.status).toBe("allowed");
    expect(getContact(blockedOne.phone)?.status).toBe("blocked");
  });

  it("a thread that only carries the owner's identity does not count as the owner", () => {
    const victim = seed("5511900008403", "Pedro");
    runWithContext(ctx(["admin:system:*"], ownerContactId, true), () => {
      expect(codeOf(() => blockContact(victim.phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
    runWithContext(ctx(["admin:system:*"], ownerContactId, false, { directHumanTurn: true }), () =>
      blockContact(victim.phone),
    );
    expect(getContact(victim.phone)?.status).toBe("blocked");
  });
});

describe("the owner cannot be forged through a context someone else issued", () => {
  it("a child context that carries the owner's identity is not the owner (context issue --with-session-actor)", () => {
    const victim = seed("5511900008501", "Pedro");
    runWithContext(OWNER, () => blockContact(victim.phone));
    // Step by step: a holder of admin:system:* (not the owner) issues a child on the owner's session with the owner's
    // actor projected; the host sets parentContextId and identityDelegation on it.
    const forged = ctx(["admin:system:*"], ownerContactId, false, {
      actorResolution: "resolved",
      parentContextId: "ctx_parent_of_the_issuer",
      identityDelegation: { agentId: "main", sessionKey: "agent:main:main", sessionName: "main" },
    });
    runWithContext(forged, () => {
      expect(codeOf(() => allowContact(victim.phone))).toBe("OWNER_REQUIRED_TO_UNBLOCK");
      expect(codeOf(() => blockContact(seed("5511900008502", "Outro").phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
    expect(getContact(victim.phone)?.status).toBe("blocked");
  });

  it("a child that only has a parent (no delegation) is not the owner either", () => {
    const victim = seed("5511900008503", "Pedro");
    runWithContext(ctx(["admin:system:*"], ownerContactId, false, { parentContextId: "ctx_parent" }), () => {
      expect(codeOf(() => blockContact(victim.phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
  });
});

describe("the owner is only a direct human turn stamped by the host (positive allowlist)", () => {
  const ADMIN = ["admin:system:*"];
  // Every path that carries the owner's identity but is not the owner typing. None of them holds the stamp.
  const NOT_DIRECT: Array<[string, Record<string, unknown>]> = [
    ["a relay of the owner's request", { relayNarrowing: true, relayCallerContactId: "owner" }],
    ["a thread opened by a work handoff", { relayNarrowing: true, turnOrigin: { producer: "session-relay" } }],
    ["a cron the owner created", { actorResolution: "resolved", cronJobId: "job-1" }],
    ["a trigger the owner created", { actorResolution: "resolved", triggerId: "trg-1" }],
    ["a child context somebody issued", { parentContextId: "ctx_parent" }],
    ["a delegation to the owner's session", { identityDelegation: { agentId: "main" } }],
    ["a projection of the owner's actor", { actorProjection: { source: "thread" } }],
    ["a context that merely names the owner", {}],
  ];

  for (const [label, metadata] of NOT_DIRECT) {
    it(`${label} is not the owner`, () => {
      const victim = seed(`55119000087${NOT_DIRECT.findIndex(([name]) => name === label)}1`, "Pedro");
      runWithContext(ctx(ADMIN, ownerContactId, false, metadata), () => {
        expect(codeOf(() => blockContact(victim.phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
      });
      expect(getContact(victim.phone)?.status).toBe("allowed");
    });
  }

  it("control: the same owner with the host's stamp blocks", () => {
    const victim = seed("5511900008799", "Pedro");
    runWithContext(ctx(ADMIN, ownerContactId, false, { directHumanTurn: true }), () => blockContact(victim.phone));
    expect(getContact(victim.phone)?.status).toBe("blocked");
  });

  it("a stamp on a child context does not make it the owner", () => {
    const victim = seed("5511900008798", "Pedro");
    runWithContext(ctx(ADMIN, ownerContactId, false, { directHumanTurn: true, parentContextId: "ctx_parent" }), () => {
      expect(codeOf(() => blockContact(victim.phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
  });
});
