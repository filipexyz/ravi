import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { attachChatToSession, getOrCreateSession, updateSessionName } from "../router/sessions.js";
import { dbUpsertChat, getDb, closeRouterDb } from "../router/router-db.js";
import { recordDeliveryTrace, recordResponseEmittedTrace, recordRouteRejectedTrace } from "./channel-trace.js";
import { querySessionTrace } from "./query.js";
import {
  recordAdapterRequestTrace,
  recordRuntimeMcpNameOverlap,
  recordRuntimeTraceEvent,
  recordRuntimeTraceEventOrThrow,
  recordTerminalTurnTrace,
  summarizeRuntimeCapabilities,
} from "./runtime-trace.js";
import {
  getLatestSessionTurn,
  getReviewEndEvent,
  listLatestSessionTurns,
  listRecentSessionNames,
  getSessionTraceBlob,
  getSessionTurn,
  listRecentSessionEventsByType,
  recordSessionEvent,
  recordSessionBlob,
  upsertSessionTurn,
} from "./session-trace-db.js";
import { listSessionEventsForTest } from "../test/session-trace-events.js";
import { ConsoleRequestInterruptedError } from "../cloud-auth/errors.js";
import { inspectSyncRecord, enqueueSyncEvent } from "../sync/db.js";
import { pushTraceExportBatch } from "./cloud-trace-export.js";

let stateDir: string | null = null;

function recordTraceEvent(eventType: string, eventGroup: string, timestamp: number) {
  recordSessionEvent({
    sessionKey: "agent:main:trace-limit",
    sessionName: "trace-limit",
    agentId: "main",
    eventType,
    eventGroup,
    timestamp,
    createdAt: timestamp,
  });
}

