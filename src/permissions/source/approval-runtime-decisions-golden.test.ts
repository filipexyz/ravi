// The golden of the approval service decisions on a runtime context (PR 1e-2, second part): `authorizeRuntimeContext` decides,
// before anyone is asked, whether the turn ALREADY holds what it asks (inherited), and whether the prompt could ever reach
// somebody who may decide it (the guard of the direct chat: the requester of a direct chat is the only person there).
// Taken from the code as it is, before those two checks ask the permission source, and kept row for row by the change that
// moves them, except the rows it declares. A row that moves toward "allowed" or "prompt posted" is a person who gained
// authority: stop and read it, never edit the fixture to fit.
//
// The surfaces are the ones a turn comes from: a Slack turn, a direct chat of a requester who can and who cannot grant, of a
// blocked admin, of an agent, of an actor nobody resolved, and a group. The questions are complete and half-asked.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  authorizeRuntimeContext,
  setApprovalServiceDependenciesForTest,
  type ApprovalServiceDependencies,
} from "../../approval/service.js";
import {
  APPROVAL_TEST_FAMILY_PHONE,
  APPROVAL_TEST_LEAD_PHONE,
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_SLACK_OWNER_USER,
  APPROVAL_TEST_STRANGER_PHONE,
  APPROVAL_TEST_SUPERADMIN_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { setApprovalGrantorRouterConfigForTest } from "../../channels/slack/grantors.js";
import { createContact } from "../../contacts.js";
import type { ContextCapability } from "../../router/router-db.js";
import {
  dbCreateContext,
  dbDeleteContext,
  dbDeleteSetting,
  dbGetContext,
  dbSetSetting,
  dbUpsertChat,
} from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { setPermissionAuditPublisherForTest } from "../denials.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../provider-registry.js";
import * as providerRuntime from "../provider-runtime.js";
import "./owner-check.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "approval-runtime-decisions.golden.json");

const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  source: "golden",
});

const SETS: ReadonlyArray<{ name: string; capabilities: ContextCapability[] }> = [
  { name: "none", capabilities: [] },
  { name: "the-capability", capabilities: [cap("execute", "group", "daemon")] },
  { name: "admin-system", capabilities: [cap("admin", "system", "*")] },
  { name: "execute-any-group", capabilities: [cap("execute", "group", "*")] },
  { name: "all-wildcard", capabilities: [cap("*", "*", "*")] },
  { name: "admin-but-denied", capabilities: [cap("admin", "system", "*"), cap("deny_execute", "group", "daemon")] },
];

const ASKS: ReadonlyArray<{ name: string; permission: string; objectType: string; objectId: string }> = [
  { name: "complete", permission: "execute", objectType: "group", objectId: "daemon" },
  { name: "half-no-object", permission: "use", objectType: "tool", objectId: "" },
  { name: "half-no-permission", permission: "", objectType: "tool", objectId: "Bash" },
];

const CHAINS: ReadonlyArray<{ name: string; value: string | null }> = [
  { name: "default", value: null },
  { name: "unknown-provider", value: "no-such-provider" },
  { name: "external-authority-only", value: "external-authority" },
];

let stateDir: string | null = null;
let deliveredRequests: Array<{ topic: string; data: Record<string, unknown> }> = [];
const createdContextIds = new Set<string>();

function dependencies(): Partial<ApprovalServiceDependencies> {
  return {
    now: () => 1_000,
    requestReply: (async <T>(topic: string, data: Record<string, unknown>) => {
      deliveredRequests.push({ topic, data });
      return { messageId: "msg_1" } as T;
    }) satisfies ApprovalServiceDependencies["requestReply"],
    finalizeSlackApproval: async () => {},
    respondSlackInteraction: async () => {},
    nats: {
      emit: async () => {},
      subscribe: (() =>
        (async function* () {
          // Nobody answers: a prompt that was posted ends in the timeout.
        })()) satisfies ApprovalServiceDependencies["nats"]["subscribe"],
    },
  };
}

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-approval-runtime-golden-");
  setApprovalGrantorRouterConfigForTest(() => ({ instances: {}, instanceToAccount: {} }));
  setPermissionAuditPublisherForTest(async () => {});
  deliveredRequests = [];
  setApprovalServiceDependenciesForTest(dependencies());
});

