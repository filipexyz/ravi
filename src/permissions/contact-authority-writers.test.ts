import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { CliExpectedError } from "../cli/expected-error.js";
import { dbCreateTagDefinition, dbGetTagDefinition, dbUpdateTagDefinition } from "../tags/index.js";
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
  // dbCreateTagDefinition, dbUpdateTagDefinition, the new contact tag binding.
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