describe("session trace query", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-session-trace-limit-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("reads terminal review evidence for the bound request and lifetime only", () => {
    const sessionKey = "agent:main:review-end";
    for (const requestId of ["held", "sibling"]) {
      recordSessionEvent({
        sessionKey,
        eventType: "review.start.ended",
        eventGroup: "runtime",
        timestamp: 101,
        status: requestId === "held" ? "expired" : "obsolete",
        payloadJson: { requestId },
      });
    }
    expect(getReviewEndEvent(sessionKey, "held", 101)?.status).toBe("expired");
    expect(getReviewEndEvent(sessionKey, "sibling", 100)?.status).toBe("obsolete");
    expect(getReviewEndEvent(sessionKey, "held", 102)).toBeUndefined();
    expect(getReviewEndEvent("another-child", "held", 100)).toBeUndefined();
    expect(getReviewEndEvent(sessionKey, "missing", 100)).toBeUndefined();
  });

  it("retains the typed hold and category on a failed start without copying the raw pool response", () => {
    const sessionKey = "agent:main:credential-hold";
    for (const credentialHold of [true, false]) {
      recordSessionEvent({
        sessionKey,
        eventType: "runtime.start",
        eventGroup: "runtime",
        status: "failed",
        error: "no eligible credential",
        payloadJson: {
          credentialHold,
          credentialFailureKind: "unavailable",
          credentialAgentRestricted: true,
          credentialQuotaExhausted: true,
          credentialOutage: { pool: "private-pool-detail" },
        },
      });
      const payload = listRecentSessionEventsByType(sessionKey, "runtime.start", { limit: 1 })[0]?.payloadJson;
      expect(payload).toMatchObject({
        credentialHold,
        credentialFailureKind: "unavailable",
        credentialAgentRestricted: true,
        credentialQuotaExhausted: true,
      });
      expect(JSON.stringify(payload)).not.toContain("private-pool-detail");
    }
  });

  it("lets a trace that is part of an acceptance say it failed, while the best-effort one stays silent", () => {
    const input = {
      sessionKey: "agent:main:trace-throw",
      sessionName: "trace-throw",
      agentId: "main",
      eventType: "command.invoked",
      eventGroup: "command",
      status: "expanded",
      messageId: "m-1",
    };
    getDb().exec(
      "CREATE TRIGGER refuse_trace BEFORE INSERT ON session_events BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
    );
    try {
      // The best-effort writer swallows the failure (a trace never breaks what it describes).
      expect(() => recordRuntimeTraceEvent(input)).not.toThrow();
      // The one an acceptance depends on does not.
      expect(() => recordRuntimeTraceEventOrThrow(input)).toThrow();
      expect(listSessionEventsForTest(input.sessionKey)).toEqual([]);
    } finally {
      getDb().exec("DROP TRIGGER refuse_trace");
    }
    recordRuntimeTraceEventOrThrow(input);
    expect(listSessionEventsForTest(input.sessionKey)).toHaveLength(1);
  });

  it("records a DM held by the owner guard as a route rejection keyed by the candidate session", () => {
    const event = recordRouteRejectedTrace({
      sessionKey: "agent:main:main",
      sessionName: null,
      agentId: "main",
      source: { channel: "whatsapp", accountId: "main", chatId: "5511988887777@s.whatsapp.net" } as never,
      reason: "dm_owner_session_non_owner",
      payloadJson: { senderPhone: "5511988887777", sessionKey: "agent:main:main" },
    });

    expect(event.eventType).toBe("route.rejected");
    expect(event.status).toBe("rejected");
    expect(event.payloadJson).toMatchObject({ reason: "dm_owner_session_non_owner", senderPhone: "5511988887777" });
  });

  it("records a DM closed because the installation has no owner with its own reason and the NO_OWNER code", () => {
    const event = recordRouteRejectedTrace({
      sessionKey: "agent:main:main",
      sessionName: null,
      agentId: "main",
      source: { channel: "whatsapp", accountId: "main", chatId: "5511988887777@s.whatsapp.net" } as never,
      reason: "dm_no_owner_closed",
      payloadJson: { senderPhone: "5511988887777", sessionKey: "agent:main:main", code: "NO_OWNER" },
    });

    expect(event.eventType).toBe("route.rejected");
    expect(event.payloadJson).toMatchObject({ reason: "dm_no_owner_closed", code: "NO_OWNER" });
  });

  it("persists only normalized failure diagnostics in trace events and artifacts", () => {
    const cause = "provider returned 401 on POST /v1/audio; cookie=session=fixture-cookie; private-tail";
    const projectedCause = "provider returned 401 on POST /v1/audio; cookie=[redacted:cookie]";
    const failure = {
      code: "PROVIDER_DENIED",
      message: "Upload failed",
      cause,
      context: { operation: "media send", provider: "omni", status: 401 },
      body: { transcript: "PRIVATE_BODY" },
      stack: "PRIVATE_STACK",
      extra: "PRIVATE_FIELD",
    };
    const event = recordSessionEvent({
      sessionKey: "agent:main:trace-limit",
      sessionName: "trace-limit",
      eventType: "tool.error",
      eventGroup: "tool",
      payloadJson: failure,
      error: cause,
      preview: cause,
    });
    const blob = recordSessionBlob({ kind: "tool.error", contentJson: failure });
    const stored = querySessionTrace({ session: "trace-limit", limit: 10 }).events.find((item) => item.id === event.id);
    expect(stored?.payloadJson).toEqual({
      code: "PROVIDER_DENIED",
      message: "Upload failed",
      cause: projectedCause,
      context: failure.context,
    });
    expect(stored?.error).toBe(projectedCause);
    expect(stored?.preview).toBe(projectedCause);
    expect(getSessionTraceBlob(blob.sha256)?.contentJson).toEqual(stored?.payloadJson);
    for (const secret of ["fixture-cookie", "private-tail", "PRIVATE_BODY", "PRIVATE_STACK", "PRIVATE_FIELD"])
      expect(JSON.stringify({ stored, blob })).not.toContain(secret);
  });

  it("keeps typed failure lifecycle controls and uses the event's original cause", () => {
    const controls = {
      reason: "no_agent",
      stage: "dispatch",
      agentId: "main",
      userFacing: true,
      abort_reason: "runtime_credential_rate_limited",
      autoRecovered: false,
      recoverable: true,
      suppressedRecoverable: false,
      credentialRetry: true,
      credentialFailureKind: "rate_limited",
      recoveryKind: "provider_session_missing",
      resumeStashedMessages: true,
      userResponseSuppressed: false,
      is_error: true,
      restartAttempts: 2,
      stashedQueueSize: 0,
      previousModel: "openai/gpt-5.5",
      nextModel: "openai/gpt-4.1",
      strategy: "direct-set",
      fallback: "restart-next-turn",
    };
    const event = recordSessionEvent({
      sessionKey: "agent:main:trace-limit",
      eventType: "dispatch.intake_failed",
      eventGroup: "dispatch",
      error: "Runtime prompt intake failed (no_agent)",
      payloadJson: { ...controls, arbitrary: "PRIVATE_FIELD", body: "PRIVATE_BODY", stack: "PRIVATE_STACK" },
    });
    expect(event.payloadJson).toEqual({
      ...controls,
      message: "Runtime prompt intake failed (no_agent)",
      cause: "Runtime prompt intake failed (no_agent)",
      context: {},
    });
    expect(JSON.stringify(event.payloadJson)).not.toContain("PRIVATE_");
  });

  it("preserves the canonical redaction marker in diagnostic artifacts", () => {
    const blob = recordSessionBlob({
      kind: "tool.error",
      contentJson: { message: "provider denied", cause: "OPENAI_API_KEY=PRIVATE_CREDENTIAL" },
    });
    expect(getSessionTraceBlob(blob.sha256)?.contentJson).toEqual({
      message: "provider denied",
      cause: "OPENAI_API_KEY=[redacted:openai_api_key]",
      context: {},
    });
  });

  it("rejects secret or malformed lifecycle controls without reading arbitrary properties", () => {
    let unknownReads = 0;
    const event = recordSessionEvent({
      sessionKey: "agent:main:trace-limit",
      eventType: "turn.failed",
      eventGroup: "turn",
      error: "provider denied",
      payloadJson: {
        reason: "no_agent?key=PRIVATE_QUERY",
        stage: "PRIVATE_STAGE",
        agentId: "sk-PRIVATE_IDENTIFIER",
        autoRecovered: "PRIVATE_BOOLEAN",
        restartAttempts: Infinity,
        stashedQueueSize: -1,
        previousModel: "model?key=PRIVATE_QUERY",
        nextModel: "sk-PRIVATE_MODEL",
        strategy: "PRIVATE_STRATEGY",
        fallback: "PRIVATE_FALLBACK",
        get recoverable() {
          throw new Error("PRIVATE_GETTER");
        },
        get arbitrary() {
          unknownReads++;
          throw new Error("PRIVATE_UNKNOWN_GETTER");
        },
      },
    });
    expect(event.payloadJson).toEqual({ message: "provider denied", cause: "provider denied", context: {} });
    expect(unknownReads).toBe(0);
  });

  it("normalizes a provider event's cause without retaining raw bodies or headers", () => {
    const event = recordSessionEvent({
      sessionKey: "agent:main:trace-limit",
      eventType: "turn.failed",
      eventGroup: "turn",
      error: "model unavailable",
      payloadJson: {
        recoverable: false,
        rawEvent: {
          message: "provider returned 401; cookie=PRIVATE_COOKIE; PRIVATE_TAIL",
          status: 401,
          body: { transcript: "PRIVATE_BODY" },
          headers: { authorization: "PRIVATE_HEADER" },
          stack: "PRIVATE_STACK",
          arbitrary: "PRIVATE_FIELD",
        },
      },
    });
    expect(event.payloadJson).toEqual({
      recoverable: false,
      message: "model unavailable",
      cause: "model unavailable\nCaused by: provider returned 401; cookie=[redacted:cookie]",
      context: { status: 401 },
    });
    expect(JSON.stringify(event.payloadJson)).not.toContain("PRIVATE_");
  });

  it("applies stream suppression before the bounded timeline limit", () => {
    recordTraceEvent("channel.message.received", "channel", 1000);
    recordTraceEvent("adapter.raw", "adapter", 1100);
    recordTraceEvent("tool.start", "tool", 1200);
    recordTraceEvent("response.emitted", "response", 1300);

    expect(querySessionTrace({ session: "trace-limit", limit: 2 }).events.map((event) => event.eventType)).toEqual([
      "tool.start",
      "response.emitted",
    ]);

    expect(
      querySessionTrace({ session: "trace-limit", only: "stream", includeStream: true }).events.map(
        (event) => event.eventType,
      ),
    ).toEqual(["adapter.raw"]);
  });

  it("shows the app hook events with --only apps (or app)", () => {
    recordTraceEvent("channel.message.received", "channel", 1000);
    recordTraceEvent("apps.prompt_hook", "apps", 1100);
    recordTraceEvent("response.emitted", "response", 1200);

    for (const only of ["apps", "app"]) {
      expect(querySessionTrace({ session: "trace-limit", only }).events.map((event) => event.eventType)).toEqual([
        "apps.prompt_hook",
      ]);
    }
  });

  it("records a gateway MCP server left out for a host name as a degraded runtime event", () => {
    const identity = {
      sessionKey: "agent:main:overlap",
      sessionName: "overlap",
      agentId: "main",
      runId: "run-1",
      turnId: "t1",
    };
    recordRuntimeMcpNameOverlap(identity, ["github", "x".repeat(80)]);
    const events = listRecentSessionEventsByType(identity.sessionKey, "runtime.mcp_name_overlap");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventGroup: "runtime",
      status: "degraded",
      payloadJson: { dropped_gateway_servers: ["github", "x".repeat(64)] },
    });
  });

  it("reads a session's newest turn started at or after a time", () => {
    const sessionKey = "agent:main:latest-turn";
    upsertSessionTurn({ turnId: "turn-old", sessionKey, status: "complete", startedAt: 1000, updatedAt: 1500 });
    upsertSessionTurn({
      turnId: "turn-new",
      sessionKey,
      status: "complete",
      startedAt: 3000,
      completedAt: 3500,
      updatedAt: 3500,
    });
    upsertSessionTurn({
      turnId: "turn-other",
      sessionKey: "agent:main:other",
      status: "running",
      startedAt: 9000,
      updatedAt: 9000,
    });

    expect(getLatestSessionTurn(sessionKey)?.turnId).toBe("turn-new");
    expect(getLatestSessionTurn(sessionKey, 3000)).toMatchObject({ turnId: "turn-new", completedAt: 3500 });
    expect(getLatestSessionTurn(sessionKey, 3001)).toBeNull();
  });

  it("lists a session's latest turns newest first, up to the limit, without other sessions' turns", () => {
    const sessionKey = "agent:main:latest-turns";
    for (const [turnId, startedAt] of [
      ["a", 1000],
      ["b", 2000],
      ["c", 3000],
    ] as const) {
      upsertSessionTurn({
        turnId,
        sessionKey,
        status: "complete",
        startedAt,
        completedAt: startedAt + 10,
        updatedAt: startedAt,
      });
    }
    upsertSessionTurn({
      turnId: "z",
      sessionKey: "agent:main:other-turns",
      status: "complete",
      startedAt: 9000,
      updatedAt: 9000,
    });

    expect(listLatestSessionTurns(sessionKey, 2).map((turn) => turn.turnId)).toEqual(["c", "b"]);
    expect(listLatestSessionTurns(sessionKey, 10).map((turn) => turn.turnId)).toEqual(["c", "b", "a"]);
    expect(listLatestSessionTurns("agent:main:none", 3)).toEqual([]);
  });

  it("lists the names a session was recorded under: its turns' and its latest turns' events", () => {
    const sessionKey = "agent:main:names-seen";
    upsertSessionTurn({
      turnId: "n1",
      sessionKey,
      sessionName: "first-name",
      status: "complete",
      startedAt: 1000,
      completedAt: 1100,
      updatedAt: 1100,
    });
    // The turn that renamed the session started under "second-name" and ended under "third-name".
    upsertSessionTurn({
      turnId: "n2",
      sessionKey,
      sessionName: "third-name",
      status: "complete",
      startedAt: 2000,
      completedAt: 2100,
      updatedAt: 2100,
    });
    recordSessionEvent({
      sessionKey,
      sessionName: "second-name",
      turnId: "n2",
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: 2000,
      payloadJson: {},
    });
    upsertSessionTurn({
      turnId: "other",
      sessionKey: "agent:main:another",
      sessionName: "someone-else",
      status: "complete",
      startedAt: 3000,
      updatedAt: 3000,
    });

    expect(listRecentSessionNames(sessionKey).sort()).toEqual(["first-name", "second-name", "third-name"]);
    // Only the turns' own names when the events of no turn are read.
    expect(listRecentSessionNames(sessionKey, { eventTurns: 0 }).sort()).toEqual(["first-name", "third-name"]);
    expect(listRecentSessionNames("agent:main:none")).toEqual([]);
  });

  it("upgrades existing turns while preserving measured usage and unknown new usage", () => {
    upsertSessionTurn({
      turnId: "legacy",
      sessionKey: "agent:main:upgrade",
      status: "complete",
      startedAt: 1000,
      updatedAt: 2000,
      inputTokens: 42,
      outputTokens: 7,
      costUsd: 0.02,
    });
    // Reproduce the previous table shape, then open it through the real migration path.
    getDb().exec("ALTER TABLE session_turns DROP COLUMN output_state");
    closeRouterDb();
    expect(getSessionTurn("legacy")).toMatchObject({
      inputTokens: 42,
      outputTokens: 7,
      costUsd: 0.02,
      outputState: null,
    });
    upsertSessionTurn({
      turnId: "new-failed",
      sessionKey: "agent:main:upgrade",
      status: "failed",
      startedAt: 3000,
      updatedAt: 4000,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      outputState: "incomplete",
    });
    closeRouterDb();
    expect(getSessionTurn("new-failed")).toMatchObject({
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      outputState: "incomplete",
    });
    expect(getSessionTurn("legacy")?.inputTokens).toBe(42);
  });

  it("lists recent events by type using newest event ids first", () => {
    recordSessionEvent({
      sessionKey: "agent:main:trace-limit",
      sessionName: "trace-limit",
      agentId: "main",
      eventType: "turn.complete",
      eventGroup: "turn",
      timestamp: 1000,
      createdAt: 1000,
      preview: "old complete",
    });
    recordSessionEvent({
      sessionKey: "agent:main:trace-limit",
      sessionName: "trace-limit",
      agentId: "main",
      eventType: "tool.start",
      eventGroup: "tool",
      timestamp: 1100,
      createdAt: 1100,
      preview: "tool event",
    });
    recordSessionEvent({
      sessionKey: "agent:main:trace-limit",
      sessionName: "trace-limit",
      agentId: "main",
      eventType: "turn.complete",
      eventGroup: "turn",
      timestamp: 1200,
      createdAt: 1200,
      preview: "newer complete",
    });

    expect(
      listRecentSessionEventsByType("agent:main:trace-limit", "turn.complete", { limit: 2 }).map(
        (event) => event.preview,
      ),
    ).toEqual(["newer complete", "old complete"]);
  });

  it("records runtime option sources in the adapter request payload", () => {
    const trace = recordAdapterRequestTrace({
      sessionKey: "agent:main:trace-limit",
      sessionName: "trace-limit",
      agentId: "main",
      runId: "run-runtime-options",
      turnId: "turn-runtime-options",
      provider: "codex",
      model: "gpt-5",
      effort: "high",
      thinking: "normal",
      modelSource: "session_override",
      effortSource: "agent_default",
      thinkingSource: "runtime_default",
      prompt: "hello",
      systemPrompt: "system",
      cwd: "/tmp/main",
      resume: false,
      fork: false,
      hasHooks: false,
      pluginNames: [],
      mcpServerNames: [],
      hasRemoteSpawn: false,
      turnProvenance: {
        origin: "cron",
        background: true,
        automationOriginated: true,
        automationId: "cron:job-1",
        reason: "prompt._cron",
      },
    });

    expect(trace).not.toBeNull();
    expect(getSessionTraceBlob(trace!.requestBlobSha256)?.contentJson).toMatchObject({
      model_source: "session_override",
      effort_source: "agent_default",
      thinking_source: "runtime_default",
      turn_provenance: { origin: "cron", background: true, automationId: "cron:job-1" },
    });
  });

  it("keeps only a digest of a single journal input, distinct from the transformed prompt", () => {
    const base = {
      sessionKey: "agent:main:journal",
      prompt: "transformed",
      systemPrompt: "instructions",
      cwd: "/tmp",
      resume: false,
      fork: false,
      hasHooks: false,
      pluginNames: [],
      mcpServerNames: [],
      hasRemoteSpawn: false,
    };
    for (const [index, journalText] of ["original", "batch", "Bearer secret123456789", "password=hidden"].entries()) {
      const trace = recordAdapterRequestTrace({
        ...base,
        turnId: "journal-" + index,
        journalText,
        queuedMessageCount: index === 1 ? 2 : 1,
      });
      const request = getSessionTraceBlob(trace!.requestBlobSha256)?.contentJson;
      expect(JSON.stringify(request)).not.toContain(journalText);
      if (!index) expect(request).toMatchObject({ journal_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
      else expect(request).not.toHaveProperty("journal_sha256");
    }
  });

  it("records who a relayed turn acts for, which its empty channel source cannot show", () => {
    const actingFor = {
      principal: "contact:c1",
      verifiedBy: "human_request" as const,
      relay: { action: "ask", fromSession: "origin-session", fromAgent: "origin-agent" },
      originContextId: "ctx_origin",
    };
    const base = {
      sessionKey: "agent:main:trace-limit",
      sessionName: "trace-limit",
      agentId: "main",
      provider: "codex",
      model: "gpt-5",
      prompt: "[System] Ask: continue",
      systemPrompt: "system",
      cwd: "/tmp/main",
      resume: false,
      fork: false,
      hasHooks: false,
      pluginNames: [],
      mcpServerNames: [],
      hasRemoteSpawn: false,
      source: null,
    };
    const relayed = recordAdapterRequestTrace({ ...base, turnId: "turn-acting-for", actingFor });
    expect(getSessionTraceBlob(relayed!.requestBlobSha256)?.contentJson).toMatchObject({ acting_for: actingFor });
    const unresolved = recordAdapterRequestTrace({ ...base, turnId: "turn-acting-for-none" });
    expect(getSessionTraceBlob(unresolved!.requestBlobSha256)?.contentJson).toMatchObject({ acting_for: null });
  });

  it("records whether the workspace instructions were loaded in the adapter request payload", () => {
    const base = {
      sessionKey: "agent:main:trace-workspace",
      sessionName: "trace-workspace",
      agentId: "main",
      provider: "claude",
      model: "haiku",
      prompt: "hello",
      systemPrompt: "system",
      cwd: "/tmp/main",
      resume: false,
      fork: false,
      hasHooks: false,
      pluginNames: [],
      mcpServerNames: [],
      hasRemoteSpawn: false,
      source: null,
    };
    const clean = recordAdapterRequestTrace({
      ...base,
      turnId: "turn-clean",
      workspaceInstructions: "skip",
      settingSources: [],
    });
    expect(getSessionTraceBlob(clean!.requestBlobSha256)?.contentJson).toMatchObject({
      workspace_instructions: "skip",
      settings_sources: [],
    });
    const normal = recordAdapterRequestTrace({ ...base, turnId: "turn-normal" });
    expect(getSessionTraceBlob(normal!.requestBlobSha256)?.contentJson).toMatchObject({
      workspace_instructions: "load",
    });
    // A thread opened as another agent (`create-thread --agent`) loads its own workspace: the trace no longer
    // carries a separate workspace agent, only load/skip and why instructions were skipped.
    const unreadable = recordAdapterRequestTrace({
      ...base,
      turnId: "turn-unreadable",
      workspaceInstructions: "skip",
      workspaceInstructionsReason: "thread request unreadable",
    });
    const unreadableJson = getSessionTraceBlob(unreadable!.requestBlobSha256)?.contentJson as Record<string, unknown>;
    expect(unreadableJson).toMatchObject({
      workspace_instructions: "skip",
      workspace_instructions_reason: "thread request unreadable",
    });
    expect(unreadableJson).not.toHaveProperty("workspace_agent_id");
    expect(getSessionTraceBlob(normal!.requestBlobSha256)?.contentJson).not.toHaveProperty("workspace_agent_id");
  });

  it("records the MCP servers declared to the runtime in the adapter request payload", () => {
    const mcpServers = [
      { name: "spec", kind: "host" as const, transport: "in-process", era: null, toolCount: null, status: "attached" },
      { name: "github", kind: "gateway" as const, transport: "http", era: "modern", toolCount: 3, status: "ok" },
    ];
    const base = {
      sessionKey: "agent:main:trace-limit",
      sessionName: "trace-limit",
      agentId: "main",
      provider: "claude",
      model: "haiku",
      prompt: "hello",
      systemPrompt: "system",
      cwd: "/tmp/main",
      resume: false,
      fork: false,
      hasHooks: true,
      pluginNames: [],
      hasRemoteSpawn: false,
    };
    const withServers = recordAdapterRequestTrace({
      ...base,
      turnId: "turn-mcp-servers",
      mcpServerNames: ["spec", "github"],
      mcpServers,
    });
    expect(getSessionTraceBlob(withServers!.requestBlobSha256)?.contentJson).toMatchObject({
      mcp_server_names: ["spec", "github"],
      mcp_servers: mcpServers,
    });
    const without = recordAdapterRequestTrace({ ...base, turnId: "turn-no-mcp", mcpServerNames: [] });
    expect(getSessionTraceBlob(without!.requestBlobSha256)?.contentJson).toMatchObject({ mcp_servers: [] });
  });

  it("records the signals rendered into the turn, and omits them when none were", () => {
    const base = {
      sessionKey: "agent:main:trace-limit",
      sessionName: "trace-limit",
      agentId: "main",
      provider: "codex",
      model: "gpt-5",
      prompt: "hello",
      systemPrompt: "system",
      cwd: "/tmp/main",
      resume: false,
      fork: false,
      hasHooks: false,
      pluginNames: [],
      mcpServerNames: [],
      hasRemoteSpawn: false,
    };
    const withSignals = recordAdapterRequestTrace({
      ...base,
      runId: "run-signals",
      turnId: "turn-signals",
      signals: {
        surfaced: ["sig_1"],
        skipped: [{ id: "sig_2", reason: "budget" }],
        budget: { used: 1, limit: 3, held: 1 },
      },
    });
    expect(getSessionTraceBlob(withSignals!.requestBlobSha256)?.contentJson).toMatchObject({
      signalsSurfaced: ["sig_1"],
      signalsSkipped: [{ id: "sig_2", reason: "budget" }],
      signalsBudget: { used: 1, limit: 3, held: 1 },
    });

    const without = recordAdapterRequestTrace({ ...base, runId: "run-no-signals", turnId: "turn-no-signals" });
    expect(getSessionTraceBlob(without!.requestBlobSha256)?.contentJson).not.toHaveProperty("signalsSurfaced");
  });

  it("records canonical and provider delivery receipt identity", () => {
    const sessionKey = "agent:main:delivery-receipt";
    const sessionName = "main-delivery-receipt";
    getOrCreateSession(sessionKey, "main", "/tmp/ravi-agent");
    updateSessionName(sessionKey, sessionName);

    recordDeliveryTrace({
      sessionName,
      timestamp: 1_713_000_000_100,
      delivery: {
        status: "delivered",
        messageId: "slack:C123:1713000000.000100",
        canonicalMessageId: "cm_123",
        platformMessageId: "1713000000.000100",
        providerMessageId: "1713000000.000100",
        providerTimestamp: 1_713_000_000_000,
        responsePhase: "commentary",
        idempotencyKey: "runtime:main:emit-1:slack:T1:C123:thread",
        target: { channel: "slack", accountId: "T1", chatId: "C123" },
        emitId: "emit-1",
      },
    });

    expect(listSessionEventsForTest(sessionKey)[0]?.payloadJson).toMatchObject({
      deliveryMessageId: "slack:C123:1713000000.000100",
      canonicalMessageId: "cm_123",
      platformMessageId: "1713000000.000100",
      providerMessageId: "1713000000.000100",
      providerTimestamp: 1_713_000_000_000,
      responsePhase: "commentary",
      idempotencyKey: "runtime:main:emit-1:slack:T1:C123:thread",
    });
  });

  it("resolves response trace canonical chat from session subscription default chat", () => {
    const sessionKey = "agent:main:subscription-target";
    const sessionName = "main-subscription-target";
    getOrCreateSession(sessionKey, "main", "/tmp/ravi-agent");
    updateSessionName(sessionKey, sessionName);
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "11111111-1111-1111-1111-111111111111",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
    });
    attachChatToSession({
      sessionKey,
      chatId: chat.id,
      attachedByType: "system",
      attachedReason: "test_subscription_trace_fallback",
      setOutputTarget: true,
    });

    recordResponseEmittedTrace({
      sessionName,
      response: {
        response: "hi",
        target: {
          channel: "whatsapp-baileys",
          accountId: "main",
          chatId: "5511999999999@s.whatsapp.net",
        },
        _emitId: "emit-subscription",
      },
      timestamp: 30,
    });

    const event = listSessionEventsForTest(sessionKey)[0];
    expect(event).toMatchObject({
      eventType: "response.emitted",
      sourceChatId: "5511999999999@s.whatsapp.net",
      canonicalChatId: chat.id,
      actorType: "agent",
      actorAgentId: "main",
    });
  });
});

