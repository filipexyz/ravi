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
import {
  buildHeldTurnHistoryRecovery,
  heldTurnCurrentInputs,
  buildRuntimeStartRequest,
  resolveRuntimePromptSource,
} from "./runtime-request-builder.js";
import type { RuntimeCapabilities, RuntimeSessionHandle } from "./types.js";

const AGENT_ID = "held-history-agent";
const PROVIDER_ID = "trace-provider";
const MODEL = "trace-model";
const STORED_THREAD = "stored-provider-thread";
/**
 * A stored session the builder can really resume: a provider session id and a skill snapshot inside the agent's
 * allowlist (every agent's allowlist carries the baseline skills). Without the snapshot the builder treats the stored
 * session as not resumable and sends history on its own, so a test would pass without the fix.
 */
const RESUMABLE_SESSION_PARAMS = {
  skillVisibility: {
    skills: [{ id: "ravi-system-sessions", provider: PROVIDER_ID, state: "loaded", confidence: "observed" }],
  },
};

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

/** A turn of the agent itself (no contact behind it): it is never held. */
function agentPrompt(text: string): RuntimeLaunchPrompt {
  return { prompt: text };
}

/**
 * Starts the session the way the host does, with the stored session resumable, and returns the text of the launch
 * turn and, when `later` is given, of one more turn delivered to the same live session after the first one settles.
 */
async function launchTurn(input: {
  sessionKey: string;
  sessionName: string;
  first: RuntimeLaunchPrompt;
  resumesHeldTurns: boolean | undefined;
  later?: { prompt: RuntimeLaunchPrompt; before?: () => void };
}): Promise<{ text: string; laterText?: string; resume: string | undefined }> {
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
    storedProviderSessionId: STORED_THREAD,
    storedRuntimeSessionParams: RESUMABLE_SESSION_PARAMS,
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
  const first = await runtimeRequest.prompt.next();
  if (first.done) throw new Error("expected a first turn");
  let laterText: string | undefined;
  if (input.later) {
    input.later.before?.();
    streaming.pendingMessages.push(createQueuedRuntimeUserMessage(input.later.prompt));
    streaming.onTurnComplete?.();
    const later = await runtimeRequest.prompt.next();
    if (later.done) throw new Error("expected a later turn");
    laterText = String(later.value.message.content);
  }
  streaming.done = true;
  streaming.onTurnComplete?.();
  await runtimeRequest.prompt.return(undefined);
  return { text: String(first.value.message.content), laterText, resume: runtimeRequest.resume };
}

describe("a held contact turn on a provider that does not resume held turns", () => {
  it("gets the session's own history on the launch turn", async () => {
    const chat = groupChat("120363400000000201@g.us");
    const stranger = createContact({ phone: "5511900000201", name: "Stranger" });
    const sessionKey = `agent:${AGENT_ID}:chat:${chat.id}:held-history`;
    const sessionName = `held-history-${chat.id}`;
    getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "preciso do relatório de vendas");
    saveMessage(sessionName, "assistant", "Claro. De qual período?");

    const { text: first, resume } = await launchTurn({
      sessionKey,
      sessionName,
      first: contactPrompt(stranger.id, chat, "do mês passado"),
      resumesHeldTurns: false,
    });

    // The stored thread is still handed to the provider: only the held turn's own input gains the history.
    expect(resume).toBe(STORED_THREAD);
    expect(first).toContain("preciso do relatório de vendas");
    expect(first).toContain("De qual período?");
    expect(first).toContain("do mês passado");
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

    const { text: first, resume } = await launchTurn({
      sessionKey,
      sessionName,
      first: contactPrompt(stranger.id, chat, "continua"),
      resumesHeldTurns: false,
    });

    expect(resume).toBe(STORED_THREAD);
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

    const { text: first, resume } = await launchTurn({
      sessionKey,
      sessionName,
      first: contactPrompt(stranger.id, chat, "resposta"),
      resumesHeldTurns: undefined,
    });

    expect(resume).toBe(STORED_THREAD);
    expect(first).not.toContain("pergunta antiga");
  });
});

