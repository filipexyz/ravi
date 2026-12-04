import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

const actualCliContextModule = await import("../context.js");
const actualRuntimeContextRegistryModule = await import("../../runtime/context-registry.js");
const actualRouterDbModule = await import("../../router/router-db.js");
const actualRouterSessionsModule = await import("../../router/sessions.js");
const actualAllowedSkillsModule = await import("../../runtime/allowed-skills.js");
const actualWorkspaceInstructionsModule = await import("../../runtime/workspace-instructions-mode.js");

type FakeContext = {
  contextId: string;
  contextKey: string;
  kind: string;
  agentId?: string;
  sessionKey?: string;
  sessionName?: string;
  source?: { channel: string; accountId: string; chatId: string; threadId?: string };
  capabilities: Array<{ permission: string; objectType: string; objectId: string }>;
  metadata?: Record<string, unknown>;
  createdAt: number;
  expiresAt?: number;
  lastUsedAt?: number;
  revokedAt?: number;
};

let inlineContext: FakeContext | undefined;
let resolvedContext: FakeContext | undefined;
let resolvedContextOptions: unknown;
let session: Record<string, unknown> | null = null;
let chatAttachment: Record<string, unknown> | null = null;
let chat: Record<string, unknown> | null = null;
let sessionRoutes: Record<string, unknown>[] = [];
let chatParticipants: Record<string, unknown>[] = [];
let messageMeta: Record<string, unknown>[] = [];
let messageMetaLimits: number[] = [];

mock.module("../context.js", () => ({
  ...actualCliContextModule,
  fail: (message: string) => {
    throw new Error(message);
  },
  // Real hasContext checks RAVI_* envs; the contract helpers use it to throw
  // ContractError instead of process.exit, which is what tests need.
  hasContext: () => true,
  getContext: () => (inlineContext ? { context: inlineContext } : undefined),
}));

mock.module("../../runtime/context-registry.js", () => ({
  ...actualRuntimeContextRegistryModule,
  RAVI_CONTEXT_KEY_ENV: "RAVI_CONTEXT_KEY",
  resolveRuntimeContextOrThrow: (_key: string, options?: unknown) => {
    resolvedContextOptions = options;
    if (!resolvedContext) throw new Error("Context not found");
    return resolvedContext;
  },
}));

// The session of these tests is not a thread child, so the real answer is always `load`; `skip` is set by a test.
let workspaceSource: { mode: "load" } | { mode: "skip"; reason?: string } | null = null;

mock.module("../../runtime/workspace-instructions-mode.js", () => ({
  ...actualWorkspaceInstructionsModule,
  resolveSessionWorkspaceInstructions: () => workspaceSource ?? { mode: "load" },
}));

// The skills the session's agent sees: resolved from the agent's capabilities and grants in the real code; fixed here.
let agentSkills: { hasConfiguration: boolean; allowlist: string[] } = { hasConfiguration: false, allowlist: [] };
mock.module("../../runtime/allowed-skills.js", () => ({
  ...actualAllowedSkillsModule,
  resolveAgentSkills: () => ({
    ...agentSkills,
    fromSkillCapabilitiesOnly: [],
    libraryGrants: [],
    libraryPins: [],
    provenance: { baseline: [], fromCapabilities: [], fromGrants: [], fromPins: [] },
  }),
}));

mock.module("../../router/sessions.js", () => ({
  ...actualRouterSessionsModule,
  resolveSession: () => session,
}));

mock.module("../../router/router-db.js", () => ({
  ...actualRouterDbModule,
  dbGetSessionOutputAttachment: () => chatAttachment,
  dbListSessionChatSubscriptions: () => (chatAttachment ? [chatAttachment] : []),
  dbGetChat: () => chat,
  dbListRoutesBySessionName: () => sessionRoutes,
  dbListChatParticipants: () => chatParticipants,
  dbListMessageMetaByChatId: (_chatId: string, limit: number) => {
    messageMetaLimits.push(limit);
    return messageMeta.slice(0, limit);
  },
}));

const { SelfCommands, selfKnowledgeDeps, resetSelfKnowledgeDeps } = await import("./self.js");

function captureConsole<T>(run: () => T): { output: string; result: T } {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (value?: unknown) => {
    lines.push(String(value));
  };

  try {
    const result = run();
    return { output: lines.join("\n"), result };
  } finally {
    console.log = originalLog;
  }
}

