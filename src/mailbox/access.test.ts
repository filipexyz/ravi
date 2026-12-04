import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runWithContext } from "../cli/context.js";
import type { ContextCapability, ContextRecord } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { agentCan, canWithCapabilityContext } from "../permissions/provider-runtime.js";
import { getLocalPermissionSource, resetLocalPermissionSourceForTests } from "../permissions/source/local-default.js";
import { PermissionSourceError } from "../permissions/source/types.js";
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

  it("answers what the permission functions answer, for the operator, an agent and an issued context, in one read each", () => {
    const account = createMailAccount({ provider: "ravi-mail" });
    const mailbox = createMailMailbox({ accountId: account.id, address: "Luis@Ravi.Bot", isDefault: true });
    const names = [mailbox.id, mailbox.normalizedAddress, mailbox.address];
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
    resetLocalPermissionSourceForTests();
    const reads = () => getLocalPermissionSource().status().reads;
    const expectRead = (fn: () => boolean, expected: boolean) => {
      const before = reads();
      expect(fn()).toBe(expected);
      expect(reads()).toBe(before + 1);
    };

    // The operator (no agent, no context): every check goes through the source, and is allowed.
    delete process.env.RAVI_AGENT_ID;
    expectRead(() => canUseMailMailbox(getMailScopeContext(), "read", mailbox), true);
    expectRead(() => canUseAnyMailbox(getMailScopeContext(), "manage"), true);
    expectRead(() => canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail"), true);

    // An agent with no issued context: its own grants (none here).
    process.env.RAVI_AGENT_ID = "mail-agent";
    expectRead(
      () => canUseMailMailbox(getMailScopeContext(), "read", mailbox),
      agentCan("mail-agent", "read", "mailbox", mailbox.id),
    );
    expectRead(() => canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail"), false);

    // An issued context, for every snapshot, against the oracle: the direct permission function over the same names.
    for (const snapshot of snapshots) {
      const issued = toolContext(snapshot);
      const oracle = (permission: string, objectType: string, ids: string[]) =>
        ids.some((id) => canWithCapabilityContext(issued.context, permission, objectType, id));
      runWithContext(issued, () => {
        for (const permission of ["read", "search", "send", "manage"] as const) {
          expectRead(
            () => canUseMailMailbox(getMailScopeContext(), permission, mailbox),
            oracle(permission, "mailbox", names),
          );
          expectRead(() => canUseAnyMailbox(getMailScopeContext(), permission), oracle(permission, "mailbox", ["*"]));
        }
        for (const permission of ["sync", "manage"] as const) {
          expectRead(
            () => canUseMailProvider(getMailScopeContext(), permission, "ravi-mail"),
            oracle(permission, "mail-provider", ["ravi-mail", "*"]),
          );
        }
      });
    }
    resetLocalPermissionSourceForTests();
  });

  it("a context issued without an agent is not the operator: it gets what it was issued", () => {
    const account = createMailAccount({ provider: "ravi-mail" });
    const mailbox = createMailMailbox({ accountId: account.id, address: "Luis@Ravi.Bot", isDefault: true });
    delete process.env.RAVI_AGENT_ID;
    const issued = toolContext([cap("read", "mailbox", mailbox.id)]);
    const noAgent = { ...issued, agentId: undefined, context: { ...issued.context, agentId: undefined } };
    runWithContext(noAgent as never, () => {
      expect(getMailScopeContext().agentId).toBeUndefined();
      expect(canUseMailMailbox(getMailScopeContext(), "read", mailbox)).toBe(true);
      // Before, no agent meant the operator and every one of these was true.
      expect(canUseMailMailbox(getMailScopeContext(), "send", mailbox)).toBe(false);
      expect(canUseAnyMailbox(getMailScopeContext(), "manage")).toBe(false);
      expect(canUseMailProvider(getMailScopeContext(), "sync", "ravi-mail")).toBe(false);
    });
  });

  it("a source that cannot answer raises its own error through the check, never a quiet 'no permission'", () => {
    const account = createMailAccount({ provider: "ravi-mail" });
    const mailbox = createMailMailbox({ accountId: account.id, address: "Luis@Ravi.Bot", isDefault: true });
    process.env.RAVI_AGENT_ID = "mail-agent";
    const issued = toolContext([cap("read", "mailbox", "*")]);
    // A context whose capabilities cannot be read: the calculation under the source throws.
    const broken = {
      ...issued,
      context: {
        ...issued.context,
        get capabilities(): never {
          throw new Error("capabilities store is locked");
        },
      },
    };
    runWithContext(broken as never, () => {
      let caught: unknown;
      try {
        canUseMailMailbox(getMailScopeContext(), "read", mailbox);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PermissionSourceError);
      expect((caught as PermissionSourceError).code).toBe("AUTHORITY_UNAVAILABLE");
      expect((caught as PermissionSourceError).message).toContain("capabilities store is locked");
    });
  });
});
