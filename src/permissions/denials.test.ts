import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  emitPermissionDeniedAudit,
  flushPermissionAuditEvents,
  listPermissionDenials,
  recordAndEmitPermissionDenial,
  recordPermissionDenial,
  setPermissionAuditPublisherForTest,
} from "./denials.js";

let stateDir: string | null = null;
let auditEvents: Array<{ topic: string; data: Record<string, unknown> }> = [];

describe("permission denials", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permission-denials-test-");
    auditEvents = [];
    setPermissionAuditPublisherForTest(async (topic, data) => {
      auditEvents.push({ topic, data });
    });
  });

  afterEach(async () => {
    setPermissionAuditPublisherForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("records and lists denied permission checks", () => {
    const denial = recordPermissionDenial({
      subjectType: "agent",
      subjectId: "worker",
      relation: "execute",
      objectType: "group",
      objectId: "contacts",
      agentId: "worker",
      sessionKey: "agent:worker:main",
      sessionName: "worker-main",
      contextId: "ctx_worker",
      reason: "missing capability",
      command: "ravi contacts list",
      detail: { authorityMode: "delegated" },
    });

    expect(denial).toMatchObject({
      subjectType: "agent",
      subjectId: "worker",
      relation: "execute",
      objectType: "group",
      objectId: "contacts",
      resolvedAt: null,
      resolvedRelationId: null,
      notifiedAt: null,
    });
    expect(listPermissionDenials({ subjectType: "agent", subjectId: "worker", resolved: false })).toHaveLength(1);
  });

  it("fails closed for incomplete denial records", () => {
    expect(
      recordPermissionDenial({
        subjectType: "agent",
        subjectId: "",
        relation: "execute",
        objectType: "group",
        objectId: "contacts",
      }),
    ).toBeNull();
    expect(listPermissionDenials()).toEqual([]);
  });

  it("sanitizes nested denial details before persistence", () => {
    const denial = recordPermissionDenial({
      subjectType: "agent",
      subjectId: "worker",
      relation: "mutate",
      objectType: "work-objects",
      objectId: "update",
      detail: {
        operation: {
          input: {
            values: {
              nested: { prompt: "PRIVATE_PROMPT_7YQ4" },
              apiKey: "sk-abcdefghijklmnop",
            },
          },
        },
      },
    });

    expect(denial?.detail).toEqual({
      operation: {
        input: {
          values: {
            nested: { prompt: "[REDACTED:content length=19]" },
            apiKey: "[REDACTED]",
          },
        },
      },
    });
    expect(JSON.stringify(denial)).not.toContain("PRIVATE_PROMPT_7YQ4");
    expect(JSON.stringify(denial)).not.toContain("sk-abcdefghijklmnop");
  });

  it("never persists or publishes the full denied command", async () => {
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const command = "ravi settings set custom.password SENTINEL_SECRET_7M4Q";

    const denial = recordAndEmitPermissionDenial({
      subjectType: "agent",
      subjectId: "worker",
      relation: "execute",
      objectType: "executable",
      objectId: "ravi",
      command,
      audit: {
        type: "executable",
        agentId: "worker",
        denied: "ravi",
        command,
        blockType: "bash_executable_missing_grant",
      },
    });
    await flushPermissionAuditEvents();

    expect(denial?.command).toBe(`[REDACTED:content length=${command.length}]`);
    expect(auditEvents[0]?.data.command).toBe(`[REDACTED:content length=${command.length}]`);
    expect(JSON.stringify({ denial, auditEvents })).not.toContain("SENTINEL_SECRET_7M4Q");
  });

  it("records and publishes denied audit events with the same denial id", async () => {
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;

    const denial = recordAndEmitPermissionDenial({
      subjectType: "agent",
      subjectId: "worker",
      relation: "use",
      objectType: "tool",
      objectId: "Bash",
      agentId: "worker",
      reason: "missing tool grant",
      audit: {
        type: "tool",
        agentId: "worker",
        denied: "tool:Bash",
        reason: "missing tool grant",
        blockType: "tool_missing_grant",
      },
    });
    await flushPermissionAuditEvents();

    expect(auditEvents).toEqual([
      {
        topic: "ravi.audit.denied",
        data: expect.objectContaining({
          type: "tool",
          agentId: "worker",
          denied: "tool:Bash",
          reason: "[REDACTED:content length=18]",
          denialId: denial?.id,
          dedupeKey: "audit.denied:tool:worker:tool:Bash:[REDACTED:content length=18]",
        }),
      },
    ]);
    expect(listPermissionDenials({ subjectType: "agent", subjectId: "worker", resolved: false })[0]).toEqual(
      expect.objectContaining({
        id: denial?.id,
        notifiedAt: expect.any(Number),
      }),
    );
  });

  it("publishes denied audit events for non-agent runtime contexts", async () => {
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;

    const denial = recordAndEmitPermissionDenial({
      subjectType: "context",
      subjectId: "ctx_extension",
      relation: "read",
      objectType: "agents",
      objectId: "list",
      contextId: "ctx_extension",
      reason: "permission_denied",
      audit: {
        type: "sdk_gateway_command",
        agentId: null,
        denied: "read:agents:list",
        reason: "permission_denied",
        blockType: "sdk_gateway_command_permission_denied",
      },
    });
    await flushPermissionAuditEvents();

    expect(auditEvents).toEqual([
      {
        topic: "ravi.audit.denied",
        data: expect.objectContaining({
          type: "sdk_gateway_command",
          agentId: null,
          denied: "read:agents:list",
          reason: "[REDACTED:content length=17]",
          denialId: denial?.id,
          dedupeKey: "audit.denied:sdk_gateway_command:-:read:agents:list:[REDACTED:content length=17]",
        }),
      },
    ]);
  });

  it("keeps Ravi's category in the ledger and on the event while the reason stays redacted", async () => {
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const reason = "Permission denied: agent:worker cannot redirect output to files (/Users/someone/.ssh/config)";

    const denial = recordAndEmitPermissionDenial({
      subjectType: "agent",
      subjectId: "worker",
      relation: "use",
      objectType: "tool",
      objectId: "Write",
      agentId: "worker",
      reason,
      audit: {
        type: "executable",
        agentId: "worker",
        denied: "use:tool:Write",
        reason,
        blockType: "bash_file_write_missing_grant",
      },
    });
    await flushPermissionAuditEvents();

    expect(denial?.reason).toBe(`[REDACTED:content length=${reason.length}]`);
    expect(denial?.detail).toEqual({ blockType: "bash_file_write_missing_grant" });
    expect(auditEvents[0]?.data).toMatchObject({ blockType: "bash_file_write_missing_grant", denialId: denial?.id });
    expect(JSON.stringify({ denial, auditEvents })).not.toContain(".ssh");
  });

  it("keeps the caller's detail next to the category", () => {
    const denial = recordPermissionDenial({
      subjectType: "agent",
      subjectId: "worker",
      relation: "modify",
      objectType: "agent",
      objectId: "main",
      blockType: "agent_scope_missing_grant",
      detail: { diagnosis: { missingPrincipals: ["agent:worker"] } },
    });

    expect(denial?.detail).toEqual({
      diagnosis: { missingPrincipals: ["agent:worker"] },
      blockType: "agent_scope_missing_grant",
    });
  });

  it("stores only a block type that is a code, never text", () => {
    for (const blockType of ["Permission denied: /Users/someone/.ssh/config", "Bash_Denied", "x".repeat(81)]) {
      const denial = recordPermissionDenial({
        subjectType: "agent",
        subjectId: "worker",
        relation: "use",
        objectType: "tool",
        objectId: "Write",
        blockType,
        detail: { mcpCode: "capability" },
      });

      expect(denial?.detail, blockType).toEqual({ mcpCode: "capability" });
    }
  });

  it("publishes only a block type that is a code, the same filter as the ledger (review N1 of #1238)", async () => {
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    emitPermissionDeniedAudit({
      type: "tool",
      agentId: "worker",
      denied: "tool:Write",
      blockType: "tool_missing_grant",
    });
    emitPermissionDeniedAudit({
      type: "tool",
      agentId: "worker",
      denied: "tool:Write",
      blockType: "Permission denied: /Users/someone/.ssh/config",
    });
    await flushPermissionAuditEvents();

    expect(auditEvents[0]?.data.blockType).toBe("tool_missing_grant");
    expect(auditEvents[1]?.data).not.toHaveProperty("blockType");
    expect(JSON.stringify(auditEvents)).not.toContain(".ssh");
  });
});
