import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { CliExpectedError } from "../cli/expected-error.js";
import {
  dbCreateTagDefinition,
  dbDeleteTagBinding,
  dbFindTagBindings,
  dbGetTagDefinition,
  dbUpdateTagDefinition,
  dbUpsertTagBinding,
} from "../tags/index.js";
import { withConsoleInvocation } from "../sdk/gateway/console-context.js";
import {
  allowContact,
  deleteContact,
  getContact,
  getContactDetails,
  setContactStatus,
  unlinkContactIdentity,
  updateContact,
  upsertContact,
} from "../contacts.js";
import { dbCreateAgent, dbGetAgent } from "../router/router-db.js";
import { ensureAgentCeilingCapability } from "./apply-grant.js";
import { assertNoBreakGlassContactChange } from "./privileged-contact-writes.js";
import { dbDeleteContactChatGrant, dbEnsureContactChatGrant, dbListContactChatGrants } from "./contact-chat-grants.js";
import { CHAT_GRANTS_AUTHORIZATION_MODE } from "./source/hold.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  CONTACT_AUTHORITY_REASON,
  contactAuthorityWriteRefused,
  runApprovedBreakGlassGrant,
  SHELL_GRANT_REASON,
} from "./break-glass.js";

// Review of #1565: one decision (`contactAuthorityWriteRefused`) on every write that widens a contact's authority, and
// every storage writer of that authority goes through it. A contact's capabilities come only from permission profile
// definitions (`tag_definitions`), its global profile tags (`tag_bindings`) and its chat grants
// (`permission_contact_chat_grants`), and its policy tags count only while the policy allows it (`contact_policies`):
// those four tables are the authority store.

