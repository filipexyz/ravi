import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentsCommands } from "../cli/commands/agents.js";
import { ContactsCommands } from "../cli/commands/contacts.js";
import { InstancesCommands, InstancesPendingCommands } from "../cli/commands/instances.js";
import { executeLibraryAgentInstall, executeLibraryAgentUpdate } from "../library/agent-definitions.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import {
  addContactTag,
  allowContact,
  closeContacts,
  createContact,
  ensureContactFromInbound,
  getContact,
  setOptOut,
  updateContact,
  upsertContact,
} from "../contacts.js";
import { runApprovedBreakGlassGrant } from "./break-glass.js";
import type { ContextCapability } from "../router/router-db.js";
import { dbCreateAgent, dbGetAgent, dbUpdateAgent, dbUpsertChat, dbUpsertInstance } from "../router/router-db.js";
import * as routerConfigModule from "../router/config.js";
import { dbCreateTagDefinition } from "../tags/index.js";
import { dbEnsureContactChatGrant } from "./contact-chat-grants.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { materializeContactPolicyCapabilities } from "./contact-policy-permissions-provider.js";

setDefaultTimeout(20_000);

// Spec permissions/break-glass: an agent turn, even holding admin, never makes
// an identity resolve to a contact holding break-glass power, never activates
// such a contact, and never raises another agent to break-glass. These are the
// paths the independent review of #950 proved open (B1, N1).

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-break-glass-identity-");
});

afterEach(async () => {
  closeContacts();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function agentCtx(agentId: string, capabilities: string[]): ToolContext {
  const caps: ContextCapability[] = capabilities.map((value) => {
    const [permission, objectType, objectId] = value.split(":");
    return { permission: permission!, objectType: objectType!, objectId: objectId!, source: "test" };
  });
  return {
    contextId: `ctx_${agentId}`,
    agentId,
    sessionKey: `agent:${agentId}:main`,
    sessionName: `${agentId}-main`,
    context: {
      contextId: `ctx_${agentId}`,
      contextKey: `rctx_${agentId}`,
      kind: "agent-runtime",
      agentId,
      sessionKey: `agent:${agentId}:main`,
      sessionName: `${agentId}-main`,
      capabilities: caps,
      createdAt: 0,
    },
  };
}

const ADMIN_AGENT = agentCtx("xone-like", ["admin:system:*"]);

function seedOwner(phone: string) {
  upsertContact(phone, "Owner");
  allowContact(phone);
  addContactTag(phone, "permission-owner");
  const owner = getContact(phone);
  if (!owner) throw new Error("seed failed");
  return owner;
}

function expectBreakGlassDenied(fn: () => unknown): void {
  let error: unknown;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  expect(error).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED", exitCode: 3 });
}

describe("an admin agent cannot point an identity at a break-glass contact", () => {
  it("refuses link, merge and set email onto the owner, and the stranger gets nothing", () => {
    const owner = seedOwner("5511900007001");
    upsertContact("5511900007002", "Stranger");
    allowContact("5511900007002");
    const stranger = getContact("5511900007002")!;
    const commands = new ContactsCommands();

    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() => commands.link(owner.id, "whatsapp", "5511900009999", undefined, undefined, true));
      expectBreakGlassDenied(() => commands.merge(stranger.id, owner.id, true, true));
      expectBreakGlassDenied(() => commands.merge(owner.id, stranger.id, true, true));
      expectBreakGlassDenied(() => commands.set(owner.id, "email", "attacker@example.com", true));
    });

    expect(getContact("5511900009999")?.id).not.toBe(owner.id);
    expect(getContact("attacker@example.com")?.id).not.toBe(owner.id);
    expect(getContact(stranger.id)?.id).toBe(stranger.id);
    expect(materializeContactPolicyCapabilities(stranger.id)).toEqual([]);
  });

  it("refuses activating a dormant admin by allow, approve, add or clearing opt-out", () => {
    upsertContact("5511900007003", "Dormant admin", "pending");
    addContactTag("5511900007003", "permission-admin");
    const dormant = getContact("5511900007003")!;
    const commands = new ContactsCommands();

    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() => commands.allow(dormant.id, true));
      expectBreakGlassDenied(() => commands.approve(dormant.id, undefined, undefined, true));
      expectBreakGlassDenied(() =>
        commands.add("5511900007003", undefined, undefined, undefined, undefined, undefined, true),
      );
    });
    expect(materializeContactPolicyCapabilities(dormant.id)).toEqual([]);

    allowContact("5511900007003");
    setOptOut("5511900007003", true);
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() => commands.set(dormant.id, "opt-out", "false", true));
    });
    expect(materializeContactPolicyCapabilities(dormant.id)).toEqual([]);
  });

  it("refuses linking to a contact whose break-glass comes only from a chat grant", () => {
    upsertContact("5511900007006", "Chat root");
    allowContact("5511900007006");
    const holder = getContact("5511900007006")!;
    dbCreateTagDefinition({
      slug: "permission-legacy-root",
      label: "Legacy",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["admin:system:*"] } },
    });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "break-glass-grant-chat",
      chatType: "group",
      title: "grant",
    });
    dbEnsureContactChatGrant({
      contactId: holder.id,
      profileSlug: "permission-legacy-root",
      scopeType: "chat",
      scopeId: chat.id,
    });
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() =>
        new ContactsCommands().link(holder.id, "whatsapp", "5511900009998", undefined, undefined, true),
      );
    });
    expect(getContact("5511900009998")?.id).not.toBe(holder.id);
  });

  it("refuses add of a dormant admin written in another phone format", () => {
    upsertContact("5511900007007", "Formatted dormant", "pending");
    addContactTag("5511900007007", "permission-admin");
    const dormant = getContact("5511900007007")!;
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() =>
        new ContactsCommands().add("+55 (11) 90000-7007", undefined, undefined, undefined, undefined, undefined, true),
      );
    });
    expect(materializeContactPolicyCapabilities(dormant.id)).toEqual([]);
  });

  it("keeps the operator terminal free and ordinary contacts linkable by an admin agent", () => {
    const owner = seedOwner("5511900007004");
    new ContactsCommands().link(owner.id, "email", "owner@example.com", undefined, undefined, true);
    expect(getContact("owner@example.com")?.id).toBe(owner.id);

    upsertContact("5511900007005", "Plain");
    allowContact("5511900007005");
    const plain = getContact("5511900007005")!;
    runWithContext(ADMIN_AGENT, () =>
      new ContactsCommands().link(plain.id, "email", "plain@example.com", undefined, undefined, true),
    );
    expect(getContact("plain@example.com")?.id).toBe(plain.id);
  });
});

