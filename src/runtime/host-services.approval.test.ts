import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setApprovalGrantorRouterConfigForTest } from "../channels/slack/grantors.js";
import { setApprovalServiceDependenciesForTest, type ApprovalServiceDependencies } from "../approval/service.js";
import { SLACK_APPROVAL_ACTION_APPROVE } from "../approval/slack-blocks.js";
import {
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_SLACK_OWNER_USER,
  seedApprovalContact,
} from "../approval/test-support.js";
import { setPermissionAuditPublisherForTest } from "../permissions/denials.js";
import {
  dbCreateAgent,
  dbCreateContext,
  dbSetSetting,
  dbUpdateAgent,
  type ContextCapability,
} from "../router/router-db.js";
import { resetDiskHeadroomCache } from "./disk-space.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { createRuntimeHostServices, flagAsCommandReason } from "./host-services.js";

let stateDir: string | null = null;
let delivered: Array<Record<string, unknown>> = [];

const agentId = "slack-approval-agent";
const bootstrapCaps: ContextCapability[] = [
  { permission: "use", objectType: "tool", objectId: "*" },
  { permission: "execute", objectType: "executable", objectId: "ls" },
];

describe("runtime command approval on Slack", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-host-services-approval-");
    delivered = [];
    setApprovalGrantorRouterConfigForTest(() => ({ instances: {}, instanceToAccount: {} }));
    setPermissionAuditPublisherForTest(async () => {});
    dbCreateAgent({ id: agentId, cwd: "/tmp/slack-approval-agent" });
    dbUpdateAgent(agentId, {
      defaults: { runtimePermissions: { capabilities: ["use:tool:*", "execute:executable:ls"] } },
    });
    seedApprovalContact({
      phone: APPROVAL_TEST_SLACK_OWNER_PHONE,
      name: "Slack Owner",
      tags: ["permission.admin"],
      slack: { userId: APPROVAL_TEST_SLACK_OWNER_USER, instanceId: "main" },
    });
    setApprovalServiceDependenciesForTest({
      requestReply: (async <T>(_topic: string, data: Record<string, unknown>) => {
        delivered.push(data);
        return {
          messageId: "eph_1",
          deliveries: [
            { userId: APPROVAL_TEST_SLACK_OWNER_USER, kind: "ephemeral", chatId: "C123", messageId: "eph_1" },
          ],
        } as T;
      }) satisfies ApprovalServiceDependencies["requestReply"],
      respondSlackInteraction: async () => {},
      finalizeSlackApproval: async () => {},
      nats: {
        emit: async () => {},
        subscribe: (() =>
          (async function* () {
            const blocks = delivered[0]?.blocks as Array<{ elements?: Array<{ value?: string }> }> | undefined;
            const requestId = blocks?.flatMap((block) => block.elements ?? []).find((element) => element.value)?.value;
            yield {
              topic: "ravi.inbound.interaction",
              data: {
                provider: "slack",
                accountId: "main",
                instanceId: "main",
                channelId: "C123",
                messageTs: "eph_1",
                userId: APPROVAL_TEST_SLACK_OWNER_USER,
                actionId: SLACK_APPROVAL_ACTION_APPROVE,
                value: requestId,
                responseUrlId: "resp_1",
              },
            };
          })()) as unknown as ApprovalServiceDependencies["nats"]["subscribe"],
      },
    });
  });

  afterEach(async () => {
    setApprovalServiceDependenciesForTest();
    setApprovalGrantorRouterConfigForTest();
    setPermissionAuditPublisherForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("refuses an executable the agent does not hold, without asking anyone", async () => {
    const context = dbCreateContext({
      contextId: "ctx_slack_turn",
      contextKey: "rctx_slack_turn",
      kind: "turn-runtime",
      agentId,
      sessionName: "slack-turn",
      capabilities: bootstrapCaps,
      metadata: {
        authorityMode: "agent-identity",
        actorResolution: "resolved",
        approvalSource: { channel: "slack", accountId: "main", chatId: "C123" },
      },
      createdAt: 1000,
    });
    const services = createRuntimeHostServices({ context, agentId, sessionName: "slack-turn", toolContext: {} });

    const result = await services.authorizeCommandExecution({ command: "curl https://example.com" });

    expect(delivered).toHaveLength(0);
    expect(result).toMatchObject({ approved: false });
    expect((result as { reason?: string }).reason).toContain("execute:executable:curl");
    expect((result as { reason?: string }).reason).toContain("Nobody is asked to approve it in the chat");
  });

  function slackTurnServices() {
    const context = dbCreateContext({
      contextId: "ctx_slack_flag_turn",
      contextKey: "rctx_slack_flag_turn",
      kind: "turn-runtime",
      agentId,
      sessionName: "slack-turn",
      capabilities: bootstrapCaps,
      metadata: {
        authorityMode: "agent-identity",
        actorResolution: "resolved",
        approvalSource: { channel: "slack", accountId: "main", chatId: "C123" },
      },
      createdAt: 1000,
    });
    return createRuntimeHostServices({ context, agentId, sessionName: "slack-turn", toolContext: {} });
  }

  // A continuation line without its trailing backslash makes the shell run the
  // flag as a command. That used to send a card asking to approve "--set".
  it.each([
    ["--set", "ls -la /tmp\n  --set a=b"],
    ["--idempotency-key", "ls /tmp\n--idempotency-key k"],
    ["-x", "ls /tmp\n  -x"],
  ])("refuses a line that starts with %s without asking anyone", async (flag, command) => {
    const result = await slackTurnServices().authorizeCommandExecution({ command });

    expect(delivered).toHaveLength(0);
    expect(result).toMatchObject({ approved: false, reason: flagAsCommandReason(flag) });
  });

  it("does not let a flag line hide a real executable", async () => {
    const result = await slackTurnServices().authorizeCommandExecution({
      command: "ls /tmp\n--x; curl https://example.com",
    });

    // The whole command is refused before curl is even considered.
    expect(delivered).toHaveLength(0);
    expect(result).toMatchObject({ approved: false, reason: flagAsCommandReason("--x") });
  });

  it("refuses a real executable that is not allowed, naming it and not its flags", async () => {
    const result = await slackTurnServices().authorizeCommandExecution({
      command: "ls -la --set a=b; curl https://example.com --idempotency-key k",
    });

    expect(delivered).toHaveLength(0);
    expect(result).toMatchObject({ approved: false });
    expect((result as { reason?: string }).reason).toContain("curl");
    expect((result as { reason?: string }).reason).not.toContain("--set");
    expect((result as { reason?: string }).reason).not.toContain("--idempotency-key");
    expect((result as { reason?: string }).reason).not.toContain("example.com");
  });

  // A terminal-only command is refused outright: no card could make it an agent's to run.
  it("refuses ravi whatsapp pair without asking anyone, and points to the turn entry", async () => {
    const result = await slackTurnServices().authorizeCommandExecution({
      command: "script -q /dev/null ravi whatsapp pair hana",
    });

    expect(delivered).toHaveLength(0);
    expect(result).toMatchObject({ approved: false });
    expect((result as { reason?: string }).reason).toContain("ravi whatsapp link");
  });

  // A critical disk refuses commands that write a lot before anyone is asked,
  // and leaves every other command as it was (02/12: 226 MiB free).
  it("refuses a heavy command without asking anyone when the state disk is critical", async () => {
    // Bands far above any real disk put this disk in the critical band.
    dbSetSetting("disk.warn_free_gib", "2000000");
    dbSetSetting("disk.critical_free_gib", "1000000");
    resetDiskHeadroomCache();
    try {
      const services = slackTurnServices();
      const refused = await services.authorizeCommandExecution({ command: "cd /tmp && bun install" });
      expect(delivered).toHaveLength(0);
      expect(refused).toMatchObject({ approved: false });
      expect((refused as { reason?: string }).reason).toContain("Disk space is critical");
      expect((refused as { reason?: string }).reason).toContain("`bun install`");

      const light = await services.authorizeCommandExecution({ command: "ls -la /tmp" });
      expect(light).toMatchObject({ approved: true });
    } finally {
      resetDiskHeadroomCache();
    }
  });

  it("refuses a heavy command in a bridge turn too when the state disk is critical", async () => {
    dbSetSetting("disk.warn_free_gib", "2000000");
    dbSetSetting("disk.critical_free_gib", "1000000");
    resetDiskHeadroomCache();
    try {
      const context = dbCreateContext({
        contextId: "ctx_bridge_disk_turn",
        contextKey: "rctx_bridge_disk_turn",
        kind: "turn-runtime",
        agentId,
        sessionName: "bridge-turn",
        capabilities: bootstrapCaps,
        metadata: { bridgeTurnId: "bridge-turn-1" },
        createdAt: 1000,
      });
      expect(context.metadata?.bridgeTurnId).toBe("bridge-turn-1");
      const services = createRuntimeHostServices({ context, agentId, sessionName: "bridge-turn", toolContext: {} });
      const refused = await services.authorizeCommandExecution({ command: "bun install" });
      expect(delivered).toHaveLength(0);
      expect(refused).toMatchObject({ approved: false });
      expect((refused as { reason?: string }).reason).toContain("Disk space is critical");
    } finally {
      resetDiskHeadroomCache();
    }
  });

  it("does not refuse a heavy command for disk when the disk is fine", async () => {
    dbSetSetting("disk.warn_free_gib", "0.001");
    dbSetSetting("disk.critical_free_gib", "0.0001");
    resetDiskHeadroomCache();
    try {
      const result = await slackTurnServices().authorizeCommandExecution({ command: "bun install" });
      // Not refused for disk: `bun` is not in this agent's list, so it is refused for that, and nobody is asked.
      expect(delivered).toHaveLength(0);
      expect(result).toMatchObject({ approved: false });
      expect((result as { reason?: string }).reason).toContain("execute:executable:bun");
      expect((result as { reason?: string }).reason).not.toContain("Disk space");
    } finally {
      resetDiskHeadroomCache();
    }
  });

  it("does not ask for flags passed to an allowed executable", async () => {
    const result = await slackTurnServices().authorizeCommandExecution({
      command: "ls -la --set a=b --idempotency-key k",
    });

    expect(delivered).toHaveLength(0);
    expect(result).toMatchObject({ approved: true });
  });

  // The session a `ravi` call reaches is read by the hook extractRaviTarget, behind
  // the bound of src/bash/ravi-match-bound.ts (tests there).
  function raviTurnServices() {
    const context = dbCreateContext({
      contextId: "ctx_slack_ravi_turn",
      contextKey: "rctx_slack_ravi_turn",
      kind: "turn-runtime",
      agentId,
      sessionName: "slack-turn",
      capabilities: [...bootstrapCaps, { permission: "execute", objectType: "executable", objectId: "ravi" }],
      metadata: {
        authorityMode: "agent-identity",
        actorResolution: "resolved",
        approvalSource: { channel: "slack", accountId: "main", chatId: "C123" },
      },
      createdAt: 1000,
    });
    return createRuntimeHostServices({ context, agentId, sessionName: "slack-turn", toolContext: {} });
  }

  it("asks for access to the session a ravi call targets", async () => {
    const result = await raviTurnServices().authorizeCommandExecution({
      command: "ravi sessions send other-session hello",
    });

    // The session check names the target it read; without a target the
    // command falls through to the generic Bash denial instead.
    expect(delivered).toHaveLength(0);
    expect(result).toMatchObject({ approved: false });
    expect((result as { reason?: string }).reason).toContain("access:session:other-session");
  });
});
