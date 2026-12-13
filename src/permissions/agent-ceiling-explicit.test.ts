// What a grant writes on an agent's ceiling when a break-glass wildcard the agent holds already covers the capability.
// One rule for every caller (allow --to agent, allow --to contact --agent, resolve, an approved card):
// - an ordinary capability (mutate:apps:run) is written explicitly, so it outlives the break-glass and the inventory
//   names its source, and it outlives a full-access profile being taken away; while break-glass is held a turn
//   reaches nothing new, because the admin shortcut already reached it;
// - a named entry under a break-glass wildcard (execute:executable:ssh, admin:system:users) is never written: a
//   person's turn holds the wildcard back but would let the explicit entry through, so writing it would open that power
//   to every person with no chat grant. The ceiling stays unchanged and the operator is told why and what to do.
import { sleepSync } from "bun";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ContractError } from "../cli/agent-contract.js";
import { AgentsCommands } from "../cli/commands/agents.js";
import { PermissionsCommands } from "../cli/commands/permissions.js";
import { createContact } from "../contacts.js";
import { attachTagSlugsToAsset, dbGetTagDefinition } from "../tags/index.js";
import { dbCreateAgent, dbGetAgent, dbUpdateAgent, dbUpsertChat, type ContextCapability } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  ensureAgentRuntimeCapability,
  getAgentRuntimePermissionsConfigFromDefaults,
  materializeAgentDefaultCapabilities,
  namesUnderBreakGlass,
} from "./agent-default-capabilities-provider.js";
import {
  applyPermissionGrant,
  BUILT_IN_ADMIN_PROFILE_MESSAGE,
  ensureAgentCeilingCapability,
  upsertPermissionProfileDefinition,
} from "./apply-grant.js";
import { runApprovedBreakGlassGrant } from "./break-glass.js";
import { canWithCapabilities } from "./capability-snapshot.js";
import { dbListContactChatGrants } from "./contact-chat-grants.js";
import { getPermissionDenial, recordPermissionDenial } from "./denials.js";
import { deriveTurnPower } from "./source/turn-power.js";

let stateDir: string | null = null;
const AGENT = "ceiling-explicit-agent";
const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
});
const ceiling = (): ContextCapability[] =>
  (getAgentRuntimePermissionsConfigFromDefaults(dbGetAgent(AGENT)?.defaults)?.capabilities ?? []).filter(
    (c): c is ContextCapability => typeof c !== "string",
  );
const ceilingKeys = () => ceiling().map((c) => `${c.permission}:${c.objectType}:${c.objectId}`);
let chatSeq = 0;
const chat = () =>
  dbUpsertChat({
    channel: "whatsapp",
    instanceId: "main",
    platformChatId: `12036340000001${String(++chatSeq).padStart(4, "0")}@g.us`,
    chatType: "group",
  });
const person = (name: string) =>
  createContact({ phone: `+1555000${String(1400 + ++chatSeq)}`, name, status: "allowed" });
/** What a person with no grant may do in a chat of their own, on this agent, right now. */
const strangerCan = (permission: string, objectType: string, objectId: string) => {
  const stranger = person("Stranger");
  const where = chat();
  const turn = deriveTurnPower({
    agentId: AGENT,
    // The ceiling as a turn sees it: explicit entries and what the profile expands to.
    capabilities: materializeAgentDefaultCapabilities(AGENT),
    observationCapabilities: [],
    compartment: { type: "chat", id: where.id },
    actorPrincipal: { subjectType: "contact", subjectId: stranger.id },
    actorResolution: "resolved",
    surfacePrincipal: { subjectType: "chat", subjectId: where.id },
    relayCaller: () => ({}),
  });
  return canWithCapabilities(turn.capabilities, permission, objectType, objectId);
};
const withBreakGlass = (...entries: ContextCapability[]) =>
  runApprovedBreakGlassGrant("test fixture", () => {
    for (const entry of entries) ensureAgentRuntimeCapability(AGENT, entry);
  });

const fullAccessProfile = () =>
  runApprovedBreakGlassGrant("test fixture", () =>
    dbUpdateAgent(AGENT, { defaults: { runtimePermissions: { profile: "full-access" } } }),
  );
const ceilingOps = (payload: {
  operations: Array<{ kind: string; status: string; target?: string; capability?: string }>;
}) =>
  payload.operations
    .filter((op) => op.kind === "agent-profile" || op.kind === "agent-ceiling")
    .map((op) => ({ kind: op.kind, target: op.target, capability: op.capability, status: op.status }));
/** A full-access agent (through its profile only) with the given explicit entries. */
const fullAccessAgent = (agentId: string, capabilities: string[] = []) => {
  dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
  runApprovedBreakGlassGrant("test fixture", () =>
    dbUpdateAgent(agentId, {
      defaults: { runtimePermissions: { profile: "full-access", ...(capabilities.length ? { capabilities } : {}) } },
    }),
  );
};
const storedOf = (agentId: string) =>
  (getAgentRuntimePermissionsConfigFromDefaults(dbGetAgent(agentId)?.defaults)?.capabilities ?? []).map((c) =>
    typeof c === "string" ? c : `${c.permission}:${c.objectType}:${c.objectId}`,
  );
