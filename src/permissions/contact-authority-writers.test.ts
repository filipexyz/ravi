import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { CliExpectedError } from "../cli/expected-error.js";
import {
  dbCreateTagDefinition,
  dbFindTagBindings,
  dbGetTagDefinition,
  dbUpdateTagDefinition,
  dbUpsertTagBinding,
} from "../tags/index.js";
import { withConsoleInvocation } from "../sdk/gateway/console-context.js";
import { dbEnsureContactChatGrant, dbListContactChatGrants } from "./contact-chat-grants.js";
import { CHAT_GRANTS_AUTHORIZATION_MODE } from "./source/hold.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { contactAuthorityWriteRefused, runApprovedBreakGlassGrant, SHELL_GRANT_REASON } from "./break-glass.js";

// Review of #1565: one decision (`contactAuthorityWriteRefused`) on every write that widens a contact's authority, and
// every storage writer of that authority goes through it. A contact's capabilities come only from permission profile
// definitions (`tag_definitions`), its global profile tags (`tag_bindings`) and its chat grants
// (`permission_contact_chat_grants`), and its policy tags count only while the policy allows it (`contact_policies`):
// those four tables are the authority store.

const repo = join(import.meta.dir, "..", "..");
const AUTHORITY_TABLES =
  /\b(INSERT|UPDATE|REPLACE)\b[^;`]{0,80}\b(tag_definitions|tag_bindings|permission_contact_chat_grants|contact_policies)\b/i;
const WRITERS: Record<string, number> = {
  // dbCreateTagDefinition, dbUpdateTagDefinition, the new contact or chat tag binding.
  "src/tags/tag-db.ts": 3,
  // the new chat grant.
  "src/permissions/contact-chat-grants.ts": 1,
  // contact policy tags and activation (the policy's tags count only while the contact is allowed).
  "src/contacts.ts": 2,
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

  it("refuses a profile that newly reaches the shell from an agent turn, and keeps the operator, the owner and approvals", () => {
    const profile = (slug: string, capabilities: string[]) =>
      dbCreateTagDefinition({
        slug,
        label: slug,
        kind: "system",
        source: "permissions",
        metadata: { permissions: { capabilities } },
      });
    profile("permission-viewer", ["use:tool:WebFetch"]);
    const shellMetadata = { permissions: { capabilities: ["use:tool:WebFetch", "use:tool:Bash"] } };

    // Redefining a profile so that it reaches the shell, from an agent turn: refused, nothing written.
    const redefine = refusal(() =>
      runWithContext(agentTurn, () => dbUpdateTagDefinition({ slug: "permission-viewer", metadata: shellMetadata })),
    );
    expect(redefine.code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(JSON.stringify(dbGetTagDefinition("permission-viewer")?.metadata)).not.toContain("Bash");
    // Creating one, from an agent turn: refused.
    const create = refusal(() => runWithContext(agentTurn, () => profile("permission-new-shell", ["use:tool:*"])));
    expect(create.code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(dbGetTagDefinition("permission-new-shell")).toBeNull();

    // The verified owner's own turn writes it.
    runWithContext(ownerTurn("owner-1"), () =>
      dbUpdateTagDefinition({ slug: "permission-viewer", metadata: shellMetadata }),
    );
    expect(JSON.stringify(dbGetTagDefinition("permission-viewer")?.metadata)).toContain("Bash");
    // An owner-approved grant and the operator terminal write it too.
    runWithContext(agentTurn, () =>
      runApprovedBreakGlassGrant("test-approval", () => profile("permission-a", ["use:tool:Bash"])),
    );
    profile("permission-b", ["use:tool:Bash"]);
    expect(dbGetTagDefinition("permission-a")).not.toBeNull();
    expect(dbGetTagDefinition("permission-b")).not.toBeNull();
  });

  it("refuses any change to a profile that already reaches the shell from an agent turn (round 4, B1)", () => {
    const narrowShell = { permissions: { capabilities: ["use:tool:Bash", "execute:executable:ravi"] } };
    const widerShell = {
      permissions: { capabilities: ["use:tool:Bash", "execute:executable:ravi", "execute:executable:bun"] },
    };
    dbCreateTagDefinition({
      slug: "permission-media",
      label: "Media",
      kind: "system",
      source: "permissions",
      metadata: narrowShell,
    });
    // One more executable on a profile that already reaches the shell widens every holder's shell: refused.
    const widen = refusal(() =>
      runWithContext(agentTurn, () => dbUpdateTagDefinition({ slug: "permission-media", metadata: widerShell })),
    );
    expect(widen.code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(JSON.stringify(dbGetTagDefinition("permission-media")?.metadata)).not.toContain("bun");
    // A write that leaves the capabilities as they are (label only) is not a change of authority.
    runWithContext(agentTurn, () => dbUpdateTagDefinition({ slug: "permission-media", label: "Media files" }));
    expect(dbGetTagDefinition("permission-media")?.label).toBe("Media files");
    // The owner's own turn and the operator terminal write it.
    runWithContext(ownerTurn("owner-3"), () =>
      dbUpdateTagDefinition({ slug: "permission-media", metadata: widerShell }),
    );
    expect(JSON.stringify(dbGetTagDefinition("permission-media")?.metadata)).toContain("bun");
    dbUpdateTagDefinition({ slug: "permission-media", metadata: narrowShell });
    expect(JSON.stringify(dbGetTagDefinition("permission-media")?.metadata)).not.toContain("bun");
  });

  it("refuses tagging a chat with a tag that scopes a shell chat grant from an agent turn (round 4, N2)", () => {
    dbCreateTagDefinition({
      slug: "permission-media",
      label: "Media",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:Bash", "execute:executable:ravi"] } },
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
  });

  it("judges a write on the contact's effective authority: a second profile with an executable is refused (round 6, B1)", () => {
    dbCreateTagDefinition({
      slug: "permission-media",
      label: "Media",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:Bash", "execute:executable:ravi"] } },
    });
    // The owner gives the narrow shell (operator terminal).
    dbEnsureContactChatGrant({
      contactId: "contact-shell",
      profileSlug: "permission-media",
      scopeType: "chat",
      scopeId: "chat-k",
    });
    // A profile that does not reach the shell, only an executable: creating it touches no contact, so it is written.
    runWithContext(agentTurn, () =>
      dbCreateTagDefinition({
        slug: "permission-runner",
        label: "Runner",
        kind: "system",
        source: "permissions",
        metadata: { permissions: { capabilities: ["execute:executable:bun"] } },
      }),
    );
    // Granting it to the contact that holds the shell, from an agent turn: refused, nothing written.
    const grant = () =>
      dbEnsureContactChatGrant({
        contactId: "contact-shell",
        profileSlug: "permission-runner",
        scopeType: "chat",
        scopeId: "chat-k",
      });
    const refused = refusal(() => runWithContext(agentTurn, grant));
    expect(refused.code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    const profiles = () =>
      dbListContactChatGrants({ contactId: "contact-shell" })
        .map((row) => row.profileSlug)
        .sort();
    expect(profiles()).toEqual(["permission-media"]);
    // Changing a profile the contact holds, even one without the shell, from an agent turn: refused.
    dbEnsureContactChatGrant({
      contactId: "contact-shell",
      profileSlug: "permission-runner",
      scopeType: "chat",
      scopeId: "chat-k",
    });
    const widen = refusal(() =>
      runWithContext(agentTurn, () =>
        dbUpdateTagDefinition({
          slug: "permission-runner",
          metadata: { permissions: { capabilities: ["execute:executable:bun", "execute:executable:node"] } },
        }),
      ),
    );
    expect(widen.code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(JSON.stringify(dbGetTagDefinition("permission-runner")?.metadata)).not.toContain("node");
    // An executable acts only with the shell: giving it to any contact is shell power, refused from an agent turn.
    const plain = refusal(() =>
      runWithContext(agentTurn, () =>
        dbEnsureContactChatGrant({
          contactId: "contact-plain",
          profileSlug: "permission-runner",
          scopeType: "chat",
          scopeId: "chat-k",
        }),
      ),
    );
    expect(plain.code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
    expect(dbListContactChatGrants({ contactId: "contact-plain" })).toEqual([]);
    // A contact holding no executable and no shell gets an ordinary profile from an agent turn.
    dbCreateTagDefinition({
      slug: "permission-reader",
      label: "Reader",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:WebFetch"] } },
    });
    runWithContext(agentTurn, () =>
      dbEnsureContactChatGrant({
        contactId: "contact-plain",
        profileSlug: "permission-reader",
        scopeType: "chat",
        scopeId: "chat-k",
      }),
    );
    expect(dbListContactChatGrants({ contactId: "contact-plain" }).map((row) => row.profileSlug)).toEqual([
      "permission-reader",
    ]);
    // The owner's own turn writes the second grant for the contact that holds the shell.
    runWithContext(ownerTurn("owner-6"), () =>
      dbEnsureContactChatGrant({
        contactId: "contact-shell",
        profileSlug: "permission-runner",
        scopeType: "chat",
        scopeId: "chat-l",
      }),
    );
    expect(dbListContactChatGrants({ contactId: "contact-shell" }).length).toBe(3);
  });

  it("compares capabilities with the case the matcher uses (security lens N2, round 5)", () => {
    dbCreateTagDefinition({
      slug: "permission-cased",
      label: "Cased",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:Bash", "Execute:executable:bun"] } },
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
