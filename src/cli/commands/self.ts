/**
 * Self Commands - read-only orientation for the current agent/session context.
 */

import { resolveSessionWorkspaceInstructions } from "../../runtime/workspace-instructions-mode.js";
import { resolveAgentSkills } from "../../runtime/allowed-skills.js";
import "reflect-metadata";
import { Command, CommandAccess, Group, Option } from "../decorators.js";
import { fail, getContext } from "../context.js";
import { pickFields } from "../agent-contract.js";
import {
  declareCommandReturns,
  selfContextReturnSchema,
  selfExplainReturnSchema,
  selfSectionOnlyReturnSchema,
  selfWhoamiReturnSchema,
} from "./operational-return-schemas.js";
import { RAVI_CONTEXT_KEY_ENV, resolveRuntimeContextOrThrow } from "../../runtime/context-registry.js";
import { resolveSession } from "../../router/sessions.js";
import { readCloudCredentials } from "../../cloud-auth/storage.js";
import { type KnowledgeExposureReport, inspectKnowledgeExposure } from "../../knowledge/safety/exposure.js";
import { type KnowledgeTurnVerdict, classifyKnowledgeTurn } from "../../knowledge/safety/turn.js";
import { knowledgeSettings } from "../../knowledge/settings.js";
import type { RouteConfig, SessionEntry } from "../../router/types.js";
import {
  dbGetChat,
  dbGetSessionOutputAttachment,
  dbListChatParticipants,
  dbListMessageMetaByChatId,
  dbListRoutesBySessionName,
  dbListSessionChatSubscriptions,
  type ChatParticipantRecord,
  type ChatRecord,
  type ContextCapability,
  type ContextRecord,
  type MessageMetadata,
  type SessionChatSubscriptionRecord,
} from "../../router/router-db.js";

type SectionStatus = "ok" | "partial" | "missing" | "unavailable";
type SelfDepth = "summary" | "normal" | "full";

interface SelfSection<T> {
  status: SectionStatus;
  reason?: string;
  data?: T;
}

interface SelfContextSummary {
  contextId: string;
  kind: string;
  agentId: string | null;
  sessionKey: string | null;
  sessionName: string | null;
  source: ContextRecord["source"] | null;
  metadata: Record<string, unknown> | null;
  capabilitiesCount: number;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

interface SelfActorSummary {
  actorType: string | null;
  contactId: string | null;
  agentId: string | null;
  platformIdentityId: string | null;
  canonicalChatId: string | null;
  rawSenderId: string | null;
  normalizedSenderId: string | null;
  senderId: string | null;
  senderPhone: string | null;
  sourceMessageId: string | null;
  identityConfidence: number | null;
  source: "context_metadata" | "environment" | "recent_message";
}

interface SelfSessionSummary {
  sessionKey: string;
  name: string | null;
  agentId: string;
  agentCwd: string;
  /**
   * Where this session's workspace instructions come from: `load` (the instruction files of `agentCwd`, the
   * directory of the agent the session runs as; a `create-thread --agent` child runs as that agent) or `skip`
   * (`--clean-context`), with the reason when nobody asked for it.
   */
  workspaceInstructions: {
    mode: "load" | "skip";
    cwd: string;
    reason: string | null;
  };
  /** The skills visible to this session's agent: `all` when it has no allowlist, otherwise the allowlist. */
  skills: { mode: "all" | "allowlist"; names: string[] };
  runtimeProvider: string | null;
  runtimeSessionDisplayId: string | null;
  modelOverride: string | null;
  effortOverride: string | null;
  thinkingLevel: string | null;
  channel: string | null;
  accountId: string | null;
  chatType: string | null;
  displayName: string | null;
  subject: string | null;
  lastTarget: {
    channel: string | null;
    accountId: string | null;
    chatId: string | null;
    threadId: string | null;
  };
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    contextTokens: number | null;
    compactionCount: number | null;
  };
  updatedAt: number;
  createdAt: number;
  ephemeral: boolean;
  expiresAt: number | null;
}

interface SelfChatSummary {
  binding: {
    sessionKey: string;
    chatId: string;
    routeId: number | null;
    bindingReason: string | null;
    updatedAt: number;
  } | null;
  chat: {
    id: string;
    channel: string;
    instanceId: string;
    platformChatId: string;
    normalizedChatId: string;
    chatType: string;
    title: string | null;
    firstSeenAt: number;
    lastSeenAt: number;
    updatedAt: number;
  } | null;
  sourceFallback: ContextRecord["source"] | null;
  participants?: Array<{
    id: string;
    participantType: string;
    contactId: string | null;
    agentId: string | null;
    platformIdentityId: string | null;
    rawPlatformUserId: string | null;
    role: string;
    status: string;
    source: string;
    lastSeenAt: number;
  }>;
}