const contractError = (fn: () => unknown): ContractError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ContractError) return error;
    throw error;
  }
  throw new Error("Expected a ContractError");
};

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-ceiling-explicit-");
  dbCreateAgent({ id: AGENT, cwd: "/tmp/ceiling-explicit-agent" });
});
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("an ordinary capability only break-glass covered is written explicitly", () => {
  it("writes mutate:apps:run on an admin agent, keeps the admin, and a second run is unchanged", () => {
    withBreakGlass(cap("admin", "system", "*"));
    const result = ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("mutate", "apps", "run") });
    expect(result.status).toBe("applied");
    // Only the explicit wildcard covered it (no profile): the message names that source alone.
    expect(result.message).toBe(
      "Added capability to agent runtime ceiling explicitly; before, only a break-glass wildcard covered it.",
    );
    expect(ceilingKeys()).toEqual(expect.arrayContaining(["admin:system:*", "mutate:apps:run"]));
    expect(ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("mutate", "apps", "run") }).status).toBe(
      "unchanged",
    );
  });

  it("stays unchanged when an ordinary capability already covers it", () => {
    ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("use", "app", "*") });
    expect(ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("use", "app", "omie") }).status).toBe(
      "unchanged",
    );
  });

  it("writes a different break-glass entry that only another break-glass wildcard covered", () => {
    withBreakGlass(cap("admin", "system", "*"));
    const result = runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("execute", "executable", "*") }),
    );
    expect(result.status).toBe("applied");
    expect(ceilingKeys()).toEqual(expect.arrayContaining(["admin:system:*", "execute:executable:*"]));
  });

  it("a preview writes nothing, directly and through allow", () => {
    withBreakGlass(cap("admin", "system", "*"));
    const before = ceilingKeys();
    const direct = ensureAgentCeilingCapability({
      agentId: AGENT,
      capability: cap("mutate", "apps", "run"),
      dryRun: true,
    });
    expect(direct.status).toBe("planned");
    expect(direct.message).toContain("Will add");
    expect(ceilingKeys()).toEqual(before);
    const payload = new PermissionsCommands().allow(
      "apps-run",
      `agent:${AGENT}`,
      undefined,
      "mutate:apps:run",
      undefined,
      undefined,
      false,
      true,
    );
    const planned = payload.operations.find((op) => op.kind === "agent-profile");
    expect(planned?.status).toBe("planned");
    // The public preview carries the same warning the apply will give.
    expect(planned?.message).toContain("Will add the capability to the agent runtime ceiling explicitly");
    expect(ceilingKeys()).toEqual(before);
  });

  it("a preview of overlapping capabilities promises only what the apply writes, in either order", () => {
    const cases = [
      // Pattern first: it covers the named skill, so only the pattern is written.
      {
        agentId: "overlap-pattern-first",
        caps: "use:skill:review*,use:skill:review-one",
        written: ["use:skill:review*"],
      },
      // Named first: the named skill does not cover the pattern, so both are written.
      {
        agentId: "overlap-named-first",
        caps: "use:skill:review-one,use:skill:review*",
        written: ["use:skill:review-one", "use:skill:review*"],
      },
    ];
    for (const { agentId, caps, written } of cases) {
      dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
      runApprovedBreakGlassGrant("test fixture", () =>
        dbUpdateAgent(agentId, { defaults: { runtimePermissions: { profile: "full-access" } } }),
      );
      const stored = () =>
        (getAgentRuntimePermissionsConfigFromDefaults(dbGetAgent(agentId)?.defaults)?.capabilities ?? []).map((c) =>
          typeof c === "string" ? c : `${c.permission}:${c.objectType}:${c.objectId}`,
        );
      const allow = (apply: boolean) =>
        new PermissionsCommands().allow(
          `skills-${agentId}`,
          `agent:${agentId}`,
          undefined,
          caps,
          undefined,
          undefined,
          apply,
          true,
        );
      const preview = allow(false);
      // The preview writes nothing.
      expect(stored()).toEqual([]);
      const applied = allow(true);
      // Item by item, the preview says what the apply did: planned where it wrote, unchanged where it did not.
      expect(
        ceilingOps(preview).map((op) => ({ ...op, status: op.status === "planned" ? "applied" : op.status })),
      ).toEqual(ceilingOps(applied));
      // What it promised to write is exactly what is now stored.
      const promised = ceilingOps(preview)
        .filter((op) => op.status === "planned")
        .map((op) => op.capability);
      expect(stored()).toEqual(promised as string[]);
      expect(stored()).toEqual(written);
      if (written.length === 1) {
        expect(preview.operations.find((op) => op.capability === "use:skill:review-one")?.message).toContain(
          "an earlier capability of this plan already covers it",
        );
      }
    }
  });

  it("one command over several agents and executors: the preview equals the apply per agent and item", () => {
    // A and C start empty, B already holds the pattern; A is both a target and an executor of the same command.
    fullAccessAgent("multi-a");
    fullAccessAgent("multi-b", ["use:skill:review*"]);
    fullAccessAgent("multi-c");
    const allow = (apply: boolean) =>
      new PermissionsCommands().allow(
        "multi-skills",
        "agent:multi-a,agent:multi-b",
        "multi-a,multi-c",
        "use:skill:review*,use:skill:review-one",
        undefined,
        undefined,
        apply,
        true,
      );
    const preview = allow(false);
    expect([storedOf("multi-a"), storedOf("multi-b"), storedOf("multi-c")]).toEqual([[], ["use:skill:review*"], []]);
    const p = "use:skill:review*";
    const e = "use:skill:review-one";
    expect(ceilingOps(preview)).toEqual([
      { kind: "agent-profile", target: "agent:multi-a", capability: p, status: "planned" },
      { kind: "agent-profile", target: "agent:multi-a", capability: e, status: "unchanged" },
      { kind: "agent-profile", target: "agent:multi-b", capability: p, status: "unchanged" },
      { kind: "agent-profile", target: "agent:multi-b", capability: e, status: "unchanged" },
      // A as executor sees what the same plan wrote on A as a target.
      { kind: "agent-ceiling", target: "agent:multi-a", capability: p, status: "unchanged" },
      { kind: "agent-ceiling", target: "agent:multi-a", capability: e, status: "unchanged" },
      // C does not borrow A's plan.
      { kind: "agent-ceiling", target: "agent:multi-c", capability: p, status: "planned" },
      { kind: "agent-ceiling", target: "agent:multi-c", capability: e, status: "unchanged" },
    ]);
    // Covered by what is stored says so; covered by an earlier item of this plan says that instead.
    const messageOf = (kind: string, target: string, capability: string) =>
      preview.operations.find((op) => op.kind === kind && op.target === target && op.capability === capability)
        ?.message;
    expect(messageOf("agent-profile", "agent:multi-b", p)).toBe(
      "Agent runtime ceiling already includes this capability.",
    );
    expect(messageOf("agent-profile", "agent:multi-a", e)).toContain(
      "an earlier capability of this plan already covers it",
    );
    const applied = allow(true);
    expect(
      ceilingOps(preview).map((op) => ({ ...op, status: op.status === "planned" ? "applied" : op.status })),
    ).toEqual(ceilingOps(applied));
    expect([storedOf("multi-a"), storedOf("multi-b"), storedOf("multi-c")]).toEqual([[p], [p], [p]]);
  });

  it("allow --to contact --agent: an ordinary capability the executor lacks is planned, then written", () => {
    fullAccessAgent("executor-ordinary");
    const personA = person("Person A");
    const chatA = chat();
    const allow = (apply: boolean) =>
      new PermissionsCommands().allow(
        "executor-skills",
        `contact:${personA.id}`,
        "executor-ordinary",
        "use:skill:review*,use:skill:review-one",
        undefined,
        undefined,
        apply,
        true,
        chatA.id,
      );
    const preview = allow(false);
    expect(storedOf("executor-ordinary")).toEqual([]);
    expect(ceilingOps(preview).map((op) => op.status)).toEqual(["planned", "unchanged"]);
    const applied = allow(true);
    expect(ceilingOps(applied).map((op) => op.status)).toEqual(["applied", "unchanged"]);
    expect(storedOf("executor-ordinary")).toEqual(["use:skill:review*"]);
  });

  it("a batch --apply refuses promises no write in its preview, in either order, and writes nothing", () => {
    for (const [agentId, caps] of [
      ["refused-skill-first", "use:skill:read-doc,admin:system:reports"],
      ["refused-admin-first", "admin:system:reports,use:skill:read-doc"],
    ]) {
      fullAccessAgent(agentId);
      const allow = (apply: boolean) =>
        new PermissionsCommands().allow(
          `p-${agentId}`,
          `agent:${agentId}`,
          undefined,
          caps,
          undefined,
          undefined,
          apply,
          true,
        );
      const preview = allow(false);
      const ops = preview.operations.filter((op) => op.kind === "agent-profile");
      // Nothing in the preview is promised as a write: the ordinary skill is blocked with the reason, the named admin
      // entry is kept behind break-glass with the operator's way to ask for it.
      expect(preview.operations.some((op) => op.status === "planned")).toBe(false);
      const skill = ops.find((op) => op.capability === "use:skill:read-doc");
      expect(skill?.status).toBe("blocked");
      // The message starts from the decision, and does not say an approval would write the item.
      expect(skill?.message.startsWith("Not written: `allow --apply` refuses this whole batch")).toBe(true);
      expect(skill?.message).toContain("FULL_ACCESS_APPROVAL_REQUIRED");
      expect(skill?.message).toContain("so this batch does not write this item");
      // The owner-approved request never writes a skill: the message says so, instead of "a grant like this one".
      expect(skill?.message).toContain("never writes this item");
      expect(preview.confirmation.message.startsWith("Nothing would be written:")).toBe(true);
      const admin = ops.find((op) => op.capability === "admin:system:reports");
      expect(admin?.status).toBe("unchanged");
      expect(admin?.message).toContain("ravi permissions request full-access");
      expect(preview.nextCommand).toBeUndefined();
      // The approval rule holds: the apply is refused before any write.
      expect(contractError(() => allow(true)).code).toBe("FULL_ACCESS_APPROVAL_REQUIRED");
      expect(storedOf(agentId)).toEqual([]);
    }
  });

  it("a missing executor (--agent) stops the plan before any write: target agent, contact grant and profile", () => {
    fullAccessAgent("present-target");
    const personA = person("Person A");
    const chatA = chat();
    for (const apply of [false, true]) {
      const viaAgent = contractError(() =>
        new PermissionsCommands().allow(
          "missing-executor",
          "agent:present-target",
          "absent-executor",
          "use:skill:read-doc",
          undefined,
          undefined,
          apply,
          true,
        ),
      );
      expect(viaAgent.code).toBe("AGENT_NOT_FOUND");
      const viaContact = contractError(() =>
        new PermissionsCommands().allow(
          "missing-executor",
          `contact:${personA.id}`,
          "absent-executor",
          "use:skill:read-doc",
          undefined,
          undefined,
          apply,
          true,
          chatA.id,
        ),
      );
      expect(viaContact.code).toBe("AGENT_NOT_FOUND");
      expect(storedOf("present-target")).toEqual([]);
      expect(dbGetTagDefinition("permission-missing-executor")).toBeNull();
      expect(dbListContactChatGrants({ contactId: personA.id })).toEqual([]);
    }
  });

  it("resolve of a denial whose agent was removed stops before any write", () => {
    const denial = recordPermissionDenial({
      subjectType: "agent",
      subjectId: "removed-agent",
      relation: "use",
      objectType: "skill",
      objectId: "read-doc",
      agentId: "removed-agent",
      sessionName: "removed-session",
      contextId: "ctx_removed_agent",
      detail: { context: { authorityMode: "agent-identity", executorAgentId: "removed-agent" } },
    });
    for (const apply of [false, true]) {
      const error = contractError(() =>
        new PermissionsCommands().resolve(String(denial!.id), "read doc", undefined, apply, true),
      );
      expect(error.code).toBe("AGENT_NOT_FOUND");
    }
    expect(dbGetTagDefinition("permission-read-doc")).toBeNull();
    // The denial stays open: nothing resolved it.
    // The denial row is still there, with its id, and still open.
    expect(getPermissionDenial(denial!.id)).toMatchObject({ id: denial!.id, resolvedAt: null });
  });

  it("allow admin, in every spelling the CLI accepts, previews the built-in profile as the approved path answers", () => {
    for (const spelling of ["admin", "Admin.", "admin_", "OWNER"]) {
      const personA = person("Person A");
      const chatA = chat();
      const preview = new PermissionsCommands().allow(
        spelling,
        `contact:${personA.id}`,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        true,
        chatA.id,
      );
      const profileOp = preview.operations.find((op) => op.kind === "profile");
      // The upsert a grant reaches answers for the same slug: unchanged, nothing defined.
      const approvedPath = upsertPermissionProfileDefinition({
        profile: profileOp?.target ?? spelling,
        capabilities: [cap("admin", "system", "*")],
      });
      expect(approvedPath.status).toBe("unchanged");
      expect(profileOp).toMatchObject({ status: approvedPath.status, message: BUILT_IN_ADMIN_PROFILE_MESSAGE });
      const grant = preview.operations.find((op) => op.kind === "contact-chat-grant");
      expect(grant?.status).toBe("blocked");
      // The owner-approved request may store a grant like this one: the message says this batch does not, and names
      // that separate request instead of claiming no approval writes it.
      expect(grant?.message).toContain("so this batch does not write this item");
      expect(grant?.message).toContain("separate request the owner approves");
      // The card stores `permission-admin` in a chat: the same key only for `admin`; another spelling is an equivalent
      // but separate entry.
      expect(grant?.message).toContain(
        profileOp?.target === "permission-admin"
          ? "stores this same full-access grant for that contact in that chat"
          : `a separate entry from this ${profileOp?.target} one`,
      );
      expect(preview.hints.some((hint) => hint.includes("is not changed by this batch, which writes nothing"))).toBe(
        true,
      );
      expect(preview.operations.some((op) => op.status === "planned")).toBe(false);
      expect(dbGetTagDefinition(profileOp?.target ?? "")).toBeNull();
    }
  });

  it("a spelling variant is judged as the canonical entry: ordinary coverage, break-glass hold and own deny", () => {
    // Ordinary coverage, no break-glass anywhere: the variant is covered like the canonical entry, never "kept".
    for (const [agentId, entry] of [
      ["variant-prefix", "execute:executable:git*"],
      ["variant-exact", "execute:executable:git-status"],
    ]) {
      dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
      dbUpdateAgent(agentId, { defaults: { runtimePermissions: { profile: "explicit-only", capabilities: [entry] } } });
      for (const asked of [cap("execute", "executable", "git-status"), cap("Execute", "executable", "git-status")]) {
        const result = ensureAgentCeilingCapability({ agentId, capability: asked });
        expect(result.effect).toBe("covered");
        expect(result.message).toBe("Agent runtime ceiling already includes this capability.");
      }
      const viaCli = new PermissionsCommands().allow(
        `git-${agentId}`,
        `agent:${agentId}`,
        undefined,
        "Execute:executable:git-status",
        undefined,
        undefined,
        false,
        true,
      );
      const op = viaCli.operations.find((o) => o.kind === "agent-profile");
      expect(op?.status).toBe("unchanged");
      expect(op?.message).not.toContain("Não gravei");
      expect(storedOf(agentId)).toEqual([entry]);
    }
    // A real break-glass source: the variant is held back like the canonical entry.
    withBreakGlass(cap("execute", "executable", "*"));
    for (const asked of [cap("execute", "executable", "ssh"), cap("Execute", "executable", "ssh")]) {
      expect(ensureAgentCeilingCapability({ agentId: AGENT, capability: asked }).effect).toBe(
        "kept-behind-break-glass",
      );
    }
    // The agent's own deny of the canonical entry: variant and canonical get the same decision (write, as on dev).
    fullAccessAgent("variant-deny", ["deny_execute:executable:ssh"]);
    const effects = [cap("execute", "executable", "ssh"), cap("Execute", "executable", "ssh")].map(
      (asked) => ensureAgentCeilingCapability({ agentId: "variant-deny", capability: asked, dryRun: true }).effect,
    );
    expect(effects).toEqual(["write", "write"]);
  });

  it("a refused batch is answered against today's ceiling: no item leans on a wildcard that will not be written", () => {
    dbCreateAgent({ id: "no-break-glass", cwd: "/tmp/no-break-glass" });
    const preview = new PermissionsCommands().allow(
      "exec-and-ssh",
      "agent:no-break-glass",
      undefined,
      "execute:executable:*,execute:executable:ssh",
      undefined,
      undefined,
      false,
      true,
    );
    const ssh = preview.operations.find((op) => op.capability === "execute:executable:ssh");
    // The agent holds no wildcard today, so ssh is not "kept behind" one: it is simply not written with the batch.
    expect(ssh?.status).toBe("blocked");
    expect(ssh?.message).not.toContain("Não gravei");
    expect(storedOf("no-break-glass")).toEqual([]);
  });

  it("an executor in a refused batch is answered against its ceiling today, as a target is", () => {
    dbCreateAgent({ id: "executor-no-break-glass", cwd: "/tmp/executor-no-break-glass" });
    const personA = person("Person A");
    const chatA = chat();
    const preview = new PermissionsCommands().allow(
      "exec-and-ssh-executor",
      `contact:${personA.id}`,
      "executor-no-break-glass",
      "execute:executable:*,execute:executable:ssh",
      undefined,
      undefined,
      false,
      true,
      chatA.id,
    );
    const ssh = preview.operations.find(
      (op) => op.kind === "agent-ceiling" && op.capability === "execute:executable:ssh",
    );
    expect(ssh?.status).toBe("blocked");
    expect(ssh?.message).not.toContain("Não gravei");
    expect(preview.operations.some((op) => op.status === "planned")).toBe(false);
    expect(storedOf("executor-no-break-glass")).toEqual([]);
  });

  it("repeating the same request is unchanged, a spelling variant included, with one stored entry", () => {
    for (const [agentId, asked] of [
      ["repeat-variant-exec", "Execute:executable:git-status"],
      ["repeat-variant-ordinary", "Mutate:apps:run"],
      ["repeat-canonical", "mutate:apps:run"],
    ]) {
      dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
      const allow = (apply: boolean) =>
        new PermissionsCommands().allow(
          `r-${agentId}`,
          `agent:${agentId}`,
          undefined,
          asked,
          undefined,
          undefined,
          apply,
          true,
        );
      const first = allow(true);
      expect(first.operations.find((op) => op.kind === "agent-profile")?.status).toBe("applied");
      expect(storedOf(agentId)).toEqual([asked]);
      const again = allow(false);
      expect(again.operations.find((op) => op.kind === "agent-profile")).toMatchObject({
        status: "unchanged",
        message: "Agent runtime ceiling already includes this capability.",
      });
      // The whole request is idempotent: the profile definition named with the same explicit capabilities is not
      // rewritten either (preview and apply), so nothing at all is written.
      expect(again.operations.find((op) => op.kind === "profile")?.status).toBe("unchanged");
      const definitionBefore = dbGetTagDefinition(`permission-r-${agentId}`)?.updatedAt;
      const applied = allow(true);
      expect(applied.operations.find((op) => op.kind === "agent-profile")?.status).toBe("unchanged");
      expect(applied.operations.every((op) => op.status === "unchanged")).toBe(true);
      expect(applied.changedCount).toBe(0);
      expect(dbGetTagDefinition(`permission-r-${agentId}`)?.updatedAt).toBe(definitionBefore);
      expect(storedOf(agentId)).toEqual([asked]);
    }
  });

  it("a variant pattern before a variant name in one batch: the name is unchanged, and a canonical request is not hidden", () => {
    dbCreateAgent({ id: "variant-batch", cwd: "/tmp/variant-batch" });
    const allow = (caps: string, apply: boolean) =>
      new PermissionsCommands().allow(
        "variant-batch",
        "agent:variant-batch",
        undefined,
        caps,
        undefined,
        undefined,
        apply,
        true,
      );
    const batch = "Execute:executable:git*,Execute:executable:git-status";
    const preview = allow(batch, false);
    const applied = allow(batch, true);
    expect(ceilingOps(preview).map((op) => op.status)).toEqual(["planned", "unchanged"]);
    expect(ceilingOps(applied).map((op) => op.status)).toEqual(["applied", "unchanged"]);
    expect(storedOf("variant-batch")).toEqual(["Execute:executable:git*"]);
    // The stored variant matches nothing at run time: a canonical request is still written, never reported covered.
    const canonical = ensureAgentCeilingCapability({
      agentId: "variant-batch",
      capability: cap("execute", "executable", "git-status"),
    });
    expect(canonical.effect).toBe("write");
    expect(storedOf("variant-batch")).toEqual(["Execute:executable:git*", "execute:executable:git-status"]);
  });

  it("an entry already stored is unchanged on repeat even when the agent's own deny withholds it, and the deny holds", () => {
    for (const [agentId, asked] of [
      ["deny-wildcard-variant", "read:Docs:*"],
      ["deny-wildcard-canonical", "read:docs:*"],
    ]) {
      dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
      dbUpdateAgent(agentId, {
        defaults: { runtimePermissions: { profile: "explicit-only", capabilities: ["deny_read:*:*"] } },
      });
      const allow = (apply: boolean) =>
        new PermissionsCommands().allow(
          `d-${agentId}`,
          `agent:${agentId}`,
          undefined,
          asked,
          undefined,
          undefined,
          apply,
          true,
        );
      const opOf = (payload: ReturnType<typeof allow>) => payload.operations.find((op) => op.kind === "agent-profile");
      expect(opOf(allow(true))?.status).toBe("applied");
      expect(storedOf(agentId)).toEqual(["deny_read:*:*", asked]);
      const again = allow(false);
      expect(opOf(again)?.status).toBe("unchanged");
      expect(opOf(again)?.message).toContain("deny");
      const repeated = allow(true);
      expect(opOf(repeated)?.status).toBe("unchanged");
      // One copy, and the agent's own deny still withholds it.
      expect(storedOf(agentId)).toEqual(["deny_read:*:*", asked]);
      expect(canWithCapabilities(materializeAgentDefaultCapabilities(agentId), "read", "docs", "*")).toBe(false);
    }
  });

  it("a refused batch: the executor's admin item names the conditional raise, and every scope hint says nothing changes", () => {
    dbCreateAgent({ id: "refused-executor", cwd: "/tmp/refused-executor" });
    const personA = person("Person A");
    const plain = chat();
    const governed = chat();
    // A chat already governed by a contact grant.
    new PermissionsCommands().allow(
      "other-skill",
      `contact:${person("Person B").id}`,
      undefined,
      "use:skill:other",
      undefined,
      undefined,
      true,
      true,
      governed.id,
    );
    const viaChat = (where: string) =>
      new PermissionsCommands().allow(
        "admin",
        `contact:${personA.id}`,
        "refused-executor",
        "admin:system:*",
        undefined,
        undefined,
        false,
        true,
        where,
      );
    const raise = viaChat(plain.id).operations.find(
      (op) => op.kind === "agent-ceiling" && op.capability === "admin:system:*",
    );
    expect(raise?.status).toBe("blocked");
    expect(raise?.message).toContain(
      "raises an agent ceiling with admin:system:* only when its approved plan names that agent as the executor",
    );
    expect(viaChat(governed.id).hints).toContain(
      `chat:${governed.id} is not changed by this batch, which writes nothing.`,
    );
    // A chat tag and a global grant in a refused preview say nothing is stored either.
    const tagged = chat();
    attachTagSlugsToAsset({ assetType: "chat", assetId: tagged.id, tags: ["vip"], source: "test" });
    const viaTag = new PermissionsCommands().allow(
      "admin",
      `contact:${personA.id}`,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
      undefined,
      "vip",
    );
    expect(viaTag.hints.some((hint) => hint.includes("this batch writes nothing, so none of them changes"))).toBe(true);
    // The card never stores a chat-tag grant: the item says so.
    expect(viaTag.operations.find((op) => op.kind === "contact-chat-grant")?.message).toContain(
      "never this chat-tag grant",
    );
    // A target agent's admin:system:* item names the same condition as an executor's.
    const asTarget = new PermissionsCommands().allow(
      "admin-on-target",
      "agent:refused-executor",
      undefined,
      "admin:system:*",
      undefined,
      undefined,
      false,
      true,
    );
    expect(asTarget.operations.find((op) => op.kind === "agent-profile")?.message).toContain(
      "only when its approved plan names that agent as the executor",
    );
    // A thread: the grant would be stored on its parent chat, and this batch stores none.
    const parent = dbUpsertChat({
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C0REFUSED1",
      chatType: "group",
    });
    const thread = dbUpsertChat({
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C0REFUSED1#1781574894.010449",
      chatType: "thread",
    });
    const viaThread = new PermissionsCommands().allow(
      "admin",
      `contact:${personA.id}`,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
      thread.id,
    );
    expect(viaThread.hints).toContain(
      `chat:${thread.id} is a thread; a grant for it would be stored on its chat chat:${parent.id} and inherited, and this batch stores none.`,
    );
    const viaForce = new PermissionsCommands().allow(
      "admin",
      `contact:${personA.id}`,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
      undefined,
      undefined,
      true,
    );
    expect(
      viaForce.hints.some((hint) => hint.startsWith("Global contact grant (--force): this batch writes nothing")),
    ).toBe(true);
    expect(storedOf("refused-executor")).toEqual([]);
    expect(dbListContactChatGrants({ contactId: personA.id })).toEqual([]);
  });

  it("a break-glass wildcard stored in a spelling variant, asked again on the approved path, is not written twice", () => {
    runApprovedBreakGlassGrant("test fixture", () => {
      const first = ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("Execute", "executable", "*") });
      expect(first.effect).toBe("write");
      const again = ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("Execute", "executable", "*") });
      expect(again.effect).toBe("covered");
    });
    expect(ceilingKeys()).toEqual(["Execute:executable:*"]);
  });

  it("a repeat explains the deny in the decision spelling too: a variant entry under a canonical, typed deny", () => {
    dbCreateAgent({ id: "deny-typed", cwd: "/tmp/deny-typed" });
    dbUpdateAgent("deny-typed", {
      defaults: { runtimePermissions: { profile: "explicit-only", capabilities: ["deny_read:docs:*", "read:Docs:*"] } },
    });
    for (const dryRun of [true, false]) {
      const result = ensureAgentCeilingCapability({
        agentId: "deny-typed",
        capability: cap("read", "Docs", "*"),
        dryRun,
      });
      expect(result.status).toBe("unchanged");
      expect(result.message).toContain("the agent's own deny_* still withholds it");
    }
    expect(storedOf("deny-typed")).toEqual(["deny_read:docs:*", "read:Docs:*"]);
    expect(canWithCapabilities(materializeAgentDefaultCapabilities("deny-typed"), "read", "docs", "*")).toBe(false);
    // No deny at all: a stored entry repeated is plainly included, never blamed on a deny.
    dbCreateAgent({ id: "no-deny", cwd: "/tmp/no-deny" });
    dbUpdateAgent("no-deny", {
      defaults: { runtimePermissions: { profile: "explicit-only", capabilities: ["read:Docs:*"] } },
    });
    expect(ensureAgentCeilingCapability({ agentId: "no-deny", capability: cap("read", "Docs", "*") }).message).toBe(
      "Agent runtime ceiling already includes this capability.",
    );
  });

  it("the profile definition is rewritten only on a real change: capabilities, label or description", () => {
    dbCreateAgent({ id: "definition-controls", cwd: "/tmp/definition-controls" });
    const allow = (caps: string, label?: string, description?: string) =>
      new PermissionsCommands().allow(
        "defn",
        "agent:definition-controls",
        undefined,
        caps,
        label,
        description,
        true,
        true,
      );
    allow("use:skill:one");
    const at = () => dbGetTagDefinition("permission-defn")?.updatedAt;
    const profileStatus = (payload: ReturnType<typeof allow>) =>
      payload.operations.find((op) => op.kind === "profile")?.status;
    let before = at();
    expect(profileStatus(allow("use:skill:one"))).toBe("unchanged");
    expect(at()).toBe(before);
    for (const [caps, label, description] of [
      ["use:skill:one,use:skill:two", undefined, undefined],
      ["use:skill:one,use:skill:two", "Defn Renamed", undefined],
      ["use:skill:one,use:skill:two", "Defn Renamed", "described"],
    ] as const) {
      before = at();
      sleepSync(2);
      expect(profileStatus(allow(caps, label, description))).toBe("applied");
      expect(at()).not.toBe(before);
    }
  });

  it("a spelling variant of a break-glass wildcard asked over the canonical wildcard is covered", () => {
    withBreakGlass(cap("execute", "executable", "*"));
    const result = runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("Execute", "executable", "*") }),
    );
    expect(result.effect).toBe("covered");
    expect(ceilingKeys()).toEqual(["execute:executable:*"]);
  });

  it("an agent that does not exist stops the plan before any write, in the preview and the apply", () => {
    fullAccessAgent("present-agent");
    for (const apply of [false, true]) {
      const error = contractError(() =>
        new PermissionsCommands().allow(
          "present-and-absent",
          "agent:present-agent,agent:absent-agent",
          undefined,
          "use:skill:read-doc",
          undefined,
          undefined,
          apply,
          true,
        ),
      );
      expect(error.code).toBe("AGENT_NOT_FOUND");
      expect(storedOf("present-agent")).toEqual([]);
    }
  });

  it("names both sources when an explicit wildcard and the full-access profile cover the capability", () => {
    fullAccessAgent("two-sources", ["admin:system:*"]);
    const preview = ensureAgentCeilingCapability({
      agentId: "two-sources",
      capability: cap("use", "skill", "paper"),
      dryRun: true,
    });
    expect(preview.message).toContain("an explicit wildcard and the agent's full-access profile");
    const applied = ensureAgentCeilingCapability({ agentId: "two-sources", capability: cap("use", "skill", "paper") });
    expect(applied.message).toContain("an explicit wildcard and the agent's full-access profile");
    expect(storedOf("two-sources")).toEqual(["admin:system:*", "use:skill:paper"]);
  });

  it("reports the effect of every ensure: write, covered, kept behind break-glass", () => {
    withBreakGlass(cap("execute", "executable", "*"));
    expect(ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("use", "skill", "x") }).effect).toBe("write");
    expect(ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("use", "skill", "x") }).effect).toBe(
      "covered",
    );
    expect(
      ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("execute", "executable", "ssh") }).effect,
    ).toBe("kept-behind-break-glass");
    // A spelling variant of a named entry is held back the same way, never stored.
    for (const variant of [cap("Execute", "executable", "ssh"), cap("execute", "Executable", "ssh")]) {
      const result = ensureAgentCeilingCapability({ agentId: AGENT, capability: variant });
      expect(result.effect).toBe("kept-behind-break-glass");
    }
    expect(ceilingKeys()).toEqual(["execute:executable:*", "use:skill:x"]);
  });

  it("a full-access profile never counts as already covering: an explicit skill outlives leaving full-access", () => {
    runApprovedBreakGlassGrant("test fixture", () =>
      dbUpdateAgent(AGENT, { defaults: { runtimePermissions: { profile: "full-access" } } }),
    );
    // The profile expands to use:skill:*; the grant is still written, so it is the agent's own and not the profile's.
    const previewed = new PermissionsCommands().allow(
      "tom-de-voz",
      `agent:${AGENT}`,
      undefined,
      "use:skill:tom-de-voz",
      undefined,
      undefined,
      false,
      true,
    );
    expect(previewed.operations.find((op) => op.kind === "agent-profile")?.message).toContain(
      "today only the agent's full-access profile covers it",
    );
    const payload = new PermissionsCommands().allow(
      "tom-de-voz",
      `agent:${AGENT}`,
      undefined,
      "use:skill:tom-de-voz",
      undefined,
      undefined,
      true,
      true,
    );
    const written = payload.operations.find((op) => op.kind === "agent-profile");
    expect(written?.status).toBe("applied");
    // It came from the profile, not from a break-glass wildcard of its own, and the message says so.
    expect(written?.message).toContain("only the agent's full-access profile covered it");
    expect(ceilingKeys()).toEqual(["use:skill:tom-de-voz"]);
    // The operator takes full-access away; the skill granted explicitly stays, and nothing break-glass was written.
    new AgentsCommands().permissions(AGENT, "bootstrap", undefined, true, undefined, undefined, true);
    expect(getAgentRuntimePermissionsConfigFromDefaults(dbGetAgent(AGENT)?.defaults)?.profile).toBe("bootstrap");
    expect(ceilingKeys()).toEqual(["use:skill:tom-de-voz"]);
  });

  it("does not duplicate the break-glass entry the agent already holds", () => {
    withBreakGlass(cap("admin", "system", "*"));
    const again = runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("admin", "system", "*") }),
    );
    expect(again.status).toBe("unchanged");
    expect(ceilingKeys().filter((key) => key === "admin:system:*")).toHaveLength(1);
  });
});