const repo = join(import.meta.dir, "..", "..");
const AUTHORITY_TABLES =
  /\b(INSERT|UPDATE|REPLACE|DELETE)\b[^;`]{0,80}\b(tag_definitions|tag_bindings|permission_contact_chat_grants|contact_policies)\b/i;
const WRITERS: Record<string, number> = {
  // dbCreateTagDefinition, dbUpdateTagDefinition, a contact or chat tag binding added and removed.
  "src/tags/tag-db.ts": 4,
  // a chat grant created and revoked.
  "src/permissions/contact-chat-grants.ts": 2,
  // contact policy tags, activation, removal and identity unlink (the policy's tags count only while allowed).
  "src/contacts.ts": 5,
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

const agentTurn: ToolContext = { agentId: "authority-agent" };

function ownerTurn(contactId: string): ToolContext {
  return {
    agentId: "authority-agent",
    context: {
      contextId: "ctx_owner_turn",
      contextKey: "rctx_owner_turn",
      kind: "turn-runtime",
      agentId: "authority-agent",
      capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
      metadata: { actorPrincipal: `contact:${contactId}`, ownerAuthority: `contact:${contactId}` },
      createdAt: 0,
    },
  } as never;
}

function refusal(run: () => unknown): CliExpectedError {
  try {
    run();
  } catch (error) {
    if (error instanceof CliExpectedError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("writers of a contact's authority", () => {
  let stateDir: string | null = null;
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-contact-authority-writers-");
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("writes the authority store only from the guarded writers (architecture ratchet)", () => {
    const writers = sourceFiles(join(repo, "src"))
      .filter((path) => AUTHORITY_TABLES.test(readFileSync(path, "utf8")))
      .map((path) => relative(repo, path))
      .sort();
    // A new writer of these tables must ask `contactAuthorityWriteRefused` (through `assertBreakGlassStoreWrite`).
    expect(writers).toEqual(Object.keys(WRITERS).sort());
    for (const [file, guards] of Object.entries(WRITERS)) {
      const text = readFileSync(join(repo, file), "utf8");
      expect(text.split("assertBreakGlassStoreWrite(").length - 1).toBeGreaterThanOrEqual(guards);
    }
  });

  it("refuses every write to a contact's authority from an agent turn; the owner's turn and the terminal write it (round 7)", () => {
    const profile = (slug: string, capabilities: string[]) =>
      dbCreateTagDefinition({
        slug,
        label: slug,
        kind: "system",
        source: "permissions",
        metadata: { permissions: { capabilities } },
      });
    profile("permission-viewer", ["use:tool:WebFetch"]);
    profile("permission-deny-git", ["deny_execute:executable:git"]);
    dbCreateTagDefinition({ slug: "plain", label: "Plain", kind: "user" });
    const grant = (contactId: string, profileSlug: string, scopeId = "chat-k") =>
      dbEnsureContactChatGrant({ contactId, profileSlug, scopeType: "chat", scopeId });

    // A chat grant without the shell: still the contact's authority, refused from an agent turn.
    expect(refusal(() => runWithContext(agentTurn, () => grant("c1", "permission-viewer"))).code).toBe(
      "FULL_ACCESS_APPROVAL_REQUIRED",
    );
    expect(dbListContactChatGrants({ contactId: "c1" })).toEqual([]);
    // A permission tag on a contact: refused; an ordinary tag is not authority.
    const tagContact = (slug: string, contactId: string) =>
      dbUpsertTagBinding({ slug, assetType: "contact", assetId: contactId });
    expect(refusal(() => runWithContext(agentTurn, () => tagContact("permission-viewer", "c1"))).code).toBe(
      "FULL_ACCESS_APPROVAL_REQUIRED",
    );
    runWithContext(agentTurn, () => tagContact("plain", "c1"));
    expect(dbFindTagBindings({ assetType: "contact", assetId: "c1" }).map((b) => b.tagSlug)).toEqual(["plain"]);

    // The owner's own turn and the operator terminal write it.
    runWithContext(ownerTurn("owner-1"), () => grant("c1", "permission-viewer"));
    grant("c1", "permission-deny-git");
    expect(dbListContactChatGrants({ contactId: "c1" }).length).toBe(2);

    // Changing a profile a contact holds: refused; a profile no contact holds (an agent's) is written.
    expect(
      refusal(() =>
        runWithContext(agentTurn, () =>
          dbUpdateTagDefinition({
            slug: "permission-viewer",
            metadata: { permissions: { capabilities: ["use:tool:WebFetch", "use:tool:WebSearch"] } },
          }),
        ),
      ).code,
    ).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(JSON.stringify(dbGetTagDefinition("permission-viewer")?.metadata)).not.toContain("WebSearch");
    runWithContext(agentTurn, () => profile("permission-agent-only", ["use:tool:Bash"]));
    expect(dbGetTagDefinition("permission-agent-only")).not.toBeNull();
    // A label-only write changes no authority.
    runWithContext(agentTurn, () => dbUpdateTagDefinition({ slug: "permission-viewer", label: "Viewer" }));

    // Revoking the deny the owner set is a change of authority too (round 7, security N2).
    const revoke = () =>
      dbDeleteContactChatGrant({
        contactId: "c1",
        profileSlug: "permission-deny-git",
        scopeType: "chat",
        scopeId: "chat-k",
      });
    expect(refusal(() => runWithContext(agentTurn, revoke)).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(dbListContactChatGrants({ contactId: "c1" }).length).toBe(2);
    runWithContext(ownerTurn("owner-1"), revoke);
    expect(dbListContactChatGrants({ contactId: "c1" }).map((row) => row.profileSlug)).toEqual(["permission-viewer"]);

    // Taking a permission tag off a contact: refused from an agent turn, written by the terminal.
    tagContact("permission-viewer", "c2");
    const untag = () => dbDeleteTagBinding({ slug: "permission-viewer", assetType: "contact", assetId: "c2" });
    expect(refusal(() => runWithContext(agentTurn, untag)).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(untag()).toBe(true);

    // An owner-approved grant writes it too.
    runWithContext(agentTurn, () =>
      runApprovedBreakGlassGrant("test-approval", () => grant("c3", "permission-viewer")),
    );
    expect(dbListContactChatGrants({ contactId: "c3" }).length).toBe(1);
  });

  it("asks the owner in every contact writer: policy tags, activation, merge and identity (round 7, correction N1-N3)", () => {
    dbCreateTagDefinition({
      slug: "permission-viewer",
      label: "Viewer",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:WebFetch"] } },
    });
    // Policy tags (contact_policies): adding a permission tag, from an agent turn, is refused.
    upsertContact("+15550000071", "Policy Tags");
    const policy = getContact("+15550000071")!;
    const setTags = (tags: string[]) => updateContact(policy.phone, { tags });
    expect(refusal(() => runWithContext(agentTurn, () => setTags(["permission-viewer"]))).code).toBe(
      "FULL_ACCESS_APPROVAL_REQUIRED",
    );
    expect(getContact(policy.phone)?.tags ?? []).not.toContain("permission-viewer");
    runWithContext(ownerTurn("owner-8"), () => setTags(["permission-viewer"]));
    expect(getContact(policy.phone)?.tags).toContain("permission-viewer");
    // Removing it is refused too, and an ordinary tag change is not authority.
    expect(refusal(() => runWithContext(agentTurn, () => setTags(["vip"]))).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    runWithContext(agentTurn, () => setTags(["permission-viewer", "vip"]));
    expect(getContact(policy.phone)?.tags).toContain("vip");

    // Activation of a contact that holds a chat grant: refused from an agent turn.
    upsertContact("+15550000072", "Pending Holder");
    const pending = getContact("+15550000072")!;
    setContactStatus(pending.phone, "pending");
    dbEnsureContactChatGrant({
      contactId: pending.id,
      profileSlug: "permission-viewer",
      scopeType: "chat",
      scopeId: "chat-p",
    });
    expect(refusal(() => runWithContext(agentTurn, () => allowContact(pending.phone))).code).toBe(
      "FULL_ACCESS_APPROVAL_REQUIRED",
    );
    expect(getContact(pending.phone)?.status).toBe("pending");
    runWithContext(ownerTurn("owner-8"), () => allowContact(pending.phone));
    expect(getContact(pending.phone)?.status).toBe("allowed");

    // Merge or identity change of a contact that holds authority: the command guard refuses from an agent turn,
    // also inside an approved scope (it only opens the storage sinks).
    upsertContact("+15550000073", "Plain");
    const plain = getContact("+15550000073")!;
    const change = () => assertNoBreakGlassContactChange("merge", [plain.id, pending.id]);
    expect(refusal(() => runWithContext(agentTurn, change)).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(
      refusal(() => runWithContext(agentTurn, () => runApprovedBreakGlassGrant("test-approval", change))).code,
    ).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    runWithContext(ownerTurn("owner-8"), change);
    // Two contacts without authority: nothing to ask.
    upsertContact("+15550000074", "Plain Two");
    runWithContext(agentTurn, () =>
      assertNoBreakGlassContactChange("merge", [plain.id, getContact("+15550000074")!.id]),
    );
  });

  it("refuses creating a profile a contact already holds, removing a contact that holds permissions, and the narrowed owner (round 7)", () => {
    // A pending grant names a profile that does not exist yet: creating it is that contact's authority.
    dbEnsureContactChatGrant({
      contactId: "contact-pending",
      profileSlug: "permission-pending",
      scopeType: "chat",
      scopeId: "chat-n",
    });
    const create = () =>
      dbCreateTagDefinition({
        slug: "permission-pending",
        label: "Pending",
        kind: "system",
        source: "permissions",
        metadata: { permissions: { capabilities: ["execute:executable:bun"] } },
      });
    expect(refusal(() => runWithContext(agentTurn, create)).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(dbGetTagDefinition("permission-pending")).toBeNull();
    runWithContext(ownerTurn("owner-9"), create);
    expect(dbGetTagDefinition("permission-pending")).not.toBeNull();

    // Removing a contact that holds a chat grant: refused from an agent turn; a contact without permissions is removed.
    upsertContact("+15550000075", "Grant Holder");
    const holder = getContact("+15550000075")!;
    dbEnsureContactChatGrant({
      contactId: holder.id,
      profileSlug: "permission-pending",
      scopeType: "chat",
      scopeId: "chat-n",
    });
    expect(refusal(() => runWithContext(agentTurn, () => deleteContact(holder.phone))).code).toBe(
      "FULL_ACCESS_APPROVAL_REQUIRED",
    );
    expect(getContact(holder.phone)).not.toBeNull();
    upsertContact("+15550000076", "No Permissions");
    expect(runWithContext(agentTurn, () => deleteContact("+15550000076"))).toBe(true);
    expect(deleteContact(holder.phone)).toBe(true);

    // The installation owner's direct turn, narrowed to a chat's grants, is not the owner's for this (correction N2).
    upsertContact("+15550000077", "Dona", "allowed");
    const owner = getContact("+15550000077")!;
    updateContact(owner.phone, { tags: ["permission-owner"] });
    const direct = (narrowed: boolean): ToolContext =>
      ({
        agentId: "authority-agent",
        context: {
          contextId: "ctx_owner_direct",
          contextKey: "rctx_owner_direct",
          kind: "turn-runtime",
          agentId: "authority-agent",
          capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
          metadata: {
            actorPrincipal: `contact:${owner.id}`,
            directHumanTurn: true,
            ...(narrowed ? { actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE } : {}),
          },
          createdAt: 0,
        },
      }) as never;
    runWithContext(direct(false), () => expect(contactAuthorityWriteRefused([CONTACT_AUTHORITY_REASON])).toBe(false));
    runWithContext(direct(true), () => expect(contactAuthorityWriteRefused([CONTACT_AUTHORITY_REASON])).toBe(true));
  });

  it("refuses unlinking an identity of a contact with permissions, and writing an agent's ceiling, without the owner (round 7)", () => {
    // contacts unlink (security N4).
    upsertContact("+15550000078", "Linked Holder");
    const holder = getContact("+15550000078")!;
    dbEnsureContactChatGrant({
      contactId: holder.id,
      profileSlug: "permission-x",
      scopeType: "chat",
      scopeId: "chat-u",
    });
    const identity = getContactDetails(holder.id)!.platformIdentities[0]!;
    const unlink = () => unlinkContactIdentity(identity.id);
    expect(refusal(() => runWithContext(agentTurn, unlink)).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(getContactDetails(holder.id)!.platformIdentities.map((row) => row.id)).toContain(identity.id);
    runWithContext(ownerTurn("owner-10"), unlink);
    expect(getContactDetails(holder.id)?.platformIdentities.map((row) => row.id) ?? []).not.toContain(identity.id);

    // An agent's runtime ceiling (security N5): refused from an agent turn, written by the owner and the terminal.
    dbCreateAgent({ id: "ceiling-agent", cwd: "/tmp" });
    const widen = (objectId: string) => () =>
      ensureAgentCeilingCapability({
        agentId: "ceiling-agent",
        capability: { permission: "execute", objectType: "executable", objectId },
      });
    expect(refusal(() => runWithContext(agentTurn, widen("python3"))).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(JSON.stringify(dbGetAgent("ceiling-agent")?.defaults ?? {})).not.toContain("python3");
    runWithContext(ownerTurn("owner-10"), widen("python3"));
    widen("node")();
    expect(JSON.stringify(dbGetAgent("ceiling-agent")?.defaults ?? {})).toContain("python3");
    // A preview writes nothing and is not refused.
    runWithContext(agentTurn, () =>
      ensureAgentCeilingCapability({
        agentId: "ceiling-agent",
        capability: { permission: "execute", objectType: "executable", objectId: "ruby" },
        dryRun: true,
      }),
    );
  });

  it("refuses changing the agents allowed to serve a contact with permissions, without the owner (round 8, adversarial N-B)", () => {
    upsertContact("+15550000079", "Served Holder");
    const holder = getContact("+15550000079")!;
    dbEnsureContactChatGrant({
      contactId: holder.id,
      profileSlug: "permission-x",
      scopeType: "chat",
      scopeId: "chat-aa",
    });
    const setAgents = (agents: string[] | null) => () => updateContact(holder.phone, { allowedAgents: agents });
    expect(refusal(() => runWithContext(agentTurn, setAgents(["other-agent"]))).code).toBe(
      "FULL_ACCESS_APPROVAL_REQUIRED",
    );
    expect(getContact(holder.phone)?.allowedAgents ?? null).toBeNull();
    runWithContext(ownerTurn("owner-11"), setAgents(["main", "other-agent"]));
    expect(getContact(holder.phone)?.allowedAgents).toEqual(["main", "other-agent"]);
    // The same list in another order changes nothing and is not refused; clearing it is refused.
    runWithContext(agentTurn, setAgents(["other-agent", "main"]));
    expect(refusal(() => runWithContext(agentTurn, setAgents(null))).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect([...(getContact(holder.phone)?.allowedAgents ?? [])].sort()).toEqual(["main", "other-agent"]);
    // A contact without authority: an ordinary routing setting.
    upsertContact("+15550000080", "Plain Served");
    runWithContext(agentTurn, () => updateContact("+15550000080", { allowedAgents: ["main"] }));
    expect(getContact("+15550000080")?.allowedAgents).toEqual(["main"]);
  });

  it("finds a profile's holders in every spelling the provider reads (security B1 of round 6)", () => {
    dbCreateTagDefinition({
      slug: "permission-extra",
      label: "Extra",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:WebFetch"] } },
    });
    const bun = { permissions: { capabilities: ["execute:executable:bun"] } };
    for (const [index, spelling] of [
      "permission.extra",
      "permission_extra",
      "PERMISSION-EXTRA",
      "permission:extra",
    ].entries()) {
      const contactId = `contact-spelling-${index}`;
      if (!dbGetTagDefinition(spelling)) dbCreateTagDefinition({ slug: spelling, label: spelling, kind: "user" });
      // Written from the terminal: the contact holds the profile through this spelling.
      dbUpsertTagBinding({ slug: spelling, assetType: "contact", assetId: contactId });
      // A turn that is not the owner's cannot change the profile that spelling is read as.
      const refused = refusal(() =>
        runWithContext(agentTurn, () => dbUpdateTagDefinition({ slug: "permission-extra", metadata: bun })),
      );
      expect(refused.code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
      expect(JSON.stringify(dbGetTagDefinition("permission-extra")?.metadata)).not.toContain("bun");
      dbDeleteTagBinding({ slug: spelling, assetType: "contact", assetId: contactId });
    }
    // A chat grant written with another case is a holder too.
    dbEnsureContactChatGrant({
      contactId: "contact-grant-case",
      profileSlug: "Permission-Extra",
      scopeType: "chat",
      scopeId: "chat-q",
    });
    expect(
      refusal(() => runWithContext(agentTurn, () => dbUpdateTagDefinition({ slug: "permission-extra", metadata: bun })))
        .code,
    ).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    // The owner's own turn changes it.
    runWithContext(ownerTurn("owner-7"), () => dbUpdateTagDefinition({ slug: "permission-extra", metadata: bun }));
    expect(JSON.stringify(dbGetTagDefinition("permission-extra")?.metadata)).toContain("bun");
  });

  it("compares capabilities with the case the matcher uses (security lens N2, round 5)", () => {
    dbCreateTagDefinition({
      slug: "permission-cased",
      label: "Cased",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:Bash", "Execute:executable:bun"] } },
    });
    dbEnsureContactChatGrant({
      contactId: "contact-cased",
      profileSlug: "permission-cased",
      scopeType: "chat",
      scopeId: "chat-c",
    });
    // The inert spelling becomes the active one: a change, refused from an agent turn.
    const refused = refusal(() =>
      runWithContext(agentTurn, () =>
        dbUpdateTagDefinition({
          slug: "permission-cased",
          metadata: { permissions: { capabilities: ["use:tool:Bash", "execute:executable:bun"] } },
        }),
      ),
    );
    expect(refused.code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(JSON.stringify(dbGetTagDefinition("permission-cased")?.metadata)).toContain("Execute:executable:bun");
  });

  it("refuses tagging a chat with a tag that scopes a chat grant from an agent turn (round 4 N2, round 7)", () => {
    dbCreateTagDefinition({
      slug: "permission-media",
      label: "Media",
      kind: "system",
      source: "permissions",
      // No shell in it: the tag still scopes a contact's grant, which is that contact's authority.
      metadata: { permissions: { capabilities: ["use:tool:WebFetch"] } },
    });
    dbCreateTagDefinition({ slug: "media-rooms", label: "Media rooms", kind: "user" });
    dbCreateTagDefinition({ slug: "plain", label: "Plain", kind: "user" });
    dbEnsureContactChatGrant({
      contactId: "contact-media",
      profileSlug: "permission-media",
      scopeType: "chat_tag",
      scopeId: "media-rooms",
    });
    const tagChat = (slug: string, chatId: string) => dbUpsertTagBinding({ slug, assetType: "chat", assetId: chatId });
    const refused = refusal(() => runWithContext(agentTurn, () => tagChat("media-rooms", "chat-y")));
    expect(refused.code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(dbFindTagBindings({ assetType: "chat", assetId: "chat-y" })).toEqual([]);
    // A tag that scopes no grant is an ordinary chat tag.
    runWithContext(agentTurn, () => tagChat("plain", "chat-y"));
    expect(dbFindTagBindings({ assetType: "chat", assetId: "chat-y" }).map((b) => b.tagSlug)).toEqual(["plain"]);
    // The owner's turn and the operator terminal write it.
    runWithContext(ownerTurn("owner-4"), () => tagChat("media-rooms", "chat-y"));
    tagChat("media-rooms", "chat-z");
    expect(dbFindTagBindings({ assetType: "chat", assetId: "chat-z" }).map((b) => b.tagSlug)).toEqual(["media-rooms"]);
    // Removing it from a chat takes the grant away there (it may be a deny the owner set): refused from an agent turn.
    const untagChat = () => dbDeleteTagBinding({ slug: "media-rooms", assetType: "chat", assetId: "chat-z" });
    expect(refusal(() => runWithContext(agentTurn, untagChat)).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(dbFindTagBindings({ assetType: "chat", assetId: "chat-z" }).map((b) => b.tagSlug)).toEqual(["media-rooms"]);
    runWithContext(ownerTurn("owner-4"), untagChat);
    expect(dbFindTagBindings({ assetType: "chat", assetId: "chat-z" })).toEqual([]);
  });

  it("lets only the owner's own turn give the shell: same person, not held, not a Console invocation (correction N1)", () => {
    const turn = (metadata: Record<string, unknown>): ToolContext =>
      ({
        agentId: "authority-agent",
        context: {
          contextId: "ctx_owner_variant",
          contextKey: "rctx_owner_variant",
          kind: "turn-runtime",
          agentId: "authority-agent",
          capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
          metadata,
          createdAt: 0,
        },
      }) as never;
    const owner = { actorPrincipal: "contact:owner-5", ownerAuthority: "contact:owner-5" };
    runWithContext(turn(owner), () => expect(contactAuthorityWriteRefused([SHELL_GRANT_REASON])).toBe(false));
    // The owner's mark on another person's turn: refused.
    runWithContext(turn({ ...owner, actorPrincipal: "contact:someone-else" }), () =>
      expect(contactAuthorityWriteRefused([SHELL_GRANT_REASON])).toBe(true),
    );
    // The owner's turn narrowed to chat grants (held): refused.
    runWithContext(turn({ ...owner, actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE }), () =>
      expect(contactAuthorityWriteRefused([SHELL_GRANT_REASON])).toBe(true),
    );
    // A Console invocation carrying the owner's turn: refused.
    runWithContext(turn(owner), () =>
      withConsoleInvocation({} as never, () => expect(contactAuthorityWriteRefused([SHELL_GRANT_REASON])).toBe(true)),
    );
  });

  it("lets the owner's turn give the shell, never break-glass", () => {
    runWithContext(ownerTurn("owner-2"), () => {
      expect(contactAuthorityWriteRefused([SHELL_GRANT_REASON])).toBe(false);
      expect(contactAuthorityWriteRefused(["admin:system:*"])).toBe(true);
      expect(contactAuthorityWriteRefused([SHELL_GRANT_REASON, "admin:system:*"])).toBe(true);
    });
    runWithContext(agentTurn, () => expect(contactAuthorityWriteRefused([SHELL_GRANT_REASON])).toBe(true));
    expect(contactAuthorityWriteRefused([SHELL_GRANT_REASON])).toBe(false);
  });
});