afterEach(async () => {
  setApprovalServiceDependenciesForTest();
  setApprovalGrantorRouterConfigForTest();
  setPermissionAuditPublisherForTest();
  for (const contextId of createdContextIds) dbDeleteContext(contextId);
  createdContextIds.clear();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function setChain(value: string | null): void {
  if (value === null) dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
  else dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, value);
}

function sorted(rows: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * The ONLY answers that change when `authorizeRuntimeContext` asks the permission source (PR 1e-2), declared by rule: a
 * question with an empty permission, object type or object id (`asks=half-*`). The old matcher let a holder of a wildcard
 * (`admin:system:*`, `*:*:*`, `execute:group:*`) inherit it, and anyone else got a card asking a person to approve a
 * capability with no object (and, approved, a capability with no object stored in the context). It is now refused before
 * anyone is asked, with its own reason. Every one of these rows moves toward NO and toward "nobody was asked"; none moves
 * toward allowed or toward a prompt. Every question with all three fields (`asks=complete`) is byte for byte the same.
 * The fixture keeps what the old code answered.
 */
const HALF_ASKED = /\|asks=half-/;

function isRefusalOfIncompleteCapability(value: unknown): boolean {
  const row = value as {
    allowed: boolean;
    approved: boolean;
    inherited: boolean;
    reason: string;
    promptPosted: boolean;
  };
  return (
    row.allowed === false &&
    row.approved === false &&
    row.inherited === false &&
    row.promptPosted === false &&
    row.reason.startsWith("Permission denied: the capability asked is incomplete")
  );
}

function check(rows: Record<string, unknown>) {
  const next = sorted(rows);
  if (process.env.UPDATE_GOLDEN === "1") {
    // The half-asked rows are declared changes: the fixture keeps what the old code answered for them (when it
    // already stores them), so a refresh does not rewrite history.
    const refreshed: Record<string, unknown> = { ...next };
    if (existsSync(GOLDEN_PATH)) {
      const stored = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>;
      for (const key of Object.keys(stored)) if (HALF_ASKED.test(key)) refreshed[key] = stored[key];
    }
    writeFileSync(GOLDEN_PATH, `${JSON.stringify(sorted(refreshed), null, 2)}\n`);
    return;
  }
  expect(existsSync(GOLDEN_PATH)).toBe(true);
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>;
  let declared = 0;
  for (const key of Object.keys(golden)) {
    if (!HALF_ASKED.test(key)) continue;
    expect(isRefusalOfIncompleteCapability(next[key]), key).toBe(true);
    // Never toward yes: the old answer was at least as open as the new one.
    const before = golden[key] as { allowed: boolean; promptPosted: boolean };
    const after = next[key] as { allowed: boolean; promptPosted: boolean };
    expect(after.allowed && !before.allowed, key).toBe(false);
    expect(after.promptPosted && !before.promptPosted, key).toBe(false);
    delete golden[key];
    delete next[key];
    declared += 1;
  }
  // 7 surfaces x 6 sets x 2 half-asked shapes.
  expect(declared).toBe(84);
  expect(next).toEqual(golden);
}

describe("approval service on a runtime context: the decisions before the move", () => {
  it("answers row for row what the checks answered before they asked the permission source", async () => {
    const admin = seedApprovalContact({
      phone: APPROVAL_TEST_SUPERADMIN_PHONE,
      name: "Admin",
      tags: ["permission.admin"],
    });
    const lead = seedApprovalContact({ phone: APPROVAL_TEST_LEAD_PHONE, name: "Lead", tags: ["lead"] });
    const blockedAdmin = createContact({
      phone: APPROVAL_TEST_STRANGER_PHONE,
      name: "Blocked admin",
      tags: ["permission.admin"],
      status: "blocked",
    });
    const slackOwner = seedApprovalContact({
      phone: APPROVAL_TEST_SLACK_OWNER_PHONE,
      name: "Slack owner",
      tags: ["permission.admin"],
      slack: { userId: APPROVAL_TEST_SLACK_OWNER_USER, instanceId: "main" },
    });
    void slackOwner;
    void APPROVAL_TEST_FAMILY_PHONE;

    const dmChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "5511999990001",
      chatType: "dm",
    });
    const groupChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363000000000009@g.us",
      chatType: "group",
    });

    type Surface = {
      name: string;
      build: () => {
        source: { channel: string; accountId: string; chatId: string };
        metadata: Record<string, unknown>;
      };
    };
    const whatsapp = (platformChatId: string, chatId: string, actor: string | null, resolution: string) => ({
      source: { channel: "whatsapp", accountId: "main", chatId: platformChatId },
      metadata: {
        ...(actor ? { actorPrincipal: actor } : {}),
        actorResolution: resolution,
        surfacePrincipal: `chat:${chatId}`,
      },
    });
    const SURFACES: Surface[] = [
      {
        name: "slack-lead",
        build: () => ({
          source: { channel: "slack", accountId: "main", chatId: "C123" },
          metadata: {
            approvalSource: { channel: "slack", accountId: "main", chatId: "C123", threadId: "1784000000.000001" },
            actorPrincipal: `contact:${lead.id}`,
            actorResolution: "resolved",
          },
        }),
      },
      { name: "dm-lead", build: () => whatsapp("5511999990001", dmChat.id, `contact:${lead.id}`, "resolved") },
      { name: "dm-admin", build: () => whatsapp("5511999990001", dmChat.id, `contact:${admin.id}`, "resolved") },
      {
        name: "dm-blocked-admin",
        build: () => whatsapp("5511999990001", dmChat.id, `contact:${blockedAdmin!.id}`, "resolved"),
      },
      { name: "dm-agent-actor", build: () => whatsapp("5511999990001", dmChat.id, "agent:helper", "resolved") },
      { name: "dm-unresolved", build: () => whatsapp("5511999990001", dmChat.id, null, "unresolved") },
      {
        name: "group-lead",
        build: () => whatsapp("120363000000000009@g.us", groupChat.id, `contact:${lead.id}`, "resolved"),
      },
    ];

    let counter = 0;
    async function ask(surface: Surface, set: (typeof SETS)[number], question: (typeof ASKS)[number]) {
      counter += 1;
      const built = surface.build();
      const context = dbCreateContext({
        contextId: `ctx_golden_${counter}`,
        contextKey: `rctx_golden_${counter}`,
        kind: "agent-runtime",
        sessionName: "golden-main",
        capabilities: set.capabilities,
        source: built.source,
        metadata: built.metadata,
        createdAt: 1000,
      });
      createdContextIds.add(context.contextId);
      deliveredRequests = [];
      const storedBefore = structuredClone(dbGetContext(context.contextId)?.capabilities ?? []);
      const result = await authorizeRuntimeContext({
        context,
        permission: question.permission,
        objectType: question.objectType,
        objectId: question.objectId,
        timeoutMs: 60,
      });
      // An incomplete capability is refused AND never stored (CHECKS.md): the stored list is the one from before the
      // call. Asserted here, in the matrix path, because the refusal predicate below only reads the answer.
      if (question.name.startsWith("half-")) {
        expect(
          dbGetContext(context.contextId)?.capabilities ?? [],
          `${surface.name}/${set.name}/${question.name}`,
        ).toEqual(storedBefore);
      }
      return {
        allowed: result.allowed,
        approved: result.approved,
        inherited: result.inherited,
        reason: (result.reason ?? "").replace(context.contextId, "<ctx>").slice(0, 160),
        promptPosted: deliveredRequests.length > 0,
        capabilitiesAfter: (dbGetContext(context.contextId)?.capabilities ?? []).length,
      };
    }

    const rows: Record<string, unknown> = {};
    // The surfaces that pose the questions, under the default chain, for every set and every shape of ask.
    setChain(null);
    for (const surface of SURFACES) {
      for (const set of SETS) {
        for (const question of ASKS) {
          rows[`runtime|chain=default|surface=${surface.name}|set=${set.name}|asks=${question.name}`] = await ask(
            surface,
            set,
            question,
          );
        }
      }
    }
    // Under the other provider chains, for the surfaces that decide on their own (a direct chat) and the complete ask.
    for (const chain of CHAINS.slice(1)) {
      setChain(chain.value);
      for (const surface of SURFACES.filter((s) => s.name.startsWith("dm-"))) {
        for (const set of [SETS[0]!, SETS[1]!, SETS[2]!]) {
          rows[`runtime|chain=${chain.name}|surface=${surface.name}|set=${set.name}|asks=complete`] = await ask(
            surface,
            set,
            ASKS[0]!,
          );
        }
      }
    }
    setChain(null);
    check(rows);
  });

  it("a source that cannot answer refuses with its cause and asks NOBODY: no card, no capability stored", async () => {
    const lead = seedApprovalContact({ phone: APPROVAL_TEST_LEAD_PHONE, name: "Lead", tags: ["lead"] });
    const chat = dbUpsertChat({ channel: "slack", instanceId: "main", platformChatId: "C123", chatType: "group" });
    const context = dbCreateContext({
      contextId: "ctx_golden_unavailable",
      contextKey: "rctx_golden_unavailable",
      kind: "agent-runtime",
      sessionName: "golden-main",
      capabilities: [cap("admin", "system", "*")],
      source: { channel: "slack", accountId: "main", chatId: "C123" },
      metadata: {
        approvalSource: { channel: "slack", accountId: "main", chatId: "C123", threadId: "1784000000.000001" },
        actorPrincipal: `contact:${lead.id}`,
        actorResolution: "resolved",
        surfacePrincipal: `chat:${chat.id}`,
      },
      createdAt: 1000,
    });
    createdContextIds.add(context.contextId);
    // The calculation behind the source fails to read what the context holds: the source cannot answer.
    const broken = spyOn(providerRuntime, "canWithCapabilityContext").mockImplementation(() => {
      throw new Error("capabilities store is locked");
    });
    let result: Awaited<ReturnType<typeof authorizeRuntimeContext>>;
    deliveredRequests = [];
    try {
      result = await authorizeRuntimeContext({
        context,
        permission: "execute",
        objectType: "group",
        objectId: "daemon",
        timeoutMs: 60,
      });
    } finally {
      broken.mockRestore();
    }

    expect(result).toMatchObject({ allowed: false, approved: false, inherited: false });
    expect(result.reason).toContain("the permission source could not answer");
    expect(result.reason).toContain("nobody was asked");
    expect(deliveredRequests).toEqual([]);
    expect(dbGetContext(context.contextId)?.capabilities).toEqual([cap("admin", "system", "*")]);
  });
});