describe("a named entry under break-glass is never written, by any caller", () => {
  it("leaves the ceiling unchanged, tells the operator why, and a stranger stays held", () => {
    withBreakGlass(cap("execute", "executable", "*"));
    const result = ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("execute", "executable", "ssh") });
    expect(result.status).toBe("unchanged");
    expect(result.message).toContain("Não gravei execute:executable:ssh");
    expect(result.message).toContain("--to contact:<id> --chat");
    expect(result.message).toContain("--capabilities execute:executable:ssh --apply");
    expect(ceilingKeys()).not.toContain("execute:executable:ssh");
    expect(ceilingKeys()).toContain("execute:executable:*");
    expect(strangerCan("execute", "executable", "ssh")).toBe(false);
  });

  it("allow --to agent: unchanged, and its preview carries the same message", () => {
    withBreakGlass(cap("execute", "executable", "*"));
    const commands = new PermissionsCommands();
    const preview = commands.allow(
      "ssh",
      `agent:${AGENT}`,
      undefined,
      "execute:executable:ssh",
      undefined,
      undefined,
      false,
      true,
    );
    expect(preview.operations.find((op) => op.kind === "agent-profile")?.message).toContain("Não gravei");
    expect(preview.operations.find((op) => op.kind === "agent-profile")?.status).toBe("unchanged");
    const applied = commands.allow(
      "ssh",
      `agent:${AGENT}`,
      undefined,
      "execute:executable:ssh",
      undefined,
      undefined,
      true,
      true,
    );
    expect(applied.operations.find((op) => op.kind === "agent-profile")?.message).toContain("Não gravei");
    expect(ceilingKeys()).not.toContain("execute:executable:ssh");
    expect(strangerCan("execute", "executable", "ssh")).toBe(false);
  });

  it("allow --to contact --agent: the executor ceiling stays unchanged", () => {
    withBreakGlass(cap("execute", "executable", "*"));
    const personA = person("Person A");
    const chatA = chat();
    new PermissionsCommands().allow(
      "bash-here",
      `contact:${personA.id}`,
      AGENT,
      "execute:executable:bash",
      undefined,
      undefined,
      true,
      true,
      chatA.id,
    );
    expect(ceilingKeys()).not.toContain("execute:executable:bash");
    expect(strangerCan("execute", "executable", "bash")).toBe(false);
  });

  it("applyPermissionGrant exact for one person (the grant helper): the executor ceiling stays unchanged", () => {
    withBreakGlass(cap("execute", "executable", "*"));
    const personA = person("Person A");
    const chatA = chat();
    const result = applyPermissionGrant({
      intent: "exact",
      scope: { type: "chat", chatId: chatA.id },
      capability: cap("execute", "executable", "bash"),
      contactId: personA.id,
      agentId: AGENT,
      requestId: "test-card",
    });
    const ceilingOp = result.operations.find((op) => op.kind === "agent-ceiling");
    expect(ceilingOp?.status).toBe("unchanged");
    expect(ceilingOp?.message).toContain("Não gravei");
    expect(ceilingKeys()).not.toContain("execute:executable:bash");
    expect(strangerCan("execute", "executable", "bash")).toBe(false);
  });

  it("resolve of a held denial relayed from a person's turn: the ceiling stays unchanged", () => {
    withBreakGlass(cap("execute", "executable", "*"));
    const relayChat = chat();
    const denial = recordPermissionDenial({
      subjectType: "agent",
      subjectId: AGENT,
      relation: "execute",
      objectType: "executable",
      objectId: "bash",
      agentId: AGENT,
      sessionName: "relayed-session",
      contextId: "ctx_relayed_held_denial",
      detail: {
        context: {
          authorityMode: "agent-identity",
          actorPrincipal: "agent:some-thread",
          actorAuthorizationMode: "invoke-only",
          surfacePrincipal: `chat:${relayChat.id}`,
          actorBreakGlassWithheld: ["admin:system:*", "execute:executable:*"],
          executorAgentId: AGENT,
          agentIdentityPrincipal: `agent_identity:${AGENT}:chat:${relayChat.id}`,
        },
      },
    });
    new PermissionsCommands().resolve(String(denial!.id), "bash workflow", undefined, true, true);
    expect(ceilingKeys()).not.toContain("execute:executable:bash");
    expect(strangerCan("execute", "executable", "bash")).toBe(false);
  });

  it("an agent full-access through its profile: the exact grant helper does not write ssh, a stranger stays held", () => {
    fullAccessProfile();
    const personA = person("Person A");
    const chatA = chat();
    const result = applyPermissionGrant({
      intent: "exact",
      scope: { type: "chat", chatId: chatA.id },
      capability: cap("execute", "executable", "ssh"),
      contactId: personA.id,
      agentId: AGENT,
      requestId: "test-card-profile",
    });
    expect(result.operations.find((op) => op.kind === "agent-ceiling")?.status).toBe("unchanged");
    expect(ceilingKeys()).not.toContain("execute:executable:ssh");
    // The turn of a person with no grant sees the profile's ceiling and still holds ssh back.
    expect(strangerCan("execute", "executable", "ssh")).toBe(false);
  });

  it("applyPermissionGrant exact writes a different break-glass entry that only another one covered", () => {
    withBreakGlass(cap("admin", "system", "*"));
    const personA = person("Person A");
    const chatA = chat();
    const result = applyPermissionGrant({
      intent: "exact",
      scope: { type: "chat", chatId: chatA.id },
      capability: cap("execute", "executable", "*"),
      contactId: personA.id,
      agentId: AGENT,
      requestId: "test-card-cross",
    });
    expect(result.operations.find((op) => op.kind === "agent-ceiling")?.status).toBe("applied");
    expect(ceilingKeys()).toEqual(expect.arrayContaining(["admin:system:*", "execute:executable:*"]));
  });

  it("admin:system:<name> on an admin agent is not written either", () => {
    withBreakGlass(cap("admin", "system", "*"));
    const result = runApprovedBreakGlassGrant("test fixture", () =>
      ensureAgentCeilingCapability({ agentId: AGENT, capability: cap("admin", "system", "users") }),
    );
    expect(result.status).toBe("unchanged");
    expect(ceilingKeys()).not.toContain("admin:system:users");
    // A named admin entry is break-glass: the way for one person is the owner-approved request, not allow.
    expect(result.message).toContain("ravi permissions request full-access");
    expect(result.message).toContain(`--agent ${AGENT} --execute`);
    // The approval is broader than the named entry, and the message says so.
    expect(result.message).toContain("admin:system:*");
    expect(result.message).not.toContain("permissions allow");
  });
});

describe("which entries are named under a break-glass wildcard", () => {
  it("names a single executable or admin object, never the wildcards or ordinary capabilities", () => {
    expect(namesUnderBreakGlass(cap("execute", "executable", "ssh"))).toBe(true);
    expect(namesUnderBreakGlass(cap("admin", "system", "users"))).toBe(true);
    expect(namesUnderBreakGlass(cap("execute", "executable", "*"))).toBe(false);
    expect(namesUnderBreakGlass(cap("admin", "system", "*"))).toBe(false);
    expect(namesUnderBreakGlass(cap("mutate", "apps", "run"))).toBe(false);
    // Same object type or same permission alone is not enough: both must match the wildcard.
    expect(namesUnderBreakGlass(cap("mutate", "system", "x"))).toBe(false);
    expect(namesUnderBreakGlass(cap("execute", "system", "x"))).toBe(false);
    expect(namesUnderBreakGlass(cap("admin", "executable", "x"))).toBe(false);
    // Read as the break-glass classifier reads it.
    expect(namesUnderBreakGlass(cap("Execute", "Executable", "ssh"))).toBe(true);
    expect(namesUnderBreakGlass(cap(" admin ", "system", "users"))).toBe(true);
  });
});
