// Registers who counts as the owner for a contact status write: these tests block contacts as the local operator.
import "./owner-check.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createContact } from "../../contacts.js";
import { runApprovedBreakGlassGrant } from "../break-glass.js";
import { dbCreateAgent, dbUpdateAgent } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dbCreateTagDefinition } from "../../tags/index.js";
import { dbEnsureContactChatGrant } from "../contact-chat-grants.js";
import { buildPermissionDataInventory } from "./inventory-data.js";

let stateDir: string | null = null;

describe("buildPermissionDataInventory", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permission-data-inventory-test-");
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

  it("counts owners, inert owner tags, agents, grants and contacts, with no names or ids in the output", () => {
    // The owner tag confers break-glass: it is written the way an approved request writes it.
    runApprovedBreakGlassGrant("test: inventory fixture", () => {
      createContact({ phone: "5511900002001", name: "Owner Ok", status: "allowed", tags: ["permission-owner"] });
      createContact({ phone: "5511900002002", name: "Owner Pending", status: "pending", tags: ["permission-owner"] });
    });
    const ana = createContact({ phone: "5511900002003", name: "Ana", status: "allowed" });
    const bia = createContact({ phone: "5511900002004", name: "Bia", status: "blocked" });
    dbEnsureContactChatGrant({
      contactId: ana.id,
      profileSlug: "permission-image",
      scopeType: "chat",
      scopeId: "chat_a",
    });
    dbEnsureContactChatGrant({
      contactId: bia.id,
      profileSlug: "permission-image",
      scopeType: "chat",
      scopeId: "chat_a",
    });
    dbEnsureContactChatGrant({
      contactId: "contact-that-is-gone",
      profileSlug: "permission-image",
      scopeType: "chat_tag",
      scopeId: "tag_x",
    });
    dbCreateAgent({ id: "inv-agent", cwd: "/tmp/inv-agent" });
    dbUpdateAgent("inv-agent", { defaults: { runtimePermissions: { profile: "chat-only", contactSandbox: "agent" } } });

    const inv = buildPermissionDataInventory();

    expect(inv.owners).toEqual({ withOwnerTag: 2, inertOwnerTag: 1 });
    expect(inv.chatGrants.total).toBe(3);
    expect(inv.chatGrants.orphaned).toBe(1);
    expect(inv.chatGrants.onBlockedOrOptedOut).toBe(1);
    expect(inv.chatGrants.byProfileAndScope).toEqual([
      { profile: "permission-image", scope: "chat", count: 2 },
      { profile: "permission-image", scope: "chat_tag", count: 1 },
    ]);
    expect(inv.agents.withContactSandbox).toBe(1);
    expect(inv.agents.byProfile.some((row) => row.profile === "chat-only" && row.count === 1)).toBe(true);
    const status = Object.fromEntries(inv.contacts.byStatus.map((row) => [row.status, row.count]));
    expect(status.allowed).toBe(2);
    expect(status.pending).toBe(1);
    expect(status.blocked).toBe(1);

    const text = JSON.stringify(inv);
    for (const secret of ["Ana", "Bia", "5511900002001", ana.id, bia.id, "chat_a", "inv-agent"]) {
      expect(text.includes(secret)).toBe(false);
    }
  });

  it("an installation with nothing set up reports zeros that are real zeros", () => {
    const inv = buildPermissionDataInventory();
    expect(inv.owners).toEqual({ withOwnerTag: 0, inertOwnerTag: 0 });
    expect(inv.chatGrants.total).toBe(0);
  });
});
