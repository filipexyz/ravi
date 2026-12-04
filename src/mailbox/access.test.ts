import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runWithContext } from "../cli/context.js";
import type { ContextCapability, ContextRecord } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { getLocalPermissionSource, resetLocalPermissionSourceForTests } from "../permissions/source/local-default.js";
import { dbDeleteSetting, dbSetSetting } from "../router/router-db.js";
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

    // One question per check, however many names the mailbox answers to (id, normalized address, address).
    const beforeOne = getLocalPermissionSource().status().reads;
    process.env.RAVI_AGENT_ID = "mail-agent";
    canUseMailMailbox(getMailScopeContext(), "read", mailbox);
    canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail");
    expect(getLocalPermissionSource().status().reads).toBe(beforeOne + 2);

    dbSetSetting("permissions.source.gateway", "legacy");
    const before = getLocalPermissionSource().status().reads;
    expect(answers()).toEqual(legacy);
    expect(getLocalPermissionSource().status().reads).toBe(before);
    resetLocalPermissionSourceForTests();
  });
});
