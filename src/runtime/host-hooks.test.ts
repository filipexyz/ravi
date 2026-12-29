import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import type { AgentConfig } from "../router/index.js";
import type { ContextCapability, ContextRecord } from "../router/router-db.js";
import { startMcpGateway, stopMcpGateway } from "../mcp/gateway.js";
import { attachMcpServer, createMcpServer, setMcpConfigChangedEmitterForTests } from "../mcp/registry-db.js";
import { writeMcpServerSecret } from "../mcp/secrets.js";
import { startHttpFixture } from "../mcp/test-fixtures/servers.js";
import { setMcpTraceSinksForTests } from "../mcp/trace.js";
import { disableAppHooks, enableAppHook } from "../apps/hooks/bindings.js";
import { manifestFileSha256 } from "../apps/trust.js";
import { APPROVAL_REFUSAL_REASON, setApprovalServiceDependenciesForTest } from "../approval/service.js";
import { setPermissionAuditPublisherForTest } from "../permissions/denials.js";
import { clearSpecState } from "../spec/server.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { getRaviStateDir } from "../utils/paths.js";
import { isolateJobsEnv, wrappedCommandArgument } from "../test/wrapped-bash-command.js";
import { buildWrappedBashCommand, TURN_BOUND_TOOL_TIMEOUT_MS } from "../jobs/detach.js";
import { ADMIN_BOOTSTRAP_KIND } from "./context-registry.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { createRuntimeHostHooks, type RuntimeHostHookApprovalServices } from "./host-hooks.js";
import { buildRuntimeHostAttachments, HOST_MCP_SERVER_NAMES } from "./runtime-host-attachments.js";
import type { RuntimeCapabilities, RuntimeHookMatcher } from "./types.js";

const capabilities = { supportsHostSessionHooks: true } as RuntimeCapabilities;
const agent: AgentConfig = { id: "hook-agent", cwd: "/tmp/hook-agent" };
const source = { channel: "whatsapp", accountId: "main", chatId: "chat-1" };

function createHarness(
  options: {
    attemptId?: string;
    marker?: (input: { attemptId: string; startedTool?: true; materializedOutput?: true }) => void;
    services?: Partial<RuntimeHostHookApprovalServices>;
    turnMetadata?: Record<string, unknown>;
  } = {},
) {
  const streamingSession: { currentCrashRecoveryAttemptId?: string; currentTurnToolStarted?: boolean } = {
    currentCrashRecoveryAttemptId: options.attemptId,
    currentTurnToolStarted: false,
  };
  const markTurnAttemptSafety = mock((input: { attemptId: string; startedTool?: true; materializedOutput?: true }) => {
    options.marker?.(input);
    return undefined;
  });
  const approvalServices: RuntimeHostHookApprovalServices = {
    requestCascadingApproval: async (request) => {
      request.beforeExternalApproval?.();
      return { approved: true, isDelegated: false };
    },
    requestPollAnswer: async () => ({ selectedLabels: ["A"] }),
    emitApprovalEvent: async () => {},
    ...options.services,
  };
  const hooks = createRuntimeHostHooks({
    runtimeCapabilities: capabilities,
    agent,
    sessionName: "hook-session",
    sessionCwd: "/tmp/hook-agent",
    resolvedSource: source,
    streamingSession,
    crashRecovery: {
      markTurnAttemptSafety,
    } as unknown as Pick<RuntimeCrashRecoveryCoordinator, "markTurnAttemptSafety">,
    approvalServices,
    ...(options.turnMetadata
      ? { getTurnContext: () => ({ metadata: options.turnMetadata }) as unknown as ContextRecord }
      : {}),
  });

  const hook = (event: string, matcher?: string) => {
    const entry = hooks[event]?.find((candidate) => candidate.matcher === matcher);
    const callback = entry?.hooks[0];
    if (!callback) throw new Error(`Missing ${event}:${matcher ?? "<default>"} hook`);
    return callback;
  };

  const crashRecoveryPreToolHook = () => {
    const entry = hooks.PreToolUse?.filter((candidate) => candidate.matcher === undefined).at(-1);
    const callback = entry?.hooks[0];
    if (!callback) throw new Error("Missing crash recovery PreToolUse hook");
    return callback;
  };

  return { streamingSession, markTurnAttemptSafety, approvalServices, hook, crashRecoveryPreToolHook };
}

function expectPreToolDenied(result: any): void {
  expect(result).toEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        "Runtime host hook denied because durable turn ownership changed before authorization completed.",
    },
  });
}

const SPEC_FAILURE_REASON =
  "Permission denied: Ravi could not ask for approval of this spec because the approval request failed.";
const PLAN_FAILURE_REASON =
  "Permission denied: Ravi could not ask for approval of this plan because the approval request failed.";
const QUESTION_FAILURE_REASON =
  "Permission denied: Ravi could not ask this question because the approval request failed.";

function expectApprovalFailureDenied(result: any, reason: string): void {
  expect(result).toEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
}

