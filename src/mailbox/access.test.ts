import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runWithContext } from "../cli/context.js";
import { dbDeleteSetting, dbSetSetting, type ContextCapability, type ContextRecord } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { getLocalPermissionSource, resetLocalPermissionSourceForTests } from "../permissions/source/local-default.js";
import { canUseAnyMailbox, canUseMailMailbox, canUseMailProvider, getMailScopeContext } from "./access.js";
import { createMailAccount, createMailMailbox } from "./index.js";

let stateDir: string | null = null;
let previousAgentId: string | undefined;

function cap(permission: string, objectType: string, objectId: string): ContextCapability {
  return { permission, objectType, objectId };
}

function toolContext(capabilities: ContextCapability[]): { agentId: string; context: ContextRecord } {
  return {
    agentId: "mail-agent",
    context: {
      contextId: "ctx_mailbox_access",
      contextKey: "ctx_key_mailbox_access",
      kind: "test-runtime",
      agentId: "mail-agent",
      capabilities,
      metadata: {},
      createdAt: 0,
    },
  };
}

describe("mailbox Permission Provider Runtime access", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-mailbox-access-test-");
    previousAgentId = process.env.RAVI_AGENT_ID;
    delete process.env.RAVI_AGENT_ID;
  });

  afterEach(async () => {
    if (previousAgentId === undefined) {
      delete process.env.RAVI_AGENT_ID;
    } else {
      process.env.RAVI_AGENT_ID = previousAgentId;
    }
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("allows direct CLI but requires explicit mailbox grants for agents", () => {
    const account = createMailAccount({ provider: "ravi-mail" });
    const mailbox = createMailMailbox({ accountId: account.id, address: "Luis@Ravi.Bot", isDefault: true });

    expect(canUseMailMailbox(getMailScopeContext(), "read", mailbox)).toBe(true);

    process.env.RAVI_AGENT_ID = "mail-agent";
    expect(canUseMailMailbox(getMailScopeContext(), "read", mailbox)).toBe(false);

    runWithContext(toolContext([cap("read", "mailbox", mailbox.normalizedAddress)]), () => {
      expect(canUseMailMailbox(getMailScopeContext(), "read", mailbox)).toBe(true);
      expect(canUseMailMailbox(getMailScopeContext(), "send", mailbox)).toBe(false);
    });

    runWithContext(toolContext([cap("send", "mailbox", "*")]), () => {
      expect(canUseMailMailbox(getMailScopeContext(), "send", mailbox)).toBe(true);
    });
  });

  it("requires provider-scoped grants for provider sync", () => {
    process.env.RAVI_AGENT_ID = "mail-agent";

    expect(canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail")).toBe(false);

    runWithContext(toolContext([cap("sync", "mail-provider", "ravi-mail")]), () => {
      expect(canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail")).toBe(true);
      expect(canUseMailProvider(getMailScopeContext(), "manage", "ravi-mail")).toBe(false);
    });
  });

  it("answers the same with permissions.source.gateway off and on, for the operator, an agent and an issued context", () => {
    const account = createMailAccount({ provider: "ravi-mail" });
    const mailbox = createMailMailbox({ accountId: account.id, address: "Luis@Ravi.Bot", isDefault: true });
    const snapshots: ContextCapability[][] = [
      [],
      [cap("read", "mailbox", mailbox.id)],
      [cap("read", "mailbox", mailbox.normalizedAddress)],
      [cap("read", "mailbox", mailbox.address)],
      [cap("read", "mailbox", "*")],
      [cap("send", "mailbox", "*")],
      [cap("sync", "mail-provider", "ravi-mail")],
      [cap("manage", "mail-provider", "*")],
      [cap("admin", "system", "*")],
      [cap("admin", "system", "*"), cap("deny_read", "mailbox", "*")],
    ];
    const answers = () => {
      const out: boolean[] = [];
      // The operator: no agent.
      delete process.env.RAVI_AGENT_ID;
      out.push(
        canUseMailMailbox(getMailScopeContext(), "read", mailbox),
        canUseAnyMailbox(getMailScopeContext(), "manage"),
        canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail"),
      );
      // An agent with no issued context: its own grants (none here).
      process.env.RAVI_AGENT_ID = "mail-agent";
      out.push(
        canUseMailMailbox(getMailScopeContext(), "read", mailbox),
        canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail"),
      );
      // An issued context, for every snapshot.
      for (const snapshot of snapshots) {
        runWithContext(toolContext(snapshot), () => {
          for (const permission of ["read", "search", "send", "manage"] as const) {
            out.push(canUseMailMailbox(getMailScopeContext(), permission, mailbox));
            out.push(canUseAnyMailbox(getMailScopeContext(), permission));
          }
          out.push(canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail"));
          out.push(canUseMailProvider(getMailScopeContext(), "manage", "ravi-mail"));
        });
      }
      return out;
    };

    resetLocalPermissionSourceForTests();
    dbDeleteSetting("permissions.source.gateway");
    const legacy = answers();
    expect(legacy.some(Boolean)).toBe(true);
    expect(legacy.some((answer) => !answer)).toBe(true);
    // Off: the source is never asked.
    expect(getLocalPermissionSource().status().reads).toBe(0);

    dbSetSetting("permissions.source.gateway", "source");
    expect(answers()).toEqual(legacy);
    // On: the answers really came through the source.
    expect(getLocalPermissionSource().status().reads).toBeGreaterThan(50);
    // The operator's own checks (no agent) go through the source too, not just an agent's.
    delete process.env.RAVI_AGENT_ID;
    const beforeOperator = getLocalPermissionSource().status().reads;
    expect(canUseAnyMailbox(getMailScopeContext(), "read")).toBe(true);
    expect(getLocalPermissionSource().status().reads).toBe(beforeOperator + 1);

    dbSetSetting("permissions.source.gateway", "legacy");
    const before = getLocalPermissionSource().status().reads;
    expect(answers()).toEqual(legacy);
    expect(getLocalPermissionSource().status().reads).toBe(before);
    resetLocalPermissionSourceForTests();
  });

  it("a context issued without an agent is not the operator: it gets only what it was issued, on both paths", () => {
    const account = createMailAccount({ provider: "ravi-mail" });
    const mailbox = createMailMailbox({ accountId: account.id, address: "Luis@Ravi.Bot", isDefault: true });
    delete process.env.RAVI_AGENT_ID;
    // The shape of a voice device key: a root context with no agent and a few capabilities.
    const issued = toolContext([cap("read", "mailbox", mailbox.normalizedAddress)]);
    const noAgent = { ...issued, agentId: undefined, context: { ...issued.context, agentId: undefined } };
    for (const flag of ["legacy", "source"]) {
      dbSetSetting("permissions.source.gateway", flag);
      runWithContext(noAgent as never, () => {
        expect(getMailScopeContext().agentId).toBeUndefined();
        // What it carries (the address) is allowed, through any of the mailbox's names.
        expect(canUseMailMailbox(getMailScopeContext(), "read", mailbox)).toBe(true);
        // Before, no agent meant the operator and every one of these was true.
        expect(canUseMailMailbox(getMailScopeContext(), "send", mailbox)).toBe(false);
        expect(canUseMailMailbox(getMailScopeContext(), "manage", mailbox)).toBe(false);
        expect(canUseAnyMailbox(getMailScopeContext(), "manage")).toBe(false);
        expect(canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail")).toBe(false);
      });
      // And the real operator (no context, no agent) is still the operator.
      expect(canUseMailMailbox(getMailScopeContext(), "send", mailbox)).toBe(true);
      expect(canUseAnyMailbox(getMailScopeContext(), "manage")).toBe(true);
    }
  });
});
