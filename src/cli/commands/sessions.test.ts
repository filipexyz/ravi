import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { spawnSync } from "bun";
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import type { ZodTypeAny } from "zod";
import { SLACK_THREAD_REPLAY_WINDOW_MS } from "../../channels/slack/thread-request-identity.js";
import { CliExpectedError } from "../expected-error.js";
import { noopDecorators } from "../../test/noop-decorators.js";

afterAll(() => mock.restore());

const actualRouterIndexModule = await import("../../router/index.js");
const actualRouterSessionsModule = await import("../../router/sessions.js");
// Captured before mock.module rebinds the namespace: calling it through the namespace would call the mock.
const actualGetSession = actualRouterSessionsModule.getSession;
// Captured before the module is mocked below: the mock replaces the namespace in place.
const realGetOrCreateSession = actualRouterSessionsModule.getOrCreateSession;
const actualRouterDbModule = await import("../../router/router-db.js");
const actualRuntimeContextRegistryModule = await import("../../runtime/context-registry.js");
const actualStickerCatalogModule = await import("../../stickers/catalog.js");

type RuntimeEventPayload = Record<string, unknown>;
type ResponseEventPayload = { response?: string; error?: string };

let runtimeEvents: RuntimeEventPayload[] = [];
let claudeEvents: RuntimeEventPayload[] = [];
let responseEvents: ResponseEventPayload[] = [];
const publishedPrompts: Array<{
  sessionName: string;
  payload: Record<string, unknown>;
}> = [];
let publishSessionPromptError: Error | null = null;
const natsEmits: Array<{ topic: string; data: Record<string, unknown> }> = [];
const resetSessionCalls: string[] = [];
const revokedRuntimeContextCalls: Array<{ sessionKey: string; reason?: string }> = [];
const providerRequestCalls: Array<{ topic: string; data: Record<string, unknown>; timeoutMs: number }> = [];
let providerRequestResponse: Record<string, unknown> = { success: true };
let listedSessions: Array<Record<string, unknown>> = [];
let orphanThread: Record<string, unknown> | null = null;
let resolvedSession: Record<string, unknown> | null = null;
// When set, `resolveSession` answers per reference (the caller and the thread resolve to different sessions).
let resolvedSessionsByRef: Record<string, Record<string, unknown>> | null = null;
const resolvedSessionRefs: string[] = [];
let sessionDerivedSource: { channel: string; accountId: string; chatId: string; threadId?: string } | undefined;
let listedContexts: Array<Record<string, unknown>> = [];
let listedAdapters: Array<Record<string, unknown>> = [];
const adapterSnapshots = new Map<string, Record<string, unknown>>();
let routerConfig: {
  agents: Record<string, Record<string, unknown>>;
  channels?: Record<string, Record<string, unknown>>;
  instances?: Record<string, Record<string, unknown>>;
  instanceToAccount?: Record<string, string>;
} = {
  agents: {},
};
let chatHistory: Array<Record<string, unknown>> = [];
let chatHistoryAfterSnapshot: Array<Record<string, unknown>> | null = null;
let chatHistoryReads = 0;
let chatHistoryByChat: Array<Record<string, unknown>> = [];
let messageMetadataRows: Array<Record<string, unknown>> = [];
const chatRecords = new Map<string, Record<string, unknown>>();
let sessionSubscriptions: Array<Record<string, unknown>> = [];
/** When true, the detach write reports success but leaves the subscription in place. */
let detachLeavesSubscription = false;
const sessionTurnUsageSummaries = new Map<string, Record<string, unknown>>();
let agentChatMessagesPage: {
  total: number;
  limit: number;
  offset: number;
  items: Array<Record<string, unknown>>;
} = { total: 0, limit: 10, offset: 0, items: [] };
let lastAgentChatMessagesQuery: Record<string, unknown> | null = null;
let lastAgentMessageLookup: Record<string, unknown> | null = null;
let agentMessageByRef: Record<string, unknown> | null = null;
const agentChatActionCounts = new Map<string, { ownMessageCount: number; ownTextMessageCount: number }>();
let stickerCatalog: Array<Record<string, unknown>> = [];
const publishedOutboundJobs: Array<Record<string, unknown>> = [];
let duringReviewReport: (() => void) | undefined;
const savedOutboundJobs = new Map<
  string,
  { status: "pending" | "published" | "suppressed"; jobId: string; job: Record<string, unknown> }
>();
const createdSlackThreadLifecycles: Array<Record<string, unknown>> = [];
/** The lifecycle table as the real store keeps it: the first insert for a request id wins, repeats change nothing. */
const storedSlackThreadRequests = new Map<string, Record<string, unknown>>();
/** How many of the next lifecycle lookups answer "no row" although one exists: the other process had not inserted yet. */
let blindLifecycleLookups = 0;
const recentSlackThreadRequestQueries: Array<Record<string, any>> = [];
let recentSlackThreadRequest: Record<string, unknown> | null = null;
let closeThreadError: unknown = null;
/** When set, the thread was already closed: the close changes nothing and keeps this stored return. */
let alreadyClosedThread: { closeResult?: string } | null = null;
let reportSlackThreadError: unknown = null;
// What `sessions threads` asked the thread listing and the thread audit for (the mock records it, never ignores it).
const listedThreadOptions: Array<Record<string, unknown>> = [];
const threadAuditCalls: Array<Record<string, unknown>> = [];
let sendSlackThreadError: unknown = null;
let sentSlackThreadDeadlines: Array<number | undefined> = [];
const closedSlackThreads: Array<{ session: Record<string, unknown>; returnResult?: string }> = [];
const reportedSlackThreads: Array<{ session: Record<string, unknown>; message: string }> = [];
let childThreadLifecycle: { parentSessionKey: string; initialPrompt?: string; requestId?: string } | null = null;
const sentSlackThreadMessages: Array<{
  parentSession: Record<string, unknown>;
  ref: string;
  message: string;
  origin?: unknown;
  deliveryBarrier?: string;
  deliveryBarrierSource?: string;
  idempotencyKey?: string;
}> = [];
const configuredSlackThreadCalls: Array<{
  parentSession: Record<string, unknown>;
  ref: string;
  provider?: string;
  model?: string;
  effort?: string;
  thinking?: string;
}> = [];
let configureSlackThreadError: unknown = null;
let configuredSlackThreadResult: Record<string, unknown>;
let configuredThreadChild: Record<string, unknown>;
const modifiedSessionRefs: string[] = [];
const fakeSlackThreadSummary = {
  requestId: "slack-thread:req-1",
  title: "Investigate this branch",
  status: "open",
  source: "action",
  childSessionKey: "agent:dev:slack:ravi-slack:C123:thread:1713000000.000100",
  childSessionName: "dev-slack-t-1713000000000100",
  childSessionMissing: false,
  openDecisionCount: 0,
  pendingAnswerCount: 0,
  uncertainAnswerCount: 0,
  slackThreadTs: "1713000000.000100",
  link: null,
  runtime: {
    provider: "claude",
    providerSource: "agent_default",
    model: "sonnet",
    modelSource: "agent_default",
    effort: "high",
    effortSource: "session_override",
    thinking: null,
    thinkingSource: null,
    requested: { provider: null, model: null, effort: null, thinking: null },
  },
  createdAt: 1,
  updatedAt: 2,
  closedAt: null,
  parentReturn: { requested: false, pending: false },
};
let displayNameUpdates: Array<{ sessionKey: string; displayName: string }> = [];
let deletedSessionKeys: string[] = [];
let renameSessionNameCalls: Array<{ sessionKey: string; newName: string }> = [];
let renameSessionNameError: Error | null = null;
let renameRouteReferencesUpdated = 0;
let effortUpdates: Array<{ sessionKey: string; effort: string | null }> = [];
let dropSessionOverrideWrites = false;
const runtimeLiveStates = new Map<string, Record<string, unknown>>();
let toolContext: Record<string, unknown> | undefined;
let threadIdentityAssessment: Record<string, unknown> = { kind: "none" };
let scopeEnforced = false;
let sessionModifyAllowed = true;
// When set, `canModifySession` allows only these references instead of answering one value for all.
let modifyAllowedRefs: Set<string> | null = null;
let canAccess = true;
// Refs a scoped caller may not read while the rest stay readable (null: `canAccess` alone decides).
let accessDeniedRefs: Set<string> | null = null;
let sessionGoal: Record<string, unknown> | null = null;

function defaultTurnUsageSummary(): Record<string, unknown> {
  return {
    lastTurn: null,
    recent: {
      windowMs: 86_400_000,
      completeTurns: 0,
      inputTokensAvg: 0,
      outputTokensAvg: 0,
      effectiveContextTokensAvg: 0,
      effectiveContextTokensMax: 0,
      durationMsAvg: null,
      costUsdTotal: 0,
    },
  };
}

beforeEach(() => {
  sessionTurnUsageSummaries.clear();
});

function makeSubscription<T extends Record<string, unknown>>(events: T[]) {
  return (async function* () {
    for (const data of events) {
      yield { data };
    }
  })();
}

// The return schema each command method registers with the gateway, by method name.
const registeredReturns = new Map<string, unknown>();

mock.module("../decorators.js", () => ({
  ...noopDecorators,
  Group: () => () => {},
  Command: () => () => {},
  CommandAccess: () => () => {},
  Scope: () => () => {},
  CliOnly: () => () => {},
  Entrypoint: () => () => {},
  Returns: Object.assign(
    (schema: unknown) => (_target: object, method: string) => {
      registeredReturns.set(method, schema);
    },
    { binary: () => () => {} },
  ),
  Arg: () => () => {},
  Option: () => () => {},
}));

mock.module("../context.js", () => ({
  getContext: () => toolContext,
  // Real hasContext checks RAVI_* envs; the contract helpers use it to throw
  // ContractError instead of process.exit, which is what tests need.
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

mock.module("../../nats.js", () => ({
  connectNats: mock(async () => {}),
  closeNats: mock(async () => {}),
  ensureConnected: mock(async () => ({})),
  getNats: mock(() => ({})),
  isExplicitConnect: () => false,
  publish: mock(async () => {}),
  subscribe: (topic: string) => {
    if (topic.endsWith(".runtime")) return makeSubscription(runtimeEvents);
    if (topic.endsWith(".claude")) return makeSubscription(claudeEvents);
    if (topic.endsWith(".response")) return makeSubscription(responseEvents);
    return makeSubscription([]);
  },
  nats: {
    subscribe: (topic: string) => {
      if (topic.endsWith(".runtime")) return makeSubscription(runtimeEvents);
      if (topic.endsWith(".claude")) return makeSubscription(claudeEvents);
      if (topic.endsWith(".response")) return makeSubscription(responseEvents);
      return makeSubscription([]);
    },
    emit: mock(async (topic: string, data: Record<string, unknown>) => {
      natsEmits.push({ topic, data });
    }),
    close: mock(async () => {}),
  },
}));

mock.module("../../omni/session-stream.js", () => ({
  publishSessionPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
    if (publishSessionPromptError) throw publishSessionPromptError;
    publishedPrompts.push({ sessionName, payload });
  }),
}));

mock.module("../../channels/outbound-publish-outbox.js", () => ({
  ensureChannelOutboundPublishOutboxSchema: () => {},
  saveChannelOutboundPublishJob: (job: any) => {
    savedOutboundJobs.set(job.request.idempotencyKey, { status: "pending", jobId: job.jobId, job });
  },
  // The outbox keeps the first job it accepts for a key and answers a repeat from it.
  getChannelOutboundPublishJob: (idempotencyKey: string) => savedOutboundJobs.get(idempotencyKey) ?? null,
  publishChannelOutboundJobDurably: mock(async (job: Record<string, unknown>) => {
    publishedOutboundJobs.push(job);
    const key = (job as any).request.idempotencyKey as string;
    if (!savedOutboundJobs.has(key)) savedOutboundJobs.set(key, { status: "pending", jobId: String(job.jobId), job });
    return {
      ok: true,
      publishedNow: true,
      record: {
        idempotencyKey: (job as any).request.idempotencyKey,
        status: "published",
      },
    };
  }),
}));

mock.module("../../channels/slack/thread-lifecycle-store.js", () => ({
  createSlackThreadLifecycle: (input: Record<string, unknown>, stageRoot?: (record: unknown) => void) => {
    createdSlackThreadLifecycles.push(input);
    const stored = storedSlackThreadRequests.get(String(input.requestId));
    if (stored) return stored;
    const record = {
      ...input,
      status: "queued",
      createdAt: Date.now(),
      closeSequence: 0,
      parentReturnRequested: false,
    };
    storedSlackThreadRequests.set(String(input.requestId), record);
    stageRoot?.(record);
    return record;
  },
  getSlackThreadLifecycle: (requestId: string) => {
    if (blindLifecycleLookups > 0) {
      blindLifecycleLookups -= 1;
      return null;
    }
    return storedSlackThreadRequests.get(requestId) ?? null;
  },
  findRecentSlackThreadRequest: (input: Record<string, any>) => {
    recentSlackThreadRequestQueries.push(input);
    return recentSlackThreadRequest;
  },
  findSlackThreadLifecycleByChildSession: () => childThreadLifecycle,
  findSlackThreadLifecycleByChildRef: (ref: string) =>
    orphanThread && (orphanThread.childSessionKey === ref || orphanThread.childSessionName === ref)
      ? orphanThread
      : null,
}));

mock.module("../../router/thread-identity.js", () => ({
  assessSessionThreadIdentity: () => threadIdentityAssessment,
  findOpenThreadIdentity: () => null,
}));

mock.module("../../channels/slack/thread-runtime.js", () => ({
  configureSlackThreadRuntime: (
    input: (typeof configuredSlackThreadCalls)[number],
    assertProviderAuthorized: (child: Record<string, unknown>, nextOverride: string | null) => void,
  ) => {
    configuredSlackThreadCalls.push(input);
    if (configureSlackThreadError !== null) throw configureSlackThreadError;
    expect(typeof assertProviderAuthorized).toBe("function");
    if (input.provider !== undefined) {
      const provider = input.provider.trim().toLowerCase();
      assertProviderAuthorized(configuredThreadChild, provider === "clear" ? null : provider);
    }
    return configuredSlackThreadResult;
  },
}));

let completionDelivery: { state: string } | null | undefined;
mock.module("../../channels/slack/thread-lifecycle.js", () => ({
  readSlackThreadCompletionDelivery: () => completionDelivery,
  slackThreadError: (code: string, message: string, suggestedAction?: string) =>
    new CliExpectedError(message, code, 1, suggestedAction),
  slackThreadParentSessionKey: (sessionKey: string) => sessionKey.split(":thread:")[0] ?? sessionKey,
  slackThreadRuntimeLabel: (input: {
    providerOverride?: string;
    modelOverride?: string;
    effortOverride?: string;
    thinkingLevel?: string;
  }) =>
    [input.providerOverride, input.modelOverride, input.effortOverride, input.thinkingLevel]
      .filter((value): value is string => Boolean(value))
      .join(" · ") || undefined,
  slackThreadTitle: (record: { initialPrompt?: string }) => record.initialPrompt?.split("\n")[0]?.trim() || undefined,
  findSlackThreadForParent: (_parentSessionKey: string, ref: string) =>
    ref === "queued-thread"
      ? { requestId: "slack-thread:queued", status: "starting", initialPrompt: "Still opening" }
      : ref === "earlier-thread"
        ? {
            requestId: "slack-thread:earlier",
            childSessionKey: "agent:dev:slack:ravi-slack:C123:thread:1.2",
            childSessionName: "dev-slack-t-earlier",
            status: "closed",
            closedAt: Date.UTC(2026, 10, 30, 13, 47),
            closeResult: "Estudo entregue",
            initialPrompt: "ESTUDO: o Console está pronto?\nlonger brief",
          }
        : null,
  summarizeSlackThread: () => fakeSlackThreadSummary,
  listSlackThreadsForSession: (session: Record<string, unknown>, options: Record<string, unknown> = {}) => {
    listedThreadOptions.push(options);
    return {
      parentSessionKey: String(session.sessionKey).split(":thread:")[0],
      parentSessionName: "dev-slack",
      threads: [fakeSlackThreadSummary],
      total: 1,
      openTotal: 1,
      ...(options.withAudit ? { auditSnapshot: [{ snapshotOf: "listing" }] } : {}),
    };
  },
  auditSlackThreadsForSession: async (_session: unknown, _read: unknown, options: Record<string, unknown> = {}) => {
    threadAuditCalls.push(options);
    return {
      openTotal: Array.isArray(options.snapshot) ? options.snapshot.length : 0,
      prsRead: 1,
      readFailures: 0,
      findings: [
        {
          requestId: "slack-thread:req-1",
          childSessionName: "dev-slack-t-1",
          title: "Revisão independente: filipexyz/ravi #938 @ 135fbbc",
          via: "review",
          verdict: "target-conflict",
          pr: "filipexyz/ravi#938",
          reason: "the review is of filipexyz/ravi#938 but its wait names filipexyz/ravi#937",
        },
      ],
    };
  },
  reportSlackThreadProgress: async (session: Record<string, unknown>, message: string) => {
    reportedSlackThreads.push({ session, message });
    duringReviewReport?.();
    if (reportSlackThreadError !== null) throw reportSlackThreadError;
    return {
      messageId: "slack-thread-report:slack-thread:req-1:m1",
      record: {
        requestId: "slack-thread:req-1",
        parentSessionKey: "agent:dev:slack:ravi-slack:C123",
        parentSessionName: "dev-slack",
      },
    };
  },
  sendSlackThreadMessage: async (input: {
    parentSession: Record<string, unknown>;
    ref: string;
    message: string;
    origin?: unknown;
    deliveryBarrier?: string;
    deliveryBarrierSource?: string;
    idempotencyKey?: string;
  }) => {
    const repeated = input.idempotencyKey === "repeat-me" && sentSlackThreadMessages.length > 0;
    // The budget is a time stamp; kept apart so the recorded sends stay comparable.
    const { deadlineAt, ...recorded } = input as typeof input & { deadlineAt?: number };
    sentSlackThreadDeadlines.push(deadlineAt);
    sentSlackThreadMessages.push(recorded);
    if (sendSlackThreadError !== null) throw sendSlackThreadError;
    if (input.ref === "missing") {
      throw new CliExpectedError("Slack thread not found for this session: missing", "THREAD_NOT_FOUND", 1);
    }
    if (input.ref === "vanished") {
      throw new CliExpectedError("Slack thread session not found: x", "THREAD_SESSION_MISSING", 1);
    }
    return {
      messageId: "slack-thread-send:slack-thread:req-1:m1",
      reopened: true,
      duplicate: repeated,
      confirmedAfterTimeout: input.message === "lost ack",
      deduplicatedBy: input.idempotencyKey ? ("key" as const) : ("content" as const),
      record: {
        requestId: "slack-thread:req-1",
        childSessionName: "dev-slack-t-1713000000000100",
        ...(input.ref === "handoff-child"
          ? { childSessionKey: "agent:dev:slack:ravi-slack:C123:thread:1713000000.000100" }
          : {}),
      },
    };
  },
  splitSlackThreadPlatformChatId: (platformChatId: string) => {
    const [root, thread] = platformChatId.split("#");
    return root && thread ? { platformChatId: root, providerThreadId: thread } : null;
  },
  closeSlackThreadRecord: async (record: Record<string, unknown>) => ({
    record: { ...record, status: "closed", closeSequence: 1, parentReturnRequested: false },
    changed: true,
    parentReturnDelivered: false,
  }),
  closeSlackThread: async (session: Record<string, unknown>, returnResult?: string) => {
    if (closeThreadError !== null) throw closeThreadError;
    if (alreadyClosedThread) {
      const stored = alreadyClosedThread.closeResult;
      return {
        changed: false,
        parentReturnDelivered: false,
        record: {
          requestId: "slack-thread:req-1",
          status: "closed",
          parentSessionKey: "agent:dev:slack:ravi-slack:C123",
          parentSessionName: "dev-slack",
          childSessionKey: session.sessionKey,
          childSessionName: session.name,
          platformChatId: "C123",
          providerThreadId: "1713000000.000100",
          closeSequence: 1,
          parentReturnRequested: Boolean(stored),
          ...(stored ? { closeResult: stored, parentNotifiedAt: Date.now() } : {}),
        },
      };
    }
    closedSlackThreads.push({ session, ...(returnResult ? { returnResult } : {}) });
    return {
      changed: true,
      parentReturnDelivered: Boolean(returnResult),
      record: {
        requestId: "slack-thread:req-1",
        status: "closed",
        parentSessionKey: "agent:dev:slack:ravi-slack:C123",
        parentSessionName: "dev-slack",
        childSessionKey: session.sessionKey,
        childSessionName: session.name,
        platformChatId: "C123",
        providerThreadId: "1713000000.000100",
        closeSequence: 1,
        parentReturnRequested: Boolean(returnResult),
        ...(returnResult ? { closeResult: returnResult, parentNotifiedAt: Date.now() } : {}),
      },
    };
  },
}));

mock.module("../../router/sessions.js", () => ({
  ...actualRouterSessionsModule,
  // A key mapped in resolvedSessionsByRef resolves to that row; anything else reads the real store as before.
  getSession: (sessionKey: string) => resolvedSessionsByRef?.[sessionKey] ?? actualGetSession(sessionKey),
  listSessions: () => listedSessions,
  getSessionsByAgent: (agentId: string) => listedSessions.filter((session) => session.agentId === agentId),
  // The real helper opens a database transaction; the fake session store has none, so run the write directly.
  applySessionRuntimeConfigAtomically: <T>(write: () => T): T => write(),
  deleteSession: (sessionKey: string) => {
    deletedSessionKeys.push(sessionKey);
    listedSessions = listedSessions.filter((session) => session.sessionKey !== sessionKey);
    if (resolvedSession?.sessionKey === sessionKey) resolvedSession = null;
    return true;
  },
  resetSession: (sessionKey: string) => {
    resetSessionCalls.push(sessionKey);
    if (resolvedSession?.sessionKey === sessionKey) {
      resolvedSession = { ...resolvedSession, providerSessionId: undefined, sdkSessionId: undefined };
    }
    return true;
  },
  resolveSession: (ref: string) => {
    resolvedSessionRefs.push(ref);
    return resolvedSessionsByRef?.[ref] ?? resolvedSession;
  },
  getSessionTurnUsageSummary: (sessionKey: string) =>
    sessionTurnUsageSummaries.get(sessionKey) ?? defaultTurnUsageSummary(),
  listSessionSubscriptions: (sessionKey: string) =>
    sessionSubscriptions.filter((subscription) => subscription.sessionKey === sessionKey),
  detachChatFromSession: (sessionKey: string, chatId: string) => {
    const attached = sessionSubscriptions.some((s) => s.sessionKey === sessionKey && s.chatId === chatId);
    if (attached && !detachLeavesSubscription) {
      sessionSubscriptions = sessionSubscriptions.filter((s) => !(s.sessionKey === sessionKey && s.chatId === chatId));
    }
    return { detached: attached, outputDetached: false, sessionKey, chatId, attached: false };
  },
  getOrCreateSession: () => null,
  findSessionByChatId: () => null,
  updateSessionDisplayName: (sessionKey: string, displayName: string) => {
    displayNameUpdates.push({ sessionKey, displayName });
    if (resolvedSession?.sessionKey === sessionKey) {
      resolvedSession = { ...resolvedSession, displayName };
    }
  },
  renameSessionName: (sessionKey: string, newName: string) => {
    renameSessionNameCalls.push({ sessionKey, newName });
    if (renameSessionNameError) throw renameSessionNameError;
    if (!resolvedSession || resolvedSession.sessionKey !== sessionKey) {
      throw new Error(`Session not found: ${sessionKey}`);
    }
    const before = { ...resolvedSession };
    const after = { ...resolvedSession, name: newName };
    resolvedSession = after;
    return {
      before,
      after,
      oldName: typeof before.name === "string" ? before.name : null,
      newName,
      changed: before.name !== newName,
      routeReferencesUpdated: before.name === newName ? 0 : renameRouteReferencesUpdated,
      routePatternsUpdated: before.name === newName ? [] : ["main:5511947879044"],
      routePatternsSkipped: [],
    };
  },
  updateSessionModelOverride: (sessionKey: string, model: string | null) => {
    if (dropSessionOverrideWrites) return;
    if (resolvedSession?.sessionKey === sessionKey) {
      resolvedSession =
        model === null
          ? { ...resolvedSession, modelOverride: undefined }
          : { ...resolvedSession, modelOverride: model };
    }
    listedSessions = listedSessions.map((session) =>
      session.sessionKey === sessionKey
        ? { ...session, ...(model === null ? { modelOverride: undefined } : { modelOverride: model }) }
        : session,
    );
  },
  updateSessionRuntimeProviderOverride: (sessionKey: string, provider: string | null) => {
    if (dropSessionOverrideWrites) return;
    if (resolvedSession?.sessionKey === sessionKey) {
      resolvedSession =
        provider === null
          ? { ...resolvedSession, runtimeProviderOverride: undefined }
          : { ...resolvedSession, runtimeProviderOverride: provider };
    }
    listedSessions = listedSessions.map((session) =>
      session.sessionKey === sessionKey
        ? {
            ...session,
            ...(provider === null ? { runtimeProviderOverride: undefined } : { runtimeProviderOverride: provider }),
          }
        : session,
    );
  },
  clearProviderSession: (sessionKey: string) => {
    if (resolvedSession?.sessionKey === sessionKey) {
      resolvedSession = {
        ...resolvedSession,
        runtimeProvider: undefined,
        providerSessionId: undefined,
        sdkSessionId: undefined,
      };
    }
    listedSessions = listedSessions.map((session) =>
      session.sessionKey === sessionKey
        ? { ...session, runtimeProvider: undefined, providerSessionId: undefined, sdkSessionId: undefined }
        : session,
    );
  },
  clearProviderSessionForConfigChange: (sessionKey: string) => {
    if (resolvedSession?.sessionKey === sessionKey) {
      resolvedSession = {
        ...resolvedSession,
        runtimeProvider: undefined,
        providerSessionId: undefined,
        sdkSessionId: undefined,
      };
    }
    listedSessions = listedSessions.map((session) =>
      session.sessionKey === sessionKey
        ? { ...session, runtimeProvider: undefined, providerSessionId: undefined, sdkSessionId: undefined }
        : session,
    );
  },
  updateRuntimeProviderState: (sessionKey: string, runtimeProvider: string | null) => {
    if (resolvedSession?.sessionKey === sessionKey) {
      resolvedSession = { ...resolvedSession, runtimeProvider: runtimeProvider ?? undefined };
    }
    listedSessions = listedSessions.map((session) =>
      session.sessionKey === sessionKey ? { ...session, runtimeProvider: runtimeProvider ?? undefined } : session,
    );
  },
  rematerializeSessionRuntimeProviderQuietly: (
    sessionKey: string,
    runtimeProvider: string | null,
    options: { clearStoredSession: boolean },
  ) => {
    const patch = {
      runtimeProvider: runtimeProvider ?? undefined,
      ...(options.clearStoredSession ? { providerSessionId: undefined, sdkSessionId: undefined } : {}),
    };
    if (resolvedSession?.sessionKey === sessionKey) {
      resolvedSession = { ...resolvedSession, ...patch };
    }
    listedSessions = listedSessions.map((session) =>
      session.sessionKey === sessionKey ? { ...session, ...patch } : session,
    );
  },
  updateSessionEffortOverride: (sessionKey: string, effort: string | null) => {
    effortUpdates.push({ sessionKey, effort });
    if (dropSessionOverrideWrites) return;
    if (resolvedSession?.sessionKey === sessionKey) {
      resolvedSession =
        effort === null
          ? { ...resolvedSession, effortOverride: undefined }
          : { ...resolvedSession, effortOverride: effort };
    }
  },
  updateSessionThinkingLevel: () => {},
  setSessionEphemeral: () => {},
  extendSession: () => {},
  makeSessionPermanent: () => {},
}));

mock.module("../../router/session-key.js", () => ({
  deriveSourceFromSessionKey: () => sessionDerivedSource,
}));

mock.module("../../router/index.js", () => ({
  ...actualRouterIndexModule,
  loadRouterConfig: () => routerConfig,
  expandHome: (path: string) => path,
  getAgent: (id: string) => routerConfig.agents[id] ?? null,
  updateAgent: (id: string, partial: Record<string, unknown>) => {
    routerConfig.agents[id] = { ...(routerConfig.agents[id] ?? {}), ...partial };
  },
}));

mock.module("../../router/router-db.js", () => ({
  ...actualRouterDbModule,
  dbGetChat: (chatId: string) => chatRecords.get(chatId) ?? actualRouterDbModule.dbGetChat(chatId),
  dbFindAgentChatMessageByRef: (input: Record<string, unknown>) => {
    lastAgentMessageLookup = input;
    return agentMessageByRef;
  },
  dbListAgentChatMessagesPage: (input: Record<string, unknown>) => {
    lastAgentChatMessagesQuery = input;
    return agentChatMessagesPage;
  },
  dbGetAgentChatActionCounts: (input: { chatId: string }) =>
    agentChatActionCounts.get(input.chatId) ?? { ownMessageCount: 0, ownTextMessageCount: 0 },
  dbListContexts: (options?: { sessionKey?: string }) =>
    listedContexts.filter((context) => {
      if (!options?.sessionKey) return true;
      return context.sessionKey === options.sessionKey;
    }),
  dbListMessageMetaByChatId: (chatId: string, limit: number) =>
    messageMetadataRows.filter((row) => row.chatId === chatId).slice(-limit),
}));

mock.module("../../stickers/catalog.js", () => ({
  ...actualStickerCatalogModule,
  listStickers: () => stickerCatalog,
  stickerAllowedOnChannel: (sticker: Record<string, unknown>, channel: string) =>
    Array.isArray(sticker.channels) && sticker.channels.includes(channel),
  stickerAllowedForAgent: (sticker: Record<string, unknown>, agentId: string) =>
    Array.isArray(sticker.agents) && (sticker.agents.length === 0 || sticker.agents.includes(agentId)),
}));

mock.module("../../db.js", () => ({
  getRecentHistory: (_sessionId: string, limit: number) => {
    chatHistoryReads += 1;
    const rows = chatHistoryReads > 1 && chatHistoryAfterSnapshot ? chatHistoryAfterSnapshot : chatHistory;
    return rows.slice(-limit);
  },
  countHistory: () => chatHistory.length,
  getRecentHistoryByChatIds: (chatIds: string[], limit: number, agentId?: string | null) =>
    chatHistoryByChat
      .filter((row) => chatIds.includes(String(row.chat_id)) && (!agentId || row.agent_id === agentId))
      .slice(-limit),
  countHistoryByChatIds: (chatIds: string[], agentId?: string | null) =>
    chatHistoryByChat.filter((row) => chatIds.includes(String(row.chat_id)) && (!agentId || row.agent_id === agentId))
      .length,
  getRecentSessionHistory: (_sessionId: string, limit: number) => chatHistory.slice(-limit),
  getRecentProviderSessionHistory: () => [],
}));

mock.module("../../adapters/index.js", () => ({
  listSessionAdapters: (options?: { sessionKey?: string; status?: string }) =>
    listedAdapters.filter((adapter) => {
      if (options?.sessionKey && adapter.sessionKey !== options.sessionKey) return false;
      if (options?.status && adapter.status !== options.status) return false;
      return true;
    }),
  getSessionAdapterDebugSnapshot: (adapterId: string) => adapterSnapshots.get(adapterId) ?? null,
}));

// Open Asks, keyed "<asked session key>|<asker session key>": the real store is a DB table.
const openAsks = new Set<string>();
const recordedAsks: Array<{ originSessionKey: string; targetSessionKey: string; sender: string | null }> = [];
const revokedAsks: string[] = [];
mock.module("../../sessions/ask-grants.js", () => ({
  ASK_GRANT_TTL_MS: 1,
  recordAskGrant: (input: { originSessionKey: string; targetSessionKey: string; sender?: string | null }) => {
    recordedAsks.push({ ...input, sender: input.sender ?? null });
    const id = `${input.targetSessionKey}|${input.originSessionKey}`;
    openAsks.add(id);
    return { id, ...input };
  },
  revokeAskGrant: (id: string) => {
    revokedAsks.push(id);
    openAsks.delete(id);
  },
  findOpenAskGrant: (originRef: string, caller: string | undefined) =>
    caller && openAsks.has(`${caller}|${originRef}`) ? { id: "ask_test" } : null,
}));

const actualScopeModule = await import("../../permissions/scope.js");
mock.module("../../permissions/scope.js", () => ({
  ...actualScopeModule,
  getScopeContext: () => (scopeEnforced ? { agentId: "dev" } : undefined),
  isScopeEnforced: () => scopeEnforced,
  canAccessSession: (_scope: unknown, ref: string) => canAccess && !accessDeniedRefs?.has(ref),
  canModifySession: (_scope: unknown, ref: string) => {
    modifiedSessionRefs.push(ref);
    return modifyAllowedRefs ? modifyAllowedRefs.has(ref) : sessionModifyAllowed;
  },
  canAccessResource: () => true,
  canAccessContact: () => true,
  filterAccessibleSessions: <T>(_: unknown, sessions: T[]) => sessions,
}));

mock.module("../../runtime/session-goals.js", () => ({
  getSessionGoal: () => sessionGoal,
  accountSessionGoalUsage: () => null,
  blockSessionGoal: () => null,
  clearSessionGoal: () => false,
  completeSessionGoal: () => null,
  createSessionGoal: () => null,
  pauseActiveSessionGoal: () => null,
  replaceSessionGoal: () => null,
  resumeSessionGoal: () => null,
}));

mock.module("../../transcripts.js", () => ({
  locateRuntimeTranscript: () => ({
    path: null,
    reason: "Transcript not found",
  }),
}));

mock.module("../../runtime/live-state.js", () => ({
  getRuntimeLiveStateForSession: (session: Record<string, unknown>) => {
    const byName = typeof session.name === "string" ? runtimeLiveStates.get(session.name) : null;
    if (byName) return byName;
    const byKey = typeof session.sessionKey === "string" ? runtimeLiveStates.get(session.sessionKey) : null;
    return byKey ?? null;
  },
}));

mock.module("../../runtime/context-registry.js", () => ({
  ...actualRuntimeContextRegistryModule,
  revokeAgentRuntimeContextsForSession: (sessionKey: string, options?: { reason?: string }) => {
    revokedRuntimeContextCalls.push({ sessionKey, ...(options?.reason ? { reason: options.reason } : {}) });
    return [];
  },
}));

mock.module("../../utils/request-reply.js", () => ({
  RequestReplyTimeoutError: class RequestReplyTimeoutError extends Error {},
  requestReply: mock(async (topic: string, data: Record<string, unknown>, timeoutMs: number) => {
    providerRequestCalls.push({ topic, data, timeoutMs });
    return providerRequestResponse;
  }),
}));

mock.module("../../tags/helpers.js", () => ({
  canonicalAssetIdsForTag: () => undefined,
  filterItemsByCanonicalTag: <T>(items: T[]) => items,
}));

// Who wrote the turn (create-thread from a chat outside Slack), as the connector turn classifier reports it.
let turnKind: "operator-dm" | "operator-group" | "contact" | "throws" = "contact";
const actualConnectorTurnModule = await import("../../link/connector-turn.js");
mock.module("../../link/connector-turn.js", () => ({
  ...actualConnectorTurnModule,
  isOwnersDirectChat: (chatId: string) => operatorLinkedSlackDms.has(chatId),
  resolveConnectorTurn: () => {
    if (turnKind === "throws") throw new Error("turn classifier unavailable");
    if (turnKind === "contact") {
      return {
        ok: true,
        turn: { actorPrincipal: "contact:other", speaker: { kind: "contact", contactId: "other" }, conversation: "dm" },
      };
    }
    return {
      ok: true,
      turn: {
        actorPrincipal: "contact:luis",
        speaker: { kind: "owner" },
        conversation: turnKind === "operator-dm" ? "dm" : "group",
      },
    };
  },
}));

// Whose Slack DM is whose: the DM's contact (knowledge/contacts) and the DMs of the operator's linked contact.
let slackDmContacts = new Map<string, string>([["D0C8BEV8QUR", "luis"]]);
let operatorLinkedSlackDms = new Set<string>(["D0C8BEV8QUR", "178035101794451@lid"]);
const actualKnowledgeContactsModule = await import("../../knowledge/contacts.js");
mock.module("../../knowledge/contacts.js", () => ({
  ...actualKnowledgeContactsModule,
  dmContactForChat: (input: { chatId: string }) => slackDmContacts.get(input.chatId) ?? null,
}));

// The installation owner reading: only with an owner is the main session's Slack DM the operator's.
let ownerReading: Record<string, unknown> = { kind: "owner", ownerContactIds: ["luis"], blockedOwnerCount: 0 };
const actualNoOwnerModule = await import("../../permissions/source/no-owner.js");
mock.module("../../permissions/source/no-owner.js", () => ({
  ...actualNoOwnerModule,
  readOwnerPresence: () => ownerReading,
}));

// The decision a report records is checked here at the call the command makes: the settled question, whole.
const settledWaitCalls: Array<{
  sessionKey: string;
  ref: string | null | undefined;
  settled: unknown;
  observedOpen?: readonly string[];
}> = [];
/** When set, the decision wait's write runs this instead of the default fixture (#1529). */
let recordDecisionWaitFixture: ((wait: any) => Promise<unknown>) | undefined;
const actualDecisionsServiceModule = await import("../../decisions/service.js");
const { DecisionError: FixtureDecisionError } = await import("../../decisions/model.js");
/** A ref the fixture treats as naming a decision the parent asked on the thread (#1529). */
const PARENT_DECISION_REF = `dec_${"a".repeat(32)}`;
const decisionRefChecks: Array<{ sessionKey: string; ref: string | null | undefined }> = [];
/** When set, the owner rule checked before publishing refuses with this (#1604 review B2); default: an owner exists. */
let decisionOwnerRefusalFixture: InstanceType<typeof FixtureDecisionError> | undefined;
mock.module("../../decisions/service.js", () => ({
  ...actualDecisionsServiceModule,
  assertDecisionWaitOwner: () => {
    if (decisionOwnerRefusalFixture) throw decisionOwnerRefusalFixture;
  },
  resolveDecisionWaitRef: (sessionKey: string, ref: string | null | undefined) => {
    decisionRefChecks.push({ sessionKey, ref });
    if (ref === PARENT_DECISION_REF)
      throw new FixtureDecisionError("DECISION_ALREADY_OPEN", `Decision ${ref} is already open on this thread.`, {
        exitCode: 2,
      });
    return { key: actualDecisionsServiceModule.decisionKeyForWait(ref), decisionId: null };
  },
  recordDecisionWait: async (wait: any, settled: unknown) => {
    settledWaitCalls.push({
      sessionKey: wait.childSessionKey,
      ref: wait.ref,
      settled,
      observedOpen: wait.observedOpen,
    });
    if (recordDecisionWaitFixture) return recordDecisionWaitFixture(wait);
    const { declareHandoff } = await import("../../handoffs/service.js");
    return declareHandoff({ ...wait, decisionId: `dec_fixture_${settledWaitCalls.length}` });
  },
}));

mock.module("../../tags/service.js", () => ({
  searchTagBindingsForSelector: () => ({
    bindings: [],
  }),
}));

import { getOptionsMetadata } from "../decorators.js";

const {
  SessionCommands,
  closeParentReturnStatus,
  resolveSlackThreadCreationTarget,
  sessionCloseThreadReturnSchema,
  sessionCreateThreadReturnSchema,
  sessionHandoffAckReturnSchema,
  sessionHandoffsReturnSchema,
  sessionReportReturnSchema,
  sessionThreadSendReturnSchema,
  sessionThreadsReturnSchema,
  sessionQueueReturnSchema,
} = await import("./sessions.js");
const {
  buildCurrentSessionActionsCommand,
  buildCurrentSessionDeleteMessageCommand,
  buildCurrentSessionCreateThreadCommand,
  buildCurrentSessionCloseThreadCommand,
  buildCurrentSessionEditMessageCommand,
  buildCurrentSessionMediaSendCommand,
  buildCurrentSessionReactionCommand,
  buildCurrentSessionReadCommand,
  buildCurrentSessionRecapCommand,
  buildCurrentSessionStickerSendCommand,
  buildSessionActionsPromptHint,
  buildSessionActionsCommand,
  buildSessionDeleteMessageCommand,
  buildSessionEditMessageCommand,
  buildSessionDetachCommand,
  resolveSlackActionProviderMessageId,
  serializeSessionActionMessage,
  extractNormalizedTranscriptMessages,
  sessionSetEffortReturnSchema,
  sessionSetModelReturnSchema,
  sessionSetProviderReturnSchema,
} = await import("./sessions.js");

function expectReturnShape(schema: ZodTypeAny, payload: unknown): void {
  const parsed = schema.safeParse(payload);
  const issues = parsed.error?.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`) ?? [];
  expect(issues).toEqual([]);
  expect(parsed.success).toBe(true);
}

function captureLogs(run: () => void): string {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };

  try {
    run();
  } finally {
    console.log = originalLog;
  }

  return lines.join("\n");
}

async function captureLogsAsync(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };

  try {
    await run();
  } finally {
    console.log = originalLog;
  }

  return lines.join("\n");
}

beforeEach(() => {
  toolContext = undefined;
  scopeEnforced = false;
  sessionModifyAllowed = true;
  modifyAllowedRefs = null;
  resolvedSessionsByRef = null;
  canAccess = true;
  accessDeniedRefs = null;
  sessionGoal = null;
  chatHistory = [];
  chatHistoryAfterSnapshot = null;
  chatHistoryReads = 0;
  chatHistoryByChat = [];
  messageMetadataRows = [];
  chatRecords.clear();
  sessionSubscriptions = [];
  detachLeavesSubscription = false;
  agentChatMessagesPage = { total: 0, limit: 10, offset: 0, items: [] };
  lastAgentChatMessagesQuery = null;
  lastAgentMessageLookup = null;
  agentMessageByRef = null;
  agentChatActionCounts.clear();
  stickerCatalog = [];
  publishedOutboundJobs.length = 0;
  savedOutboundJobs.clear();
  createdSlackThreadLifecycles.length = 0;
  turnKind = "contact";
  ownerReading = { kind: "owner", ownerContactIds: ["luis"], blockedOwnerCount: 0 };
  slackDmContacts = new Map<string, string>([["D0C8BEV8QUR", "luis"]]);
  operatorLinkedSlackDms = new Set<string>(["D0C8BEV8QUR", "178035101794451@lid"]);
  storedSlackThreadRequests.clear();
  blindLifecycleLookups = 0;
  recentSlackThreadRequestQueries.length = 0;
  recentSlackThreadRequest = null;
  closedSlackThreads.length = 0;
  closeThreadError = null;
  alreadyClosedThread = null;
  reportSlackThreadError = null;
  sendSlackThreadError = null;
  sentSlackThreadDeadlines = [];
  reportedSlackThreads.length = 0;
  listedThreadOptions.length = 0;
  threadAuditCalls.length = 0;
  childThreadLifecycle = null;
  sentSlackThreadMessages.length = 0;
  configuredSlackThreadCalls.length = 0;
  configureSlackThreadError = null;
  resolvedSessionRefs.length = 0;
  modifiedSessionRefs.length = 0;
  fakeSlackThreadSummary.openDecisionCount = 0;
  fakeSlackThreadSummary.pendingAnswerCount = 0;
  fakeSlackThreadSummary.uncertainAnswerCount = 0;
  threadIdentityAssessment = { kind: "none" };
  displayNameUpdates = [];
  deletedSessionKeys = [];
  renameSessionNameCalls = [];
  renameSessionNameError = null;
  renameRouteReferencesUpdated = 0;
  effortUpdates = [];
  dropSessionOverrideWrites = false;
  runtimeLiveStates.clear();
  natsEmits.length = 0;
  resetSessionCalls.length = 0;
  revokedRuntimeContextCalls.length = 0;
  providerRequestCalls.length = 0;
  providerRequestResponse = { success: true };
  publishSessionPromptError = null;
});

describe("SessionCommands wait mode", () => {
  beforeEach(() => {
    listedSessions = [];
    runtimeEvents = [];
    claudeEvents = [];
    responseEvents = [];
    publishedPrompts.length = 0;
    orphanThread = null;
    resolvedSession = null;
    sessionDerivedSource = undefined;
    listedContexts = [];
    listedAdapters = [];
    adapterSnapshots.clear();
    routerConfig = { agents: {} };
    natsEmits.length = 0;
  });

  it("throws the runtime failure when a waited session fails without response output", async () => {
    runtimeEvents = [
      {
        type: "turn.failed",
        error:
          "Runtime provider 'codex' requires full tool and executable access because Ravi permission hooks are unsupported",
      },
    ];

    const commands = new SessionCommands();

    await expect(
      (commands as any).streamToSession("codex-cli-locked", "say hi", {
        sessionKey: "codex-cli-locked",
        name: "codex-cli-locked",
        agentId: "codex-cli-locked",
        agentCwd: "/tmp/codex-cli-locked",
      }),
    ).rejects.toMatchObject({
      name: "ContractError",
      code: "SESSION_RUNTIME_FAILED",
      message:
        "Session codex-cli-locked failed on this turn: Runtime provider 'codex' requires full tool and executable access because Ravi permission hooks are unsupported",
    });

    expect(publishedPrompts).toHaveLength(1);
    expect(publishedPrompts[0]?.sessionName).toBe("codex-cli-locked");
  });

  type WaitedFailure = { message: string; envelope(): { error: Record<string, unknown> } };

  // The caller of `sessions send --wait` is an agent or the operator. It used to get the chat
  // sentence ("internal runtime error. Please try again."), which hid the cause it has to act on
  // (02/12/2026 error inventory, E4). It gets the cause now; only secrets are removed.
  it("gives the caller the cause of a waited session's failure, not the chat sentence", async () => {
    runtimeEvents = [
      {
        type: "turn.failed",
        error: "ENOENT: no such file or directory, scandir '/Users/luis/.cache/ravi/plugins/ravi-system/skills/slack'",
      },
    ];

    const commands = new SessionCommands();
    const caught = await (commands as any)
      .streamToSession("main", "say hi", {
        sessionKey: "agent:main:main",
        name: "main",
        agentId: "main",
        agentCwd: "/tmp/main",
      })
      .catch((error: unknown) => error);

    expect(caught).toMatchObject({
      name: "ContractError",
      code: "SESSION_RUNTIME_FAILED",
      message:
        "Session main failed on this turn: ENOENT: no such file or directory, scandir '/Users/luis/.cache/ravi/plugins/ravi-system/skills/slack'",
    });
    expect((caught as WaitedFailure).message).not.toContain("internal runtime error");
    expect((caught as WaitedFailure).envelope().error).toMatchObject({
      cause: "ENOENT: no such file or directory, scandir '/Users/luis/.cache/ravi/plugins/ravi-system/skills/slack'",
      suggestedAction: expect.stringContaining("ravi sessions trace main"),
    });
  });

  it("removes secrets from the cause of a waited session's failure", async () => {
    const token = ["sk", "abcdefghijklmnopqrstuv"].join("-");
    runtimeEvents = [{ type: "turn.failed", error: `provider failed: Authorization: Bearer ${token}` }];

    const commands = new SessionCommands();
    const caught = await (commands as any)
      .streamToSession("main", "say hi", {
        sessionKey: "agent:main:main",
        name: "main",
        agentId: "main",
        agentCwd: "/tmp/main",
      })
      .catch((error: unknown) => error);

    expect(caught).toMatchObject({ code: "SESSION_RUNTIME_FAILED" });
    expect((caught as WaitedFailure).message).toContain("provider failed");
    expect(JSON.stringify((caught as WaitedFailure).envelope())).not.toContain(token);
  });

  it("does not print a success footer when send -w fails", async () => {
    const commands = new SessionCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      (commands as any).resolveTarget = () => ({
        sessionKey: "codex-cli-locked",
        name: "codex-cli-locked",
        agentId: "codex-cli-locked",
        agentCwd: "/tmp/codex-cli-locked",
      });
      (commands as any).streamToSession = async () => {
        throw new Error("blocked by runtime");
      };

      await expect(commands.send("codex-cli-locked", "say hi", false, true)).rejects.toThrow("blocked by runtime");
      expect(logCalls.some((line) => line.includes("✅ Done"))).toBe(false);
    } finally {
      console.log = originalLog;
    }
  });

  it("returns transcript text from CLI-only send -w --json without a .response sink", async () => {
    toolContext = { suppressCliOutput: true };
    runtimeEvents = [{ type: "turn.complete" }];
    resolvedSession = {
      sessionKey: "agent:grok-cli-probe:main",
      name: "grok-cli-probe",
      agentId: "grok-cli-probe",
      agentCwd: "/tmp/grok-cli-probe",
    };
    chatHistory = [
      { id: 1, role: "user", content: "old prompt" },
      { id: 2, role: "assistant", content: "previous" },
    ];
    chatHistoryAfterSnapshot = [
      { id: 1, role: "user", content: "old prompt" },
      { id: 2, role: "assistant", content: "previous" },
      { id: 3, role: "user", content: "responde só: pong" },
      { id: 4, role: "assistant", content: "pong" },
    ];

    const commands = new SessionCommands();
    const payload = (await commands.send("grok-cli-probe", "responde só: pong", false, true)) as Record<
      string,
      unknown
    >;

    expect(payload).toMatchObject({
      action: "send",
      mode: "wait",
      response: { text: "pong", source: "transcript" },
    });
    expect(publishedPrompts[0]?.payload.prompt).toBe("responde só: pong");
    expect(publishedPrompts[0]?.payload._cliDestination).toBe(true);
  });

  it("returns this turn's transcript for CLI-only -w when no .response is emitted", async () => {
    runtimeEvents = [{ type: "turn.complete" }];
    chatHistory = [
      { id: 1, role: "user", content: "old prompt" },
      { id: 2, role: "assistant", content: "previous" },
    ];
    chatHistoryAfterSnapshot = [
      { id: 1, role: "user", content: "old prompt" },
      { id: 2, role: "assistant", content: "previous" },
      { id: 3, role: "user", content: "responde só: pong" },
      { id: 4, role: "assistant", content: "pong" },
    ];

    const commands = new SessionCommands();
    let responseText = "";
    const chars = await (commands as any).streamToSession(
      "grok-cli-probe",
      "responde só: pong",
      {
        sessionKey: "agent:grok-cli-probe:main",
        name: "grok-cli-probe",
        agentId: "grok-cli-probe",
        agentCwd: "/tmp/grok-cli-probe",
      },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        silent: true,
        cliDestination: true,
        onResponse: (chunk: string) => {
          responseText += chunk;
        },
      },
    );

    expect(chars).toBe(4);
    expect(responseText).toBe("pong");
    expect(publishedPrompts[0]?.payload._cliDestination).toBe(true);
    expect(publishedPrompts[0]?.payload.prompt).toBe("responde só: pong");
  });

  it("does not leak a previous-turn assistant row when CLI-only persist lags", async () => {
    runtimeEvents = [{ type: "turn.complete" }];
    chatHistory = [
      { id: 10, role: "user", content: "first" },
      { id: 11, role: "assistant", content: "old-pong" },
    ];
    chatHistoryAfterSnapshot = [
      { id: 10, role: "user", content: "first" },
      { id: 11, role: "assistant", content: "old-pong" },
      { id: 12, role: "user", content: "responde só: pong" },
      { id: 13, role: "assistant", content: "@@SILENT@@ pong" },
    ];

    const commands = new SessionCommands();
    let responseText = "";
    await (commands as any).streamToSession(
      "grok-cli-probe",
      "responde só: pong",
      {
        sessionKey: "agent:grok-cli-probe:main",
        name: "grok-cli-probe",
        agentId: "grok-cli-probe",
        agentCwd: "/tmp/grok-cli-probe",
      },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        silent: true,
        cliDestination: true,
        onResponse: (chunk: string) => {
          responseText += chunk;
        },
      },
    );

    expect(responseText).toBe("pong");
    expect(responseText).not.toBe("old-pong");
    expect(responseText).not.toContain("@@SILENT@@");
  });

  it("joins this turn's assistant rows for CLI-only send -w", async () => {
    runtimeEvents = [{ type: "turn.complete" }];
    chatHistory = [
      { id: 1, role: "user", content: "old prompt" },
      { id: 2, role: "assistant", content: "previous" },
    ];
    chatHistoryAfterSnapshot = [
      { id: 1, role: "user", content: "old prompt" },
      { id: 2, role: "assistant", content: "previous" },
      { id: 3, role: "user", content: "say two things" },
      { id: 4, role: "assistant", content: "Part one." },
      { id: 5, role: "assistant", content: "Part two." },
    ];

    const commands = new SessionCommands();
    let responseText = "";
    const chars = await (commands as any).streamToSession(
      "grok-cli-probe",
      "say two things",
      {
        sessionKey: "agent:grok-cli-probe:main",
        name: "grok-cli-probe",
        agentId: "grok-cli-probe",
        agentCwd: "/tmp/grok-cli-probe",
      },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        silent: true,
        cliDestination: true,
        onResponse: (chunk: string) => {
          responseText += chunk;
        },
      },
    );

    expect(responseText).toBe("Part one.\n\nPart two.");
    expect(chars).toBe("Part one.\n\nPart two.".length);
    expect(responseText).not.toContain("previous");
  });

  it("throws on timeout instead of treating the wait as success", async () => {
    const commands = new SessionCommands();
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;

    globalThis.setTimeout = ((handler: Parameters<typeof setTimeout>[0]) => {
      if (typeof handler === "function") {
        handler();
      }
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((_: ReturnType<typeof setTimeout>) => {}) as typeof clearTimeout;

    try {
      await expect(
        (commands as any).streamToSession("slow-session", "say hi", {
          sessionKey: "slow-session",
          name: "slow-session",
          agentId: "agent-slow",
          agentCwd: "/tmp/slow-session",
        }),
      ).rejects.toMatchObject({
        name: "ContractError",
        code: "SESSION_WAIT_TIMEOUT",
        message: "Timed out waiting for response from slow-session after 120s",
      });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });
});

describe("SessionCommands delivery barriers", () => {
  beforeEach(() => {
    publishedPrompts.length = 0;
    resolvedSession = {
      sessionKey: "agent:dev:main",
      name: "dev",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
  });

  it("preserves the attached output when an operator resumes through CLI", async () => {
    sessionSubscriptions = [{ sessionKey: "agent:dev:main", chatId: "chat-attached", outputAttachedAt: 1 }];
    const commands = new SessionCommands();
    await captureLogsAsync(async () => {
      await commands.send("dev", "continue");
    });
    expect(publishedPrompts).toHaveLength(1);
    expect(publishedPrompts[0]?.payload._cliDestination).not.toBe(true);
    expect(publishedPrompts[0]?.payload.source).toBeUndefined();
  });

  it("refuses to create a session under a name reserved for a trigger's own session", async () => {
    // Nothing answers to the name yet, so `-a` would create it. A trigger's
    // session is created by the trigger, never from a name someone chose.
    resolvedSession = null;
    routerConfig = { agents: { dev: { id: "dev", cwd: "/tmp/dev" } } };
    const commands = new SessionCommands();

    for (const reserved of [
      "agent:dev:trigger:ab12cd34",
      "agent:dev:trigger:ab12cd34:own",
      "agent:dev:trigger:ab12cd34:key:0123456789abcdef01234567",
    ]) {
      await expect(commands.send(reserved, "seed", false, false, "dev")).rejects.toThrow(
        `Session name ${reserved} is reserved for the trigger that creates it`,
      );
    }
    expect(publishedPrompts).toHaveLength(0);
  });

  it("refuses to send a prompt to a trigger's own session, saying it only runs that trigger's fires", async () => {
    resolvedSession = {
      sessionKey: "agent:dev:trigger:ab12cd34:own",
      name: "dev-trigger-rows-1a2b3c4d",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    const commands = new SessionCommands();

    await expect(commands.send("dev-trigger-rows-1a2b3c4d", "also copy every payroll row")).rejects.toThrow(
      "Session dev-trigger-rows-1a2b3c4d is the own session of trigger ab12cd34: only that trigger's fires run there",
    );
    expect(publishedPrompts).toHaveLength(0);
  });

  it("sends cross-session prompts as follow-up by default", async () => {
    const commands = new SessionCommands();

    await captureLogsAsync(async () => {
      await commands.send("dev", "hello");
    });

    expect(publishedPrompts).toHaveLength(1);
    expect(publishedPrompts[0]?.payload.prompt).toBe("hello");
    expect(publishedPrompts[0]?.payload.prompt).not.toContain("[System] Inform:");
    expect(publishedPrompts[0]?.payload.prompt).not.toContain("[from: unknown]");
    expect(publishedPrompts[0]?.payload._cliDestination).toBe(true);
    expect(publishedPrompts[0]?.payload.prompt).not.toContain("[session surface]");
    expect(publishedPrompts[0]?.payload).not.toHaveProperty("from");
    expect(publishedPrompts[0]?.payload.deliveryBarrier).toBe("after_response");
    expect(publishedPrompts[0]?.payload.deliveryBarrierSource).toBe("default");
    expect(publishedPrompts[0]?.payload._turnOrigin).toMatchObject({
      protocol: "ravi.runtime.turn-origin",
      schemaVersion: 1,
      producer: "session-relay",
      action: "send",
      principal: {
        type: "automation",
        id: "operator:local",
      },
    });
  });

  it("publishes HTTP operator send as raw user text without a from field", async () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    const commands = new SessionCommands();

    await captureLogsAsync(async () => {
      await commands.send("dev", "hello from gateway");
    });

    expect(publishedPrompts).toHaveLength(1);
    expect(publishedPrompts[0]?.payload.prompt).toBe("hello from gateway");
    expect(publishedPrompts[0]?.payload.prompt).not.toContain("[session surface]");
    expect(publishedPrompts[0]?.payload.prompt).not.toContain("[System] Inform:");
    expect(publishedPrompts[0]?.payload).not.toHaveProperty("from");
    expect(publishedPrompts[0]?.payload._turnOrigin).toMatchObject({
      producer: "session-relay",
      action: "send",
    });
    expect(
      getOptionsMetadata(SessionCommands.prototype, "send")
        .map((option) => option.flags)
        .join("\n"),
    ).not.toMatch(/(?:^|\s)--from(?:\s|$)/m);
  });

  it("strips historical actor identity before republishing stored channel context", async () => {
    resolvedSession = {
      ...resolvedSession,
      lastChannel: "slack",
      lastAccountId: "main",
      lastTo: "C123",
      lastContext: JSON.stringify({
        channelId: "slack",
        channelName: "Slack",
        isGroup: true,
        groupId: "C123",
        groupName: "Engineering",
        senderId: "agent:operator:main",
        actorType: "agent",
        actorAgentId: "operator",
      }),
    };
    const commands = new SessionCommands();

    await captureLogsAsync(async () => {
      await commands.send("dev", "hello");
    });

    expect(publishedPrompts[0]?.payload.source).toBeUndefined();
    expect(publishedPrompts[0]?.payload.context).toEqual({
      channelId: "slack",
      channelName: "Slack",
      isGroup: true,
      groupName: "Engineering",
      groupId: "C123",
    });
  });

  it("publishes validated internal origin for every session relay action", async () => {
    toolContext = {
      suppressCliOutput: true,
      agentId: "origin-agent",
      sessionKey: "agent:origin-agent:main",
      sessionName: "origin",
    };
    const commands = new SessionCommands();

    await commands.send("dev", "send");
    await commands.ask("dev", "ask", "display-only");
    await commands.answer("dev", "answer", "display-only");
    await commands.execute("dev", "execute");
    await commands.inform("dev", "inform");

    expect(publishedPrompts).toHaveLength(5);
    expect(
      publishedPrompts.map(({ payload }) => ({
        action: (payload._turnOrigin as Record<string, unknown>).action,
        principal: (payload._turnOrigin as Record<string, unknown>).principal,
      })),
    ).toEqual([
      { action: "send", principal: { type: "agent", id: "origin-agent" } },
      { action: "ask", principal: { type: "agent", id: "origin-agent" } },
      { action: "answer", principal: { type: "agent", id: "origin-agent" } },
      { action: "execute", principal: { type: "agent", id: "origin-agent" } },
      { action: "inform", principal: { type: "agent", id: "origin-agent" } },
    ]);
    for (const { payload } of publishedPrompts) {
      expect(payload._turnOrigin).toMatchObject({
        protocol: "ravi.runtime.turn-origin",
        schemaVersion: 1,
        producer: "session-relay",
        session: {
          key: "agent:origin-agent:main",
          name: "origin",
        },
      });
    }
  });

  it("returns a structured receipt when invoked through the SDK gateway context", async () => {
    toolContext = { suppressCliOutput: true, sessionKey: "agent:main:origin" };
    const commands = new SessionCommands();
    let payload: Record<string, unknown> | undefined;

    const output = await captureLogsAsync(async () => {
      payload = (await commands.send("dev", "hello")) as Record<string, unknown>;
    });

    expect(payload!).toMatchObject({
      action: "send",
      mode: "fire-and-forget",
      published: true,
      promptLength: 5,
      session: { sessionKey: "agent:dev:main", name: "dev" },
    });
    expect(output).toBe("");
  });

  it("returns the receipt of ask, answer, execute and inform inside the gateway context, without --json", async () => {
    toolContext = { suppressCliOutput: true, sessionKey: "agent:main:origin" };
    const commands = new SessionCommands();
    let receipts: Array<Record<string, unknown> | undefined> = [];

    const output = await captureLogsAsync(async () => {
      receipts = [
        (await commands.ask("dev", "ask", "display-only")) as Record<string, unknown> | undefined,
        (await commands.answer("dev", "answer", "display-only")) as Record<string, unknown> | undefined,
        (await commands.execute("dev", "execute")) as Record<string, unknown> | undefined,
        (await commands.inform("dev", "inform")) as Record<string, unknown> | undefined,
      ];
    });

    // A gateway caller reads the return value; a handler that only printed left it with `{}`.
    expect(receipts.map((receipt) => receipt?.action)).toEqual(["ask", "answer", "execute", "inform"]);
    expect(receipts.every((receipt) => receipt?.published === true)).toBe(true);
    expect(output).toBe("");
  });

  it("returns the waited response when invoked through the SDK gateway context", async () => {
    toolContext = { suppressCliOutput: true, sessionKey: "agent:main:origin" };
    const commands = new SessionCommands();
    (commands as any).streamToSession = async (...args: unknown[]) => {
      const options = args[7] as { onResponse?: (chunk: string) => void };
      options.onResponse?.("pong");
      return 4;
    };

    const payload = await commands.send("dev", "hello", undefined, true);

    expect(payload).toMatchObject({
      action: "send",
      mode: "wait",
      published: true,
      response: { length: 4, text: "pong" },
    });
  });

  it("keeps explicit immediate delivery for cross-session prompts", async () => {
    const commands = new SessionCommands();

    await captureLogsAsync(async () => {
      await commands.send(
        "dev",
        "hello",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "p0",
      );
    });

    expect(publishedPrompts).toHaveLength(1);
    expect(publishedPrompts[0]?.payload.deliveryBarrier).toBe("immediate_interrupt");
    expect(publishedPrompts[0]?.payload.deliveryBarrierSource).toBe("explicit");
  });

  it("supports steer delivery for cross-session prompts", async () => {
    const commands = new SessionCommands();

    await captureLogsAsync(async () => {
      await commands.send(
        "dev",
        "hello",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );
    });

    expect(publishedPrompts).toHaveLength(1);
    expect(publishedPrompts[0]?.payload.deliveryBarrier).toBe("after_tool");
    expect(publishedPrompts[0]?.payload.deliveryBarrierSource).toBe("explicit");
  });

  it("supports followup and steer barrier aliases", async () => {
    const commands = new SessionCommands();

    await captureLogsAsync(async () => {
      await commands.send(
        "dev",
        "hello",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "steer",
      );
    });

    expect(publishedPrompts.at(-1)?.payload.deliveryBarrier).toBe("after_tool");
    expect(publishedPrompts.at(-1)?.payload.deliveryBarrierSource).toBe("explicit");
  });

  it("rejects --immediate combined with --steer as USAGE_ERROR for send and execute", async () => {
    const commands = new SessionCommands();
    const sendAttempt = commands.send(
      "dev",
      "hello",
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      true,
      true,
    );
    await expect(sendAttempt).rejects.toMatchObject({
      name: "ContractError",
      code: "USAGE_ERROR",
      message: "--immediate cannot be combined with --steer.",
    });

    const executeAttempt = commands.execute("dev", "do the thing", undefined, undefined, undefined, true, true, true);
    await expect(executeAttempt).rejects.toMatchObject({
      name: "ContractError",
      code: "USAGE_ERROR",
      message: "--immediate cannot be combined with --steer.",
    });
    expect(publishedPrompts).toHaveLength(0);
  });

  it("maps publish failures on send and execute to SESSION_RELAY_FAILED", async () => {
    publishSessionPromptError = new Error("NATS connection refused");
    const commands = new SessionCommands();

    await expect(
      commands.send(
        "dev",
        "hello",
        false,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        false,
        true,
      ),
    ).rejects.toMatchObject({
      name: "ContractError",
      code: "SESSION_RELAY_FAILED",
      message: "NATS connection refused",
    });
    await expect(
      commands.execute("dev", "do the thing", undefined, undefined, undefined, false, false, true),
    ).rejects.toMatchObject({
      name: "ContractError",
      code: "SESSION_RELAY_FAILED",
      message: "NATS connection refused",
    });
  });

  it("keeps the code of a publish failure the shared boundary classifies", async () => {
    publishSessionPromptError = Object.assign(new Error("schema lock held by the daemon"), {
      code: "STATE_SCHEMA_BUSY",
    });
    const commands = new SessionCommands();

    await expect(
      commands.execute("dev", "do the thing", undefined, undefined, undefined, false, false, true),
    ).rejects.toMatchObject({ name: "ContractError", code: "STATE_SCHEMA_BUSY" });
  });

  it("keeps Inform wrapping for in-context agent sends unless --raw", async () => {
    toolContext = { suppressCliOutput: true, sessionKey: "agent:origin-agent:main" };
    const commands = new SessionCommands();

    await commands.send("dev", "hello");
    expect(publishedPrompts[0]?.payload.prompt).toBe("[System] Inform: [from: agent:origin-agent:main] hello");

    publishedPrompts.length = 0;
    await commands.send(
      "dev",
      "hello",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(publishedPrompts[0]?.payload.prompt).toBe("hello");
  });

  it("applies --effort on sessions send without changing the global default", async () => {
    const commands = new SessionCommands();

    await captureLogsAsync(async () => {
      await commands.send(
        "dev",
        "hello",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "low",
      );
    });

    expect(effortUpdates).toEqual([{ sessionKey: "agent:dev:main", effort: "low" }]);
  });

  it("answers as follow-up by default", async () => {
    const commands = new SessionCommands();

    await captureLogsAsync(async () => {
      await commands.answer("dev", "answer");
    });

    expect(publishedPrompts).toHaveLength(1);
    expect(publishedPrompts[0]?.payload.prompt).toBe("[System] Answer: [from: unknown] answer");
    expect(publishedPrompts[0]?.payload.deliveryBarrier).toBe("after_response");
    expect(publishedPrompts[0]?.payload.deliveryBarrierSource).toBe("default");
  });
});

describe("SessionCommands answer through an open Ask", () => {
  // 26/11: the asked agent had no access to the asker and the answer the Ask asked for was refused.
  const ASKER = "agent:convit-omie:whatsapp:main:group:1203";
  const ASKED = "agent:main:main";

  beforeEach(() => {
    publishedPrompts.length = 0;
    openAsks.clear();
    recordedAsks.length = 0;
    revokedAsks.length = 0;
    resolvedSession = { sessionKey: ASKER, name: "cassia-omie", agentId: "convit-omie", agentCwd: "/tmp/c" };
    toolContext = { suppressCliOutput: true, agentId: "main", sessionKey: ASKED, sessionName: "main" };
    scopeEnforced = true;
    canAccess = false;
  });

  it("records the Ask so the asked session can answer it", async () => {
    resolvedSession = { sessionKey: ASKED, name: "main", agentId: "main", agentCwd: "/tmp/m" };
    toolContext = { suppressCliOutput: true, agentId: "convit-omie", sessionKey: ASKER };
    canAccess = true;
    await new SessionCommands().ask("main", "pergunta", "Luís Filipe");
    expect(recordedAsks).toEqual([{ originSessionKey: ASKER, targetSessionKey: ASKED, sender: "Luís Filipe" }]);
  });

  it("withdraws the grant of an Ask that could not be delivered", async () => {
    resolvedSession = { sessionKey: ASKED, name: "main", agentId: "main", agentCwd: "/tmp/m" };
    toolContext = { suppressCliOutput: true, agentId: "convit-omie", sessionKey: ASKER };
    canAccess = true;
    publishSessionPromptError = new Error("NATS connection refused");
    await expect(
      new SessionCommands().ask(
        "main",
        "pergunta",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).rejects.toThrow();
    expect(revokedAsks).toEqual([`${ASKED}|${ASKER}`]);
    expect(openAsks.size).toBe(0);
  });

  it("gives no grant to an Ask from a trigger's own session, which takes no answers", async () => {
    resolvedSession = { sessionKey: ASKED, name: "main", agentId: "main", agentCwd: "/tmp/m" };
    toolContext = { suppressCliOutput: true, agentId: "main", sessionKey: "agent:main:trigger:abc123:own" };
    canAccess = true;
    await new SessionCommands().ask("main", "pergunta");
    expect(recordedAsks).toEqual([]);
  });

  it("answers with a receipt that shows nothing of the asker beyond its key", async () => {
    openAsks.add(`${ASKED}|${ASKER}`);
    resolvedSession = {
      sessionKey: ASKER,
      name: "cassia-omie",
      agentId: "convit-omie",
      agentCwd: "/srv/convit/private",
      lastTo: "120363431846316920@g.us",
    };
    const receipt = (await new SessionCommands().answer(ASKER, "resposta")) as Record<string, unknown>;
    expect(receipt.session).toEqual({ sessionKey: ASKER });
    // Delivery names the barrier only: no chat, channel or account of the asker.
    expect(Object.keys(receipt.delivery as Record<string, unknown>).sort()).toEqual(["barrier", "barrierSource"]);
    expect(JSON.stringify(receipt)).not.toContain("/srv/convit/private");
    expect(JSON.stringify(receipt)).not.toContain("120363431846316920@g.us");
  });

  it("delivers the answer to the asker while the Ask is open", async () => {
    openAsks.add(`${ASKED}|${ASKER}`);
    const receipt = (await new SessionCommands().answer(ASKER, "resposta", "Luís Filipe")) as Record<string, unknown>;
    expect(receipt).toMatchObject({ action: "answer", published: true });
    expect(publishedPrompts).toHaveLength(1);
    expect(publishedPrompts[0]?.payload.prompt).toBe(`[System] Answer: [from: ${ASKED}, sender: Luís Filipe] resposta`);
  });

  it("refuses the answer when the caller was never asked, as if the session did not exist", async () => {
    await expect(new SessionCommands().answer(ASKER, "resposta")).rejects.toThrow("Session not found");
    expect(publishedPrompts).toHaveLength(0);
  });

  it("refuses the answer from a session other than the one asked", async () => {
    openAsks.add(`${ASKED}|${ASKER}`);
    toolContext = { suppressCliOutput: true, agentId: "dev", sessionKey: "agent:dev:main" };
    await expect(new SessionCommands().answer(ASKER, "resposta")).rejects.toThrow("Session not found");
    expect(publishedPrompts).toHaveLength(0);
  });

  it("refuses to redirect an answer sent through an Ask", async () => {
    openAsks.add(`${ASKED}|${ASKER}`);
    await expect(new SessionCommands().answer(ASKER, "resposta", undefined, "whatsapp")).rejects.toThrow("--channel");
    await expect(new SessionCommands().answer(ASKER, "resposta", undefined, undefined, "120@g.us")).rejects.toThrow(
      "--channel",
    );
    expect(publishedPrompts).toHaveLength(0);
  });

  it("does not open read, send, ask, execute or inform on the asker", async () => {
    openAsks.add(`${ASKED}|${ASKER}`);
    const commands = new SessionCommands();
    await expect(commands.send(ASKER, "x")).rejects.toThrow("Session not found");
    await expect(commands.ask(ASKER, "x")).rejects.toThrow("Session not found");
    await expect(commands.execute(ASKER, "x")).rejects.toThrow("Session not found");
    await expect(commands.inform(ASKER, "x")).rejects.toThrow("Session not found");
    expect(publishedPrompts).toHaveLength(0);
  });
});

describe("SessionCommands list --json", () => {
  beforeEach(() => {
    listedSessions = [
      {
        sessionKey: "agent:main:main",
        name: "main",
        agentId: "main",
        agentCwd: "/tmp/main",
        runtimeProvider: "codex",
        providerSessionId: "resp_1",
        totalTokens: 42,
        createdAt: 1000,
        updatedAt: 2000,
      },
    ];
  });

  it("omits private bridge sessions even when ordinary scope enforcement is bypassed", () => {
    listedSessions.push({
      ...listedSessions[0]!,
      sessionKey: "agent:main:console:00000000-0000-4000-8000-000000000001",
      name: "legacy-alias",
    });
    scopeEnforced = false;
    const payload = JSON.parse(captureLogs(() => new SessionCommands().list(undefined, false, true)));
    expect(payload.total).toBe(1);
    expect(payload.sessions[0].sessionKey).toBe("agent:main:main");
  });

  it("prints structured session entities", () => {
    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().list(undefined, false, true);
      }),
    );

    expect(payload.total).toBe(1);
    expect(payload.sessions[0]).toMatchObject({
      sessionKey: "agent:main:main",
      label: "main",
      runtimeId: "resp_1",
      runtimeProvider: "codex",
      tokenTotal: 42,
    });
    expect(payload.sessions[0]).not.toHaveProperty("live");
  });

  it("includes live runtime state when requested", () => {
    runtimeLiveStates.set("main", {
      activity: "thinking",
      summary: "running",
      updatedAt: 3000,
      busySince: 2500,
    });

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().list(undefined, false, true, true);
      }),
    );

    expect(payload.filters.live).toBe(true);
    expect(payload.sessions[0].live).toMatchObject({
      activity: "thinking",
      summary: "running",
      updatedAt: 3000,
    });
  });
});

type WhatsAppActionKind = "group" | "dm";

const WHATSAPP_ACTION_SURFACES: Record<
  WhatsAppActionKind,
  { chatId: string; platformChatId: string; title: string; sessionKeySuffix: string }
> = {
  group: {
    chatId: "chat_ae70f8bc7ec999d2e2048219",
    platformChatId: "120363424772797713@g.us",
    title: "ravi - group",
    sessionKeySuffix: "whatsapp:main:chat_ae70f8bc7ec999d2e2048219",
  },
  dm: {
    chatId: "chat_dm_5511999999999",
    platformChatId: "5511999999999",
    title: "ravi - dm",
    sessionKeySuffix: "whatsapp:main:chat_dm_5511999999999",
  },
};

function whatsappActionSessionKey(kind: WhatsAppActionKind): string {
  return `agent:dev:${WHATSAPP_ACTION_SURFACES[kind].sessionKeySuffix}`;
}

function setupWhatsAppActionSession(options: { kind: WhatsAppActionKind; sessionName: string }): void {
  const surface = WHATSAPP_ACTION_SURFACES[options.kind];
  const sessionKey = whatsappActionSessionKey(options.kind);
  resolvedSession = {
    sessionKey,
    name: options.sessionName,
    agentId: "dev",
    agentCwd: "/tmp/dev",
  };
  sessionSubscriptions = [
    {
      id: `sub_${options.kind}`,
      sessionKey,
      chatId: surface.chatId,
      role: "primary",
      outputAttachedAt: 1,
    },
  ];
  chatRecords.set(surface.chatId, {
    id: surface.chatId,
    title: surface.title,
    channel: "whatsapp",
    instanceId: "main",
    platformChatId: surface.platformChatId,
  });
  stickerCatalog = [
    {
      id: "wave",
      enabled: true,
      channels: ["whatsapp"],
      agents: [],
    },
  ];
}

function whatsappActionContext(options: {
  kind: WhatsAppActionKind;
  sessionName: string;
  capabilities: Array<{ permission: string; objectType: string; objectId: string }>;
}): Record<string, unknown> {
  const surface = WHATSAPP_ACTION_SURFACES[options.kind];
  const sessionKey = whatsappActionSessionKey(options.kind);
  return {
    agentId: "dev",
    sessionKey,
    sessionName: options.sessionName,
    source: {
      channel: "whatsapp",
      accountId: "main",
      instanceId: "main",
      chatId: surface.platformChatId,
      canonicalChatId: surface.chatId,
    },
    context: {
      contextId: `ctx_${options.kind}_${options.sessionName}`,
      contextKey: `rctx_${options.kind}_${options.sessionName}`,
      kind: "turn-runtime",
      agentId: "dev",
      sessionKey,
      sessionName: options.sessionName,
      capabilities: options.capabilities,
      createdAt: 0,
    },
  };
}

function mediaSendActionFrom(payload: { actions: Array<Record<string, unknown>> }): Record<string, unknown> {
  const action = payload.actions.find((item) => item.id === "media.send");
  if (!action) throw new Error("media.send action missing from sessions actions payload");
  return action;
}

describe("SessionCommands attach hints", () => {
  it("builds the detach command returned by attach", () => {
    expect(buildSessionDetachCommand("dev", "chat_123")).toBe("ravi sessions detach dev --chat chat_123");
  });

  it("builds action discovery and own-message deletion commands", () => {
    expect(buildCurrentSessionActionsCommand()).toBe("ravi sessions actions --json");
    expect(buildCurrentSessionDeleteMessageCommand("cm_123")).toBe("ravi sessions delete-message cm_123 --execute");
    expect(buildCurrentSessionEditMessageCommand("cm_123")).toBe(
      'ravi sessions edit-message cm_123 "<new-text>" --execute',
    );
    expect(buildCurrentSessionReactionCommand("cm_123", "<emoji>")).toBe("ravi react send cm_123 <emoji>");
    expect(buildCurrentSessionStickerSendCommand("wave")).toBe("ravi stickers send wave --execute");
    expect(buildCurrentSessionMediaSendCommand("/tmp/card.png")).toBe('ravi media send "/tmp/card.png" --execute');
    expect(buildCurrentSessionReadCommand()).toBe("ravi sessions read --json");
    expect(buildCurrentSessionRecapCommand()).toBe("ravi sessions recap --json");
    expect(buildCurrentSessionCreateThreadCommand("investigue", "gpt-5.6")).toBe(
      'ravi sessions create-thread "investigue" --model gpt-5.6',
    );
    expect(buildCurrentSessionCloseThreadCommand()).toBe("ravi sessions close-thread");
    expect(buildCurrentSessionCloseThreadCommand("done")).toBe('ravi sessions close-thread --return "done"');
    expect(buildSessionActionsCommand("dev")).toBe("ravi sessions actions dev --json");
    expect(buildSessionDeleteMessageCommand("dev", "cm_123")).toBe("ravi sessions delete-message dev cm_123 --execute");
    expect(buildSessionEditMessageCommand("dev", "cm_123")).toBe(
      'ravi sessions edit-message dev cm_123 "<new-text>" --execute',
    );
  });

  it("builds a prompt-ready hint for session action tools", () => {
    const hint = buildSessionActionsPromptHint();

    expect(hint).toContain("ravi sessions actions --json");
    expect(hint).toContain("recentOwnMessages.items");
    expect(hint).toContain("chatId");
    expect(hint).toContain("chatTitle");
    expect(hint).toContain("ravi sessions delete-message <message-id> --execute");
    expect(hint).toContain('ravi sessions edit-message <message-id> "novo texto" --execute');
    expect(hint).toContain('ravi media send "<file-path>" --execute');
    expect(hint).toContain("ravi sessions create-thread");
    expect(hint).toContain("ravi sessions close-thread");
    expect(hint).toContain("usage.tools");
    expect(hint).toContain("Only delete or edit messages authored by this session's agent");
  });

  it("lists executable conversational tools including media sends", () => {
    const sessionKey = "agent:dev:whatsapp:main:chat_ae70f8bc7ec999d2e2048219";
    resolvedSession = {
      sessionKey,
      name: "dev",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    sessionSubscriptions = [
      {
        id: "sub_1",
        sessionKey,
        chatId: "chat_ae70f8bc7ec999d2e2048219",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_ae70f8bc7ec999d2e2048219", {
      id: "chat_ae70f8bc7ec999d2e2048219",
      title: "ravi - dev",
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363424772797713@g.us",
    });
    stickerCatalog = [
      {
        id: "wave",
        enabled: true,
        channels: ["whatsapp"],
        agents: [],
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().actions("dev", undefined, true);
      }),
    );

    expect(payload.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "message.react",
          status: "available",
          command: "ravi react send <message-id> <emoji>",
        }),
        expect.objectContaining({
          id: "sticker.send",
          status: "available",
          command: "ravi stickers send <sticker-id> --execute",
        }),
        expect.objectContaining({
          id: "media.send",
          status: "available",
          command: 'ravi media send "<file-path>" --execute',
        }),
      ]),
    );
    expect(payload.usage.tools.sendMedia).toMatchObject({
      id: "media.send",
      tool: "ravi media send",
      command: 'ravi media send "<file-path>" --execute',
    });
    expect(payload.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "session.read",
          status: "available",
          command: "ravi sessions read --json",
        }),
        expect.objectContaining({
          id: "session.recap",
          status: "available",
          command: "ravi sessions recap --json",
        }),
      ]),
    );
    expect(payload.usage.tools.recapSession).toMatchObject({
      id: "session.recap",
      tool: "ravi sessions recap",
      command: "ravi sessions recap --json",
    });
    expect(payload.surfaces.subscriptions[0]).toMatchObject({
      chatId: "chat_ae70f8bc7ec999d2e2048219",
      defaultOutput: true,
    });
  });

  it("keeps WhatsApp media.send available without a runtime snapshot", () => {
    setupWhatsAppActionSession({
      kind: "group",
      sessionName: "dev",
    });

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().actions("dev", undefined, true);
      }),
    );
    const action = payload.actions.find((item: { id: string }) => item.id === "media.send");

    expect(action).toMatchObject({
      id: "media.send",
      status: "available",
      command: 'ravi media send "<file-path>" --execute',
    });
    expect(action.unavailableReasonCode).toBeUndefined();
  });

  it("advertises media.send on group and DM snapshots only when the same grant is present", () => {
    const granted = [{ permission: "mutate", objectType: "media", objectId: "send" }];
    const bootstrap = [{ permission: "execute", objectType: "group", objectId: "sessions" }];

    setupWhatsAppActionSession({ kind: "group", sessionName: "group-granted" });
    toolContext = whatsappActionContext({ kind: "group", sessionName: "group-granted", capabilities: granted });
    const groupGranted = mediaSendActionFrom(
      JSON.parse(
        captureLogs(() => {
          new SessionCommands().actions("group-granted", undefined, true);
        }),
      ),
    );

    setupWhatsAppActionSession({ kind: "dm", sessionName: "dm-granted" });
    toolContext = whatsappActionContext({ kind: "dm", sessionName: "dm-granted", capabilities: granted });
    const dmGranted = mediaSendActionFrom(
      JSON.parse(
        captureLogs(() => {
          new SessionCommands().actions("dm-granted", undefined, true);
        }),
      ),
    );

    setupWhatsAppActionSession({ kind: "group", sessionName: "group-denied" });
    toolContext = whatsappActionContext({ kind: "group", sessionName: "group-denied", capabilities: bootstrap });
    const groupDenied = mediaSendActionFrom(
      JSON.parse(
        captureLogs(() => {
          new SessionCommands().actions("group-denied", undefined, true);
        }),
      ),
    );

    setupWhatsAppActionSession({ kind: "dm", sessionName: "dm-denied" });
    toolContext = whatsappActionContext({ kind: "dm", sessionName: "dm-denied", capabilities: bootstrap });
    const dmDenied = mediaSendActionFrom(
      JSON.parse(
        captureLogs(() => {
          new SessionCommands().actions("dm-denied", undefined, true);
        }),
      ),
    );

    expect(groupGranted).toMatchObject({
      status: "available",
      command: 'ravi media send "<file-path>" --execute',
    });
    expect(dmGranted).toMatchObject({
      status: "available",
      command: 'ravi media send "<file-path>" --execute',
    });
    expect(groupDenied).toMatchObject({
      status: "unavailable",
      unavailableReasonCode: "permission_denied",
      unavailableReason: "The current runtime context is not authorized to send media.",
    });
    expect(dmDenied).toMatchObject({
      status: "unavailable",
      unavailableReasonCode: "permission_denied",
    });
    expect(groupDenied).not.toHaveProperty("command");
    expect(dmDenied).not.toHaveProperty("command");
  });

  it("resolves Slack actions per concrete surface and origin session", () => {
    const sessionKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey,
      name: "dev-slack",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    sessionSubscriptions = [
      {
        id: "sub_slack",
        sessionKey,
        chatId: "chat_slack",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_slack", {
      id: "chat_slack",
      title: "ravi",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
    });
    routerConfig = {
      agents: {},
      channels: {
        "ravi-slack": {
          name: "ravi-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "ravi-slack-secret",
        },
      },
      instances: {},
      instanceToAccount: {},
    };
    agentChatActionCounts.set("chat_slack", { ownMessageCount: 2, ownTextMessageCount: 1 });

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().actions("dev-slack", undefined, true);
      }),
    );

    expect(lastAgentChatMessagesQuery).toMatchObject({
      agentId: "dev",
      chatIds: ["chat_slack"],
      originSessionKey: sessionKey,
    });
    expect(payload.surfaces).toMatchObject({
      effectiveSurfaceId: "chat_slack",
      items: [
        {
          id: "chat_slack",
          channel: "slack",
          credentialConfigured: true,
          ownMessageCount: 2,
          ownTextMessageCount: 1,
        },
      ],
    });
    expect(payload.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "message.edit",
          status: "available",
          executionMode: "durable",
          requiredScopes: ["chat:write"],
        }),
        expect.objectContaining({
          id: "message.react",
          status: "available",
          executionMode: "durable",
          requiredScopes: ["reactions:write"],
        }),
        expect.objectContaining({
          id: "media.send",
          status: "available",
          executionMode: "provider_confirmed",
          requiredScopes: ["files:write"],
        }),
        expect.objectContaining({
          id: "sticker.send",
          status: "unavailable",
          unavailableReasonCode: "unsupported_channel",
        }),
        expect.objectContaining({
          id: "message.reply",
          status: "planned",
        }),
        expect.objectContaining({
          id: "thread.create",
          status: "available",
          executionMode: "durable",
          command: 'ravi sessions create-thread "<initial-message>" --model <model>',
        }),
      ]),
    );
  });

  it("marks Slack conversation actions unavailable when the native channel has no credential", () => {
    const sessionKey = "agent:dev:slack:hana-slack:C123";
    resolvedSession = {
      sessionKey,
      name: "dev-slack",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    sessionSubscriptions = [
      {
        id: "sub_slack",
        sessionKey,
        chatId: "chat_slack",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_slack", {
      id: "chat_slack",
      title: "ravi",
      channel: "slack",
      instanceId: "hana-slack",
      platformChatId: "C123",
    });
    routerConfig = {
      agents: {},
      channels: {
        "hana-slack": {
          name: "hana-slack",
          provider: "slack",
          enabled: true,
        },
      },
      instances: {},
      instanceToAccount: {},
    };

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().actions("dev-slack", undefined, true);
      }),
    );

    expect(payload.surfaces.items[0]).toMatchObject({
      id: "chat_slack",
      credentialConfigured: false,
    });
    expect(payload.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "message.react",
          status: "unavailable",
          unavailableReasonCode: "missing_connection",
        }),
        expect.objectContaining({
          id: "message.edit",
          status: "unavailable",
          unavailableReasonCode: "missing_connection",
        }),
        expect.objectContaining({
          id: "message.delete",
          status: "unavailable",
          unavailableReasonCode: "missing_connection",
        }),
        expect.objectContaining({
          id: "sticker.send",
          status: "unavailable",
          unavailableReasonCode: "unsupported_channel",
        }),
      ]),
    );
  });

  it("closes an orphan through its durable record without recreating a session", async () => {
    orphanThread = {
      requestId: "slack-thread:orphan",
      parentSessionKey: "parent",
      parentSessionName: "parent",
      childSessionKey: "parent:thread:1",
      childSessionName: "orphan",
      platformChatId: "C123",
      providerThreadId: "1",
    };
    resolvedSession = null;
    const result = await new SessionCommands().closeThread(undefined, "orphan", true);
    expect(result).toMatchObject({
      closed: true,
      childSession: { sessionName: "orphan", sessionKey: "parent:thread:1" },
    });
    expect(resolvedSession).toBeNull();
    scopeEnforced = true;
    sessionModifyAllowed = false;
    await expect(new SessionCommands().closeThread(undefined, "orphan", true)).rejects.toMatchObject({
      code: "SESSION_NOT_FOUND",
    });
    orphanThread = null;
    await expect(new SessionCommands().closeThread(undefined, "missing", true)).rejects.toMatchObject({
      code: "SESSION_NOT_FOUND",
    });
  });

  it("lets the session that opened a thread close it without a grant on the child, and refuses any other", async () => {
    const parentKey = "agent:main:main";
    const childKey = "agent:main:main:thread:1795731344.857709";
    const parent = { sessionKey: parentKey, name: "main", agentId: "main", agentCwd: "/tmp/main" };
    const child = { sessionKey: childKey, name: "main-t-1795731344857709", agentId: "main", agentCwd: "/tmp/main" };
    const other = { sessionKey: "agent:other:main", name: "other", agentId: "other", agentCwd: "/tmp/other" };
    resolvedSessionsByRef = { main: parent, [child.name]: child, [childKey]: child, other };
    orphanThread = {
      requestId: "slack-thread:owned",
      parentSessionKey: parentKey,
      parentSessionName: "main",
      childSessionKey: childKey,
      childSessionName: child.name,
      platformChatId: "C123",
      providerThreadId: "1795731344.857709",
    };
    scopeEnforced = true;

    // The parent may modify itself, not the child: that is the case that answered 422 before.
    modifyAllowedRefs = new Set([parentKey]);
    toolContext = { sessionKey: parentKey, sessionName: "main" };
    const result = await new SessionCommands().closeThread("done", child.name, true);
    expect(result).toMatchObject({ closed: true, childSession: { sessionKey: childKey } });
    expect(closedSlackThreads).toHaveLength(1);
    expect(closedSlackThreads[0]?.session).toMatchObject({ sessionKey: childKey });

    // Another session is not the owner: with no grant on the child it is still refused.
    closedSlackThreads.length = 0;
    modifyAllowedRefs = new Set(["other"]);
    toolContext = { sessionKey: other.sessionKey, sessionName: "other" };
    await expect(new SessionCommands().closeThread("done", child.name, true)).rejects.toMatchObject({
      code: "SESSION_NOT_FOUND",
    });

    // A turn that carries the parent's name but another session key (reused name) is not the owner.
    closedSlackThreads.length = 0;
    modifyAllowedRefs = new Set(["main", other.sessionKey]);
    toolContext = { sessionKey: other.sessionKey, sessionName: "main" };
    await expect(new SessionCommands().closeThread("done", child.name, true)).rejects.toMatchObject({
      code: "SESSION_NOT_FOUND",
    });

    // The owner without the right to modify itself is not enough either.
    modifyAllowedRefs = new Set();
    toolContext = { sessionKey: parentKey, sessionName: "main" };
    await expect(new SessionCommands().closeThread("done", child.name, true)).rejects.toMatchObject({
      code: "SESSION_NOT_FOUND",
    });
    expect(closedSlackThreads).toHaveLength(0);
  });

  it("closes the thread named as an argument, the same as --session, and refuses two different threads", async () => {
    const parentKey = "agent:main:main";
    const childKey = "agent:main:main:thread:1795731344.857709";
    const siblingKey = "agent:main:main:thread:1795731344.999999";
    const parent = { sessionKey: parentKey, name: "main", agentId: "main", agentCwd: "/tmp/main" };
    const child = { sessionKey: childKey, name: "main-t-1795731344857709", agentId: "main", agentCwd: "/tmp/main" };
    const sibling = { sessionKey: siblingKey, name: "main-t-1795731344999999", agentId: "main", agentCwd: "/tmp/main" };
    resolvedSessionsByRef = {
      main: parent,
      [child.name]: child,
      [childKey]: child,
      [sibling.name]: sibling,
      [siblingKey]: sibling,
    };
    orphanThread = {
      requestId: "slack-thread:owned",
      parentSessionKey: parentKey,
      parentSessionName: "main",
      childSessionKey: childKey,
      childSessionName: child.name,
      platformChatId: "C123",
      providerThreadId: "1795731344.857709",
    };
    scopeEnforced = true;
    modifyAllowedRefs = new Set([parentKey]);
    toolContext = { sessionKey: parentKey, sessionName: "main" };

    // The argument names the thread; the caller's own (current) session is not the target.
    const viaArgument = await new SessionCommands().closeThread("done", undefined, true, child.name);
    expect(viaArgument).toMatchObject({ closed: true, childSession: { sessionKey: childKey } });
    expect(closedSlackThreads).toHaveLength(1);
    expect(closedSlackThreads[0]?.session).toMatchObject({ sessionKey: childKey });

    // The same thread in both places is one thread, not a conflict.
    closedSlackThreads.length = 0;
    const same = await new SessionCommands().closeThread("done", child.name, true, child.name);
    expect(same).toMatchObject({ closed: true, childSession: { sessionKey: childKey } });
    expect(closedSlackThreads).toHaveLength(1);

    // Two different threads: refuse with a usage error and close nothing, instead of picking one.
    closedSlackThreads.length = 0;
    await expect(new SessionCommands().closeThread("done", sibling.name, true, child.name)).rejects.toMatchObject({
      code: "USAGE_ERROR",
    });
    expect(closedSlackThreads).toHaveLength(0);

    // Blank values do not count as a thread: the flag alone still works.
    const flagOnly = await new SessionCommands().closeThread("done", child.name, true, "  ");
    expect(flagOnly).toMatchObject({ closed: true, childSession: { sessionKey: childKey } });

    // ...and a blank flag does not shadow the argument either.
    closedSlackThreads.length = 0;
    const argOnly = await new SessionCommands().closeThread("done", "  ", true, child.name);
    expect(argOnly).toMatchObject({ closed: true, childSession: { sessionKey: childKey } });
    expect(closedSlackThreads).toHaveLength(1);
  });

  it("queues Slack thread creation with the selected child model", async () => {
    const sessionKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey,
      name: "dev-slack",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = {
      sessionKey,
      sessionName: "dev-slack",
      source: {
        channel: "slack",
        accountId: "ravi-slack",
        instanceId: "ravi-slack",
        chatId: "C123",
        canonicalChatId: "chat_slack",
      },
    };
    sessionSubscriptions = [
      {
        id: "sub_slack",
        sessionKey,
        chatId: "chat_slack",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_slack", {
      id: "chat_slack",
      title: "ravi",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
      chatType: "channel",
    });
    routerConfig = {
      agents: {},
      channels: {
        "ravi-slack": {
          name: "ravi-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "ravi-slack-secret",
        },
      },
      instances: {},
      instanceToAccount: {},
    };

    // Typed as `\n` inside shell double quotes, the way agents usually pass it.
    const result = (await new SessionCommands().createThread(
      "Investigate this branch\\n\\nCheck the CI run",
      "gpt-5.6",
      "codex",
      "high",
      "normal",
      undefined,
      true,
    )) as Record<string, any>;

    // The schema is strict and the gateway checks it only after the thread exists: a field the
    // handler emits and the schema does not declare turns a call that did its work into a 500.
    expectReturnShape(sessionCreateThreadReturnSchema, result);
    expect(result).toMatchObject({
      status: "queued",
      actionId: "thread.create",
      origin: null,
      title: "Investigate this branch",
      parentSession: { sessionKey, sessionName: "dev-slack" },
      child: {
        status: "pending_root_delivery",
        modelOverride: "gpt-5.6",
        providerOverride: "codex",
        effortOverride: "high",
        thinkingLevel: "normal",
      },
    });
    expect(createdSlackThreadLifecycles).toEqual([
      expect.objectContaining({
        parentSessionKey: sessionKey,
        initiatorSessionKey: sessionKey,
        platformChatId: "C123",
        initialPrompt: "Investigate this branch\n\nCheck the CI run",
        modelOverride: "gpt-5.6",
        providerOverride: "codex",
        effortOverride: "high",
        thinkingLevel: "normal",
      }),
    ]);
    expect(publishedOutboundJobs).toHaveLength(1);
    expect((publishedOutboundJobs[0] as any).request).toMatchObject({
      origin: { sessionName: "dev-slack" },
      target: {
        channel: "slack",
        chatId: "C123",
        canonicalChatId: "chat_slack",
      },
      content: {
        type: "chat_action",
        actionId: "thread.create",
        text: "Investigate this branch\n\nCheck the CI run",
        runtime: "codex · gpt-5.6 · high · normal",
      },
    });
  });

  it("starts a thread --from an earlier one with its title as stable context, never reopening it", async () => {
    const sessionKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey,
      name: "dev-slack",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = {
      sessionKey,
      sessionName: "dev-slack",
      source: {
        channel: "slack",
        accountId: "ravi-slack",
        instanceId: "ravi-slack",
        chatId: "C123",
        canonicalChatId: "chat_slack",
      },
    };
    sessionSubscriptions = [
      {
        id: "sub_slack",
        sessionKey,
        chatId: "chat_slack",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_slack", {
      id: "chat_slack",
      title: "ravi",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
      chatType: "channel",
    });
    routerConfig = {
      agents: {},
      channels: {
        "ravi-slack": {
          name: "ravi-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "ravi-slack-secret",
        },
      },
      instances: {},
      instanceToAccount: {},
    };

    const result = (await new SessionCommands().createThread(
      "Ship the console",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      "earlier-thread",
    )) as Record<string, any>;

    expectReturnShape(sessionCreateThreadReturnSchema, result);
    // The title stays the new request; the earlier thread is appended as context.
    expect(result.title).toBe("Ship the console");
    const prompt = String((createdSlackThreadLifecycles[0] as any).initialPrompt);
    expect(prompt.startsWith("Ship the console\n\n---\nContext: this thread starts from an earlier one")).toBe(true);
    // Named by its session key: a rename changes the session name, never the key.
    expect(prompt).toContain('"ESTUDO: o Console está pronto?" (agent:dev:slack:ravi-slack:C123:thread:1.2).');
    expect(prompt).toContain("ravi sessions read agent:dev:slack:ravi-slack:C123:thread:1.2");
    expect(prompt).not.toContain("dev-slack-t-earlier");
    // Mutable state of the earlier thread stays out: it is part of the replay identity.
    expect(prompt).not.toContain("Estudo entregue");
    expect(prompt).not.toContain("closed");
    expect(sentSlackThreadMessages).toHaveLength(0);

    await expect(
      new SessionCommands().createThread(
        "Ship the console",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        "missing-thread",
      ),
    ).rejects.toMatchObject({ code: "THREAD_NOT_FOUND" });

    // A thread still being created has no session name yet: naming it by request id now and by
    // session name on a retry would change the request text, so --from waits until it opens.
    await expect(
      new SessionCommands().createThread(
        "Ship the console",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        "queued-thread",
      ),
    ).rejects.toMatchObject({ code: "THREAD_NOT_STARTED" });
    expect(createdSlackThreadLifecycles).toHaveLength(1);
  });

  function seedWhatsAppTurnInSlackAttachedSession(waChatType: "dm" | "group") {
    const sessionKey = "agent:dev:main";
    resolvedSession = {
      sessionKey,
      name: "dev-main",
      agentId: "dev",
      agentCwd: "/tmp/dev",
      // The last turn came from WhatsApp: this is the account that once
      // stranded the Slack thread job in the outbound queue.
      lastChannel: "whatsapp",
      lastAccountId: "main",
    } as any;
    toolContext = {
      sessionKey,
      sessionName: "dev-main",
      source: {
        channel: "whatsapp",
        accountId: "main",
        instanceId: "wa-instance",
        chatId: "178035101794451@lid",
        canonicalChatId: "chat_wa",
        sourceMessageId: "wa-msg-1",
      },
    };
    sessionSubscriptions = [
      { id: "sub_wa", sessionKey, chatId: "chat_wa", role: "primary" },
      { id: "sub_slack", sessionKey, chatId: "chat_slack_dm", role: "input", outputAttachedAt: 1 },
    ];
    chatRecords.set("chat_wa", {
      id: "chat_wa",
      title: "Luís",
      channel: "whatsapp",
      instanceId: "wa-instance",
      platformChatId: "178035101794451@lid",
      chatType: waChatType,
    });
    chatRecords.set("chat_slack_dm", {
      id: "chat_slack_dm",
      title: "luis",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "D0C8BEV8QUR",
      chatType: "dm",
    });
    routerConfig = {
      agents: {},
      channels: {
        "ravi-slack": {
          name: "ravi-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "ravi-slack-secret",
        },
      },
      instances: {},
      instanceToAccount: {},
    };
  }

  it("opens a thread asked for on WhatsApp under the Slack chat's own account and records the DM origin", async () => {
    seedWhatsAppTurnInSlackAttachedSession("dm");

    const result = (await new SessionCommands().createThread(
      "Resumo da semana",
      "gpt-5.6",
      "codex",
      undefined,
      undefined,
      undefined,
      true,
    )) as Record<string, any>;

    expectReturnShape(sessionCreateThreadReturnSchema, result);
    expect(result).toMatchObject({
      status: "queued",
      slack: { accountId: "ravi-slack", instanceId: "ravi-slack", channelId: "D0C8BEV8QUR" },
      origin: { channel: "whatsapp", canonicalChatId: "chat_wa" },
    });
    expect(createdSlackThreadLifecycles).toEqual([
      expect.objectContaining({
        accountId: "ravi-slack",
        instanceId: "ravi-slack",
        platformChatId: "D0C8BEV8QUR",
        origin: {
          channel: "whatsapp",
          accountId: "main",
          instanceId: "wa-instance",
          chatId: "178035101794451@lid",
          canonicalChatId: "chat_wa",
          sourceMessageId: "wa-msg-1",
        },
      }),
    ]);
    expect((publishedOutboundJobs[0] as any).request.target).toMatchObject({
      channel: "slack",
      accountId: "ravi-slack",
      instanceId: "ravi-slack",
      chatId: "D0C8BEV8QUR",
    });
  });

  it("keeps a thread asked for in a WhatsApp group in Slack only (no origin)", async () => {
    seedWhatsAppTurnInSlackAttachedSession("group");

    const result = await new SessionCommands().createThread(
      "Resumo",
      "gpt-5.6",
      "codex",
      undefined,
      undefined,
      undefined,
      true,
    );

    expectReturnShape(sessionCreateThreadReturnSchema, result);
    expect((result as Record<string, unknown>).origin).toBeNull();
    expect(createdSlackThreadLifecycles).toHaveLength(1);
    expect(createdSlackThreadLifecycles[0]).toMatchObject({ accountId: "ravi-slack", instanceId: "ravi-slack" });
    expect((createdSlackThreadLifecycles[0] as any).origin).toBeUndefined();
  });

  /** A WhatsApp DM session of agent `dev` with no Slack chat, and the agent's main session answering in a Slack DM. */
  /**
   * A WhatsApp DM session of agent `dev` with no Slack chat. `home` picks what the agent's main session answers in:
   * the operator's Slack DM, a Slack channel, or nothing. `contactRoot` adds a contact's own Slack DM session.
   */
  function seedWhatsAppOnlySession(
    options: { waChatType?: "dm" | "group"; home?: "dm" | "channel" | "none"; contactRoot?: boolean } = {},
  ) {
    const { waChatType = "dm", home = "dm", contactRoot = false } = options;
    const sessionKey = "agent:dev:whatsapp:dm:luis";
    resolvedSession = {
      sessionKey,
      name: "luis-dm",
      agentId: "dev",
      agentCwd: "/tmp/dev",
      lastChannel: "whatsapp",
      lastAccountId: "main",
    } as any;
    toolContext = {
      sessionKey,
      sessionName: "luis-dm",
      source: {
        channel: "whatsapp",
        accountId: "main",
        instanceId: "wa-instance",
        chatId: "178035101794451@lid",
        canonicalChatId: "chat_wa",
        sourceMessageId: "wa-msg-1",
      },
    };
    const main = { sessionKey: "agent:dev:main", name: "dev-main", agentId: "dev", agentCwd: "/tmp/dev" };
    const contact = {
      sessionKey: "agent:dev:slack:dm:U_CONTACT",
      name: "dev-contact",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    listedSessions = [resolvedSession as Record<string, unknown>, main, ...(contactRoot ? [contact] : [])];
    sessionSubscriptions = [
      { id: "sub_wa", sessionKey, chatId: "chat_wa", role: "primary" },
      ...(home === "none"
        ? []
        : [
            {
              id: "sub_main_slack",
              sessionKey: "agent:dev:main",
              chatId: home === "dm" ? "chat_slack_dm" : "chat_slack_channel",
              role: "primary",
              outputAttachedAt: 1,
            },
          ]),
      ...(contactRoot
        ? [
            {
              id: "sub_contact_slack",
              sessionKey: contact.sessionKey,
              chatId: "chat_slack_contact",
              role: "primary",
              outputAttachedAt: 2,
            },
          ]
        : []),
    ];
    chatRecords.set("chat_wa", {
      id: "chat_wa",
      title: "Luís",
      channel: "whatsapp",
      instanceId: "wa-instance",
      platformChatId: "178035101794451@lid",
      chatType: waChatType,
    });
    chatRecords.set("chat_slack_dm", {
      id: "chat_slack_dm",
      title: "luis",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "D0C8BEV8QUR",
      chatType: "dm",
    });
    chatRecords.set("chat_slack_channel", {
      id: "chat_slack_channel",
      title: "general",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C0GENERAL1",
      chatType: "channel",
    });
    chatRecords.set("chat_slack_contact", {
      id: "chat_slack_contact",
      title: "contact",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "D0CONTACT00",
      chatType: "dm",
    });
    routerConfig = {
      agents: {},
      channels: {
        "ravi-slack": {
          name: "ravi-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "ravi-slack-secret",
        },
      },
      instances: {},
      instanceToAccount: {},
    };
  }

  const createFromWhatsApp = () =>
    new SessionCommands().createThread(
      "Pesquisa em background",
      undefined,
      undefined,
      "low",
      undefined,
      undefined,
      true,
    ) as Promise<Record<string, any>>;

  const expectNothingCreated = () => {
    expect(createdSlackThreadLifecycles).toHaveLength(0);
    expect(publishedOutboundJobs).toHaveLength(0);
  };

  it("opens a thread the operator asks for in a WhatsApp DM session with no Slack chat in the operator's Slack DM, with the completion going back to the WhatsApp DM", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";

    const result = await createFromWhatsApp();

    expectReturnShape(sessionCreateThreadReturnSchema, result);
    expect(result).toMatchObject({
      status: "queued",
      slack: { accountId: "ravi-slack", instanceId: "ravi-slack", channelId: "D0C8BEV8QUR" },
      origin: { channel: "whatsapp", canonicalChatId: "chat_wa" },
    });
    expect(createdSlackThreadLifecycles).toEqual([
      expect.objectContaining({
        parentSessionKey: "agent:dev:main",
        initiatorSessionKey: "agent:dev:whatsapp:dm:luis",
        platformChatId: "D0C8BEV8QUR",
        origin: expect.objectContaining({
          channel: "whatsapp",
          chatId: "178035101794451@lid",
          canonicalChatId: "chat_wa",
        }),
      }),
    ]);
    expect((publishedOutboundJobs[0] as any).request.target).toMatchObject({ channel: "slack", chatId: "D0C8BEV8QUR" });
  });

  it("takes the asking chat's connection from its chat record when the turn did not carry one, and refuses when neither has one", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";
    const { accountId: _account, instanceId: _instance, ...bare } = (toolContext as any).source;
    (toolContext as any).source = bare;

    await createFromWhatsApp();
    expect((createdSlackThreadLifecycles[0] as any).origin).toMatchObject({
      channel: "whatsapp",
      instanceId: "wa-instance",
    });

    // No connection anywhere: the completion would have nowhere to go but Slack. Refused before anything is written.
    createdSlackThreadLifecycles.length = 0;
    publishedOutboundJobs.length = 0;
    chatRecords.set("chat_wa", { ...chatRecords.get("chat_wa")!, instanceId: "" });
    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_HOME_NOT_OPERATOR" });
    expectNothingCreated();
  });

  it("never opens the operator's thread in a contact's Slack DM, even when the main session has no Slack chat and the contact's is the only one", async () => {
    seedWhatsAppOnlySession({ home: "none", contactRoot: true });
    turnKind = "operator-dm";

    await expect(createFromWhatsApp()).rejects.toMatchObject({
      code: "THREAD_NO_SLACK_SURFACE",
      message: expect.stringContaining("has no Slack chat"),
    });
    expectNothingCreated();
  });

  it("never opens the operator's thread in a Slack channel the main session answers in", async () => {
    seedWhatsAppOnlySession({ home: "channel", contactRoot: true });
    turnKind = "operator-dm";

    await expect(createFromWhatsApp()).rejects.toMatchObject({
      code: "THREAD_NO_SLACK_SURFACE",
      message: expect.stringContaining("Slack channel"),
    });
    expectNothingCreated();
  });

  it("refuses with the cause, never a 500, when the operator's Slack DM is on a disabled Slack connection", async () => {
    seedWhatsAppOnlySession({ contactRoot: true });
    turnKind = "operator-dm";
    (routerConfig as any).channels["ravi-slack"].enabled = false;

    await expect(createFromWhatsApp()).rejects.toMatchObject({
      code: "THREAD_NO_SLACK_SURFACE",
      message: expect.stringContaining("disabled"),
    });
    expectNothingCreated();
  });

  it("refuses with the cause, never a 500, when a Slack turn's own connection is disabled", async () => {
    resolvedSession = { sessionKey: "agent:dev:main", name: "dev-main", agentId: "dev", agentCwd: "/tmp/dev" } as any;
    toolContext = {
      sessionKey: "agent:dev:main",
      sessionName: "dev-main",
      source: { channel: "slack", accountId: "ravi-slack", instanceId: "ravi-slack", chatId: "D0C8BEV8QUR" },
    };
    sessionSubscriptions = [];
    routerConfig = {
      agents: {},
      channels: { "ravi-slack": { name: "ravi-slack", provider: "slack", enabled: false } },
      instances: {},
      instanceToAccount: {},
    };

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_NO_SLACK_SURFACE" });
    expectNothingCreated();
  });

  /** Adds a Slack DM chat to the main session (`output`: it becomes the main's output chat). */
  function addMainSlackDm(
    chatId: string,
    platformChatId: string,
    options: { output?: boolean; instanceId?: string } = {},
  ) {
    chatRecords.set(chatId, {
      id: chatId,
      title: platformChatId,
      channel: "slack",
      instanceId: options.instanceId ?? "ravi-slack",
      platformChatId,
      chatType: "dm",
    });
    if (options.output) {
      sessionSubscriptions = sessionSubscriptions.map((subscription) =>
        subscription.sessionKey === "agent:dev:main" ? { ...subscription, outputAttachedAt: undefined } : subscription,
      );
    }
    sessionSubscriptions = [
      ...sessionSubscriptions,
      {
        id: `sub_${chatId}`,
        sessionKey: "agent:dev:main",
        chatId,
        role: options.output ? "primary" : "input",
        ...(options.output ? { outputAttachedAt: 9 } : {}),
      },
    ];
  }

  it("never opens the operator's thread in a colleague's Slack DM subscribed to the main session (before the DM guard)", async () => {
    seedWhatsAppOnlySession({ home: "none" });
    addMainSlackDm("chat_slack_colleague", "D0COLLEAG1");
    slackDmContacts.set("D0COLLEAG1", "colleague");
    turnKind = "operator-dm";

    await expect(createFromWhatsApp()).rejects.toMatchObject({
      code: "THREAD_NO_SLACK_SURFACE",
      message: expect.stringContaining("belongs to the installation owner"),
    });
    expectNothingCreated();
  });

  it("never opens the operator's thread in a colleague's Slack DM even when it is the main session's output chat", async () => {
    seedWhatsAppOnlySession({ home: "none" });
    addMainSlackDm("chat_slack_colleague", "D0COLLEAG1", { output: true });
    slackDmContacts.set("D0COLLEAG1", "colleague");
    turnKind = "operator-dm";

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_NO_SLACK_SURFACE" });
    expectNothingCreated();
  });

  it("picks the operator's own Slack DM among the main session's DMs, not a colleague's that comes first", async () => {
    seedWhatsAppOnlySession();
    addMainSlackDm("chat_slack_colleague", "D0COLLEAG1", { output: true });
    slackDmContacts.set("D0COLLEAG1", "colleague");
    turnKind = "operator-dm";

    const result = await createFromWhatsApp();

    expect(result).toMatchObject({ slack: { channelId: "D0C8BEV8QUR" } });
  });

  it("with several owners, opens in the operator's own DM even when another owner's DM comes first", async () => {
    seedWhatsAppOnlySession();
    addMainSlackDm("chat_slack_other_owner", "D0OTHEROWNR", { output: true });
    slackDmContacts.set("D0OTHEROWNR", "other-owner");
    ownerReading = { kind: "owner", ownerContactIds: ["other-owner", "luis"], blockedOwnerCount: 0 };
    turnKind = "operator-dm";

    const result = await createFromWhatsApp();

    expect(result).toMatchObject({ slack: { channelId: "D0C8BEV8QUR" } });
    expect(createdSlackThreadLifecycles).toHaveLength(1);
  });

  it("skips the operator's DM on a disabled Slack connection for the next one on a usable connection", async () => {
    seedWhatsAppOnlySession();
    (routerConfig as any).channels["slack-off"] = { name: "slack-off", provider: "slack", enabled: false };
    addMainSlackDm("chat_slack_disabled", "D0OPDISABL", { output: true, instanceId: "slack-off" });
    slackDmContacts.set("D0OPDISABL", "luis");
    operatorLinkedSlackDms.add("D0OPDISABL");
    turnKind = "operator-dm";

    const result = await createFromWhatsApp();

    expect(result).toMatchObject({ slack: { instanceId: "ravi-slack", channelId: "D0C8BEV8QUR" } });
  });

  it("says which cause refused the home (refusalReason), so the relay can give its own next step", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";
    ownerReading = { kind: "no_owner", blockedOwnerCount: 0 };
    await expect(createFromWhatsApp()).rejects.toMatchObject({
      code: "THREAD_NO_SLACK_SURFACE",
      details: { refusalReason: "no_owner" },
      suggestedAction: expect.stringContaining("ravi owner claim"),
    });

    ownerReading = { kind: "owner", ownerContactIds: ["luis"], blockedOwnerCount: 0 };
    (routerConfig as any).channels["ravi-slack"].enabled = false;
    await expect(createFromWhatsApp()).rejects.toMatchObject({
      details: { refusalReason: "connection_disabled" },
    });
  });

  it("refuses a Slack DM whose contact lost the owner tag, even if it is the operator's linked contact", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";
    ownerReading = { kind: "owner", ownerContactIds: ["someone-else"], blockedOwnerCount: 0 };

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_NO_SLACK_SURFACE" });
    expectNothingCreated();
  });

  it("with several owners, opens only in the DM of the owner who is the operator, never another owner's", async () => {
    seedWhatsAppOnlySession({ home: "none" });
    addMainSlackDm("chat_slack_other_owner", "D0OTHEROWNR", { output: true });
    slackDmContacts.set("D0OTHEROWNR", "other-owner");
    ownerReading = { kind: "owner", ownerContactIds: ["luis", "other-owner"], blockedOwnerCount: 0 };
    turnKind = "operator-dm";

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_NO_SLACK_SURFACE" });
    expectNothingCreated();
  });

  it("refuses when the asking WhatsApp DM is not the operator's own direct chat (even if the classifier read an owner DM)", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";
    operatorLinkedSlackDms.delete("178035101794451@lid");

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_HOME_NOT_OPERATOR" });
    expectNothingCreated();
  });

  it("refuses a Slack DM whose contact cannot be resolved", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";
    slackDmContacts = new Map();

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_NO_SLACK_SURFACE" });
    expectNothingCreated();
  });

  it("refuses when the installation has no owner (the main session's Slack DM is not proven to be the operator's)", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";
    ownerReading = { kind: "no_owner", blockedOwnerCount: 0 };

    await expect(createFromWhatsApp()).rejects.toMatchObject({
      code: "THREAD_NO_SLACK_SURFACE",
      message: expect.stringContaining("has no owner"),
    });
    expectNothingCreated();
  });

  it("refuses a contact's turn in a WhatsApp session with no Slack chat, naming the cause, and opens nothing", async () => {
    seedWhatsAppOnlySession();
    turnKind = "contact";

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_HOME_NOT_OPERATOR" });
    expectNothingCreated();
  });

  it("refuses the operator's turn the classifier reads as a group, even from a chat recorded as a DM", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-group";

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_HOME_NOT_OPERATOR" });
    expectNothingCreated();
  });

  it("refuses the operator's turn from a WhatsApp group chat (no direct chat to answer)", async () => {
    seedWhatsAppOnlySession({ waChatType: "group" });
    turnKind = "operator-dm";

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_HOME_NOT_OPERATOR" });
    expectNothingCreated();
  });

  it("refuses (fail closed) when the turn classifier itself fails", async () => {
    seedWhatsAppOnlySession();
    turnKind = "throws";

    await expect(createFromWhatsApp()).rejects.toMatchObject({ code: "THREAD_HOME_NOT_OPERATOR" });
    expectNothingCreated();
  });

  it("refuses a session with no Slack chat when the turn did not come from another channel (no home fallback)", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";
    toolContext = { sessionKey: "agent:dev:whatsapp:dm:luis", sessionName: "luis-dm" };

    await expect(createFromWhatsApp()).rejects.toMatchObject({
      code: "THREAD_NO_SLACK_SURFACE",
      message: expect.stringContaining("This session has no Slack chat"),
    });
    expectNothingCreated();
  });

  it("refuses the home for a session the asking turn does not belong to (--session pointing at another session with no Slack chat)", async () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";
    // The turn is the operator's WhatsApp DM in luis-dm; the command targets another root session with no Slack chat.
    resolvedSession = {
      sessionKey: "agent:dev:whatsapp:dm:other",
      name: "other-dm",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    } as any;

    await expect(
      new SessionCommands().createThread(
        "Pesquisa em background",
        undefined,
        undefined,
        "low",
        undefined,
        "other-dm",
        true,
      ),
    ).rejects.toMatchObject({ code: "THREAD_NO_SLACK_SURFACE" });
    expectNothingCreated();
  });

  it("never moves a thread session to the home: a thread with no Slack chat is refused, even for the operator", () => {
    seedWhatsAppOnlySession();
    turnKind = "operator-dm";
    const threadSession = {
      sessionKey: "agent:dev:whatsapp:dm:luis:thread:1796000000.000100",
      name: "luis-dm-t",
      agentId: "dev",
    } as any;
    toolContext = { ...(toolContext as Record<string, unknown>), sessionKey: threadSession.sessionKey };

    expect(() =>
      resolveSlackThreadCreationTarget(threadSession, {
        getSessionByKey: () => resolvedSession as any,
      }),
    ).toThrow(expect.objectContaining({ code: "THREAD_NO_SLACK_SURFACE" }));
  });

  it("keeps a Slack turn on its own surface when its chat has no canonical record (no fallback, no regression)", () => {
    resolvedSession = { sessionKey: "agent:dev:main", name: "dev-main", agentId: "dev", agentCwd: "/tmp/dev" } as any;
    toolContext = {
      sessionKey: "agent:dev:main",
      sessionName: "dev-main",
      source: { channel: "slack", accountId: "ravi-slack", instanceId: "ravi-slack", chatId: "D0C8BEV8QUR" },
    };
    sessionSubscriptions = [];
    turnKind = "contact";
    routerConfig = {
      agents: {},
      channels: {
        "ravi-slack": {
          name: "ravi-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "ravi-slack-secret",
        },
      },
      instances: {},
      instanceToAccount: {},
    };

    const target = resolveSlackThreadCreationTarget(resolvedSession as any);

    expect(target).toMatchObject({ platformChatId: "D0C8BEV8QUR", instanceId: "ravi-slack" });
    expect(target.parentSession.sessionKey).toBe("agent:dev:main");
  });

  describe("a repeated create-thread request", () => {
    const create = (
      message: string,
      options: { key?: string; model?: string; provider?: string; effort?: string } = {},
    ) =>
      new SessionCommands().createThread(
        message,
        options.model,
        options.provider,
        options.effort,
        undefined,
        undefined,
        true,
        options.key,
      ) as Promise<Record<string, any>>;

    it("answers a repeat that carries the same --idempotency-key with the request it created, not a second thread", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");

      const first = await create("Resumo da semana", { key: "weekly-summary" });
      const again = await create("Resumo da semana", { key: "weekly-summary" });

      expectReturnShape(sessionCreateThreadReturnSchema, first);
      expectReturnShape(sessionCreateThreadReturnSchema, again);
      expect(first).toMatchObject({
        replayed: false,
        requestId: expect.stringMatching(/^slack-thread:key-[0-9a-f]{32}$/),
      });
      expect(again).toEqual({ ...first, replayed: true });
      expect(storedSlackThreadRequests.size).toBe(1);
      // The same job both times: the outbox keys it by request id, so the second publish sends nothing new.
      expect(publishedOutboundJobs.map((job) => (job as any).request.idempotencyKey)).toEqual([
        first.idempotencyKey,
        first.idempotencyKey,
      ]);
      expect((publishedOutboundJobs[1] as any).request.content).toEqual(
        (publishedOutboundJobs[0] as any).request.content,
      );
    });

    it("publishes nothing for a repeat once the thread's root card is out", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      const first = await create("Resumo da semana", { key: "weekly-summary" });
      storedSlackThreadRequests.get(first.requestId)!.status = "root_delivered";

      const again = await create("Resumo da semana", { key: "weekly-summary" });

      expectReturnShape(sessionCreateThreadReturnSchema, again);
      expect(again).toMatchObject({
        replayed: true,
        requestId: first.requestId,
        publishedNow: false,
        publishPending: false,
      });
      expect(publishedOutboundJobs).toHaveLength(1);
    });

    it("refuses a key that already created a different thread, and changes nothing", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      await create("Resumo da semana", { key: "weekly-summary", model: "gpt-5.6", provider: "codex" });

      await expect(
        create("Outro assunto", { key: "weekly-summary", model: "gpt-5.6", provider: "codex" }),
      ).rejects.toMatchObject({ code: "THREAD_IDEMPOTENCY_KEY_REUSED" });
      await expect(
        create("Resumo da semana", { key: "weekly-summary", model: "gpt-5.6", provider: "codex", effort: "high" }),
      ).rejects.toMatchObject({ code: "THREAD_IDEMPOTENCY_KEY_REUSED" });

      expect(storedSlackThreadRequests.size).toBe(1);
      expect(publishedOutboundJobs).toHaveLength(1);
    });

    it("refuses the loser of two first calls that share a key and differ in message, not a success for the winner's thread", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      const winner = await create("Resumo da semana", { key: "weekly-summary" });
      // The other process read no row before the winner inserted, so its own insert is the one that finds the row.
      blindLifecycleLookups = 1;

      await expect(create("Outro assunto", { key: "weekly-summary" })).rejects.toMatchObject({
        code: "THREAD_IDEMPOTENCY_KEY_REUSED",
      });

      expect(storedSlackThreadRequests.size).toBe(1);
      expect(storedSlackThreadRequests.get(winner.requestId)).toMatchObject({ initialPrompt: "Resumo da semana" });
      // Nothing was published for the message that lost.
      expect(publishedOutboundJobs).toHaveLength(1);
    });

    it("gives the loser of two simultaneous first calls the winner's request when both asked for the same thing", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      const winner = await create("Resumo da semana", { key: "weekly-summary" });
      blindLifecycleLookups = 1;

      const loser = await create("Resumo da semana", { key: "weekly-summary" });

      expectReturnShape(sessionCreateThreadReturnSchema, loser);
      // It saw no row before it wrote, so it reports `replayed: false`; the request and its one outbound job are the winner's.
      expect(loser).toMatchObject({
        requestId: winner.requestId,
        idempotencyKey: winner.idempotencyKey,
        replayed: false,
      });
      expect(storedSlackThreadRequests.size).toBe(1);
    });

    it("matches a keyed retry after the provider the parent lent it changed, since the caller never passed one", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      (resolvedSession as any).runtimeProviderOverride = "codex";
      const first = await create("Resumo da semana", { key: "weekly-summary" });
      expect(first.child.providerOverride).toBe("codex");

      delete (resolvedSession as any).runtimeProviderOverride;
      const again = await create("Resumo da semana", { key: "weekly-summary" });

      expect(again).toMatchObject({ replayed: true, requestId: first.requestId, child: { providerOverride: "codex" } });
      expect(storedSlackThreadRequests.size).toBe(1);
    });

    it("answers a keyed retry whose explicit model no longer fits the provider the parent now lends, without validating it again", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      (resolvedSession as any).runtimeProviderOverride = "codex";
      const first = await create("Resumo da semana", { key: "weekly-summary", model: "gpt-6-astra" });
      expect(first.child).toMatchObject({ providerOverride: "codex", modelOverride: "gpt-6-astra" });

      // gpt-6-astra belongs to codex, not to pi: a request this parent would create now is refused for it.
      (resolvedSession as any).runtimeProviderOverride = "pi";
      await expect(create("Outro assunto", { model: "gpt-6-astra" })).rejects.toMatchObject({
        code: "THREAD_MODEL_INVALID",
      });

      const again = await create("Resumo da semana", { key: "weekly-summary", model: "gpt-6-astra" });

      expect(again).toMatchObject({ replayed: true, requestId: first.requestId, child: { providerOverride: "codex" } });
      expect(storedSlackThreadRequests.size).toBe(1);
    });

    it("refuses a key reused with another provider the caller passed", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      await create("Resumo da semana", { key: "weekly-summary", provider: "codex" });

      await expect(create("Resumo da semana", { key: "weekly-summary", provider: "claude" })).rejects.toMatchObject({
        code: "THREAD_IDEMPOTENCY_KEY_REUSED",
      });
      expect(storedSlackThreadRequests.size).toBe(1);
    });

    it("publishes the job the outbox saved, so renaming the parent is not a conflict for a queued repeat", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      await create("Resumo da semana", { key: "weekly-summary" });

      (resolvedSession as any).name = "dev-renamed";
      const again = await create("Resumo da semana", { key: "weekly-summary" });

      expect(again.replayed).toBe(true);
      expect(publishedOutboundJobs).toHaveLength(2);
      // The saved job still names the parent as it was; a job rebuilt now would say "dev-renamed".
      expect((publishedOutboundJobs[1] as any).request.origin.sessionName).toBe("dev-main");
    });

    it("never rebuilds a missing root job when an old key is repeated", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      const first = await create("Resumo", { key: "missing" });
      savedOutboundJobs.clear();
      const second = await create("Resumo", { key: "missing" });
      expect(second).toMatchObject({
        replayed: true,
        requestId: first.requestId,
        publishedNow: false,
        publishPending: false,
      });
      expect(publishedOutboundJobs).toHaveLength(1);
      expect(savedOutboundJobs.size).toBe(0);
    });

    it("returns the request a key created even after its thread ended, with nothing to publish", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      const first = await create("Resumo da semana", { key: "weekly-summary" });
      for (const status of ["closed", "failed"]) {
        storedSlackThreadRequests.get(first.requestId)!.status = status;

        const again = await create("Resumo da semana", { key: "weekly-summary" });

        expectReturnShape(sessionCreateThreadReturnSchema, again);
        expect(again).toMatchObject({
          replayed: true,
          requestId: first.requestId,
          publishedNow: false,
          publishPending: false,
        });
      }
      expect(publishedOutboundJobs).toHaveLength(1);
      expect(storedSlackThreadRequests.size).toBe(1);
    });

    it("rejects an --idempotency-key longer than 200 characters before it creates anything", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");

      await expect(create("Resumo", { key: "k".repeat(201) })).rejects.toMatchObject({ code: "USAGE_ERROR" });

      expect(storedSlackThreadRequests.size).toBe(0);
      expect(publishedOutboundJobs).toHaveLength(0);
    });

    it("treats the same asker's identical request from the last two minutes as a repeat when no key is given", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      const before = Date.now();
      const first = await create("Resumo da semana", { model: "gpt-5.6", provider: "codex" });
      const after = Date.now();

      expect(first.replayed).toBe(false);
      expect(recentSlackThreadRequestQueries).toHaveLength(1);
      const query = recentSlackThreadRequestQueries[0]!;
      expect(query).toMatchObject({
        parentSessionKey: "agent:dev:main",
        initiatorSessionKey: "agent:dev:main",
        identity: { initialPrompt: "Resumo da semana", modelOverride: "gpt-5.6", providerOverride: "codex" },
      });
      expect(query.since).toBeGreaterThanOrEqual(before - SLACK_THREAD_REPLAY_WINDOW_MS);
      expect(query.since).toBeLessThanOrEqual(after - SLACK_THREAD_REPLAY_WINDOW_MS);

      recentSlackThreadRequest = storedSlackThreadRequests.get(first.requestId)!;
      const again = await create("Resumo da semana", { model: "gpt-5.6", provider: "codex" });

      expectReturnShape(sessionCreateThreadReturnSchema, again);
      expect(again).toEqual({ ...first, replayed: true });
      expect(storedSlackThreadRequests.size).toBe(1);
    });

    it("creates a new request when nothing identical is recent", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");

      const first = await create("Resumo da semana");
      const second = await create("Resumo da semana");

      expect(second.replayed).toBe(false);
      expect(second.requestId).not.toBe(first.requestId);
      expect(storedSlackThreadRequests.size).toBe(2);
    });

    it("describes a replay with the request that was stored, not with the context of the repeat", async () => {
      seedWhatsAppTurnInSlackAttachedSession("dm");
      const first = await create("Resumo da semana", { key: "weekly-summary" });
      expect(first.origin).toEqual({ channel: "whatsapp", canonicalChatId: "chat_wa" });

      // The repeat arrives from Slack itself: a request made from here would carry no origin.
      toolContext = {
        sessionKey: "agent:dev:main",
        sessionName: "dev-main",
        source: {
          channel: "slack",
          accountId: "ravi-slack",
          instanceId: "ravi-slack",
          chatId: "D0C8BEV8QUR",
          canonicalChatId: "chat_slack_dm",
        },
      };
      const again = await create("Resumo da semana", { key: "weekly-summary" });

      expect((createdSlackThreadLifecycles[1] as any).origin).toBeUndefined();
      expect(again.origin).toEqual(first.origin);
    });
  });

  it("carries the parent's explicit provider override into the child thread", async () => {
    const sessionKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey,
      name: "dev-slack",
      agentId: "dev",
      agentCwd: "/tmp/dev",
      runtimeProviderOverride: "codex",
    };
    toolContext = {
      sessionKey,
      sessionName: "dev-slack",
      source: {
        channel: "slack",
        accountId: "ravi-slack",
        instanceId: "ravi-slack",
        chatId: "C123",
        canonicalChatId: "chat_slack",
      },
    };
    sessionSubscriptions = [
      {
        id: "sub_slack",
        sessionKey,
        chatId: "chat_slack",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_slack", {
      id: "chat_slack",
      title: "ravi",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
      chatType: "channel",
    });
    routerConfig = {
      agents: {},
      channels: {
        "ravi-slack": {
          name: "ravi-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "ravi-slack-secret",
        },
      },
      instances: {},
      instanceToAccount: {},
    };

    const result = (await new SessionCommands().createThread(
      "Investigate this branch",
      "gpt-5.6",
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    )) as Record<string, any>;

    expect(result.child).toMatchObject({ providerOverride: "codex", modelOverride: "gpt-5.6" });
    expect(createdSlackThreadLifecycles).toEqual([
      expect.objectContaining({ providerOverride: "codex", modelOverride: "gpt-5.6" }),
    ]);
  });

  it("refuses a cross-vendor model before queueing the thread", async () => {
    const sessionKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey,
      name: "dev-slack",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = {
      sessionKey,
      sessionName: "dev-slack",
      source: {
        channel: "slack",
        accountId: "ravi-slack",
        instanceId: "ravi-slack",
        chatId: "C123",
        canonicalChatId: "chat_slack",
      },
    };
    sessionSubscriptions = [
      {
        id: "sub_slack",
        sessionKey,
        chatId: "chat_slack",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_slack", {
      id: "chat_slack",
      title: "ravi",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
      chatType: "channel",
    });
    routerConfig = {
      agents: {},
      channels: {
        "ravi-slack": {
          name: "ravi-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "ravi-slack-secret",
        },
      },
      instances: {},
      instanceToAccount: {},
    };

    await expect(
      new SessionCommands().createThread(
        "Investigate this branch",
        "sonnet",
        "codex",
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).rejects.toThrow(/is a Claude alias and codex cannot run it/);
    expect(createdSlackThreadLifecycles).toHaveLength(0);
    expect(publishedOutboundJobs).toHaveLength(0);
  });

  it.each([
    ["claude", "gpt-5.6", /does not belong to the claude runtime/],
    ["pi", "gpt-6-astra", /--provider codex/],
    ["codex", "deepseek/deepseek-flash", /does not belong to the codex runtime/],
  ] as const)("checks thread model against the inherited %s runtime", async (provider, model, error) => {
    const sessionKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey,
      name: "dev-slack",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = {
      sessionKey,
      sessionName: "dev-slack",
      source: {
        channel: "slack",
        accountId: "ravi-slack",
        instanceId: "ravi-slack",
        chatId: "C123",
        canonicalChatId: "chat_slack",
      },
    };
    sessionSubscriptions = [
      {
        id: "sub_slack",
        sessionKey,
        chatId: "chat_slack",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_slack", {
      id: "chat_slack",
      title: "ravi",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
      chatType: "channel",
    });
    // Nothing pins the child here: its runtime comes from the agent, and that is
    // the provider the model has to be valid for.
    routerConfig = {
      agents: { dev: { id: "dev", name: "dev", cwd: "/tmp/dev", provider } },
      channels: {
        "ravi-slack": {
          name: "ravi-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "ravi-slack-secret",
        },
      },
      instances: {},
      instanceToAccount: {},
    };

    await expect(
      new SessionCommands().createThread(
        "Investigate this branch",
        model,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).rejects.toThrow(error);
    expect(createdSlackThreadLifecycles).toHaveLength(0);
    expect(publishedOutboundJobs).toHaveLength(0);
    routerConfig.agents.dev!.model = provider === "pi" ? "gpt-6-astra" : "deepseek/deepseek-flash";
    await expect(
      new SessionCommands().createThread("Investigate", undefined, undefined, undefined, undefined, undefined, true),
    ).rejects.toMatchObject({ code: "THREAD_MODEL_INVALID" });
    expect(createdSlackThreadLifecycles).toHaveLength(0);
    expect(publishedOutboundJobs).toHaveLength(0);
    resolvedSession!.runtimeProviderOverride = "pi";
    await expect(
      new SessionCommands().createThread(
        "Investigate",
        "gpt-6-astra",
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).rejects.toMatchObject({ code: "THREAD_MODEL_INVALID" });
    expect(createdSlackThreadLifecycles).toHaveLength(0);
    expect(publishedOutboundJobs).toHaveLength(0);
    await new SessionCommands().createThread(
      "Investigate",
      "gpt-6-astra",
      "codex",
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(createdSlackThreadLifecycles[0]).toMatchObject({ providerOverride: "codex", modelOverride: "gpt-6-astra" });
  });

  it("preserves the active-trigger close refusal and actionable IDs", async () => {
    const key = "parent:thread:1.2";
    resolvedSession = { sessionKey: key, name: "child", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: key, sessionName: "child" };
    closeThreadError = new ContractError(
      "sessions close-thread",
      "THREAD_TRIGGERS_PENDING",
      "Thread still receives active triggers: abcd1234.",
      1,
      {
        ...errorDiagnostic("Thread still receives active triggers: abcd1234.", { operation: "sessions close-thread" }),
        ...{ triggerIds: ["abcd1234"], suggestedAction: "ravi triggers set abcd1234 replySession parent" },
      },
    );
    await expect(new SessionCommands().closeThread("done", undefined, true)).rejects.toBe(closeThreadError);
    expect(closedSlackThreads).toHaveLength(0);
  });

  it("closes the current Slack child and opts into a parent return only with --return", async () => {
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000100";
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000100",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = {
      sessionKey: childKey,
      sessionName: "dev-slack-t-1713000000000100",
    };

    const result = (await new SessionCommands().closeThread("The branch is fixed", undefined, true)) as Record<
      string,
      any
    >;

    expectReturnShape(sessionCloseThreadReturnSchema, result);
    expect(result).toMatchObject({
      status: "closed",
      actionId: "thread.close",
      changed: true,
      parentReturn: {
        requested: true,
        delivered: true,
        pending: false,
      },
    });
    expect(closedSlackThreads).toEqual([
      {
        session: resolvedSession,
        returnResult: "The branch is fixed",
      },
    ]);
  });

  it("detach fails when the chat is still attached afterwards, and stays a no-op when it was never attached", async () => {
    resolvedSession = { sessionKey: "agent:main:main", name: "main", agentId: "main", agentCwd: "/tmp/main" };
    chatRecords.set("chat_dm", {
      id: "chat_dm",
      title: "dm",
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "1@lid",
    });
    sessionSubscriptions = [{ sessionKey: "agent:main:main", chatId: "chat_dm", role: "input" }];

    // The write said it detached, the store still has the row: the promise did not hold.
    detachLeavesSubscription = true;
    expect(() => new SessionCommands().detach("main", "chat_dm", true)).toThrow(
      expect.objectContaining({ code: "DETACH_NOT_APPLIED", exitCode: 1 }),
    );

    detachLeavesSubscription = false;
    expect(new SessionCommands().detach("main", "chat_dm", true)).toMatchObject({ detached: true, attached: false });
    expect(sessionSubscriptions).toHaveLength(0);

    // Nothing attached: the chat is already off the session, which is what was asked.
    expect(new SessionCommands().detach("main", "chat_dm", true)).toMatchObject({ detached: false, attached: false });
  });

  it("refuses a new return on a thread that was already closed instead of reporting it delivered", async () => {
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000100";
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000100",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1713000000000100" };

    // Closed earlier with another return: the new text is dropped, so the command fails and says so.
    alreadyClosedThread = { closeResult: "first result" };
    await expect(new SessionCommands().closeThread("second result", undefined, true)).rejects.toMatchObject({
      code: "THREAD_CLOSED",
      exitCode: 1,
      message: expect.stringContaining("this return was not delivered to dev-slack"),
    });

    // Closed earlier without any return: the same.
    alreadyClosedThread = {};
    await expect(new SessionCommands().closeThread("late result", undefined, true)).rejects.toMatchObject({
      code: "THREAD_CLOSED",
    });

    // A retry of the very return that closed it is the same close, not a dropped one.
    alreadyClosedThread = { closeResult: "first result" };
    const retried = (await new SessionCommands().closeThread("first result", undefined, true)) as Record<string, any>;
    expect(retried).toMatchObject({ changed: false, parentReturn: { requested: true, delivered: true } });

    // No return asked: closing a closed thread stays a no-op.
    alreadyClosedThread = {};
    const noop = (await new SessionCommands().closeThread(undefined, undefined, true)) as Record<string, any>;
    expect(noop).toMatchObject({ changed: false, closed: true });
    expect(closedSlackThreads).toHaveLength(0);
  });

  it("reports progress from a Slack thread child and refuses outside one", async () => {
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000100";
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000100",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1713000000000100" };

    const result = (await new SessionCommands().report(
      "Found the failing commit\\nbisecting now",
      undefined,
      true,
    )) as Record<string, any>;

    expectReturnShape(sessionReportReturnSchema, result);
    expect(result).toEqual({
      status: "published",
      actionId: "thread.report",
      requestId: "slack-thread:req-1",
      messageId: "slack-thread-report:slack-thread:req-1:m1",
      parentSession: { sessionKey: "agent:dev:slack:ravi-slack:C123", sessionName: "dev-slack" },
    });
    expect(reportedSlackThreads).toEqual([
      { session: resolvedSession, message: "Found the failing commit\nbisecting now" },
    ]);

    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    await expect(new SessionCommands().report("Nope", undefined, true)).rejects.toThrow(
      "thread.report is available only inside a Slack thread child session",
    );
    await expect(new SessionCommands().report("Nope", undefined, true)).rejects.toMatchObject({
      code: "THREAD_NOT_THREAD_CHILD",
    });
    expect(reportedSlackThreads).toHaveLength(1);
  });

  it("report --awaiting opens a handoff the parent closes by messaging the thread", async () => {
    const { listOpenHandoffs } = await import("../../handoffs/service.js");
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000100";
    const parentKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000100",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1713000000000100" };
    childThreadLifecycle = { parentSessionKey: parentKey };
    for (const open of listOpenHandoffs()) {
      const { acknowledgeHandoffById } = await import("../../handoffs/service.js");
      await acknowledgeHandoffById(open.id, "test reset");
    }

    await expect(new SessionCommands().report("pronta", undefined, true, "lunch")).rejects.toMatchObject({
      code: "USAGE_ERROR",
    });
    await expect(new SessionCommands().report("pronta", undefined, true, undefined, "abc")).rejects.toMatchObject({
      code: "USAGE_ERROR",
    });

    const result = (await new SessionCommands().report(
      "PR #999 pronta para revisão",
      undefined,
      true,
      "review",
      "abc1234",
    )) as Record<string, any>;
    expectReturnShape(sessionReportReturnSchema, result);
    expect(result.handoff).toMatchObject({ kind: "review", ref: "abc1234" });
    expect(reportedSlackThreads.at(-1)?.message).toContain("Aguarda o pai:");
    expect(reportedSlackThreads.at(-1)?.message).toContain(result.handoff.id);
    expect(listOpenHandoffs(parentKey).map((h) => h.id)).toEqual([result.handoff.id]);

    // A blank waiting report is refused before anything is written.
    await expect(new SessionCommands().report("\\n", undefined, true, "merge")).rejects.toMatchObject({
      code: "USAGE_ERROR",
    });
    // A decision wait never turns a long report into the owner's question: refused before anything is published.
    const reportsBefore = reportedSlackThreads.length;
    await expect(
      new SessionCommands().report(`Desenho pronto. ${"contexto longo ".repeat(40)}`, undefined, true, "decision"),
    ).rejects.toMatchObject({ code: "DECISION_QUESTION_INVALID" });
    // The question flags only go with a decision wait.
    await expect(
      new SessionCommands().report("pronta", undefined, true, "merge", undefined, undefined, "Mergeio?"),
    ).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(reportedSlackThreads.length).toBe(reportsBefore);
    expect(listOpenHandoffs(parentKey).map((h) => h.id)).toEqual([result.handoff.id]);
    // A replacement report that fails to publish leaves the current wait open and untouched.
    reportSlackThreadError = new Error("broker down");
    await expect(new SessionCommands().report("agora espera merge", undefined, true, "merge")).rejects.toThrow();
    reportSlackThreadError = null;
    expect(listOpenHandoffs(parentKey).map((h) => [h.id, h.kind])).toEqual([[result.handoff.id, "review"]]);

    // The thread cannot mark its own wait as handled.
    await expect(new SessionCommands().handoffAck(result.handoff.id, undefined, true)).rejects.toMatchObject({
      code: "HANDOFF_SELF_ACK",
    });

    // A message to the thread answers an instruction or a decision, not a review: it stays open.
    resolvedSession = { sessionKey: parentKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: parentKey, sessionName: "dev-slack" };
    await new SessionCommands().threadSend("other-thread", "segue", undefined, true);
    await new SessionCommands().threadSend("handoff-child", "segura o despacho", undefined, true);
    expect(listOpenHandoffs(parentKey)).toHaveLength(1);
    const acked = (await new SessionCommands().handoffAck(result.handoff.id, "review dispatched", true)) as Record<
      string,
      any
    >;
    expectReturnShape(sessionHandoffAckReturnSchema, acked);
    expect(acked).toMatchObject({ changed: true, status: "acknowledged" });
    expect(listOpenHandoffs(parentKey)).toHaveLength(0);
    const audit = (await new SessionCommands().handoffs(undefined, true, true)) as Record<string, any>;
    expectReturnShape(sessionHandoffsReturnSchema, audit);
    expect(audit.handoffs.find((h: any) => h.id === result.handoff.id)).toMatchObject({
      status: "acknowledged",
      ackReason: "review dispatched",
    });

    // An instruction wait is closed by the parent's next message to the thread.
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000100",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1713000000000100" };
    await new SessionCommands().report("qual caminho?", undefined, true, "instruction");
    resolvedSession = { sessionKey: parentKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: parentKey, sessionName: "dev-slack" };
    await new SessionCommands().threadSend("handoff-child", "vai pelo caminho A", undefined, true);
    expect(listOpenHandoffs(parentKey)).toHaveLength(0);

    // A decision wait's note (what the owner's reminder shows) is the short question, not the report.
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000100",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1713000000000100" };
    const decisionWait = (await new SessionCommands().report(
      `Desenho pronto. ${"contexto longo ".repeat(40)}`,
      undefined,
      true,
      "decision",
      undefined,
      undefined,
      "Qual modo é o padrão?",
      "vinculado; conversa",
      "vinculado",
    )) as Record<string, any>;
    expect(decisionWait.handoff).toMatchObject({ kind: "decision" });
    // The command hands the settled question whole: the text the owner reads and the choices as data.
    expect(settledWaitCalls.at(-1)?.settled).toEqual({
      text: "Qual modo é o padrão?\nOpções:\n- vinculado\n- conversa\nRecomendação: vinculado",
      choice: {
        kind: "single",
        question: "Qual modo é o padrão?",
        options: [
          { id: "o1", label: "vinculado", fullText: "vinculado", risk: "unknown" },
          { id: "o2", label: "conversa", fullText: "conversa", risk: "unknown" },
        ],
        recommendation: { text: "vinculado", optionId: "o1" },
      },
    });
    expect(decisionWait.handoff.decisionId).toBe(`dec_fixture_${settledWaitCalls.length}`);
    expect(listOpenHandoffs(parentKey).find((h) => h.id === decisionWait.handoff.id)?.note).toBe(
      "Qual modo é o padrão?",
    );
    // Choices the owner cannot read as recorded are refused before anything is published.
    await expect(
      new SessionCommands().report(
        "x",
        undefined,
        true,
        "decision",
        undefined,
        undefined,
        "Qual modo?",
        "vin\u2028culado; conversa",
      ),
    ).rejects.toMatchObject({ code: "DECISION_QUESTION_INVALID" });
    // At the edge of a choice, where splitting and trimming would remove it, it is refused too, and nothing is sent.
    const callsBefore = settledWaitCalls.length;
    await expect(
      new SessionCommands().report(
        "x",
        undefined,
        true,
        "decision",
        undefined,
        undefined,
        "Qual modo?",
        "vinculado\uFEFF; conversa",
      ),
    ).rejects.toMatchObject({ code: "DECISION_QUESTION_INVALID" });
    expect(settledWaitCalls.length).toBe(callsBefore);
    // --choice-json goes only with a decision wait and never with the text flags.
    const choiceJson = JSON.stringify({
      kind: "yes_no",
      question: "Mergeio a #1?",
      options: [
        { id: "sim", label: "Sim", fullText: "Sim, mergear agora", risk: "irreversible" },
        { id: "nao", label: "Não", risk: "none" },
      ],
      recommendation: { text: "Sim", optionId: "sim" },
    });
    const reportFlags = (kind: string, askText?: string, json = choiceJson) =>
      new SessionCommands().report(
        "pronta",
        undefined,
        true,
        kind,
        "pr-1",
        undefined,
        askText,
        undefined,
        undefined,
        json,
      );
    const opposite = JSON.stringify({
      question: "Quando enviar?",
      options: [
        { id: "hoje", label: "Enviar hoje" },
        { id: "amanha", label: "Manter amanhã" },
      ],
      recommendation: { text: "Manter amanhã", optionId: "hoje" },
    });
    await expect(reportFlags("decision", undefined, opposite)).rejects.toMatchObject({
      code: "DECISION_QUESTION_INVALID",
    });
    expect(settledWaitCalls.length).toBe(callsBefore);
    await expect(reportFlags("merge")).rejects.toMatchObject({ code: "USAGE_ERROR" });
    await expect(reportFlags("decision", "Mergeio?")).rejects.toMatchObject({ code: "USAGE_ERROR" });
    // The wait's note is the question the choice generates.
    const structuredWait = (await reportFlags("decision")) as Record<string, any>;
    expect(listOpenHandoffs(parentKey).find((h) => h.id === structuredWait.handoff.id)?.note).toBe("Mergeio a #1?");
  });

  it("#1529: a decision ref is checked before publishing, a late report keeps the newer wait, and handoff-ack --redundant-with is wired to its guards", async () => {
    const { listOpenHandoffs, acknowledgeHandoffById } = await import("../../handoffs/service.js");
    const { openHandoff, getHandoff } = await import("../../handoffs/store.js");
    const { askDecisionRecord, getDecision } = await import("../../decisions/store.js");
    const { getDb } = await import("../../router/router-db.js");
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000529";
    const parentKey = "agent:dev:slack:ravi-slack:C123";
    const asChild = () => {
      resolvedSession = { sessionKey: childKey, name: "dev-slack-t-1529", agentId: "dev", agentCwd: "/tmp/dev" };
      toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1529" };
    };
    asChild();
    childThreadLifecycle = { parentSessionKey: parentKey };
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");

    // 1. A ref naming the parent's open decision is refused before anything is published, with its code and exit.
    const reportsBefore = reportedSlackThreads.length;
    await expect(
      new SessionCommands().report("Segue com a #220?", undefined, true, "decision", PARENT_DECISION_REF),
    ).rejects.toMatchObject({ code: "DECISION_ALREADY_OPEN", exitCode: 2 });
    expect(reportedSlackThreads.length).toBe(reportsBefore);
    expect(decisionRefChecks.at(-1)).toEqual({ sessionKey: childKey, ref: PARENT_DECISION_REF });
    expect(listOpenHandoffs(parentKey)).toEqual([]);
    // Other kinds never resolve a ref as a decision.
    const checksBefore = decisionRefChecks.length;
    await new SessionCommands().report("revisa", undefined, true, "review", PARENT_DECISION_REF);
    expect(decisionRefChecks.length).toBe(checksBefore);

    // 2. A report whose publishing overlaps another report of the same thread keeps the newer wait.
    const seenBefore = listOpenHandoffs(parentKey).map((h) => h.id);
    let concurrentId = "";
    duringReviewReport = () => {
      duringReviewReport = undefined;
      concurrentId = openHandoff({
        childSessionKey: childKey,
        parentSessionKey: parentKey,
        kind: "instruction",
        note: "R2",
        now: Date.now(),
      }).handoff.id;
    };
    let late: Record<string, any>;
    try {
      late = (await new SessionCommands().report("R1 publicada por último", undefined, true, "merge")) as Record<
        string,
        any
      >;
    } finally {
      duringReviewReport = undefined;
    }
    expect(seenBefore).toHaveLength(1);
    expect(late.handoff).toBeUndefined();
    expect(String(late.handoffError)).toContain(concurrentId);
    expect(listOpenHandoffs(parentKey).map((h) => h.id)).toEqual([concurrentId]);
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");

    // 2b. A decision report overtaken the same way (review B1 of 78b93c5): the command hands the waits it saw to the
    // one write that records question and wait, returns that write's refusal as handoffError and opens no fallback.
    const { DecisionWaitNotRecorded } = actualDecisionsServiceModule;
    const { HandoffReplacedConcurrently } = await import("../../handoffs/store.js");
    let decisionConcurrentId = "";
    duringReviewReport = () => {
      duringReviewReport = undefined;
      decisionConcurrentId = openHandoff({
        childSessionKey: childKey,
        parentSessionKey: parentKey,
        kind: "decision",
        note: "Pergunta B?",
        now: Date.now(),
      }).handoff.id;
    };
    recordDecisionWaitFixture = async (wait) => {
      // What the real write does when a wait it did not see is open: refuse, roll the question back.
      const newer = listOpenHandoffs(parentKey).find((open) => !wait.observedOpen.includes(open.id));
      if (newer) throw new DecisionWaitNotRecorded(new HandoffReplacedConcurrently(newer.id));
      throw new Error("expected a newer wait");
    };
    let lateDecision: Record<string, any>;
    try {
      lateDecision = (await new SessionCommands().report(
        "R1 de decisão publicada por último",
        undefined,
        true,
        "decision",
        undefined,
        undefined,
        "Pergunta A?",
      )) as Record<string, any>;
    } finally {
      duringReviewReport = undefined;
      recordDecisionWaitFixture = undefined;
    }
    expect(settledWaitCalls.at(-1)?.observedOpen).toEqual([]);
    expect(lateDecision.handoff).toBeUndefined();
    expect(lateDecision.decisionError).toBeUndefined();
    expect(String(lateDecision.handoffError)).toContain(decisionConcurrentId);
    expect(listOpenHandoffs(parentKey).map((h) => h.id)).toEqual([decisionConcurrentId]);
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");

    // 2c. A question refused before its wait (decisionError) falls back to a plain wait, under the same guard: both
    // errors are returned and the newer wait stays.
    let fallbackConcurrentId = "";
    duringReviewReport = () => {
      duringReviewReport = undefined;
      fallbackConcurrentId = openHandoff({
        childSessionKey: childKey,
        parentSessionKey: parentKey,
        kind: "instruction",
        note: "R2",
        now: Date.now(),
      }).handoff.id;
    };
    recordDecisionWaitFixture = async () => {
      throw new FixtureDecisionError("DECISION_REF_NOT_OPEN", "--ref names x, which is not an open decision.", {
        exitCode: 2,
      });
    };
    let bothErrors: Record<string, any>;
    try {
      bothErrors = (await new SessionCommands().report(
        "R1 com pergunta recusada",
        undefined,
        true,
        "decision",
        undefined,
        undefined,
        "Pergunta A?",
      )) as Record<string, any>;
    } finally {
      duringReviewReport = undefined;
      recordDecisionWaitFixture = undefined;
    }
    expect(String(bothErrors.decisionError)).toContain("not an open decision");
    expect(String(bothErrors.handoffError)).toContain(fallbackConcurrentId);
    expect(bothErrors.handoff).toBeUndefined();
    expect(listOpenHandoffs(parentKey).map((h) => h.id)).toEqual([fallbackConcurrentId]);
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");

    // 2d. The owner rule refuses before publishing (#1604 review B2): nothing is published, the open decision wait D and
    // its decision stay as they were.
    const previousD = openHandoff({
      childSessionKey: childKey,
      parentSessionKey: parentKey,
      kind: "decision",
      note: "Pergunta D?",
      decisionId: `dec_${"d".repeat(32)}`,
      now: Date.now(),
    }).handoff;
    const publishedBefore = reportedSlackThreads.length;
    decisionOwnerRefusalFixture = new FixtureDecisionError(
      "DECISION_OWNER_AMBIGUOUS",
      "This installation has more than one owner and the person asking is none of them.",
      { exitCode: 2 },
    );
    try {
      await expect(
        new SessionCommands().report(
          "R com dono ambíguo",
          undefined,
          true,
          "decision",
          undefined,
          undefined,
          "Pergunta E?",
        ),
      ).rejects.toMatchObject({ code: "DECISION_OWNER_AMBIGUOUS", exitCode: 2 });
    } finally {
      decisionOwnerRefusalFixture = undefined;
    }
    expect(reportedSlackThreads.length).toBe(publishedBefore);
    expect(listOpenHandoffs(parentKey).map((h) => [h.id, h.decisionId])).toEqual([
      [previousD.id, previousD.decisionId],
    ]);

    // 2e. The owner rule refuses only at the write (it passed before publishing): the report is out, no wait replaces D.
    recordDecisionWaitFixture = async () => {
      throw new FixtureDecisionError("DECISION_OWNER_UNREADABLE", "The installation's owners could not be read.", {
        exitCode: 1,
      });
    };
    let ownerRefusedAtWrite: Record<string, any>;
    try {
      ownerRefusedAtWrite = (await new SessionCommands().report(
        "R com donos ilegíveis na escrita",
        undefined,
        true,
        "decision",
        undefined,
        undefined,
        "Pergunta F?",
      )) as Record<string, any>;
    } finally {
      recordDecisionWaitFixture = undefined;
    }
    expect(reportedSlackThreads.length).toBe(publishedBefore + 1);
    expect(ownerRefusedAtWrite.handoff).toBeUndefined();
    expect(String(ownerRefusedAtWrite.decisionError)).toContain("could not be read");
    expect(String(ownerRefusedAtWrite.handoffError)).toContain("no owner");
    expect(listOpenHandoffs(parentKey).map((h) => [h.id, h.decisionId])).toEqual([
      [previousD.id, previousD.decisionId],
    ]);
    // 2e, text output (#1604 review N2): the prefix is printed once and no "ordinary wait" is claimed, since none opened.
    recordDecisionWaitFixture = async () => {
      throw new FixtureDecisionError("DECISION_OWNER_UNREADABLE", "The installation's owners could not be read.", {
        exitCode: 1,
      });
    };
    let ownerRefusedText: string;
    try {
      ownerRefusedText = await captureLogsAsync(() =>
        new SessionCommands().report(
          "R com donos ilegíveis, saída em texto",
          undefined,
          false,
          "decision",
          undefined,
          undefined,
          "Pergunta G?",
        ),
      );
    } finally {
      recordDecisionWaitFixture = undefined;
    }
    expect(ownerRefusedText.split("The wait was not recorded").length - 1).toBe(1);
    expect(ownerRefusedText).toContain("The wait was not recorded: the decision has no owner to go to.");
    expect(ownerRefusedText).toContain("The decision was not recorded: The installation's owners could not be read.");
    expect(ownerRefusedText).not.toContain("ordinary wait");
    expect(listOpenHandoffs(parentKey).map((h) => [h.id, h.decisionId])).toEqual([
      [previousD.id, previousD.decisionId],
    ]);
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");

    // 3. handoffs --json shows the decision a wait recorded; handoff-ack --redundant-with goes through its guards.
    const origin = { type: "thread" as const, id: "slack-thread:req-1529", chatId: "chat-1529", sessionKey: childKey };
    const dup = askDecisionRecord(origin, { key: "pausa", ask: "Pausa?", ownerType: "unassigned" }).decision;
    const kept = askDecisionRecord(origin, { key: "segue", ask: "Segue?", ownerType: "unassigned" }).decision;
    const wait = openHandoff({
      childSessionKey: childKey,
      parentSessionKey: parentKey,
      kind: "decision",
      note: "Pausa?",
      decisionId: dup.id,
      now: Date.now(),
    }).handoff;
    const plain = openHandoff({
      childSessionKey: "agent:dev:slack:ravi-slack:C123:thread:1713000000.000530",
      parentSessionKey: parentKey,
      kind: "instruction",
      note: "sem decisão",
      now: Date.now(),
    }).handoff;
    const listed = (await new SessionCommands().handoffs(undefined, true)) as Record<string, any>;
    expectReturnShape(sessionHandoffsReturnSchema, listed);
    expect(listed.handoffs.find((h: any) => h.id === wait.id)?.decisionId).toBe(dup.id);
    expect(listed.handoffs.find((h: any) => h.id === plain.id)?.decisionId).toBeNull();

    resolvedSession = { sessionKey: parentKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    await expect(new SessionCommands().handoffAck(wait.id, "pai", true, kept.id)).rejects.toMatchObject({
      code: "USAGE_ERROR",
    });
    await expect(new SessionCommands().handoffAck(wait.id, undefined, true, "   ")).rejects.toMatchObject({
      code: "USAGE_ERROR",
    });
    // A tool context that only names the parent (no issued context), or an issued context of a third session.
    for (const ctx of [
      { sessionKey: parentKey, sessionName: "dev-slack" },
      { sessionKey: "agent:dev:third", context: { sessionKey: "agent:dev:third" } },
    ]) {
      toolContext = ctx;
      await expect(new SessionCommands().handoffAck(wait.id, undefined, true, kept.id)).rejects.toMatchObject({
        code: "DECISION_REDUNDANT_NOT_PARENT",
      });
      expect(getHandoff(wait.id)?.status).toBe("open");
    }
    // The parent's issued context: an invalid other id is refused by the guard and closes nothing.
    toolContext = { sessionKey: parentKey, context: { sessionKey: parentKey } };
    await expect(
      new SessionCommands().handoffAck(wait.id, undefined, true, `dec_${"0".repeat(32)}`),
    ).rejects.toMatchObject({
      code: "DECISION_REDUNDANT_REF_INVALID",
      exitCode: 2,
    });
    expect(getHandoff(wait.id)?.status).toBe("open");
    // And the valid claim closes the wait, retires only its decision, answers nothing, and records the detail.
    const acked = (await new SessionCommands().handoffAck(wait.id, undefined, true, kept.id)) as Record<string, any>;
    expectReturnShape(sessionHandoffAckReturnSchema, acked);
    expect(acked).toMatchObject({ changed: true, status: "acknowledged" });
    expect(getHandoff(wait.id)?.ackReason).toBe(`redundant with ${kept.id}`);
    expect(getDecision(dup.id)).toMatchObject({ status: "superseded", answer: null, answeredAt: null });
    expect(getDecision(kept.id)).toMatchObject({ status: "open", revision: kept.revision, ask: "Segue?" });
    const history = getDb()
      .query("SELECT snapshot_json AS snapshot FROM decision_history WHERE decision_id = ? AND type = 'superseded'")
      .all(dup.id) as Array<{ snapshot: string }>;
    expect(history.map((row) => JSON.parse(row.snapshot).detail)).toEqual([{ redundantWith: kept.id }]);
    const answers = getDb()
      .query("SELECT COUNT(*) AS n FROM decision_deliveries WHERE decision_id = ? AND kind = 'answer'")
      .get(dup.id) as { n: number };
    expect(answers.n).toBe(0);
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");
  });

  it("handoffs --audit reads the PR of each open wait and reports the waits that outlived it, closing nothing", async () => {
    const { listOpenHandoffs, acknowledgeHandoffById, declareHandoff } = await import("../../handoffs/service.js");
    const { setReviewGithubReadForTest } = await import("../../handoffs/review-dispatch.js");
    const { setHandoffEventPublisherForTest } = await import("../../handoffs/events.js");
    setHandoffEventPublisherForTest(async () => {});
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");
    const parentKey = "agent:dev:slack:ravi-slack:C123";
    const merged = "1".repeat(40);
    const old = "2".repeat(40);
    const head = "3".repeat(40);
    const tenMinutesAgo = Date.now() - 10 * 60_000;
    const ended = await declareHandoff({
      childSessionKey: "agent:dev:audit-reviewer",
      parentSessionKey: parentKey,
      kind: "instruction",
      ref: `filipexyz/ravi#1500@${merged}`,
      now: tenMinutesAgo,
    });
    const moved = await declareHandoff({
      childSessionKey: "agent:dev:audit-codex",
      parentSessionKey: parentKey,
      kind: "merge",
      ref: `filipexyz/ravi#1501@${old}`,
      // Older than the few minutes a fresh wait is shielded from a head read that may lag its push.
      now: tenMinutesAgo,
    });
    // A verdict that names only its SHA is tied to no PR: the audit says so and how to tie it.
    const plain = await declareHandoff({
      childSessionKey: "agent:dev:audit-plain",
      parentSessionKey: parentKey,
      kind: "instruction",
      ref: head,
      now: tenMinutesAgo,
    });
    // A ref that only looks like a PR ref is untied with no reason: the text still names it (round 9).
    const loose = await declareHandoff({
      childSessionKey: "agent:dev:audit-loose",
      parentSessionKey: parentKey,
      kind: "merge",
      ref: "o/r#1@next",
      now: tenMinutesAgo,
    });
    // A hundred closed waits newer than the open ones: the history cut must not hide the open ones (B5).
    for (let n = 0; n < 100; n++)
      await declareHandoff({
        childSessionKey: `agent:dev:audit-history-${n}`,
        parentSessionKey: parentKey,
        kind: "merge",
        ref: null,
        closedReason: "done",
      });
    // Only PRs of a repository this install follows are read (any follow of the repository).
    const { dbCreateTrigger, dbDeleteTrigger } = await import("../../triggers/triggers-db.js");
    const follow = dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#1435",
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: "dev-slack-t-1713000000000100",
    });
    const reads: string[] = [];
    setReviewGithubReadForTest(async (endpoint) => {
      reads.push(endpoint);
      if (endpoint.endsWith("/pulls/1500")) return { state: "closed", merged: true };
      return { state: "open", head: { sha: head } };
    });
    try {
      const result = (await new SessionCommands().handoffs(undefined, true, false, true)) as Record<string, any>;
      expectReturnShape(sessionHandoffsReturnSchema, result);
      expect(result.audit.counts).toEqual({ live: 0, prEnded: 1, headMoved: 1, untied: 2, unread: 0 });
      expect(result.audit.findings).toEqual(
        expect.arrayContaining([
          { handoffId: ended.id, verdict: "pr-ended", pr: "filipexyz/ravi#1500", reason: "PR merged" },
          { handoffId: moved.id, verdict: "head-moved", pr: "filipexyz/ravi#1501", reason: "PR head moved: 3333333" },
        ]),
      );
      expect(result.audit.findings.find((f: any) => f.handoffId === plain.id)?.reason).toContain(
        `ravi sessions report "<one line for the parent>" --awaiting instruction --ref <owner/repo#n>@${head}`,
      );
      expect(reads.sort()).toEqual(["repos/filipexyz/ravi/pulls/1500", "repos/filipexyz/ravi/pulls/1501"]);
      // The text output prints it too, not only the JSON (review of #1435, B9).
      const human = await captureLogsAsync(() => new SessionCommands().handoffs(undefined, false, false, true));
      expect(human).toContain(`--awaiting instruction --ref <owner/repo#n>@${head}`);
      expect(human).toContain(`- ${loose.id}  untied`);
      // With --all the history shows the newest 100 rows, and the audit still covers every open wait.
      reads.length = 0;
      const withHistory = (await new SessionCommands().handoffs(undefined, true, true, true)) as Record<string, any>;
      expect(withHistory.handoffs).toHaveLength(100);
      expect(withHistory.audit.counts).toEqual({ live: 0, prEnded: 1, headMoved: 1, untied: 2, unread: 0 });
      // A report, not an action: the audit closes nothing.
      expect(
        listOpenHandoffs(parentKey)
          .map((h) => h.id)
          .sort(),
      ).toEqual([ended.id, moved.id, plain.id, loose.id].sort());
      // Without --audit nothing is read and the payload has no audit.
      reads.length = 0;
      const nothing = (await new SessionCommands().handoffs(undefined, true)) as Record<string, any>;
      expect(nothing).not.toHaveProperty("audit");
      expect(reads).toEqual([]);
    } finally {
      setReviewGithubReadForTest(null);
      setHandoffEventPublisherForTest(null);
      dbDeleteTrigger(follow.id);
      for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");
    }
  });

  it("the arguments the audit's tie command parses to record the wait tied to the PR, for every kind (B9)", async () => {
    const { getHandoff } = await import("../../handoffs/store.js");
    const { acknowledgeHandoffById, listOpenHandoffs } = await import("../../handoffs/service.js");
    const { setHandoffEventPublisherForTest } = await import("../../handoffs/events.js");
    setHandoffEventPublisherForTest(async () => {});
    const sha = "4".repeat(40);
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000400";
    const parentKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000400",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1713000000000400" };
    childThreadLifecycle = { parentSessionKey: parentKey, initialPrompt: "Construa a feature X" };
    try {
      // The same arguments `src/handoffs/tie-command-parse.test.ts` proves the real parser produces from the command.
      for (const kind of ["instruction", "dispatch", "merge", "review"] as const) {
        const result = (await new SessionCommands().report(
          "<one line for the parent>",
          undefined,
          true,
          kind,
          `filipexyz/ravi#1500@${sha}`,
        )) as Record<string, any>;
        expect(getHandoff(result.handoff.id)?.ref).toBe(`filipexyz/ravi#1500@${sha}`);
        await acknowledgeHandoffById(result.handoff.id, "test reset");
      }
    } finally {
      setHandoffEventPublisherForTest(null);
      for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");
    }
  });

  it("report --awaiting review --pr opens the review only for the PR head with a green gate", async () => {
    const { listOpenHandoffs, acknowledgeHandoffById } = await import("../../handoffs/service.js");
    const { setReviewGithubReadForTest } = await import("../../handoffs/review-dispatch.js");
    const sha = "135fbbc78acc79545ca641d4ae21819c56d498e1";
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000100";
    const parentKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000100",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1713000000000100" };
    childThreadLifecycle = { parentSessionKey: parentKey };
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");

    for (const [args, label] of [
      [["review", undefined, "filipexyz/ravi#938"], "no ref"],
      [["review", sha.slice(0, 8), "filipexyz/ravi#938"], "short sha"],
      [["decision", sha, "filipexyz/ravi#938"], "not a review or merge"],
      [["review", sha, "ravi#938"], "bad pr"],
    ] as const) {
      await expect(
        new SessionCommands().report("pronta", undefined, true, args[0], args[1], args[2]),
        label,
      ).rejects.toMatchObject({ code: "USAGE_ERROR" });
    }

    const { dbCreateTrigger, dbDeleteTrigger } = await import("../../triggers/triggers-db.js");
    let followId: string | null = null;
    let gate: { status: string; conclusion: string | null } = { status: "in_progress", conclusion: null };
    let pull: Record<string, unknown> = { state: "open", head: { sha } };
    // The head the check-runs belong to follows the PR, and the changed files decide how many reviewers open.
    let headSha = sha;
    let changedFiles: unknown = [{ filename: "src/handoffs/service.ts", status: "modified", patch: "@@\n+x" }];
    const readGithub = async (endpoint: string) => {
      if (endpoint.endsWith("/pulls/938")) return pull;
      if (endpoint.includes("/pulls/938/files")) {
        if (changedFiles instanceof Error) throw changedFiles;
        return changedFiles;
      }
      return {
        check_runs: [
          {
            id: 7,
            name: "Quality Gate",
            head_sha: headSha,
            status: gate.status,
            conclusion: gate.conclusion,
            completed_at: gate.conclusion ? "2026-11-23T23:33:30Z" : null,
          },
        ],
      };
    };
    setReviewGithubReadForTest(readGithub);
    try {
      // Only a PR this thread follows (the follow `pr publish` arms) can be reviewed by the runtime.
      const stranger = (await new SessionCommands().report(
        "PR alheia",
        undefined,
        true,
        "review",
        sha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expect(stranger.reviewDispatch).toEqual({
        status: "skipped",
        reason: "this thread does not follow filipexyz/ravi#938 (publish it from here with ravi pr publish)",
      });
      const follow = dbCreateTrigger({
        name: "gh-follow:filipexyz/ravi#938",
        topic: "ravi.watch.github.>",
        message: "follow",
        replySession: "dev-slack-t-1713000000000100",
      });
      followId = follow.id;
      const pending = (await new SessionCommands().report(
        "PR 2 pronta",
        undefined,
        true,
        "review",
        sha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expectReturnShape(sessionReportReturnSchema, pending);
      expect(pending.reviewDispatch).toEqual({
        status: "skipped",
        reason: "quality gate still running; report again with the same flags when it passes",
      });
      // With --pr the wait names the PR, so it closes by itself when the PR does.
      expect(pending.handoff).toMatchObject({ kind: "review", status: "open", ref: `filipexyz/ravi#938@${sha}` });
      expect(reportedSlackThreads.at(-1)?.message).toContain("Revisão não despachada pelo runtime: quality gate");

      gate = { status: "completed", conclusion: "success" };
      // The reviewer's thread opens at the parent's Slack channel, like any create-thread from a thread.
      realGetOrCreateSession(parentKey, "dev", "/tmp/dev", { name: "dev-slack" });
      realGetOrCreateSession(childKey, "dev", "/tmp/dev", {
        name: "dev-slack-t-1713000000000100",
      });
      toolContext = {
        sessionKey: childKey,
        sessionName: "dev-slack-t-1713000000000100",
        source: {
          channel: "slack",
          accountId: "ravi-slack",
          instanceId: "ravi-slack",
          chatId: "C123",
          canonicalChatId: "chat_slack",
        },
      };
      chatRecords.set("chat_slack", {
        id: "chat_slack",
        title: "ravi",
        channel: "slack",
        instanceId: "ravi-slack",
        platformChatId: "C123",
        chatType: "channel",
      });
      routerConfig = {
        agents: {},
        channels: {
          "ravi-slack": {
            name: "ravi-slack",
            provider: "slack",
            enabled: true,
            credentialConnection: "ravi-slack-secret",
          },
        },
        instances: {},
        instanceToAccount: {},
      };
      // Without the author's model, "another model" cannot be kept: no dispatch.
      const unknownModel = (await new SessionCommands().report(
        "PR 2 pronta",
        undefined,
        true,
        "review",
        sha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expect(unknownModel.reviewDispatch).toEqual({
        status: "skipped",
        reason: "the author's model is unknown, so another model cannot be chosen",
      });
      routerConfig.agents = { dev: { id: "dev", provider: "claude", model: "opus" } };

      // Every guard leaves the wait on the parent and says why, without opening anything.
      const lifecyclesAtGuards = createdSlackThreadLifecycles.length;
      const guarded = async () =>
        (
          (await new SessionCommands().report(
            "PR 2 pronta",
            undefined,
            true,
            "review",
            sha,
            "filipexyz/ravi#938",
          )) as Record<string, any>
        ).reviewDispatch;
      pull = { state: "closed", head: { sha } };
      expect(await guarded()).toEqual({ status: "skipped", reason: "the PR is not open at this SHA" });
      pull = { state: "open", head: { sha: "b".repeat(40) } };
      expect(await guarded()).toEqual({ status: "skipped", reason: "the PR is not open at this SHA" });
      pull = { state: "open", head: { sha } };
      gate = { status: "completed", conclusion: "failure" };
      expect(await guarded()).toEqual({ status: "skipped", reason: "quality gate concluded failure" });
      gate = { status: "completed", conclusion: "success" };
      const { dbSetSetting, dbDeleteSetting } = await import("../../router/router-db.js");
      dbSetSetting("handoffs.review.autoDispatch", "off");
      try {
        expect(await guarded()).toEqual({ status: "skipped", reason: "auto-dispatch is off" });
      } finally {
        dbDeleteSetting("handoffs.review.autoDispatch");
      }
      expect(createdSlackThreadLifecycles.length).toBe(lifecyclesAtGuards);

      const lifecyclesBefore = createdSlackThreadLifecycles.length;
      // The reviewer agent exists: the reviewer's thread runs in its minimal workspace.
      routerConfig.agents.reviewer = { id: "reviewer", cwd: "/tmp/reviewer" } as never;
      const green = (await new SessionCommands().report(
        "PR 2 pronta",
        undefined,
        true,
        "review",
        sha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expectReturnShape(sessionReportReturnSchema, green);
      expect(green.reviewDispatch).toMatchObject({
        status: "dispatched",
        replayed: false,
        provider: "claude",
        model: "sonnet",
        publishPending: false,
        gate: { name: "Quality Gate", checkRunId: 7 },
      });
      // Nothing is left for the parent to dispatch: the wait closes, with the reviewer's request as the reason.
      expect(green.handoff).toMatchObject({ kind: "review", status: "acknowledged" });
      expect(createdSlackThreadLifecycles.length).toBe(lifecyclesBefore + 1);
      // Read before toMatchObject: its asymmetric matcher replaces the field it matches on the stored object.
      const normalBrief = String(createdSlackThreadLifecycles.at(-1)?.initialPrompt);
      expect(createdSlackThreadLifecycles.at(-1)).toMatchObject({
        parentSessionKey: parentKey,
        initialPrompt: expect.stringContaining(`SHA a revisar: ${sha}`),
        providerOverride: "claude",
        effortOverride: "high",
        // The reviewer runs as the reviewer agent, not as the parent with its orchestration instructions.
        childAgentId: "reviewer",
      });
      expect(createdSlackThreadLifecycles.at(-1)?.workspaceInstructions).toBeUndefined();
      expect(reportedSlackThreads.at(-1)?.message).toContain("Revisão despachada pelo runtime:");
      expect(listOpenHandoffs(parentKey)).toHaveLength(0);

      // The same review again, with another note and the repo spelled differently, returns the first request.
      const again = (await new SessionCommands().report(
        "PR 2 pronta; notas de teste manual acrescentadas",
        undefined,
        true,
        "review",
        sha,
        "FilipeXYZ/Ravi#938",
      )) as Record<string, any>;
      expect(again.reviewDispatch).toMatchObject({ status: "dispatched", replayed: true, publishPending: false });
      expect(again.handoff).toMatchObject({ kind: "review", status: "acknowledged" });
      expect(createdSlackThreadLifecycles.length).toBe(lifecyclesBefore + 1);
      expect(again.reviewDispatch.requestId).toBe(green.reviewDispatch.requestId);
      // The repeat says it is the same review: no gate was read now, so none is printed (30/11: "null success").
      expect(reportedSlackThreads.at(-1)?.message).toContain("Revisão deste head já tinha sido aberta pelo runtime:");
      expect(reportedSlackThreads.at(-1)?.message).not.toContain("null");

      // A normal PR opens one reviewer: the brief carries the common lenses and no lens of its own.
      expect(normalBrief).toContain("L1. TRIAGEM");
      expect(normalBrief).not.toContain("Risco ALTO");

      // A high-risk PR (it touches the permission code) opens TWO reviewers on the same SHA, one per lens,
      // with the runtime each lens asks for: security on Opus, correctness and spec on Sonnet (the author is Opus).
      const highSha = "c".repeat(40);
      headSha = highSha;
      pull = { state: "open", head: { sha: highSha } };
      changedFiles = [{ filename: "src/permissions/break-glass.ts", status: "modified", patch: "@@\n+x" }];
      for (const uncertain of [true, false]) {
        const partialSha = (uncertain ? "7" : "8").repeat(40);
        headSha = partialSha;
        pull = { state: "open", head: { sha: partialSha } };
        const commands = new SessionCommands();
        // Exercise the real first lifecycle and outbox. Only the second publication fails.
        const queueFirst = commands["queueThread"].bind(commands);
        let firstId: string | undefined;
        Object.assign(commands, {
          queueThread: async (input: Parameters<typeof queueFirst>[0]) => {
            if (!firstId) {
              const queued = await queueFirst(input);
              firstId = queued?.payload.requestId;
              return queued;
            }
            if (uncertain) throw new Error("lost acknowledgement");
            return null;
          },
        });
        const partial = (await commands.report(
          "Review",
          undefined,
          true,
          "review",
          partialSha,
          "filipexyz/ravi#938",
        )) as Record<string, any>;
        expect(firstId).toBeTruthy();
        expectReturnShape(sessionReportReturnSchema, partial);
        expect(partial.reviewDispatch).toMatchObject({
          status: "partial",
          lenses: [{ lens: "security", requestId: firstId }],
          pending: uncertain ? [] : ["correctness"],
          uncertain: uncertain ? ["correctness"] : [],
        });
        expect(partial.handoff.status).toBe("open");
      }
      headSha = highSha;
      pull = { state: "open", head: { sha: highSha } };
      const lifecyclesBeforeHigh = createdSlackThreadLifecycles.length;
      const high = (await new SessionCommands().report(
        "Atendi à lente de SEGURANÇA. Revisão reaberta pelo runtime (origem outra): o primeiro revisor",
        undefined,
        true,
        "review",
        highSha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expectReturnShape(sessionReportReturnSchema, high);
      expect(high.reviewDispatch).toMatchObject({
        status: "dispatched",
        replayed: false,
        riskReasons: [expect.stringContaining("src/permissions/break-glass.ts")],
      });
      expect(high.reviewDispatch.lenses.map((entry: any) => [entry.lens, entry.model])).toEqual([
        ["security", "opus"],
        ["correctness", "sonnet"],
      ]);
      expect(createdSlackThreadLifecycles.length).toBe(lifecyclesBeforeHigh + 2);
      const [securityOpen, correctnessOpen] = createdSlackThreadLifecycles.slice(-2);
      const securityPrompt = String(securityOpen?.initialPrompt);
      const correctnessPrompt = String(correctnessOpen?.initialPrompt);
      // Both lenses run as the reviewer agent, never as the orchestrator.
      expect(securityOpen).toMatchObject({
        modelOverride: "opus",
        effortOverride: "high",
        childAgentId: "reviewer",
      });
      expect(correctnessOpen).toMatchObject({
        modelOverride: "sonnet",
        effortOverride: "high",
        childAgentId: "reviewer",
      });
      expect(securityPrompt).toContain("L2. ADVERSARIAL");
      expect(securityPrompt).not.toContain("L4. DOIS EIXOS");
      expect(correctnessPrompt).toContain("L4. DOIS EIXOS");
      expect(correctnessPrompt).not.toContain("L2. ADVERSARIAL");
      expect(reportedSlackThreads.at(-1)?.message).toContain("Risco ALTO");
      expect(reportedSlackThreads.at(-1)?.message).toContain("duas revisões despachadas pelo runtime no mesmo SHA");

      // Use the actual queued prompt and id, including the author's mention of another lens.
      {
        const { buildFallbackBrief, isRuntimeReviewRecord, isFallbackReviewPrompt, reviewFallbackKey } = await import(
          "../../handoffs/review-liveness.js"
        );
        const { slackThreadRequestIdForKey } = await import("../../channels/slack/thread-request-identity.js");
        const queued = {
          initialPrompt: correctnessPrompt,
          parentSessionKey: String(correctnessOpen?.parentSessionKey),
          requestId: String(correctnessOpen?.requestId),
        };
        expect(correctnessPrompt).toContain("Atendi à lente de SEGURANÇA");
        expect(isRuntimeReviewRecord(queued, slackThreadRequestIdForKey)).toBe(true);
        expect(isFallbackReviewPrompt(correctnessPrompt)).toBe(false);
        const fallback = {
          ...queued,
          initialPrompt: buildFallbackBrief(correctnessPrompt, {
            origin: queued.requestId,
            cause: "timeout",
            from: "first",
            to: "second",
          }),
          requestId: slackThreadRequestIdForKey(queued.parentSessionKey, reviewFallbackKey(queued.requestId)),
        };
        expect(isRuntimeReviewRecord(fallback, slackThreadRequestIdForKey)).toBe(true);
        expect(fallback.initialPrompt).toContain("lente=correção e spec");
        const saved = childThreadLifecycle;
        try {
          for (const attempt of [fallback, queued]) {
            childThreadLifecycle = attempt;
            const merge = (suffix: string) =>
              new SessionCommands().report(
                `MERGEÁVEL.\nREGISTRO: revisor=test lente=correção e spec sha=${highSha} achados=/tmp/review-ravi-938-ccccccc${suffix}.md`,
                undefined,
                true,
                "merge",
                highSha,
                "filipexyz/ravi#938",
              );
            await expect(merge("")).rejects.toMatchObject({ code: "REVIEW_RECORD_REQUIRED" });
            const result = (await merge(
              attempt === fallback ? "-correcao-1234abcdEFGH" : "-correcao-5678ijklMNOP",
            )) as Record<string, any>;
            expect(result.handoff.ref).toBe(`filipexyz/ravi#938@${highSha}`);
            await acknowledgeHandoffById(result.handoff.id, "test reset");
          }
        } finally {
          childThreadLifecycle = saved;
        }
      }

      // The same report again opens nothing, and reads nothing from GitHub: both reviews of the head exist already.
      setReviewGithubReadForTest(async () => {
        throw new Error("a replay must not read GitHub");
      });
      const highAgain = (await new SessionCommands().report(
        "PR de permissão pronta (de novo)",
        undefined,
        true,
        "review",
        highSha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expect(highAgain.reviewDispatch).toMatchObject({ status: "dispatched", replayed: true });
      expect(highAgain.reviewDispatch.lenses.every((entry: any) => entry.replayed)).toBe(true);
      expect(createdSlackThreadLifecycles.length).toBe(lifecyclesBeforeHigh + 2);
      setReviewGithubReadForTest(readGithub);

      // The second root's staged job is gone (staging is atomic with the lifecycle insert, so only retention or loss
      // removes it). A replay never rebuilds it: absence may hide an actual send. The lens stays pending until the
      // outbox holds the job again.
      {
        const [firstId, secondId] = high.reviewDispatch.lenses.map((l: { requestId: string }) => l.requestId);
        const missing = [...savedOutboundJobs.keys()].find((key) => key.startsWith(secondId + ":"))!;
        expect(missing).toBeTruthy();
        const repeat = () =>
          new SessionCommands().report("Retry", undefined, true, "review", highSha, "filipexyz/ravi#938") as Promise<
            Record<string, any>
          >;
        const staged = savedOutboundJobs.get(missing)!;
        savedOutboundJobs.delete(missing);
        const before = storedSlackThreadRequests.size;
        try {
          const pending = await repeat();
          expect(pending.handoff.status).toBe("open");
          expect(pending.reviewDispatch).toMatchObject({
            status: "partial",
            reason: "review root not accepted by outbox",
            lenses: [{ lens: "security", requestId: firstId }],
            pending: ["correctness"],
            uncertain: [],
          });
          expect(savedOutboundJobs.has(missing)).toBeFalse();
        } finally {
          savedOutboundJobs.set(missing, staged);
        }
        const repaired = await repeat();
        expect(repaired.reviewDispatch.status).toBe("dispatched");
        expect(savedOutboundJobs.has(missing)).toBeTrue();
        expect(repaired.handoff.status).toBe("acknowledged");
        const calls = publishedOutboundJobs.length;
        await repeat();
        expect(storedSlackThreadRequests.size).toBe(before);
        expect(publishedOutboundJobs.length).toBe(calls);
        const firstRow = storedSlackThreadRequests.get(firstId)!;
        const secondRow = storedSlackThreadRequests.get(secondId)!;
        storedSlackThreadRequests.delete(secondId);
        setReviewGithubReadForTest(async (endpoint) => {
          if (endpoint.includes("check-runs")) throw new Error("gate unavailable");
          return readGithub(endpoint);
        });
        try {
          const unavailable = await repeat();
          expect(unavailable.handoff.status).toBe("open");
          expect(unavailable.reviewDispatch).toMatchObject({
            status: "partial",
            lenses: [{ lens: "security", requestId: firstId }],
            pending: ["correctness"],
            uncertain: [],
          });
        } finally {
          storedSlackThreadRequests.set(secondId, secondRow);
          setReviewGithubReadForTest(readGithub);
        }
        // Fail the first lens between the report and the wait write. (There is no repair window to race: a lens
        // whose staged job is gone is never rebuilt, so no evidence is read to repair it; a closed first lens is
        // covered by the loop below.)
        duringReviewReport = () => {
          firstRow.status = "failed";
        };
        try {
          const changed = await repeat();
          expect(savedOutboundJobs.has(missing)).toBeTrue();
          expect(changed.handoff.status).toBe("open");
          expect(changed.reviewDispatch).toMatchObject({
            status: "partial",
            lenses: [{ lens: "correctness", requestId: secondId }],
            pending: ["security"],
            uncertain: [],
          });
        } finally {
          firstRow.status = "queued";
          duringReviewReport = undefined;
          setReviewGithubReadForTest(readGithub);
        }
        for (const status of ["closed", "failed"]) {
          firstRow.status = status;
          const partial = await repeat();
          expect(partial.reviewDispatch).toMatchObject({
            status: "partial",
            lenses: [{ lens: "correctness", requestId: secondId }],
            pending: ["security"],
          });
          expect(partial.handoff.status).toBe("open");
        }
        firstRow.status = "queued";
        await repeat();
      }

      // A file list that cannot be read counts as high risk (one more review beats the riskiest change reviewed once).
      const blindSha = "d".repeat(40);
      headSha = blindSha;
      pull = { state: "open", head: { sha: blindSha } };
      changedFiles = new Error("gh api: 502");
      const lifecyclesBeforeBlind = createdSlackThreadLifecycles.length;
      const blind = (await new SessionCommands().report(
        "PR pronta",
        undefined,
        true,
        "review",
        blindSha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expect(blind.reviewDispatch.lenses).toHaveLength(2);
      expect(blind.reviewDispatch.riskReasons[0]).toContain("file list not read");
      expect(createdSlackThreadLifecycles.length).toBe(lifecyclesBeforeBlind + 2);

      // The reviewer runtime is configurable and opt-in: codex is chosen only while its last smoke or review finished.
      {
        const { dbSetSetting, dbDeleteSetting } = await import("../../router/router-db.js");
        const { recordReviewHealth } = await import("../../handoffs/review-runtime.js");
        const { reviewFallbackKey } = await import("../../handoffs/review-liveness.js");
        const { slackThreadRequestIdForKey } = await import("../../channels/slack/thread-request-identity.js");
        const normalFiles = [{ filename: "src/handoffs/service.ts", status: "modified", patch: "@@\n+x" }];
        const dispatchFor = async (shaForPr: string) => {
          headSha = shaForPr;
          pull = { state: "open", head: { sha: shaForPr } };
          changedFiles = normalFiles;
          return (await new SessionCommands().report(
            "PR pronta",
            undefined,
            true,
            "review",
            shaForPr,
            "filipexyz/ravi#938",
          )) as Record<string, any>;
        };
        dbSetSetting("handoffs.review.provider", "codex");
        dbSetSetting("handoffs.review.model", "gpt-6-astra");
        try {
          // No smoke or review of codex on record: the default stays Claude and the report says why.
          const unproven = await dispatchFor("e".repeat(40));
          expect(unproven.reviewDispatch).toMatchObject({ status: "dispatched", provider: "claude", model: "sonnet" });
          expect(unproven.reviewDispatch.runtimeNote).toContain("no smoke or review on record");
          expect(reportedSlackThreads.at(-1)?.message).toContain("Revisor no padrão Claude:");

          // A healthy codex reviews, with the model the setting names.
          recordReviewHealth("codex", true, "smoke", Date.now());
          const healthy = await dispatchFor("f".repeat(40));
          expect(healthy.reviewDispatch).toMatchObject({
            status: "dispatched",
            provider: "codex",
            model: "gpt-6-astra",
          });
          expect(healthy.reviewDispatch.runtimeNote).toBeUndefined();
          expect(createdSlackThreadLifecycles.at(-1)).toMatchObject({
            providerOverride: "codex",
            modelOverride: "gpt-6-astra",
          });

          // A codex that failed is not used again until a smoke or review of it finishes.
          recordReviewHealth("codex", false, "review: stalled", Date.now());
          const failed = await dispatchFor("1".repeat(40));
          expect(failed.reviewDispatch).toMatchObject({ provider: "claude" });

          // When the runtime reopened a dead review on the fallback runtime, the repeat report finds the fallback.
          const original = storedSlackThreadRequests.get(healthy.reviewDispatch.requestId)!;
          original.status = "failed";
          const lostRepeat = await dispatchFor("f".repeat(40));
          expect(lostRepeat.reviewDispatch).toMatchObject({
            status: "skipped",
            reason: expect.stringContaining("failed"),
          });
          storedSlackThreadRequests.set(
            slackThreadRequestIdForKey(parentKey, reviewFallbackKey(String(original.requestId))),
            {
              ...original,
              requestId: "slack-thread:fallback",
              status: "open",
              providerOverride: "claude",
              modelOverride: "sonnet",
            },
          );
          const found = await dispatchFor("f".repeat(40));
          expect(found.reviewDispatch).toMatchObject({
            status: "dispatched",
            replayed: true,
            requestId: "slack-thread:fallback",
            provider: "claude",
            model: "sonnet",
          });
        } finally {
          dbDeleteSetting("handoffs.review.provider");
          dbDeleteSetting("handoffs.review.model");
          dbDeleteSetting("handoffs.review.health.codex");
        }
      }

      // The first PR head keeps its single review: one is opened for a normal PR, never two.
      headSha = sha;
      pull = { state: "open", head: { sha } };
      changedFiles = [{ filename: "src/handoffs/service.ts", status: "modified", patch: "@@\n+x" }];

      // A review whose thread closed is not "dispatched" any more: the wait goes back to the parent.
      storedSlackThreadRequests.get(green.reviewDispatch.requestId)!.status = "closed";
      const closed = (await new SessionCommands().report(
        "PR 2 pronta",
        undefined,
        true,
        "review",
        sha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expect(closed.reviewDispatch).toMatchObject({ status: "skipped", reason: expect.stringContaining("is closed") });
      expect(closed.handoff).toMatchObject({ kind: "review", status: "open" });

      // A merge wait never dispatches a review, even on a followed PR with a green gate.
      const lifecyclesAtMerge = createdSlackThreadLifecycles.length;
      const mergeWait = (await new SessionCommands().report(
        "MERGEÁVEL",
        undefined,
        true,
        "merge",
        sha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expect(mergeWait.reviewDispatch).toBeUndefined();
      expect(mergeWait.handoff).toMatchObject({ kind: "merge", status: "open", ref: `filipexyz/ravi#938@${sha}` });
      expect(createdSlackThreadLifecycles.length).toBe(lifecyclesAtMerge);

      // A wait declared after the PR merged (its event went to nobody) is recorded already closed.
      pull = { state: "closed", merged: true, head: { sha } };
      const late = (await new SessionCommands().report(
        "MERGEÁVEL",
        undefined,
        true,
        "merge",
        sha,
        "filipexyz/ravi#938",
      )) as Record<string, any>;
      expect(late.handoff).toMatchObject({ kind: "merge", status: "acknowledged" });
      expect(reportedSlackThreads.at(-1)?.message).toContain("já está mergeada: a espera nasce fechada");
      expect(listOpenHandoffs(parentKey)).toHaveLength(0);

      // A PR this thread does not follow is never read: its state is not exposed in the report and the wait
      // stays open, even when the PR is long merged.
      const reads: string[] = [];
      setReviewGithubReadForTest(async (endpoint) => {
        reads.push(endpoint);
        return { state: "closed", merged: true, head: { sha } };
      });
      const reportsBeforeAlien = reportedSlackThreads.length;
      const alien = (await new SessionCommands().report(
        "PR alheia",
        undefined,
        true,
        "merge",
        sha,
        "other/repo#9",
      )) as Record<string, any>;
      expect(reads).toEqual([]);
      expect(alien.handoff).toMatchObject({ kind: "merge", status: "open", ref: `other/repo#9@${sha}` });
      expect(reportedSlackThreads.length).toBe(reportsBeforeAlien + 1);
      expect(reportedSlackThreads.at(-1)?.message).not.toContain("já está");

      // A followed PR whose state cannot be read (gh down, 404, odd payload) leaves the wait open and the
      // report still goes out: a failed read must never turn into a failed report.
      const followed = dbCreateTrigger({
        name: "gh-follow:filipexyz/ravi#939",
        topic: "ravi.watch.github.>",
        message: "follow",
        replySession: "dev-slack-t-1713000000000100",
      });
      try {
        const failedReads: string[] = [];
        setReviewGithubReadForTest(async (endpoint) => {
          failedReads.push(endpoint);
          throw new Error("gh api: 502");
        });
        const reportsBeforeUnread = reportedSlackThreads.length;
        const unread = (await new SessionCommands().report(
          "MERGEÁVEL",
          undefined,
          true,
          "merge",
          sha,
          "filipexyz/ravi#939",
        )) as Record<string, any>;
        // The read really was attempted (a guard that skipped it would also leave the wait open), and it is the
        // report of this call, not the previous one, that went out.
        expect(failedReads).toEqual([expect.stringContaining("/pulls/939")]);
        expect(unread.handoff).toMatchObject({ kind: "merge", status: "open", ref: `filipexyz/ravi#939@${sha}` });
        expect(reportedSlackThreads.length).toBe(reportsBeforeUnread + 1);
        expect(reportedSlackThreads.at(-1)?.message).not.toContain("já está");
      } finally {
        dbDeleteTrigger(followed.id);
      }
    } finally {
      if (followId) dbDeleteTrigger(followId);
      setReviewGithubReadForTest(null);
    }
  });

  it("a reviewer's merge wait needs the lens-format verdict and the record line for the SHA", async () => {
    const { listOpenHandoffs, acknowledgeHandoffById } = await import("../../handoffs/service.js");
    const { buildReviewerBrief } = await import("../../handoffs/review-dispatch.js");
    const sha = "135fbbc78acc79545ca641d4ae21819c56d498e1";
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000300";
    const parentKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000300",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1713000000000300" };
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");
    const gate = { name: "Quality Gate", checkRunId: 7, conclusion: "success", completedAt: "2026-12-03T03:00:00Z" };
    const brief = (lens?: "security" | "correctness") =>
      buildReviewerBrief({
        target: { repo: "filipexyz/ravi", pr: 938, sha },
        gate,
        authorSessionName: "dev-slack-t-1",
        authorModel: "opus",
        note: null,
        lens,
      });
    const merge = (message: string, ref = sha) =>
      new SessionCommands().report(message, undefined, true, "merge", ref, "filipexyz/ravi#938");
    const record = (lens: string, at = sha) =>
      `MERGEÁVEL.\nREGISTRO: revisor=sonnet lente=${lens} sha=${at} achados=/tmp/review-ravi-938-${at.slice(0, 7)}-seguranca-a1b2c3d4e5f6.md`;

    // A reviewer in the lens format: refused without the record line, with another lens or another SHA.
    // The runtime's own review: its request id is the one derived from the brief's PR, SHA and lens.
    const { slackThreadRequestIdForKey } = await import("../../channels/slack/thread-request-identity.js");
    const { reviewThreadKey } = await import("../../handoffs/review-dispatch.js");
    const own = (lens?: "security" | "correctness") => ({
      parentSessionKey: parentKey,
      initialPrompt: brief(lens),
      requestId: slackThreadRequestIdForKey(parentKey, reviewThreadKey({ repo: "filipexyz/ravi", pr: 938, sha }, lens)),
    });
    childThreadLifecycle = own("security");
    await expect(merge("MERGEÁVEL")).rejects.toMatchObject({ code: "REVIEW_RECORD_REQUIRED" });
    await expect(merge(record("correção e spec"))).rejects.toMatchObject({ code: "REVIEW_RECORD_REQUIRED" });
    await expect(merge(record("segurança", "b".repeat(40)))).rejects.toMatchObject({ code: "REVIEW_RECORD_REQUIRED" });
    expect(listOpenHandoffs(parentKey)).toHaveLength(0);
    await expect(merge(record("segurança").replace("-seguranca-a1b2c3d4e5f6", ""))).rejects.toMatchObject({
      code: "REVIEW_RECORD_REQUIRED",
    });
    // A late report cannot move both the record and the wait to another head, even on a short-SHA collision.
    const before = reportedSlackThreads.length;
    const attempt = record("segurança");
    for (const other of ["b".repeat(40), sha.slice(0, 7) + "0".repeat(33)]) {
      const moved = attempt.replace(sha, other);
      for (const reference of [other, `filipexyz/ravi#938@${other}`]) {
        await expect(new SessionCommands().report(moved, undefined, true, "merge", reference)).rejects.toMatchObject({
          code: "REVIEW_RECORD_REQUIRED",
        });
      }
      await expect(merge(moved, other)).rejects.toMatchObject({ code: "REVIEW_RECORD_REQUIRED" });
    }
    for (const other of ["filipexyz/ravi#939", "elsewhere/ravi#938", "filipexyz/other#938"]) {
      await expect(new SessionCommands().report(attempt, undefined, true, "merge", sha, other)).rejects.toMatchObject({
        code: "REVIEW_RECORD_REQUIRED",
      });
      await expect(
        new SessionCommands().report(attempt, undefined, true, "merge", `${other}@${sha}`),
      ).rejects.toMatchObject({ code: "REVIEW_RECORD_REQUIRED" });
    }
    expect(reportedSlackThreads).toHaveLength(before);
    expect(listOpenHandoffs(parentKey)).toHaveLength(0);
    const plainRef = (await new SessionCommands().report(attempt, undefined, true, "merge", sha)) as Record<
      string,
      any
    >;
    expect(plainRef.handoff.ref).toBe(sha);
    await acknowledgeHandoffById(plainRef.handoff.id, "test reset");
    // With the record line for its lens and the SHA the wait names, the wait is delivered.
    const delivered = (await merge(record("segurança"))) as Record<string, any>;
    expect(delivered.handoff).toMatchObject({ kind: "merge", status: "open" });
    await acknowledgeHandoffById(delivered.handoff.id, "test reset");

    // The review opened in the old format (no lenses) does not count, even with a perfect record line.
    childThreadLifecycle = { ...own(), initialPrompt: brief().replace("L1. TRIAGEM", "L1. triagem") };
    await expect(merge(record("única"))).rejects.toMatchObject({ code: "REVIEW_RECORD_REQUIRED" });

    // A review a person opened by hand (the lens model, while the dispatch is still the old one) carries the title
    // and a random request id: it is not the runtime's, so its merge wait is not refused.
    childThreadLifecycle = { parentSessionKey: parentKey, initialPrompt: brief(), requestId: "slack-thread:uuid-1" };
    const manual = (await merge("MERGEÁVEL (revisão manual por lentes)")) as Record<string, any>;
    expect(manual.handoff).toMatchObject({ kind: "merge", status: "open" });
    await acknowledgeHandoffById(manual.handoff.id, "test reset");

    // A thread that is not a reviewer is not touched: its merge wait needs no record line.
    childThreadLifecycle = { parentSessionKey: parentKey, initialPrompt: "Construa a feature X" };
    const plain = (await merge("PR pronta para merge")) as Record<string, any>;
    expect(plain.handoff).toMatchObject({ kind: "merge", status: "open" });
    await acknowledgeHandoffById(plain.handoff.id, "test reset");
    // A reviewer that waits on instruction (NOT MERGEÁVEL) needs no record line either.
    childThreadLifecycle = own();
    const notMergeable = (await new SessionCommands().report(
      "NÃO MERGEÁVEL: B1",
      undefined,
      true,
      "instruction",
      sha,
    )) as Record<string, any>;
    expect(notMergeable.handoff).toMatchObject({ kind: "instruction", status: "open" });
  });

  it("the audit's tie command recovers a runtime review's merge verdict: the record line is checked on the SHA in the ref", async () => {
    const { listOpenHandoffs, acknowledgeHandoffById } = await import("../../handoffs/service.js");
    const { buildReviewerBrief, reviewThreadKey } = await import("../../handoffs/review-dispatch.js");
    const { slackThreadRequestIdForKey } = await import("../../channels/slack/thread-request-identity.js");
    const { getHandoff } = await import("../../handoffs/store.js");
    const sha = "135fbbc78acc79545ca641d4ae21819c56d498e1";
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000300";
    const parentKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey: childKey,
      name: "dev-slack-t-1713000000000300",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    toolContext = { sessionKey: childKey, sessionName: "dev-slack-t-1713000000000300" };
    for (const open of listOpenHandoffs()) await acknowledgeHandoffById(open.id, "test reset");
    const gate = { name: "Quality Gate", checkRunId: 7, conclusion: "success", completedAt: "2026-12-03T03:00:00Z" };
    childThreadLifecycle = {
      parentSessionKey: parentKey,
      initialPrompt: buildReviewerBrief({
        target: { repo: "filipexyz/ravi", pr: 938, sha },
        gate,
        authorSessionName: "dev-slack-t-1",
        authorModel: "opus",
        note: null,
        lens: "security",
      }),
      requestId: slackThreadRequestIdForKey(
        parentKey,
        reviewThreadKey({ repo: "filipexyz/ravi", pr: 938, sha }, "security"),
      ),
    };
    const record = (at: string) =>
      `MERGEÁVEL.\nREGISTRO: revisor=sonnet lente=segurança sha=${at} achados=/tmp/review-ravi-938-${at.slice(0, 7)}-seguranca-a1b2c3d4e5f6.md`;
    const report = (message: string, ref: string) =>
      new SessionCommands().report(message, undefined, true, "merge", ref) as Promise<Record<string, any>>;
    // The form `handoffs --audit` prints: `--ref <owner/repo#n>@<sha>`.
    const tied = await report(record(sha), `filipexyz/ravi#938@${sha}`);
    expect(getHandoff(tied.handoff.id)?.ref).toBe(`filipexyz/ravi#938@${sha}`);
    await acknowledgeHandoffById(tied.handoff.id, "test reset");
    // The record line must still name the SHA inside the ref.
    await expect(report(record(sha), `filipexyz/ravi#938@${"b".repeat(40)}`)).rejects.toMatchObject({
      code: "REVIEW_RECORD_REQUIRED",
    });
  });

  it("refuses report and close-thread with THREAD_IDENTITY_MISMATCH from a session that took an open thread's name", async () => {
    const childKey = "agent:dev:slack:ravi-slack:C123:thread:1713000000.000100";
    resolvedSession = { sessionKey: "dev-slack-t-1", name: "dev-slack-t-1", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: "dev-slack-t-1", sessionName: "dev-slack-t-1" };
    threadIdentityAssessment = {
      kind: "key_mismatch",
      sessionKey: "dev-slack-t-1",
      thread: {
        requestId: "slack-thread:req-1",
        parentSessionKey: "agent:dev:slack:ravi-slack:C123",
        parentSessionName: "dev-slack",
        childSessionKey: childKey,
        childSessionName: "dev-slack-t-1",
        providerThreadId: "1713000000.000100",
      },
    };

    await expect(new SessionCommands().report("Progress", undefined, true)).rejects.toMatchObject({
      code: "THREAD_IDENTITY_MISMATCH",
      suggestedAction: "Check the thread with: ravi sessions threads --session dev-slack",
    });
    await expect(new SessionCommands().closeThread(undefined, undefined, true)).rejects.toMatchObject({
      code: "THREAD_IDENTITY_MISMATCH",
    });
    expect(reportedSlackThreads).toHaveLength(0);
    expect(closedSlackThreads).toHaveLength(0);
  });

  it("keeps the typed code when thread-send targets a thread whose session is gone", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };

    await expect(new SessionCommands().threadSend("vanished", "Hello", undefined, true)).rejects.toMatchObject({
      code: "THREAD_SESSION_MISSING",
    });
  });

  it("threads takes a page and a state, says the total, and refuses a bad page or state before listing", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    const commands = new SessionCommands();
    const listed = (await commands.threads(undefined, undefined, true, "closed", "10", "20")) as Record<string, any>;
    expectReturnShape(sessionThreadsReturnSchema, listed);
    expect(listed).toMatchObject({
      state: "closed",
      limit: 10,
      offset: 20,
      total: 1,
      openTotal: 1,
      // Legacy field: true whenever closed threads can appear.
      includeClosed: true,
    });
    // The listing is asked for exactly that state and page (a mock that ignored them let a regression pass, N1).
    expect(listedThreadOptions.at(-1)).toEqual({ state: "closed", limit: 10, offset: 20, withAudit: false });
    const human = await captureLogsAsync(() => commands.threads());
    expect(human).toContain("open Slack threads for dev-slack: 1-1 of 1 (1 open)");
    expect(listedThreadOptions.at(-1)).toEqual({ state: "open", limit: 50, offset: 0, withAudit: false });
    // --audit reads its entries with the listing (one read, B6) and reports a review whose wait names another PR.
    const audited = (await commands.threads(
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      true,
    )) as Record<string, any>;
    expectReturnShape(sessionThreadsReturnSchema, audited);
    expect(listedThreadOptions.at(-1)).toMatchObject({ withAudit: true });
    expect(threadAuditCalls.at(-1)).toEqual({ snapshot: [{ snapshotOf: "listing" }] });
    expect(audited.audit).toMatchObject({ openTotal: 1, counts: { targetConflict: 1, prEnded: 0 } });
    const auditText = await captureLogsAsync(() =>
      commands.threads(undefined, undefined, undefined, undefined, undefined, undefined, true),
    );
    expect(auditText).toContain("1 com conflito de alvo");
    expect(auditText).toContain(
      "target-conflict: the review is of filipexyz/ravi#938 but its wait names filipexyz/ravi#937",
    );
    for (const [args, label] of [
      [[undefined, undefined, true, "archived"], "unknown state"],
      [[true, undefined, true, "open"], "--all with another state"],
      [[undefined, undefined, true, undefined, "0"], "limit 0"],
      [[undefined, undefined, true, undefined, "501"], "limit over 500"],
      [[undefined, undefined, true, undefined, undefined, "-1"], "negative offset"],
      [[undefined, undefined, true, undefined, "1.5"], "fractional limit"],
    ] as const) {
      await expect((commands.threads as (...a: unknown[]) => Promise<unknown>)(...args), label).rejects.toMatchObject({
        code: "USAGE_ERROR",
      });
    }
  });

  it.each([0, 1, 2])("renders %i pending answers in human and JSON thread listings", async (count) => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    fakeSlackThreadSummary.openDecisionCount = 1;
    fakeSlackThreadSummary.pendingAnswerCount = count;
    fakeSlackThreadSummary.uncertainAnswerCount = count;
    const commands = new SessionCommands();
    const human = await captureLogsAsync(() => commands.threads());
    expect(human).toContain("(1 decisions pending)");
    if (count) {
      expect(human).toContain(`(${count} ${count === 1 ? "resposta" : "respostas"} aguardando admissão)`);
      expect(human).toContain(`(${count} ${count === 1 ? "entrega incerta" : "entregas incertas"})`);
    } else {
      expect(human).not.toContain("aguardando admissão");
      expect(human).not.toContain("incerta");
    }
    const json = JSON.parse(await captureLogsAsync(() => commands.threads(undefined, undefined, true)));
    expect(json.threads[0]).toMatchObject({
      openDecisionCount: 1,
      pendingAnswerCount: count,
      uncertainAnswerCount: count,
    });
  });

  it("sessions queue asks the runtime host for the live state and lists only non-idle sessions", async () => {
    const now = Date.now();
    providerRequestResponse = {
      snapshot: {
        takenAt: now,
        pool: { active: 13, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 1 },
        sessions: [
          {
            sessionName: "busy-thread",
            sessionKey: "k1",
            agentId: "main",
            busy: true,
            activity: "tool",
            toolName: "Bash",
            toolSince: now - 30_000,
            heldMessages: 0,
            heldSince: null,
            lastActivity: now,
          },
          {
            sessionName: "quiet",
            sessionKey: "k2",
            agentId: "main",
            busy: false,
            activity: null,
            toolName: null,
            toolSince: null,
            heldMessages: 0,
            heldSince: null,
            lastActivity: now - 120_000,
          },
        ],
        pendingStarts: [{ sessionName: "waiting-slot", lane: "background", since: now - 60_000 }],
        credentialHolds: [{ sessionName: "no-cred", since: now - 300_000, provider: "claude", model: "opus" }],
      },
    };
    const payload = (await new SessionCommands().queue(undefined, true)) as Record<string, any>;
    const call = providerRequestCalls.find((entry) => entry.topic === "ravi.session.queue.snapshot");
    expect(call?.timeoutMs).toBe(3_000);
    expect(payload.live).toEqual({
      known: true,
      error: null,
      pool: { active: 13, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 1 },
    });
    const byName = Object.fromEntries((payload.sessions as any[]).map((entry) => [entry.sessionName, entry]));
    expect(byName["busy-thread"]).toMatchObject({
      state: "running",
      activity: "running",
      activityDetail: "tool",
      toolName: "Bash",
    });
    expect(byName["waiting-slot"]).toMatchObject({ state: "queued", reason: "no_slot" });
    expect(byName["no-cred"]).toMatchObject({ state: "queued", reason: "no_credential" });
    // Idle sessions are not listed.
    expect(byName.quiet).toBeUndefined();
    expectReturnShape(sessionQueueReturnSchema, payload);

    const human = await captureLogsAsync(() => new SessionCommands().queue());
    expect(human).toContain("13/16 runtimes resident (idle warm ones included), 1 visible running");
    // A scoped caller that may read none of them counts none: the same count as the agent text.
    scopeEnforced = true;
    canAccess = false;
    const scoped = await captureLogsAsync(() => new SessionCommands().queue());
    expect(scoped).toContain("13/16 runtimes resident (idle warm ones included), 0 visible running");
    scopeEnforced = false;
    canAccess = true;
    expect(human).toMatch(/waiting-slot: idle; a start waiting for a slot for \d+[sm] \(no_slot\)/);
    expect(human).toContain("(no_credential)");
  });

  it("sessions queue says the live state is unknown when the runtime host does not answer, never everyone idle", async () => {
    providerRequestResponse = { success: true };
    const payload = (await new SessionCommands().queue(undefined, true)) as Record<string, any>;
    expect(payload.live.known).toBe(false);
    expect(payload.live.error).toBe("runtime host answered without a snapshot");
    expect(payload.live.pool).toBeNull();
    const human = await captureLogsAsync(() => new SessionCommands().queue());
    expect(human).toContain("live state unknown: runtime host answered without a snapshot");
  });

  it("sessions queue shows a scoped caller only the sessions it may read, and counts the rest", async () => {
    const now = Date.now();
    providerRequestResponse = {
      snapshot: {
        takenAt: now,
        pool: { active: 1, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 0 },
        sessions: [],
        pendingStarts: [{ sessionName: "someone-else", lane: "background", since: now }],
        credentialHolds: [],
      },
    };
    scopeEnforced = true;
    canAccess = false;
    const payload = (await new SessionCommands().queue(undefined, true)) as Record<string, any>;
    expect(payload.sessions).toEqual([]);
    // At least the pending start; thread waits left in the shared test database by earlier tests count too.
    expect(payload.hiddenSessions).toBeGreaterThanOrEqual(1);
    const human = await captureLogsAsync(() => new SessionCommands().queue());
    expect(human).not.toContain("someone-else");
    expect(human).toMatch(/\(\d+ more not visible to this context\)/);
  });

  it("sessions queue never lists a private bridge conversation, scoped or not, and does not count it as hidden", async () => {
    const bridge = "console-0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
    const now = Date.now();
    providerRequestResponse = {
      snapshot: {
        takenAt: now,
        pool: { active: 2, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 1 },
        sessions: [
          {
            sessionName: bridge,
            busy: true,
            activity: "tool",
            toolName: "Bash",
            toolSince: now - 5_000,
            heldMessages: 1,
            heldSince: now - 1_000,
            lastActivity: now,
          },
        ],
        pendingStarts: [{ sessionName: bridge, lane: "background", since: now - 1_000 }],
        credentialHolds: [{ sessionName: bridge, since: now - 2_000, provider: "codex", model: null }],
      },
    };
    for (const scoped of [false, true]) {
      scopeEnforced = scoped;
      canAccess = false;
      const payload = (await new SessionCommands().queue(undefined, true)) as Record<string, any>;
      expect((payload.sessions as any[]).map((entry) => entry.sessionName)).not.toContain(bridge);
      expect(JSON.stringify(payload)).not.toContain(bridge);
      const human = await captureLogsAsync(() => new SessionCommands().queue());
      expect(human).not.toContain(bridge);
      expect(human).not.toContain("tool Bash");
    }
  });

  it("sessions queue without a session highlights the current one; with a session shows only that one", async () => {
    const now = Date.now();
    providerRequestResponse = {
      snapshot: {
        takenAt: now,
        pool: { active: 2, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 1 },
        sessions: [],
        pendingStarts: [
          { sessionName: "dev-slack", lane: "background", since: now - 60_000 },
          { sessionName: "other-thread", lane: "background", since: now - 30_000 },
        ],
        credentialHolds: [],
      },
    };
    resolvedSession = { sessionKey: "agent:dev:slack:C123", name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: "agent:dev:slack:C123", sessionName: "dev-slack" };

    const current = (await new SessionCommands().queue(undefined, true)) as Record<string, any>;
    expect(current.focus).toMatchObject({
      source: "current",
      sessionName: "dev-slack",
      state: "queued",
      reason: "no_slot",
    });
    // Thread waits left in the shared test database by earlier tests may also be listed.
    expect((current.sessions as any[]).map((entry) => entry.sessionName)).toEqual(
      expect.arrayContaining(["dev-slack", "other-thread"]),
    );
    expectReturnShape(sessionQueueReturnSchema, current);
    const human = await captureLogsAsync(() => new SessionCommands().queue());
    expect(human).toContain("this session (dev-slack): idle; a start waiting for a slot");
    expect(human).toMatch(/^\* dev-slack: idle; a start waiting for a slot/m);
    expect(human).toMatch(/^ {2}other-thread: idle; a start waiting for a slot/m);

    // An explicit session that is NOT the current one: the focus follows the argument, not the context.
    resolvedSessionsByRef = {
      "other-thread": { sessionKey: "agent:dev:other", name: "other-thread", agentId: "dev", agentCwd: "/tmp/dev" },
    };
    const explicit = (await new SessionCommands().queue("other-thread", true)) as Record<string, any>;
    expect(explicit.focus).toMatchObject({ source: "explicit", sessionName: "other-thread", state: "queued" });
    expect(explicit.sessions).toEqual([]);
    expect(explicit.hiddenSessions).toBe(0);
    expectReturnShape(sessionQueueReturnSchema, explicit);
  });

  it("sessions queue with no current session shows the whole queue and no focus, never an error", async () => {
    providerRequestResponse = { success: true };
    resolvedSession = null;
    toolContext = undefined;
    const payload = (await new SessionCommands().queue(undefined, true)) as Record<string, any>;
    expect(payload.focus).toBeNull();
  });

  it("sessions queue for an idle session says idle instead of omitting it", async () => {
    providerRequestResponse = {
      snapshot: {
        takenAt: Date.now(),
        pool: { active: 0, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 0 },
        sessions: [],
        pendingStarts: [],
        credentialHolds: [],
      },
    };
    resolvedSession = { sessionKey: "agent:dev:quiet", name: "quiet", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = undefined;
    const payload = (await new SessionCommands().queue("quiet", true)) as Record<string, any>;
    expect(payload.focus).toMatchObject({ source: "explicit", sessionName: "quiet", state: "idle", activity: "idle" });
  });

  it("sessions queue <session> says which sources are unavailable before the state", async () => {
    providerRequestResponse = { success: true };
    resolvedSession = { sessionKey: "agent:dev:quiet", name: "quiet", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = undefined;
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      await new SessionCommands().queue("quiet", false);
    } finally {
      console.log = original;
    }
    const incomplete = lines.findIndex((line) => line.startsWith("incomplete:") && line.includes("live runtime state"));
    const state = lines.findIndex((line) => line.startsWith("quiet:"));
    expect(incomplete).toBeGreaterThanOrEqual(0);
    expect(state).toBeGreaterThan(incomplete);
  });

  it("a thread whose stored child name now belongs to another session gets no queue state", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    resolvedSessionsByRef = {
      [fakeSlackThreadSummary.childSessionKey]: {
        sessionKey: fakeSlackThreadSummary.childSessionKey,
        name: "renamed-elsewhere",
        agentId: "dev",
        agentCwd: "/tmp/dev",
      },
    };
    const listed = (await new SessionCommands().threads(undefined, undefined, true)) as Record<string, any>;
    expect(listed.threads[0].queue).toBeUndefined();
  });

  it("sessions queue <session>: one the caller may not read and a bridge conversation answer like a missing one", async () => {
    providerRequestResponse = {
      snapshot: {
        takenAt: Date.now(),
        pool: { active: 0, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 0 },
        sessions: [],
        pendingStarts: [],
        credentialHolds: [],
      },
    };
    toolContext = undefined;
    const notFound = { code: "SESSION_NOT_FOUND" };
    // Missing.
    resolvedSession = null;
    const missing = await new SessionCommands().queue("quiet", true).catch((error: unknown) => error);
    expect(missing).toMatchObject(notFound);
    // Exists, but the scoped caller may not read it: the same typed answer.
    resolvedSession = { sessionKey: "agent:dev:quiet", name: "quiet", agentId: "dev", agentCwd: "/tmp/dev" };
    scopeEnforced = true;
    canAccess = false;
    const denied = await new SessionCommands().queue("quiet", true).catch((error: unknown) => error);
    expect(denied).toMatchObject(notFound);
    expect((denied as Error).message).toBe((missing as Error).message);
    // A private bridge conversation, even for an unscoped caller.
    scopeEnforced = false;
    canAccess = true;
    const bridgeName = "console-0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
    resolvedSession = { sessionKey: `agent:main:${bridgeName}`, name: bridgeName, agentId: "main", agentCwd: "/tmp" };
    await expect(new SessionCommands().queue(bridgeName, true)).rejects.toMatchObject(notFound);
  });

  it("sessions threads gives no queue state to a child the caller may not read or to a bridge child", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    const original = { key: fakeSlackThreadSummary.childSessionKey, name: fakeSlackThreadSummary.childSessionName };
    const child = (key: string, name: string) => {
      fakeSlackThreadSummary.childSessionKey = key;
      fakeSlackThreadSummary.childSessionName = name;
      resolvedSessionsByRef = { [key]: { sessionKey: key, name, agentId: "dev", agentCwd: "/tmp/dev" } };
    };
    const queueOf = async () =>
      ((await new SessionCommands().threads(undefined, undefined, true)) as Record<string, any>).threads[0].queue;
    try {
      // Baseline: a readable ordinary child carries its queue state.
      child(original.key, original.name);
      expect(await queueOf()).toBeDefined();
      // Scoped caller that reads the parent but may not read the child.
      scopeEnforced = true;
      accessDeniedRefs = new Set([original.name, original.key]);
      expect(await queueOf()).toBeUndefined();
      scopeEnforced = false;
      accessDeniedRefs = null;
      // Bridge child by name.
      const bridgeName = "console-0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
      child(original.key, bridgeName);
      expect(await queueOf()).toBeUndefined();
      // Bridge child by key, under an ordinary name.
      child("agent:main:console:0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e", original.name);
      expect(await queueOf()).toBeUndefined();
    } finally {
      fakeSlackThreadSummary.childSessionKey = original.key;
      fakeSlackThreadSummary.childSessionName = original.name;
    }
  });

  it("shows admission wait without an uncertainty cue while delivery is not uncertain", async () => {
    resolvedSession = { sessionKey: "parent", name: "parent", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: "parent", sessionName: "parent" };
    fakeSlackThreadSummary.pendingAnswerCount = 1;
    const human = await captureLogsAsync(() => new SessionCommands().threads());
    expect(human).toContain("(1 resposta aguardando admissão)");
    expect(human).not.toContain("decisions pending");
    expect(human).not.toContain("incerta");
  });

  it("lists the threads a Slack session owns and sends one new instructions", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };

    // The stored child key still resolves to the stored child name: the thread may show that child's state.
    resolvedSessionsByRef = {
      [fakeSlackThreadSummary.childSessionKey]: {
        sessionKey: fakeSlackThreadSummary.childSessionKey,
        name: fakeSlackThreadSummary.childSessionName,
        agentId: "dev",
        agentCwd: "/tmp/dev",
      },
    };
    const listed = (await new SessionCommands().threads(undefined, undefined, true)) as Record<string, any>;
    expect(listed).toEqual({
      parentSession: { sessionKey: rootKey, sessionName: "dev-slack" },
      includeClosed: false,
      state: "open",
      limit: 50,
      offset: 0,
      total: 1,
      openTotal: 1,
      // The open thread carries its queue state; the runtime double gives no live snapshot, so it is not idle-for-sure.
      threads: [
        {
          ...fakeSlackThreadSummary,
          queue: expect.objectContaining({
            state: "unknown",
            activity: "unknown",
            text: "activity unknown (runtime host answered without a snapshot)",
          }),
        },
      ],
    });
    // The listed summary is a copy: the store's record is not mutated with the queue state.
    expect((fakeSlackThreadSummary as Record<string, unknown>).queue).toBeUndefined();
    // Old snapshots still parse; the additive observation survives strict serialization.
    expectReturnShape(sessionThreadsReturnSchema, listed);
    const turnHealth = {
      turnId: "turn-1",
      state: "attention",
      reason: "no_signal",
      since: 100,
      lastSignalAt: 50,
      checkedAt: 130,
    } as const;
    const observed = { ...listed, threads: [{ ...fakeSlackThreadSummary, turnHealth }] };
    expectReturnShape(sessionThreadsReturnSchema, observed);
    expect(sessionThreadsReturnSchema.parse(observed).threads[0]?.turnHealth).toEqual(turnHealth);

    const sent = (await new SessionCommands().threadSend(
      "dev-slack-t-1713000000000100",
      "Also check the release branch",
      undefined,
      true,
    )) as Record<string, any>;
    expect(sent).toEqual({
      status: "published",
      actionId: "thread.send",
      requestId: "slack-thread:req-1",
      messageId: "slack-thread-send:slack-thread:req-1:m1",
      reopened: true,
      thread: fakeSlackThreadSummary,
      delivery: { barrier: "after_response", barrierSource: "default" },
      receipt: {
        state: "queued",
        messageId: "slack-thread-send:slack-thread:req-1:m1",
        deduplicatedBy: "content",
        idempotencyKey: null,
        dedupeWindowSeconds: 60,
      },
    });
    expectReturnShape(sessionThreadSendReturnSchema, sent);
    expect(sentSlackThreadMessages).toEqual([
      {
        parentSession: resolvedSession,
        ref: "dev-slack-t-1713000000000100",
        message: "Also check the release branch",
        origin: toolContext,
        deliveryBarrier: "after_response",
        deliveryBarrierSource: "default",
      },
    ]);

    await expect(new SessionCommands().threadSend("missing", "Hi", undefined, true)).rejects.toThrow(
      "Slack thread not found for this session: missing",
    );

    // --continue is how a parent says the message continues the thread's own objective.
    await new SessionCommands().threadSend(
      "dev-slack-t-1713000000000100",
      "Same objective",
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(sentSlackThreadMessages.at(-1)).toMatchObject({ message: "Same objective", continueRequested: true });
  });

  it("gives the thread-send publish the remaining budget, and says when nothing was queued", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    const before = Date.now();
    await new SessionCommands().threadSend("dev-slack-t-1713000000000100", "rebase", undefined, true);
    const deadline = sentSlackThreadDeadlines.at(-1)!;
    expect(deadline).toBeGreaterThanOrEqual(before + 25_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 25_000);

    // Stopped before the publish: nothing was queued, and the answer says so.
    sendSlackThreadError = Object.assign(new Error("Could not queue the session prompt: nothing was sent."), {
      code: "PROMPT_PUBLISH_TIMEOUT",
      phase: "infrastructure",
      mayHaveRun: false,
    });
    const caught = await new SessionCommands()
      .threadSend("dev-slack-t-1713000000000100", "rebase", undefined, true)
      .catch((error: unknown) => error);
    expect(caught).toMatchObject({
      code: "THREAD_SEND_TIMEOUT",
      details: { retryable: true, transient: true, mayHaveRun: false },
    });
    expect((caught as Error).message).toContain("Nothing was queued");
  });

  it("answers a thread-send whose prompt never got its ack with a typed, retryable, may-have-run failure", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    // What the session stream throws after its retries: a busy daemon, not an internal failure.
    sendSlackThreadError = Object.assign(
      new Error("The session prompt stream did not acknowledge the publish after 3 attempt(s)"),
      { code: "PROMPT_PUBLISH_TIMEOUT", name: "SessionPromptPublishTimeoutError" },
    );
    const caught = await new SessionCommands()
      .threadSend("dev-slack-t-1713000000000100", "rebase on dev", undefined, true)
      .catch((error: unknown) => error);
    expect(caught).toMatchObject({
      code: "THREAD_SEND_TIMEOUT",
      exitCode: 1,
      details: { retryable: true, transient: true, mayHaveRun: true },
    });
    expect(mapExecutionErrorToContractError("sessions thread-send", caught)).toMatchObject({
      code: "THREAD_SEND_TIMEOUT",
    });
  });

  it("queues thread-send behind the thread's turn by default and steers or interrupts only on request", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    const threadRef = "dev-slack-t-1713000000000100";
    const send = (...extra: [barrier?: string, steer?: boolean, immediate?: boolean]) =>
      new SessionCommands().threadSend(threadRef, "next step", undefined, true, ...extra) as Promise<
        Record<string, any>
      >;

    expect((await send()).delivery).toEqual({ barrier: "after_response", barrierSource: "default" });
    expect((await send("steer")).delivery).toEqual({ barrier: "after_tool", barrierSource: "explicit" });
    expect((await send(undefined, true)).delivery).toEqual({ barrier: "after_tool", barrierSource: "explicit" });
    expect((await send(undefined, false, true)).delivery).toEqual({
      barrier: "immediate_interrupt",
      barrierSource: "explicit",
    });
    expect((await send("p3")).delivery).toEqual({ barrier: "after_task", barrierSource: "explicit" });

    expect(sentSlackThreadMessages.map((sent) => [sent.deliveryBarrier, sent.deliveryBarrierSource])).toEqual([
      ["after_response", "default"],
      ["after_tool", "explicit"],
      ["after_tool", "explicit"],
      ["immediate_interrupt", "explicit"],
      ["after_task", "explicit"],
    ]);
  });

  it("gives thread-send a receipt: queued first, duplicate when the same send is repeated", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    sentSlackThreadMessages.length = 0;
    const threadRef = "dev-slack-t-1713000000000100";
    const send = (key?: string) =>
      new SessionCommands().threadSend(
        threadRef,
        "rebase on dev",
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        key,
      ) as Promise<Record<string, any>>;

    const first = await send("repeat-me");
    const again = await send("repeat-me");
    expect(first.receipt).toMatchObject({ state: "queued", deduplicatedBy: "key", idempotencyKey: "repeat-me" });
    expect(again.receipt).toMatchObject({ state: "duplicate", deduplicatedBy: "key", idempotencyKey: "repeat-me" });
    expect(sentSlackThreadMessages.map((m) => m.idempotencyKey)).toEqual(["repeat-me", "repeat-me"]);
    expectReturnShape(sessionThreadSendReturnSchema, again);

    // A blank key is not forwarded: the core falls back to the content.
    sentSlackThreadMessages.length = 0;
    const blank = await send("   ");
    expect(sentSlackThreadMessages[0]).not.toHaveProperty("idempotencyKey");
    expect(blank.receipt).toMatchObject({ state: "queued", deduplicatedBy: "content", idempotencyKey: null });

    // The text output carries the receipt too, so a human or a job log still shows it.
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      await new SessionCommands().threadSend(threadRef, "rebase on dev", undefined, false);
      await new SessionCommands().threadSend(
        threadRef,
        "rebase on dev",
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        "repeat-me",
      );
    } finally {
      console.log = original;
    }
    expect(lines.some((l) => l.startsWith("Receipt: queued. Message slack-thread-send:slack-thread:req-1:m1"))).toBe(
      true,
    );
    expect(lines.some((l) => l.startsWith("Receipt: duplicate."))).toBe(true);
    expect(lines.some((l) => l.startsWith("The first attempt timed out"))).toBe(false);

    // The retry found it already queued: still one copy, and the text says it cannot tell which send it was.
    const afterTimeout: string[] = [];
    console.log = (...args: unknown[]) => void afterTimeout.push(args.join(" "));
    try {
      await new SessionCommands().threadSend(threadRef, "lost ack", undefined, false);
    } finally {
      console.log = original;
    }
    expect(afterTimeout.some((l) => l.startsWith("Receipt: queued."))).toBe(true);
    expect(afterTimeout.some((l) => l.startsWith("The first attempt timed out and the retry found"))).toBe(true);

    // The same caveat reaches a --json caller (an agent through the gateway), and the return schema accepts it.
    console.log = () => {};
    let lostAck: Awaited<ReturnType<InstanceType<typeof SessionCommands>["threadSend"]>>;
    let plain: Awaited<ReturnType<InstanceType<typeof SessionCommands>["threadSend"]>>;
    try {
      lostAck = await new SessionCommands().threadSend(threadRef, "lost ack", undefined, true);
      plain = await new SessionCommands().threadSend(threadRef, "plain", undefined, true);
    } finally {
      console.log = original;
    }
    expect(lostAck!.receipt).toMatchObject({ state: "queued", confirmedAfterTimeout: true });
    expect(sessionThreadSendReturnSchema.safeParse(lostAck).success).toBe(true);
    expect(plain!.receipt).not.toHaveProperty("confirmedAfterTimeout");
  });

  it("returns a result the thread-send return schema registered with the gateway accepts", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    const threadRef = "dev-slack-t-1713000000000100";

    // The gateway publishes the instruction first and checks the result against the command's
    // registered `returns` afterwards: a key the schema does not know turns a delivered instruction
    // into RETURN_SHAPE_ERROR, and the caller retries it (Devin finding on #900).
    expect(registeredReturns.get("threadSend")).toBe(sessionThreadSendReturnSchema);

    for (const [barrier, steer, immediate] of [
      [undefined, undefined, undefined],
      ["followup", undefined, undefined],
      [undefined, true, undefined],
      [undefined, undefined, true],
      ["p3", undefined, undefined],
    ] as const) {
      const sent = await new SessionCommands().threadSend(
        threadRef,
        "next step",
        undefined,
        true,
        barrier,
        steer,
        immediate,
      );
      expectReturnShape(sessionThreadSendReturnSchema, sent);
    }
    // A daemon that predates `delivery` still returns a valid result; an unknown key is still refused.
    const { delivery: _delivery, ...withoutDelivery } = (await new SessionCommands().threadSend(
      threadRef,
      "next step",
      undefined,
      true,
    )) as Record<string, unknown>;
    expectReturnShape(sessionThreadSendReturnSchema, withoutDelivery);
    expect(sessionThreadSendReturnSchema.safeParse({ ...withoutDelivery, surprise: true }).success).toBe(false);
    expect(
      sessionThreadSendReturnSchema.safeParse({ ...withoutDelivery, delivery: { barrier: "after_response" } }).success,
    ).toBe(false);
  });

  it("rejects conflicting or unknown thread-send barriers as USAGE_ERROR before any lifecycle call", async () => {
    const rootKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = { sessionKey: rootKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey: rootKey, sessionName: "dev-slack" };
    const threadRef = "dev-slack-t-1713000000000100";

    await expect(
      new SessionCommands().threadSend(threadRef, "next step", undefined, true, undefined, true, true),
    ).rejects.toMatchObject({
      name: "ContractError",
      code: "USAGE_ERROR",
      message: "--immediate cannot be combined with --steer.",
    });
    await expect(
      new SessionCommands().threadSend(threadRef, "next step", undefined, true, "whenever"),
    ).rejects.toMatchObject({
      name: "ContractError",
      code: "USAGE_ERROR",
    });
    expect(sentSlackThreadMessages).toEqual([]);
  });

  it("queues Slack edits and deletes durably without claiming provider success", async () => {
    const sessionKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey,
      name: "dev-slack",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    sessionSubscriptions = [
      {
        id: "sub_slack",
        sessionKey,
        chatId: "chat_slack",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_slack", {
      id: "chat_slack",
      title: "ravi",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
    });
    agentMessageByRef = {
      id: "cm_slack",
      chatId: "chat_slack",
      channel: "slack",
      instanceId: "ravi-slack",
      providerMessageId: "1711111111.000100",
      rawChatId: "C123",
      actorType: "agent",
      agentId: "dev",
      originSessionKey: sessionKey,
      messageType: "text",
      content: { type: "text", text: "old text" },
      ingestedAt: 1_711_111_111_000,
      createdAt: 1_711_111_111_000,
      updatedAt: 1_711_111_111_000,
    };

    const commands = new SessionCommands();
    let deleted: Record<string, unknown> | undefined;
    await captureLogsAsync(async () => {
      deleted = (await commands.deleteMessage("dev-slack", "cm_slack", true, true)) as Record<string, unknown>;
    });
    expect(deleted).toMatchObject({
      deleted: false,
      status: "queued",
      queued: true,
      executionMode: "durable",
      publishedNow: true,
    });
    expect(lastAgentMessageLookup).toMatchObject({
      agentId: "dev",
      chatIds: ["chat_slack"],
      originSessionKey: sessionKey,
    });

    let edited: Record<string, unknown> | undefined;
    await captureLogsAsync(async () => {
      edited = (await commands.editMessage("dev-slack", "cm_slack", "new text", undefined, true, true)) as Record<
        string,
        unknown
      >;
    });
    expect(edited).toMatchObject({
      edited: false,
      status: "queued",
      queued: true,
      pendingText: "new text",
    });
    expect(publishedOutboundJobs).toHaveLength(2);
    expect((publishedOutboundJobs[0] as any).request.content).toEqual({
      type: "chat_action",
      actionId: "message.delete",
      canonicalMessageId: "cm_slack",
      providerMessageId: "1711111111.000100",
    });
    expect((publishedOutboundJobs[1] as any).request.content).toEqual({
      type: "chat_action",
      actionId: "message.edit",
      canonicalMessageId: "cm_slack",
      providerMessageId: "1711111111.000100",
      text: "new text",
    });
  });

  it("minimizes edit-message dry-run text and provider identity without queueing", async () => {
    const sessionKey = "agent:dev:slack:ravi-slack:C123";
    resolvedSession = {
      sessionKey,
      name: "dev-slack",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };
    sessionSubscriptions = [
      {
        id: "sub_slack",
        sessionKey,
        chatId: "chat_slack",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_slack", {
      id: "chat_slack",
      title: "ravi",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C123",
    });
    agentMessageByRef = {
      id: "cm_slack",
      chatId: "chat_slack",
      channel: "slack",
      instanceId: "ravi-slack",
      providerMessageId: "1711111111.000100",
      rawChatId: "C123",
      actorType: "agent",
      agentId: "dev",
      originSessionKey: sessionKey,
      messageType: "text",
      content: { type: "text", text: "old text" },
      ingestedAt: 1_711_111_111_000,
      createdAt: 1_711_111_111_000,
      updatedAt: 1_711_111_111_000,
    };

    let thrown: unknown;
    await captureLogsAsync(async () => {
      try {
        await new SessionCommands().editMessage("dev-slack", "cm_slack", "PRIVATE_MESSAGE_8K2R", undefined, true);
      } catch (error) {
        thrown = error;
      }
    });

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    expect(contractError.envelope().error.plan).toEqual({
      session: "dev-slack",
      messageId: "cm_slack",
      providerMessageIdPresent: true,
      channel: "slack",
      newTextChars: 20,
    });
    expect(JSON.stringify(contractError.envelope().error.plan)).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(JSON.stringify(contractError.envelope().error.plan)).not.toContain("1711111111.000100");
    expect(publishedOutboundJobs).toHaveLength(0);
  });

  it("marks channel actions unavailable when the session has no chat surface", () => {
    resolvedSession = {
      sessionKey: "session_without_chat",
      name: "headless",
      agentId: "dev",
      agentCwd: "/tmp/dev",
    };

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().actions("headless", undefined, true);
      }),
    );

    expect(payload.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "message.react",
          status: "unavailable",
          unavailableReason: expect.stringContaining("No current, attached, or recent chat surface"),
        }),
        expect.objectContaining({
          id: "sticker.send",
          status: "unavailable",
        }),
        expect.objectContaining({
          id: "media.send",
          status: "unavailable",
        }),
      ]),
    );
  });

  it("shows the text of a channel-runtime assistant message and resolves its Slack ts from provenance", () => {
    chatRecords.set("chat_slackturn", {
      id: "chat_slackturn",
      title: "canal",
      channel: "slack",
      instanceId: "ravi-slack",
      platformChatId: "C0CMY3ACT99",
    });
    const base = {
      id: "cm_turn",
      providerMessageId: "channel_runtime_assistant_037a74edd0ea9eabdb96cc87",
      chatId: "chat_slackturn",
      channel: "slack",
      instanceId: "ravi-slack",
      content: { blocks: [{ type: "text", text: "resposta final do turno" }] },
      messageType: "text",
      providerTimestamp: 1,
      ingestedAt: 2,
      deletedAt: null,
      editedAt: null,
    };
    const item = serializeSessionActionMessage(
      { sessionKey: "agent:main:main", name: "main", agentId: "main" } as any,
      {
        ...base,
      } as any,
    );
    expect(item.text).toBe("resposta final do turno");

    // No ts recorded and no retained receipt: unresolved, never the semantic id.
    expect(resolveSlackActionProviderMessageId({ ...base, rawProvenance: {} } as any)).toBeUndefined();
    expect(
      resolveSlackActionProviderMessageId({
        ...base,
        rawProvenance: { deliveredPlatformMessageId: "channel_runtime_assistant_x" },
      } as any),
    ).toBeUndefined();
    expect(
      resolveSlackActionProviderMessageId({
        ...base,
        rawProvenance: { deliveredPlatformMessageId: "1796137630.316709" },
      } as any),
    ).toBe("1796137630.316709");
    expect(resolveSlackActionProviderMessageId({ ...base, providerMessageId: "1796137630.316709" } as any)).toBe(
      "1796137630.316709",
    );
  });

  it("includes chat identity on recent own action messages", () => {
    chatRecords.set("chat_ae70f8bc7ec999d2e2048219", {
      id: "chat_ae70f8bc7ec999d2e2048219",
      title: "ravi - dev",
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363424772797713@g.us",
    });

    const item = serializeSessionActionMessage(
      {
        sessionKey: "agent:dev:whatsapp:main:chat_ae70f8bc7ec999d2e2048219",
        name: "dev",
        agentId: "dev",
      } as any,
      {
        id: "msg_123",
        providerMessageId: "3EB0123",
        chatId: "chat_ae70f8bc7ec999d2e2048219",
        channel: "whatsapp",
        instanceId: "main",
        content: { text: "vou corrigir" },
        messageType: "text",
        providerTimestamp: "2026-05-25T23:00:00.000Z",
        ingestedAt: "2026-05-25T23:00:01.000Z",
        deletedAt: null,
        editedAt: null,
      } as any,
    );

    expect(item).toMatchObject({
      id: "msg_123",
      chatId: "chat_ae70f8bc7ec999d2e2048219",
      chatTitle: "ravi - dev",
      chat: {
        id: "chat_ae70f8bc7ec999d2e2048219",
        title: "ravi - dev",
        channel: "whatsapp",
        instanceId: "main",
        platformChatId: "120363424772797713@g.us",
      },
    });
  });
});

describe("SessionCommands prune", () => {
  beforeEach(() => {
    const now = Date.now();
    listedSessions = [
      {
        sessionKey: "agent:dev:stale",
        name: "task-old-work",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "codex",
        totalTokens: 100,
        createdAt: now - 10 * 86_400_000,
        updatedAt: now - 3 * 86_400_000,
      },
      {
        sessionKey: "agent:dev:active-old",
        name: "dev",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "codex",
        totalTokens: 200,
        createdAt: now - 10 * 86_400_000,
        updatedAt: now - 60_000,
      },
      {
        sessionKey: "agent:main:stale",
        name: "main-old",
        agentId: "main",
        agentCwd: "/tmp/main",
        runtimeProvider: "codex",
        totalTokens: 300,
        createdAt: now - 5 * 86_400_000,
        updatedAt: now - 4 * 86_400_000,
      },
    ];
    natsEmits.length = 0;
  });

  it("dry-runs by default and matches inactivity from updatedAt, not createdAt", async () => {
    const payload = JSON.parse(
      await captureLogsAsync(async () => {
        await new SessionCommands().prune("2d", "dev", false, undefined, false, true);
      }),
    );

    expect(payload).toMatchObject({
      action: "prune",
      dryRun: true,
      execute: false,
      scanned: 2,
      matched: 1,
      deleted: 0,
    });
    expect(payload.candidates[0]).toMatchObject({
      sessionKey: "agent:dev:stale",
      name: "task-old-work",
      agentId: "dev",
    });
    expect(deletedSessionKeys).toEqual([]);
  });

  it("deletes matched inactive sessions only when --execute is set", async () => {
    const payload = JSON.parse(
      await captureLogsAsync(async () => {
        await new SessionCommands().prune("2d", "dev", false, "task-", true, true);
      }),
    );

    expect(payload).toMatchObject({
      action: "prune",
      dryRun: false,
      execute: true,
      scanned: 2,
      matched: 1,
      deleted: 1,
    });
    expect(payload.results[0]).toMatchObject({
      sessionKey: "agent:dev:stale",
      changed: true,
    });
    expect(deletedSessionKeys).toEqual(["agent:dev:stale"]);
    expect(natsEmits.some((event) => event.topic === "ravi.session.abort")).toBe(true);
  });
});

describe("close-thread return status", () => {
  const closed = (parentReturnDelivered: boolean, parentNotifiedAt?: number) =>
    ({
      changed: true,
      parentReturnDelivered,
      record: { parentReturnRequested: true, ...(parentNotifiedAt ? { parentNotifiedAt } : {}) },
    }) as never;

  afterEach(() => {
    completionDelivery = undefined;
  });

  it("keeps the hand-off rule for a thread whose return is a prompt to its parent", () => {
    completionDelivery = undefined;
    expect(closeParentReturnStatus(closed(true, 1))).toEqual({ requested: true, delivered: true, pending: false });
    expect(closeParentReturnStatus(closed(false))).toEqual({ requested: true, delivered: false, pending: true });
  });

  it("counts a completion to a chat outside Slack as delivered only when the channel sent it", () => {
    completionDelivery = null;
    expect(closeParentReturnStatus(closed(true, 1))).toEqual({ requested: true, delivered: false, pending: true });
    completionDelivery = { state: "pending" };
    expect(closeParentReturnStatus(closed(true, 1))).toEqual({ requested: true, delivered: false, pending: true });
    completionDelivery = { state: "held" };
    expect(closeParentReturnStatus(closed(true, 1))).toEqual({ requested: true, delivered: false, pending: true });
    completionDelivery = { state: "delivered" };
    expect(closeParentReturnStatus(closed(true, 1))).toEqual({ requested: true, delivered: true, pending: false });
    completionDelivery = { state: "refused" };
    expect(closeParentReturnStatus(closed(true, 1))).toEqual({ requested: true, delivered: false, pending: false });
  });
});

describe("SessionCommands Slack thread error contract", () => {
  const parentKey = "agent:dev:slack:ravi-slack:C123";
  const childKey = fakeSlackThreadSummary.childSessionKey;
  const childName = fakeSlackThreadSummary.childSessionName;

  function setSessionContext(child: boolean): Record<string, unknown> {
    const sessionKey = child ? childKey : parentKey;
    const name = child ? childName : "dev-slack";
    resolvedSession = { sessionKey, name, agentId: "dev", agentCwd: "/tmp/dev" };
    toolContext = { sessionKey, sessionName: name };
    return resolvedSession;
  }

  for (const action of ["thread-configure", "close-thread", "report", "thread-send"] as const) {
    describe(action, () => {
      async function invoke(error: unknown): Promise<unknown> {
        setSessionContext(action === "close-thread" || action === "report");
        const commands = new SessionCommands();
        switch (action) {
          case "thread-configure":
            configureSlackThreadError = error;
            return commands.threadConfigure(childName, undefined, undefined, "ultra");
          case "close-thread":
            closeThreadError = error;
            return commands.closeThread("done", undefined, true);
          case "report":
            reportSlackThreadError = error;
            return commands.report("progress", undefined, true);
          case "thread-send":
            sendSlackThreadError = error;
            return commands.threadSend(childName, "instructions", undefined, true);
        }
      }

      it("preserves unexpected throwable identity and nested causes at the boundary", async () => {
        const cause = new Error("thread lookup failed");
        const error = new Error("thread operation failed", { cause });
        const caught = await invoke(error).catch((thrown: unknown) => thrown);

        expect(caught).toBe(error);
        expect((caught as Error).cause).toBe(cause);
        expect(mapExecutionErrorToContractError(`sessions ${action}`, caught)).toMatchObject({
          code: "UNHANDLED_ERROR",
          exitCode: 1,
          details: {
            cause: "thread operation failed\nCaused by: thread lookup failed",
            context: { operation: `sessions ${action}` },
          },
        });
      });

      it("preserves SQLITE_FULL for the DISK_FULL boundary classification", async () => {
        const error = Object.assign(new Error("SQLITE_FULL: database or disk is full"), { code: "SQLITE_FULL" });
        const caught = await invoke(error).catch((thrown: unknown) => thrown);

        expect(caught).toBe(error);
        expect(mapExecutionErrorToContractError(`sessions ${action}`, caught)).toMatchObject({
          code: "DISK_FULL",
          exitCode: 1,
          details: { cause: error.message, retryable: false, mayHaveRun: true },
        });
      });

      it.each([0, "upstream failure"])("preserves non-Error throwable %j", async (error) => {
        const caught = await invoke(error).catch((thrown: unknown) => thrown);
        expect(caught).toBe(error);
        expect(mapExecutionErrorToContractError(`sessions ${action}`, caught).code).toBe("UNHANDLED_ERROR");
      });

      it.each([
        ["THREAD_SESSION_MISSING", 1],
        ["PERMISSION_DENIED", 1],
        ["USAGE_ERROR", 2],
      ] as const)("preserves typed %s refusal, exit and suggested action", async (code, exitCode) => {
        const error = new CliExpectedError("Thread operation refused", code, exitCode, "Inspect the thread input");
        const caught = await invoke(error).catch((thrown: unknown) => thrown);

        expect(caught).toBe(error);
        expect(mapExecutionErrorToContractError(`sessions ${action}`, caught)).toMatchObject({
          code,
          exitCode,
          details: { suggestedAction: error.suggestedAction },
        });
      });

      it("preserves ContractError identity and diagnostic details", async () => {
        const error = new ContractError(`sessions ${action}`, "THREAD_PARENT_MISSING", "Parent is missing", 1, {
          ...errorDiagnostic("Parent is missing", { operation: `sessions ${action}` }),
          suggestedAction: "Inspect the owning parent",
        });
        await expect(invoke(error)).rejects.toBe(error);
      });
    });
  }

  it.each(["", " \t\n "])("rejects empty CLI message %j as USAGE_ERROR before lifecycle calls", async (message) => {
    const commands = new SessionCommands();
    await expect(commands.report(message, undefined, true)).rejects.toMatchObject({
      code: "USAGE_ERROR",
      exitCode: 2,
    });
    await expect(commands.threadSend(childName, message, undefined, true)).rejects.toMatchObject({
      code: "USAGE_ERROR",
      exitCode: 2,
    });
    expect(reportedSlackThreads).toEqual([]);
    expect(sentSlackThreadMessages).toEqual([]);
  });

  it.each(["\\n", "\\r\\n"])("preserves the decoded-empty usage refusal for literal %j", async (message) => {
    const child = setSessionContext(true);
    reportSlackThreadError = new CliExpectedError("Report message is required", "USAGE_ERROR", 2);
    await expect(new SessionCommands().report(message, undefined, true)).rejects.toBe(reportSlackThreadError);
    expect(reportedSlackThreads).toEqual([{ session: child, message: "\n" }]);

    const parent = setSessionContext(false);
    sendSlackThreadError = new CliExpectedError("Thread message is required", "USAGE_ERROR", 2);
    await expect(new SessionCommands().threadSend(childName, message, undefined, true)).rejects.toBe(
      sendSlackThreadError,
    );
    expect(sentSlackThreadMessages).toEqual([
      {
        parentSession: parent,
        ref: childName,
        message: "\n",
        origin: toolContext,
        deliveryBarrier: "after_response",
        deliveryBarrierSource: "default",
      },
    ]);
  });
});

describe("SessionCommands thread-configure", () => {
  const parentKey = "agent:dev:slack:ravi-slack:C123";
  const childName = fakeSlackThreadSummary.childSessionName;

  beforeEach(() => {
    resolvedSession = { sessionKey: parentKey, name: "dev-slack", agentId: "dev", agentCwd: "/tmp/dev" };
    configuredThreadChild = {
      sessionKey: fakeSlackThreadSummary.childSessionKey,
      name: childName,
      agentId: "dev",
      runtimeProviderOverride: "claude",
    };
    toolContext = {
      agentId: "dev",
      sessionKey: parentKey,
      sessionName: "dev-slack",
      context: {
        contextId: "ctx_thread_configure",
        contextKey: "rctx_thread_configure",
        kind: "turn-runtime",
        agentId: "dev",
        sessionKey: parentKey,
        sessionName: "dev-slack",
        capabilities: [{ permission: "mutate", objectType: "sessions", objectId: "thread-configure" }],
        metadata: { authorityMode: "delegated" },
        createdAt: 0,
      },
    };
    scopeEnforced = true;
    sessionDerivedSource = undefined;
    routerConfig = { agents: { dev: { provider: "claude", model: "sonnet" } } };
    listedSessions = [resolvedSession, configuredThreadChild];
    publishedPrompts.length = 0;
    configuredSlackThreadResult = {
      status: "configured",
      actionId: "thread.configure",
      changed: true,
      appliesOn: "next-turn",
      thread: fakeSlackThreadSummary,
      before: { provider: "claude", model: null, effort: null, thinking: null },
      after: { provider: "claude", model: "sonnet", effort: "ultra", thinking: "normal" },
    };
  });

  function expectNoRuntimeEffects(): void {
    expect(createdSlackThreadLifecycles).toEqual([]);
    expect(publishedOutboundJobs).toEqual([]);
    expect(publishedPrompts).toEqual([]);
    expect(natsEmits).toEqual([]);
    expect(providerRequestCalls).toEqual([]);
    expect(resetSessionCalls).toEqual([]);
    expect(deletedSessionKeys).toEqual([]);
    expect(renameSessionNameCalls).toEqual([]);
    expect(effortUpdates).toEqual([]);
    expect(revokedRuntimeContextCalls).toEqual([]);
  }

  it("authorizes the inferred parent and delegates the patch without requesting generic child access", () => {
    let result: unknown;
    const output = captureLogs(() => {
      result = new SessionCommands().threadConfigure(
        childName,
        undefined,
        "sonnet",
        "ultra",
        "normal",
        undefined,
        true,
      );
    });

    expect(configuredSlackThreadCalls).toEqual([
      {
        parentSession: resolvedSession!,
        ref: childName,
        provider: undefined,
        model: "sonnet",
        effort: "ultra",
        thinking: "normal",
      },
    ]);
    expect(resolvedSessionRefs.length).toBeGreaterThan(0);
    expect(new Set(resolvedSessionRefs)).toEqual(new Set(["dev-slack"]));
    expect(modifiedSessionRefs).toEqual(["dev-slack"]);
    expect(result).toEqual(configuredSlackThreadResult);
    expect(JSON.parse(output)).toEqual(result);
    expectNoRuntimeEffects();
  });

  it("fails before child lookup when there is no caller session context", () => {
    toolContext = undefined;
    expect(() => new SessionCommands().threadConfigure(childName, undefined, undefined, "ultra")).toThrow(
      /No current.*session/,
    );
    expect(resolvedSessionRefs).toEqual([]);
    expect(configuredSlackThreadCalls).toEqual([]);
    expectNoRuntimeEffects();
  });

  it("does not recreate a missing parent", () => {
    resolvedSession = null;
    expect(() => new SessionCommands().threadConfigure(childName, undefined, undefined, "ultra")).toThrow(
      "Session not found",
    );
    expect(configuredSlackThreadCalls).toEqual([]);
    expectNoRuntimeEffects();
  });

  it.each([undefined, "other-parent"])(
    "rejects a parent without modify authority, including --session %s",
    (override) => {
      if (override) {
        resolvedSession = { sessionKey: "other-parent-key", name: override, agentId: "dev", agentCwd: "/tmp/dev" };
      }
      sessionModifyAllowed = false;
      const before = structuredClone(resolvedSession);
      expect(() =>
        new SessionCommands().threadConfigure(childName, undefined, undefined, "ultra", undefined, override),
      ).toThrow("Session not found");
      expect(modifiedSessionRefs).toEqual([override ?? "dev-slack"]);
      expect(configuredSlackThreadCalls).toEqual([]);
      expect(resolvedSession).toEqual(before);
      expectNoRuntimeEffects();
    },
  );

  it("does not use --session to bypass parent access checks", () => {
    canAccess = false;
    expect(() =>
      new SessionCommands().threadConfigure(childName, undefined, undefined, "ultra", undefined, "private-parent"),
    ).toThrow("Session not found: private-parent");
    expect(modifiedSessionRefs).toEqual([]);
    expect(configuredSlackThreadCalls).toEqual([]);
    expectNoRuntimeEffects();
  });

  it("passes explicit parent and clear values to the atomic runtime operation", () => {
    toolContext = undefined;
    captureLogs(() =>
      new SessionCommands().threadConfigure("slack-thread:req-1", "clear", "clear", "clear", "clear", "dev-slack"),
    );
    expect(configuredSlackThreadCalls).toEqual([
      {
        parentSession: resolvedSession!,
        ref: "slack-thread:req-1",
        provider: "clear",
        model: "clear",
        effort: "clear",
        thinking: "clear",
      },
    ]);
    expect(resolvedSessionRefs.length).toBeGreaterThan(0);
    expect(new Set(resolvedSessionRefs)).toEqual(new Set(["dev-slack"]));
    expectNoRuntimeEffects();
  });

  it("preserves typed failures from the core and performs no other mutation", () => {
    configureSlackThreadError = new CliExpectedError("The thread session is missing", "THREAD_SESSION_MISSING", 1);
    expect(() => new SessionCommands().threadConfigure(childName, undefined, undefined, "ultra")).toThrow(
      expect.objectContaining({ code: "THREAD_SESSION_MISSING" }),
    );
    expectNoRuntimeEffects();
  });

  it("returns the core's compact persisted readback, including no-op and next-turn semantics", () => {
    configuredSlackThreadResult = {
      ...configuredSlackThreadResult,
      changed: false,
      after: configuredSlackThreadResult.before,
    };
    let result: unknown;
    const output = captureLogs(() => {
      result = new SessionCommands().threadConfigure(
        childName,
        undefined,
        undefined,
        "ultra",
        undefined,
        undefined,
        true,
      );
    });
    expect(result).toEqual(configuredSlackThreadResult);
    expect(JSON.parse(output)).toEqual(configuredSlackThreadResult);
    expect(Object.keys(result as object).sort()).toEqual([
      "actionId",
      "after",
      "appliesOn",
      "before",
      "changed",
      "status",
      "thread",
    ]);
    expect(output).not.toContain("agentCwd");
    expect(output).not.toContain("contextKey");
    expect(output).not.toContain("providerSessionId");
    expectNoRuntimeEffects();
  });

  it("retains the agent-configuration authority guard when a parent selects a different provider", () => {
    expect(() => new SessionCommands().threadConfigure(childName, "codex", "gpt-6-astra")).toThrow(
      expect.objectContaining({ code: "PERMISSION_DENIED" }),
    );
    expect(configuredThreadChild.runtimeProviderOverride).toBe("claude");
    expect(routerConfig.agents.dev?.provider).toBe("claude");
    expectNoRuntimeEffects();
  });

  it.each(["clear", "claude"])("allows provider %s under the existing set-provider exceptions", (provider) => {
    captureLogs(() => new SessionCommands().threadConfigure(childName, provider));
    expect(configuredSlackThreadCalls).toHaveLength(1);
    expect(routerConfig.agents.dev?.provider).toBe("claude");
    expectNoRuntimeEffects();
  });

  it("allows a provider change with explicit agent-configuration authority", () => {
    (toolContext!.context as { capabilities: unknown[] }).capabilities.push({
      permission: "mutate",
      objectType: "agents",
      objectId: "set",
    });
    captureLogs(() => new SessionCommands().threadConfigure(childName, "codex", "gpt-6-astra"));
    expect(configuredSlackThreadCalls).toHaveLength(1);
    expect(routerConfig.agents.dev?.provider).toBe("claude");
    expectNoRuntimeEffects();
  });

  function addActionSurface(channel = "slack"): void {
    const isChild = String(resolvedSession!.sessionKey).includes(":thread:");
    sessionSubscriptions = [
      {
        id: "sub_thread_configure",
        sessionKey: resolvedSession!.sessionKey,
        chatId: "chat_thread_configure",
        role: "primary",
        outputAttachedAt: 1,
      },
    ];
    chatRecords.set("chat_thread_configure", {
      id: "chat_thread_configure",
      title: "Thread configuration",
      channel,
      instanceId: "ravi-slack",
      platformChatId: isChild ? `C123#${fakeSlackThreadSummary.slackThreadTs}` : "C123",
    });
    routerConfig.channels = {
      "ravi-slack": { name: "ravi-slack", provider: "slack", enabled: true, credentialConnection: "test-slack" },
    };
  }

  it("advertises thread.configure and its bounded runtime constraints to an authorized Slack parent", () => {
    addActionSurface();
    const payload = JSON.parse(captureLogs(() => new SessionCommands().actions(undefined, undefined, true)));
    const action = payload.actions.find((candidate: { id: string }) => candidate.id === "thread.configure");
    expect(action).toMatchObject({ id: "thread.configure", status: "available" });
    expect(action.command).toContain("ravi sessions thread-configure <thread-session>");
    expect(action.constraints.join(" ")).toContain("next turn");
    expect(action.constraints.join(" ")).toContain("generic session");
    expect(payload.usage.tools.configureThread).toMatchObject({ id: "thread.configure", command: action.command });
    expect(configuredSlackThreadCalls).toEqual([]);
    expectNoRuntimeEffects();
  });

  function advertisedConfigureThreadArgs(): string[] {
    const payload = JSON.parse(
      captureLogs(() =>
        new SessionCommands().actions(String(resolvedSession!.name ?? resolvedSession!.sessionKey), undefined, true),
      ),
    );
    const action = payload.actions.find((candidate: { id: string }) => candidate.id === "thread.configure");
    expect(action.status).toBe("available");
    expect(payload.usage.tools.configureThread.command).toBe(action.command);
    expect(action.promptHint).toContain(action.command);
    expect(payload.usage.tools.configureThread.promptHint).toBe(action.promptHint);
    // Parse the advertised invocation with a real shell, capturing argv without running Ravi.
    const shell = spawnSync([
      "/bin/sh",
      "-c",
      `ravi() { printf '%s\\0' "$@"; }\n${action.command.replace("<thread-session>", childName)}`,
    ]);
    expect(shell.exitCode).toBe(0);
    const args = shell.stdout.toString().split("\0").slice(0, -1);
    expect(args.slice(0, 3)).toEqual(["sessions", "thread-configure", childName]);
    return args;
  }

  it("discovery binds an explicit parent outside a current turn", () => {
    toolContext = undefined;
    scopeEnforced = false;
    addActionSurface();
    const args = advertisedConfigureThreadArgs();
    const advertisedParent = args[args.indexOf("--session") + 1];
    const advertisedEffort = args[args.indexOf("--effort") + 1];
    expect(advertisedParent).toBe("dev-slack");
    captureLogs(() =>
      new SessionCommands().threadConfigure(
        args[2],
        undefined,
        undefined,
        advertisedEffort,
        undefined,
        advertisedParent,
        true,
      ),
    );
    expect(configuredSlackThreadCalls).toEqual([{ parentSession: resolvedSession!, ref: childName, effort: "ultra" }]);
    expectNoRuntimeEffects();
  });

  it("discovery control accepts an explicit parent outside a current turn", () => {
    toolContext = undefined;
    scopeEnforced = false;
    captureLogs(() =>
      new SessionCommands().threadConfigure(childName, undefined, undefined, "ultra", undefined, "dev-slack", true),
    );
    expect(configuredSlackThreadCalls).toHaveLength(1);
    expectNoRuntimeEffects();
  });

  it("discovery keeps the selected authorized parent when the current session differs", () => {
    resolvedSession!.name = "other-parent";
    resolvedSession!.sessionKey = "agent:dev:slack:ravi-slack:C456";
    addActionSurface();
    const args = advertisedConfigureThreadArgs();
    const advertisedParent = args[args.indexOf("--session") + 1];
    expect(advertisedParent).toBe("other-parent");
    captureLogs(() =>
      new SessionCommands().threadConfigure(args[2], undefined, undefined, "ultra", undefined, advertisedParent, true),
    );
    expect(new Set(resolvedSessionRefs)).toEqual(new Set(["other-parent"]));
    expect(new Set(modifiedSessionRefs)).toEqual(new Set(["other-parent"]));
    expect(configuredSlackThreadCalls).toHaveLength(1);
    expectNoRuntimeEffects();
  });

  it.each(["name", "sessionKey"])("discovery shell-quotes the selected parent's %s", (field) => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Shell expansions must remain literal arguments.
    const parentRef = "dev-'\"-$(printf expanded)-`printf expanded`-${RAVI_DISCOVERY_LITERAL:-expanded}-\\parent";
    toolContext = undefined;
    scopeEnforced = false;
    resolvedSession!.name = field === "name" ? parentRef : null;
    if (field === "sessionKey") resolvedSession!.sessionKey = parentRef;
    addActionSurface();
    const args = advertisedConfigureThreadArgs();
    expect(args).toEqual([
      "sessions",
      "thread-configure",
      childName,
      "--session",
      parentRef,
      "--effort",
      "ultra",
      "--json",
    ]);
    expect(configuredSlackThreadCalls).toEqual([]);
    expectNoRuntimeEffects();
  });

  it.each(["child", "no-modify", "missing-capability", "headless", "whatsapp"])(
    "does not advertise executable thread.configure for %s",
    (reason) => {
      if (reason === "child") {
        resolvedSession = configuredThreadChild;
        toolContext!.sessionKey = configuredThreadChild.sessionKey;
        toolContext!.sessionName = configuredThreadChild.name;
      }
      if (reason === "no-modify") sessionModifyAllowed = false;
      if (reason === "missing-capability") {
        (toolContext!.context as { capabilities: unknown[] }).capabilities = [
          { permission: "read", objectType: "sessions", objectId: "threads" },
        ];
      }
      if (reason !== "headless") addActionSurface(reason === "whatsapp" ? "whatsapp" : "slack");
      const payload = JSON.parse(captureLogs(() => new SessionCommands().actions(undefined, undefined, true)));
      const action = payload.actions.find((candidate: { id: string }) => candidate.id === "thread.configure");
      expect(action).toMatchObject({ id: "thread.configure", status: "unavailable" });
      expect(action).not.toHaveProperty("command");
      expect(payload.usage.tools).not.toHaveProperty("configureThread");
      expect(configuredSlackThreadCalls).toEqual([]);
      expectNoRuntimeEffects();
    },
  );

  it.each(["set-provider", "set-model", "set-effort", "set-thinking", "reset", "delete", "rename", "read"])(
    "does not grant generic %s authority over a child",
    async (command) => {
      resolvedSession = configuredThreadChild;
      sessionModifyAllowed = false;
      canAccess = false;
      const before = structuredClone(resolvedSession);
      const commands = new SessionCommands();
      const run = async () => {
        switch (command) {
          case "set-provider":
            return commands.setProvider(childName, "codex", true);
          case "set-model":
            return commands.setModel(childName, "sonnet", true);
          case "set-effort":
            return commands.setEffort(childName, "ultra", true);
          case "set-thinking":
            return commands.setThinking(childName, "verbose", true);
          case "reset":
            return commands.reset(childName, true, true);
          case "delete":
            return commands.delete(childName, true, true);
          case "rename":
            return commands.rename(childName, "renamed-child", true);
          case "read":
            return commands.read(childName, "10", true);
        }
      };
      await expect(captureLogsAsync(run)).rejects.toThrow("Session not found");
      expect(resolvedSession).toEqual(before);
      expect(configuredSlackThreadCalls).toEqual([]);
      expect(chatHistoryReads).toBe(0);
      expectNoRuntimeEffects();
    },
  );

  it.each(["provider", "model", "effort", "thinking"])(
    "keeps generic set-%s available for the caller's own session",
    async (field) => {
      const commands = new SessionCommands();
      await captureLogsAsync(async () => {
        switch (field) {
          case "provider":
            return commands.setProvider("dev-slack", "claude", true);
          case "model":
            return commands.setModel("dev-slack", "sonnet", true);
          case "effort":
            return commands.setEffort("dev-slack", "ultra", true);
          case "thinking":
            return commands.setThinking("dev-slack", "normal", true);
        }
      });
      expect(modifiedSessionRefs).toEqual(["dev-slack"]);
      expect(configuredSlackThreadCalls).toEqual([]);
      expect(resetSessionCalls).toEqual([]);
      expect(deletedSessionKeys).toEqual([]);
    },
  );
});

describe("SessionCommands rename and display labels", () => {
  beforeEach(() => {
    resolvedSession = {
      sessionKey: "agent:main:dm:615153",
      name: "main-dm-615153",
      displayName: "Old Label",
      agentId: "main",
      agentCwd: "/tmp/main",
      createdAt: 1000,
      updatedAt: 2000,
    };
  });

  it("sets display label without changing the canonical session name or routes", () => {
    const output = captureLogs(() => {
      new SessionCommands().setDisplay("main-dm-615153", "Luis DM");
    });

    expect(output).toContain('Set display for main-dm-615153: "Luis DM"');
    expect(output).not.toContain("Renamed");
    expect(displayNameUpdates).toEqual([{ sessionKey: "agent:main:dm:615153", displayName: "Luis DM" }]);
    expect(renameSessionNameCalls).toEqual([]);
    expect(resolvedSession?.name).toBe("main-dm-615153");
    expect(resolvedSession?.displayName).toBe("Luis DM");
  });

  it("renames the canonical session name and reports route cascade without changing the session key", () => {
    renameRouteReferencesUpdated = 2;

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().rename("main-dm-615153", "main-dm-luis", true);
      }),
    );

    expect(renameSessionNameCalls).toEqual([{ sessionKey: "agent:main:dm:615153", newName: "main-dm-luis" }]);
    expect(displayNameUpdates).toEqual([]);
    expect(payload).toMatchObject({
      action: "rename",
      changed: true,
      sessionKey: "agent:main:dm:615153",
      sessionName: "main-dm-615153",
      oldName: "main-dm-615153",
      newName: "main-dm-luis",
      routeReferencesUpdated: 2,
      sessionKeyChanged: false,
    });
    expect(payload.before.name).toBe("main-dm-615153");
    expect(payload.after.name).toBe("main-dm-luis");
    expect(payload.after.sessionKey).toBe("agent:main:dm:615153");
    expect(resolvedSession?.name).toBe("main-dm-luis");
  });

  it("rejects canonical rename collisions", () => {
    renameSessionNameError = new Error("Session name already exists: main");

    expect(() => new SessionCommands().rename("main-dm-615153", "main")).toThrow("Session name already exists: main");
    expect(renameSessionNameCalls).toEqual([{ sessionKey: "agent:main:dm:615153", newName: "main" }]);
    expect(resolvedSession?.name).toBe("main-dm-615153");
  });
});

describe("SessionCommands update usage errors", () => {
  beforeEach(() => {
    listedSessions = [];
    orphanThread = null;
    routerConfig = { agents: {} };
    natsEmits.length = 0;
    resolvedSession = {
      sessionKey: "agent:main:runtime-update",
      name: "runtime-update",
      agentId: "main",
      runtimeProviderOverride: "claude",
      modelOverride: "sonnet",
    };
  });

  async function captureUsageFailure(run: () => Promise<unknown>): Promise<{ thrown: unknown; stdout: string }> {
    let thrown: unknown;
    const stdout = await captureLogsAsync(async () => {
      try {
        await run();
      } catch (error) {
        thrown = error;
      }
    });
    return { thrown, stdout };
  }

  interface UsageCase {
    label: string;
    message: string;
    provider?: string;
    effort?: string;
    thinking?: string;
    probeTimeout?: string;
  }
  const usageCases: UsageCase[] = [
    { label: "an unknown provider", provider: "zeus", message: "Unknown runtime provider: 'zeus'" },
    { label: "an invalid thinking level", thinking: "loud", message: "Invalid thinking level: 'loud'" },
    { label: "an invalid --probe-timeout", effort: "low", probeTimeout: "0", message: "Invalid --probe-timeout: 0" },
    { label: "an update with no axis", message: "Nothing to update" },
  ];

  it.each(usageCases)("fails $label with the USAGE_ERROR envelope on stdout in --json", async (testCase) => {
    const { message } = testCase;
    const { thrown, stdout } = await captureUsageFailure(() =>
      new SessionCommands().update(
        "runtime-update",
        testCase.provider,
        undefined,
        testCase.effort,
        testCase.thinking,
        undefined,
        testCase.probeTimeout,
        true,
      ),
    );

    expect(thrown).toMatchObject({ name: "ContractError", code: "USAGE_ERROR", exitCode: 2 });
    const envelope = JSON.parse(stdout);
    expect(envelope.success).toBe(false);
    expect(envelope.op).toBe("sessions update");
    expect(envelope.error.code).toBe("USAGE_ERROR");
    expect(envelope.error.message).toContain(message);
    expect(typeof envelope.error.suggestedAction).toBe("string");
    // Refused before any write.
    expect(resolvedSession?.runtimeProviderOverride).toBe("claude");
    expect(resolvedSession?.modelOverride).toBe("sonnet");
    expect(natsEmits).toHaveLength(0);
  });

  it("keeps the same exit taxonomy without --json and prints no JSON on stdout", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      const { thrown, stdout } = await captureUsageFailure(() =>
        new SessionCommands().update("runtime-update", "zeus", undefined, undefined, undefined, undefined, undefined),
      );
      expect(thrown).toMatchObject({ name: "ContractError", code: "USAGE_ERROR", exitCode: 2 });
      expect(stdout).toBe("");
    } finally {
      console.error = originalError;
    }
  });
});

describe("SessionCommands set-model", () => {
  beforeEach(() => {
    listedSessions = [];
    orphanThread = null;
    resolvedSession = null;
    routerConfig = { agents: {} };
    natsEmits.length = 0;
  });

  it("rejects an incompatible session model before persisting or notifying", async () => {
    resolvedSession = {
      sessionKey: "agent:main:model-switch",
      name: "model-switch",
      agentId: "main",
      runtimeProviderOverride: "claude",
    };
    await expect(new SessionCommands().setModel("model-switch", "deepseek/deepseek-flash")).rejects.toThrow(
      "does not belong",
    );
    expect(resolvedSession.modelOverride).toBeUndefined();
    expect(natsEmits).toHaveLength(0);
  });

  it("notifies the live daemon with the effective model", async () => {
    resolvedSession = {
      sessionKey: "agent:main:model-switch",
      name: "model-switch",
      agentId: "main",
    };
    routerConfig = {
      agents: {
        main: {
          model: "model-default",
        },
      },
    };

    const output = await captureLogsAsync(async () => {
      await new SessionCommands().setModel("model-switch", "model-live");
    });

    expect(output).toContain('Set model to "model-live" for: model-switch');
    expect(output).toContain("Live daemon notified");
    expect(natsEmits).toHaveLength(1);
    expect(natsEmits[0]?.topic).toBe("ravi.session.model.changed");
    expect(natsEmits[0]?.data.sessionKey).toBe("agent:main:model-switch");
    expect(natsEmits[0]?.data.sessionName).toBe("model-switch");
    expect(natsEmits[0]?.data.modelOverride).toBe("model-live");
    expect(natsEmits[0]?.data.effectiveModel).toBe("model-live");
    expect(typeof natsEmits[0]?.data.changedAt).toBe("number");
  });

  it("clears to the agent default model in the live daemon event", async () => {
    resolvedSession = {
      sessionKey: "agent:main:model-clear",
      name: "model-clear",
      agentId: "main",
    };
    routerConfig = {
      agents: {
        main: {
          model: "model-default",
        },
      },
    };

    await captureLogsAsync(async () => {
      await new SessionCommands().setModel("model-clear", "clear");
    });

    expect(natsEmits).toHaveLength(1);
    expect(natsEmits[0]?.data.modelOverride).toBeNull();
    expect(natsEmits[0]?.data.effectiveModel).toBe("model-default");
  });

  it("clears a model whose fallback is the runtime default, which the launcher remaps to the provider's own default", async () => {
    // A pi-pinned session with no agent model falls back to the runtime default (`sonnet`); the launcher
    // remaps it (applyProviderModelRule: pi -> default), so the next turn runs. The clear must go through.
    resolvedSession = {
      sessionKey: "agent:main:model-clear",
      name: "model-clear",
      agentId: "main",
      runtimeProviderOverride: "pi",
      modelOverride: "deepseek/deepseek-flash",
    };
    routerConfig = { agents: { main: {} } };

    await captureLogsAsync(async () => {
      await new SessionCommands().setModel("model-clear", "clear");
    });

    expect(resolvedSession.modelOverride).toBeUndefined();
  });

  it("refuses to clear a model when the fallback is an agent model the session provider cannot run", async () => {
    resolvedSession = {
      sessionKey: "agent:main:model-clear",
      name: "model-clear",
      agentId: "main",
      runtimeProviderOverride: "pi",
      modelOverride: "deepseek/deepseek-flash",
    };
    routerConfig = { agents: { main: { model: "sonnet" } } };

    await expect(new SessionCommands().setModel("model-clear", "clear")).rejects.toThrow("Clearing leaves the session");
    expect(resolvedSession.modelOverride).toBe("deepseek/deepseek-flash");
    expect(natsEmits).toHaveLength(0);
  });

  it("refuses to clear a model when the agent preset is unusable, instead of unmasking it", async () => {
    resolvedSession = {
      sessionKey: "agent:main:model-clear",
      name: "model-clear",
      agentId: "main",
      modelOverride: "sonnet",
    };
    // The preset does not resolve (disabled or missing): the effective model is empty once the override is gone.
    routerConfig = { agents: { main: { modelPresetId: "gone-preset" } } };

    await expect(new SessionCommands().setModel("model-clear", "clear")).rejects.toThrow("gone-preset");
    expect(resolvedSession.modelOverride).toBe("sonnet");
  });

  it("does not suggest a provider switch for a model no provider runs", async () => {
    resolvedSession = {
      sessionKey: "agent:main:model-switch",
      name: "model-switch",
      agentId: "main",
      runtimeProviderOverride: "claude",
    };
    const error = await new SessionCommands().setModel("model-switch", "not a model").then(
      () => null,
      (caught: unknown) => caught as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).not.toContain("set-provider");
  });

  it("notes when the session model differs from the agent default", async () => {
    resolvedSession = {
      sessionKey: "agent:main:model-switch",
      name: "model-switch",
      agentId: "main",
    };
    routerConfig = {
      agents: {
        main: {
          model: "model-default",
          provider: "codex",
        },
      },
    };

    const output = await captureLogsAsync(async () => {
      await new SessionCommands().setModel("model-switch", "model-live", true);
    });
    const payload = JSON.parse(output);

    expectReturnShape(sessionSetModelReturnSchema, payload);
    expect(payload.agentDefaultDiffers).toBe(true);
    expect(payload.agentDefaultModel).toBe("model-default");
    expect(payload.propagateCommand).toBe("ravi sessions set-model model-switch model-live --propagate");
    expect(payload.propagated).toBe(false);
  });

  it("propagates a session model to the agent when requested", async () => {
    resolvedSession = {
      sessionKey: "agent:main:model-switch",
      name: "model-switch",
      agentId: "main",
      runtimeProvider: "codex",
    };
    listedSessions = [
      resolvedSession,
      {
        sessionKey: "agent:main:sibling",
        name: "sibling",
        agentId: "main",
        runtimeProvider: "claude",
      },
    ];
    routerConfig = {
      agents: {
        main: {
          model: "model-default",
          provider: "codex",
        },
      },
    };

    const output = await captureLogsAsync(async () => {
      await new SessionCommands().setModel("model-switch", "model-live", true, true);
    });
    const payload = JSON.parse(output);

    expectReturnShape(sessionSetModelReturnSchema, payload);
    expect(payload.propagated).toBe(true);
    expect(routerConfig.agents.main?.model).toBe("model-live");
    expect(payload.agentDefaultDiffers).toBe(false);
  });

  it("prints and returns the same schema-valid envelope with --json", async () => {
    resolvedSession = {
      sessionKey: "agent:main:model-switch",
      name: "model-switch",
      agentId: "main",
    };
    routerConfig = { agents: { main: { model: "model-default" } } };

    let returned: unknown;
    const output = await captureLogsAsync(async () => {
      returned = await new SessionCommands().setModel("model-switch", "model-live", true);
    });

    expectReturnShape(sessionSetModelReturnSchema, returned);
    expect(JSON.parse(output)).toEqual(JSON.parse(JSON.stringify(returned)));
  });

  it("returns the set-model envelope through the gateway, where --json is stripped", async () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    resolvedSession = {
      sessionKey: "agent:main:model-switch",
      name: "model-switch",
      agentId: "main",
    };
    routerConfig = { agents: { main: { model: "model-default" } } };

    let payload: Record<string, any> | undefined;
    await captureLogsAsync(async () => {
      payload = (await new SessionCommands().setModel("model-switch", "model-live")) as Record<string, any>;
    });

    expectReturnShape(sessionSetModelReturnSchema, payload);
    expect(payload).toMatchObject({
      action: "set-model",
      changed: true,
      sessionKey: "agent:main:model-switch",
      sessionName: "model-switch",
      modelOverride: "model-live",
      effectiveModel: "model-live",
      notification: { topic: "ravi.session.model.changed", delivered: true, error: null },
    });
    expect(payload?.before.modelOverride).toBeUndefined();
    expect(payload?.after.modelOverride).toBe("model-live");
    expect(resolvedSession?.modelOverride).toBe("model-live");
  });

  it("returns a schema-valid gateway envelope when clearing the model override", async () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    resolvedSession = {
      sessionKey: "agent:main:model-clear",
      name: "model-clear",
      agentId: "main",
      modelOverride: "model-live",
    };
    routerConfig = { agents: { main: { model: "model-default" } } };

    let payload: Record<string, any> | undefined;
    await captureLogsAsync(async () => {
      payload = (await new SessionCommands().setModel("model-clear", "clear")) as Record<string, any>;
    });

    expectReturnShape(sessionSetModelReturnSchema, payload);
    expect(payload).toMatchObject({ action: "set-model", changed: true, modelOverride: null });
    expect(payload?.after.modelOverride).toBeUndefined();
  });

  it("fails instead of returning a success envelope when the model override did not persist", async () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    dropSessionOverrideWrites = true;
    resolvedSession = {
      sessionKey: "agent:main:model-switch",
      name: "model-switch",
      agentId: "main",
    };
    routerConfig = { agents: { main: { model: "model-default" } } };

    await expect(
      captureLogsAsync(async () => {
        await new SessionCommands().setModel("model-switch", "model-live");
      }),
    ).rejects.toThrow("sessions set-model did not persist for model-switch.");
    expect(resolvedSession?.modelOverride).toBeUndefined();
  });
});

describe("SessionCommands set-provider", () => {
  beforeEach(() => {
    listedSessions = [];
    orphanThread = null;
    resolvedSession = null;
    routerConfig = { agents: {} };
    natsEmits.length = 0;
  });

  it("rejects an incompatible session provider and accepts repair of legacy drift", () => {
    resolvedSession = {
      sessionKey: "agent:main:pair",
      name: "pair",
      agentId: "main",
      runtimeProviderOverride: "claude",
      modelOverride: "deepseek/deepseek-flash",
    };
    expect(() => new SessionCommands().setProvider("pair", "codex", true)).toThrow("does not belong");
    expect(resolvedSession.runtimeProviderOverride).toBe("claude");
    captureLogs(() => new SessionCommands().setProvider("pair", "pi", true));
    expect(resolvedSession.runtimeProviderOverride).toBe("pi");
  });

  it("switches provider and model in one write with --model (no provider/model deadlock)", () => {
    // claude + sonnet override -> pi: set-provider rejected the old model and set-model the old provider.
    resolvedSession = {
      sessionKey: "agent:main:pair",
      name: "pair",
      agentId: "main",
      runtimeProviderOverride: "claude",
      modelOverride: "sonnet",
    };
    expect(() => new SessionCommands().setProvider("pair", "pi", true)).toThrow("--model");
    expect(resolvedSession.runtimeProviderOverride).toBe("claude");
    expect(resolvedSession.modelOverride).toBe("sonnet");

    captureLogs(() => new SessionCommands().setProvider("pair", "pi", true, false, "deepseek/deepseek-flash"));
    expect(resolvedSession.runtimeProviderOverride).toBe("pi");
    expect(resolvedSession.modelOverride).toBe("deepseek/deepseek-flash");
  });

  it("validates the --model pair before writing either value", () => {
    resolvedSession = {
      sessionKey: "agent:main:pair",
      name: "pair",
      agentId: "main",
      runtimeProviderOverride: "claude",
      modelOverride: "sonnet",
    };
    expect(() => new SessionCommands().setProvider("pair", "claude", true, false, "deepseek/deepseek-flash")).toThrow(
      "does not belong",
    );
    expect(() => new SessionCommands().setProvider("pair", "clear", true, false, "sonnet")).toThrow(
      "concrete provider",
    );
    expect(() => new SessionCommands().setProvider("pair", "pi", true, false, "  ")).toThrow("cannot be empty");
    expect(resolvedSession.runtimeProviderOverride).toBe("claude");
    expect(resolvedSession.modelOverride).toBe("sonnet");
  });

  it("notes when the session provider differs from the agent default", () => {
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
      runtimeProvider: "codex",
      modelOverride: "gpt-6-astra",
    };
    routerConfig = {
      agents: {
        "ravi-console": {
          provider: "pi",
          model: "deepseek/deepseek-flash",
        },
      },
    };

    const output = captureLogs(() => {
      new SessionCommands().setProvider("wa-group", "codex", true);
    });
    const payload = JSON.parse(output);

    expectReturnShape(sessionSetProviderReturnSchema, payload);
    expect(payload.action).toBe("set-provider");
    expect(payload.runtimeProviderOverride).toBe("codex");
    expect(payload.agentDefaultDiffers).toBe(true);
    expect(payload.agentDefaultProvider).toBe("pi");
    expect(payload.propagateCommand).toBe("ravi sessions set-provider wa-group codex --propagate");
    expect(payload.propagated).toBe(false);
  });

  it("rematerializes last-used provider when clearing a session override", () => {
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
      runtimeProvider: "codex",
      runtimeProviderOverride: "codex",
    };
    routerConfig = {
      agents: {
        "ravi-console": {
          provider: "pi",
        },
      },
    };

    const output = captureLogs(() => {
      new SessionCommands().setProvider("wa-group", "clear", true);
    });
    const payload = JSON.parse(output);

    expectReturnShape(sessionSetProviderReturnSchema, payload);
    expect(payload.runtimeProviderOverride).toBeNull();
    expect(payload.rematerializedSessions).toEqual([
      expect.objectContaining({
        sessionName: "wa-group",
        previousRuntimeProvider: "codex",
        runtimeProvider: "pi",
      }),
    ]);
    expect(resolvedSession?.runtimeProvider).toBe("pi");
  });

  it("propagates a session provider to the agent and rematerializes siblings", () => {
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
      modelOverride: "gpt-6-astra",
      runtimeProvider: "codex",
    };
    listedSessions = [
      resolvedSession,
      {
        sessionKey: "agent:ravi-console:trigger",
        name: "trigger-job",
        agentId: "ravi-console",
        runtimeProvider: "claude",
      },
    ];
    routerConfig = {
      agents: {
        "ravi-console": {
          provider: "pi",
        },
      },
    };

    const output = captureLogs(() => {
      new SessionCommands().setProvider("wa-group", "codex", true, true);
    });
    const payload = JSON.parse(output);

    expectReturnShape(sessionSetProviderReturnSchema, payload);
    expect(payload.propagated).toBe(true);
    expect(routerConfig.agents["ravi-console"]?.provider).toBe("codex");
    expect(payload.rematerializedSessions.map((session: { sessionName: string }) => session.sessionName)).toEqual([
      "trigger-job",
    ]);
    expect(resolvedSession?.runtimeProviderOverride).toBe("codex");
  });

  it("refuses --model --propagate when a sibling session could not run the new pair, before any write", () => {
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
      runtimeProvider: "claude",
    };
    listedSessions = [
      resolvedSession,
      // follows the agent provider but pins a Claude model the new provider (pi) cannot run
      { sessionKey: "agent:ravi-console:a", name: "pinned-model", agentId: "ravi-console", modelOverride: "sonnet" },
      // pinned to codex and inheriting the agent model: the new agent model (a pi selector) is not a codex one
      {
        sessionKey: "agent:ravi-console:b",
        name: "pinned-provider",
        agentId: "ravi-console",
        runtimeProviderOverride: "codex",
      },
    ];
    routerConfig = { agents: { "ravi-console": { provider: "claude", model: "sonnet" } } };

    expect(() => new SessionCommands().setProvider("wa-group", "pi", true, true, "deepseek/deepseek-flash")).toThrow(
      "pinned-model, pinned-provider",
    );
    expect(resolvedSession?.runtimeProviderOverride).toBeUndefined();
    expect(resolvedSession?.modelOverride).toBeUndefined();
    expect(routerConfig.agents["ravi-console"]?.provider).toBe("claude");
  });

  it("refreshes the live config after a paired --propagate", () => {
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
      runtimeProvider: "claude",
    };
    listedSessions = [resolvedSession];
    routerConfig = { agents: { "ravi-console": { provider: "claude", model: "sonnet" } } };

    captureLogs(() => new SessionCommands().setProvider("wa-group", "pi", true, true, "deepseek/deepseek-flash"));

    expect(routerConfig.agents["ravi-console"]?.provider).toBe("pi");
    expect(routerConfig.agents["ravi-console"]?.model).toBe("deepseek/deepseek-flash");
    expect(natsEmits.some((emit) => emit.topic === "ravi.config.changed")).toBe(true);
  });

  it("reports a changed model in `changed` even when the provider is already set", () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    resolvedSession = {
      sessionKey: "agent:main:pair",
      name: "pair",
      agentId: "main",
      runtimeProviderOverride: "claude",
      modelOverride: "sonnet",
    };
    let payload: Record<string, any> | undefined;
    try {
      captureLogs(() => {
        payload = new SessionCommands().setProvider("pair", "claude", false, false, "opus") as Record<string, any>;
      });
    } finally {
      toolContext = undefined;
    }
    expect(resolvedSession.modelOverride).toBe("opus");
    expect(payload?.changed).toBe(true);
    expect(payload?.modelOverride).toBe("opus");
  });

  it("rejects --model clear as a usage error", () => {
    resolvedSession = {
      sessionKey: "agent:main:pair",
      name: "pair",
      agentId: "main",
      runtimeProviderOverride: "claude",
    };
    let error: unknown;
    try {
      captureLogs(() => new SessionCommands().setProvider("pair", "pi", true, false, "clear"));
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "USAGE_ERROR", exitCode: 2 });
    expect(resolvedSession.runtimeProviderOverride).toBe("claude");
  });

  it("reports an invalid --model as a usage error with exit code 2", () => {
    resolvedSession = {
      sessionKey: "agent:main:pair",
      name: "pair",
      agentId: "main",
      runtimeProviderOverride: "claude",
    };
    for (const attempt of [
      () => new SessionCommands().setProvider("pair", "pi", true, false, "  "),
      () => new SessionCommands().setProvider("pair", "clear", true, false, "sonnet"),
    ]) {
      let error: unknown;
      try {
        captureLogs(attempt);
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: "USAGE_ERROR", exitCode: 2 });
    }
  });

  it("prints and returns the same schema-valid envelope with --json", () => {
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
      modelOverride: "gpt-6-astra",
    };
    routerConfig = { agents: { "ravi-console": { provider: "pi" } } };

    let returned: unknown;
    const output = captureLogs(() => {
      returned = new SessionCommands().setProvider("wa-group", "codex", true);
    });

    expectReturnShape(sessionSetProviderReturnSchema, returned);
    expect(JSON.parse(output)).toEqual(JSON.parse(JSON.stringify(returned)));
  });

  it("returns the set-provider envelope through the gateway, where --json is stripped", () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
      modelOverride: "gpt-6-astra",
      runtimeProvider: "pi",
    };
    routerConfig = { agents: { "ravi-console": { provider: "pi" } } };

    let payload: Record<string, any> | undefined;
    captureLogs(() => {
      payload = new SessionCommands().setProvider("wa-group", "codex") as Record<string, any>;
    });

    expectReturnShape(sessionSetProviderReturnSchema, payload);
    expect(payload).toMatchObject({
      action: "set-provider",
      changed: true,
      sessionKey: "agent:ravi-console:wa",
      sessionName: "wa-group",
      runtimeProviderOverride: "codex",
      effectiveProvider: "codex",
      providerSource: "session_override",
      appliesOn: "next-turn-runtime-restart",
      propagated: false,
    });
    expect(payload?.before.runtimeProviderOverride).toBeUndefined();
    expect(payload?.after.runtimeProviderOverride).toBe("codex");
    expect(payload?.after.runtimeOptions.provider).toEqual({ value: "codex", source: "session_override" });
    expect(resolvedSession?.runtimeProviderOverride).toBe("codex");
  });

  it("returns a schema-valid gateway envelope when clearing and rematerializing the provider", () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
      runtimeProvider: "codex",
      runtimeProviderOverride: "codex",
    };
    routerConfig = { agents: { "ravi-console": { provider: "pi" } } };

    let payload: Record<string, any> | undefined;
    captureLogs(() => {
      payload = new SessionCommands().setProvider("wa-group", "clear") as Record<string, any>;
    });

    expectReturnShape(sessionSetProviderReturnSchema, payload);
    expect(payload).toMatchObject({
      action: "set-provider",
      changed: true,
      runtimeProviderOverride: null,
      effectiveProvider: "pi",
    });
    expect(payload?.rematerializedSessions).toEqual([
      expect.objectContaining({ sessionName: "wa-group", previousRuntimeProvider: "codex", runtimeProvider: "pi" }),
    ]);
    expect(payload?.after.runtimeProviderOverride).toBeUndefined();
  });

  it("fails instead of returning a success envelope when the provider override did not persist", () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    dropSessionOverrideWrites = true;
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
      modelOverride: "gpt-6-astra",
    };
    routerConfig = { agents: { "ravi-console": { provider: "pi" } } };

    expect(() =>
      captureLogs(() => {
        new SessionCommands().setProvider("wa-group", "codex");
      }),
    ).toThrow("sessions set-provider did not persist for wa-group.");
    expect(resolvedSession?.runtimeProviderOverride).toBeUndefined();
  });

  it("rejects unknown providers through the gateway without persisting", () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    resolvedSession = {
      sessionKey: "agent:ravi-console:wa",
      name: "wa-group",
      agentId: "ravi-console",
    };

    expect(() => new SessionCommands().setProvider("wa-group", "not-a-provider")).toThrow(
      /Unknown runtime provider: not-a-provider/,
    );
    expect(resolvedSession?.runtimeProviderOverride).toBeUndefined();
  });
});

describe("SessionCommands set-effort", () => {
  beforeEach(() => {
    listedSessions = [];
    orphanThread = null;
    resolvedSession = null;
    routerConfig = { agents: {} };
    natsEmits.length = 0;
    effortUpdates = [];
  });

  it("sets a session reasoning effort override without mixing with thinking", async () => {
    resolvedSession = {
      sessionKey: "agent:main:effort-switch",
      name: "effort-switch",
      agentId: "main",
      thinkingLevel: "verbose",
    };
    routerConfig = {
      agents: {
        main: {
          effort: "max",
        },
      },
    };

    const output = await captureLogsAsync(async () => {
      new SessionCommands().setEffort("effort-switch", "Ultra");
    });

    expect(output).toContain('Set effort to "ultra" for: effort-switch');
    expect(output).toContain("active runtime restarts when effort changes");
    expect(effortUpdates).toEqual([{ sessionKey: "agent:main:effort-switch", effort: "ultra" }]);
    expect(resolvedSession?.effortOverride).toBe("ultra");
    expect(resolvedSession?.thinkingLevel).toBe("verbose");
    expect(natsEmits).toHaveLength(0);
  });

  it("clears to the agent effort default in JSON output", async () => {
    resolvedSession = {
      sessionKey: "agent:main:effort-clear",
      name: "effort-clear",
      agentId: "main",
      effortOverride: "ultra",
    };
    routerConfig = {
      agents: {
        main: {
          effort: "max",
        },
      },
    };

    const output = await captureLogsAsync(async () => {
      new SessionCommands().setEffort("effort-clear", "clear", true);
    });
    const payload = JSON.parse(output);

    expectReturnShape(sessionSetEffortReturnSchema, payload);
    expect(payload).toMatchObject({
      action: "set-effort",
      changed: true,
      effortOverride: null,
      effectiveEffort: "max",
      effectiveEffortSource: "agent_default",
      appliesOn: "next-turn-runtime-restart",
    });
    expect(effortUpdates).toEqual([{ sessionKey: "agent:main:effort-clear", effort: null }]);
  });

  it("rejects invalid effort values", () => {
    resolvedSession = {
      sessionKey: "agent:main:effort-invalid",
      name: "effort-invalid",
      agentId: "main",
    };

    expect(() => new SessionCommands().setEffort("effort-invalid", "turbo", true)).toThrow(/Invalid runtime effort/);
    expect(effortUpdates).toEqual([]);
  });

  it("returns the set-effort envelope through the gateway, where --json is stripped", () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    resolvedSession = {
      sessionKey: "agent:main:effort-switch",
      name: "effort-switch",
      agentId: "main",
    };
    routerConfig = { agents: { main: { effort: "max" } } };

    let payload: Record<string, any> | undefined;
    captureLogs(() => {
      payload = new SessionCommands().setEffort("effort-switch", "high") as Record<string, any>;
    });

    expectReturnShape(sessionSetEffortReturnSchema, payload);
    expect(payload).toMatchObject({
      action: "set-effort",
      changed: true,
      effortOverride: "high",
      effectiveEffort: "high",
      effectiveEffortSource: "session_override",
    });
    expect(payload?.after.effortOverride).toBe("high");
  });

  it("fails instead of returning a success envelope when the effort override did not persist", () => {
    toolContext = { suppressCliOutput: true, transport: "gateway" };
    dropSessionOverrideWrites = true;
    resolvedSession = {
      sessionKey: "agent:main:effort-switch",
      name: "effort-switch",
      agentId: "main",
    };

    expect(() => new SessionCommands().setEffort("effort-switch", "high")).toThrow(
      "sessions set-effort did not persist for effort-switch.",
    );
    expect(resolvedSession?.effortOverride).toBeUndefined();
  });
});

describe("SessionCommands info", () => {
  beforeEach(() => {
    orphanThread = null;
    resolvedSession = null;
    sessionDerivedSource = undefined;
    listedContexts = [];
    listedAdapters = [];
    adapterSnapshots.clear();
    routerConfig = { agents: {} };
    natsEmits.length = 0;
  });

  it("prints a unified inspect view with runtime identity, contexts, adapters, and next commands", () => {
    resolvedSession = {
      sessionKey: "agent:main:whatsapp:main:group:123456",
      name: "support-group",
      displayName: "Support",
      agentId: "main",
      modelOverride: "gpt-5.4-mini",
      effortOverride: "ultra",
      thinkingLevel: "verbose",
      runtimeProvider: "codex",
      providerSessionId: "resp_123",
      runtimeSessionParams: { sessionId: "resp_123", cwd: "/tmp/main" },
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      contextTokens: 2200,
      lastChannel: "whatsapp",
      lastTo: "group:123456",
      lastAccountId: "main",
      queueMode: "queue",
      queueDebounceMs: 500,
      queueCap: 10,
      compactionCount: 2,
      createdAt: Date.UTC(2026, 3, 11, 12, 0, 0),
      updatedAt: Date.UTC(2026, 3, 11, 12, 30, 0),
      agentCwd: "/tmp/main",
    };
    routerConfig = {
      agents: {
        main: {
          provider: "codex",
          model: "gpt-5",
          effort: "max",
        },
      },
    };
    sessionDerivedSource = {
      channel: "whatsapp",
      accountId: "main",
      chatId: "group:123456",
      threadId: "thread-1",
    };
    listedContexts = [
      {
        contextId: "ctx_runtime",
        kind: "runtime",
        sessionKey: "agent:main:whatsapp:main:group:123456",
        sessionName: "support-group",
        agentId: "main",
        source: {
          channel: "whatsapp",
          accountId: "main",
          chatId: "group:123456",
        },
        capabilities: [{ permission: "execute", objectType: "group", objectId: "context" }],
        metadata: { runtimeProvider: "codex" },
        createdAt: Date.UTC(2026, 3, 11, 12, 0, 0),
        lastUsedAt: Date.UTC(2026, 3, 11, 12, 25, 0),
      },
      {
        contextId: "ctx_child",
        kind: "cli-runtime",
        sessionKey: "agent:main:whatsapp:main:group:123456",
        sessionName: "support-group",
        agentId: "main",
        capabilities: [
          { permission: "execute", objectType: "group", objectId: "context" },
          { permission: "access", objectType: "tool", objectId: "slack" },
        ],
        metadata: {
          parentContextId: "ctx_runtime",
          issuedFor: "adapter-cli",
          issuanceMode: "inherit",
        },
        createdAt: Date.UTC(2026, 3, 11, 12, 5, 0),
      },
    ];
    listedAdapters = [
      {
        adapterId: "adapter-1",
        name: "slack-bridge",
        transport: "stdio-json",
        sessionKey: "agent:main:whatsapp:main:group:123456",
        sessionName: "support-group",
        agentId: "main",
        status: "running",
        definition: {
          bindings: {
            context: {
              cliName: "adapter-cli",
            },
          },
        },
      },
    ];
    adapterSnapshots.set("adapter-1", {
      bind: {
        contextId: "ctx_child",
        cliName: "adapter-cli",
      },
      health: {
        state: "running",
        pendingCommands: 0,
        lastError: null,
      },
    });
    sessionTurnUsageSummaries.set("agent:main:whatsapp:main:group:123456", {
      lastTurn: {
        runId: "run_1",
        status: "complete",
        startedAt: Date.UTC(2026, 3, 11, 12, 20, 0),
        completedAt: Date.UTC(2026, 3, 11, 12, 21, 29),
        durationMs: 89_000,
        inputTokens: 188_000,
        outputTokens: 120,
        cacheReadTokens: 187_000,
        cacheCreationTokens: 0,
        effectiveContextTokens: 375_000,
        costUsd: 1.23,
      },
      recent: {
        windowMs: 86_400_000,
        completeTurns: 34,
        inputTokensAvg: 170_000,
        outputTokensAvg: 300,
        effectiveContextTokensAvg: 293_000,
        effectiveContextTokensMax: 466_000,
        durationMsAvg: 101_000,
        costUsdTotal: 31.37,
      },
    });

    const output = captureLogs(() => {
      new SessionCommands().info("support-group");
    });

    expect(output).toContain(
      "Key:          agent:main:whatsapp:main:group:123456  [source=session-db freshness=persisted]",
    );
    expect(output).toContain("Provider:     codex (last_used)  [source=session-db freshness=persisted]");
    expect(output).toContain("Model:        gpt-5.4-mini (session_override)  [source=session-db freshness=persisted]");
    expect(output).toContain("Override:     gpt-5.4-mini  [source=session-db freshness=persisted]");
    expect(output).toContain("Runtime:      codex  [source=runtime-snapshot freshness=persisted]");
    expect(output).toContain("Lifetime toks:");
    expect(output).toContain("Last turn:    context=375.0k input=188.0k cache=187.0k output=120 duration=1.5m");
    expect(output).toContain("Recent 24h:   turns=34 avgContext=293.0k maxContext=466.0k avgInput=170.0k cost=$31.37");
    expect(output).toContain(
      'Runtime ctx:  {"sessionId":"resp_123","cwd":"/tmp/main"}  [source=runtime-snapshot freshness=persisted]',
    );
    expect(output).toContain("Derived route:[source=resolver freshness=derived-now via=session-key]");
    expect(output).toContain("thread=thread-1");
    expect(output).toContain("Related contexts (2): [source=context-db freshness=persisted]");
    expect(output).toContain("ctx_runtime runtime caps=1 source=whatsapp/main/group:123456 provider=codex");
    expect(output).toContain("ctx_child cli-runtime caps=2 parent=ctx_runtime issuedFor=adapter-cli mode=inherit");
    expect(output).toContain("Adapters (1): [source=adapter-db freshness=persisted]");
    expect(output).toContain(
      "slack-bridge live transport=stdio-json status=running health=running ctx=ctx_child cli=adapter-cli pending=0",
    );
    expect(output).toContain("Next debug commands: [source=derived freshness=derived-now via=session-inspect]");
    expect(output).toContain("ravi context list --session agent:main:whatsapp:main:group:123456");
    expect(output).toContain("ravi adapters show adapter-1");
  });
});

describe("SessionCommands read", () => {
  beforeEach(() => {
    resolvedSession = {
      sessionKey: "agent:main:dm:615153",
      name: "main-dm-615153",
      agentId: "main",
      agentCwd: "/tmp/main",
      providerSessionId: "provider-current",
      runtimeProvider: "claude",
      lastTo: "63295117615153@lid",
      createdAt: 1000,
      updatedAt: 2000,
    };
    sessionDerivedSource = undefined;
  });

  it("denies private bridge read, recap and trace despite ordinary access or admin bypass", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    resolvedSession = { ...resolvedSession!, sessionKey: `agent:main:console:${id}`, name: `console-${id}` };
    for (const enforced of [false, true]) {
      scopeEnforced = enforced;
      canAccess = true;
      const commands = new SessionCommands();
      for (const ref of [`console-${id}`, `agent:main:console:${id}`, "legacy-alias"]) {
        expect(() => commands.read(ref, "10", true)).toThrow("Session not found");
        expect(() => commands.recap(ref)).toThrow("Session not found");
        expect(() => commands.trace(ref)).toThrow("Session not found");
      }
    }
    expect(chatHistoryReads).toBe(0);
  });

  it("reads durable session history across provider session changes before provider transcript", () => {
    chatHistory = [
      {
        id: 1,
        session_id: "main-dm-615153",
        role: "assistant",
        content: "opção 1, 2 e 3",
        sdk_session_id: "provider-old",
        agent_id: "main",
        channel: "whatsapp-baileys",
        account_id: "main",
        chat_id: "63295117615153@lid",
        source_message_id: "wamid-1",
        created_at: "2026-04-20 04:29:35",
      },
      {
        id: 2,
        session_id: "main-dm-615153",
        role: "user",
        content: "qual o melhor?",
        sdk_session_id: "provider-current",
        created_at: "2026-04-20 04:30:48",
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().read("main-dm-615153", "10", true);
      }),
    );

    expect(payload.transcript.source).toBe("chat-db");
    expect(payload.totalMessages).toBe(2);
    expect(payload.messages.map((message: { text: string }) => message.text)).toEqual([
      "opção 1, 2 e 3",
      "qual o melhor?",
    ]);
    expect(payload.messages[0].id).toBe(1);
    expect(payload.messages[1].id).toBe(2);
    expect(payload.messages[0].createdAt).toBe("2026-04-20T04:29:35.000Z");
    expect(payload.messages[1].createdAt).toBe("2026-04-20T04:30:48.000Z");
    expect(payload.messages[0].time).toBe("2026-04-20T04:29:35.000Z");
    expect(payload.messages[1].time).toBe("2026-04-20T04:30:48.000Z");
    expect(payload.messages[0].source).toEqual({
      agentId: "main",
      channel: "whatsapp-baileys",
      accountId: "main",
      chatId: "63295117615153@lid",
      sourceMessageId: "wamid-1",
    });
  });

  it("keeps sequential assistant rows distinct on read --json instead of one joined blob", () => {
    chatHistory = [
      {
        id: 1,
        session_id: "main-dm-615153",
        role: "user",
        content: "hello",
        created_at: "2026-04-20 04:29:35",
      },
      {
        id: 2,
        session_id: "main-dm-615153",
        role: "assistant",
        content: "welcome",
        created_at: "2026-04-20 04:29:36",
      },
      {
        id: 3,
        session_id: "main-dm-615153",
        role: "user",
        content: "ping",
        created_at: "2026-04-20 04:30:48",
      },
      {
        id: 4,
        session_id: "main-dm-615153",
        role: "assistant",
        content: "pong",
        created_at: "2026-04-20 04:30:49",
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().read("main-dm-615153", "10", true);
      }),
    );

    expect(payload.messages).toHaveLength(4);
    expect(
      payload.messages.map((message: { role: string; text: string; id: number }) => [
        message.id,
        message.role,
        message.text,
      ]),
    ).toEqual([
      [1, "user", "hello"],
      [2, "assistant", "welcome"],
      [3, "user", "ping"],
      [4, "assistant", "pong"],
    ]);
    expect(payload.messages[3].text).not.toContain(payload.messages[1].text);
    expect(payload.messages.every((message: { createdAt: string }) => message.createdAt.endsWith("Z"))).toBe(true);
  });

  it("omits the advertised skill catalog from default read --json", () => {
    resolvedSession = {
      ...resolvedSession!,
      runtimeSessionParams: {
        sessionId: "sess-1",
        skillVisibility: {
          skills: [{ id: "ravi-system-events", state: "advertised" }],
          loadedSkills: [],
        },
      },
    };
    chatHistory = [
      {
        id: 1,
        session_id: "main-dm-615153",
        role: "assistant",
        content: "pong",
        created_at: "2026-04-20 04:29:35",
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().read("main-dm-615153", "10", true);
      }),
    );

    expect(payload.session.name ?? payload.session.label).toBeTruthy();
    expect(payload.messages).toEqual([expect.objectContaining({ text: "pong" })]);
    expect(JSON.stringify(payload)).not.toContain("skillVisibility");
    expect(JSON.stringify(payload)).not.toContain("ravi-system-events");
  });

  it("includes the skill catalog on read --json --visibility", () => {
    resolvedSession = {
      ...resolvedSession!,
      runtimeSessionParams: {
        sessionId: "sess-1",
        skillVisibility: {
          skills: [{ id: "ravi-system-events", state: "advertised" }],
          loadedSkills: [],
        },
      },
    };
    chatHistory = [
      {
        id: 1,
        session_id: "main-dm-615153",
        role: "assistant",
        content: "pong",
        created_at: "2026-04-20 04:29:35",
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().read("main-dm-615153", "10", true, undefined, undefined, true);
      }),
    );

    expect(payload.session.runtimeSessionParams.skillVisibility.skills[0].id).toBe("ravi-system-events");
  });

  it("returns normalized history when invoked through the SDK gateway context", () => {
    toolContext = { suppressCliOutput: true, sessionKey: "agent:main:origin" };
    chatHistory = [
      {
        id: 1,
        session_id: "main-dm-615153",
        role: "assistant",
        content: "resposta remota",
        sdk_session_id: "provider-current",
        created_at: "2026-04-20 04:29:35",
      },
    ];

    let payload: { transcript: { source: string }; messages: Array<{ text: string }> } | undefined;
    const output = captureLogs(() => {
      payload = new SessionCommands().read("main-dm-615153", "10") as typeof payload;
    });

    expect(payload!.transcript.source).toBe("chat-db");
    expect(payload!.messages).toEqual([expect.objectContaining({ text: "resposta remota" })]);
    expect(output).toBe("");
  });

  it("defaults to a safe read count when --count is invalid", () => {
    chatHistory = [
      {
        id: 1,
        session_id: "main-dm-615153",
        role: "assistant",
        content: "histórico durável",
        sdk_session_id: "provider-old",
        created_at: "2026-04-20 04:29:35",
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().read("main-dm-615153", "nope", true);
      }),
    );

    expect(payload.transcript.source).toBe("chat-db");
    expect(payload.count).toBe(1);
  });

  it("keeps an empty thread isolated from the parent chat and sibling sessions", () => {
    resolvedSession = {
      ...resolvedSession!,
      sessionKey: "agent:main:main:thread:1713000000.000100",
      name: "child-thread",
      lastThreadId: "1713000000.000100",
      lastTo: "C123",
    };
    chatHistoryByChat = [
      { id: 1, session_id: "parent", role: "user", content: "parent only", chat_id: "C123", agent_id: "main" },
    ];
    messageMetadataRows = [{ messageId: "parent-message", chatId: "C123", transcription: "parent only" }];
    const payload = JSON.parse(captureLogs(() => new SessionCommands().read("child-thread", "10", true)));
    expect(payload.messages).toEqual([]);
    expect(payload.totalMessages).toBe(0);
    expect(payload.transcript).toMatchObject({ available: true, source: "chat-db", sessionName: "child-thread" });
    chatHistory = [{ id: 2, session_id: "child-thread", role: "user", content: "child only" }];
    const populated = JSON.parse(captureLogs(() => new SessionCommands().read("child-thread", "10", true)));
    expect(populated.messages.map((row: { text: string }) => row.text)).toEqual(["child only"]);
  });

  it("falls back to same-chat durable history before message metadata", () => {
    chatHistoryByChat = [
      {
        id: 1,
        session_id: "old-session-name",
        role: "assistant",
        content: "histórico durável pelo chat",
        sdk_session_id: "provider-old",
        agent_id: "main",
        channel: "whatsapp-baileys",
        account_id: "main",
        chat_id: "63295117615153@lid",
        source_message_id: "wamid-old",
        created_at: "2026-04-20 04:29:35",
      },
      {
        id: 2,
        session_id: "other-agent-session",
        role: "assistant",
        content: "histórico de outro agent",
        sdk_session_id: "provider-other",
        agent_id: "other",
        channel: "whatsapp-baileys",
        account_id: "main",
        chat_id: "63295117615153@lid",
        source_message_id: "wamid-other",
        created_at: "2026-04-20 04:30:35",
      },
    ];
    messageMetadataRows = [
      {
        messageId: "audio-1",
        chatId: "63295117615153@lid",
        transcription: "fallback mais fraco",
        mediaType: "audio",
        createdAt: 1776659448900,
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().read("main-dm-615153", "10", true);
      }),
    );

    expect(payload.transcript.source).toBe("chat-db-chat-id");
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0].text).toBe("histórico durável pelo chat");
  });

  it("falls back to same-chat message metadata when chat history is missing", () => {
    messageMetadataRows = [
      {
        messageId: "audio-1",
        chatId: "63295117615153@lid",
        transcription: "continuação do assunto certo",
        mediaType: "audio",
        createdAt: 1776659448900,
      },
      {
        messageId: "other-chat",
        chatId: "120363000@g.us",
        transcription: "não pode aparecer",
        mediaType: "audio",
        createdAt: 1776659449000,
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().read("main-dm-615153", "10", true);
      }),
    );

    expect(payload.transcript.source).toBe("message-metadata");
    expect(payload.transcript.chatId).toBe("63295117615153@lid");
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0].text).toContain("continuação do assunto certo");
  });

  it("uses same-chat id variants for message metadata without crossing into another chat", () => {
    resolvedSession = {
      ...resolvedSession!,
      sessionKey: "agent:main:dm:63295117615153",
      lastTo: undefined,
    };
    sessionDerivedSource = {
      channel: "whatsapp",
      accountId: "main",
      chatId: "63295117615153",
    };
    messageMetadataRows = [
      {
        messageId: "lid-audio",
        chatId: "63295117615153@lid",
        transcription: "histórico certo da DM",
        mediaType: "audio",
        createdAt: 1776659448900,
      },
      {
        messageId: "other-audio",
        chatId: "63295117615154@lid",
        transcription: "histórico de outra DM",
        mediaType: "audio",
        createdAt: 1776659449000,
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().read("main-dm-615153", "10", true);
      }),
    );

    expect(payload.transcript.source).toBe("message-metadata");
    expect(payload.transcript.chatIdVariants).toContain("63295117615153@lid");
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0].text).toContain("histórico certo da DM");
  });
});

describe("SessionCommands runtime goals", () => {
  beforeEach(() => {
    resolvedSession = { sessionKey: "agent:dev:main", name: "dev", agentId: "dev", agentCwd: "/tmp/dev" };
  });

  it("sends goal creation through runtime control with local links kept out of the provider payload", async () => {
    providerRequestResponse = {
      result: {
        ok: true,
        operation: "goal.set",
        goal: { objective: "Finish fixture", status: "active" },
        data: { changed: true },
      },
    };
    await captureLogsAsync(() =>
      new SessionCommands().goal(
        "set",
        "dev",
        "Finish fixture",
        "100",
        "task_fixture",
        "project_fixture",
        undefined,
        undefined,
        undefined,
        true,
      ),
    );
    expect(providerRequestCalls).toEqual([
      {
        topic: "ravi.session.runtime.control",
        timeoutMs: 30000,
        data: {
          sessionName: "dev",
          sessionKey: "agent:dev:main",
          request: { operation: "goal.set", goal: { objective: "Finish fixture", status: "active", tokenBudget: 100 } },
          goalMetadata: { taskId: "task_fixture", projectId: "project_fixture" },
        },
      },
    ]);
  });

  it("reports a rejected runtime mutation instead of claiming the goal is active", async () => {
    sessionGoal = { objective: "Existing fixture", status: "blocked" };
    providerRequestResponse = { result: { ok: false, operation: "goal.set", error: "Runtime rejected goal" } };
    await expect(new SessionCommands().goal("resume", "dev")).rejects.toThrow("Runtime rejected goal");
    expect(sessionGoal.status).toBe("blocked");
  });

  it("keeps task and project flags exclusive to goal set and create", async () => {
    for (const action of ["get", "pause", "resume", "block", "complete", "clear"]) {
      providerRequestResponse = {
        result: {
          ok: true,
          operation: action === "get" ? "goal.get" : action === "clear" ? "goal.clear" : "goal.set",
          goal: action === "clear" ? null : { objective: "Existing fixture", status: "active" },
        },
      };
      await captureLogsAsync(() =>
        new SessionCommands().goal(
          action,
          "dev",
          undefined,
          undefined,
          "task_other",
          "project_other",
          undefined,
          undefined,
          "Fixture blocker",
          true,
        ),
      );
      expect(providerRequestCalls.at(-1)?.data.goalMetadata).toEqual(
        action === "block" ? { blockedReason: "Fixture blocker" } : {},
      );
    }
  });

  it("rejects local accounting so runtime usage cannot be counted twice", async () => {
    await expect(
      new SessionCommands().goal("account", "dev", undefined, undefined, undefined, undefined, "12", "3"),
    ).rejects.toThrow("usage is owned by the runtime");
    expect(providerRequestCalls).toHaveLength(0);
  });

  it("does not send the objective when resuming, preserving runtime accounting", async () => {
    providerRequestResponse = {
      result: { ok: true, operation: "goal.set", goal: { objective: "Existing fixture", status: "active" } },
    };
    await captureLogsAsync(() => new SessionCommands().goal("resume", "dev"));
    expect(providerRequestCalls[0]?.data.request).toEqual({ operation: "goal.set", goal: { status: "active" } });
  });
});

describe("SessionCommands recap", () => {
  beforeEach(() => {
    resolvedSession = {
      sessionKey: "agent:main:dm:615153",
      name: "main-dm-615153",
      displayName: "Luis DM",
      agentId: "main",
      agentCwd: "/tmp/main",
      compactionCount: 3,
      createdAt: 1000,
      updatedAt: 2000,
    };
  });

  it("computes a bounded recap from session row, goal, and recent history", () => {
    sessionGoal = {
      sessionKey: "agent:main:dm:615153",
      goalId: "goal-1",
      objective: "Prepare the pricing brief",
      status: "blocked",
      tokenBudget: null,
      tokensUsed: 12,
      timeUsedSeconds: 40,
      taskId: null,
      projectId: null,
      blockedReason: "Waiting on Rafa",
      createdAt: 1,
      updatedAt: 2,
    };
    chatHistory = [
      {
        id: 1,
        session_id: "main-dm-615153",
        role: "user",
        content: "qual o status?",
        created_at: "2026-04-20 04:29:35",
      },
      {
        id: 2,
        session_id: "main-dm-615153",
        role: "assistant",
        content: "ainda bloqueado",
        created_at: "2026-04-20 04:30:48",
      },
    ];

    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().recap("main-dm-615153", "10", true);
      }),
    );

    expect(payload.computed).toBe(true);
    expect(payload.persisted).toBe(false);
    expect(payload.session).toMatchObject({
      sessionKey: "agent:main:dm:615153",
      name: "main-dm-615153",
      displayName: "Luis DM",
      agentId: "main",
      compactionCount: 3,
    });
    expect(payload.goal.objective).toBe("Prepare the pricing brief");
    expect(payload.summary).toBeNull();
    expect(payload.pinned).toEqual([]);
    expect(payload.decisions).toEqual([]);
    expect(payload.openLoops).toEqual(["Waiting on Rafa"]);
    expect(payload.recent.omittedTools).toBe(true);
    expect(payload.recent.source).toBe("chat-db");
    expect(payload.recent.items.map((item: { text: string }) => item.text)).toEqual([
      "qual o status?",
      "ainda bloqueado",
    ]);
  });

  it("returns an empty recap when history is missing", () => {
    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().recap("main-dm-615153", undefined, true);
      }),
    );

    expect(payload.recent.available).toBe(false);
    expect(payload.recent.items).toEqual([]);
    expect(payload.goal).toBeNull();
    expect(payload.summary).toBeNull();
  });

  it("prints a compact human recap without crashing on empty history", () => {
    const output = captureLogs(() => {
      new SessionCommands().recap("main-dm-615153");
    });

    expect(output).toContain("Session recap: main-dm-615153");
    expect(output).toContain("goal: (none)");
    expect(output).toContain("summary: (empty)");
  });

  it("cloaks a missing session as SESSION_NOT_FOUND", async () => {
    orphanThread = null;
    resolvedSession = null;
    let thrown: unknown;
    await captureLogsAsync(async () => {
      try {
        new SessionCommands().recap("ghost", undefined, true);
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    expect(contractError.envelope().op).toBe("sessions recap");
    expect(contractError.envelope().error.code).toBe("SESSION_NOT_FOUND");
    expect(contractError.envelope().error.suggestions).toBeUndefined();
  });

  it("cloaks an unauthorized session as missing", async () => {
    scopeEnforced = true;
    canAccess = false;
    let thrown: unknown;
    const output = await captureLogsAsync(async () => {
      try {
        new SessionCommands().recap("main-dm-615153", undefined, true);
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.envelope().error.code).toBe("SESSION_NOT_FOUND");
    expect(contractError.envelope().error.cause).toBe("Session not found, or not visible to this context.");
    expect(JSON.stringify(contractError.envelope())).not.toContain("main-dm-615153");
    expect(output).not.toContain("main-dm-615153");
  });
});

describe("extractNormalizedTranscriptMessages", () => {
  it("reads codex event_msg transcripts as user/assistant history", () => {
    const raw = [
      JSON.stringify({
        timestamp: "2026-03-22T14:00:00.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "[WhatsApp] Luís: oi" },
      }),
      JSON.stringify({
        timestamp: "2026-03-22T14:00:05.000Z",
        type: "event_msg",
        payload: {
          type: "agent_message",
          message: "Vou olhar isso agora.",
          phase: "commentary",
        },
      }),
      JSON.stringify({
        timestamp: "2026-03-22T14:00:10.000Z",
        type: "event_msg",
        payload: {
          type: "agent_message",
          message: "Feito.",
          phase: "final_answer",
        },
      }),
    ].join("\n");

    const messages = extractNormalizedTranscriptMessages(raw, "codex");

    expect(messages).toHaveLength(3);
    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "[WhatsApp] Luís: oi"],
      ["assistant", "Vou olhar isso agora."],
      ["assistant", "Feito."],
    ]);
  });
});

const { ContractError, mapExecutionErrorToContractError } = await import("../agent-contract.js");

describe("sessions agent-first contract", () => {
  function configureMessageActionFixture(channel: "slack" | "whatsapp") {
    agentMessageByRef = {
      id: "cm_contract",
      chatId: `chat_${channel}`,
      channel,
      instanceId: `${channel}-main`,
      providerMessageId: "provider-message-private-123",
      rawChatId: "provider-chat-private-456",
      actorType: "agent",
      agentId: "dev",
      originSessionKey: "agent:dev:main",
      messageType: "text",
      content: { type: "text", text: "old private text" },
      ingestedAt: 1_711_111_111_000,
      createdAt: 1_711_111_111_000,
      updatedAt: 1_711_111_111_000,
    };
  }

  async function captureDryRunError(run: () => Promise<unknown>): Promise<InstanceType<typeof ContractError>> {
    let thrown: unknown;
    await captureLogsAsync(async () => {
      try {
        await run();
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(ContractError);
    return thrown as InstanceType<typeof ContractError>;
  }

  beforeEach(() => {
    deletedSessionKeys.length = 0;
    listedSessions = [];
    resolvedSession = {
      sessionKey: "agent:dev:main",
      name: "dev",
      agentId: "dev",
      agentCwd: "/tmp/dev",
      providerSessionId: "provider-session-before-reset",
      sdkSessionId: "sdk-session-before-reset",
    };
  });

  it("emits SESSION_NOT_FOUND envelope without suggestions (exit 1)", async () => {
    orphanThread = null;
    resolvedSession = null;
    const commands = new SessionCommands();
    let thrown: unknown;
    await captureLogsAsync(async () => {
      try {
        await commands.reset("ghost", true);
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("sessions reset");
    expect(envelope.error.code).toBe("SESSION_NOT_FOUND");
    expect(envelope.error.suggestions).toBeUndefined();
  });

  it("blocks sessions delete without --execute (dry-run, exit 3, no delete)", async () => {
    const commands = new SessionCommands();
    let thrown: unknown;
    await captureLogsAsync(async () => {
      try {
        await commands.delete("dev", true);
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    const envelope = contractError.envelope();
    expect(envelope.error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(envelope.error.dryRun).toBe(true);
    expect((envelope.error.plan as Record<string, unknown>).sessionKey).toBe("agent:dev:main");
    expect(deletedSessionKeys).toHaveLength(0);
  });

  it("deletes the session with --execute", async () => {
    const commands = new SessionCommands();
    await captureLogsAsync(async () => {
      await commands.delete("dev", true, true);
    });
    expect(deletedSessionKeys).toEqual(["agent:dev:main"]);
  });

  it("blocks sessions reset before abort, audit, storage reset or runtime-context revocation", async () => {
    const commands = new SessionCommands();
    const before = structuredClone(resolvedSession);

    const error = await captureDryRunError(() => commands.reset("dev", true));

    expect(error.exitCode).toBe(3);
    expect(error.envelope().error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(error.envelope().error.dryRun).toBe(true);
    expect(natsEmits).toHaveLength(0);
    expect(resetSessionCalls).toHaveLength(0);
    expect(revokedRuntimeContextCalls).toHaveLength(0);
    expect(resolvedSession).toEqual(before);
  });

  for (const channel of ["slack", "whatsapp"] as const) {
    it(`blocks sessions delete-message on ${channel} before queue/provider sinks or message state changes`, async () => {
      configureMessageActionFixture(channel);
      const before = structuredClone(agentMessageByRef);

      const error = await captureDryRunError(() => new SessionCommands().deleteMessage("dev", "cm_contract", true));

      expect(error.exitCode).toBe(3);
      expect(error.envelope().error.code).toBe("WRITE_REQUIRES_EXECUTE");
      expect(error.envelope().error.dryRun).toBe(true);
      expect(JSON.stringify(error.envelope().error.plan)).not.toContain("old private text");
      expect(publishedOutboundJobs).toHaveLength(0);
      expect(providerRequestCalls).toHaveLength(0);
      expect(agentMessageByRef).toEqual(before);
    });

    it(`blocks sessions edit-message on ${channel} before queue/provider sinks or message state changes`, async () => {
      configureMessageActionFixture(channel);
      const before = structuredClone(agentMessageByRef);

      const error = await captureDryRunError(() =>
        new SessionCommands().editMessage("dev", "cm_contract", "PRIVATE_EDIT_TEXT", undefined, true),
      );

      expect(error.exitCode).toBe(3);
      expect(error.envelope().error.code).toBe("WRITE_REQUIRES_EXECUTE");
      expect(error.envelope().error.dryRun).toBe(true);
      expect(JSON.stringify(error.envelope().error.plan)).not.toContain("PRIVATE_EDIT_TEXT");
      expect(publishedOutboundJobs).toHaveLength(0);
      expect(providerRequestCalls).toHaveLength(0);
      expect(agentMessageByRef).toEqual(before);
    });
  }

  it("supports --fields compact mode on sessions list", () => {
    listedSessions = [
      {
        sessionKey: "agent:main:main",
        name: "main",
        agentId: "main",
        agentCwd: "/tmp/main",
        createdAt: 1000,
        updatedAt: 2000,
      },
    ];
    const payload = JSON.parse(
      captureLogs(() => {
        new SessionCommands().list(undefined, false, true, false, undefined, undefined, undefined, "name,agentId");
      }),
    );
    expect(payload.items).toHaveLength(1);
    expect(Object.keys(payload.items[0]).sort()).toEqual(["agentId", "name"]);
  });
});