interface SelfRouteSummary {
  boundRoute: SerializedRoute | null;
  sessionRoutes: SerializedRoute[];
}

interface SerializedRoute {
  id: number;
  pattern: string;
  accountId: string;
  agent: string;
  dmScope: string | null;
  session: string | null;
  priority: number;
  policy: string | null;
  channel: string | null;
}

interface SelfRecentSummary {
  limit: number;
  sourceChatId: string | null;
  messages: Array<{
    messageId: string;
    chatId: string;
    canonicalChatId: string | null;
    actorType: string | null;
    contactId: string | null;
    agentId: string | null;
    platformIdentityId: string | null;
    rawSenderId: string | null;
    normalizedSenderId: string | null;
    mediaType: string | null;
    hasTranscription: boolean;
    createdAt: number;
  }>;
}

interface SelfPermissionsSummary {
  capabilities: ContextCapability[];
  count: number;
  byPermission: Record<string, number>;
  byObjectType: Record<string, number>;
}

interface SelfKnowledgeSummary {
  status: "available" | "blocked" | "unavailable";
  audience: "operator" | "none";
  reason: "turn_not_operator" | "exposure_unsafe" | "not_logged_in" | null;
  /** Commands usable now; [] when blocked. */
  commands: string[];
  /** This agent is opted in to contact memory (`knowledge.contactMemory.agents`). */
  contactMemory: boolean;
  exposure: { ok: boolean; offenders: number };
  specIds: string[];
}

/** Lookups behind `ravi self knowledge`; tests replace them. */
export interface SelfKnowledgeDeps {
  exposure: () => KnowledgeExposureReport;
  classify: () => KnowledgeTurnVerdict;
  loggedIn: () => boolean;
  contactMemoryAgents: () => string[];
}

const defaultSelfKnowledgeDeps: SelfKnowledgeDeps = {
  exposure: () => inspectKnowledgeExposure(),
  classify: () => classifyKnowledgeTurn(),
  loggedIn: () => readCloudCredentials() !== null,
  contactMemoryAgents: () => knowledgeSettings().contactMemoryAgents,
};

export const selfKnowledgeDeps: SelfKnowledgeDeps = { ...defaultSelfKnowledgeDeps };

export function resetSelfKnowledgeDeps(): void {
  Object.assign(selfKnowledgeDeps, defaultSelfKnowledgeDeps);
}

const KNOWLEDGE_READ_COMMANDS = [
  "ravi knowledge search",
  "ravi knowledge read",
  "ravi knowledge why",
  "ravi knowledge sources",
  "ravi knowledge marks",
];

interface SelfExplainStep {
  step: string;
  status: SectionStatus;
  detail: string;
}

interface SelfContextPacket {
  generatedAt: number;
  depth: SelfDepth;
  limit: number;
  identity: SelfContextSummary;
  actor: SelfSection<SelfActorSummary>;
  session: SelfSection<SelfSessionSummary>;
  chat: SelfSection<SelfChatSummary>;
  route: SelfSection<SelfRouteSummary>;
  recent: SelfSection<SelfRecentSummary>;
  permissions: SelfSection<SelfPermissionsSummary>;
  knowledge: SelfSection<SelfKnowledgeSummary>;
  explain: SelfExplainStep[];
  nextReads: string[];
}

function resolveSessionChatAttachment(sessionKey: string): SessionChatSubscriptionRecord | null {
  return dbGetSessionOutputAttachment(sessionKey) ?? dbListSessionChatSubscriptions(sessionKey)[0] ?? null;
}

@Group({
  name: "self",
  description: "Read the current Ravi agent/session/chat context",
  scope: "open",
})
export class SelfCommands {
  @Command({ name: "whoami", description: "Show the current agent/session identity" })
  @CommandAccess({ kind: "read", resource: "self", action: "whoami", risk: "low" })
  whoami(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false) {
    const packet = this.buildPacket({ depth: "summary", limit: 5 });
    const payload = {
      generatedAt: packet.generatedAt,
      identity: packet.identity,
      actor: packet.actor,
      session: packet.session,
      chat: packet.chat,
      route: packet.route,
      nextReads: packet.nextReads,
    };
    this.printPayload(payload, asJson, () => this.printWhoami(packet));
    return payload;
  }