describe("turns of one live session on a provider that does not resume held turns", () => {
  it("resumes the agent's own (not held) launch turn with no injected history", async () => {
    const chat = groupChat("120363400000000206@g.us");
    const sessionKey = `agent:${AGENT_ID}:chat:${chat.id}:held-history-own`;
    const sessionName = `held-history-own-${chat.id}`;
    getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "pergunta antiga do dono");
    saveMessage(sessionName, "assistant", "resposta antiga do agente");

    const { text, resume } = await launchTurn({
      sessionKey,
      sessionName,
      first: agentPrompt("rodar o relatório"),
      resumesHeldTurns: false,
    });

    expect(resume).toBe(STORED_THREAD);
    expect(text).toContain("rodar o relatório");
    expect(text).not.toContain("pergunta antiga do dono");
    expect(text).not.toContain("resposta antiga do agente");
  });

  it("sends the history to a held turn that arrives after the launch, without its own input", async () => {
    const chat = groupChat("120363400000000207@g.us");
    const stranger = createContact({ phone: "5511900000207", name: "Stranger" });
    const sessionKey = `agent:${AGENT_ID}:chat:${chat.id}:held-history-later`;
    const sessionName = `held-history-later-${chat.id}`;
    getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "preciso do relatório de vendas");

    const { text, laterText } = await launchTurn({
      sessionKey,
      sessionName,
      first: agentPrompt("rodar o relatório"),
      resumesHeldTurns: false,
      later: {
        prompt: contactPrompt(stranger.id, chat, "novembro de 2026"),
        before: () => {
          saveMessage(sessionName, "assistant", "Qual mês você quer no relatório?");
          saveMessage(sessionName, "user", "novembro de 2026");
        },
      },
    });

    expect(text).not.toContain("preciso do relatório de vendas");
    expect(laterText).toContain("preciso do relatório de vendas");
    expect(laterText).toContain("Qual mês você quer no relatório?");
    expect(laterText?.split("novembro de 2026").length).toBe(2);
  });

  it("adds no history to a later turn that is not held", async () => {
    const chat = groupChat("120363400000000208@g.us");
    const stranger = createContact({ phone: "5511900000208", name: "Stranger" });
    const sessionKey = `agent:${AGENT_ID}:chat:${chat.id}:held-history-later-own`;
    const sessionName = `held-history-later-own-${chat.id}`;
    getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "preciso do relatório de vendas");

    const { text, laterText } = await launchTurn({
      sessionKey,
      sessionName,
      first: contactPrompt(stranger.id, chat, "do mês passado"),
      resumesHeldTurns: false,
      later: {
        prompt: agentPrompt("rodar o relatório"),
        before: () => saveMessage(sessionName, "assistant", "Qual mês você quer no relatório?"),
      },
    });

    expect(text).toContain("preciso do relatório de vendas");
    expect(laterText).toContain("rodar o relatório");
    expect(laterText).not.toContain("preciso do relatório de vendas");
    expect(laterText).not.toContain("Qual mês você quer no relatório?");
  });

  it("adds no history to a later held turn when the provider resumes held turns (control)", async () => {
    const chat = groupChat("120363400000000209@g.us");
    const stranger = createContact({ phone: "5511900000209", name: "Stranger" });
    const sessionKey = `agent:${AGENT_ID}:chat:${chat.id}:held-history-later-control`;
    const sessionName = `held-history-later-control-${chat.id}`;
    getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "preciso do relatório de vendas");

    const { laterText } = await launchTurn({
      sessionKey,
      sessionName,
      first: agentPrompt("rodar o relatório"),
      resumesHeldTurns: undefined,
      later: { prompt: contactPrompt(stranger.id, chat, "novembro de 2026") },
    });

    expect(laterText).toContain("novembro de 2026");
    expect(laterText).not.toContain("preciso do relatório de vendas");
  });
});

