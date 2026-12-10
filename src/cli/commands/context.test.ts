import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { isOrdinaryTurnCompletionRevocation } from "../../runtime/context-revocation.js";
import { noopDecorators } from "../../test/noop-decorators.js";

afterAll(() => mock.restore());

const actualRuntimeContextRegistryModule = await import("../../runtime/context-registry.js");
const actualRouterDbModule = await import("../../router/router-db.js");
const { identityDelegationRequiresAdminError } = await import("../../runtime/context-errors.js");
const actualNatsModule = await import("../../nats.js");
const actualCliContextModule = await import("../context.js");
const actualRouterSessionsModule = await import("../../router/sessions.js");
const actualCredentialsStoreModule = await import("../../runtime/credentials-store.js");
type CredentialsFileShape = import("../../runtime/credentials-store.js").CredentialsFile;

let publishedAuditEvents: Array<{ topic: string; data: Record<string, unknown> }> = [];
let resolvedContext:
  | {
      contextId: string;
      contextKey: string;
      kind: string;
      agentId?: string;
      sessionKey?: string;
      sessionName?: string;
      source?: {
        channel: string;
        accountId: string;
        chatId: string;
        threadId?: string;
        instanceId?: string;
        canonicalChatId?: string;
      };
      capabilities: Array<{ permission: string; objectType: string; objectId: string }>;
      metadata?: Record<string, unknown>;
      createdAt: number;
      expiresAt?: number;
      lastUsedAt?: number;
      revokedAt?: number;
    }
  | undefined;
let inlineContext:
  | {
      contextId: string;
      contextKey: string;
      kind: string;
      agentId?: string;
      sessionKey?: string;
      sessionName?: string;
      source?: {
        channel: string;
        accountId: string;
        chatId: string;
        threadId?: string;
        instanceId?: string;
        canonicalChatId?: string;
      };
      capabilities: Array<{ permission: string; objectType: string; objectId: string }>;
      metadata?: Record<string, unknown>;
      createdAt: number;
      expiresAt?: number;
      lastUsedAt?: number;
      revokedAt?: number;
    }
  | undefined;
let authorizeResult:
  | {
      allowed: boolean;
      approved: boolean;
      inherited: boolean;
      reason?: string;
      context: {
        contextId: string;
        agentId?: string;
        capabilities: Array<{ permission: string; objectType: string; objectId: string }>;
      };
    }
  | undefined;
let lastIssuedIdentity: Record<string, unknown> | undefined;
let issuedContext:
  | {
      contextId: string;
      contextKey: string;
      kind: string;
      agentId?: string;
      sessionKey?: string;
      sessionName?: string;
      source?: {
        channel: string;
        accountId: string;
        chatId: string;
        threadId?: string;
        instanceId?: string;
        canonicalChatId?: string;
      };
      capabilities: Array<{ permission: string; objectType: string; objectId: string }>;
      metadata?: Record<string, unknown>;
      createdAt: number;
      expiresAt?: number;
    }
  | undefined;
let listedContexts: Array<{
  contextId: string;
  contextKey: string;
  kind: string;
  agentId?: string;
  sessionKey?: string;
  sessionName?: string;
  source?: {
    channel: string;
    accountId: string;
    chatId: string;
    threadId?: string;
    instanceId?: string;
    canonicalChatId?: string;
  };
  capabilities: Array<{ permission: string; objectType: string; objectId: string }>;
  metadata?: Record<string, unknown>;
  createdAt: number;
  expiresAt?: number;
  lastUsedAt?: number;
  revokedAt?: number;
}> = [];
let fetchedContext:
  | {
      contextId: string;
      contextKey: string;
      kind: string;
      agentId?: string;
      sessionKey?: string;
      sessionName?: string;
      source?: {
        channel: string;
        accountId: string;
        chatId: string;
        threadId?: string;
        instanceId?: string;
        canonicalChatId?: string;
      };
      capabilities: Array<{ permission: string; objectType: string; objectId: string }>;
      metadata?: Record<string, unknown>;
      createdAt: number;
      expiresAt?: number;
      lastUsedAt?: number;
      revokedAt?: number;
    }
  | undefined;
let revokedContext:
  | {
      contextId: string;
      contextKey: string;
      kind: string;
      agentId?: string;
      sessionKey?: string;
      sessionName?: string;
      source?: {
        channel: string;
        accountId: string;
        chatId: string;
        threadId?: string;
        instanceId?: string;
        canonicalChatId?: string;
      };
      capabilities: Array<{ permission: string; objectType: string; objectId: string }>;
      metadata?: Record<string, unknown>;
      createdAt: number;
      expiresAt?: number;
      lastUsedAt?: number;
      revokedAt?: number;
    }
  | undefined;
let resolvedContextOptions: { touch?: boolean; readOnly?: boolean } | undefined;
let revokedCalls: Array<{ contextId: string; options?: unknown }> = [];
let listedAgents: Array<{ id: string; name?: string; cwd: string }> = [];
let listedSessions: Array<{ sessionKey: string }> = [];
let resolvedSession:
  | {
      sessionKey: string;
      name?: string;
      agentId: string;
      agentCwd: string;
      createdAt: number;
      updatedAt: number;
      runtimeProvider?: string;
      runtimeSessionParams?: Record<string, unknown>;
      compactionCount?: number;
      contextTokens?: number;
      totalTokens?: number;
    }
  | undefined;
let registeredSessions: Array<NonNullable<typeof resolvedSession>> = [];
let commandSkillGateDecision:
  | {
      allowed: boolean;
      reason?: string;
      code?: string;
      skill?: string;
      skillVisibility?: unknown;
    }
  | undefined;
let commandSkillGateCalls: Array<Record<string, unknown>> = [];

mock.module("../decorators.js", () => noopDecorators);

mock.module("../context.js", () => ({
  ...actualCliContextModule,
  // Real hasContext checks RAVI_* envs; the contract helpers use it to throw
  // ContractError instead of process.exit, which is what tests need.
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
  getContext: () => (inlineContext ? { context: inlineContext } : undefined),
}));