  @Command({ name: "context", description: "Show the full current self-context packet" })
  @CommandAccess({ kind: "read", resource: "self", action: "context", risk: "low" })
  context(
    @Option({ flags: "--depth <depth>", description: "Depth: summary, normal, or full" }) depth?: string,
    @Option({ flags: "--limit <limit>", description: "Maximum recent messages to inspect" }) limit?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({
      flags: "--fields <a,b,c>",
      description: "Compact mode: keep only these top-level packet sections (e.g. identity,session,actor)",
    })
    fields?: string,
  ) {
    const packet = this.buildPacket({ depth: parseDepth(depth), limit: parseLimit(limit, 10) });
    // Compact mode (Manual v2 7.9): the self packet is the largest read payload
    // of this domain, so --fields projects its top-level sections.
    const payload = fields?.trim() ? (pickFields([packet], fields)[0] ?? {}) : packet;
    this.printPayload(payload, asJson || Boolean(fields?.trim()), () => this.printContext(packet));
    return payload;
  }

  @Command({ name: "chat", description: "Show the current chat binding and participants" })
  @CommandAccess({ kind: "read", resource: "self", action: "chat", risk: "low" })
  chat(
    @Option({ flags: "--depth <depth>", description: "Depth: summary, normal, or full" }) depth?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const packet = this.buildPacket({ depth: parseDepth(depth), limit: 5 });
    const payload = packet.chat;
    this.printPayload(payload, asJson, () => this.printSection("Chat", packet.chat));
    return payload;
  }

  @Command({ name: "route", description: "Show route information that led to the current session" })
  @CommandAccess({ kind: "read", resource: "self", action: "route", risk: "low" })
  route(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false) {
    const packet = this.buildPacket({ depth: "normal", limit: 5 });
    const payload = packet.route;
    this.printPayload(payload, asJson, () => this.printSection("Route", packet.route));
    return payload;
  }

  @Command({ name: "recent", description: "Show bounded recent message metadata for the current chat" })
  @CommandAccess({ kind: "read", resource: "self", action: "recent", risk: "low" })
  recent(
    @Option({ flags: "--limit <limit>", description: "Maximum recent messages to inspect" }) limit?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const packet = this.buildPacket({ depth: "normal", limit: parseLimit(limit, 10) });
    const payload = packet.recent;
    this.printPayload(payload, asJson, () => this.printSection("Recent", packet.recent));
    return payload;
  }

  @Command({ name: "permissions", description: "Show capabilities inherited by the current context" })
  @CommandAccess({ kind: "read", resource: "self", action: "permissions", risk: "low" })
  permissions(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false) {
    const packet = this.buildPacket({ depth: "summary", limit: 5 });
    const payload = packet.permissions;
    this.printPayload(payload, asJson, () => this.printSection("Permissions", packet.permissions));
    return payload;
  }

  @Command({ name: "knowledge", description: "Show current knowledge integration status for this context" })
  @CommandAccess({ kind: "read", resource: "self", action: "knowledge", risk: "low" })
  knowledge(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false) {
    const packet = this.buildPacket({ depth: "summary", limit: 5 });
    const payload = packet.knowledge;
    this.printPayload(payload, asJson, () => this.printSection("Knowledge", packet.knowledge));
    return payload;
  }

  @Command({ name: "explain", description: "Explain how Ravi resolved the current self-context" })
  @CommandAccess({ kind: "read", resource: "self", action: "explain", risk: "low" })
  explain(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false) {
    const packet = this.buildPacket({ depth: "full", limit: 5 });
    const payload = {
      generatedAt: packet.generatedAt,
      explain: packet.explain,
      nextReads: packet.nextReads,
    };
    this.printPayload(payload, asJson, () => {
      console.log("\nSelf Resolution\n");
      for (const step of packet.explain) {
        console.log(`- ${step.step}: ${step.status} - ${step.detail}`);
      }
    });
    return payload;
  }

  private buildPacket(options: { depth: SelfDepth; limit: number }): SelfContextPacket {
    const context = this.requireResolvedContext();
    const session = this.resolveCurrentSession(context);
    const attachment = session.data ? resolveSessionChatAttachment(session.data.sessionKey) : null;
    const chatRecord = attachment ? dbGetChat(attachment.chatId) : null;
    const route = this.buildRouteSection(session.data);
    const chat = this.buildChatSection(context, attachment, chatRecord, options.depth);
    const recent = this.buildRecentSection(context, attachment, chatRecord, options.limit);
    const actor = this.buildActorSection(context, recent);
    const permissions = this.buildPermissionsSection(context);
    const knowledge = this.buildKnowledgeSection(context.agentId ?? null);
    const sessionSection: SelfSection<SelfSessionSummary> =
      session.status === "ok" && session.data
        ? { status: "ok", data: serializeSession(session.data, context.capabilities) }
        : { status: session.status, reason: session.reason };

    const packet: SelfContextPacket = {
      generatedAt: Date.now(),
      depth: options.depth,
      limit: options.limit,
      identity: serializeContext(context),
      actor,
      session: sessionSection,
      chat,
      route,
      recent,
      permissions,
      knowledge,
      explain: [],
      nextReads: [
        "ravi self context --json",
        "ravi self recent --limit 20 --json",
        "ravi context capabilities --json",
        "ravi sessions info <session>",
      ],
    };

    packet.explain = buildExplainSteps({ context, actor, session: packet.session, chat, route, recent, knowledge });
    return packet;
  }