describe("session turn usage and output state", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-session-turn-usage-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("keeps explicit terminal silence distinct from missing terminal after database reopen", () => {
    const sessionKey = "agent:main:silence";
    for (const turnId of ["silent", "unterminated"]) {
      upsertSessionTurn({ turnId, sessionKey, status: "running", startedAt: 1000, updatedAt: 1000 });
    }
    recordTerminalTurnTrace({
      sessionKey,
      turnId: "silent",
      status: "complete",
      eventType: "turn.complete",
      outputState: "silent",
      completedAt: 2000,
    });
    closeRouterDb();
    expect(getSessionTurn("silent")).toMatchObject({
      status: "complete",
      outputState: "silent",
      completedAt: 2000,
    });
    expect(getSessionTurn("unterminated")).toMatchObject({
      status: "running",
      outputState: null,
      completedAt: null,
    });
    expect(querySessionTrace({ session: sessionKey }).turns.find((turn) => turn.turnId === "silent")?.outputState).toBe(
      "silent",
    );
  });

  it("keeps unreported usage as NULL, never 0, and round-trips the output state", () => {
    const sessionKey = "agent:main:usage-null";
    upsertSessionTurn({ turnId: "turn-null", sessionKey, status: "running", startedAt: 1000, updatedAt: 1000 });
    upsertSessionTurn({
      turnId: "turn-null",
      sessionKey,
      status: "failed",
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      outputState: "incomplete",
      completedAt: 2000,
      updatedAt: 2000,
    });
    const turn = getSessionTurn("turn-null");
    expect(turn?.inputTokens).toBeNull();
    expect(turn?.outputTokens).toBeNull();
    expect(turn?.cacheReadTokens).toBeNull();
    expect(turn?.costUsd).toBeNull();
    expect(turn?.outputState).toBe("incomplete");

    upsertSessionTurn({ turnId: "turn-null", sessionKey, status: "failed", inputTokens: 12, updatedAt: 3000 });
    expect(getSessionTurn("turn-null")?.inputTokens).toBe(12);
    expect(getSessionTurn("turn-null")?.outputState).toBe("incomplete");
  });
});