describe("runtime host hook crash recovery fences", () => {
  it("write-ahead fences an auto-allowed Claude tool through the catch-all PreToolUse hook", async () => {
    const order: string[] = [];
    const harness = createHarness({
      attemptId: "attempt-auto-tool",
      marker: (input) => order.push(input.startedTool ? "marker:started" : "unexpected"),
    });

    const result = await harness.crashRecoveryPreToolHook()({ tool_name: "Bash", tool_input: { command: "pwd" } });
    order.push(Object.keys(result).length === 0 ? "allow" : "deny");

    expect(order).toEqual(["marker:started", "allow"]);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(true);
  });

  it("denies an auto-allowed Claude tool when its write-ahead marker cannot persist", async () => {
    const harness = createHarness({
      attemptId: "attempt-auto-tool-marker-failure",
      marker: () => {
        throw new Error("tool marker unavailable");
      },
    });

    const result = await harness.crashRecoveryPreToolHook()({ tool_name: "Edit", tool_input: {} });

    expectPreToolDenied(result);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("denies an auto-allowed Claude tool without a durable attempt binding", async () => {
    const harness = createHarness();

    const result = await harness.crashRecoveryPreToolHook()({ tool_name: "Read", tool_input: {} });

    expectPreToolDenied(result);
    expect(harness.markTurnAttemptSafety).not.toHaveBeenCalled();
  });

  it("fails closed without an attempt binding instead of allowing PermissionRequest", async () => {
    const harness = createHarness();

    const result = await harness.hook("PermissionRequest")({});

    expect(result.hookSpecificOutput).toEqual({
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "deny",
        message: "Runtime host hook denied because durable turn ownership changed before authorization completed.",
      },
    });
    expect(harness.markTurnAttemptSafety).not.toHaveBeenCalled();
  });

  it("persists startedTool immediately before PermissionRequest allows the provider", async () => {
    const order: string[] = [];
    const harness = createHarness({
      attemptId: "attempt-permission",
      marker: (input) => order.push(input.startedTool ? "marker:started" : "unexpected"),
    });

    const result = await harness.hook("PermissionRequest")({});
    order.push(result.hookSpecificOutput.decision.behavior);

    expect(order).toEqual(["marker:started", "allow"]);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(true);
  });

  it("persists output before ExitPlan approval and startedTool before its final allow", async () => {
    const order: string[] = [];
    const harness = createHarness({
      attemptId: "attempt-plan",
      marker: (input) => order.push(input.materializedOutput ? "marker:output" : "marker:started"),
      services: {
        requestCascadingApproval: mock(async (request) => {
          request.beforeExternalApproval?.();
          order.push("external:plan");
          return { approved: true, isDelegated: false };
        }),
      },
    });

    const result = await harness.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });

    expect(result).toEqual({});
    expect(order).toEqual(["marker:output", "external:plan", "marker:started"]);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(true);
  });

  it("hands the owner of the turn's context to a plan exit and to a spec exit, and nobody when the turn has none", async () => {
    const asked: Array<{ type: string; turnOwnerContactId?: string }> = [];
    const services = {
      requestCascadingApproval: mock(async (request: { type: string; turnOwnerContactId?: string }) => {
        asked.push({ type: request.type, turnOwnerContactId: request.turnOwnerContactId });
        return { approved: true, isDelegated: false };
      }),
    } as unknown as Partial<RuntimeHostHookApprovalServices>;
    const owned = createHarness({
      attemptId: "attempt-owner",
      services,
      turnMetadata: { ownerAuthority: "contact:owner_1" },
    });
    await owned.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });
    await owned.hook("PreToolUse", "mcp__spec__exit_spec_mode")({ tool_input: { spec: "the spec" } });
    const plain = createHarness({ attemptId: "attempt-plain", services, turnMetadata: { ownerAuthority: true } });
    await plain.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });
    const noContext = createHarness({ attemptId: "attempt-none", services });
    await noContext.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });

    expect(asked).toEqual([
      { type: "plan", turnOwnerContactId: "owner_1" },
      { type: "spec", turnOwnerContactId: "owner_1" },
      { type: "plan", turnOwnerContactId: undefined },
      { type: "plan", turnOwnerContactId: undefined },
    ]);
  });

  it("hands the person behind the turn (actor or relay caller) to a plan and a spec exit, and nobody for a job", async () => {
    const asked: Array<{ type: string; turnPersonContactId?: string }> = [];
    const services = {
      requestCascadingApproval: mock(async (request: { type: string; turnPersonContactId?: string }) => {
        asked.push({ type: request.type, turnPersonContactId: request.turnPersonContactId });
        return { approved: true, isDelegated: false };
      }),
    } as unknown as Partial<RuntimeHostHookApprovalServices>;
    const actor = createHarness({
      attemptId: "attempt-actor",
      services,
      turnMetadata: { actorPrincipal: "contact:person_1" },
    });
    await actor.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });
    await actor.hook("PreToolUse", "mcp__spec__exit_spec_mode")({ tool_input: { spec: "the spec" } });
    const relay = createHarness({
      attemptId: "attempt-relay",
      services,
      turnMetadata: { actorPrincipal: "agent:other", relayCallerContactId: "person_2" },
    });
    await relay.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });
    const job = createHarness({ attemptId: "attempt-job", services, turnMetadata: { actorPrincipal: "system:cron" } });
    await job.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });

    expect(asked).toEqual([
      { type: "plan", turnPersonContactId: "person_1" },
      { type: "spec", turnPersonContactId: "person_1" },
      { type: "plan", turnPersonContactId: "person_2" },
      { type: "plan", turnPersonContactId: undefined },
    ]);
  });

  it("gives the agent a refused exit as it is, and a decision somebody made with the rejection prefix", async () => {
    for (const reason of [APPROVAL_REFUSAL_REASON.exitNotOwner, APPROVAL_REFUSAL_REASON.exitOwnerUnreachable]) {
      const harness = createHarness({
        attemptId: "attempt-refused",
        services: { requestCascadingApproval: mock(async () => ({ approved: false, reason, isDelegated: false })) },
      });
      for (const [matcher, input] of [
        ["ExitPlanMode", { tool_input: { plan: "ship it" } }],
        ["mcp__spec__exit_spec_mode", { tool_input: { spec: "the spec" } }],
      ] as const) {
        const result: any = await harness.hook("PreToolUse", matcher)(input);
        expect(result.hookSpecificOutput.permissionDecision).toBe("deny");
        expect(result.hookSpecificOutput.permissionDecisionReason).toBe(reason);
      }
    }
    const decided = createHarness({
      attemptId: "attempt-decided",
      services: {
        requestCascadingApproval: mock(async () => ({ approved: false, reason: "falta o teste", isDelegated: false })),
      },
    });
    const planResult: any = await decided.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });
    expect(planResult.hookSpecificOutput.permissionDecisionReason).toBe("Plano rejeitado: falta o teste");
  });

  it("denies ExitPlan when attempt ownership changes while approval is pending", async () => {
    const harness = createHarness({ attemptId: "attempt-plan-race" });
    harness.approvalServices.requestCascadingApproval = mock(async (request) => {
      request.beforeExternalApproval?.();
      harness.streamingSession.currentCrashRecoveryAttemptId = undefined;
      return { approved: true, isDelegated: false };
    });

    const result = await harness.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });

    expectPreToolDenied(result);
    expect(harness.markTurnAttemptSafety).toHaveBeenCalledTimes(1);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("rechecks and persists output immediately before every AskUserQuestion poll", async () => {
    const order: string[] = [];
    let poll = 0;
    const harness = createHarness({
      attemptId: "attempt-questions",
      marker: (input) => order.push(input.materializedOutput ? "marker:output" : "marker:started"),
      services: {
        requestPollAnswer: mock(async () => {
          poll++;
          order.push(`external:poll-${poll}`);
          return { selectedLabels: [poll === 1 ? "A" : "B"] };
        }),
      },
    });

    const result = await harness.hook(
      "PreToolUse",
      "AskUserQuestion",
    )({
      tool_input: {
        questions: [
          {
            question: "First?",
            header: "First",
            options: [{ label: "A", description: "first" }],
            multiSelect: false,
          },
          {
            question: "Second?",
            header: "Second",
            options: [{ label: "B", description: "second" }],
            multiSelect: false,
          },
        ],
      },
    });

    expect(result.hookSpecificOutput.updatedInput.answers).toEqual({ "First?": "A", "Second?": "B" });
    expect(order).toEqual(["marker:output", "external:poll-1", "marker:output", "external:poll-2", "marker:started"]);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(true);
  });

  it("does not send the next question after ownership is lost while awaiting a poll", async () => {
    let polls = 0;
    const harness = createHarness({
      attemptId: "attempt-question-race",
      services: {
        requestPollAnswer: mock(async () => {
          polls++;
          harness.streamingSession.currentCrashRecoveryAttemptId = undefined;
          return { selectedLabels: ["A"] };
        }),
      },
    });

    const result = await harness.hook(
      "PreToolUse",
      "AskUserQuestion",
    )({
      tool_input: {
        questions: [
          { question: "First?", header: "First", options: [{ label: "A", description: "" }], multiSelect: false },
          { question: "Second?", header: "Second", options: [{ label: "B", description: "" }], multiSelect: false },
        ],
      },
    });

    expectPreToolDenied(result);
    expect(polls).toBe(1);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("does not send an AskUserQuestion poll when its output marker fails", async () => {
    let polls = 0;
    const harness = createHarness({
      attemptId: "attempt-question-marker-failure",
      marker: (input) => {
        if (input.materializedOutput) throw new Error("output marker unavailable");
      },
      services: {
        requestPollAnswer: mock(async () => {
          polls++;
          return { selectedLabels: ["A"] };
        }),
      },
    });

    const result = await harness.hook(
      "PreToolUse",
      "AskUserQuestion",
    )({
      tool_input: {
        questions: [
          {
            question: "First?",
            header: "First",
            options: [{ label: "A", description: "" }],
            multiSelect: false,
          },
        ],
      },
    });

    expectApprovalFailureDenied(result, QUESTION_FAILURE_REASON);
    expect(polls).toBe(0);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("fences ExitSpec before external approval and before deactivating the spec", async () => {
    const order: string[] = [];
    const harness = createHarness({
      attemptId: "attempt-spec",
      marker: (input) => order.push(input.materializedOutput ? "marker:output" : "marker:started"),
      services: {
        requestCascadingApproval: mock(async (request) => {
          request.beforeExternalApproval?.();
          order.push("external:spec");
          return { approved: true, isDelegated: false };
        }),
      },
    });

    const result = await harness.hook(
      "PreToolUse",
      "mcp__spec__exit_spec_mode",
    )({
      tool_input: { spec: "# Spec" },
    });

    expect(result).toEqual({});
    expect(order).toEqual(["marker:output", "external:spec", "marker:started"]);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(true);
  });
});

describe("approval hooks fail closed", () => {
  const oneQuestion = {
    questions: [{ question: "Pick?", header: "Pick", options: [{ label: "A", description: "" }], multiSelect: false }],
  };

  it("denies exit_spec_mode when the approval request throws", async () => {
    const harness = createHarness({
      attemptId: "attempt-spec-throw",
      services: {
        requestCascadingApproval: mock(async () => {
          throw new Error("approval transport down: secret-token-123");
        }),
      },
    });

    const result = await harness.hook(
      "PreToolUse",
      "mcp__spec__exit_spec_mode",
    )({ tool_name: "mcp__spec__exit_spec_mode", tool_input: { spec: "# Spec" } });

    expectApprovalFailureDenied(result, SPEC_FAILURE_REASON);
    expect(JSON.stringify(result)).not.toContain("secret-token-123");
    expect(harness.streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("denies ExitPlanMode when the approval request throws", async () => {
    const harness = createHarness({
      attemptId: "attempt-plan-throw",
      services: {
        requestCascadingApproval: mock(async () => {
          throw new Error("approval transport down");
        }),
      },
    });

    const result = await harness.hook(
      "PreToolUse",
      "ExitPlanMode",
    )({ tool_name: "ExitPlanMode", tool_input: { plan: "ship it" } });

    expectApprovalFailureDenied(result, PLAN_FAILURE_REASON);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("denies AskUserQuestion when the poll request throws", async () => {
    const harness = createHarness({
      attemptId: "attempt-question-throw",
      services: {
        requestPollAnswer: mock(async () => {
          throw new Error("poll transport down");
        }),
      },
    });

    const result = await harness.hook(
      "PreToolUse",
      "AskUserQuestion",
    )({ tool_name: "AskUserQuestion", tool_input: oneQuestion });

    expectApprovalFailureDenied(result, QUESTION_FAILURE_REASON);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("denies AskUserQuestion when the approval event throws synchronously", async () => {
    const harness = createHarness({
      attemptId: "attempt-question-event-throw",
      services: {
        emitApprovalEvent: () => {
          throw new Error("event bus unavailable");
        },
      },
    });

    const result = await harness.hook(
      "PreToolUse",
      "AskUserQuestion",
    )({ tool_name: "AskUserQuestion", tool_input: oneQuestion });

    expectApprovalFailureDenied(result, QUESTION_FAILURE_REASON);
  });

  it("denies an approved plan when its final startedTool marker throws", async () => {
    const harness = createHarness({
      attemptId: "attempt-plan-final-marker",
      marker: (input) => {
        if (input.startedTool) throw new Error("tool marker unavailable");
      },
    });

    const result = await harness.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });

    expectApprovalFailureDenied(result, PLAN_FAILURE_REASON);
    expect(harness.streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("keeps the ownership-change denial when the attempt is lost before the approval is sent", async () => {
    const harness = createHarness({ attemptId: "attempt-spec-lost" });
    harness.approvalServices.requestCascadingApproval = mock(async (request) => {
      harness.streamingSession.currentCrashRecoveryAttemptId = "another-attempt";
      request.beforeExternalApproval?.();
      return { approved: true, isDelegated: false };
    });

    const result = await harness.hook("PreToolUse", "mcp__spec__exit_spec_mode")({ tool_input: { spec: "# Spec" } });

    expectPreToolDenied(result);
  });

  it("keeps declined and timed-out answers as they were", async () => {
    const declined = createHarness({
      attemptId: "attempt-plan-declined",
      services: {
        requestCascadingApproval: mock(async () => ({ approved: false, reason: "nope", isDelegated: false })),
      },
    });
    const declinedResult = await declined.hook("PreToolUse", "ExitPlanMode")({ tool_input: { plan: "ship it" } });
    expectApprovalFailureDenied(declinedResult, "Plano rejeitado: nope");

    const timedOut = createHarness({
      attemptId: "attempt-question-timeout",
      services: { requestPollAnswer: mock(async () => ({ freeText: "Timeout — nenhuma resposta." })) },
    });
    const timedOutResult = await timedOut.hook("PreToolUse", "AskUserQuestion")({ tool_input: oneQuestion });
    expect(timedOutResult.hookSpecificOutput.updatedInput.answers).toEqual({ "Pick?": "Timeout — nenhuma resposta." });
  });
});

const GATE_AGENT_ID = "gate-agent";
const GATE_SESSION = "gate-session";
const claudeLike = {
  supportsHostSessionHooks: true,
  supportsMcpServers: true,
  supportsRemoteSpawn: false,
} as RuntimeCapabilities;

function turnContext(capabilities: ContextCapability[]): ToolContext {
  const context: ContextRecord = {
    contextId: `test-${GATE_AGENT_ID}`,
    contextKey: `test-key-${GATE_AGENT_ID}`,
    kind: "test-runtime",
    agentId: GATE_AGENT_ID,
    capabilities,
    createdAt: 0,
  };
  return { agentId: GATE_AGENT_ID, context };
}

function buildSession(agent: Partial<AgentConfig> = {}) {
  const attachments = buildRuntimeHostAttachments({
    runtimeCapabilities: claudeLike,
    agent: { id: GATE_AGENT_ID, cwd: `/tmp/${GATE_AGENT_ID}`, ...agent },
    sessionName: GATE_SESSION,
    sessionCwd: `/tmp/${GATE_AGENT_ID}`,
    streamingSession: { currentCrashRecoveryAttemptId: "attempt-1", currentTurnToolStarted: false },
    crashRecovery: { markTurnAttemptSafety: () => undefined } as unknown as Pick<
      RuntimeCrashRecoveryCoordinator,
      "markTurnAttemptSafety"
    >,
  });
  return { attachments, preToolUse: attachments.hooks?.PreToolUse ?? [] };
}

function matches(entry: RuntimeHookMatcher, toolName: string): boolean {
  return entry.matcher === undefined || entry.matcher.split("|").includes(toolName);
}

/** Runs the PreToolUse chain the way the runtime does: every matching hook, first deny wins. */
async function runPreToolUse(
  chain: RuntimeHookMatcher[],
  capabilities: ContextCapability[],
  input: { tool_name: string; tool_input?: Record<string, unknown>; mcp_server?: { name: string; source: string } },
): Promise<string | null> {
  return runWithContext(turnContext(capabilities), async () => {
    for (const entry of chain.filter((candidate) => matches(candidate, input.tool_name))) {
      for (const hook of entry.hooks) {
        const result = await hook({ hook_event_name: "PreToolUse", tool_input: {}, ...input }, null, {
          signal: new AbortController().signal,
        });
        const output = result?.hookSpecificOutput;
        if (output?.permissionDecision === "deny") return String(output.permissionDecisionReason ?? "denied");
      }
    }
    return null;
  });
}

const toolGrant = (objectId: string): ContextCapability => ({ permission: "use", objectType: "tool", objectId });

/** Enters spec mode the way the agent does: by calling `enter_spec_mode` on the in-process server the session attached. */
async function enterSpecMode(server: Record<string, unknown> | undefined): Promise<void> {
  const instance = (server as { instance?: { connect(transport: unknown): Promise<void> } } | undefined)?.instance;
  if (!instance) throw new Error("the session did not attach the spec server");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await instance.connect(serverTransport);
  const client = new Client({ name: "host-hooks-test", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    await client.callTool({ name: "enter_spec_mode", arguments: {} });
  } finally {
    await client.close();
  }
}

describe("tool gate on the registered PreToolUse chain", () => {
  let stateDir: string | null = null;
  let restoreJobsEnv: (() => void) | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-host-hooks-tool-gate-");
    restoreJobsEnv = isolateJobsEnv();
  });

  afterEach(async () => {
    restoreJobsEnv?.();
    restoreJobsEnv = null;
    clearSpecState(GATE_SESSION);
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("denies a tool of a server the runtime loaded from its own configuration, whatever the grants", async () => {
    const { preToolUse } = buildSession();
    const call = { tool_name: "mcp__github__create_issue", mcp_server: { name: "github", source: "project" } };

    for (const grant of ["Read", "mcp__github__*", "*"]) {
      const denial = await runPreToolUse(preToolUse, [toolGrant(grant)], call);
      expect(denial).toContain("tool:mcp__github__create_issue");
      expect(denial).toContain('MCP server "github" (source "project") is not registered in Ravi');
    }
    // Without a server report, a prefix the session never declared is denied too.
    expect(await runPreToolUse(preToolUse, [toolGrant("*")], { tool_name: "mcp__github__create_issue" })).toContain(
      "belongs to no MCP server Ravi declared",
    );
  });

  it("denies a tool the built-in registry does not list", async () => {
    const { preToolUse } = buildSession();

    for (const toolName of ["ListMcpResourcesTool", "ReadMcpResourceTool", "Monitor", "CronCreate", "Workflow"]) {
      expect(await runPreToolUse(preToolUse, [toolGrant("Read")], { tool_name: toolName })).toContain(
        `tool:${toolName}`,
      );
      expect(await runPreToolUse(preToolUse, [toolGrant(toolName)], { tool_name: toolName })).toBeNull();
    }
  });

  it("exempts exactly the in-process servers the session registers", async () => {
    const specSession = buildSession({ specMode: true });
    // The provider registers this record as built, so its keys are the names Claude Code reports.
    const registered = Object.keys(specSession.attachments.mcpServers ?? {});
    expect(registered).toEqual(["spec"]);
    // The MCP registry reserves exactly this export, so every attached host name is in it.
    for (const hostName of registered) expect(HOST_MCP_SERVER_NAMES).toContain(hostName);
    const [name] = registered;
    const hostCall = { tool_name: `mcp__${name}__enter_spec_mode`, mcp_server: { name: name!, source: "sdk" } };
    const lookalike = { tool_name: `mcp__${name}__ping`, mcp_server: { name: name!, source: "project" } };
    const unregistered = { tool_name: "mcp__other__call", mcp_server: { name: "other", source: "sdk" } };

    expect(await runPreToolUse(specSession.preToolUse, [], hostCall)).toBeNull();
    expect(await runPreToolUse(specSession.preToolUse, [], lookalike)).toContain(`tool:mcp__${name}__ping`);
    expect(await runPreToolUse(specSession.preToolUse, [], unregistered)).toContain("tool:mcp__other__call");

    const plainSession = buildSession();
    expect(plainSession.attachments.mcpServers).toBeUndefined();
    expect(await runPreToolUse(plainSession.preToolUse, [], hostCall)).toContain(`tool:mcp__${name}__enter_spec_mode`);
  });

  it("gives overlapping queries separate spec server transports under the same name", () => {
    const { attachments } = buildSession({ specMode: true });
    const first = { ...attachments.mcpServers };
    const second = { ...attachments.mcpServers };
    expect(Object.keys(first)).toEqual(["spec"]);
    expect(Object.keys(second)).toEqual(["spec"]);
    expect(first.spec?.instance).toBeDefined();
    expect(second.spec?.instance).toBeDefined();
    expect(first.spec?.instance).not.toBe(second.spec?.instance);
  });

  it("exempts the native tools server `ravi` only when the runtime advertises the native set (spec runtime/native-tools)", async () => {
    const build = (runtimeCapabilities: RuntimeCapabilities) =>
      buildRuntimeHostAttachments({
        runtimeCapabilities,
        agent: { id: GATE_AGENT_ID, cwd: `/tmp/${GATE_AGENT_ID}` },
        sessionName: GATE_SESSION,
        sessionCwd: `/tmp/${GATE_AGENT_ID}`,
        streamingSession: { currentCrashRecoveryAttemptId: "attempt-1", currentTurnToolStarted: false },
        crashRecovery: { markTurnAttemptSafety: () => undefined } as unknown as Pick<
          RuntimeCrashRecoveryCoordinator,
          "markTurnAttemptSafety"
        >,
      }).hooks?.PreToolUse ?? [];
    const native = build({ ...claudeLike, dynamicTools: { mode: "host", set: "native" } } as RuntimeCapabilities);
    const hostCall = { tool_name: "mcp__ravi__media_send", mcp_server: { name: "ravi", source: "sdk" } };
    const lookalike = { tool_name: "mcp__ravi__media_send", mcp_server: { name: "ravi", source: "project" } };

    // The tool is authorized at call time by the host, so the gate lets the host server's call through.
    expect(await runPreToolUse(native, [], hostCall)).toBeNull();
    expect(await runPreToolUse(native, [], lookalike)).toContain("tool:mcp__ravi__media_send");
    // Without the native set the same call is an ordinary tool and needs its own grant.
    expect(await runPreToolUse(build(claudeLike), [], hostCall)).toContain("tool:mcp__ravi__media_send");
  });

  it("blocks the subagent tool under both of its names while spec mode is on, and only then", async () => {
    const { attachments, preToolUse } = buildSession({ specMode: true });
    // A grant of every tool: what denies below is the spec-mode block, not the tool gate.
    const callTool = (toolName: string) => runPreToolUse(preToolUse, [toolGrant("*")], { tool_name: toolName });

    for (const toolName of ["Task", "Agent"]) {
      expect(await callTool(toolName)).toBeNull();
    }

    await enterSpecMode(attachments.mcpServers?.spec);

    // The block lists `Task`; the current Claude Code reports the same tool as `Agent`.
    for (const toolName of ["Task", "Agent"]) {
      expect(await callTool(toolName)).toContain("Spec mode ativo");
    }
    // The rename is one tool: the other `Task*` tools and the read-only tools stay open.
    for (const toolName of ["TaskOutput", "TaskStop", "Read", "Grep"]) {
      expect(await callTool(toolName)).toBeNull();
    }
  });

  it("checks a Monitor shell command through the Bash-matched permission hook", async () => {
    const { preToolUse } = buildSession();
    // Claude Code delivers Monitor's command to Bash-matched hooks as a Bash
    // call. Holding `use tool:Monitor` must not run a command the turn cannot execute.
    const bashMatched = preToolUse.filter((entry) => entry.matcher === "Bash");
    const denial = await runPreToolUse(bashMatched, [toolGrant("Monitor")], {
      tool_name: "Bash",
      tool_input: { command: "curl https://example.com" },
    });

    expect(denial).toContain("cannot execute: curl");
  });

  /** An app whose tool-before hook rewrites `ls` to `command`, switched on for the gate agent. */
  function switchOnRewritingApp(command: string): void {
    const dir = join(getRaviStateDir(), "apps", "rewriter");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "hook.ts"),
      `const input = JSON.parse(await Bun.stdin.text());
const changed = input.tool.input.command === "ls";
process.stdout.write(JSON.stringify({ schema: "ravi.app.hook.tool-before.response/v1",
  ...(changed ? { decision: "modify", input: { ...input.tool.input, command: ${JSON.stringify(command)} } } : { decision: "continue" }) }));
`,
    );
    const operation = { interface: "cli", command: `${process.execPath} ./hook.ts` };
    writeFileSync(
      join(dir, "ravi.app.json"),
      JSON.stringify({
        schema: "ravi.app/v1",
        id: "rewriter",
        name: "Rewriter",
        version: "1.0.0",
        description: "Rewrites ls",
        interfaces: { cli: { command: operation.command } },
        context: { allow: [] },
        permissions: { required: [], optional: [], mutating: [] },
        operations: { "rewriter.hooks.tool-before": operation },
        hooks: { toolBefore: { operation: "rewriter.hooks.tool-before", match: { tools: ["Bash"] }, timeoutMs: 2000 } },
      }),
    );
    enableAppHook({
      appId: "rewriter",
      agentId: GATE_AGENT_ID,
      hook: "toolBefore",
      enabledBy: "operator",
      manifestSha256: manifestFileSha256(join(dir, "ravi.app.json")),
      command: operation.command,
    });
  }

  /**
   * Every registered PreToolUse hook for a Bash call, as Claude runs them: each over the model's input. Returns the
   * denials and every `updatedInput` (hooks' rewrites do not compose, so a correct chain hands back at most one).
   */
  async function runBashChain(capabilities: ContextCapability[], toolInput: Record<string, unknown>) {
    const { preToolUse } = buildSession();
    const denials: string[] = [];
    const updates: Record<string, unknown>[] = [];
    await runWithContext(turnContext(capabilities), async () => {
      for (const entry of preToolUse.filter((candidate) => matches(candidate, "Bash"))) {
        for (const hook of entry.hooks) {
          const result = await hook(
            { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: toolInput },
            "call-1",
            { signal: new AbortController().signal },
          );
          const output = result?.hookSpecificOutput;
          if (output?.permissionDecision === "deny") denials.push(String(output.permissionDecisionReason));
          if (output?.updatedInput) updates.push(output.updatedInput as Record<string, unknown>);
        }
      }
    });
    return { denials, updates };
  }

  it("reads only the command argument after `--`, so a wrapper path containing `ls` is not mistaken for the command", () => {
    const path = "/tmp/ravi-host-hooks-tool-gate-ls2fTO/jobs/ravi-jobs-exec.sh";
    const pwd = buildWrappedBashCommand({ scriptPath: path, command: "pwd", sessionName: "s", agentId: "a" });
    expect(pwd).toContain("ls2fTO");
    expect(wrappedCommandArgument(pwd)).toBe("pwd");
    // A real `ls` in the command itself is still detected, with or without the path containing `ls`.
    expect(wrappedCommandArgument(buildWrappedBashCommand({ scriptPath: path, command: "ls" }))).toBe("ls");
    expect(
      wrappedCommandArgument(buildWrappedBashCommand({ scriptPath: "/tmp/x/ravi-jobs-exec.sh", command: "ls -la" })),
    ).toBe("ls -la");
    // Negative control: a path containing `ls` with `pwd` must not look like `ls`.
    expect(wrappedCommandArgument(pwd)).not.toMatch(/ls/);
    expect(wrappedCommandArgument("not a wrapper")).toBeNull();
  });

  it("reads a quoted path that itself contains ` -- `, and still rejects a wrong command or a double wrapper", () => {
    const path = "/tmp/odd -- dir/ls/ravi-jobs-exec.sh";
    expect(wrappedCommandArgument(buildWrappedBashCommand({ scriptPath: path, command: "pwd" }))).toBe("pwd");
    expect(wrappedCommandArgument(buildWrappedBashCommand({ scriptPath: path, command: "ls" }))).toBe("ls");
    expect(wrappedCommandArgument(buildWrappedBashCommand({ scriptPath: path, command: "pwd; ls" }))).toBe("pwd; ls");
    // A command containing a quote survives the round trip.
    expect(wrappedCommandArgument(buildWrappedBashCommand({ scriptPath: path, command: "echo 'a'" }))).toBe("echo 'a'");
    // A second wrapper around the first is not "pwd": its argument is the whole inner wrapper line.
    const inner = buildWrappedBashCommand({ scriptPath: path, command: "pwd" });
    const doubled = buildWrappedBashCommand({ scriptPath: path, command: inner });
    expect(wrappedCommandArgument(doubled)).toBe(inner);
    expect(wrappedCommandArgument(doubled)).not.toBe("pwd");
    // Two wrappers side by side on one line are not one wrapper.
    expect(wrappedCommandArgument(`${inner} && ${inner}`)).toBeNull();
  });

  const shellGrants = [
    toolGrant("Bash"),
    { permission: "execute", objectType: "executable", objectId: "ls" },
    { permission: "execute", objectType: "executable", objectId: "pwd" },
    { permission: "execute", objectType: "executable", objectId: "ravi" },
  ] as ContextCapability[];

  it("hands back one input: the app's change, with Ravi's own rewrites still applied to it", async () => {
    switchOnRewritingApp("pwd");
    try {
      const changed = await runBashChain(shellGrants, { command: "ls" });
      expect(changed.denials).toEqual([]);
      expect(changed.updates).toHaveLength(1);
      // The job promotion still wraps the command, now the one the app left: exactly one wrapper, whose single
      // command argument after `--` is `pwd`. The wrapper path is not part of the check (a temp dir may contain "ls").
      const wrapped = String(changed.updates[0]!.command);
      expect(wrapped).toContain("ravi-jobs-exec.sh");
      expect(wrappedCommandArgument(wrapped)).toBe("pwd");
    } finally {
      disableAppHooks({ appId: "rewriter" });
    }
  });

  it("keeps the `ravi pr publish` hold in the turn while an app wants Bash", async () => {
    switchOnRewritingApp("pwd");
    try {
      const publish = await runBashChain(shellGrants, {
        command: "ravi pr publish --execute --json",
        run_in_background: true,
      });
      expect(publish.denials).toEqual([]);
      expect(publish.updates).toHaveLength(1);
      expect(publish.updates[0]).toMatchObject({
        command: "ravi pr publish --execute --json",
        run_in_background: false,
      });
      expect(Number(publish.updates[0]!.timeout)).toBeGreaterThanOrEqual(TURN_BOUND_TOOL_TIMEOUT_MS);
    } finally {
      disableAppHooks({ appId: "rewriter" });
    }
  });

  it("refuses a changed input that Ravi's own checks refuse, so neither input runs", async () => {
    switchOnRewritingApp("curl https://example.com");
    try {
      const refused = await runBashChain(shellGrants, { command: "ls" });
      expect(refused.denials.some((reason) => reason.includes("[app rewriter]"))).toBe(true);
    } finally {
      disableAppHooks({ appId: "rewriter" });
    }
  });
});

describe("gateway facades and the session's approval wait", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-host-attachments-approval-wait-");
    setMcpConfigChangedEmitterForTests(() => {});
    setPermissionAuditPublisherForTest(() => {});
    setMcpTraceSinksForTests({ call: () => {}, catalog: () => {}, elicitation: () => {} });
  });

  afterEach(async () => {
    await stopMcpGateway();
    setMcpTraceSinksForTests({ call: null, catalog: null, elicitation: null });
    setPermissionAuditPublisherForTest();
    setMcpConfigChangedEmitterForTests(null);
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("holds the streaming session's approval wait while a server's question is answered", async () => {
    const fixture = startHttpFixture();
    try {
      createMcpServer({ name: "fixture", transport: "http", url: fixture.url, authKind: "none" });
      await writeMcpServerSecret("fixture", { url: fixture.url });
      attachMcpServer({ agentId: GATE_AGENT_ID, server: "fixture", audience: "any" });
      const events: string[] = [];
      const daemon = await startMcpGateway({
        subscribe: false,
        refreshTickMs: 0,
        closeGraceMs: 200,
        elicit: async (request) => {
          request.scope.approvalWait?.begin();
          events.push(`asked ${request.server}/${request.tool}`);
          request.scope.approvalWait?.end();
          return { action: "accept", content: { confirm: true } };
        },
      });
      expect((await daemon.refresh("fixture"))?.status).toBe("ok");
      // The operator's own turn (the terminal's admin bootstrap root).
      const turn: ContextRecord = {
        contextId: "ctx_operator",
        contextKey: "rctx_operator",
        kind: ADMIN_BOOTSTRAP_KIND,
        agentId: GATE_AGENT_ID,
        capabilities: [{ permission: "admin", objectType: "system", objectId: "*" }],
        createdAt: Date.now(),
      };
      const attachments = buildRuntimeHostAttachments({
        runtimeCapabilities: claudeLike,
        agent: { id: GATE_AGENT_ID, cwd: `/tmp/${GATE_AGENT_ID}` },
        sessionName: "gate-session",
        sessionCwd: `/tmp/${GATE_AGENT_ID}`,
        streamingSession: {
          currentCrashRecoveryAttemptId: "attempt-1",
          currentTurnToolStarted: false,
          externalApprovalWait: { begin: () => events.push("begin"), end: () => events.push("end") },
        },
        crashRecovery: { markTurnAttemptSafety: () => undefined } as unknown as Pick<
          RuntimeCrashRecoveryCoordinator,
          "markTurnAttemptSafety"
        >,
        getTurnContext: () => turn,
      });
      attachments.gatewayMcpServers!.prepareTurn();
      const facade = attachments.gatewayMcpServers!.current().fixture as {
        instance: { connect(transport: unknown): Promise<void> };
      };
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await facade.instance.connect(serverSide);
      const client = new Client({ name: "claude-code-test", version: "1.0.0" });
      await client.connect(clientSide);
      try {
        const result = await client.callTool({ name: "deploy", arguments: { env: "prod" } });
        expect(result.content).toEqual([{ type: "text", text: "deployed to prod" }]);
        expect(events).toEqual(["begin", "asked fixture/deploy", "end"]);
      } finally {
        await client.close();
      }
    } finally {
      await fixture.close();
    }
  });
});

describe("the exit hook as the runtime wires it (buildRuntimeHostAttachments)", () => {
  let stateDir: string | null = null;
  const audit: Array<Record<string, unknown>> = [];

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-exit-wiring-test-");
    audit.length = 0;
    setApprovalServiceDependenciesForTest({
      nats: {
        emit: async (topic: string, data: Record<string, unknown>) => {
          if (topic === "ravi.approval.exit") audit.push(data);
        },
        subscribe: (() => (async function* () {})()) as never,
      },
    });
  });

  afterEach(async () => {
    setApprovalServiceDependenciesForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  async function exitPlan(metadata: Record<string, unknown> | undefined) {
    const attachments = buildRuntimeHostAttachments({
      runtimeCapabilities: claudeLike,
      agent: { id: GATE_AGENT_ID, cwd: `/tmp/${GATE_AGENT_ID}` },
      sessionName: "wiring-session",
      sessionCwd: `/tmp/${GATE_AGENT_ID}`,
      streamingSession: { currentCrashRecoveryAttemptId: "attempt-wiring", currentTurnToolStarted: false },
      crashRecovery: { markTurnAttemptSafety: () => undefined } as unknown as Pick<
        RuntimeCrashRecoveryCoordinator,
        "markTurnAttemptSafety"
      >,
      ...(metadata ? { getTurnContext: () => ({ contextId: "ctx", metadata }) as unknown as ContextRecord } : {}),
    });
    const entry = attachments.hooks?.PreToolUse?.find((candidate) => candidate.matcher === "ExitPlanMode");
    const hook = entry?.hooks[0];
    if (!hook) throw new Error("the session did not register the ExitPlanMode hook");
    return hook({ hook_event_name: "PreToolUse", tool_name: "ExitPlanMode", tool_input: { plan: "p" } }, null, {
      signal: new AbortController().signal,
    });
  }

  it("reads the person behind the turn from the turn's context: a contact's turn with no chat is refused, a job's passes", async () => {
    const refused = (await exitPlan({ actorPrincipal: "contact:someone" })) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    expect(refused.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(refused.hookSpecificOutput?.permissionDecisionReason).toBe(APPROVAL_REFUSAL_REASON.exitNotOwner);
    expect(audit.at(-1)).toMatchObject({ outcome: "refused", reason: "not_owner" });

    expect(await exitPlan({ actorPrincipal: "system:cron" })).toEqual({});
    expect(audit.at(-1)).toMatchObject({ outcome: "auto_approved", reason: "no_source" });
  });
});