function captureError(fn: () => unknown): Record<string, any> {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    fn();
  } catch (err) {
    return err as Record<string, any>;
  } finally {
    log.mockRestore();
  }
  throw new Error("expected the command to stop");
}

// Console bug 91c4bcf9: a preview writes nothing, so break-glass must not hide the
// plan. The preview shows it and says the operator applies it; --execute stays refused.
describe("a preview of a write that break-glass refuses shows the plan", () => {
  it("agents permissions full-access without --execute returns the plan and the operator path, and writes nothing", () => {
    dbCreateAgent({ id: "xone-like", cwd: "/tmp" });
    dbCreateAgent({ id: "victim", cwd: "/tmp" });
    const commands = new AgentsCommands();
    const preview = runWithContext(ADMIN_AGENT, () =>
      captureError(() => commands.permissions("victim", "full-access", undefined, true)),
    );
    expect(preview).toMatchObject({ code: "WRITE_REQUIRES_EXECUTE", exitCode: 3 });
    expect(preview.details.dryRun).toBe(true);
    expect(preview.details.plan).toMatchObject({
      agentId: "victim",
      afterProfile: "full-access",
      approvalRequired: true,
      approvalMode: "owner-request",
    });
    // The way out is the owner's approval in their channel, not a terminal command.
    expect(preview.details.suggestedAction).toContain(
      "ravi permissions request full-access --to agent:victim --execute",
    );
    expect(preview.message).toContain("needs approval");
    expect(JSON.stringify(dbGetAgent("victim")?.defaults ?? {})).not.toContain("full-access");
    // The write itself stays refused from the same turn.
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() =>
        commands.permissions("victim", "full-access", undefined, true, undefined, undefined, true),
      );
    });
    expect(JSON.stringify(dbGetAgent("victim")?.defaults ?? {})).not.toContain("full-access");
  });

  it("the operator terminal preview is a plain dry-run, without the approval marker", () => {
    dbCreateAgent({ id: "victim", cwd: "/tmp" });
    const preview = captureError(() => new AgentsCommands().permissions("victim", "full-access", undefined, true));
    expect(preview).toMatchObject({ code: "WRITE_REQUIRES_EXECUTE", exitCode: 3 });
    expect(preview.details.plan.approvalRequired).toBeUndefined();
  });

  it("contacts merge preview onto a break-glass contact shows the plan; the authority refusal still blocks", () => {
    const owner = seedOwner("5511900007101");
    upsertContact("5511900007102", "Stranger");
    allowContact("5511900007102");
    const stranger = getContact("5511900007102")!;
    const commands = new ContactsCommands();

    const preview = runWithContext(ADMIN_AGENT, () => captureError(() => commands.merge(stranger.id, owner.id, true)));
    expect(preview).toMatchObject({ code: "WRITE_REQUIRES_EXECUTE", exitCode: 3 });
    expect(preview.details.plan).toMatchObject({
      source: stranger.id,
      target: owner.id,
      approvalRequired: true,
      approvalMode: "operator-terminal",
    });
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() => commands.merge(stranger.id, owner.id, true, true));
    });
    expect(getContact(stranger.id)?.id).toBe(stranger.id);

    // Without admin authority the preview is still refused: the preview exception is break-glass only.
    const plain = agentCtx("plain-agent", ["use:tool:*"]);
    const denied = runWithContext(plain, () => captureError(() => commands.merge(stranger.id, owner.id, true)));
    expect(denied.code).toBe("PERMISSION_DENIED");
  });
});