function fakeContext(overrides: Partial<FakeContext> = {}): FakeContext {
  return {
    contextId: "ctx_self_123",
    contextKey: "rctx_secret_123",
    kind: "agent-runtime",
    agentId: "main",
    sessionKey: "agent:main:main",
    sessionName: "main",
    source: { channel: "whatsapp", accountId: "main", chatId: "120363" },
    capabilities: [
      { permission: "execute", objectType: "group", objectId: "sessions" },
      { permission: "use", objectType: "tool", objectId: "tasks_report" },
    ],
    metadata: { runtimeProvider: "codex", apiToken: "secret-token" },
    createdAt: 1000,
    expiresAt: 2000,
    lastUsedAt: 1500,
    ...overrides,
  };
}

function seedLinkedContext(): void {
  inlineContext = fakeContext();
  resolvedContext = undefined;
  session = {
    sessionKey: "agent:main:main",
    name: "main",
    agentId: "main",
    agentCwd: "/Users/luis/ravi/main",
    runtimeProvider: "codex",
    runtimeSessionDisplayId: "thread_123",
    modelOverride: undefined,
    effortOverride: "ultra",
    thinkingLevel: undefined,
    channel: "whatsapp",
    accountId: "main",
    chatType: "group",
    displayName: "Ravi",
    subject: "Ravi Main",
    lastChannel: "whatsapp",
    lastAccountId: "main",
    lastTo: "120363",
    inputTokens: 10,
    outputTokens: 20,
    totalTokens: 30,
    contextTokens: 40,
    compactionCount: 1,
    updatedAt: 3000,
    createdAt: 900,
  };
  chatAttachment = {
    sessionKey: "agent:main:main",
    chatId: "chat_123",
    role: "primary",
    attachedByType: "system",
    attachedReason: "route",
    outputAttachedAt: 3000,
    createdAt: 1000,
    updatedAt: 3000,
  };
  chat = {
    id: "chat_123",
    channel: "whatsapp",
    instanceId: "main",
    platformChatId: "120363@g.us",
    normalizedChatId: "120363@g.us",
    chatType: "group",
    title: "Ravi Main",
    firstSeenAt: 1000,
    lastSeenAt: 3000,
    createdAt: 1000,
    updatedAt: 3000,
  };
  sessionRoutes = [
    {
      id: 7,
      pattern: "group:120363",
      accountId: "main",
      agent: "main",
      priority: 10,
      channel: "whatsapp",
    },
  ];
  chatParticipants = [
    {
      id: "cp_1",
      chatId: "chat_123",
      participantType: "agent",
      agentId: "main",
      role: "agent",
      status: "active",
      source: "omni",
      firstSeenAt: 1000,
      lastSeenAt: 3000,
    },
  ];
  messageMeta = [
    {
      messageId: "msg_1",
      chatId: "chat_123",
      canonicalChatId: "chat_123",
      actorType: "contact",
      contactId: "contact_luis",
      mediaType: "audio",
      transcription: "teste",
      createdAt: 2500,
    },
    {
      messageId: "msg_2",
      chatId: "chat_123",
      actorType: "agent",
      agentId: "main",
      createdAt: 2600,
    },
  ];
}

