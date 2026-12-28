/**
 * A held turn (a contact's turn, below the agent) on a provider that never resumes the session's conversation for it:
 * Codex opens a fresh, confined thread for every such turn, so the host must send the session's durable history.
 * Before this, the request builder assumed the stored session would be resumed and sent no history, and every
 * contact turn on Codex started with no memory of the conversation.
 */
import "../permissions/source/owner-check.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createContact } from "../contacts.js";
import { saveMessage } from "../db.js";
import { type AgentConfig } from "../router/index.js";
import { dbCreateAgent, dbUpdateAgent, dbUpsertChat, type ChatRecord } from "../router/router-db.js";
import { getOrCreateSession, resolveSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { buildRuntimeStartRequest, resolveRuntimePromptSource } from "./runtime-request-builder.js";
import type { RuntimeCapabilities, RuntimeSessionHandle } from "./types.js";

const AGENT_ID = "held-history-agent";
const PROVIDER_ID = "trace-provider";
const MODEL = "trace-model";

function capabilities(resumesHeldTurns: boolean | undefined): RuntimeCapabilities {
  return {
    runtimeControl: { supported: false, operations: [] },
    dynamicTools: { mode: "none" },
    execution: { mode: "sdk" },
    sessionState: { mode: "provider-session-id" },
    usage: { semantics: "terminal-event" },
    tools: { permissionMode: "ravi-host", accessRequirement: "tool_and_executable", supportsParallelCalls: false },
    systemPrompt: { mode: "append" },
    terminalEvents: { guarantee: "adapter" },
    skillVisibility: { availability: "none", loadedState: "none" },
    ...(resumesHeldTurns === undefined ? {} : { resumesHeldTurns }),
    supportsSessionResume: true,
    supportsSessionFork: true,
    supportsPartialText: true,
    supportsToolHooks: true,
    supportsHostSessionHooks: false,
    supportsPlugins: false,
    supportsMcpServers: false,
    supportsRemoteSpawn: false,
  };
}

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-runtime-request-held-history-");
  dbCreateAgent({ id: AGENT_ID, cwd: stateDir });
  // The agent may run anything: only the contact's turn is held below it.
  dbUpdateAgent(AGENT_ID, {
    defaults: { runtimePermissions: { capabilities: ["admin:system:*", "execute:executable:*"] } },
  });
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function emptyRuntimeSession(): RuntimeSessionHandle {
  return { provider: PROVIDER_ID, events: (async function* () {})(), interrupt: async () => {} };
}

function groupChat(platformChatId: string): ChatRecord {
  return dbUpsertChat({ channel: "whatsapp", instanceId: "main", platformChatId, chatType: "group", title: "g" });
}

function contactPrompt(contactId: string, chat: ChatRecord, text: string): RuntimeLaunchPrompt {
  const source = {
    channel: chat.channel,
    accountId: chat.instanceId,
    instanceId: chat.instanceId,
    chatId: chat.platformChatId,
    canonicalChatId: chat.id,
    actorType: "contact" as const,
    contactId,
  };
  return {
    prompt: text,
    source,
    context: {
      channelId: chat.channel,
      channelName: chat.channel,
      accountId: chat.instanceId,
      instanceId: chat.instanceId,
      chatId: chat.platformChatId,
      canonicalChatId: chat.id,
      messageId: `msg_${contactId}_${text.length}`,
      senderId: contactId,
      senderName: contactId,
      isGroup: true,
      groupName: chat.title,
      timestamp: 1000,
      actorType: "contact",
      contactId,
    },
  };
}

/**
 * Starts the session the way the host does, with the stored session resumable, and returns the text of the first two
 * turns handed to the provider. The second turn arrives after the first one is handed over, as in a live session.
 */
async function turnInputs(input: {
  sessionKey: string;
  sessionName: string;
  first: RuntimeLaunchPrompt;
  second?: RuntimeLaunchPrompt;
  resumesHeldTurns: boolean | undefined;
}): Promise<string[]> {
  const session = resolveSession(input.sessionKey);
  if (!session) throw new Error("expected the session to exist");
  const resolvedSource = resolveRuntimePromptSource(input.first, session);
  const streaming: RuntimeHostStreamingSession = {
    sessionKey: input.sessionKey,
    agentId: AGENT_ID,
    queryHandle: emptyRuntimeSession(),
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [createQueuedRuntimeUserMessage(input.first)],
    currentSource: resolvedSource,
    currentModel: MODEL,
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: false,
    compacting: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    traceRunId: "run-held-history",
  };
  const caps = capabilities(input.resumesHeldTurns);
  let attempt = 0;
  const agent: AgentConfig = { id: AGENT_ID, cwd: stateDir!, provider: PROVIDER_ID, settingSources: ["project"] };
  const { runtimeRequest } = await buildRuntimeStartRequest({
    runId: "run-held-history",
    sessionName: input.sessionName,
    prompt: input.first,
    session,
    agent,
    runtimeProviderId: PROVIDER_ID,
    runtimeProvider: { id: PROVIDER_ID, getCapabilities: () => caps, startSession: () => emptyRuntimeSession() },
    runtimeCapabilities: caps,
    sessionCwd: stateDir!,
    dbSessionKey: input.sessionKey,
    model: MODEL,
    runtimeResolution: {
      options: { model: MODEL },
      sources: { model: "agent_default", effort: null, thinking: null },
      hasTaskRuntimeContext: false,
    },
    storedRuntimeSessionParams: undefined,
    // The stored session is resumable: before the fix this alone left the held turn with no history.
    canResumeStoredSession: true,
    resolvedSource,
    streamingSession: streaming,
    stashedMessages: new Map(),
    defaultRuntimeProviderId: "claude",
    crashRecovery: {
      startTurnAttempt: () => ({ attemptId: `attempt-held-history-${++attempt}` }),
      markTurnAttemptSafety: () => undefined,
      terminalizeTurnAttempt: () => undefined,
    } as unknown as RuntimeCrashRecoveryCoordinator,
  });
  const inputs: string[] = [];
  const first = await runtimeRequest.prompt.next();
  if (first.done) throw new Error("expected a first turn");
  inputs.push(String(first.value.message.content));
  if (input.second) {
    // The first turn ended and was saved; the contact answers in a second turn of the same live session.
    saveMessage(input.sessionName, "user", input.first.prompt);
    saveMessage(input.sessionName, "assistant", "Qual mês você quer no relatório?");
    streaming.turnActive = false;
    streaming.pendingMessages.push(createQueuedRuntimeUserMessage(input.second));
    const second = await runtimeRequest.prompt.next();
    if (second.done) throw new Error("expected a second turn");
    inputs.push(String(second.value.message.content));
  }
  streaming.done = true;
  await runtimeRequest.prompt.return(undefined);
  return inputs;
}

describe("a held contact turn on a provider that does not resume held turns", () => {
  it("gets the session's own history on the first turn and on a later turn", async () => {
    const chat = groupChat("120363400000000201@g.us");
    const stranger = createContact({ phone: "5511900000201", name: "Stranger" });
    const sessionKey = `agent:${AGENT_ID}:chat:${chat.id}:held-history`;
    const sessionName = `held-history-${chat.id}`;
    getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "preciso do relatório de vendas");
    saveMessage(sessionName, "assistant", "Claro. De qual período?");

    const [first, second] = await turnInputs({
      sessionKey,
      sessionName,
      first: contactPrompt(stranger.id, chat, "do mês passado"),
      second: contactPrompt(stranger.id, chat, "novembro de 2026"),
      resumesHeldTurns: false,
    });

    expect(first).toContain("preciso do relatório de vendas");
    expect(first).toContain("De qual período?");
    expect(second).toContain("Qual mês você quer no relatório?");
    expect(second).toContain("novembro de 2026");
  });

  it("never reads another session's history", async () => {
    const chat = groupChat("120363400000000202@g.us");
    const stranger = createContact({ phone: "5511900000202", name: "Stranger" });
    const other = createContact({ phone: "5511900000203", name: "Other" });
    const sessionKey = `agent:${AGENT_ID}:chat:${chat.id}:held-history-a`;
    const sessionName = `held-history-a-${chat.id}`;
    const otherKey = `agent:${AGENT_ID}:chat:${chat.id}:held-history-b`;
    const otherName = `held-history-b-${chat.id}`;
    getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionName });
    getOrCreateSession(otherKey, AGENT_ID, stateDir!, { name: otherName });
    saveMessage(sessionName, "user", "minha pergunta");
    saveMessage(otherName, "user", "segredo de outra conversa");
    void other;

    const [first] = await turnInputs({
      sessionKey,
      sessionName,
      first: contactPrompt(stranger.id, chat, "continua"),
      resumesHeldTurns: false,
    });

    expect(first).toContain("minha pergunta");
    expect(first).not.toContain("segredo de outra conversa");
  });

  it("sends no history when the provider resumes held turns (control)", async () => {
    const chat = groupChat("120363400000000204@g.us");
    const stranger = createContact({ phone: "5511900000204", name: "Stranger" });
    const sessionKey = `agent:${AGENT_ID}:chat:${chat.id}:held-history-control`;
    const sessionName = `held-history-control-${chat.id}`;
    getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "pergunta antiga");

    const [first, second] = await turnInputs({
      sessionKey,
      sessionName,
      first: contactPrompt(stranger.id, chat, "resposta"),
      second: contactPrompt(stranger.id, chat, "outra resposta"),
      resumesHeldTurns: undefined,
    });

    expect(first).not.toContain("pergunta antiga");
    expect(second).not.toContain("pergunta antiga");
  });
});
