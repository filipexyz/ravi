import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { ContactsCommands } from "../cli/commands/contacts.js";
import {
  addContactTag,
  allowContact,
  blockContact,
  closeContacts,
  createContact,
  getContact,
  getContactDetails,
  unlinkContactIdentity,
  updateContact,
  upsertContact,
} from "../contacts.js";
import type { ContextCapability } from "../router/router-db.js";
import { dbDeleteSetting, dbSetSetting } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbCreateTagDefinition } from "../tags/index.js";
import { BLOCK_REVOKES_SETTING } from "./block-policy.js";
import { applyBlockRevocation, planBlockRevocation } from "./block-revocation.js";
import { dbEnsureContactChatGrant, dbListContactChatGrants } from "./contact-chat-grants.js";

setDefaultTimeout(20_000);

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-block-policy-");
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

function ctx(capabilities: string[]): ToolContext {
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
      createdAt: 0,
    },
  };
}

const LIMITED = ctx(["mutate:contacts:*", "write_contacts:system:*"]);
const OWNER = ctx(["admin:system:*"]);

function seed(phone: string, name: string) {
  upsertContact(phone, name);
  allowContact(phone);
  const contact = getContact(phone);
  if (!contact) throw new Error("seed failed");
  return contact;
}

function flagOn() {
  dbSetSetting(BLOCK_REVOKES_SETTING, "on");
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe("with permissions.block.revokes off, nothing changes", () => {
  it("lets a limited turn block and unblock, and leaves the access on the contact", () => {
    const contact = seed("5511900008201", "Pedro");
    dbEnsureContactChatGrant({
      contactId: contact.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_a",
    });
    runWithContext(LIMITED, () => {
      blockContact(contact.phone);
      allowContact(contact.phone);
    });
    expect(getContact(contact.phone)?.status).toBe("allowed");
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(1);
  });
});

describe("blocking takes the access away", () => {
  it("plans and applies the removal of every chat grant and permission tag, idempotently", () => {
    flagOn();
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

  it("the block command shows the plan first and only applies it with --execute", () => {
    flagOn();
    const contact = seed("5511900008203", "Pedro");
    dbEnsureContactChatGrant({
      contactId: contact.id,
      profileSlug: "permission-chat-reader",
      scopeType: "chat",
      scopeId: "chat_a",
    });
    const commands = new ContactsCommands();
    runWithContext(OWNER, () => {
      expect(codeOf(() => commands.block(contact.id, true))).toBe("WRITE_REQUIRES_EXECUTE");
    });
    expect(getContact(contact.phone)?.status).toBe("allowed");
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(1);

    runWithContext(OWNER, () => commands.block(contact.id, true, true));
    expect(getContact(contact.phone)?.status).toBe("blocked");
    expect(dbListContactChatGrants({ contactId: contact.id })).toHaveLength(0);
  });
});

describe("only the owner blocks, and the owner is never blocked", () => {
  it("refuses a limited turn blocking", () => {
    flagOn();
    const contact = seed("5511900008204", "Pedro");
    runWithContext(LIMITED, () => {
      expect(codeOf(() => blockContact(contact.phone))).toBe("OWNER_REQUIRED_TO_BLOCK");
    });
    expect(getContact(contact.phone)?.status).toBe("allowed");
  });

  it("refuses to block the installation owner, even for the owner", () => {
    flagOn();
    const owner = createContact({
      phone: "5511900008205",
      name: "Dona",
      status: "allowed",
      tags: ["permission-owner"],
    });
    runWithContext(OWNER, () => {
      expect(codeOf(() => blockContact(owner.phone))).toBe("OWNER_PROTECTED");
    });
    expect(getContact(owner.phone)?.status).toBe("allowed");
  });
});

describe("only the owner lifts a block, through every door", () => {
  function blocked(phone: string) {
    flagOn();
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
    runWithContext(OWNER, () => {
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

  it("with the flag off the same doors stay open (nothing changed)", () => {
    const contact = blocked("5511900008215");
    dbDeleteSetting(BLOCK_REVOKES_SETTING);
    runWithContext(LIMITED, () => allowContact(contact.phone));
    expect(getContact(contact.phone)?.status).toBe("allowed");
  });
});
