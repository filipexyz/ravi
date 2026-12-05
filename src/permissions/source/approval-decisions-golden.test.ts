// The golden of WHO MAY APPROVE (PR 1e-2 of the permission source): six places answer "may this person decide that?" or
// "does this person hold that?" by asking the capability matcher, or the owner tag, directly:
//   - `actorCanGrantRequestedPermission` (approval/grantor: the verified sender may grant what is asked),
//   - `contactHoldsAdmin` and `contactHoldsFullAccessInChat` (grant-requests: who is offered a prompt, and whether a
//     grant would change nothing),
//   - the owner set of a plan that widens an agent (`decideGrantRequest`, `previewGrantRequest`),
//   - `isInstallationOwner` (decisions/org-tag: who may answer an org decision),
//   - `capabilitySetCovers` (the delegation algebra).
// Taken from the code as it is, before those checks move behind the source, and kept byte for byte by the change that
// moves them, except the rows declared below. A byte of difference toward YES is an approver who could not and now can:
// stop and read it, never edit the fixture to fit. Every question is asked under three provider chains, because these
// checks read an explicit snapshot and must not depend on a chain.
//
// Regenerate (only for an intended, reviewed change of the rule itself): UPDATE_GOLDEN=1 bun test <this file>.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { actorCanGrantRequestedPermission } from "../../approval/grantor.js";
import { seedApprovalContact } from "../../approval/test-support.js";
import { createContact } from "../../contacts.js";
import { isInstallationOwner } from "../../decisions/org-tag.js";
import { dbCreateAgent, dbDeleteSetting, dbSetSetting, dbUpdateAgent, dbUpsertChat } from "../../router/router-db.js";
import type { ContextCapability } from "../../router/router-db.js";
import { dbCreateTagDefinition } from "../../tags/index.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { setPermissionAuditPublisherForTest } from "../denials.js";
import { capabilitySetCovers } from "../delegation.js";
import {
  contactHoldsAdmin,
  contactHoldsFullAccessInChat,
  decideGrantRequest,
  previewGrantRequest,
  requestGrant,
  GRANT_REQUEST_TTL_MS,
  type GrantRequestServiceDependencies,
} from "../grant-requests/service.js";
import type { GrantApprovalChannelAdapter, GrantRequestPlan, ReachableContact } from "../grant-requests/types.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../provider-registry.js";
// The terminal of the operator is the owner side: loading this registers the check that lets a test block a contact.
import "./owner-check.js";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "approval-decisions.golden.json");
/**
 * The second declared change (04/12/2026, the owner: no authorization reaches another person): a grant request is
 * offered to the installation owner only, whatever the plan. Every row it moves is listed with what the code answered
 * before and answers now: `offered` for a contact-chat plan goes from every admin to the owner, and a decision by
 * anyone but the owner is `not_grantor`. None moves toward a decision by someone other than the owner.
 */
const OWNER_ONLY_CHANGES_PATH = join(import.meta.dir, "fixtures", "approval-decisions.owner-only.changes.json");
const OWNER_ONLY_CHANGES = JSON.parse(readFileSync(OWNER_ONLY_CHANGES_PATH, "utf8")) as Record<
  string,
  { before: unknown; after: unknown }
>;

const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  source: "golden",
});

const CHAINS: ReadonlyArray<{ name: string; value: string | null }> = [
  { name: "default", value: null },
  { name: "unknown-provider", value: "no-such-provider" },
  { name: "external-authority-only", value: "external-authority" },
];