  private requireResolvedContext(): ContextRecord {
    const inlineContext = getContext()?.context;
    if (inlineContext) return inlineContext;

    const contextKey = process.env[RAVI_CONTEXT_KEY_ENV];
    if (!contextKey) {
      fail(`Missing ${RAVI_CONTEXT_KEY_ENV}`);
    }

    try {
      return resolveRuntimeContextOrThrow(contextKey, { touch: false, readOnly: true });
    } catch (error) {
      fail(`Failed to resolve context: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private resolveCurrentSession(context: ContextRecord): SelfSection<SessionEntry> {
    const candidates = [context.sessionKey, context.sessionName].filter((value): value is string => Boolean(value));
    for (const candidate of candidates) {
      const session = resolveSession(candidate);
      if (session) return { status: "ok", data: session };
    }

    if (candidates.length === 0) {
      return { status: "missing", reason: "current context has no session key/name" };
    }
    return { status: "missing", reason: `session not found for ${candidates.join(" / ")}` };
  }

  private buildChatSection(
    context: ContextRecord,
    attachment: SessionChatSubscriptionRecord | null,
    chat: ChatRecord | null,
    depth: SelfDepth,
  ): SelfSection<SelfChatSummary> {
    if (!attachment && !context.source) {
      return { status: "missing", reason: "no canonical chat attachment or source context found" };
    }

    const data: SelfChatSummary = {
      binding: attachment
        ? {
            sessionKey: attachment.sessionKey,
            chatId: attachment.chatId,
            routeId: null,
            bindingReason: attachment.attachedReason ?? null,
            updatedAt: attachment.updatedAt,
          }
        : null,
      chat: chat ? serializeChat(chat) : null,
      sourceFallback: context.source ?? null,
    };

    if (depth === "full" && attachment) {
      data.participants = dbListChatParticipants(attachment.chatId).map(serializeChatParticipant);
    }

    if (attachment && !chat) {
      return { status: "partial", reason: `chat attachment points to missing chat ${attachment.chatId}`, data };
    }
    return {
      status: attachment ? "ok" : "partial",
      reason: attachment ? undefined : "using source fallback only",
      data,
    };
  }

  private buildActorSection(
    context: ContextRecord,
    recent: SelfSection<SelfRecentSummary>,
  ): SelfSection<SelfActorSummary> {
    const fromMetadata = actorFromMetadata(context.metadata);
    if (fromMetadata) return { status: actorStatus(fromMetadata), data: fromMetadata };

    const fromEnv = actorFromEnv();
    if (fromEnv) return { status: actorStatus(fromEnv), data: fromEnv };

    const fromRecent = actorFromRecent(recent.data?.messages);
    if (fromRecent) {
      return {
        status: "partial",
        reason: "context did not carry actor metadata; using most recent non-agent message metadata",
        data: fromRecent,
      };
    }

    return { status: "missing", reason: "no actor metadata found in context, environment, or recent messages" };
  }

  private buildRouteSection(session: SessionEntry | undefined): SelfSection<SelfRouteSummary> {
    if (!session) {
      return { status: "missing", reason: "no session or route binding available" };
    }

    const sessionRoutes = session.name ? dbListRoutesBySessionName(session.name) : [];
    const boundRoute = sessionRoutes[0] ?? null;
    return {
      status: boundRoute || sessionRoutes.length > 0 ? "ok" : "missing",
      reason: boundRoute || sessionRoutes.length > 0 ? undefined : "no route is explicitly bound to this session",
      data: {
        boundRoute: boundRoute ? serializeRoute(boundRoute) : null,
        sessionRoutes: sessionRoutes.map(serializeRoute),
      },
    };
  }

  private buildRecentSection(
    context: ContextRecord,
    attachment: SessionChatSubscriptionRecord | null,
    chat: ChatRecord | null,
    limit: number,
  ): SelfSection<SelfRecentSummary> {
    const chatId = attachment?.chatId ?? chat?.id ?? context.source?.chatId ?? null;
    if (!chatId) {
      return { status: "missing", reason: "no chat id available for recent message lookup" };
    }

    const messages = dbListMessageMetaByChatId(chatId, limit).map(serializeMessageMetadata);
    return {
      status: messages.length > 0 ? "ok" : "partial",
      reason: messages.length > 0 ? undefined : "no recent message metadata found for this chat id",
      data: {
        limit,
        sourceChatId: chatId,
        messages,
      },
    };
  }

  private buildPermissionsSection(context: ContextRecord): SelfSection<SelfPermissionsSummary> {
    return {
      status: "ok",
      data: {
        capabilities: context.capabilities,
        count: context.capabilities.length,
        byPermission: countBy(context.capabilities, (capability) => capability.permission),
        byObjectType: countBy(context.capabilities, (capability) => capability.objectType),
      },
    };
  }

  /** Mirrors the `ravi knowledge` gate (spec knowledge): exposure first, then the turn, then the login. */
  private buildKnowledgeSection(agentId: string | null): SelfSection<SelfKnowledgeSummary> {
    const deps = selfKnowledgeDeps;
    let exposure: { ok: boolean; offenders: number };
    try {
      const report = deps.exposure();
      exposure = { ok: report.ok, offenders: report.offenders.length };
    } catch {
      exposure = { ok: false, offenders: 0 };
    }
    let operatorTurn = false;
    try {
      operatorTurn = deps.classify().ok;
    } catch {
      operatorTurn = false;
    }
    let contactMemory = false;
    try {
      contactMemory = agentId !== null && deps.contactMemoryAgents().includes(agentId);
    } catch {
      contactMemory = false;
    }
    const base = { exposure, contactMemory, specIds: ["knowledge"] };

    if (!exposure.ok) {
      return {
        status: "partial",
        reason: `ravi knowledge refuses everywhere (exit 3): ${exposure.offenders} agent(s) reachable by outsiders can run tools; see ravi doctor`,
        data: { status: "blocked", audience: "none", reason: "exposure_unsafe", commands: [], ...base },
      };
    }
    if (!operatorTurn) {
      return {
        status: "partial",
        reason: "ravi knowledge refuses on this turn (exit 3): only the operator's own turns may use it",
        data: { status: "blocked", audience: "none", reason: "turn_not_operator", commands: [], ...base },
      };
    }
    let loggedIn = false;
    try {
      loggedIn = deps.loggedIn();
    } catch {
      loggedIn = false;
    }
    if (!loggedIn) {
      return {
        status: "unavailable",
        reason: "not logged in to Ravi Console; only local history is searchable (ravi knowledge search --local-only)",
        data: {
          status: "unavailable",
          audience: "operator",
          reason: "not_logged_in",
          commands: ["ravi knowledge search --local-only", "ravi knowledge read", "ravi knowledge why"],
          ...base,
        },
      };
    }
    return {
      status: "ok",
      reason: "ravi knowledge is available on this turn",
      data: {
        status: "available",
        audience: "operator",
        reason: null,
        commands: [...KNOWLEDGE_READ_COMMANDS],
        ...base,
      },
    };
  }

  private printPayload(payload: unknown, asJson: boolean, printer: () => void): void {
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    printer();
  }

  private printWhoami(packet: SelfContextPacket): void {
    console.log("\nRavi Self\n");
    console.log(`Agent: ${packet.identity.agentId ?? "-"}`);
    console.log(`Session: ${packet.identity.sessionName ?? packet.identity.sessionKey ?? "-"}`);
    console.log(`Context: ${packet.identity.contextId} (${packet.identity.kind})`);
    console.log(`Source: ${formatSource(packet.identity.source)}`);
    console.log(`Actor: ${formatActor(packet.actor)}`);
    console.log(
      `Chat: ${formatSectionRef(packet.chat, (data) => data.chat?.title ?? data.chat?.id ?? data.binding?.chatId ?? "-")}`,
    );
    console.log(
      `Route: ${formatSectionRef(packet.route, (data) => data.boundRoute?.pattern ?? data.sessionRoutes[0]?.pattern ?? "-")}`,
    );
  }

  private printContext(packet: SelfContextPacket): void {
    this.printWhoami(packet);
    this.printSection("Actor", packet.actor);
    this.printSection("Session", packet.session);
    this.printSection("Chat", packet.chat);
    this.printSection("Route", packet.route);
    this.printSection("Recent", packet.recent);
    this.printSection("Permissions", packet.permissions);
    this.printSection("Knowledge", packet.knowledge);
    console.log("\nNext Reads");
    for (const command of packet.nextReads) {
      console.log(`- ${command}`);
    }
  }

  private printSection<T>(name: string, section: SelfSection<T>): void {
    console.log(`\n${name}: ${section.status}${section.reason ? ` (${section.reason})` : ""}`);
    if (!section.data) return;
    console.log(JSON.stringify(section.data, null, 2));
  }
}

declareCommandReturns(SelfCommands, {
  chat: selfSectionOnlyReturnSchema,
  context: selfContextReturnSchema,
  explain: selfExplainReturnSchema,
  knowledge: selfSectionOnlyReturnSchema,
  permissions: selfSectionOnlyReturnSchema,
  recent: selfSectionOnlyReturnSchema,
  route: selfSectionOnlyReturnSchema,
  whoami: selfWhoamiReturnSchema,
});

function parseDepth(value: string | undefined): SelfDepth {
  if (!value) return "normal";
  if (value === "summary" || value === "normal" || value === "full") return value;
  fail(`Invalid --depth: ${value}. Expected summary, normal, or full.`);
}

function parseLimit(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    fail(`Invalid --limit: ${value}. Expected integer between 1 and 100.`);
  }
  return parsed;
}

function serializeContext(context: ContextRecord): SelfContextSummary {
  return {
    contextId: context.contextId,
    kind: context.kind,
    agentId: context.agentId ?? null,
    sessionKey: context.sessionKey ?? null,
    sessionName: context.sessionName ?? null,
    source: context.source ?? null,
    metadata: context.metadata ? redactSensitiveMetadata(context.metadata) : null,
    capabilitiesCount: context.capabilities.length,
    createdAt: context.createdAt,
    expiresAt: context.expiresAt ?? null,
    lastUsedAt: context.lastUsedAt ?? null,
    revokedAt: context.revokedAt ?? null,
  };
}

function serializeWorkspaceInstructions(session: SessionEntry): SelfSessionSummary["workspaceInstructions"] {
  const source = resolveSessionWorkspaceInstructions(session.sessionKey);
  return {
    mode: source.mode,
    cwd: session.agentCwd,
    reason: source.mode === "skip" ? (source.reason ?? null) : null,
  };
}

function serializeSkills(
  session: SessionEntry,
  capabilities: readonly ContextCapability[] | undefined,
): SelfSessionSummary["skills"] {
  const resolved = resolveAgentSkills(session.agentId, {
    capabilitiesOverride: capabilities && capabilities.length > 0 ? capabilities : undefined,
  });
  return resolved.hasConfiguration && resolved.allowlist.length > 0
    ? { mode: "allowlist", names: [...resolved.allowlist].sort() }
    : { mode: "all", names: [] };
}

function serializeSession(session: SessionEntry, capabilities?: readonly ContextCapability[]): SelfSessionSummary {
  return {
    sessionKey: session.sessionKey,
    name: session.name ?? null,
    agentId: session.agentId,
    agentCwd: session.agentCwd,
    workspaceInstructions: serializeWorkspaceInstructions(session),
    skills: serializeSkills(session, capabilities),
    runtimeProvider: session.runtimeProvider ?? null,
    runtimeSessionDisplayId: session.runtimeSessionDisplayId ?? null,
    modelOverride: session.modelOverride ?? null,
    effortOverride: session.effortOverride ?? null,
    thinkingLevel: session.thinkingLevel ?? null,
    channel: session.channel ?? null,
    accountId: session.accountId ?? null,
    chatType: session.chatType ?? null,
    displayName: session.displayName ?? null,
    subject: session.subject ?? null,
    lastTarget: {
      channel: session.lastChannel ?? null,
      accountId: session.lastAccountId ?? null,
      chatId: session.lastTo ?? null,
      threadId: session.lastThreadId ?? null,
    },
    usage: {
      inputTokens: session.inputTokens ?? null,
      outputTokens: session.outputTokens ?? null,
      totalTokens: session.totalTokens ?? null,
      contextTokens: session.contextTokens ?? null,
      compactionCount: session.compactionCount ?? null,
    },
    updatedAt: session.updatedAt,
    createdAt: session.createdAt,
    ephemeral: session.ephemeral ?? false,
    expiresAt: session.expiresAt ?? null,
  };
}

function serializeChat(chat: ChatRecord): SelfChatSummary["chat"] {
  return {
    id: chat.id,
    channel: chat.channel,
    instanceId: chat.instanceId,
    platformChatId: chat.platformChatId,
    normalizedChatId: chat.normalizedChatId,
    chatType: chat.chatType,
    title: chat.title ?? null,
    firstSeenAt: chat.firstSeenAt,
    lastSeenAt: chat.lastSeenAt,
    updatedAt: chat.updatedAt,
  };
}

function serializeChatParticipant(participant: ChatParticipantRecord) {
  return {
    id: participant.id,
    participantType: participant.participantType,
    contactId: participant.contactId ?? null,
    agentId: participant.agentId ?? null,
    platformIdentityId: participant.platformIdentityId ?? null,
    rawPlatformUserId: participant.rawPlatformUserId ?? null,
    role: participant.role,
    status: participant.status,
    source: participant.source,
    lastSeenAt: participant.lastSeenAt,
  };
}

function serializeRoute(route: RouteConfig & { id: number }): SerializedRoute {
  return {
    id: route.id,
    pattern: route.pattern,
    accountId: route.accountId,
    agent: route.agent,
    dmScope: route.dmScope ?? null,
    session: route.session ?? null,
    priority: route.priority ?? 0,
    policy: route.policy ?? null,
    channel: route.channel ?? null,
  };
}

function serializeMessageMetadata(message: MessageMetadata): SelfRecentSummary["messages"][number] {
  return {
    messageId: message.messageId,
    chatId: message.chatId,
    canonicalChatId: message.canonicalChatId ?? null,
    actorType: message.actorType ?? null,
    contactId: message.contactId ?? null,
    agentId: message.agentId ?? null,
    platformIdentityId: message.platformIdentityId ?? null,
    rawSenderId: message.rawSenderId ?? null,
    normalizedSenderId: message.normalizedSenderId ?? null,
    mediaType: message.mediaType ?? null,
    hasTranscription: Boolean(message.transcription?.trim()),
    createdAt: message.createdAt,
  };
}

function actorFromMetadata(metadata: Record<string, unknown> | undefined): SelfActorSummary | null {
  if (!metadata) return null;
  const records = [
    asRecord(metadata.actor),
    asRecord(metadata.actorMetadata),
    asRecord(metadata.currentActor),
    metadata,
  ].filter((record): record is Record<string, unknown> => Boolean(record));
  for (const record of records) {
    const actor = actorFromRecord(record, "context_metadata");
    if (actor) return actor;
  }
  return null;
}

function actorFromEnv(): SelfActorSummary | null {
  const env = process.env;
  return actorFromRecord(
    {
      actorType: env.RAVI_ACTOR_TYPE,
      contactId: env.RAVI_CONTACT_ID,
      actorAgentId: env.RAVI_ACTOR_AGENT_ID,
      platformIdentityId: env.RAVI_PLATFORM_IDENTITY_ID,
      canonicalChatId: env.RAVI_CANONICAL_CHAT_ID,
      rawSenderId: env.RAVI_RAW_SENDER_ID,
      normalizedSenderId: env.RAVI_NORMALIZED_SENDER_ID,
      senderId: env.RAVI_SENDER_ID,
      senderPhone: env.RAVI_SENDER_PHONE,
    },
    "environment",
  );
}

function actorFromRecent(messages: SelfRecentSummary["messages"] | undefined): SelfActorSummary | null {
  for (const message of messages ?? []) {
    if (message.actorType === "agent") continue;
    const actor = actorFromRecord(
      {
        actorType: message.actorType,
        contactId: message.contactId,
        actorAgentId: message.agentId,
        platformIdentityId: message.platformIdentityId,
        canonicalChatId: message.canonicalChatId,
        rawSenderId: message.rawSenderId,
        normalizedSenderId: message.normalizedSenderId,
        sourceMessageId: message.messageId,
      },
      "recent_message",
    );
    if (actor) return actor;
  }
  return null;
}

function actorFromRecord(record: Record<string, unknown>, source: SelfActorSummary["source"]): SelfActorSummary | null {
  const actorType = stringField(record, "actorType") ?? stringField(record, "type");
  const contactId = stringField(record, "contactId");
  const agentId = stringField(record, "actorAgentId") ?? stringField(record, "agentId");
  const platformIdentityId = stringField(record, "platformIdentityId");
  const canonicalChatId = stringField(record, "canonicalChatId");
  const rawSenderId = stringField(record, "rawSenderId");
  const normalizedSenderId = stringField(record, "normalizedSenderId");
  const senderId = stringField(record, "senderId");
  const senderPhone = stringField(record, "senderPhone");
  const sourceMessageId = stringField(record, "sourceMessageId") ?? stringField(record, "messageId");
  const identityConfidence = numberField(record, "identityConfidence");

  if (
    !actorType &&
    !contactId &&
    !agentId &&
    !platformIdentityId &&
    !canonicalChatId &&
    !rawSenderId &&
    !normalizedSenderId &&
    !senderId &&
    !senderPhone &&
    !sourceMessageId
  ) {
    return null;
  }

  return {
    actorType: actorType ?? null,
    contactId: contactId ?? null,
    agentId: agentId ?? null,
    platformIdentityId: platformIdentityId ?? null,
    canonicalChatId: canonicalChatId ?? null,
    rawSenderId: rawSenderId ?? null,
    normalizedSenderId: normalizedSenderId ?? null,
    senderId: senderId ?? null,
    senderPhone: senderPhone ?? null,
    sourceMessageId: sourceMessageId ?? null,
    identityConfidence,
    source,
  };
}

function actorStatus(actor: SelfActorSummary): SectionStatus {
  if (actor.contactId || actor.agentId || actor.platformIdentityId) return "ok";
  if (actor.actorType && actor.actorType !== "unknown") return "ok";
  return "partial";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function numberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function countBy<T>(items: T[], selector: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = selector(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function redactSensitiveMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (isSensitiveKey(key)) {
      result[key] = "[redacted]";
      continue;
    }
    result[key] = redactSensitiveValue(value);
  }
  return result;
}

function redactSensitiveValue(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(redactSensitiveValue);
  const input = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(input)) {
    output[key] = isSensitiveKey(key) ? "[redacted]" : redactSensitiveValue(nested);
  }
  return output;
}

function isSensitiveKey(key: string): boolean {
  return /key|token|secret|password|credential/i.test(key);
}

function buildExplainSteps(input: {
  context: ContextRecord;
  actor: SelfSection<SelfActorSummary>;
  session: SelfSection<SelfSessionSummary>;
  chat: SelfSection<SelfChatSummary>;
  route: SelfSection<SelfRouteSummary>;
  recent: SelfSection<SelfRecentSummary>;
  knowledge: SelfSection<SelfKnowledgeSummary>;
}): SelfExplainStep[] {
  return [
    {
      step: "context",
      status: "ok",
      detail: `resolved context ${input.context.contextId} without exposing its context key`,
    },
    {
      step: "actor",
      status: input.actor.status,
      detail: input.actor.data
        ? formatActorData(input.actor.data)
        : (input.actor.reason ?? "actor metadata unavailable"),
    },
    {
      step: "session",
      status: input.session.status,
      detail: input.session.data
        ? `resolved session ${input.session.data.name ?? input.session.data.sessionKey}`
        : (input.session.reason ?? "session unavailable"),
    },
    {
      step: "chat",
      status: input.chat.status,
      detail: input.chat.data?.chat?.id ?? input.chat.reason ?? "chat unavailable",
    },
    {
      step: "route",
      status: input.route.status,
      detail:
        input.route.data?.boundRoute?.pattern ??
        input.route.data?.sessionRoutes[0]?.pattern ??
        input.route.reason ??
        "route unavailable",
    },
    {
      step: "recent",
      status: input.recent.status,
      detail:
        input.recent.data?.messages.length != null
          ? `${input.recent.data.messages.length} message metadata rows loaded`
          : (input.recent.reason ?? "recent unavailable"),
    },
    {
      step: "knowledge",
      status: input.knowledge.status,
      detail: input.knowledge.reason ?? "knowledge status unavailable",
    },
  ];
}

function formatActor(section: SelfSection<SelfActorSummary>): string {
  if (!section.data) return `${section.status}${section.reason ? ` (${section.reason})` : ""}`;
  return `${formatActorData(section.data)} [${section.status}]`;
}

function formatActorData(actor: SelfActorSummary): string {
  const parts = [
    actor.actorType ?? "unknown",
    actor.contactId ? `contact:${actor.contactId}` : null,
    actor.agentId ? `agent:${actor.agentId}` : null,
    actor.platformIdentityId ? `identity:${actor.platformIdentityId}` : null,
    !actor.contactId && actor.normalizedSenderId ? `sender:${actor.normalizedSenderId}` : null,
  ].filter(Boolean);
  return parts.join(" ");
}

function formatSource(source: ContextRecord["source"] | null): string {
  if (!source) return "-";
  return `${source.channel}/${source.accountId}/${source.chatId}${source.threadId ? `#${source.threadId}` : ""}`;
}

function formatSectionRef<T>(section: SelfSection<T>, formatter: (data: T) => string): string {
  if (!section.data) return `${section.status}${section.reason ? ` (${section.reason})` : ""}`;
  return `${formatter(section.data)} [${section.status}]`;
}