mock.module("../../runtime/context-registry.js", () => ({
  ...actualRuntimeContextRegistryModule,
  RAVI_CONTEXT_KEY_ENV: "RAVI_CONTEXT_KEY",
  resolveRuntimeContextOrThrow: (_contextKey: string, options?: { touch?: boolean; readOnly?: boolean }) => {
    resolvedContextOptions = options;
    if (!resolvedContext) {
      throw new Error("Context not found");
    }
    return resolvedContext;
  },
  issueRuntimeContext: (input: {
    parent?: { capabilities?: Array<{ permission: string; objectType: string; objectId: string }> };
    identity?: { agentId?: string; sessionKey?: string; sessionName?: string; projectSessionActor?: boolean };
    cliName?: string;
  }) => {
    lastIssuedIdentity = input.identity;
    if (input.identity) {
      const hasAdmin = (input.parent?.capabilities ?? []).some(
        (capability) =>
          capability.permission === "admin" && capability.objectType === "system" && capability.objectId === "*",
      );
      if (!hasAdmin) throw identityDelegationRequiresAdminError();
    }
    const identity = input.identity;
    return (
      issuedContext ?? {
        contextId: "ctx_child_123",
        contextKey: "rctx_child_123",
        kind: "cli-runtime",
        agentId: identity?.agentId ?? resolvedContext?.agentId,
        sessionKey: identity?.sessionKey ?? resolvedContext?.sessionKey,
        sessionName: identity?.sessionName ?? resolvedContext?.sessionName,
        source: identity ? undefined : resolvedContext?.source,
        capabilities: [{ permission: "execute", objectType: "group", objectId: "daemon" }],
        metadata: {
          parentContextId: resolvedContext?.contextId ?? "ctx_123",
          issuedFor: input.cliName ?? "sync-cli",
          ...(identity
            ? {
                identityDelegation: {
                  agentId: identity.agentId,
                  sessionKey: identity.sessionKey ?? null,
                  sessionName: identity.sessionName ?? null,
                },
              }
            : {}),
        },
        createdAt: 3000,
        expiresAt: 4000,
      }
    );
  },
  revokeRuntimeContext: (_contextId: string, _options?: unknown) => {
    revokedCalls.push({ contextId: _contextId, options: _options });
    const matchingContext = listedContexts.find((context) => context.contextId === _contextId);
    const root =
      revokedContext ??
      ({
        ...(fetchedContext ??
          matchingContext ??
          resolvedContext ?? {
            contextId: "ctx_123",
            contextKey: "rctx_123",
            kind: "agent-runtime",
            capabilities: [],
            createdAt: 1000,
          }),
        revokedAt: 5000,
      } as Record<string, unknown>);
    return { context: root, cascaded: [], revokedAt: 5000 };
  },
  getContextLineage: (_contextId: string) => null,
}));

mock.module("../../router/router-db.js", () => ({
  ...actualRouterDbModule,
  dbGetContext: (contextId: string) => {
    if (fetchedContext?.contextId === contextId) return fetchedContext;
    return listedContexts.find((context) => context.contextId === contextId) ?? null;
  },
  dbListContexts: () => listedContexts,
  dbGetAgent: (id: string) => listedAgents.find((agent) => agent.id === id) ?? null,
  dbListAgents: () => listedAgents,
}));

mock.module("../../router/sessions.js", () => ({
  ...actualRouterSessionsModule,
  listSessions: () => listedSessions,
  resolveSession: (nameOrKey: string) =>
    resolvedSession && (resolvedSession.sessionKey === nameOrKey || resolvedSession.name === nameOrKey)
      ? resolvedSession
      : actualRouterSessionsModule.resolveSession(nameOrKey),

  getSession: (sessionKey: string) =>
    [resolvedSession, ...registeredSessions].find((session) => session?.sessionKey === sessionKey) ?? null,
  getSessionByName: (name: string) =>
    [resolvedSession, ...registeredSessions].find((session) => session?.name === name) ?? null,
}));

mock.module("../../approval/service.js", () => ({
  authorizeRuntimeContext: async () =>
    authorizeResult ?? {
      allowed: true,
      approved: true,
      inherited: false,
      context: {
        contextId: resolvedContext?.contextId ?? "ctx_123",
        agentId: resolvedContext?.agentId,
        capabilities: [
          ...(resolvedContext?.capabilities ?? []),
          { permission: "execute", objectType: "group", objectId: "daemon" },
        ],
      },
    },
}));

mock.module("../../runtime/skill-gate.js", () => ({
  evaluateRuntimeCommandSkillGate: (input: Record<string, unknown>) => {
    commandSkillGateCalls.push(input);
    return commandSkillGateDecision ?? { allowed: true };
  },
}));

mock.module("../../nats.js", () => ({
  ...actualNatsModule,
  publish: async (topic: string, data: Record<string, unknown>) => {
    publishedAuditEvents.push({ topic, data });
  },
}));

let credentialsFileMock: CredentialsFileShape | null = null;
let writtenCredentialsFiles: Array<{ file: CredentialsFileShape; path: string }> = [];

mock.module("../../runtime/credentials-store.js", () => ({
  ...actualCredentialsStoreModule,
  getCredentialsPath: () => "/tmp/ravi-test-credentials.json",
  readCredentialsFile: () => credentialsFileMock,
  writeCredentialsFile: (file: CredentialsFileShape, path: string) => {
    writtenCredentialsFiles.push({ file, path });
  },
}));

const { ContextCommands, ContextCredentialsCommands } = await import("./context.js");
const { ContractError } = await import("../agent-contract.js");
const { IDENTITY_DELEGATION_REQUIRES_ADMIN, IDENTITY_DELEGATION_REQUIRES_ADMIN_ACTION } = await import(
  "../../runtime/context-errors.js"
);
const { setPermissionAuditPublisherForTest } = await import("../../permissions/denials.js");

async function callCodexBashHook(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return await (new ContextCommands() as any).handleCodexBashHook(payload);
}