describe("SelfCommands", () => {
  const originalContextKey = process.env.RAVI_CONTEXT_KEY;
  const actorEnvKeys = [
    "RAVI_ACTOR_TYPE",
    "RAVI_CONTACT_ID",
    "RAVI_ACTOR_AGENT_ID",
    "RAVI_PLATFORM_IDENTITY_ID",
    "RAVI_CANONICAL_CHAT_ID",
    "RAVI_RAW_SENDER_ID",
    "RAVI_NORMALIZED_SENDER_ID",
    "RAVI_SENDER_ID",
    "RAVI_SENDER_PHONE",
  ] as const;
  const originalActorEnv = Object.fromEntries(actorEnvKeys.map((key) => [key, process.env[key]]));

  beforeEach(() => {
    seedLinkedContext();
    resolvedContextOptions = undefined;
    messageMetaLimits = [];
    for (const key of actorEnvKeys) delete process.env[key];
  });

  afterEach(() => {
    if (originalContextKey === undefined) delete process.env.RAVI_CONTEXT_KEY;
    else process.env.RAVI_CONTEXT_KEY = originalContextKey;
    for (const key of actorEnvKeys) {
      const value = originalActorEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    inlineContext = undefined;
    resolvedContext = undefined;
    session = null;
    chatAttachment = null;
    chat = null;
    sessionRoutes = [];
    chatParticipants = [];
    messageMeta = [];
    messageMetaLimits = [];
  });

  it("prints the current self context without exposing the context key", () => {
    const { output, result } = captureConsole(() => new SelfCommands().context("full", "2", true));
    const payload = JSON.parse(output);

    expect(payload.identity).toMatchObject({
      contextId: "ctx_self_123",
      agentId: "main",
      sessionName: "main",
    });
    expect(payload.actor).toMatchObject({
      status: "partial",
      reason: "context did not carry actor metadata; using most recent non-agent message metadata",
      data: {
        actorType: "contact",
        contactId: "contact_luis",
        canonicalChatId: "chat_123",
        sourceMessageId: "msg_1",
        source: "recent_message",
      },
    });
    expect(payload.session.data).toMatchObject({
      sessionKey: "agent:main:main",
      agentId: "main",
      effortOverride: "ultra",
    });
    expect(payload.chat.data.chat).toMatchObject({ id: "chat_123", title: "Ravi Main" });
    expect(payload.chat.data.participants).toHaveLength(1);
    expect(payload.route.data.boundRoute).toMatchObject({ id: 7, pattern: "group:120363" });
    expect(payload.recent.data.messages).toHaveLength(2);
    expect(payload.permissions.data.count).toBe(2);
    expect(JSON.stringify(payload)).not.toContain("rctx_secret_123");
    expect(payload.identity.metadata).toMatchObject({ apiToken: "[redacted]" });
    expect(JSON.stringify(payload)).not.toContain("secret-token");
    expect(result).toEqual(payload);
  });

  it("resolves context from RAVI_CONTEXT_KEY in read-only mode when no inline context exists", () => {
    inlineContext = undefined;
    resolvedContext = fakeContext({ contextId: "ctx_env_123", contextKey: "rctx_env_secret" });
    process.env.RAVI_CONTEXT_KEY = "rctx_env_secret";

    const { output } = captureConsole(() => new SelfCommands().whoami(true));
    const payload = JSON.parse(output);

    expect(payload.identity.contextId).toBe("ctx_env_123");
    expect(resolvedContextOptions).toEqual({ touch: false, readOnly: true });
    expect(JSON.stringify(payload)).not.toContain("rctx_env_secret");
  });

  it("shows the session's instruction source and visible skills next to its agent and working directory", () => {
    workspaceSource = null;
    const own = JSON.parse(captureConsole(() => new SelfCommands().whoami(true)).output);
    expect(own.session.data).toMatchObject({ agentId: "main", agentCwd: "/Users/luis/ravi/main" });
    expect(own.session.data.workspaceInstructions).toEqual({
      mode: "load",
      cwd: "/Users/luis/ravi/main",
      reason: null,
    });
    expect(own.session.data.skills).toEqual({ mode: "all", names: [] });
    agentSkills = { hasConfiguration: true, allowlist: ["ravi-system:sessions", "ravi-system:artifacts"] };
    const limited = JSON.parse(captureConsole(() => new SelfCommands().whoami(true)).output);
    expect(limited.session.data.skills).toEqual({
      mode: "allowlist",
      names: ["ravi-system:artifacts", "ravi-system:sessions"],
    });
    agentSkills = { hasConfiguration: false, allowlist: [] };

    workspaceSource = { mode: "skip", reason: "thread request unreadable: boom" };
    try {
      const skipped = JSON.parse(captureConsole(() => new SelfCommands().whoami(true)).output);
      expect(skipped.session.data.workspaceInstructions).toEqual({
        mode: "skip",
        cwd: "/Users/luis/ravi/main",
        reason: "thread request unreadable: boom",
      });
    } finally {
      workspaceSource = null;
    }
  });

  it("keeps recent message lookup bounded by --limit", () => {
    const { output } = captureConsole(() => new SelfCommands().recent("1", true));
    const payload = JSON.parse(output);

    expect(messageMetaLimits).toEqual([1]);
    expect(payload.data.messages).toHaveLength(1);
    expect(payload.data.messages[0]).toMatchObject({
      messageId: "msg_1",
      hasTranscription: true,
    });
  });

  it("fails clearly without a current Ravi context", () => {
    inlineContext = undefined;
    resolvedContext = undefined;
    delete process.env.RAVI_CONTEXT_KEY;

    expect(() => new SelfCommands().whoami(true)).toThrow("Missing RAVI_CONTEXT_KEY");
  });
});

// Manual v2 contract: `self` is a read-only orientation domain — no write
// brakes and no per-entity not-found envelope apply. The contract surface here
// is compact mode on the largest payload (`self context --fields`).
describe("self agent-first contract", () => {
  beforeEach(() => {
    seedLinkedContext();
  });

  afterEach(() => {
    inlineContext = undefined;
  });

  it("supports --fields compact mode on self context (top-level sections)", () => {
    const { output, result } = captureConsole(() =>
      new SelfCommands().context("summary", "2", true, "identity,session"),
    );
    const payload = JSON.parse(output) as Record<string, unknown>;

    expect(Object.keys(payload).sort()).toEqual(["identity", "session"]);
    expect((payload.identity as Record<string, unknown>).contextId).toBe("ctx_self_123");
    expect(result as unknown as Record<string, unknown>).toEqual(payload);
  });

  it("prints the projected packet as JSON even without --json when --fields is set", () => {
    const { output } = captureConsole(() => new SelfCommands().context("summary", "2", false, "identity"));
    const payload = JSON.parse(output) as Record<string, unknown>;

    expect(Object.keys(payload)).toEqual(["identity"]);
  });

  it("keeps the full packet when --fields is absent", () => {
    const { output } = captureConsole(() => new SelfCommands().context("summary", "2", true));
    const payload = JSON.parse(output) as Record<string, unknown>;

    for (const key of ["identity", "actor", "session", "chat", "route", "recent", "permissions", "knowledge"]) {
      expect(payload).toHaveProperty(key);
    }
  });
});

describe("self knowledge", () => {
  const operatorVerdict = () =>
    ({
      ok: true,
      turn: {
        audience: "operator",
        turnKey: null,
        sessionName: "main",
        agentId: "main",
        execContext: { v: 1 },
      },
    }) as never;

  beforeEach(() => {
    seedLinkedContext();
    selfKnowledgeDeps.exposure = () => ({ ok: true, offenders: [], checkedAgents: 2 });
    selfKnowledgeDeps.classify = operatorVerdict;
    selfKnowledgeDeps.loggedIn = () => true;
    selfKnowledgeDeps.contactMemoryAgents = () => ["main"];
  });

  afterEach(() => {
    resetSelfKnowledgeDeps();
    inlineContext = undefined;
    resolvedContext = undefined;
  });

  function knowledgeData() {
    const { result } = captureConsole(() => new SelfCommands().knowledge(true));
    return result as { status: string; reason?: string; data?: Record<string, unknown> };
  }

  it("reports blocked/exposure_unsafe with an offender, before the turn check", () => {
    selfKnowledgeDeps.exposure = () => ({
      ok: false,
      offenders: [{ agentId: "main", profile: "bootstrap", reasons: ["instance wa-main admits open DMs"] }],
      checkedAgents: 1,
    });
    selfKnowledgeDeps.classify = () => {
      throw new Error("must not matter");
    };
    const section = knowledgeData();
    expect(section.status).toBe("partial");
    expect(section.data).toEqual({
      status: "blocked",
      audience: "none",
      reason: "exposure_unsafe",
      commands: [],
      contactMemory: true,
      exposure: { ok: false, offenders: 1 },
      specIds: ["knowledge"],
    });
    expect(JSON.stringify(section)).not.toContain("wa-main");
  });

  it("reports blocked/turn_not_operator on a turn that is not the operator's", () => {
    selfKnowledgeDeps.classify = () =>
      ({ ok: false, code: "KNOWLEDGE_TURN_NOT_OPERATOR", reason: "group", actorPrincipal: "contact:c1" }) as never;
    const section = knowledgeData();
    expect(section.data).toMatchObject({
      status: "blocked",
      audience: "none",
      reason: "turn_not_operator",
      commands: [],
    });
  });

  it("reports unavailable/not_logged_in without Console credentials", () => {
    selfKnowledgeDeps.loggedIn = () => false;
    const section = knowledgeData();
    expect(section.status).toBe("unavailable");
    expect(section.data).toMatchObject({ status: "unavailable", audience: "operator", reason: "not_logged_in" });
  });

  it("reports available with the usable commands and specIds [knowledge]", () => {
    selfKnowledgeDeps.contactMemoryAgents = () => ["other"];
    const section = knowledgeData();
    expect(section.status).toBe("ok");
    expect(section.data).toEqual({
      status: "available",
      audience: "operator",
      reason: null,
      commands: [
        "ravi knowledge search",
        "ravi knowledge read",
        "ravi knowledge why",
        "ravi knowledge sources",
        "ravi knowledge marks",
      ],
      contactMemory: false,
      exposure: { ok: true, offenders: 0 },
      specIds: ["knowledge"],
    });
  });
});