describe("a later held turn in the same live session", () => {
  const base = { heldTurn: true, statelessObservation: false, historyResetAfterId: undefined };

  it("gets the session's history again, without its own input", () => {
    const sessionName = "held-later-turn";
    getOrCreateSession(`agent:${AGENT_ID}:held-later-turn`, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "preciso do relatório de vendas");
    saveMessage(sessionName, "assistant", "Qual mês você quer no relatório?");
    saveMessage(sessionName, "user", "novembro de 2026");

    const prompt = buildHeldTurnHistoryRecovery({
      ...base,
      resumesHeldTurns: false,
      sessionName,
      currentInputs: ["novembro de 2026"],
    });

    expect(prompt).toContain("Qual mês você quer no relatório?");
    expect(prompt).toContain("preciso do relatório de vendas");
    expect(prompt).not.toContain("novembro de 2026");
  });

  it("adds nothing for a provider that resumes held turns, a turn that is not held, or a stateless observer", () => {
    const sessionName = "held-later-turn-control";
    getOrCreateSession(`agent:${AGENT_ID}:held-later-turn-control`, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "pergunta antiga");
    const common = { sessionName, historyResetAfterId: undefined, currentInputs: ["nova"] };

    expect(
      buildHeldTurnHistoryRecovery({
        ...common,
        resumesHeldTurns: undefined,
        heldTurn: true,
        statelessObservation: false,
      }),
    ).toBeUndefined();
    expect(
      buildHeldTurnHistoryRecovery({
        ...common,
        resumesHeldTurns: false,
        heldTurn: false,
        statelessObservation: false,
      }),
    ).toBeUndefined();
    expect(
      buildHeldTurnHistoryRecovery({ ...common, resumesHeldTurns: false, heldTurn: true, statelessObservation: true }),
    ).toBeUndefined();
  });

  it("drops the turn's own input even when its delivered text carries a preamble", () => {
    const chat = groupChat("120363400000000205@g.us");
    const stranger = createContact({ phone: "5511900000205", name: "Stranger" });
    const sessionName = "held-later-turn-preamble";
    getOrCreateSession(`agent:${AGENT_ID}:held-later-turn-preamble`, AGENT_ID, stateDir!, { name: sessionName });
    saveMessage(sessionName, "user", "preciso do relatório de vendas");
    saveMessage(sessionName, "assistant", "Qual mês você quer no relatório?");
    saveMessage(sessionName, "user", "novembro de 2026");
    const delivery = createQueuedRuntimeUserMessage(contactPrompt(stranger.id, chat, "novembro de 2026"));
    // The delivered content differs from the persisted text, as with a Knowledge preamble.
    delivery.message.content = `[knowledge preamble]\nnovembro de 2026`;

    const prompt = buildHeldTurnHistoryRecovery({
      ...base,
      resumesHeldTurns: false,
      sessionName,
      currentInputs: heldTurnCurrentInputs([delivery]),
    });

    expect(prompt).toContain("Qual mês você quer no relatório?");
    expect(prompt).not.toContain("novembro de 2026");
  });

  it("never reads another session's history", () => {
    const sessionName = "held-later-turn-a";
    const otherName = "held-later-turn-b";
    getOrCreateSession(`agent:${AGENT_ID}:held-later-turn-a`, AGENT_ID, stateDir!, { name: sessionName });
    getOrCreateSession(`agent:${AGENT_ID}:held-later-turn-b`, AGENT_ID, stateDir!, { name: otherName });
    saveMessage(sessionName, "user", "minha pergunta");
    saveMessage(otherName, "user", "segredo de outra conversa");

    const prompt = buildHeldTurnHistoryRecovery({
      ...base,
      resumesHeldTurns: false,
      sessionName,
      currentInputs: ["continua"],
    });

    expect(prompt).toContain("minha pergunta");
    expect(prompt).not.toContain("segredo de outra conversa");
  });
});