const SETS: ReadonlyArray<{ name: string; capabilities: ContextCapability[] }> = [
  { name: "none", capabilities: [] },
  { name: "execute-any", capabilities: [cap("execute", "executable", "*")] },
  { name: "execute-sleep", capabilities: [cap("execute", "executable", "sleep")] },
  { name: "admin-system", capabilities: [cap("admin", "system", "*")] },
  { name: "tool-only", capabilities: [cap("use", "tool", "Bash")] },
  {
    name: "execute-any-but-denied",
    capabilities: [cap("execute", "executable", "*"), cap("deny_execute", "executable", "*")],
  },
  { name: "admin-but-denied", capabilities: [cap("admin", "system", "*"), cap("deny_admin", "system", "*")] },
  { name: "toolgroup-and-tools", capabilities: [cap("use", "toolgroup", "*"), cap("use", "tool", "Read")] },
  { name: "all-wildcard", capabilities: [cap("*", "*", "*")] },
];

const REQUIRED: ReadonlyArray<{ name: string; required: ContextCapability[] }> = [
  { name: "empty", required: [] },
  { name: "execute-sleep", required: [cap("execute", "executable", "sleep")] },
  { name: "admin-system", required: [cap("admin", "system", "*")] },
  { name: "tool-read", required: [cap("use", "tool", "Read")] },
  { name: "toolgroup-named", required: [cap("use", "toolgroup", "coding")] },
  { name: "toolgroup-star", required: [cap("use", "toolgroup", "*")] },
  { name: "two-capabilities", required: [cap("use", "tool", "Read"), cap("execute", "executable", "sleep")] },
  { name: "incomplete-permission", required: [cap("", "executable", "sleep")] },
  { name: "incomplete-object", required: [cap("execute", "executable", "")] },
];

let stateDir: string | null = null;
let nowMs = 1_000_000;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-approval-golden-");
  setPermissionAuditPublisherForTest(async () => {});
  nowMs = 1_000_000;
});

