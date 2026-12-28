import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import "./owner-check.js";
import { createContact, removeContactTag } from "../../contacts.js";
import { runApprovedBreakGlassGrant } from "../break-glass.js";
import { dbEnsureContactChatGrant } from "../contact-chat-grants.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { dbCreateAgent, dbUpsertChat } from "../../router/router-db.js";
import { dbCreateTagDefinition } from "../../tags/index.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { deriveRelayCaller, type RelayCallerInput } from "./relay-caller.js";

let stateDir: string | null = null;

const cap = (permission: string, objectType: string, objectId: string) => ({ permission, objectType, objectId });

function input(
  partial: Partial<RelayCallerInput> & { callerContextId?: string; workHandoff?: boolean },
): RelayCallerInput {
  return {
    origin:
      partial.origin !== undefined
        ? partial.origin
        : { callerContextId: partial.callerContextId, workHandoff: partial.workHandoff ?? false },
    personCredential: partial.personCredential ?? (() => null),
    humanRequest: partial.humanRequest ?? (() => false),
  };
}

function caller(capabilities = [cap("read", "task", "t1")], metadata: Record<string, unknown> = {}) {
  return createRuntimeContext({ kind: "turn-runtime", agentId: "a", capabilities, metadata, ttlMs: 60_000 });
}