describe("runtime capability summary", () => {
  it("reports host-disabled runtime controls apart from the supported ones", () => {
    const summary = summarizeRuntimeCapabilities({
      runtimeControl: {
        supported: true,
        operations: ["thread.read", "turn.steer", "turn.follow_up", "turn.interrupt"],
      },
    } as unknown as Parameters<typeof summarizeRuntimeCapabilities>[0]);

    expect(summary.runtimeControl).toEqual({
      supported: true,
      operations: ["thread.read", "turn.interrupt"],
      disabledOperations: ["turn.steer", "turn.follow_up"],
    });
  });
});

describe("trace export upload that stopped waiting", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-trace-export-timeout-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function queueBatch(key: string) {
    return enqueueSyncEvent({
      domain: "runtime_trace",
      eventType: "runtime.trace.export",
      entityType: "trace_batch",
      entityId: key,
      idempotencyKey: key,
      payload: { eventId: key, events: [{ n: 1 }] },
    })!;
  }

  function bridgeFailingWith(error: unknown) {
    return {
      isLinked: () => true,
      uploadRuntimeTraceEvents: async () => {
        throw error;
      },
    } as never;
  }

  it("keeps the batch failed, with its id, when the upload was declared repeatable", async () => {
    const row = queueBatch("batch-repeatable");
    const timeout = new ConsoleRequestInterruptedError("timeout", { method: "POST", timeoutMs: 100, repeatable: true });

    const result = await pushTraceExportBatch({ bridge: bridgeFailingWith(timeout), limit: 1 });

    expect(result).toMatchObject({ status: "failed", attempted: 1, failed: 1 });
    expect(inspectSyncRecord(row.id)?.record.status).toBe("failed");
  });

  it("sends the batch to the dead letters when the interrupted request was not repeatable", async () => {
    const row = queueBatch("batch-plain");
    const timeout = new ConsoleRequestInterruptedError("timeout", { method: "POST", timeoutMs: 100 });

    await pushTraceExportBatch({ bridge: bridgeFailingWith(timeout), limit: 1 });

    expect(inspectSyncRecord(row.id)?.record.status).toBe("dead");
  });
});