describe("ContextCommands", () => {
  const originalKey = process.env.RAVI_CONTEXT_KEY;
  const originalAuditSuppression = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;

  beforeEach(() => {
    process.env.RAVI_CONTEXT_KEY = "rctx_test_123";
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    setPermissionAuditPublisherForTest(async (topic, data) => {
      publishedAuditEvents.push({ topic, data });
    });
    inlineContext = undefined;
    authorizeResult = undefined;
    issuedContext = undefined;
    lastIssuedIdentity = undefined;
    registeredSessions = [];
    resolvedContext = {
      contextId: "ctx_123",
      contextKey: "rctx_parent_123",
      kind: "agent-runtime",
      agentId: "dev",
      sessionKey: "agent:dev:main",
      sessionName: "dev-main",
      source: { channel: "whatsapp", accountId: "main", chatId: "5511999999999" },
      capabilities: [{ permission: "execute", objectType: "group", objectId: "context" }],
      metadata: { runtimeProvider: "codex" },
      createdAt: 1000,
      expiresAt: 2000,
      lastUsedAt: 1500,
    };
    fetchedContext = resolvedContext;
    listedContexts = [resolvedContext];
    revokedContext = undefined;
    resolvedContextOptions = undefined;
    revokedCalls = [];
    listedAgents = [];
    listedSessions = [{ sessionKey: "agent:dev:main" }];
    resolvedSession = undefined;
    publishedAuditEvents = [];
    commandSkillGateDecision = undefined;
    commandSkillGateCalls = [];
  });

  afterEach(() => {
    setPermissionAuditPublisherForTest();
    if (originalAuditSuppression === undefined) {
      delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    } else {
      process.env.RAVI_SUPPRESS_AUDIT_EVENTS = originalAuditSuppression;
    }
    if (originalKey === undefined) {
      delete process.env.RAVI_CONTEXT_KEY;
    } else {
      process.env.RAVI_CONTEXT_KEY = originalKey;
    }
    resolvedContext = undefined;
    inlineContext = undefined;
    authorizeResult = undefined;
    issuedContext = undefined;
    fetchedContext = undefined;
    listedContexts = [];
    revokedContext = undefined;
    resolvedContextOptions = undefined;
    revokedCalls = [];
    listedAgents = [];
    listedSessions = [];
    resolvedSession = undefined;
    publishedAuditEvents = [];
    commandSkillGateDecision = undefined;
    commandSkillGateCalls = [];
  });

  it("lists contexts with visible lineage and no context key in --json mode", () => {
    listedContexts = [
      resolvedContext!,
      {
        contextId: "ctx_child_123",
        contextKey: "rctx_child_123",
        kind: "cli-runtime",
        agentId: "dev",
        sessionKey: "agent:dev:main",
        sessionName: "dev-main",
        capabilities: [{ permission: "execute", objectType: "group", objectId: "daemon" }],
        metadata: {
          parentContextId: "ctx_123",
          parentContextKind: "agent-runtime",
          issuedFor: "sync-cli",
          issuedAt: 3000,
          issuanceMode: "explicit",
        },
        createdAt: 3000,
      },
    ];

    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.list(undefined, undefined, undefined, false, true);
    } finally {
      console.log = originalLog;
    }

    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload.count).toBe(2);
    expect(payload.contexts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contextId: "ctx_child_123",
          parentContextId: "ctx_123",
          issuedFor: "sync-cli",
          issuanceMode: "explicit",
          status: "active",
        }),
      ]),
    );
    expect(JSON.stringify(payload)).not.toContain("rctx_child_123");
  });

  it("lists contexts in a human-readable summary by default", () => {
    listedContexts = [
      resolvedContext!,
      {
        contextId: "ctx_child_123",
        contextKey: "rctx_child_123",
        kind: "cli-runtime",
        agentId: "dev",
        sessionKey: "agent:dev:main",
        sessionName: "dev-main",
        capabilities: [{ permission: "execute", objectType: "group", objectId: "daemon" }],
        metadata: {
          parentContextId: "ctx_123",
          issuanceMode: "explicit",
          issuedFor: "sync-cli",
        },
        createdAt: 3000,
      },
    ];

    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.list(undefined, undefined, undefined, false, false);
    } finally {
      console.log = originalLog;
    }

    const output = lines.join("\n");
    expect(output).toContain("Contexts (2)");
    expect(output).toContain("- ctx_child_123 :: active :: cli-runtime :: caps=1");
    expect(output).toContain("lineage=parent=ctx_123 issuedFor=sync-cli mode=explicit");
    expect(output).not.toContain("rctx_child_123");
  });

  it("dry-runs stale agent-runtime cleanup without exposing context keys", () => {
    listedSessions = [{ sessionKey: "agent:dev:main" }];
    listedContexts = [
      {
        contextId: "ctx_old",
        contextKey: "rctx_old",
        kind: "agent-runtime",
        agentId: "dev",
        sessionKey: "agent:dev:main",
        sessionName: "dev-main",
        capabilities: [],
        createdAt: 1000,
        lastUsedAt: Date.now() - 3_600_001,
      },
      {
        contextId: "ctx_fresh",
        contextKey: "rctx_fresh",
        kind: "agent-runtime",
        agentId: "dev",
        sessionKey: "agent:dev:main",
        sessionName: "dev-main",
        capabilities: [],
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      },
      {
        contextId: "ctx_cli",
        contextKey: "rctx_cli",
        kind: "cli-runtime",
        agentId: "dev",
        sessionKey: "agent:dev:main",
        sessionName: "dev-main",
        capabilities: [],
        createdAt: 1000,
        lastUsedAt: 1000,
      },
    ];

    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.cleanupAgentRuntime("1h", undefined, undefined, undefined, false, true);
    } finally {
      console.log = originalLog;
    }

    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload).toMatchObject({
      dryRun: true,
      candidatesCount: 1,
      revokedCount: 0,
    });
    expect(payload.candidates[0]).toMatchObject({
      context: { contextId: "ctx_old", kind: "agent-runtime" },
      sessionExists: true,
    });
    expect(JSON.stringify(payload)).not.toContain("rctx_old");
    expect(revokedCalls).toEqual([]);
  });

  it("revokes stale agent-runtime cleanup candidates only when --revoke is set", () => {
    listedSessions = [];
    listedContexts = [
      {
        contextId: "ctx_old",
        contextKey: "rctx_old",
        kind: "agent-runtime",
        agentId: "dev",
        sessionKey: "agent:dev:old",
        sessionName: "dev-old",
        capabilities: [],
        createdAt: 1000,
        lastUsedAt: Date.now() - 3_600_001,
      },
      {
        contextId: "ctx_other_agent",
        contextKey: "rctx_other_agent",
        kind: "agent-runtime",
        agentId: "main",
        sessionKey: "agent:main:old",
        sessionName: "main-old",
        capabilities: [],
        createdAt: 1000,
        lastUsedAt: Date.now() - 3_600_001,
      },
    ];

    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.cleanupAgentRuntime("1h", "dev", undefined, "test_cleanup", true, true);
    } finally {
      console.log = originalLog;
    }

    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload).toMatchObject({
      dryRun: false,
      reason: "test_cleanup",
      candidatesCount: 1,
      revokedCount: 1,
    });
    expect(revokedCalls).toEqual([{ contextId: "ctx_old", options: { reason: "test_cleanup" } }]);
  });

  it("shows context info with lineage, source and capabilities in --json mode", () => {
    fetchedContext = {
      contextId: "ctx_child_123",
      contextKey: "rctx_child_123",
      kind: "cli-runtime",
      agentId: "dev",
      sessionKey: "agent:dev:main",
      sessionName: "dev-main",
      source: { channel: "whatsapp", accountId: "main", chatId: "5511999999999" },
      capabilities: [{ permission: "execute", objectType: "group", objectId: "daemon" }],
      metadata: {
        parentContextId: "ctx_123",
        parentContextKind: "agent-runtime",
        issuedFor: "sync-cli",
        issuedAt: 3000,
        issuanceMode: "explicit",
      },
      createdAt: 3000,
    };

    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.info("ctx_child_123", true);
    } finally {
      console.log = originalLog;
    }

    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload).toMatchObject({
      contextId: "ctx_child_123",
      kind: "cli-runtime",
      status: "active",
      capabilitiesCount: 1,
      source: { channel: "whatsapp", accountId: "main", chatId: "5511999999999" },
      lineage: {
        parentContextId: "ctx_123",
        issuedFor: "sync-cli",
        issuanceMode: "explicit",
      },
    });
    expect(payload.capabilities).toEqual([{ permission: "execute", objectType: "group", objectId: "daemon" }]);
    expect(JSON.stringify(payload)).not.toContain("rctx_child_123");
  });

  it("prints whoami as JSON from the resolved runtime context", () => {
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.whoami(true);
    } finally {
      console.log = originalLog;
    }

    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload).toMatchObject({
      contextId: "ctx_123",
      kind: "agent-runtime",
      agentId: "dev",
      sessionKey: "agent:dev:main",
      sessionName: "dev-main",
      capabilitiesCount: 1,
    });
  });

  it("prints a human-readable current context by default", () => {
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.whoami();
    } finally {
      console.log = originalLog;
    }

    const output = lines.join("\n");
    expect(output).toContain("Current Context: ctx_123");
    expect(output).toContain("Capabilities (1)");
    expect(output).toContain("execute:group:context");
  });

  it("prints capabilities as JSON from the resolved runtime context", () => {
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.capabilities(true);
    } finally {
      console.log = originalLog;
    }

    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload.capabilities).toEqual([{ permission: "execute", objectType: "group", objectId: "context" }]);
  });

  it("checks permissions against the current runtime context capabilities", () => {
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.check("execute", "group", "context", true);
    } finally {
      console.log = originalLog;
    }

    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload).toMatchObject({
      permission: "execute",
      objectType: "group",
      objectId: "context",
      allowed: true,
      capabilitiesCount: 1,
    });
  });

  it("authorizes a new capability and prints the updated context state", async () => {
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      await command.authorize("execute", "group", "daemon", true);
    } finally {
      console.log = originalLog;
    }

    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload).toMatchObject({
      permission: "execute",
      objectType: "group",
      objectId: "daemon",
      allowed: true,
      approved: true,
      inherited: false,
      capabilitiesCount: 2,
    });
  });

  it("issues a least-privilege child context for an external CLI in --json mode", () => {
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.issue("sync-cli", "execute:group:daemon,access:session:agent:dev:main", "2h", false, true);
    } finally {
      console.log = originalLog;
    }

    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload).toMatchObject({
      contextId: "ctx_child_123",
      contextKey: "rctx_child_123",
      kind: "cli-runtime",
      cliName: "sync-cli",
      parentContextId: "ctx_123",
      capabilitiesCount: 1,
    });
    expect(payload.env).toEqual({ RAVI_CONTEXT_KEY: "rctx_child_123" });
  });

  it("prints the child context export instructions by default", () => {
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.issue("sync-cli", "execute:group:daemon,access:session:agent:dev:main", "2h", false);
    } finally {
      console.log = originalLog;
    }

    const output = lines.join("\n");
    expect(output).toContain("Issued Context: ctx_child_123");
    expect(output).toContain("Capabilities (1)");
    expect(output).toContain("RAVI_CONTEXT_KEY=rctx_child_123");
  });

  it("returns PERMISSION_DENIED with admin:system:* when a non-admin parent delegates identity", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };
    let caught: unknown;
    try {
      command.issue("hub-client-issuer", "access:session:main", undefined, false, true, "main");
    } catch (error) {
      caught = error;
    } finally {
      console.log = originalLog;
    }

    expect(caught).toBeInstanceOf(ContractError);
    expect(caught).toMatchObject({
      code: "PERMISSION_DENIED",
      exitCode: 1,
      message: IDENTITY_DELEGATION_REQUIRES_ADMIN,
    });
    const envelope = (caught as InstanceType<typeof ContractError>).envelope();
    expect(envelope.error.suggestedAction).toBe(IDENTITY_DELEGATION_REQUIRES_ADMIN_ACTION);
    expect(envelope.error.requiredCapability).toBe("admin:system:*");
    expect(JSON.stringify(envelope)).not.toMatch(/rctx_[A-Za-z0-9]{8,}/);
    const printed = JSON.parse(lines[0] ?? "{}");
    expect(printed).toMatchObject({
      success: false,
      op: "context issue",
      error: {
        code: "PERMISSION_DENIED",
        message: IDENTITY_DELEGATION_REQUIRES_ADMIN,
        suggestedAction: IDENTITY_DELEGATION_REQUIRES_ADMIN_ACTION,
        requiredCapability: "admin:system:*",
      },
    });
  });

  it("returns USAGE_ERROR when --as-session-* flags are not paired", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };
    let caught: unknown;
    try {
      command.issue("hub-client-issuer", undefined, undefined, false, true, "main", "agent:main:main");
    } catch (error) {
      caught = error;
    } finally {
      console.log = originalLog;
    }

    expect(caught).toBeInstanceOf(ContractError);
    expect(caught).toMatchObject({
      code: "USAGE_ERROR",
      exitCode: 2,
      message: "--as-session-key and --as-session-name must be provided together",
    });
    const envelope = (caught as InstanceType<typeof ContractError>).envelope();
    expect(envelope.error.suggestedAction).toContain("both session binding flags");
    const printed = JSON.parse(lines[0] ?? "{}");
    expect(printed.error.code).toBe("USAGE_ERROR");
    expect(printed.error.message).toContain("must be provided together");
  });

  it("returns USAGE_ERROR when the delegated session does not belong to --as-agent", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    const command = new ContextCommands();
    const originalLog = console.log;
    console.log = () => {};
    let caught: unknown;
    try {
      command.issue("hub-client-issuer", undefined, undefined, false, true, "main", "agent:other:main", "other-main");
    } catch (error) {
      caught = error;
    } finally {
      console.log = originalLog;
    }

    expect(caught).toBeInstanceOf(ContractError);
    expect(caught).toMatchObject({
      code: "USAGE_ERROR",
      exitCode: 2,
      message: "Delegated session key must belong to agent main",
    });
    expect((caught as InstanceType<typeof ContractError>).details.suggestedAction).toContain("agent:main:");
  });

  function issueDelegated(sessionKey: string, sessionName: string, withSessionActor = false) {
    const command = new ContextCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      return {
        payload: command.issue(
          "bridge",
          undefined,
          undefined,
          false,
          true,
          "main",
          sessionKey,
          sessionName,
          withSessionActor,
        ) as unknown as Record<string, unknown>,
        caught: undefined as unknown,
      };
    } catch (error) {
      return { payload: undefined, caught: error };
    } finally {
      console.log = originalLog;
    }
  }

  function grantAdminParent() {
    resolvedContext = {
      ...resolvedContext!,
      capabilities: [{ permission: "admin", objectType: "system", objectId: "*" }],
    };
  }

  it("accepts a registered named session whose bare key is owned by --as-agent", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    grantAdminParent();
    resolvedSession = {
      sessionKey: "workspace-pages",
      name: "workspace-pages",
      agentId: "main",
      agentCwd: "/tmp/ravi-main",
      createdAt: 1000,
      updatedAt: 2000,
    };

    const { payload, caught } = issueDelegated("workspace-pages", "workspace-pages", true);

    expect(caught).toBeUndefined();
    expect(payload).toMatchObject({ agentId: "main", sessionKey: "workspace-pages", sessionName: "workspace-pages" });
    expect(lastIssuedIdentity).toEqual({
      agentId: "main",
      sessionKey: "workspace-pages",
      sessionName: "workspace-pages",
      projectSessionActor: true,
    });
  });

  it("rejects a registered bare key owned by another agent", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    grantAdminParent();
    resolvedSession = {
      sessionKey: "workspace-pages",
      name: "workspace-pages",
      agentId: "other",
      agentCwd: "/tmp/ravi-other",
      createdAt: 1000,
      updatedAt: 2000,
    };

    const { caught } = issueDelegated("workspace-pages", "workspace-pages", true);

    expect(caught).toMatchObject({ code: "USAGE_ERROR", message: "Delegated session does not belong to agent main" });
  });

  it("rejects an unregistered bare key", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    grantAdminParent();

    const { caught } = issueDelegated("not-registered-anywhere", "not-registered-anywhere");

    expect(caught).toMatchObject({ code: "USAGE_ERROR", message: "Delegated session key must belong to agent main" });
  });

  it("rejects a session name that names a different registered session than the key", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    grantAdminParent();
    resolvedSession = {
      sessionKey: "workspace-pages",
      name: "workspace-pages",
      agentId: "main",
      agentCwd: "/tmp/ravi-main",
      createdAt: 1000,
      updatedAt: 2000,
    };
    registeredSessions = [{ ...resolvedSession, sessionKey: "agent:main:main", name: "main" }];

    const { caught } = issueDelegated("workspace-pages", "main", true);

    expect(caught).toMatchObject({
      code: "USAGE_ERROR",
      message: "--as-session-name main does not name the session of --as-session-key",
    });
  });

  it("rejects an unregistered key paired with the name of a registered session", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    grantAdminParent();
    resolvedSession = {
      sessionKey: "workspace-pages",
      name: "workspace-pages",
      agentId: "main",
      agentCwd: "/tmp/ravi-main",
      createdAt: 1000,
      updatedAt: 2000,
    };

    const { caught } = issueDelegated("agent:main:new-session", "workspace-pages", true);

    expect(caught).toMatchObject({
      code: "USAGE_ERROR",
      message: "--as-session-name workspace-pages does not name the session of --as-session-key",
    });
  });

  it("rejects a registered key paired with a name the session does not carry", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    grantAdminParent();
    resolvedSession = {
      sessionKey: "workspace-pages",
      name: "workspace-pages",
      agentId: "main",
      agentCwd: "/tmp/ravi-main",
      createdAt: 1000,
      updatedAt: 2000,
    };

    const { caught } = issueDelegated("workspace-pages", "unregistered-name", true);

    expect(caught).toMatchObject({
      code: "USAGE_ERROR",
      message: "--as-session-name unregistered-name does not name the session of --as-session-key",
    });
  });

  it("issues a delegated child context when the parent has admin:system:*", async () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    resolvedSession = {
      sessionKey: "agent:main:main",
      name: "main",
      agentId: "main",
      agentCwd: "/tmp/ravi-main",
      createdAt: 1000,
      updatedAt: 2000,
    };
    resolvedContext = {
      ...resolvedContext!,
      capabilities: [
        { permission: "admin", objectType: "system", objectId: "*" },
        { permission: "access", objectType: "session", objectId: "main" },
      ],
    };
    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    let payload: Record<string, unknown>;
    try {
      payload = command.issue(
        "hub-client-issuer",
        "access:session:main",
        undefined,
        false,
        true,
        "main",
        "agent:main:main",
        "main",
      ) as unknown as Record<string, unknown>;
    } finally {
      console.log = originalLog;
    }

    expect(payload).toMatchObject({
      contextId: "ctx_child_123",
      kind: "cli-runtime",
      cliName: "hub-client-issuer",
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionName: "main",
      parentContextId: "ctx_123",
    });
    expect(payload.contextKey).toBe("rctx_child_123");
    expect(payload.env).toEqual({ RAVI_CONTEXT_KEY: "rctx_child_123" });
    const printed = JSON.parse(lines[0] ?? "{}");
    expect(printed.agentId).toBe("main");
    expect(printed.sessionKey).toBe("agent:main:main");
    expect(printed.warnings).toEqual([expect.stringContaining("--with-session-actor")]);
    const { contextIssueReturnSchema } = await import("./operational-return-schemas.js");
    expect(contextIssueReturnSchema.safeParse(printed).success).toBe(true);
  });

  it("returns USAGE_ERROR when --with-session-actor has no delegated session", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    const command = new ContextCommands();
    const originalLog = console.log;
    console.log = () => {};
    let caught: unknown;
    try {
      command.issue("nba", undefined, undefined, false, true, "main", undefined, undefined, true);
    } catch (error) {
      caught = error;
    } finally {
      console.log = originalLog;
    }

    expect(caught).toBeInstanceOf(ContractError);
    expect(caught).toMatchObject({
      code: "USAGE_ERROR",
      exitCode: 2,
      message: "--with-session-actor requires a delegated session binding",
    });
    expect(lastIssuedIdentity).toBeUndefined();
  });

  it("forwards --with-session-actor as an explicit session actor projection request", () => {
    listedAgents = [{ id: "main", cwd: "/tmp/ravi-main" }];
    resolvedSession = {
      sessionKey: "agent:main:main",
      name: "main",
      agentId: "main",
      agentCwd: "/tmp/ravi-main",
      createdAt: 1000,
      updatedAt: 2000,
    };
    resolvedContext = {
      ...resolvedContext!,
      capabilities: [{ permission: "admin", objectType: "system", objectId: "*" }],
    };
    const command = new ContextCommands();
    const originalLog = console.log;
    console.log = () => {};
    let payload: Record<string, unknown>;
    try {
      payload = command.issue(
        "nba",
        undefined,
        undefined,
        false,
        true,
        "main",
        "agent:main:main",
        "main",
        true,
      ) as unknown as Record<string, unknown>;
    } finally {
      console.log = originalLog;
    }

    expect(payload.warnings).toBeUndefined();

    expect(lastIssuedIdentity).toEqual({
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionName: "main",
      projectSessionActor: true,
    });
  });

  it("revokes a context and prints the updated state in --json mode", () => {
    revokedContext = {
      ...(fetchedContext ?? resolvedContext!),
      revokedAt: 5000,
    };

    const command = new ContextCommands();
    const lines: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };
    console.error = (value?: unknown) => {
      errors.push(String(value));
    };

    try {
      command.revoke("ctx_123", true, undefined, true);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }

    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload).toMatchObject({
      context: {
        contextId: "ctx_123",
        status: "revoked",
        revokedAt: 5000,
      },
      cascaded: [],
      revokedAt: 5000,
    });
    expect(revokedCalls.at(-1)).toEqual({
      contextId: "ctx_123",
      options: { cascade: false, reason: "context_revoked" },
    });
    const warning = errors.join("\n");
    expect(warning).toContain("--no-cascade does not cascade the revoke through this context's lineage");
    // The warning says what the option does, not that nothing issued under the context is revoked: projections are.
    expect(warning).not.toContain("does not revoke the contexts issued under this one");
    // Nor may it promise that every child stays live: projections and bridge keys do not.
    expect(warning).toContain("Ordinary child rctx_* keys may keep auth");
    expect(warning).toContain("Actor projections of this turn are still revoked");
    expect(warning).toContain("bridge keys still depend on their authorization");
    expect(warning).not.toContain("will keep auth");
  });

  it("fails on malformed capability specs", () => {
    const command = new ContextCommands();
    expect(() => command.issue("sync-cli", "execute:group", undefined, false)).toThrow(
      'Invalid capability format: "execute:group"',
    );
  });

  it("fails when the context key env var is missing", () => {
    delete process.env.RAVI_CONTEXT_KEY;
    const command = new ContextCommands();
    expect(() => command.whoami()).toThrow("Missing RAVI_CONTEXT_KEY");
  });

  it("uses the in-process tool context when available", () => {
    inlineContext = {
      contextId: "ctx_inline",
      contextKey: "rctx_inline",
      kind: "agent-runtime",
      agentId: "dev",
      sessionKey: "agent:dev:inline",
      sessionName: "dev-inline",
      capabilities: [{ permission: "execute", objectType: "group", objectId: "context" }],
      metadata: { origin: "tool-context" },
      createdAt: 2000,
    };
    delete process.env.RAVI_CONTEXT_KEY;

    const command = new ContextCommands();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      lines.push(String(value));
    };

    try {
      command.whoami(true);
    } finally {
      console.log = originalLog;
    }

    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload).toMatchObject({
      contextId: "ctx_inline",
      sessionKey: "agent:dev:inline",
      sessionName: "dev-inline",
      capabilitiesCount: 1,
    });
  });

  describe("codex-bash-hook", () => {
    beforeEach(() => {
      resolvedContext = {
        contextId: "ctx_codex",
        contextKey: "rctx_codex",
        kind: "agent-runtime",
        agentId: "codex",
        sessionKey: "agent:codex:main",
        sessionName: "codex-main",
        capabilities: [{ permission: "execute", objectType: "group", objectId: "context" }],
        metadata: { runtimeProvider: "codex" },
        createdAt: 1000,
      };
      fetchedContext = resolvedContext;
      listedContexts = [resolvedContext];
    });

    it("resolves context without rewriting the shell command from the Bash hook path", async () => {
      const result = await callCodexBashHook({
        tool_input: {
          command: "ravi context whoami",
        },
      });

      expect(result).toEqual({});
      expect(resolvedContextOptions).toEqual({ touch: false, readOnly: true });
    });

    it("runs runtime skill gates with the transported Codex hook payload", async () => {
      commandSkillGateDecision = {
        allowed: false,
        code: "RAVI_SKILL_REQUIRED",
        skill: "ravi-system-skill-gates",
        reason: "RAVI_SKILL_REQUIRED: Bash requires skill ravi-system-skill-gates.",
      };

      const result = await new ContextCommands().codexBashHook(
        false,
        JSON.stringify({ tool_input: { command: "ravi skill-gates list" } }),
      );

      expect(result).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "RAVI_SKILL_REQUIRED: Bash requires skill ravi-system-skill-gates.",
        },
      });
      expect(commandSkillGateCalls).toEqual([
        expect.objectContaining({
          commandLine: "ravi skill-gates list",
          context: resolvedContext,
          toolName: "Bash",
        }),
      ]);
    });

    it("skips runtime skill gates for raw CLI contexts without a bound session", async () => {
      resolvedContext = {
        ...resolvedContext!,
        sessionKey: undefined,
        sessionName: undefined,
      };
      commandSkillGateDecision = {
        allowed: false,
        code: "RAVI_SKILL_GATE_CONFIG_ERROR",
        skill: "ravi-system-sessions",
        reason:
          "RAVI_SKILL_GATE_CONFIG_ERROR: Bash requires skill ravi-system-sessions, but no runtime session is bound to this context.",
      };

      const result = await callCodexBashHook({
        tool_input: {
          command: "ravi sessions list",
        },
      });

      expect(result).toEqual({});
      expect(commandSkillGateCalls).toEqual([]);
    });

    it("publishes executable deny audit events for non-bootstrap executables", async () => {
      const result = await callCodexBashHook({
        tool_input: {
          command: "python3 -V",
        },
      });

      expect(result).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Permission denied: agent:codex cannot execute: python3",
        },
      });
      expect(publishedAuditEvents).toEqual([
        {
          topic: "ravi.audit.denied",
          data: expect.objectContaining({
            type: "executable",
            agentId: "codex",
            denied: "python3",
            reason: "[REDACTED:content length=54]",
            dedupeKey: "audit.denied:executable:codex:python3:[REDACTED:content length=54]",
            detail: { commandChars: 10 },
            context: expect.objectContaining({
              contextId: "ctx_codex",
              kind: "agent-runtime",
              agentId: "codex",
              sessionKey: "agent:codex:main",
              sessionName: "codex-main",
              capabilitiesCount: 1,
            }),
          }),
        },
      ]);
      expect(JSON.stringify(publishedAuditEvents[0].data)).not.toContain("rctx_codex");
      expect(JSON.stringify(publishedAuditEvents[0].data)).not.toContain("python3 -V");
    });

    it("publishes env spoofing audit events", async () => {
      const result = await callCodexBashHook({
        tool_input: {
          command: "RAVI_AGENT_ID=main ravi sessions list",
        },
      });

      expect(result).toMatchObject({
        hookSpecificOutput: {
          permissionDecision: "deny",
          permissionDecisionReason: "Cannot override RAVI environment variables",
        },
      });
      expect(publishedAuditEvents).toEqual([
        {
          topic: "ravi.audit.denied",
          data: expect.objectContaining({
            type: "env_spoofing",
            agentId: "codex",
            denied: "RAVI_* override",
            reason: "[REDACTED:content length=42]",
            dedupeKey: "audit.denied:env_spoofing:codex:RAVI_* override:[REDACTED:content length=42]",
            detail: { commandChars: 37 },
            context: expect.objectContaining({
              contextId: "ctx_codex",
              kind: "agent-runtime",
              agentId: "codex",
              sessionKey: "agent:codex:main",
              sessionName: "codex-main",
              capabilitiesCount: 1,
            }),
          }),
        },
      ]);
      expect(JSON.stringify(publishedAuditEvents[0].data)).not.toContain("RAVI_AGENT_ID=main");
    });

    it("publishes session scope audit events", async () => {
      const result = await callCodexBashHook({
        tool_input: {
          command: "ravi sessions send main 'hello'",
        },
      });

      expect(result).toMatchObject({
        hookSpecificOutput: {
          permissionDecision: "deny",
          permissionDecisionReason: "Permission denied: agent:codex cannot access session:main",
        },
      });
      expect(publishedAuditEvents).toEqual([
        {
          topic: "ravi.audit.denied",
          data: expect.objectContaining({
            type: "session_scope",
            agentId: "codex",
            denied: "main",
            reason: "[REDACTED:content length=57]",
            dedupeKey: "audit.denied:session_scope:codex:main:[REDACTED:content length=57]",
            detail: { commandChars: 31 },
            context: expect.objectContaining({
              contextId: "ctx_codex",
              kind: "agent-runtime",
              agentId: "codex",
              sessionKey: "agent:codex:main",
              sessionName: "codex-main",
              capabilitiesCount: 1,
            }),
          }),
        },
      ]);
      expect(JSON.stringify(publishedAuditEvents[0].data)).not.toContain("'hello'");
    });
  });

  describe("return schema conformance", () => {
    it("codex-bash-hook allow payload conforms to contextCodexBashHookReturnSchema", async () => {
      const { contextCodexBashHookReturnSchema } = await import("./operational-return-schemas.js");
      const result = await callCodexBashHook({ tool_input: { command: "ravi context whoami" } });
      const parsed = contextCodexBashHookReturnSchema.safeParse(result);
      expect(parsed.success).toBe(true);
    });

    it("codex-bash-hook deny payload conforms to contextCodexBashHookReturnSchema", async () => {
      const { contextCodexBashHookReturnSchema } = await import("./operational-return-schemas.js");
      const result = await callCodexBashHook({ tool_input: { command: "node -v" } });
      const parsed = contextCodexBashHookReturnSchema.safeParse(result);
      expect(parsed.success).toBe(true);
    });

    it("list payload conforms to contextListReturnSchema", async () => {
      const { contextListReturnSchema } = await import("./operational-return-schemas.js");
      listedContexts = [resolvedContext!];
      const command = new ContextCommands();
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (value?: unknown) => {
        lines.push(String(value));
      };
      try {
        command.list(undefined, undefined, undefined, false, true);
      } finally {
        console.log = originalLog;
      }
      const payload = JSON.parse(lines[0] ?? "{}");
      const parsed = contextListReturnSchema.safeParse(payload);
      expect(parsed.success).toBe(true);
    });

    it("info payload conforms to contextInfoReturnSchema", async () => {
      const { contextInfoReturnSchema } = await import("./operational-return-schemas.js");
      const command = new ContextCommands();
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (value?: unknown) => {
        lines.push(String(value));
      };
      try {
        command.info("ctx_123", true);
      } finally {
        console.log = originalLog;
      }
      const payload = JSON.parse(lines[0] ?? "{}");
      const parsed = contextInfoReturnSchema.safeParse(payload);
      expect(parsed.success).toBe(true);
    });

    it("whoami --json accepts a WhatsApp DM source with instanceId and canonicalChatId", async () => {
      const { contextWhoamiReturnSchema } = await import("./operational-return-schemas.js");
      resolvedContext = {
        ...resolvedContext!,
        source: {
          channel: "whatsapp",
          accountId: "main",
          chatId: "5511999999999",
          instanceId: "whatsapp-baileys-main",
          canonicalChatId: "chat_whatsapp_5511999999999",
        },
      };
      const command = new ContextCommands();
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (value?: unknown) => {
        lines.push(String(value));
      };
      try {
        command.whoami(true);
      } finally {
        console.log = originalLog;
      }
      const payload = JSON.parse(lines[0] ?? "{}");
      const parsed = contextWhoamiReturnSchema.safeParse(payload);
      expect(parsed.success).toBe(true);
      if (!parsed.success) {
        throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n"));
      }
      expect(parsed.data.source).toEqual({
        channel: "whatsapp",
        accountId: "main",
        chatId: "5511999999999",
        instanceId: "whatsapp-baileys-main",
        canonicalChatId: "chat_whatsapp_5511999999999",
      });
    });

    it("issue payload conforms to contextIssueReturnSchema", async () => {
      const { contextIssueReturnSchema } = await import("./operational-return-schemas.js");
      const command = new ContextCommands();
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (value?: unknown) => {
        lines.push(String(value));
      };
      try {
        command.issue("sync-cli", "execute:group:daemon", "2h", false, true);
      } finally {
        console.log = originalLog;
      }
      const payload = JSON.parse(lines[0] ?? "{}");
      const parsed = contextIssueReturnSchema.safeParse(payload);
      expect(parsed.success).toBe(true);
    });

    it("visibility --json accepts runtime skill evidence fields", async () => {
      const { contextVisibilityReturnSchema } = await import("./operational-return-schemas.js");
      const { markLoadedFromRaviSkillToolCall, markLoadedFromSkillGate, buildSkillVisibilitySnapshot } = await import(
        "../../runtime/skill-visibility.js"
      );

      const catalog = buildSkillVisibilitySnapshot(
        [
          {
            id: "pages",
            provider: "claude",
            state: "advertised",
            confidence: "declared",
            source: "plugin:ravi-system/pages",
            lastSeenAt: 1,
          },
        ],
        1,
      );
      const afterGate = markLoadedFromSkillGate(catalog, {
        provider: "claude",
        skill: "pages",
        source: "catalog:ravi-system/pages",
        path: "/plugins/ravi-system/skills/pages/SKILL.md",
        toolName: "Bash",
        now: 2,
      });
      const afterShow = markLoadedFromRaviSkillToolCall(afterGate, {
        provider: "claude",
        toolName: "exec_command",
        toolInput: { command: "ravi skills show pages --json" },
        output: { skill: { name: "pages", pluginName: "ravi-system" } },
        metadata: { turn: { id: "turn_vis_1" }, item: { id: "item_vis_1" } },
        now: 3,
      });
      const persisted = {
        ...afterShow,
        skills: afterShow.skills.map((skill) => ({
          ...skill,
          evidence: [
            ...(skill.evidence ?? []),
            {
              kind: "provider-event" as const,
              observedAt: 4,
              eventType: "skill.visibility.loaded",
              eventId: "evt_vis_1",
              turnId: "turn_vis_1",
              path: "/plugins/ravi-system/skills/pages/SKILL.md",
              detail: "provider loaded confirmation",
            },
          ],
        })),
      };

      resolvedSession = {
        sessionKey: "agent:dev:main",
        name: "dev-main",
        agentId: "dev",
        agentCwd: "/tmp/ravi-dev",
        createdAt: 1000,
        updatedAt: 2000,
        runtimeProvider: "claude",
        runtimeSessionParams: { skillVisibility: persisted },
      };

      const command = new ContextCommands();
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (value?: unknown) => {
        lines.push(String(value));
      };
      let result: unknown;
      try {
        result = command.visibility(true);
      } finally {
        console.log = originalLog;
      }

      const payload = JSON.parse(lines[0] ?? "{}");
      expect(payload.sessionKey).toBe("agent:dev:main");
      expect(payload.loadedSkills).toContain("pages");
      const evidence = payload.skills?.[0]?.evidence?.[0];
      expect(evidence).toEqual(
        expect.objectContaining({
          observedAt: expect.any(Number),
          path: expect.any(String),
          eventType: expect.any(String),
        }),
      );
      const parsed = contextVisibilityReturnSchema.safeParse(payload);
      expect(parsed.success).toBe(true);
      expect(result).toEqual(payload);
    });
  });

  describe("agent-first contract", () => {
    function captureContractCall(fn: () => unknown): { logs: string[]; result: unknown; thrown: unknown } {
      const originalLog = console.log;
      const originalError = console.error;
      const logs: string[] = [];
      console.log = (value?: unknown) => {
        logs.push(String(value));
      };
      console.error = () => {};
      let result: unknown;
      let thrown: unknown;
      try {
        result = fn();
      } catch (error) {
        thrown = error;
      } finally {
        console.log = originalLog;
        console.error = originalError;
      }
      return { logs, result, thrown };
    }

    it("emits CONTEXT_NOT_FOUND envelope with id suggestions on info --json (exit 1, no rctx keys)", () => {
      const command = new ContextCommands();
      const { thrown } = captureContractCall(() => command.info("ctx_nope", true));
      expect(thrown).toBeInstanceOf(ContractError);
      const contractError = thrown as InstanceType<typeof ContractError>;
      expect(contractError.exitCode).toBe(1);
      const envelope = contractError.envelope();
      expect(envelope.success).toBe(false);
      expect(envelope.op).toBe("context info");
      expect(envelope.error.code).toBe("CONTEXT_NOT_FOUND");
      expect(envelope.error.suggestions).toContain("ctx_123");
      // Anti-leak: only context IDs — the stored rctx_* keys never enter the envelope.
      expect(JSON.stringify(envelope)).not.toContain("rctx_");
    });

    it("emits CONTEXT_NOT_FOUND on lineage of an unknown context (exit 1)", () => {
      const command = new ContextCommands();
      const { thrown } = captureContractCall(() => command.lineage("ctx_ghost", true));
      expect(thrown).toBeInstanceOf(ContractError);
      const contractError = thrown as InstanceType<typeof ContractError>;
      expect(contractError.exitCode).toBe(1);
      expect(contractError.envelope().op).toBe("context lineage");
      expect(contractError.envelope().error.code).toBe("CONTEXT_NOT_FOUND");
    });

    it("revokes an active context immediately without --execute because it reduces authority", () => {
      revokedContext = {
        ...(fetchedContext ?? resolvedContext!),
        revokedAt: 5000,
      };

      const command = new ContextCommands();
      const { logs, result, thrown } = captureContractCall(() => command.revoke("ctx_123", false, undefined, true));
      const expectedPayload = {
        context: {
          contextId: "ctx_123",
          status: "revoked",
          revokedAt: 5000,
        },
        cascaded: [],
        revokedAt: 5000,
      };

      expect(thrown).toBeUndefined();
      expect(revokedCalls).toEqual([{ contextId: "ctx_123", options: { cascade: true, reason: "context_revoked" } }]);
      expect(result).toMatchObject(expectedPayload);
      expect(JSON.parse(logs[0] ?? "{}")).toMatchObject(expectedPayload);
    });

    it.each(["turn_context_completed", "turn_context_rotated", "stale_turn_context_reclaimed"])(
      "public revoke --reason %s stays an explicit authority withdrawal",
      (reason) => {
        revokedContext = { ...fetchedContext!, revokedAt: 5000 };
        const command = new ContextCommands();
        const { thrown } = captureContractCall(() => command.revoke("ctx_123", true, `  ${reason}  `, true));
        expect(thrown).toBeUndefined();
        const options = revokedCalls.at(-1)?.options as { cascade: boolean; reason: string };
        expect(options).toEqual({ cascade: false, reason: `context_revoked: ${reason}` });
        // The free-text audit note must not become the host's completion
        // signal, which would admit queued human handoffs after revocation.
        expect(isOrdinaryTurnCompletionRevocation(reason)).toBe(true);
        expect(isOrdinaryTurnCompletionRevocation(options.reason)).toBe(false);
      },
    );

    it("emits CONTEXT_NOT_FOUND on revoke of an unknown context before any mutation", () => {
      fetchedContext = undefined;
      const command = new ContextCommands();
      const { thrown } = captureContractCall(() => command.revoke("ctx_ghost", false, undefined, true));
      expect(thrown).toBeInstanceOf(ContractError);
      const contractError = thrown as InstanceType<typeof ContractError>;
      expect(contractError.exitCode).toBe(1);
      expect(contractError.envelope().error.code).toBe("CONTEXT_NOT_FOUND");
      expect(revokedCalls).toEqual([]);
    });

    it("supports --fields compact mode on context list", () => {
      const command = new ContextCommands();
      const { logs } = captureContractCall(() =>
        command.list(undefined, undefined, undefined, false, true, undefined, undefined, "contextId,kind"),
      );
      const payload = JSON.parse(logs[0] ?? "{}");
      expect(payload.items.length).toBeGreaterThan(0);
      for (const item of payload.items) {
        expect(Object.keys(item).sort()).toEqual(["contextId", "kind"]);
      }
    });
  });
});