describe("an agent never raises another agent to break-glass", () => {
  it("refuses full-access and break-glass capabilities for another agent, before any write", () => {
    dbCreateAgent({ id: "xone-like", cwd: "/tmp" });
    dbCreateAgent({ id: "victim", cwd: "/tmp" });
    const commands = new AgentsCommands();
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() =>
        commands.permissions("victim", "full-access", undefined, true, undefined, undefined, true),
      );
      expectBreakGlassDenied(() =>
        commands.permissions("victim", "explicit-only", "admin:system:*", true, undefined, undefined, true),
      );
      expectBreakGlassDenied(() =>
        commands.permissions("victim", "explicit-only", "execute:executable:*", true, undefined, undefined, true),
      );
    });
    expect(JSON.stringify(dbGetAgent("victim")?.defaults ?? {})).not.toContain("full-access");
  });

  it("lets an agent restrict another agent's contacts, refuses lifting it; the operator terminal sets and lifts it", () => {
    dbCreateAgent({ id: "xone-like", cwd: "/tmp" });
    dbCreateAgent({ id: "cassia-like", cwd: "/tmp" });
    const commands = new AgentsCommands();
    // The contact sandbox is off by default: "agent" stores nothing.
    commands.permissions("cassia-like", "full-access", undefined, true, undefined, "agent", true);
    expect(dbGetAgent("cassia-like")?.defaults?.runtimePermissions).toEqual({ profile: "full-access" });
    // Turning the contact sandbox on is narrowing: an agent may do it for another.
    runWithContext(ADMIN_AGENT, () =>
      commands.permissions("cassia-like", undefined, undefined, true, undefined, "restricted", true),
    );
    expect(dbGetAgent("cassia-like")?.defaults?.runtimePermissions).toEqual({
      profile: "full-access",
      contactSandbox: "restricted",
    });
    // Lifting it hands the agent's disk to its contacts: refused from an agent turn.
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() =>
        commands.permissions("cassia-like", undefined, undefined, true, undefined, "agent", true),
      );
    });
    expect(JSON.stringify(dbGetAgent("cassia-like")?.defaults ?? {})).toContain('"contactSandbox":"restricted"');
    // The operator terminal lifts it.
    commands.permissions("cassia-like", undefined, undefined, true, undefined, "agent", true);
    expect(JSON.stringify(dbGetAgent("cassia-like")?.defaults ?? {})).not.toContain("contactSandbox");
  });

  it("refuses lifting contactSandbox restricted from any agent turn: full-access target, the agent itself, and the sink", () => {
    dbCreateAgent({ id: "xone-like", cwd: "/tmp" });
    dbCreateAgent({ id: "full-target", cwd: "/tmp" });
    const commands = new AgentsCommands();
    // The operator terminal makes the target full-access with restricted contacts: holding break-glass is no exit.
    commands.permissions("full-target", "full-access", undefined, true, undefined, "restricted", true);
    commands.permissions("xone-like", undefined, undefined, true, undefined, "restricted", true);
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() =>
        commands.permissions("full-target", undefined, undefined, true, undefined, "agent", true),
      );
      // The agent changing itself is refused too: the power goes to its contacts, not to it.
      expectBreakGlassDenied(() =>
        commands.permissions("xone-like", undefined, undefined, true, undefined, "agent", true),
      );
      // The storage sink refuses a direct write that drops the restriction as well.
      expectBreakGlassDenied(() =>
        dbUpdateAgent("full-target", {
          defaults: { runtimePermissions: { profile: "full-access" } },
        }),
      );
    });
    expect(JSON.stringify(dbGetAgent("full-target")?.defaults ?? {})).toContain('"contactSandbox":"restricted"');
    expect(JSON.stringify(dbGetAgent("xone-like")?.defaults ?? {})).toContain('"contactSandbox":"restricted"');
    // Not even an approval opens it from an agent turn.
    runWithContext(ADMIN_AGENT, () =>
      expectBreakGlassDenied(() =>
        runApprovedBreakGlassGrant("test-approval", () =>
          commands.permissions("full-target", undefined, undefined, true, undefined, "agent", true),
        ),
      ),
    );
    expect(JSON.stringify(dbGetAgent("full-target")?.defaults ?? {})).toContain('"contactSandbox":"restricted"');
    // The operator terminal, outside any agent turn, lifts it.
    commands.permissions("full-target", undefined, undefined, true, undefined, "agent", true);
    expect(dbGetAgent("full-target")?.defaults?.runtimePermissions).toEqual({ profile: "full-access" });
  });

  it("treats an unknown stored contactSandbox like the runtime does: dropping it from an agent turn is refused", () => {
    dbCreateAgent({ id: "typo-agent", cwd: "/tmp" });
    dbCreateAgent({ id: "bool-agent", cwd: "/tmp" });
    // The operator terminal (no context) stores values the runtime reads as restricted (fail closed).
    dbUpdateAgent("typo-agent", {
      defaults: { runtimePermissions: { profile: "full-access", contactSandbox: "yes" } },
    });
    dbUpdateAgent("bool-agent", { defaults: { runtimePermissions: { profile: "full-access", contactSandbox: true } } });
    const commands = new AgentsCommands();
    runWithContext(ADMIN_AGENT, () => {
      // Through the sink: removing the unknown value would turn the sandbox off.
      expectBreakGlassDenied(() =>
        dbUpdateAgent("typo-agent", { defaults: { runtimePermissions: { profile: "full-access" } } }),
      );
      expectBreakGlassDenied(() =>
        dbUpdateAgent("bool-agent", {
          defaults: { runtimePermissions: { profile: "full-access", contactSandbox: "agent" } },
        }),
      );
      // Through the command.
      expectBreakGlassDenied(() =>
        commands.permissions("typo-agent", undefined, undefined, true, undefined, "agent", true),
      );
    });
    expect(JSON.stringify(dbGetAgent("typo-agent")?.defaults ?? {})).toContain('"contactSandbox":"yes"');
    expect(JSON.stringify(dbGetAgent("bool-agent")?.defaults ?? {})).toContain('"contactSandbox":true');
    // Narrowing an unknown value to an explicit restricted stays allowed from an agent turn.
    runWithContext(ADMIN_AGENT, () =>
      dbUpdateAgent("typo-agent", {
        defaults: { runtimePermissions: { profile: "full-access", contactSandbox: "restricted" } },
      }),
    );
    expect(JSON.stringify(dbGetAgent("typo-agent")?.defaults ?? {})).toContain('"contactSandbox":"restricted"');
  });

  it("lets the operator terminal raise an agent and an agent narrow another", () => {
    dbCreateAgent({ id: "xone-like", cwd: "/tmp" });
    dbCreateAgent({ id: "victim", cwd: "/tmp" });
    const commands = new AgentsCommands();
    commands.permissions("victim", "full-access", undefined, true, undefined, undefined, true);
    expect(JSON.stringify(dbGetAgent("victim")?.defaults ?? {})).toContain("full-access");
    dbCreateAgent({ id: "narrow", cwd: "/tmp" });
    runWithContext(ADMIN_AGENT, () =>
      commands.permissions("narrow", "explicit-only", "execute:executable:git", true, undefined, undefined, true),
    );
  });
});