describe("what a relayed turn borrows from its caller", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-relay-caller-test-");
    dbCreateAgent({ id: "a", cwd: "/tmp/relay-caller-agent" });
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("borrows nothing when there is no origin or no caller named, and lends nothing from a caller the store lost", () => {
    expect(deriveRelayCaller(input({ origin: null }))).toEqual({});
    expect(deriveRelayCaller(input({ origin: { workHandoff: false } }))).toEqual({});
    expect(deriveRelayCaller(input({ callerContextId: "ctx_nobody_knows" }))).toEqual({ narrowing: [] });
  });

  it("an ordinary caller is no narrowing at all, and carries the contact it acted for", () => {
    const ctx = caller([cap("read", "task", "t1")], { actorPrincipal: "contact:c1" });
    expect(deriveRelayCaller(input({ callerContextId: ctx.contextId }))).toEqual({ contactId: "c1" });
  });

  it("narrows to the caller's own positive capabilities when the caller was narrowed or the handoff is a verified human request", () => {
    const narrowed = caller([cap("read", "task", "t1")], { relayNarrowing: true, relayCallerContactId: "c2" });
    // A caller that was itself narrowed is held: its relay is capped at the caller's capabilities and is not "unrestricted".
    const heldRelay = deriveRelayCaller(input({ callerContextId: narrowed.contextId }));
    expect(heldRelay).toMatchObject({
      narrowing: [expect.objectContaining({ permission: "read", objectId: "t1" })],
      contactId: "c2",
    });
    expect(heldRelay.unrestricted).toBeUndefined();
    const plain = caller();
    const viaHuman = deriveRelayCaller(input({ callerContextId: plain.contextId, humanRequest: () => true }));
    expect(viaHuman.narrowing).toHaveLength(1);
    expect(viaHuman.unrestricted).toBe(true);
  });

  it("carries the caller's withheld break-glass as denies, never as a positive narrowing, and is then not unrestricted", () => {
    const ctx = caller([cap("read", "task", "t1"), cap("deny_admin", "system", "*")], { relayNarrowing: true });
    const result = deriveRelayCaller(input({ callerContextId: ctx.contextId }));
    expect(result.breakGlassDenies).toEqual([
      expect.objectContaining({ permission: "deny_admin", objectType: "system" }),
    ]);
    expect(result.narrowing).toEqual([expect.objectContaining({ permission: "read", objectId: "t1" })]);
    expect(result.unrestricted).toBeUndefined();
  });

  it("a caller that held break-glass back caps the relay at its positive authority even when it was not itself narrowed", () => {
    const ctx = caller([cap("read", "task", "t1"), cap("deny_admin", "system", "*")]);
    const result = deriveRelayCaller(input({ callerContextId: ctx.contextId }));
    expect(result.narrowing).toEqual([expect.objectContaining({ permission: "read", objectId: "t1" })]);
    expect(result.breakGlassDenies).toHaveLength(1);
  });

  it("a caller who kept the shell without break-glass hands the held mark on, so its relay stays held", () => {
    // The mark is the only deny such a caller carries (#1565). Read as a positive capability instead, the relay of a
    // verified human handoff would come out unrestricted and lose the mark: the child turn would no longer be held.
    const ctx = caller([cap("use", "tool", "Bash"), cap("deny_use", "turn", "below-agent")], {
      actorPrincipal: "contact:c1",
    });
    const result = deriveRelayCaller(input({ callerContextId: ctx.contextId, humanRequest: () => true }));
    expect(result.breakGlassDenies).toEqual([
      expect.objectContaining({ permission: "deny_use", objectType: "turn", objectId: "below-agent" }),
    ]);
    expect(result.narrowing).toEqual([expect.objectContaining({ permission: "use", objectId: "Bash" })]);
    expect(result.unrestricted).toBeUndefined();
  });

  it("lends nothing once the caller's profile was revoked, or a human handoff lost its proof", () => {
    const revoked = caller([cap("read", "task", "t1")], { permissionProfileRevokedAt: 1 });
    expect(deriveRelayCaller(input({ callerContextId: revoked.contextId }))).toMatchObject({ narrowing: [] });
    const handoff = caller([cap("read", "task", "t1")], { actorPrincipal: "contact:c3" });
    expect(deriveRelayCaller(input({ callerContextId: handoff.contextId, workHandoff: true }))).toMatchObject({
      narrowing: [],
    });
    // Not a work handoff: the same caller lends its ordinary (unnarrowed) authority.
    expect(
      deriveRelayCaller(input({ callerContextId: handoff.contextId, workHandoff: false })).narrowing,
    ).toBeUndefined();
  });

  it("a person's credential lends only that person, and a dead one lends nothing", () => {
    const ctx = caller();
    expect(
      deriveRelayCaller(
        input({ callerContextId: ctx.contextId, personCredential: () => ({ usable: true, contactId: "c4" }) }),
      ),
    ).toEqual({ contactId: "c4" });
    expect(
      deriveRelayCaller(
        input({ callerContextId: ctx.contextId, personCredential: () => ({ usable: false, contactId: "c4" }) }),
      ),
    ).toEqual({ narrowing: [], contactId: "c4" });
  });

  it("reads the person credential and the human request only once the caller is known, and in that order", () => {
    const calls: string[] = [];
    const lazy = {
      personCredential: () => {
        calls.push("person");
        return null;
      },
      humanRequest: () => {
        calls.push("human");
        return false;
      },
    };
    deriveRelayCaller({ origin: null, ...lazy });
    deriveRelayCaller({ origin: { callerContextId: "ctx_lost", workHandoff: false }, ...lazy });
    expect(calls).toEqual([]);
    deriveRelayCaller({ origin: { callerContextId: caller().contextId, workHandoff: false }, ...lazy });
    expect(calls).toEqual(["person", "human"]);
  });

  it("the owner authority travels from a caller that carried it for the same contact", () => {
    const ctx = caller([cap("read", "task", "t1")], {
      actorPrincipal: "contact:c5",
      ownerAuthority: "contact:c5",
      surfacePrincipal: "chat:chat_1",
    });
    expect(deriveRelayCaller(input({ callerContextId: ctx.contextId }))).toMatchObject({
      ownerContactId: "c5",
      contactId: "c5",
    });
    // Another contact's owner mark is not this relay's.
    const other = caller([cap("read", "task", "t1")], { actorPrincipal: "contact:c6", ownerAuthority: "contact:c5" });
    expect(deriveRelayCaller(input({ callerContextId: other.contextId })).ownerContactId).toBeUndefined();
  });

  describe("a caller that lifted the chat overlay, and an owner the chat may narrow, are re-read as the store stands now", () => {
    function owner(phone: string) {
      return runApprovedBreakGlassGrant("test: owner fixture", () =>
        createContact({ phone, name: "Owner", status: "allowed", tags: ["permission-owner"] }),
      );
    }
    function chatNamed(platformChatId: string) {
      return dbUpsertChat({
        channel: "whatsapp",
        instanceId: "main",
        platformChatId,
        chatType: "group",
        title: platformChatId,
      });
    }
    function lifted(contactId: string, chatRef: string, contactRef = `contact:${contactId}`) {
      return caller([cap("read", "task", "t1")], {
        userOverlay: "lifted",
        userOverlayContact: contactRef,
        userOverlayChat: chatRef,
        actorPrincipal: `contact:${contactId}`,
      });
    }

    it("a lifted caller whose lift still holds lends its authority; one whose full access was withdrawn lends nothing", () => {
      const chat = chatNamed("120363400000006001@g.us");
      const boss = owner("5511900006001");
      const ctx = lifted(boss.id, `chat:${chat.id}`);
      expect(deriveRelayCaller(input({ callerContextId: ctx.contextId })).narrowing).toBeUndefined();
      removeContactTag("5511900006001", "permission-owner");
      expect(deriveRelayCaller(input({ callerContextId: ctx.contextId }))).toMatchObject({ narrowing: [] });
    });

    it("a lifted caller that a grant in the chat now narrows lends nothing", () => {
      const chat = chatNamed("120363400000006002@g.us");
      const boss = owner("5511900006002");
      const ctx = lifted(boss.id, `chat:${chat.id}`);
      dbCreateTagDefinition({
        slug: "permission-no-shell-relay",
        label: "No shell",
        kind: "system",
        source: "permissions",
        metadata: { permissions: { capabilities: ["deny_execute:executable:*"] } },
      });
      dbEnsureContactChatGrant({
        contactId: boss.id,
        profileSlug: "permission-no-shell-relay",
        scopeType: "chat",
        scopeId: chat.id,
      });
      expect(deriveRelayCaller(input({ callerContextId: ctx.contextId }))).toMatchObject({ narrowing: [] });
    });

    it("a lifted caller whose record does not name the owner as `contact:` and the chat as `chat:` fails closed", () => {
      const chat = chatNamed("120363400000006003@g.us");
      const boss = owner("5511900006003");
      // The same lift that holds above, with the prefix swapped for another of the same length, so that cutting it
      // anyway would still land on the real id: refused, not guessed.
      const otherChatPrefix = lifted(boss.id, `rooms:${chat.id}`);
      expect(deriveRelayCaller(input({ callerContextId: otherChatPrefix.contextId }))).toMatchObject({ narrowing: [] });
      const otherContactPrefix = lifted(boss.id, `chat:${chat.id}`, `kontakt:${boss.id}`);
      expect(deriveRelayCaller(input({ callerContextId: otherContactPrefix.contextId }))).toMatchObject({
        narrowing: [],
      });
    });

    it("the owner authority is withdrawn when the chat of the producing turn narrows the owner now", () => {
      const chat = chatNamed("120363400000006004@g.us");
      const boss = owner("5511900006004");
      const ctx = caller([cap("read", "task", "t1")], {
        actorPrincipal: `contact:${boss.id}`,
        ownerAuthority: `contact:${boss.id}`,
        surfacePrincipal: `chat:${chat.id}`,
      });
      expect(deriveRelayCaller(input({ callerContextId: ctx.contextId })).ownerContactId).toBe(boss.id);
      dbCreateTagDefinition({
        slug: "permission-no-shell-owner-relay",
        label: "No shell",
        kind: "system",
        source: "permissions",
        metadata: { permissions: { capabilities: ["deny_execute:executable:*"] } },
      });
      dbEnsureContactChatGrant({
        contactId: boss.id,
        profileSlug: "permission-no-shell-owner-relay",
        scopeType: "chat",
        scopeId: chat.id,
      });
      expect(deriveRelayCaller(input({ callerContextId: ctx.contextId })).ownerContactId).toBeUndefined();
    });

    it("the owner authority is not lent by a caller that lends nothing", () => {
      const ctx = caller([cap("read", "task", "t1")], {
        actorPrincipal: "contact:c7",
        ownerAuthority: "contact:c7",
        surfacePrincipal: "chat:chat_1",
        permissionProfileRevokedAt: 1,
      });
      const result = deriveRelayCaller(input({ callerContextId: ctx.contextId }));
      expect(result.narrowing).toEqual([]);
      expect(result.ownerContactId).toBeUndefined();
    });
  });
});