afterEach(async () => {
  setPermissionAuditPublisherForTest();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function setChain(value: string | null): void {
  if (value === null) dbDeleteSetting(PERMISSION_PROVIDER_IDS_SETTING);
  else dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, value);
}

function outcome(fn: () => unknown): string {
  try {
    const value = fn();
    return typeof value === "boolean" ? String(value) : `ok:${JSON.stringify(value)}`;
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = error instanceof Error ? error.message : String(error);
    return `throws:${code ?? "?"}:${message}`;
  }
}

function sorted(rows: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * The ONLY answers that change when these checks ask the permission source (PR 1e-2), declared one by one, all toward
 * NO (none toward yes):
 *  - `covers` over a half-asked requirement (an empty permission or object id): the old matcher answered "covered" when
 *    the set held a wildcard (`admin:system:*`, or `execute:executable:*` for the empty object), so a requirement nobody
 *    can name was covered by whoever held everything. The source refuses an incomplete candidate: not covered.
 *  - `is-installation-owner` for a contact tagged `permission-owner` that is blocked or pending: the org decisions
 *    counted any tagged contact, while the owner of a plan that widens an agent and the turn of the owner already
 *    required `allowed`. One definition now (`installationOwnerContactIds`): a contact that holds no capability is no owner.
 * The fixture keeps what the old code answered; any other difference fails the test.
 */
const DECLARED_CHANGES: Readonly<Record<string, { before: string; after: string }>> = {
  "covers|chain=default|set=admin-but-denied|required=incomplete-object": { before: "true", after: "false" },
  "covers|chain=default|set=admin-but-denied|required=incomplete-permission": { before: "true", after: "false" },
  "covers|chain=default|set=admin-system|required=incomplete-object": { before: "true", after: "false" },
  "covers|chain=default|set=admin-system|required=incomplete-permission": { before: "true", after: "false" },
  "covers|chain=default|set=execute-any|required=incomplete-object": { before: "true", after: "false" },
  "covers|chain=external-authority-only|set=admin-but-denied|required=incomplete-object": {
    before: "true",
    after: "false",
  },
  "covers|chain=external-authority-only|set=admin-but-denied|required=incomplete-permission": {
    before: "true",
    after: "false",
  },
  "covers|chain=external-authority-only|set=admin-system|required=incomplete-object": {
    before: "true",
    after: "false",
  },
  "covers|chain=external-authority-only|set=admin-system|required=incomplete-permission": {
    before: "true",
    after: "false",
  },
  "covers|chain=external-authority-only|set=execute-any|required=incomplete-object": { before: "true", after: "false" },
  "covers|chain=unknown-provider|set=admin-but-denied|required=incomplete-object": { before: "true", after: "false" },
  "covers|chain=unknown-provider|set=admin-but-denied|required=incomplete-permission": {
    before: "true",
    after: "false",
  },
  "covers|chain=unknown-provider|set=admin-system|required=incomplete-object": { before: "true", after: "false" },
  "covers|chain=unknown-provider|set=admin-system|required=incomplete-permission": { before: "true", after: "false" },
  "covers|chain=unknown-provider|set=execute-any|required=incomplete-object": { before: "true", after: "false" },
  "is-installation-owner|contact=blocked-owner": { before: "true", after: "false" },
  "is-installation-owner|contact=pending-owner": { before: "true", after: "false" },
};

function check(rows: Record<string, unknown>) {
  const next = sorted(rows);
  if (process.env.UPDATE_GOLDEN === "1") {
    // A refresh must not rewrite history: the current answers of the declared rows have to be the declared `after`,
    // and the fixture keeps the declared `before` (what the code answered before the move).
    const refreshed: Record<string, unknown> = { ...next };
    for (const [key, change] of Object.entries(DECLARED_CHANGES)) {
      expect(next[key], key).toBe(change.after);
      refreshed[key] = change.before;
    }
    for (const [key, change] of Object.entries(OWNER_ONLY_CHANGES)) {
      expect(next[key], key).toEqual(change.after);
      refreshed[key] = change.before;
    }
    writeFileSync(GOLDEN_PATH, `${JSON.stringify(sorted(refreshed), null, 2)}\n`);
    return;
  }
  expect(existsSync(GOLDEN_PATH)).toBe(true);
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>;
  for (const [key, change] of Object.entries(DECLARED_CHANGES)) {
    expect(golden[key]).toBe(change.before);
    expect(next[key]).toBe(change.after);
    delete golden[key];
    delete next[key];
  }
  for (const [key, change] of Object.entries(OWNER_ONLY_CHANGES)) {
    expect(golden[key], key).toEqual(change.before);
    expect(next[key], key).toEqual(change.after);
    delete golden[key];
    delete next[key];
  }
  expect(next).toEqual(golden);
}

/** The people of the scenarios. Ids are random per run, so every answer names the person, never the id. */
const PEOPLE = [
  { name: "admin", phone: "5511987009611", tags: ["permission.admin"], status: "allowed" },
  { name: "second-admin", phone: "5511987009612", tags: ["permission.admin"], status: "allowed" },
  { name: "owner", phone: "5511987009613", tags: ["permission-owner"], status: "allowed" },
  { name: "superadmin", phone: "5511987009614", tags: ["permission.superadmin"], status: "allowed" },
  { name: "lead", phone: "5511987009615", tags: ["lead"], status: "allowed" },
  { name: "blocked-admin", phone: "5511987009616", tags: ["permission.admin"], status: "blocked" },
  { name: "blocked-owner", phone: "5511987009617", tags: ["permission-owner"], status: "blocked" },
  { name: "pending-owner", phone: "5511987009618", tags: ["permission-owner"], status: "pending" },
  { name: "pending-admin", phone: "5511987009619", tags: ["permission.admin"], status: "pending" },
  // Holds one specific capability and not admin: the only person for whom "what is asked" and "full access" differ.
  { name: "tool-user", phone: "5511987009620", tags: ["permission-bashonly"], status: "allowed" },
] as const;

function seedPeople(): Map<string, string> {
  const idByName = new Map<string, string>();
  dbCreateTagDefinition({
    slug: "permission-bashonly",
    label: "Bash only",
    kind: "system",
    source: "permissions",
    metadata: { permissions: { capabilities: ["use:tool:Bash"] } },
  });
  for (const person of PEOPLE) {
    // A contact born blocked or pending: moving a contact to blocked is the owner's act and is refused here.
    const contact =
      person.status === "allowed"
        ? seedApprovalContact({ phone: person.phone, name: person.name, tags: [...person.tags] })
        : createContact({ phone: person.phone, name: person.name, tags: [...person.tags], status: person.status });
    idByName.set(person.name, contact!.id);
  }
  return idByName;
}

function nameOf(idByName: Map<string, string>, id: string | undefined | null): string {
  if (!id) return "none";
  for (const [name, value] of idByName) if (value === id) return name;
  return "other";
}

function fakeAdapter(reachable: ReachableContact[]): GrantApprovalChannelAdapter {
  return {
    channel: "chan-a",
    listReachableContacts: () => reachable,
    deliver: async ({ contactId, request }) => ({ ref: { messageId: `chan-a-${request.id}-${contactId}` } }),
  };
}

function deps(adapters: GrantApprovalChannelAdapter[]): GrantRequestServiceDependencies {
  return { now: () => nowMs, adapters: () => adapters, ttlMs: GRANT_REQUEST_TTL_MS };
}

describe("who may approve: the decisions before the move", () => {
  it("answers byte for byte what the checks answered before they asked the permission source", async () => {
    const ids = seedPeople();
    const rows: Record<string, unknown> = {};
    const requester = { agentId: "main", sessionName: "main", channel: "whatsapp" };

    // 1. The grantor gate: the verified sender, what is asked, and the chain.
    const ASKS: ReadonlyArray<{
      name: string;
      permission?: string | null;
      objectType?: string | null;
      objectId?: string | null;
    }> = [
      { name: "nothing" },
      { name: "full-access", permission: "admin", objectType: "system", objectId: "*" },
      { name: "tool-bash", permission: "use", objectType: "tool", objectId: "Bash" },
      { name: "execute-any", permission: "execute", objectType: "executable", objectId: "*" },
      { name: "half-no-object", permission: "use", objectType: "tool", objectId: "" },
      { name: "half-no-permission", permission: "", objectType: "tool", objectId: "Bash" },
      { name: "blank-spaces", permission: " ", objectType: " ", objectId: " " },
    ];
    for (const chain of CHAINS) {
      setChain(chain.value);
      for (const person of [
        ...PEOPLE.map((p) => ({ name: p.name, senderId: p.phone })),
        { name: "unknown", senderId: "5511900000000" },
        { name: "empty-sender", senderId: "  " },
      ]) {
        for (const ask of ASKS) {
          const result = actorCanGrantRequestedPermission({
            channel: "whatsapp",
            senderId: person.senderId,
            ...(ask.permission !== undefined ? { permission: ask.permission } : {}),
            ...(ask.objectType !== undefined ? { objectType: ask.objectType } : {}),
            ...(ask.objectId !== undefined ? { objectId: ask.objectId } : {}),
          });
          rows[`grantor|chain=${chain.name}|sender=${person.name}|asks=${ask.name}`] = {
            allowed: result.allowed,
            reason: result.reason,
            subject: result.subjectId ? nameOf(ids, result.subjectId) : null,
          };
        }
      }
    }

    // 2. Who holds admin, and who holds full access in a chat (a chat with no grants and a chat that has one).
    dbCreateAgent({ id: "xone", cwd: "/tmp/xone" });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363000000000001@g.us",
      chatType: "group",
      title: "Customer group",
    });
    for (const chain of CHAINS) {
      setChain(chain.value);
      for (const person of PEOPLE) {
        const id = ids.get(person.name)!;
        rows[`holds-admin|chain=${chain.name}|contact=${person.name}`] = outcome(() => contactHoldsAdmin(id));
        rows[`holds-full-access-in-chat|chain=${chain.name}|contact=${person.name}`] = outcome(() =>
          contactHoldsFullAccessInChat(id, chat.id),
        );
      }
    }

    // 3. The owner of the installation, as the org decisions ask it, and the same people as the owner set of a plan that
    // widens an agent (who is OFFERED the prompt). Owners that are blocked or pending are the interesting rows.
    for (const person of PEOPLE) {
      rows[`is-installation-owner|contact=${person.name}`] = outcome(() => isInstallationOwner(ids.get(person.name)));
    }
    rows["is-installation-owner|contact=none"] = outcome(() => isInstallationOwner(null));
    rows["is-installation-owner|contact=unknown-id"] = outcome(() => isInstallationOwner("ctc_no_such_contact"));

    const everyone = PEOPLE.map((p) => ({ contactId: ids.get(p.name)!, address: {} }));
    type World = { chatId: string; agentId: string };
    const contactChatPlan = (contactName: string, raise = false, world?: World): GrantRequestPlan => ({
      profile: "full-access",
      contactId: ids.get(contactName)!,
      chatId: world?.chatId ?? chat.id,
      executorAgentId: world?.agentId ?? "xone",
      contactLabel: contactName,
      chatLabel: "Customer group",
      ...(raise ? { raiseExecutorCeiling: true } : {}),
    });
    const widenPlan = (world?: World): GrantRequestPlan =>
      ({
        profile: "agent-contact-sandbox" as const,
        agentId: world?.agentId ?? "xone",
        agentLabel: world?.agentId ?? "xone",
        beforeContactSandbox: "restricted",
      }) as unknown as GrantRequestPlan;
    dbUpdateAgent("xone", { defaults: { runtimePermissions: { contactSandbox: "restricted" } } });
    // Approving applies the grant, so every decision runs in a world of its own: its own chat and its own agent.
    let worldCount = 0;
    const freshWorld = (): World => {
      worldCount += 1;
      const agentId = `world-${worldCount}`;
      dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
      dbUpdateAgent(agentId, { defaults: { runtimePermissions: { contactSandbox: "restricted" } } });
      const worldChat = dbUpsertChat({
        channel: "whatsapp",
        instanceId: "main",
        platformChatId: `1203630000000${String(worldCount).padStart(5, "0")}@g.us`,
        chatType: "group",
        title: `World ${worldCount}`,
      });
      return { chatId: worldChat.id, agentId };
    };

    for (const chain of CHAINS) {
      setChain(chain.value);
      for (const [label, plan] of [
        ["contact-chat", contactChatPlan("lead")],
        ["contact-chat-raises-executor", contactChatPlan("lead", true)],
        ["widens-an-agent", widenPlan()],
      ] as const) {
        rows[`offered|chain=${chain.name}|plan=${label}`] = outcome(() =>
          previewGrantRequest(plan, deps([fakeAdapter(everyone)])).grantors.map((g) => nameOf(ids, g.contactId)),
        );
      }
    }
    setChain(null);

    // 4. The decision itself, one approver at a time, on a fresh request each (so a claimed request never leaks into the
    // next row). The prompt was delivered to `deliveredTo`; the answer comes from the verified sender `by`.
    type Scenario = {
      name: string;
      plan: (world: World) => GrantRequestPlan;
      by: string | { senderId: string };
      deliveredTo?: "same" | "other" | "nobody";
      afterMs?: number;
    };
    const scenarios: Scenario[] = [
      { name: "admin-approves", plan: (w) => contactChatPlan("lead", false, w), by: "admin" },
      { name: "second-admin-approves", plan: (w) => contactChatPlan("lead", false, w), by: "second-admin" },
      { name: "superadmin-approves", plan: (w) => contactChatPlan("lead", false, w), by: "superadmin" },
      { name: "owner-approves-chat-plan", plan: (w) => contactChatPlan("lead", false, w), by: "owner" },
      { name: "lead-tries", plan: (w) => contactChatPlan("pending-admin", false, w), by: "lead" },
      { name: "grantee-tries-own-access", plan: (w) => contactChatPlan("lead", false, w), by: "lead" },
      { name: "blocked-admin-tries", plan: (w) => contactChatPlan("lead", false, w), by: "blocked-admin" },
      { name: "pending-admin-tries", plan: (w) => contactChatPlan("lead", false, w), by: "pending-admin" },
      { name: "unknown-sender", plan: (w) => contactChatPlan("lead", false, w), by: { senderId: "5511900000000" } },
      { name: "empty-sender", plan: (w) => contactChatPlan("lead", false, w), by: { senderId: " " } },
      {
        name: "card-of-another-person",
        plan: (w) => contactChatPlan("lead", false, w),
        by: "admin",
        deliveredTo: "other",
      },
      {
        name: "card-delivered-to-nobody",
        plan: (w) => contactChatPlan("lead", false, w),
        by: "admin",
        deliveredTo: "nobody",
      },
      {
        name: "expired",
        plan: (w) => contactChatPlan("lead", false, w),
        by: "admin",
        afterMs: GRANT_REQUEST_TTL_MS + 1,
      },
      { name: "widen-admin-not-owner", plan: (w) => widenPlan(w), by: "admin" },
      { name: "widen-owner", plan: (w) => widenPlan(w), by: "owner" },
      { name: "widen-blocked-owner", plan: (w) => widenPlan(w), by: "blocked-owner" },
      { name: "widen-pending-owner", plan: (w) => widenPlan(w), by: "pending-owner" },
      { name: "widen-superadmin", plan: (w) => widenPlan(w), by: "superadmin" },
      { name: "raise-executor-admin-not-owner", plan: (w) => contactChatPlan("lead", true, w), by: "admin" },
      { name: "raise-executor-owner", plan: (w) => contactChatPlan("lead", true, w), by: "owner" },
    ];
    for (const chain of CHAINS) {
      setChain(chain.value);
      for (const scenario of scenarios) {
        nowMs = 1_000_000;
        const plan = scenario.plan(freshWorld());
        const key = `decide|chain=${chain.name}|scenario=${scenario.name}`;
        let created: Awaited<ReturnType<typeof requestGrant>>;
        try {
          created = await requestGrant({ plan, requester }, deps([fakeAdapter(everyone)]));
        } catch (error) {
          rows[key] = `no-request:${(error as { code?: string }).code ?? "?"}`;
          continue;
        }
        const approverId = typeof scenario.by === "string" ? ids.get(scenario.by)! : "";
        const senderId =
          typeof scenario.by === "string" ? PEOPLE.find((p) => p.name === scenario.by)!.phone : scenario.by.senderId;
        const deliveredTo =
          scenario.deliveredTo === "other"
            ? ids.get("second-admin") === approverId
              ? ids.get("admin")!
              : ids.get("second-admin")!
            : scenario.deliveredTo === "nobody"
              ? ""
              : approverId;
        nowMs += scenario.afterMs ?? 0;
        const result = decideGrantRequest(
          { requestId: created.request.id, decision: "approve", actor: { channel: "whatsapp", senderId }, deliveredTo },
          deps([fakeAdapter(everyone)]),
        );
        rows[key] = {
          kind: result.kind,
          reason: result.kind === "refused" ? result.reason : null,
          status: result.request?.status ?? null,
          decidedBy: result.request?.decidedByContactId ? nameOf(ids, result.request.decidedByContactId) : null,
          offeredTo: created.request.grantorContactIds.map((id) => nameOf(ids, id)),
        };
        nowMs = 1_000_000;
      }
    }
    setChain(null);

    // 5. The delegation algebra: an explicit set covers what is required.
    for (const chain of CHAINS) {
      setChain(chain.value);
      for (const set of SETS) {
        for (const required of REQUIRED) {
          rows[`covers|chain=${chain.name}|set=${set.name}|required=${required.name}`] = outcome(() =>
            capabilitySetCovers(set.capabilities, required.required),
          );
        }
      }
    }
    setChain(null);

    check(rows);
  });
});