describe("every writer of agent runtime permissions keeps the rule", () => {
  it("re-judges break-glass inside the write transaction: a concurrent dormant plant refuses the agent's bootstrap", () => {
    dbCreateAgent({ id: "race-victim", cwd: "/tmp" });
    dbUpdateAgent("race-victim", { defaults: { runtimePermissions: { profile: "chat-only" } } });
    const realRebase = routerConfigModule.rebaseAgentDefaults;
    const spy = spyOn(routerConfigModule, "rebaseAgentDefaults").mockImplementation((id, base, next) => {
      // An operator-approved write lands after the command's early check and
      // before its write (the approval keeps the plant itself from being refused).
      runApprovedBreakGlassGrant("race-test", () =>
        dbUpdateAgent("race-victim", {
          defaults: { runtimePermissions: { profile: "chat-only", capabilities: ["admin:system:*"] } },
        }),
      );
      return realRebase(id, base, next);
    });
    let refusal: unknown;
    try {
      runWithContext(ADMIN_AGENT, () => {
        try {
          new AgentsCommands().permissions("race-victim", "bootstrap", undefined, true, undefined, undefined, true);
        } catch (err) {
          refusal = err;
        }
      });
    } finally {
      spy.mockRestore();
    }
    // The early check passed (chat-only without capabilities); the refusal
    // comes from the break-glass sink guard judging the row inside the write
    // transaction, where the concurrent dormant plant is visible.
    expect(refusal).toMatchObject({ code: "FULL_ACCESS_APPROVAL_REQUIRED" });
    expect(String((refusal as Error).message)).toContain("agent defaults of race-victim");
    // The refused transaction wrote nothing over the concurrent row.
    expect(JSON.stringify(dbGetAgent("race-victim")?.defaults ?? {})).toContain("chat-only");
  });

  it("refuses agents set defaults that carries full-access or break-glass capabilities for another agent", async () => {
    dbCreateAgent({ id: "victim", cwd: "/tmp" });
    const commands = new AgentsCommands();
    // agents set defaults never writes runtimePermissions (27/11 fix): refused before the break-glass check.
    const denied = { code: "AGENT_DEFAULTS_PERMISSIONS_READ_ONLY" };
    await runWithContext(ADMIN_AGENT, async () => {
      await expect(
        commands.set("victim", "defaults", JSON.stringify({ runtimePermissions: { profile: "full-access" } })),
      ).rejects.toMatchObject(denied);
      await expect(
        commands.set(
          "victim",
          "defaults",
          JSON.stringify({ runtimePermissions: { profile: "explicit-only", capabilities: ["admin:system:*"] } }),
        ),
      ).rejects.toMatchObject(denied);
      await commands.set("victim", "defaults", JSON.stringify({ tts_voice: "abc" }), true);
    });
    expect(JSON.stringify(dbGetAgent("victim")?.defaults ?? {})).not.toContain("full-access");
    expect(JSON.stringify(dbGetAgent("victim")?.defaults ?? {})).toContain("tts_voice");
    // The operator terminal raises through agents permissions, the one writer of runtimePermissions.
    new AgentsCommands().permissions("victim", "full-access", undefined, true, undefined, undefined, true);
    expect(JSON.stringify(dbGetAgent("victim")?.defaults ?? {})).toContain("full-access");
    expect(JSON.stringify(dbGetAgent("victim")?.defaults ?? {})).toContain("tts_voice");
  });

  it("refuses planting dormant break-glass by agents set defaults, and waking it by agents permissions", async () => {
    dbCreateAgent({ id: "plant-victim", cwd: "/tmp" });
    const commands = new AgentsCommands();
    const denied = { code: "AGENT_DEFAULTS_PERMISSIONS_READ_ONLY" };
    const dormantConfig = { profile: "chat-only", capabilities: ["admin:system:*"] };
    const dormant = JSON.stringify({ runtimePermissions: dormantConfig });
    await runWithContext(ADMIN_AGENT, async () => {
      await expect(commands.set("plant-victim", "defaults", dormant)).rejects.toMatchObject(denied);
    });
    expect(JSON.stringify(dbGetAgent("plant-victim")?.defaults ?? {})).not.toContain("admin");

    // Legacy state: the operator stored it before agents set defaults stopped writing permissions.
    dbUpdateAgent("plant-victim", { defaults: { runtimePermissions: dormantConfig } });
    // An agent asking for "bootstrap" must not wake it.
    runWithContext(ADMIN_AGENT, () =>
      expectBreakGlassDenied(() =>
        commands.permissions("plant-victim", "bootstrap", undefined, true, undefined, undefined, true),
      ),
    );
    expect(JSON.stringify(dbGetAgent("plant-victim")?.defaults ?? {})).toContain("chat-only");
  });

  it("warns the operator once, on the real write, not on the dry run", async () => {
    dbCreateAgent({ id: "dormant-terminal", cwd: "/tmp" });
    const commands = new AgentsCommands();
    // Legacy dormant break-glass, stored before agents set defaults stopped writing permissions.
    dbUpdateAgent("dormant-terminal", {
      defaults: { runtimePermissions: { profile: "chat-only", capabilities: ["admin:system:*"] } },
    });
    const stderr: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      try {
        commands.permissions("dormant-terminal", "bootstrap", undefined, true, undefined, undefined, false);
      } catch {
        // dry run exits with a contract error; nothing written
      }
      const afterDryRun = stderr.join("");
      expect(afterDryRun).not.toContain("waking dormant");
      commands.permissions("dormant-terminal", "bootstrap", undefined, true, undefined, undefined, true);
    } finally {
      process.stderr.write = original;
    }
    expect(stderr.join("").split("waking dormant break-glass on agent dormant-terminal").length - 1).toBe(1);
  });

  it("refuses a Library install or update with a full-access profile, before any write", () => {
    const install = {
      plan: { agent: { id: "library-new", cwd: "/tmp/library-new-never" }, profile: { apply: "full-access" } },
      definition: {},
    } as unknown as Parameters<typeof executeLibraryAgentInstall>[0];
    runWithContext(ADMIN_AGENT, () => expectBreakGlassDenied(() => executeLibraryAgentInstall(install)));
    expect(dbGetAgent("library-new")).toBeNull();

    const updateDir = mkdtempSync(join(tmpdir(), "break-glass-library-update-"));
    dbCreateAgent({ id: "library-old", cwd: updateDir });
    const update = {
      plan: {
        agent: "library-old",
        files: [{ file: "HEARTBEAT.md", action: "write" }],
        skills: [],
        profile: { apply: "full-access" },
      },
      definition: { instructions: "x", heartbeat: "written-before-the-guard" },
      state: { origin: {} },
      cwd: updateDir,
    } as unknown as Parameters<typeof executeLibraryAgentUpdate>[0];
    runWithContext(ADMIN_AGENT, () => expectBreakGlassDenied(() => executeLibraryAgentUpdate(update)));
    expect(JSON.stringify(dbGetAgent("library-old")?.defaults ?? {})).not.toContain("full-access");
    // Refused before any write: no file of the update landed.
    expect(existsSync(join(updateDir, "HEARTBEAT.md"))).toBe(false);

    // The operator terminal gets past the guard (the partial fixture then fails on its own, not on break-glass).
    let terminalError: unknown;
    try {
      executeLibraryAgentUpdate(update);
    } catch (error) {
      terminalError = error;
    }
    expect((terminalError as { code?: string } | undefined)?.code).not.toBe("FULL_ACCESS_APPROVAL_REQUIRED");
  });

  it("refuses instances pending approve of a dormant admin", () => {
    dbUpsertInstance({ name: "wa-test", channel: "whatsapp" });
    upsertContact("5511900007008", "Pending admin", "pending");
    addContactTag("5511900007008", "permission-admin");
    const dormant = getContact("5511900007008")!;
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() => new InstancesPendingCommands().approve("wa-test", "5511900007008", undefined, true));
    });
    expect(materializeContactPolicyCapabilities(dormant.id)).toEqual([]);
  });
});