describe("ContextCredentialsCommands agent-first contract", () => {
  const storedKey = "rctx_stored_key_12345";

  beforeEach(() => {
    credentialsFileMock = {
      version: 1,
      default: storedKey,
      contexts: {
        [storedKey]: {
          context_id: "ctx_stored_1",
          agent_id: "dev",
          label: "laptop",
          kind: "cli-runtime",
          issued_at: 1000,
          expires_at: null,
        },
      },
    };
    writtenCredentialsFiles = [];
  });

  afterEach(() => {
    credentialsFileMock = null;
    writtenCredentialsFiles = [];
  });

  function captureContractCall(fn: () => unknown): { logs: string[]; thrown: unknown } {
    const originalLog = console.log;
    const logs: string[] = [];
    console.log = (value?: unknown) => {
      logs.push(String(value));
    };
    let thrown: unknown;
    try {
      fn();
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    return { logs, thrown };
  }

  it("minimizes credentials remove to identifiers and presence flags", () => {
    credentialsFileMock!.contexts[storedKey]!.label = "PRIVATE_MESSAGE_8K2R";
    const command = new ContextCredentialsCommands();
    const { thrown } = captureContractCall(() => command.remove(storedKey, true, undefined));
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("context credentials remove");
    expect(envelope.error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(envelope.error.plan).toEqual({
      credentialsPathPresent: true,
      contextKeyPresent: true,
      contextId: "ctx_stored_1",
      agentId: "dev",
      labelPresent: true,
      kind: "cli-runtime",
      wasDefault: true,
    });
    // Anti-leak proof: the plan carries only key presence; neither full nor
    // masked key material appears anywhere in the envelope.
    expect(JSON.stringify(envelope)).not.toContain(storedKey);
    expect(JSON.stringify(envelope)).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(JSON.stringify(envelope)).not.toContain("/tmp/ravi-test-credentials.json");
    expect(writtenCredentialsFiles).toEqual([]);
  });

  it("removes the stored entry with --execute", () => {
    const command = new ContextCredentialsCommands();
    const { logs } = captureContractCall(() => command.remove(storedKey, true, true));
    const payload = JSON.parse(logs[0] ?? "{}");
    expect(payload.removed).toBe(storedKey);
    expect(payload.default).toBeNull();
    expect(writtenCredentialsFiles).toHaveLength(1);
    expect(Object.keys(writtenCredentialsFiles[0].file.contexts)).toHaveLength(0);
  });

  it("emits CREDENTIAL_NOT_FOUND with id/label suggestions and no stored keys (exit 1)", () => {
    const command = new ContextCredentialsCommands();
    const { thrown } = captureContractCall(() => command.remove("rctx_unknown_key_999", true, true));
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("context credentials remove");
    expect(envelope.error.code).toBe("CREDENTIAL_NOT_FOUND");
    for (const suggestion of envelope.error.suggestions as string[]) {
      expect(["ctx_stored_1", "laptop"]).toContain(suggestion);
    }
    // Anti-leak proof: neither the stored key nor the full queried key appears.
    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain(storedKey);
    expect(serialized).not.toContain("rctx_unknown_key_999");
    expect(writtenCredentialsFiles).toEqual([]);
  });

  it("emits CREDENTIAL_NOT_FOUND on set-default of an unknown key (exit 1)", () => {
    const command = new ContextCredentialsCommands();
    const { thrown } = captureContractCall(() => command.setDefault("rctx_unknown_key_999", true));
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    expect(contractError.envelope().op).toBe("context credentials set-default");
    expect(contractError.envelope().error.code).toBe("CREDENTIAL_NOT_FOUND");
    expect(writtenCredentialsFiles).toEqual([]);
  });

  it("supports --fields compact mode on credentials list", () => {
    const command = new ContextCredentialsCommands();
    const { logs } = captureContractCall(() => command.list(true, undefined, undefined, "contextId,label"));
    const payload = JSON.parse(logs[0] ?? "{}");
    expect(payload.items).toHaveLength(1);
    expect(Object.keys(payload.items[0]).sort()).toEqual(["contextId", "label"]);
  });
});