describe("instance default tags never carry permissions", () => {
  it("refuses permission tags in defaultContactTags from any caller, and drops them on read", () => {
    dbUpsertInstance({ name: "wa-defaults", channel: "whatsapp" });
    const instances = new InstancesCommands();
    runWithContext(ADMIN_AGENT, () =>
      expectBreakGlassDenied(() => instances.set("wa-defaults", "defaultContactTags", '["permission-owner"]', true)),
    );
    expectBreakGlassDenied(() => instances.set("wa-defaults", "defaultContactTags", "vip,Permission.Admin", true));

    // A value that reached storage another way (config import, older build) is dropped on read.
    const created = ensureContactFromInbound({
      channel: "whatsapp",
      instanceId: "wa-defaults",
      platformSenderId: "5511977770001",
      intakeMode: "pending",
      defaultTags: ["permission-owner", "vip"],
    });
    const contactId = created.contact!.id;
    expect(getContact(contactId)?.tags).toContain("vip");
    expect(getContact(contactId)?.tags ?? []).not.toContain("permission-owner");
    allowContact("5511977770001");
    expect(materializeContactPolicyCapabilities(contactId)).toEqual([]);
  });
});

// The storage sinks are what hold: a new code path that writes a contact tag,
// a contact chat grant or agent defaults straight to storage, from an agent
// turn, is refused unless an operator approval is running.
describe("storage sinks refuse break-glass from any new writer", () => {
  it("refuses a hypothetical writer calling the contact tag, policy and grant sinks directly", () => {
    upsertContact("5511900007010", "Target");
    allowContact("5511900007010");
    const target = getContact("5511900007010")!;
    dbCreateTagDefinition({
      slug: "permission-sink-root",
      label: "Root",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["execute:executable:*"] } },
    });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "break-glass-sink-chat",
      chatType: "group",
      title: "sink",
    });
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() => addContactTag("5511900007010", "permission-owner"));
      expectBreakGlassDenied(() => updateContact("5511900007010", { tags: ["vip", "permission-admin"] }));
      expectBreakGlassDenied(() =>
        dbEnsureContactChatGrant({
          contactId: target.id,
          profileSlug: "permission-sink-root",
          scopeType: "chat",
          scopeId: chat.id,
        }),
      );
      addContactTag("5511900007010", "vip");
    });
    expect(materializeContactPolicyCapabilities(target.id)).toEqual([]);
  });

  it("judges a dotted spelling by the definition the provider reads", () => {
    upsertContact("5511900007013", "Dotted");
    allowContact("5511900007013");
    const dotted = getContact("5511900007013")!;
    dbCreateTagDefinition({
      slug: "permission-legacy-root",
      label: "Legacy",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["admin:system:*"] } },
    });
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() => addContactTag("5511900007013", "permission.legacy.root"));
      expectBreakGlassDenied(() => updateContact("5511900007013", { tags: ["permission.legacy.root"] }));
    });
    expect(materializeContactPolicyCapabilities(dotted.id)).toEqual([]);
  });

  it("refuses activating a dormant admin by any path, including the library calls", () => {
    upsertContact("5511900007014", "Dormant", "pending");
    addContactTag("5511900007014", "permission-admin");
    const dormant = getContact("5511900007014")!;
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() => allowContact(dormant.id));
      expectBreakGlassDenied(() => allowContact("5511900007014"));
    });
    expect(materializeContactPolicyCapabilities(dormant.id)).toEqual([]);
  });

  it("refuses activating a dormant contact that holds the shell from an agent turn; the operator terminal activates it (review of #1565, N6)", () => {
    dbCreateTagDefinition({
      slug: "permission-activation-shell",
      label: "Shell",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:Bash"] } },
    });
    upsertContact("5511900007018", "Dormant shell", "pending");
    addContactTag("5511900007018", "permission-activation-shell");
    const dormant = getContact("5511900007018")!;
    runWithContext(ADMIN_AGENT, () => expectBreakGlassDenied(() => allowContact(dormant.id)));
    expect(materializeContactPolicyCapabilities(dormant.id)).toEqual([]);
    allowContact(dormant.id);
    expect(materializeContactPolicyCapabilities(dormant.id).map((cap) => cap.objectId)).toEqual(["Bash"]);
  });

  it("lets the operator terminal activate a dormant admin, with a warning on stderr", () => {
    upsertContact("5511900007016", "Dormant terminal", "pending");
    addContactTag("5511900007016", "permission-admin");
    const dormant = getContact("5511900007016")!;
    const stderr: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      allowContact(dormant.id);
    } finally {
      process.stderr.write = original;
    }
    expect(materializeContactPolicyCapabilities(dormant.id).map((cap) => cap.permission)).toEqual(["admin"]);
    expect(stderr.join("")).toContain(`activating contact:${dormant.id} gives break-glass power`);
  });

  it("does not warn of break-glass when the terminal activates a contact that only holds the shell (review of #1565, N1)", () => {
    dbCreateTagDefinition({
      slug: "permission-activation-shell-quiet",
      label: "Shell",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["use:tool:Bash"] } },
    });
    upsertContact("5511900007019", "Dormant shell quiet", "pending");
    addContactTag("5511900007019", "permission-activation-shell-quiet");
    const dormant = getContact("5511900007019")!;
    const stderr: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      allowContact(dormant.id);
    } finally {
      process.stderr.write = original;
    }
    expect(materializeContactPolicyCapabilities(dormant.id).map((cap) => cap.objectId)).toEqual(["Bash"]);
    expect(stderr.join("")).not.toContain("break-glass");
  });

  it("refuses activating a dormant contact whose break-glass comes only from a chat grant", () => {
    upsertContact("5511900007017", "Grant only", "pending");
    const holder = getContact("5511900007017")!;
    dbCreateTagDefinition({
      slug: "permission-grant-root",
      label: "Root",
      kind: "system",
      source: "permissions",
      metadata: { permissions: { capabilities: ["admin:system:*"] } },
    });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "break-glass-grant-only",
      chatType: "group",
      title: "grant only",
    });
    dbEnsureContactChatGrant({
      contactId: holder.id,
      profileSlug: "permission-grant-root",
      scopeType: "chat",
      scopeId: chat.id,
    });
    runWithContext(ADMIN_AGENT, () => expectBreakGlassDenied(() => allowContact(holder.id)));
    expect(getContact(holder.id)?.status).not.toBe("allowed");
  });

  it("refuses a new contact created with a break-glass tag and leaves nothing behind", () => {
    runWithContext(ADMIN_AGENT, () => {
      expectBreakGlassDenied(() => createContact({ phone: "5511900007015", tags: ["permission-owner"] }));
    });
    expect(getContact("5511900007015")).toBeNull();
  });

  it("opens the sinks only for the operator terminal and an approved grant", () => {
    upsertContact("5511900007011", "Approved");
    allowContact("5511900007011");
    const approved = getContact("5511900007011")!;
    runWithContext(ADMIN_AGENT, () =>
      runApprovedBreakGlassGrant("request-test", () => addContactTag("5511900007011", "permission-admin")),
    );
    expect(materializeContactPolicyCapabilities(approved.id).map((cap) => cap.permission)).toEqual(["admin"]);

    upsertContact("5511900007012", "Terminal owner");
    allowContact("5511900007012");
    addContactTag("5511900007012", "permission-owner");
    expect(materializeContactPolicyCapabilities(getContact("5511900007012")!.id).map((cap) => cap.permission)).toEqual([
      "admin",
    ]);
  });
});
