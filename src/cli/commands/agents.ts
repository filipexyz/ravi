import { errorDiagnostic } from "../../utils/error-diagnostic.js";
/**
 * Agents Commands - Agent management CLI
 */

import "reflect-metadata";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { Group, Command, CommandAccess, Arg, Option, Returns } from "../decorators.js";
import { contractDryRun, contractFail, pickFields, suggestSimilar } from "../agent-contract.js";
import { fail } from "../context.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import {
  agentCreateReturnSchema,
  agentDebounceReturnSchema,
  agentDebugReturnSchema,
  agentDeleteReturnSchema,
  agentInstructionSyncReturnSchema,
  agentModelBrokerReturnSchema,
  agentPermissionsReturnSchema,
  agentResetReturnSchema,
  agentSessionReturnSchema,
  agentSetReturnSchema,
  agentShowReturnSchema,
  agentSpecModeReturnSchema,
  agentsListReturnSchema,
  declareCommandReturns,
} from "./operational-return-schemas.js";
import { getScopeContext, filterVisibleAgents, canViewAgent } from "../../permissions/scope.js";
import {
  assertAgentBreakGlassRaiseAllowed,
  breakGlassPreviewPlanFields,
  previewBreakGlassRefusal,
} from "../../permissions/break-glass.js";
import { nats } from "../../nats.js";
import {
  getAgent,
  getAllAgents,
  createAgent,
  updateAgent,
  deleteAgent,
  setAgentDebounce,
  ensureAgentDirs,
  loadRouterConfig,
  setAgentSpecMode,
} from "../../router/config.js";
import { dbGetSetting, DmScopeSchema, getDefaultAgentId, type ContextCapability } from "../../router/router-db.js";
import { askSnapshotSource } from "../../permissions/source/snapshot-ask.js";
import {
  deleteSession,
  getSessionTurnUsageSummary,
  getSessionsByAgent,
  getMainSession,
  resolveSession,
  type SessionTurnUsageSummary,
} from "../../router/sessions.js";
import { createRuntimeProvider, listRegisteredRuntimeProviderIds } from "../../runtime/provider-registry.js";
import { validateRuntimeModelSelector } from "../../runtime/model-validation.js";
import { getRuntimeModelPreset } from "../../runtime/model-preset-store.js";
import { resolveEffectiveAgentModel } from "../../runtime/model-preset-resolver.js";
import { resolveRuntimeDefaults } from "../../runtime/runtime-defaults.js";
import { resolveRequestedRuntimeProvider } from "../../runtime/runtime-selection.js";
import {
  type AgentSessionOverrideReport,
  type AgentSessionRematerializeReport,
  type AgentSessionRuntimeSyncResult,
  findSessionsStrandedByAgentDefaults,
  syncAgentSessionsToAgentRuntime,
} from "../../runtime/agent-session-runtime-sync.js";
import { formatRuntimeEffortLevels, parseRuntimeEffort } from "../../runtime/effort.js";
import { locateRuntimeTranscript } from "../../transcripts.js";
import {
  ensureAgentInstructionFiles,
  inspectAgentInstructionFiles,
  type AgentInstructionState,
} from "../../runtime/agent-instructions.js";
import { formatCliRuntimeTarget, getCliRuntimeMismatchMessage, inspectCliRuntimeTarget } from "../runtime-target.js";
import type { AgentConfig, AgentUpdateInput } from "../../router/types.js";
import { mergeAgentDefaultsPatch } from "../../router/agent-defaults-patch.js";
// Namespace import: tests that mock router/config partially must still load this module.
import * as routerConfig from "../../router/config.js";
import { filterItemsByCanonicalTag } from "../../tags/helpers.js";
import { searchTagBindingsForSelector } from "../../tags/service.js";
import type { TagBinding } from "../../tags/types.js";
import {
  buildAgentRuntimePermissionsDefaults,
  ensureAgentCanViewAgent,
  formatAgentRuntimePermissionProfileChoices,
  getAgentRuntimePermissionsConfigFromDefaults,
  normalizeAgentRuntimePermissionProfile,
  type AgentRuntimePermissionsConfig,
  agentContactSandboxMode,
} from "../../permissions/agent-default-capabilities-provider.js";
import {
  MODEL_BROKER_REQUIRED_SETTING,
  isRuntimeModelBrokerRequired,
  readRuntimeModelBrokerSelection,
  resolveRequiredRuntimeModelBrokerSelection,
} from "../../runtime/model-broker.js";
import { revokeLiveRuntimeContextsForAgent } from "../../runtime/context-registry.js";
import { looksLikeLibraryRef, parseLibraryRef } from "../../library/refs.js";
import { showLibraryAgent } from "../../library/agent-definitions.js";
import {
  dbSetLibraryAgentDescription,
  LIBRARY_AGENT_DESCRIPTION_MAX,
  readLibraryAgentState,
} from "../../library/agents-db.js";
import { withLibraryContract } from "../library-contract.js";

/** Notify gateway that config changed */
function emitConfigChanged() {
  nats.emit("ravi.config.changed", {}).catch(() => {});
}

function printAgentMutationTarget(): void {
  const summary = inspectCliRuntimeTarget();
  for (const line of formatCliRuntimeTarget(summary)) {
    console.log(line);
  }
}

function assertAgentMutationRuntime(allowRuntimeMismatch?: boolean): void {
  const summary = inspectCliRuntimeTarget();
  const mismatch = getCliRuntimeMismatchMessage(summary);
  if (mismatch && !allowRuntimeMismatch) {
    const suggestedAction = "Re-run with the repo CLI/runtime or pass --allow-runtime-mismatch if you really mean it.";
    fail(`${mismatch}\n${suggestedAction}`, suggestedAction);
  }
}

interface DebugTurn {
  type: string;
  timestamp: string;
  text?: string;
  toolUse?: string;
}

interface DebugSessionSummary {
  sessionKey: string;
  name?: string;
  agentId: string;
  agentCwd: string;
  runtimeId?: string;
  runtimeProvider?: string;
  channel?: string;
  to?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  contextTokens?: number;
  lifetimeTokens?: {
    input: number;
    output: number;
    total: number;
    context: number;
  };
  turnUsage?: SessionTurnUsageSummary;
  compactionCount?: number;
  tags: TagBinding[];
  createdAt: number;
  updatedAt: number;
}

interface AgentInstructionSyncSummary {
  agentId: string;
  cwd: string;
  before: AgentInstructionState;
  after: AgentInstructionState;
  changed: boolean;
}

interface AgentSetMutationPayload {
  action: "set";
  changed: boolean;
  agentId: string;
  key: string;
  value: unknown;
  agent?: AgentConfig;
  sessionOverrides: AgentSessionOverrideReport[];
  rematerializedSessions: AgentSessionRematerializeReport[];
  forcedClearedOverrides: AgentSessionOverrideReport[];
}

type AgentJsonSummary = Omit<AgentConfig, "modelPresetId"> & {
  isDefault: boolean;
  effectiveProvider: string;
  providerSource: string;
  effectiveModel: string | null;
  modelSource: "agent_preset" | "agent_default" | "global_default" | "env_fallback" | "runtime_default" | null;
  modelPresetId: string | null;
  modelPresetVersion: number | null;
  modelError: string | null;
  tags: TagBinding[];
};

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

const AGENT_RUNTIME_SYNC_KEYS = new Set(["provider", "model", "modelPreset"]);

function isAgentRuntimeSyncKey(key: string): boolean {
  return AGENT_RUNTIME_SYNC_KEYS.has(key);
}

function syncAgentSetSessions(input: {
  agent: AgentConfig;
  key: string;
  /** --force: clear only the overrides the new defaults would leave unable to run. */
  force?: boolean;
  /** --clear-session-overrides: every session drops its provider/model and adopts the agent config. */
  clearSessionOverrides?: boolean;
  /** `provider ... --model`: the write replaced the model default too, so session model overrides are stale. */
  pairedModel?: boolean;
  dryRun?: boolean;
}): AgentSessionRuntimeSyncResult {
  const rematerialize = isAgentRuntimeSyncKey(input.key);
  // "Adopt the agent config" means both axes, on every runtime key.
  const clearAll = rematerialize && input.clearSessionOverrides === true;
  return syncAgentSessionsToAgentRuntime({
    agent: input.agent,
    rematerialize,
    dryRun: input.dryRun,
    clearProviderOverrides: clearAll,
    clearModelOverrides: clearAll,
    clearStrandedOverrides: rematerialize && input.force === true,
    inheritedModel: agentInheritedModel(input.agent),
  });
}

/**
 * The model a session without its own model override inherits: the preset's, the direct model, or the
 * global default. The built-in runtime default is exempt: the launcher remaps it to each provider's own
 * default model (runtime/defaults), so it never strands a session.
 */
function agentInheritedModel(agent: AgentConfig): string | null {
  const defaults = resolveRuntimeDefaults();
  const effective = resolveEffectiveAgentModel(agent, defaults.model.value, {
    globalDefaultSource: defaults.model.source,
  });
  if (!effective.effectiveModel || effective.modelSource === "runtime_default") return null;
  return effective.effectiveModel;
}

/**
 * Refuse a clear write (`model clear`, `modelPreset clear`) that would leave a provider-pinned session
 * inheriting a model its provider cannot run (e.g. the configured global default after the preset goes),
 * unless --force/--clear-session-overrides will fix those sessions or --dry-run only previews.
 */
function refuseClearThatStrandsSessions(input: {
  id: string;
  planned: AgentConfig;
  what: string;
  force?: boolean;
  clearSessionOverrides?: boolean;
  dryRun?: boolean;
}): void {
  const plannedProvider = resolveRequestedRuntimeProvider({ agent: input.planned }).value;
  const inherited = agentInheritedModel(input.planned);
  // The agent itself must stay runnable: clearing a session pin can only make a session follow the
  // agent, so no flag can fix an agent whose fallback pair does not run.
  if (inherited) {
    validateAgentModelValue(
      plannedProvider,
      inherited,
      `${input.what} would leave agent ${input.id} on ${plannedProvider} with '${inherited}'. Set a model its provider runs first: ravi agents set ${input.id} model <model>`,
    );
  }
  if (input.force === true || input.clearSessionOverrides === true || input.dryRun === true) return;
  // A session that follows the agent provider can be stranded by a provider change alone (its own model
  // override), even when the inherited model is the built-in default the launcher remaps.
  const stranded = findSessionsStrandedByAgentDefaults({
    provider: plannedProvider,
    ...(inherited ? { model: inherited } : {}),
    sessions: getSessionsByAgent(input.id),
  });
  if (stranded.length === 0) return;
  const names = stranded.map((session) => session.name?.trim() || session.sessionKey).join(", ");
  fail(
    `${input.what} would leave ${stranded.length} session(s) of ${input.id} on a provider/model pair they cannot run: ${names}. Re-run with --force to clear only those ${stranded.length} overrides (every other session keeps its own provider/model; preview with --dry-run), or change them first: ravi sessions set-provider <session> <provider|clear>.`,
  );
}

function buildAgentSetMutationPayload(input: {
  before: AgentConfig;
  agentId: string;
  key: string;
  value: unknown;
  force?: boolean;
  clearSessionOverrides?: boolean;
  pairedModel?: boolean;
}): AgentSetMutationPayload {
  const updatedAgent = getAgent(input.agentId) ?? input.before;
  const sync = syncAgentSetSessions({
    agent: updatedAgent,
    key: input.key,
    force: input.force,
    clearSessionOverrides: input.clearSessionOverrides,
    pairedModel: input.pairedModel,
  });
  return {
    action: "set",
    changed: !isDeepStrictEqual(input.before, updatedAgent),
    agentId: input.agentId,
    key: input.key,
    value: input.value ?? null,
    agent: updatedAgent,
    sessionOverrides: sync.sessionOverrides,
    rematerializedSessions: sync.rematerializedSessions,
    forcedClearedOverrides: sync.forcedClearedOverrides,
  };
}

/**
 * `agents set ... --dry-run`: run the same session sync against the planned agent config without
 * writing anything, so the preview lists exactly the sessions the real write would clear, keep and
 * rematerialize. Exits 3 (policy) like every other write brake.
 */
function failAgentSetDryRun(input: {
  before: AgentConfig;
  planned: AgentConfig;
  key: string;
  value: unknown;
  force?: boolean;
  clearSessionOverrides?: boolean;
  pairedModel?: boolean;
  asJson?: boolean;
}): never {
  const sync = syncAgentSetSessions({
    agent: input.planned,
    key: input.key,
    force: input.force,
    clearSessionOverrides: input.clearSessionOverrides,
    pairedModel: input.pairedModel,
    dryRun: true,
  });
  const runtimeOf = (agent: AgentConfig) => ({
    provider: agent.provider ?? null,
    model: agent.model ?? null,
    modelPresetId: agent.modelPresetId ?? null,
  });
  contractDryRun(
    "agents set",
    {
      agentId: input.before.id,
      key: input.key,
      value: input.value ?? null,
      before: runtimeOf(input.before),
      after: runtimeOf(input.planned),
      counts: {
        sessionsCleared: sync.forcedClearedOverrides.length,
        sessionsKept: sync.sessionOverrides.length,
        sessionsRematerialized: sync.rematerializedSessions.length,
      },
      sessionsCleared: sync.forcedClearedOverrides,
      sessionsKept: sync.sessionOverrides,
      sessionsRematerialized: sync.rematerializedSessions.map((session) => session.sessionName),
    },
    {
      asJson: input.asJson,
      rerun: {
        message: "Re-run without --dry-run to perform the write.",
        suggestedAction: "Re-run 'agents set' without --dry-run to perform the write",
      },
    },
  );
}

function formatSessionOverrideFields(session: AgentSessionOverrideReport): string {
  return (["provider", "model", "effort", "thinking"] as const)
    .flatMap((field) => (session[field] === undefined ? [] : [`${field}=${session[field]}`]))
    .join(", ");
}

function printAgentSessionRuntimeSync(
  payload: Pick<
    AgentSetMutationPayload,
    "sessionOverrides" | "rematerializedSessions" | "forcedClearedOverrides" | "key"
  >,
): void {
  if (payload.rematerializedSessions.length > 0) {
    const subject = payload.rematerializedSessions.length === 1 ? "session" : "sessions";
    console.log(`Rematerialized ${payload.rematerializedSessions.length} ${subject} to follow the agent:`);
    for (const session of payload.rematerializedSessions) {
      console.log(
        `  - ${session.sessionName}: runtime_provider=${session.previousRuntimeProvider} → ${session.runtimeProvider}`,
      );
    }
  }

  if (payload.forcedClearedOverrides.length > 0) {
    const subject = payload.forcedClearedOverrides.length === 1 ? "session override" : "session overrides";
    console.log(`Cleared ${payload.forcedClearedOverrides.length} ${subject}:`);
    for (const session of payload.forcedClearedOverrides) {
      const fields = formatSessionOverrideFields(session);
      console.log(`  - ${session.sessionName}: ${fields || session.reasons.join(", ")}`);
    }
    console.log("  To restore one: ravi sessions set-provider <session> <provider> --model <model>");
  }

  if (payload.sessionOverrides.length === 0) {
    console.log("  Session overrides: none");
    return;
  }

  const subject = payload.sessionOverrides.length === 1 ? "session keeps its" : "sessions keep their";
  console.log(`Kept: ${payload.sessionOverrides.length} ${subject} own runtime overrides:`);
  for (const session of payload.sessionOverrides) {
    const fields = formatSessionOverrideFields(session);
    console.log(`  - ${session.sessionName}: ${fields || session.reasons.join(", ")}`);
  }
  if (isAgentRuntimeSyncKey(payload.key)) {
    console.log(
      "  To make every one of them adopt the agent config instead: re-run with --clear-session-overrides (preview with --dry-run).",
    );
  }
}

function formatTagSlugs(tags: TagBinding[]): string {
  return tags.length > 0 ? tags.map((tag) => tag.tagSlug).join(", ") : "-";
}

function sessionLifetimeTokens(session: { inputTokens?: number | null; outputTokens?: number | null }): number {
  return (session.inputTokens ?? 0) + (session.outputTokens ?? 0);
}

/** Turn usage the provider never reported renders `unknown`, never `0` (sessions/turn-output inv. 7). */
function formatTurnTokenCount(value: number | null): string {
  return value === null ? "unknown" : formatTokenCount(value);
}

function formatTokenCount(value: number | null | undefined): string {
  const n = Math.round(value ?? 0);
  return n.toLocaleString("en-US");
}

function formatDurationMs(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  return `${(value / 60_000).toFixed(1)}m`;
}

function formatCostUsd(value: number | null | undefined): string {
  const n = value ?? 0;
  if (n <= 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function listAgentTags(agentId: string): TagBinding[] {
  return searchTagBindingsForSelector({ selector: { agent: agentId } }).bindings;
}

function listSessionTagsForSummary(session: { sessionKey: string; name?: string | null }): TagBinding[] {
  const ids = [session.name, session.sessionKey].filter((value): value is string => Boolean(value?.trim()));
  const seen = new Set<string>();
  const tags: TagBinding[] = [];
  for (const id of ids) {
    for (const binding of searchTagBindingsForSelector({
      selector: { target: `session:${id}` },
    }).bindings) {
      const key = `${binding.tagSlug}:${binding.assetType}:${binding.assetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(binding);
    }
  }
  return tags;
}

function buildAgentJson(agent: AgentConfig, defaultAgent: string): AgentJsonSummary {
  const defaults = resolveRuntimeDefaults();
  const effective = resolveEffectiveAgentModel(agent, defaults.model.value, {
    globalDefaultSource: defaults.model.source,
  });
  const provider = resolveRequestedRuntimeProvider({ agent, defaults });
  return {
    ...agent,
    isDefault: agent.id === defaultAgent,
    effectiveProvider: provider.value,
    providerSource: provider.source,
    effectiveModel: effective.effectiveModel,
    modelSource: effective.modelSource,
    modelPresetId: effective.modelPresetId,
    modelPresetVersion: effective.modelPresetVersion,
    modelError: effective.error,
    tags: listAgentTags(agent.id),
  };
}

/** Invalid `agents set --model` input is a usage error (exit 2), like the other invalid flag/arg cases. */
function failSetModelUsage(message: string, asJson?: boolean): never {
  return contractFail("agents set", "USAGE_ERROR", message, {
    ...{
      asJson,
      exitCode: 2,
      details: { suggestedAction: "Use --model only with key=provider: ravi agents set <id> provider <p> --model <m>" },
    },
    diagnostic: errorDiagnostic(message, { operation: "agents set" }),
  });
}

function validateAgentModelValue(providerId: string | undefined, model: string, hint?: string): void {
  const provider = providerId ?? resolveRequestedRuntimeProvider({ agent: {} }).value;
  const result = validateRuntimeModelSelector(provider, model);
  if (!result.ok) {
    fail(`${result.error ?? `Invalid model: ${model}`}${hint ? ` ${hint}` : ""}`);
  }
}

function parseRuntimePermissionCapabilities(value: string | undefined): AgentRuntimePermissionsConfig["capabilities"] {
  if (value === undefined) return undefined;
  const raw = value.trim();
  if (!raw) return [];
  return raw.split(",").map((entry) => {
    const parts = entry.trim().split(":");
    if (parts.length < 3) {
      fail(`Invalid capability '${entry}'. Expected permission:objectType:objectId`);
    }
    const [permission, objectType, ...objectIdParts] = parts;
    const objectId = objectIdParts.join(":").trim();
    if (!permission?.trim() || !objectType?.trim() || !objectId) {
      fail(`Invalid capability '${entry}'. Expected permission:objectType:objectId`);
    }
    return {
      permission: permission.trim(),
      objectType: objectType.trim(),
      objectId,
    };
  });
}

function normalizeRuntimePermissionCapability(capability: unknown): ContextCapability | null {
  if (typeof capability === "string") {
    const [permission, objectType, ...objectIdParts] = capability.split(":");
    const objectId = objectIdParts.join(":");
    return permission && objectType && objectId ? { permission, objectType, objectId } : null;
  }
  if (typeof capability !== "object" || capability === null) return null;
  const value = capability as Partial<ContextCapability>;
  return value.permission && value.objectType && value.objectId
    ? { permission: value.permission, objectType: value.objectType, objectId: value.objectId }
    : null;
}

export function expandsRuntimePermissionAuthority(
  before: AgentRuntimePermissionsConfig | null,
  after: AgentRuntimePermissionsConfig | null,
): boolean {
  // chat-only is a zero-authority ceiling. Setting it is containment; leaving
  // it restores the bootstrap floor or a higher profile and needs --execute.
  if (after?.profile === "chat-only") {
    return false;
  }
  // A contact turn leaving an explicit restricted sandbox for the agent's own gains the agent's disk.
  if (agentContactSandboxMode(after) === "agent" && agentContactSandboxMode(before) === "restricted") {
    return true;
  }
  if (before?.profile === "chat-only") {
    return true;
  }
  // Leaving explicit-only restores the bootstrap floor (tool:*, default executables).
  if (before?.profile === "explicit-only" && after?.profile !== "explicit-only") {
    return true;
  }

  // full-access already materializes admin system:*; any later profile or
  // explicit-capability edit can only preserve or reduce effective authority.
  if (before?.profile === "full-access") {
    return false;
  }

  if (after?.profile === "full-access") {
    return true;
  }

  const beforeCapabilities = (before?.capabilities ?? []).flatMap((capability) => {
    const normalized = normalizeRuntimePermissionCapability(capability);
    return normalized ? [normalized] : [];
  });

  return (after?.capabilities ?? []).some((capability) => {
    const normalized = normalizeRuntimePermissionCapability(capability);
    if (!normalized) return true;
    return !askSnapshotSource(beforeCapabilities, [normalized]);
  });
}

function describeRuntimePermissionConfig(config: AgentRuntimePermissionsConfig | null): string {
  if (!config) return "bootstrap";
  const parts = [config.profile ?? "custom"];
  if (config.capabilities?.length) {
    parts.push(`${config.capabilities.length} explicit`);
  }
  if (config.contactSandbox === "restricted") parts.push("contact turns in the restricted sandbox");
  return parts.join(" + ");
}

function buildAgentPermissionsInspectCommand(agentId: string): string {
  return `ravi permissions materialize --subject-type agent --subject-id ${agentId} --json`;
}

function buildAgentPermissionsRecurringAccessCommand(agentId: string): string {
  return `ravi permissions allow <profile> --to agent:${agentId} --capabilities <permission>:<objectType>:<objectId> --apply`;
}

function printAgentRuntimeDefaultsGuidance(agentId: string): void {
  console.log(
    "  This updates agent runtime defaults (materializer: agent-default-capabilities), not a live authorize grant.",
  );
  console.log("  Effective authorize uses the next issued runtime context snapshot that includes these defaults.");
  console.log(`  Inspect materialized: ${buildAgentPermissionsInspectCommand(agentId)}`);
  console.log(
    `  Recurring access:     ${buildAgentPermissionsRecurringAccessCommand(agentId)} (the owner's turn or the operator terminal)`,
  );
  console.log(
    "  Note: `ravi permissions check` without a runtime context still denies with no_permission_provider_configured.",
  );
}

function buildDebugSessionSummary(session: {
  sessionKey: string;
  name?: string | null;
  agentId: string;
  agentCwd: string;
  providerSessionId?: string | null;
  sdkSessionId?: string | null;
  runtimeProvider?: string | null;
  lastChannel?: string | null;
  lastTo?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  contextTokens?: number | null;
  compactionCount?: number | null;
  createdAt: number;
  updatedAt: number;
}): DebugSessionSummary {
  const turnUsage = getSessionTurnUsageSummary(session.sessionKey);
  const input = session.inputTokens ?? 0;
  const output = session.outputTokens ?? 0;
  const context = session.contextTokens ?? 0;
  return {
    sessionKey: session.sessionKey,
    ...(session.name ? { name: session.name } : {}),
    agentId: session.agentId,
    agentCwd: session.agentCwd,
    ...((session.providerSessionId ?? session.sdkSessionId)
      ? {
          runtimeId: session.providerSessionId ?? session.sdkSessionId ?? undefined,
        }
      : {}),
    ...(session.runtimeProvider ? { runtimeProvider: session.runtimeProvider } : {}),
    ...(session.lastChannel ? { channel: session.lastChannel } : {}),
    ...(session.lastTo ? { to: session.lastTo } : {}),
    ...(session.inputTokens !== undefined && session.inputTokens !== null ? { inputTokens: session.inputTokens } : {}),
    ...(session.outputTokens !== undefined && session.outputTokens !== null
      ? { outputTokens: session.outputTokens }
      : {}),
    ...(session.totalTokens !== undefined && session.totalTokens !== null ? { totalTokens: session.totalTokens } : {}),
    ...(session.contextTokens !== undefined && session.contextTokens !== null
      ? { contextTokens: session.contextTokens }
      : {}),
    lifetimeTokens: {
      input,
      output,
      total: input + output,
      context,
    },
    turnUsage,
    ...(session.compactionCount !== undefined && session.compactionCount !== null
      ? { compactionCount: session.compactionCount }
      : {}),
    tags: listSessionTagsForSummary(session),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

function parseTranscriptEntries(raw: string): {
  parsedEntries: Record<string, unknown>[];
  turns: DebugTurn[];
} {
  const lines = raw.trim().split("\n").filter(Boolean);
  const parsedEntries: Record<string, unknown>[] = [];
  const turns: DebugTurn[] = [];

  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as Record<string, any>;
      parsedEntries.push(entry);

      if (entry.type === "user" && entry.message?.content) {
        const content =
          typeof entry.message.content === "string"
            ? entry.message.content
            : JSON.stringify(entry.message.content).slice(0, 200);
        turns.push({
          type: "user",
          timestamp: entry.timestamp ?? "",
          text: content.slice(0, 300),
        });
      } else if (entry.type === "assistant" && entry.message?.content) {
        const parts = entry.message.content as Array<{
          type: string;
          text?: string;
          name?: string;
          input?: unknown;
        }>;
        const textParts = parts
          .filter((p: { type: string }) => p.type === "text")
          .map((p: { text?: string }) => p.text ?? "");
        const toolParts = parts
          .filter((p: { type: string }) => p.type === "tool_use")
          .map((p: { name?: string; input?: unknown }) => `${p.name}(${JSON.stringify(p.input).slice(0, 100)})`);

        turns.push({
          type: "assistant",
          timestamp: entry.timestamp ?? "",
          text: textParts.join(" ").slice(0, 300) || undefined,
          toolUse: toolParts.join(", ").slice(0, 200) || undefined,
        });
      }
    } catch {
      // skip malformed lines
    }
  }

  return { parsedEntries, turns };
}

// ============================================================
// Manual v2 contract helpers (error envelope + suggestions).
// Text mode keeps the legacy `fail()` behavior; `--json` emits the
// {success:false, error:{code, ...suggestions}} envelope. Exit taxonomy:
// 1 not-found/provider · 2 usage · 3 policy (write brake / dry-run).
// ============================================================

/**
 * Agent ids are public through `agents list`, so AGENT_NOT_FOUND enriches the
 * envelope with real similar ids/names. Candidates come from the same
 * visibility filter as `agents list`, keeping scope isolation intact.
 */
function failAgentNotFound(op: string, agentId: string, asJson?: boolean): never {
  const candidates = filterVisibleAgents(getScopeContext(), getAllAgents()).flatMap((agent) => [agent.id, agent.name]);
  contractFail(op, "AGENT_NOT_FOUND", `Agent not found: ${agentId}`, {
    ...{
      asJson,
      details: {
        suggestedAction: "Check the agent id (see suggestions; list with: ravi agents list --json)",
        suggestions: suggestSimilar(agentId, candidates),
      },
    },
    diagnostic: errorDiagnostic(`Agent not found: ${agentId}`, { operation: op }),
  });
}

/** `ravi agents show <ref>`: a Library agent definition, read-only. */
async function showLibraryAgentCommand(value: string, asJson?: boolean) {
  const ref = parseLibraryRef(value);
  if (!ref) {
    const message = `Not a valid Library ref: ${value.slice(0, 120)}. Use org/<slug> or <project>/<slug> (a-z, 0-9 and -).`;
    contractFail("agents show", "LIBRARY_REF_INVALID", message, {
      ...{
        asJson,
        exitCode: 2,
        details: { suggestedAction: "Copy the ref from: ravi agents search <words> --json" },
      },
      diagnostic: errorDiagnostic(message, { operation: "agents show" }),
    });
  }
  return withLibraryContract("agents show", asJson, async () => {
    const definition = await showLibraryAgent(ref);
    const payload = {
      source: "library" as const,
      ref: definition.ref,
      item: { ...definition.item, ref: definition.ref },
      version: definition.version,
      contentHash: definition.contentHash,
      note: definition.note,
      publishedAt: definition.publishedAt,
      stale: definition.stale,
      manifest: definition.agent,
      files: definition.files,
      instructions: definition.instructions,
      heartbeat: definition.heartbeat,
      next: `ravi agents install ${definition.ref}`,
    };
    if (asJson) {
      printJson(payload);
    } else {
      const manifest = definition.agent;
      console.log(
        `\nLibrary agent: ${definition.ref} v${definition.version}${definition.stale ? " (cached, offline)" : ""}`,
      );
      console.log(`  Name:          ${definition.item.name}`);
      console.log(`  Description:   ${definition.item.description || "-"}`);
      console.log(`  Provider:      ${manifest.provider ?? "-"}`);
      console.log(`  Model:         ${manifest.model ?? "-"}`);
      console.log(`  Profile:       ${manifest.profile ?? "bootstrap (default)"}`);
      console.log(`  Skills:        ${manifest.skills.length > 0 ? manifest.skills.join(", ") : "-"}`);
      console.log(`  Files:         ${definition.files.map((file) => file.file).join(", ")}`);
      if (definition.note) console.log(`  Note:          ${definition.note}`);
      console.log(`\n${definition.instructions}`);
      console.log(`\nInstall it with: ravi agents install ${definition.ref}`);
    }
    return payload;
  });
}

/** `ravi agents set <id> description <text|clear>`: the Library directory description (a local reversible write). */
function setAgentLibraryDescription(agentId: string, value: string, asJson?: boolean) {
  const cleared = value === "clear" || value === "null" || value.trim() === "";
  const description = cleared ? null : value.trim();
  if (description && description.length > LIBRARY_AGENT_DESCRIPTION_MAX) {
    contractFail(
      "agents set",
      "USAGE_ERROR",
      `The description is longer than ${LIBRARY_AGENT_DESCRIPTION_MAX} characters.`,
      {
        ...{
          asJson,
          exitCode: 2,
          details: { suggestedAction: `Shorten it to at most ${LIBRARY_AGENT_DESCRIPTION_MAX} characters` },
        },
        diagnostic: errorDiagnostic(`The description is longer than ${LIBRARY_AGENT_DESCRIPTION_MAX} characters.`, {
          operation: "agents set",
        }),
      },
    );
  }
  const before = readLibraryAgentState(agentId)?.description ?? null;
  dbSetLibraryAgentDescription(agentId, description);
  const payload = {
    action: "set" as const,
    changed: before !== description,
    agentId,
    key: "description",
    value: description,
    sessionOverrides: [],
    rematerializedSessions: [],
    forcedClearedOverrides: [],
  };
  if (asJson) printJson(payload);
  else console.log(description ? `✓ ${agentId} description set` : `✓ ${agentId} description cleared`);
  return payload;
}

@Group({
  name: "agents",
  description: "Agent management",
})
export class AgentsCommands {
  @Command({ name: "list", description: "List all agents" })
  @CommandAccess({
    kind: "read",
    resource: "agents",
    action: "list",
    risk: "low",
  })
  list(
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--tag <slug>",
      description: "Filter by canonical tag slug",
    })
    tagSlug?: string,
    @Option({
      flags: "--limit <n>",
      description: "Page size (default: 50, max: 500)",
    })
    limit?: string,
    @Option({
      flags: "--offset <n>",
      description: "Number of matching agents to skip (default: 0)",
    })
    offset?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each item" })
    fields?: string,
  ) {
    const ctx = getScopeContext();
    const agents = filterItemsByCanonicalTag(
      filterVisibleAgents(ctx, getAllAgents()),
      "agent",
      tagSlug,
      (agent) => agent.id,
    );
    const config = loadRouterConfig();
    const page = paginateCliItems(agents, { limit, offset });
    const pageAgents = page.items;
    const agentRows = pageAgents.map((agent) => buildAgentJson(agent, config.defaultAgent));
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "agents", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: agentRows.length,
      total: page.total,
      options: ["--tag", tagSlug?.trim() || null],
    });
    const projectedRows = pickFields(agentRows, fields);
    const payload = {
      total: page.total,
      pagination,
      defaultAgent: config.defaultAgent,
      filters: {
        tag: tagSlug?.trim() || null,
      },
      items: projectedRows,
      agents: projectedRows,
    };

    if (asJson) {
      printJson(payload);
    } else if (pageAgents.length === 0) {
      console.log("No agents configured.");
      console.log("\nCreate an agent: ravi agents create <id> <cwd>");
    } else {
      console.log("\nAgents:\n");
      console.log("  ID              CWD                          TAGS");
      console.log("  --------------  ---------------------------  ---------------------------");

      for (const agent of agentRows) {
        const isDefault = agent.id === config.defaultAgent;
        const id = (agent.id + (isDefault ? " *" : "")).padEnd(14);
        const cwd = agent.cwd.padEnd(27);

        console.log(`  ${id}  ${cwd}  ${formatTagSlugs(agent.tags)}`);
      }

      console.log(
        `\n  Total: ${page.total} (${agentRows.length} returned, limit ${page.limit}, offset ${page.offset}; * = default)`,
      );
      if (pagination.nextCommand) {
        console.log("\n  Next page:");
        console.log(`    ${pagination.nextCommand}`);
      }
    }
    return payload;
  }

  @Command({ name: "show", description: "Show agent details" })
  @CommandAccess({
    kind: "read",
    resource: "agents",
    action: "show",
    risk: "low",
  })
  show(
    @Arg("id", { description: "Agent ID, or a Library agent ref (org/<slug> or <project>/<slug>)" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    // A Library ref answers asynchronously; a local agent stays synchronous.
    if (looksLikeLibraryRef(id)) return showLibraryAgentCommand(id, asJson);
    const ctx = getScopeContext();
    if (!canViewAgent(ctx, id)) {
      failAgentNotFound("agents show", id, asJson);
    }
    const agent = getAgent(id);
    const config = loadRouterConfig();

    if (!agent) {
      failAgentNotFound("agents show", id, asJson);
    }

    const isDefault = agent.id === config.defaultAgent;
    const runtimePermissions = getAgentRuntimePermissionsConfigFromDefaults(agent.defaults);
    const libraryState = readLibraryAgentState(agent.id);
    const payload = {
      agent: buildAgentJson(agent, config.defaultAgent),
      runtimePermissions,
      permissionsCommand: `ravi agents permissions ${agent.id}`,
      ...(libraryState
        ? {
            library: {
              description: libraryState.description,
              listed: libraryState.listed,
              acceptsRequests: libraryState.acceptsRequests,
              origin: libraryState.origin
                ? {
                    ref: libraryState.origin.ref,
                    version: libraryState.origin.version,
                    installedAt: libraryState.origin.installedAt,
                  }
                : null,
            },
          }
        : {}),
    };

    if (asJson) {
      printJson(payload);
    } else {
      console.log(`\nAgent: ${agent.id}${isDefault ? " (default)" : ""}`);
      console.log(`  Name:          ${agent.name || "-"}`);
      console.log(`  CWD:           ${agent.cwd}`);
      console.log(
        `  Model:         ${payload.agent.effectiveModel ?? "-"} (${payload.agent.modelSource ?? "unresolved"})`,
      );
      console.log(`  Effort:        ${agent.effort || "-"}`);
      console.log(`  Provider:      ${payload.agent.effectiveProvider} (${payload.agent.providerSource})`);
      if (payload.agent.modelError) {
        console.log(`  Model error:   ${payload.agent.modelError}`);
      }
      console.log(`  DM Scope:      ${agent.dmScope || "-"}`);
      console.log(`  Mode:          ${agent.mode ?? "active"}`);
      console.log(`  Permissions:   ${describeRuntimePermissionConfig(runtimePermissions)}`);
      console.log(`  Debounce:      ${agent.debounceMs ? `${agent.debounceMs}ms` : "disabled"}`);
      console.log(`  Group Debounce:${agent.groupDebounceMs ? ` ${agent.groupDebounceMs}ms` : " -"}`);
      console.log(`  Matrix:        ${agent.matrixAccount || "-"}`);

      if (libraryState?.description) console.log(`  Description:   ${libraryState.description}`);
      if (libraryState?.origin) {
        console.log(`  Library:       ${libraryState.origin.ref} v${libraryState.origin.version}`);
      }
      console.log(`  Directory:     ${libraryState?.listed ? "listed" : "not listed"}`);
      console.log(`  Requests:      ${libraryState?.acceptsRequests ? "open to other machines" : "closed"}`);
      console.log(`  Spec Mode:     ${agent.specMode ? "enabled" : "disabled"}`);
      console.log(`  Tags:          ${formatTagSlugs(payload.agent.tags)}`);
      console.log(`  Permissions:   ravi agents permissions ${agent.id}`);

      if (agent.remote) {
        console.log(`  Remote:        ${agent.remote}${agent.remoteUser ? ` (user: ${agent.remoteUser})` : ""}`);
      }

      if (agent.defaults && Object.keys(agent.defaults).length > 0) {
        console.log(`  Defaults:      ${JSON.stringify(agent.defaults)}`);
      }

      if (agent.systemPromptAppend) {
        console.log(`  System Append: ${agent.systemPromptAppend.slice(0, 50)}...`);
      }
    }
    return payload;
  }

  @Command({ name: "create", description: "Create a new agent" })
  @CommandAccess({
    kind: "mutate",
    resource: "agents",
    action: "create",
    risk: "medium",
  })
  create(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Arg("cwd", { description: "Working directory" }) cwd: string,
    @Option({
      flags: "--provider <provider>",
      description: "Runtime provider id",
    })
    provider?: string,
    @Option({ flags: "--model <model>", description: "Runtime model selector" })
    model?: string,
    @Option({
      flags: "--allow-runtime-mismatch",
      description: "Allow mutation even when the CLI bundle differs from the live daemon runtime",
    })
    allowRuntimeMismatch?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--model-preset <preset>",
      description: "Reference a runtime model preset (mutually exclusive with --model)",
    })
    modelPreset?: string,
  ) {
    const normalizedProvider = provider?.trim() || undefined;
    const normalizedModel = model?.trim() || undefined;
    const normalizedModelPreset = modelPreset?.trim() || undefined;
    if (normalizedModel && normalizedModelPreset) {
      fail("--model and --model-preset are mutually exclusive. Provide only one.");
    }
    if (normalizedModel) validateAgentModelValue(normalizedProvider, normalizedModel);
    let resolvedPresetProvider: string | undefined;
    if (normalizedModelPreset) {
      const preset = getRuntimeModelPreset(normalizedModelPreset);
      if (!preset) {
        fail(`Model preset not found: ${normalizedModelPreset}. Run: ravi runtime presets list`);
      }
      if (!preset.enabled) {
        fail(`Model preset is disabled: ${preset.id}. Run: ravi runtime presets enable ${preset.id}`);
      }
      if (normalizedProvider && normalizedProvider !== preset.provider) {
        fail(
          `Provider '${normalizedProvider}' is incompatible with preset provider '${preset.provider}'. Omit --provider or choose a matching preset.`,
        );
      }
      resolvedPresetProvider = preset.provider;
    }
    assertAgentMutationRuntime(allowRuntimeMismatch);

    try {
      createAgent({
        id,
        cwd,
        ...(normalizedProvider ? { provider: normalizedProvider } : {}),
        ...(normalizedModel ? { model: normalizedModel } : {}),
        ...(normalizedModelPreset ? { modelPresetId: normalizedModelPreset } : {}),
      });
      const creatorAgentId = getScopeContext()?.agentId;
      const creatorVisibilityChanged =
        creatorAgentId && creatorAgentId !== id ? ensureAgentCanViewAgent(creatorAgentId, id) : false;

      // Ensure directory exists
      const config = loadRouterConfig();
      ensureAgentDirs(config);
      ensureAgentInstructionFiles(cwd.replace("~", homedir()), {
        createAgentsStub: `# ${id}\n\nInstruções do agente aqui.\n`,
      });

      const createdAgent =
        getAgent(id) ??
        ({
          id,
          cwd,
          ...((normalizedProvider ?? resolvedPresetProvider)
            ? { provider: normalizedProvider ?? resolvedPresetProvider }
            : {}),
          ...(normalizedModel ? { model: normalizedModel } : {}),
          ...(normalizedModelPreset ? { modelPresetId: normalizedModelPreset } : {}),
        } as AgentConfig);
      const payload = {
        action: "create" as const,
        changed: true as const,
        agent: buildAgentJson(createdAgent, config.defaultAgent),
        runtimeTarget: inspectCliRuntimeTarget(),
        permissions: {
          default: "bootstrap" as const,
          configureCommand: `ravi agents permissions ${id}`,
          inspectCommand: `ravi permissions materialize --subject-type agent --subject-id ${id} --json`,
          leastPrivilegeExample: `ravi agents permissions ${id} bootstrap --capabilities <permission>:<objectType>:<objectId> --execute`,
          chatOnlyCommand: `ravi agents permissions ${id} chat-only`,
          resetToBootstrapCommand: `ravi agents permissions ${id} none`,
          breakGlassCommand: `ravi agents permissions ${id} full-access --execute`,
          visibility: {
            defaultAgent: config.defaultAgent,
            ...(creatorAgentId ? { creatorAgentId, creatorVisibilityChanged } : {}),
          },
        },
        // A new agent has no channel yet. These create the chat AND its route in one call.
        channels: {
          whatsappGroupCommand: `ravi whatsapp group create "<name>" <phone,...> --agent ${id} --execute`,
          slackChannelCommand: `ravi slack channels-create <name> --private --invite <user,...> --agent ${id} --execute`,
        },
      };
      if (asJson) {
        printJson(payload);
      } else {
        printAgentMutationTarget();
        console.log(`\u2713 Agent created: ${id}`);
        console.log(`  CWD: ${cwd}`);
        if (normalizedProvider) {
          console.log(`  Provider: ${normalizedProvider}`);
        }
        if (normalizedModel) {
          console.log(`  Model: ${normalizedModel}`);
        }
        if (normalizedModelPreset) {
          console.log(`  Model preset: ${normalizedModelPreset}`);
        }
        console.log(`  Permissions: bootstrap`);
        console.log(`  Inspect: ravi permissions materialize --subject-type agent --subject-id ${id} --json`);
        console.log(
          `  Configure least privilege: ravi agents permissions ${id} bootstrap --capabilities <permission>:<objectType>:<objectId> --execute`,
        );
        console.log(`  Reception only:    ravi agents permissions ${id} chat-only`);
        console.log(
          `  Public, scoped:    ravi agents permissions ${id} explicit-only --capabilities use:tool:Bash,<permission>:<objectType>:<objectId> --execute`,
        );
        console.log(`  Reset to bootstrap: ravi agents permissions ${id} none`);
        console.log(`  Break-glass only: ravi agents permissions ${id} full-access --execute`);
        console.log(`  Give it a chat (creates the chat and its route):`);
        console.log(`    WhatsApp group: ${payload.channels.whatsappGroupCommand}`);
        console.log(`    Slack channel:  ${payload.channels.slackChannelCommand}`);
      }
      emitConfigChanged();
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({
    name: "sync-instructions",
    description: "Migrate agent workspaces to AGENTS.md as the canonical file",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "agents",
    action: "sync-instructions",
    risk: "high",
  })
  syncInstructions(
    @Option({ flags: "--agent <id>", description: "Sync only one agent" })
    agentId?: string,
    @Option({
      flags: "--materialize-missing",
      description: "Create a default AGENTS.md stub when both instruction files are missing",
    })
    materializeMissing?: boolean,
    @Option({ flags: "--json", description: "Print machine-readable output" })
    json?: boolean,
  ) {
    const ctx = getScopeContext();
    const visibleAgents = filterVisibleAgents(ctx, getAllAgents());
    const selectedAgents = agentId ? visibleAgents.filter((agent) => agent.id === agentId) : visibleAgents;

    if (agentId && selectedAgents.length === 0) {
      failAgentNotFound("agents sync-instructions", agentId, json);
    }

    const results: AgentInstructionSyncSummary[] = selectedAgents.map((agent) => {
      const cwd = agent.cwd.replace("~", homedir());
      const before = inspectAgentInstructionFiles(cwd);
      ensureAgentInstructionFiles(
        cwd,
        materializeMissing && before.state === "missing-both"
          ? {
              createAgentsStub: `# ${agent.id}\n\nInstruções do agente aqui.\n`,
            }
          : {},
      );
      const after = inspectAgentInstructionFiles(cwd);

      return {
        agentId: agent.id,
        cwd,
        before: before.state,
        after: after.state,
        changed: before.state !== after.state,
      };
    });

    const migrated = results.filter((result) => result.changed && result.after === "agents-canonical");
    const alreadyCanonical = results.filter((result) => !result.changed && result.after === "agents-canonical");
    const missing = results.filter((result) => result.after === "missing-both");
    const manualReview = results.filter(
      (result) =>
        result.after !== "agents-canonical" && result.after !== "missing-both" && result.after !== "agents-only",
    );
    const incomplete = results.filter(
      (result) =>
        result.after === "agents-only" || result.after === "claude-only" || result.after === "agents-bridge-only",
    );

    const payload = {
      total: results.length,
      migrated: migrated.length,
      alreadyCanonical: alreadyCanonical.length,
      missing: missing.length,
      manualReview: manualReview.length,
      incomplete: incomplete.length,
      results,
    };

    if (json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log("\nInstruction sync summary:\n");
      console.log(`  Migrated:          ${migrated.length}`);
      console.log(`  Already canonical: ${alreadyCanonical.length}`);
      console.log(`  Missing files:     ${missing.length}`);
      console.log(`  Manual review:     ${manualReview.length}`);
      console.log(`  Incomplete:        ${incomplete.length}`);

      for (const result of [...migrated, ...missing, ...manualReview, ...incomplete]) {
        console.log(`\n  ${result.agentId}`);
        console.log(`    ${result.cwd}`);
        console.log(`    ${result.before} -> ${result.after}`);
      }
    }
    return payload;
  }

  @Command({ name: "delete", description: "Delete an agent" })
  @CommandAccess({
    kind: "mutate",
    resource: "agents",
    action: "delete",
    risk: "destructive",
    requiresConfirmation: true,
  })
  delete(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually delete the agent; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const before = getAgent(id);
    if (!before) {
      failAgentNotFound("agents delete", id, asJson);
    }

    if (execute !== true) {
      // Write brake (Manual v2 7.8): deleting an agent is destructive, so
      // dry-run by default and exit 3 before any state change.
      contractDryRun(
        "agents delete",
        {
          agentId: id,
          cwdPresent: before.cwd.length > 0,
          namePresent: Boolean(before.name),
        },
        { asJson },
      );
    }

    let deleted = false;
    try {
      // Deleting an agent removes all of its authority: revoke its live contexts
      // (cascading to children) while contexts.agent_id still names it, since the
      // delete's ON DELETE SET NULL clears that column.
      if (id !== getDefaultAgentId()) revokeLiveRuntimeContextsForAgent(id, { reason: "agent_deleted" });
      deleted = deleteAgent(id);
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
    if (!deleted) {
      failAgentNotFound("agents delete", id, asJson);
    }

    const payload = {
      action: "delete" as const,
      changed: true as const,
      agentId: id,
      before,
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`\u2713 Agent deleted: ${id}`);
    }
    emitConfigChanged();
    return payload;
  }

  @Command({
    name: "set",
    description: "Set agent property; rematerialize no-override sessions when provider/model changes",
    helpAfter: `
USE
  Change an agent property. For provider, model, or modelPreset, no-override
  sessions rematerialize so the next turn follows the agent instead of a stale
  last-used runtime_provider.

DO NOT USE
  Do not use this to pin one session. Use ravi sessions set-provider / set-model.

RULES
  Sessions with runtime_provider_override or model_override stay as-is and are
  listed as kept. A thread pinned to its own provider/model keeps it.
  --force clears only the overrides the new defaults would leave unable to run
  (a session following the agent provider with a model that provider cannot
  run, or a session pinning a provider that cannot run the inherited model).
  --clear-session-overrides clears every session's provider/model override so
  all of them adopt the agent config. Preview either with --dry-run (exit 3,
  nothing written): it lists the sessions cleared, kept and rematerialized.
  Last-used runtime_provider without an override is drift and is rematerialized.
  Changing overrides is configuration, not activity: session recency is unchanged.

  description is what the Library directory shows for this agent (at most 300
  characters; "clear" removes it). It is reported with the next pin sync.

  Switching runtime: provider and model are validated against each other, so
  changing only one can be rejected by the other's current value. Change both
  in one write with --model, or clear the model first:
    ravi agents set <id> provider <provider> --model <model>
    ravi agents set <id> model clear        (then set provider, then model)

EXAMPLES
  ravi agents set ravi-console description "Answers questions about the Console" --json
  ravi agents set ravi-console provider pi --json
  ravi agents set ravi-console provider pi --model deepseek/deepseek-flash --json
  ravi agents set ravi-console model clear
  ravi agents set ravi-console model deepseek/deepseek-flash
  ravi agents set ravi-console provider pi --force --json
  ravi agents set ravi-console provider claude --model sonnet --force --dry-run

ON ERROR
  Invalid key/value: correct the property and rerun.
  Provider/preset mismatch: clear modelPreset first.

SEE ALSO
  ravi sessions set-provider <name> <provider|clear> [--propagate]
  ravi sessions set-model <name> <model|clear> [--propagate]

SOURCES
  src/cli/commands/agents.ts; src/runtime/agent-session-runtime-sync.ts`,
  })
  @CommandAccess({
    kind: "mutate",
    resource: "agents",
    action: "set",
    risk: "medium",
  })
  async set(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Arg("key", { description: "Property key" }) key: string,
    @Arg("value", { description: "Property value" }) value: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--force",
      description: "Clear only the session overrides the new defaults would leave unable to run; others are kept",
    })
    force?: boolean,
    @Option({
      flags: "--model <model>",
      description: "With key=provider: set the model in the same write, so the pair is validated together",
    })
    pairedModel?: string,
    @Option({
      flags: "--clear-session-overrides",
      description: "Clear every session's provider/model override so all sessions adopt the agent config",
    })
    clearSessionOverrides?: boolean,
    @Option({
      flags: "--dry-run",
      description: "Show which sessions would be cleared, kept and rematerialized; write nothing (exit 3)",
    })
    dryRun?: boolean,
  ) {
    const agent = getAgent(id);
    if (!agent) {
      failAgentNotFound("agents set", id, asJson);
    }

    // --model belongs to key=provider only; reject it before any branch below can return and ignore it.
    if (pairedModel !== undefined && key !== "provider") {
      failSetModelUsage(
        `--model is only valid with key=provider. To change the model alone: ravi agents set ${id} model <model>`,
        asJson,
      );
    }
    if (pairedModel !== undefined && !pairedModel.trim()) {
      failSetModelUsage("--model cannot be empty", asJson);
    }
    if (pairedModel !== undefined && pairedModel.trim().toLowerCase() === "clear") {
      failSetModelUsage(
        `--model cannot be 'clear': it names the model to set with the provider. To clear the model: ravi agents set ${id} model clear`,
        asJson,
      );
    }

    // The session flags only mean something where sessions follow the agent runtime.
    if ((dryRun === true || clearSessionOverrides === true) && !isAgentRuntimeSyncKey(key)) {
      const message = `${dryRun === true ? "--dry-run" : "--clear-session-overrides"} applies to provider, model and modelPreset only`;
      contractFail("agents set", "USAGE_ERROR", message, {
        asJson,
        exitCode: 2,
        details: { suggestedAction: `Drop the flag to set ${key}` },
        diagnostic: errorDiagnostic(message, { operation: "agents set" }),
      });
    }

    if (key === "description") return setAgentLibraryDescription(agent.id, value, asJson);

    const validKeys = [
      "description",
      "name",
      "cwd",
      "model",
      "modelPreset",
      "effort",
      "provider",
      "dmScope",
      "systemPromptAppend",
      "matrixAccount",
      "settingSources",
      "mode",
      "groupDebounceMs",
      "defaults",
      "remote",
      "remoteUser",
    ];
    if (!validKeys.includes(key)) {
      fail(`Invalid key: ${key}. Valid keys: ${validKeys.join(", ")}`);
    }

    // modelPreset: indirect reference to a centrally managed runtime model
    // preset. Mutually exclusive with a direct `model`; assigning a preset
    // clears the direct model in the same update.
    if (key === "modelPreset") {
      const cleared = value === "clear" || value === "null" || value === "";
      if (cleared) {
        refuseClearThatStrandsSessions({
          id,
          planned: { ...agent, modelPresetId: undefined },
          what: "Clearing the preset",
          force,
          clearSessionOverrides,
          dryRun,
        });
        if (dryRun === true) {
          failAgentSetDryRun({
            before: agent,
            planned: { ...agent, modelPresetId: undefined },
            key,
            value: null,
            force,
            clearSessionOverrides,
            asJson,
          });
        }
        try {
          updateAgent(id, { modelPresetId: null });
        } catch (err) {
          fail(`Error: ${err instanceof Error ? err.message : err}`);
        }
      } else {
        const preset = getRuntimeModelPreset(value);
        if (!preset) {
          fail(`Model preset not found: ${value}. Run: ravi runtime presets list`);
        }
        if (!preset.enabled) {
          fail(`Model preset is disabled: ${preset.id}. Run: ravi runtime presets enable ${preset.id}`);
        }
        if (agent.provider && agent.provider !== preset.provider) {
          fail(
            `Agent provider '${agent.provider}' is incompatible with preset provider '${preset.provider}'. Clear the agent provider or choose a matching preset.`,
          );
        }
        // Same stranding rule as a provider/model write: the preset moves provider and model together.
        const strandedByPreset = findSessionsStrandedByAgentDefaults({
          provider: preset.provider,
          model: preset.model,
          sessions: getSessionsByAgent(agent.id),
        });
        if (strandedByPreset.length > 0 && force !== true && clearSessionOverrides !== true && dryRun !== true) {
          const names = strandedByPreset.map((session) => session.name?.trim() || session.sessionKey).join(", ");
          fail(
            `Preset '${preset.id}' would leave ${strandedByPreset.length} session(s) of ${id} on a provider/model pair they cannot run: ${names}. Re-run with --force to clear only those ${strandedByPreset.length} overrides (every other session keeps its own provider/model; preview with --dry-run), or change them first: ravi sessions set-provider <session> <provider|clear>.`,
          );
        }
        if (dryRun === true) {
          failAgentSetDryRun({
            before: agent,
            planned: { ...agent, modelPresetId: preset.id, model: undefined },
            key,
            value,
            force,
            clearSessionOverrides,
            asJson,
          });
        }
        try {
          updateAgent(id, { modelPresetId: preset.id, model: null });
        } catch (err) {
          fail(`Error: ${err instanceof Error ? err.message : err}`);
        }
      }
      const presetPayload = buildAgentSetMutationPayload({
        before: agent,
        agentId: id,
        key,
        value: cleared ? null : value,
        force,
        clearSessionOverrides,
      });
      if (asJson) {
        printJson(presetPayload);
      } else {
        console.log(
          presetPayload.changed
            ? cleared
              ? `\u2713 modelPreset cleared: ${id}`
              : `\u2713 modelPreset set: ${id} -> ${value}`
            : cleared
              ? `\u2713 modelPreset already clear: ${id}`
              : `\u2713 modelPreset unchanged: ${id} -> ${value}`,
        );
        printAgentSessionRuntimeSync(presetPayload);
      }
      emitConfigChanged();
      return presetPayload;
    }

    // Parse groupDebounceMs as integer
    if (key === "groupDebounceMs") {
      const parsed = parseInt(value, 10);
      if (Number.isNaN(parsed) || parsed < 0) {
        fail(`Invalid groupDebounceMs: ${value}. Must be a positive integer (ms) or 0 to disable`);
      }
      try {
        updateAgent(id, { groupDebounceMs: parsed === 0 ? undefined : parsed });
        const debouncePayload = buildAgentSetMutationPayload({
          before: agent,
          agentId: id,
          key,
          value: parsed === 0 ? null : parsed,
          force,
          clearSessionOverrides,
        });
        if (asJson) {
          printJson(debouncePayload);
        } else {
          console.log(
            debouncePayload.changed
              ? parsed === 0
                ? `\u2713 groupDebounceMs disabled: ${id}`
                : `\u2713 groupDebounceMs set: ${id} -> ${parsed}ms`
              : parsed === 0
                ? `\u2713 groupDebounceMs already disabled: ${id}`
                : `\u2713 groupDebounceMs unchanged: ${id} -> ${parsed}ms`,
          );
          printAgentSessionRuntimeSync(debouncePayload);
        }
        emitConfigChanged();
        return debouncePayload;
      } catch (err) {
        fail(`Error: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Validate dmScope values
    if (key === "dmScope") {
      const result = DmScopeSchema.safeParse(value);
      if (!result.success) {
        fail(`Invalid dmScope: ${value}. Valid scopes: ${DmScopeSchema.options.join(", ")}`);
      }
    }

    // One provider identity for validation, preset check and storage (create trims it the same way).
    const providerValue = key === "provider" ? value.trim() : value;
    const modelCleared = key === "model" && value.trim().toLowerCase() === "clear";

    // Provider ids are intentionally open; runtime registration decides whether an id can execute.
    // `model clear` removes the stored model without validating it, which is the way out of a
    // provider/model pair that no single write can fix.
    if (modelCleared) {
      refuseClearThatStrandsSessions({
        id,
        planned: { ...agent, model: undefined },
        what: "Clearing the model",
        force,
        clearSessionOverrides,
        dryRun,
      });
    }
    if (key === "model" && !modelCleared) {
      // Sessions with their own provider and no model override inherit the agent model: refuse when the
      // new model is not one of theirs. --force clears exactly those provider pins (they then follow the
      // agent provider), --clear-session-overrides clears every pin, --dry-run previews either.
      const inheritingSessions = findSessionsStrandedByAgentDefaults({
        provider: agent.provider ?? resolveRequestedRuntimeProvider({ agent: {} }).value,
        model: value,
        sessions: getSessionsByAgent(agent.id).filter((session) => !session.modelOverride?.trim()),
      });
      if (inheritingSessions.length > 0 && force !== true && clearSessionOverrides !== true && dryRun !== true) {
        const names = inheritingSessions.map((session) => session.name?.trim() || session.sessionKey).join(", ");
        fail(
          `Model '${value}' would leave ${inheritingSessions.length} session(s) of ${id} on a provider that cannot run it: ${names}. Re-run with --force to clear only those ${inheritingSessions.length} provider pins (every other session keeps its own provider/model; preview with --dry-run), or change their provider first: ravi sessions set-provider <session> <provider|clear>.`,
        );
      }
      validateAgentModelValue(
        agent.provider,
        value,
        `To switch runtime in one write: ravi agents set ${id} provider <provider> --model ${value}`,
      );
    }
    if (key === "provider") {
      if (pairedModel !== undefined) {
        // The pair is validated together; the stored model is about to be replaced.
        validateAgentModelValue(providerValue, pairedModel.trim());
      } else if (agent.model) {
        validateAgentModelValue(
          providerValue,
          agent.model,
          `Change both in one write: ravi agents set ${id} provider ${providerValue} --model <model>, or clear the model first: ravi agents set ${id} model clear`,
        );
      }
      // Sessions that follow the agent provider but pin a model the new provider cannot run would end up
      // on the new provider with the old provider's model ("Model not found" on the next turn).
      const strandedSessions = findSessionsStrandedByAgentDefaults({
        provider: providerValue,
        ...(pairedModel !== undefined ? { model: pairedModel.trim() } : {}),
        sessions: getSessionsByAgent(agent.id),
      });
      if (strandedSessions.length > 0 && force !== true && clearSessionOverrides !== true && dryRun !== true) {
        const names = strandedSessions.map((session) => session.name?.trim() || session.sessionKey).join(", ");
        fail(
          `This change would leave ${strandedSessions.length} session(s) of ${id} on a provider/model pair they cannot run: ${names}. Re-run with --force to clear only those ${strandedSessions.length} overrides (every other session keeps its own provider/model; preview with --dry-run), or change them first: ravi sessions set-model <session> <model|clear>.`,
        );
      }
      // A provider write must stay compatible with any selected preset.
      if (agent.modelPresetId && pairedModel === undefined) {
        const preset = getRuntimeModelPreset(agent.modelPresetId);
        if (preset && preset.provider !== providerValue) {
          fail(
            `Cannot set provider '${providerValue}': agent references preset '${preset.id}' (provider '${preset.provider}'). Clear the preset first: ravi agents set ${id} modelPreset clear`,
          );
        }
      }
    }
    const normalizedEffortValue = key === "effort" ? value.trim().toLowerCase() : value;
    if (
      key === "effort" &&
      normalizedEffortValue !== "clear" &&
      normalizedEffortValue !== "null" &&
      normalizedEffortValue !== ""
    ) {
      try {
        parseRuntimeEffort(normalizedEffortValue);
      } catch {
        fail(`Invalid effort: ${value}. Valid values: ${formatRuntimeEffortLevels()}, clear`);
      }
    }

    // Validate matrixAccount (will be validated in updateAgent, but give better error)
    if (key === "matrixAccount" && value !== "null" && value !== "") {
      const { dbGetMatrixAccount } = await import("../../router/router-db.js");
      const account = dbGetMatrixAccount(value);
      if (!account) {
        fail(`Matrix account not found: ${value}. Run: ravi matrix users-list`);
      }
    }

    // Validate mode values
    if (key === "mode") {
      if (value !== "active" && value !== "sentinel") {
        fail(`Invalid mode: ${value}. Valid modes: active, sentinel`);
      }
    }

    // Validate remote (VMID, hostname/IP, or worker:<id>)
    if (key === "remote" && !/^(worker:[a-zA-Z0-9.\-_]+|[a-zA-Z0-9.\-_]+)$/.test(value)) {
      fail(`Invalid remote: ${value}. Must be a VMID, hostname/IP, or worker:<id>`);
    }

    // Validate remoteUser (Unix username)
    if (key === "remoteUser" && !/^[a-zA-Z0-9._-]+$/.test(value)) {
      fail(`Invalid remoteUser: ${value}. Must be a valid Unix username`);
    }

    // Parse settingSources as JSON array
    let parsedValue: unknown = providerValue;
    if (key === "effort") {
      parsedValue =
        normalizedEffortValue === "clear" || normalizedEffortValue === "null" || normalizedEffortValue === ""
          ? undefined
          : parseRuntimeEffort(normalizedEffortValue);
    }
    if (key === "settingSources") {
      try {
        parsedValue = JSON.parse(value);
        if (!Array.isArray(parsedValue)) {
          fail(`settingSources must be an array, e.g. '["user", "project"]'`);
        }
        const valid = ["user", "project"];
        for (const s of parsedValue) {
          if (!valid.includes(s)) {
            fail(`Invalid settingSource: ${s}. Valid values: ${valid.join(", ")}`);
          }
        }
      } catch {
        fail(`settingSources must be valid JSON array, e.g. '["user", "project"]'`);
      }
    }

    // Parse defaults as JSON object
    if (key === "defaults") {
      try {
        parsedValue = JSON.parse(value);
        if (typeof parsedValue !== "object" || parsedValue === null || Array.isArray(parsedValue)) {
          fail(`defaults must be a JSON object, e.g. '{"tts_voice":"abc","image_mode":"fast"}'`);
        }
      } catch {
        fail(`defaults must be valid JSON object, e.g. '{"tts_voice":"abc","image_mode":"fast"}'`);
      }
    }
    let defaultsPatch: Record<string, unknown> | null = null;
    if (key === "defaults") {
      // Merge per key, never replace: a caller holding a stale or partial copy
      // (27/11: the WhatsApp overlay read a paginated agent list, missed the
      // agent and wrote only its TTS keys) must not erase keys it never saw.
      // `null` removes a key. runtimePermissions only changes through
      // `ravi agents permissions`, which owns the break-glass and revocation flow.
      // Validated here for an early, typed refusal; the write below re-merges
      // inside one DB transaction (patchAgentDefaults) against the current row.
      defaultsPatch = parsedValue as Record<string, unknown>;
      parsedValue = mergeAgentDefaultsPatch(id, agent.defaults, defaultsPatch);
    }
    if (key === "defaults") {
      // defaults carries runtimePermissions: the same break-glass rule as `agents permissions`.
      assertAgentBreakGlassRaiseAllowed(
        "agents set defaults",
        id,
        getAgentRuntimePermissionsConfigFromDefaults(agent.defaults),
        getAgentRuntimePermissionsConfigFromDefaults(parsedValue as Record<string, unknown>),
        { warnOperator: false },
      );
    }

    if (dryRun === true) {
      const planned: AgentConfig = modelCleared
        ? { ...agent, model: undefined }
        : key === "model"
          ? { ...agent, model: parsedValue as string, modelPresetId: undefined }
          : key === "provider"
            ? {
                ...agent,
                provider: providerValue as AgentConfig["provider"],
                ...(pairedModel !== undefined ? { model: pairedModel.trim(), modelPresetId: undefined } : {}),
              }
            : agent;
      failAgentSetDryRun({
        before: agent,
        planned,
        key,
        value: modelCleared ? null : parsedValue,
        force,
        clearSessionOverrides,
        pairedModel: key === "provider" && pairedModel !== undefined,
        asJson,
      });
    }

    try {
      // A direct model write clears any existing preset reference atomically so
      // the two never coexist (mutual exclusion).
      let updates: AgentUpdateInput;
      if (modelCleared) {
        updates = { model: null };
      } else if (key === "model") {
        updates = agent.modelPresetId
          ? { model: parsedValue as string, modelPresetId: null }
          : { model: parsedValue as string };
      } else if (key === "provider" && pairedModel !== undefined) {
        // Provider and model land in one row update; a direct model also drops any preset reference.
        updates = agent.modelPresetId
          ? { provider: providerValue, model: pairedModel.trim(), modelPresetId: null }
          : { provider: providerValue, model: pairedModel.trim() };
      } else {
        updates = { [key]: parsedValue };
      }
      if (defaultsPatch) routerConfig.patchAgentDefaults(id, defaultsPatch);
      else updateAgent(id, updates);
      if (key === "cwd" || key === "provider") {
        ensureAgentDirs(loadRouterConfig());
      }
      const payload = buildAgentSetMutationPayload({
        before: agent,
        agentId: id,
        key,
        value: modelCleared ? null : parsedValue,
        force,
        clearSessionOverrides,
        pairedModel: key === "provider" && pairedModel !== undefined,
      });
      if (asJson) {
        printJson(payload);
      } else {
        if (modelCleared) {
          console.log(`\u2713 model ${payload.changed ? "cleared" : "already clear"}: ${id}`);
        } else {
          console.log(
            `\u2713 ${key} ${payload.changed ? "set" : "unchanged"}: ${id} -> ${
              typeof parsedValue === "string" ? parsedValue : JSON.stringify(parsedValue)
            }${key === "provider" && pairedModel !== undefined ? ` (model -> ${pairedModel.trim()})` : ""}`,
          );
        }
        printAgentSessionRuntimeSync(payload);
      }
      emitConfigChanged();
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({
    name: "permissions",
    description: "Set or show an agent runtime permission profile",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "agents",
    action: "permissions",
    risk: "high",
    requiresConfirmation: true,
  })
  permissions(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Arg("profile", {
      required: false,
      description:
        "Profile: bootstrap, chat-only (conversation only), explicit-only (only the listed capabilities, no bootstrap floor), full-access (Bash execute ceiling + admin), none (reset to bootstrap minimum)",
    })
    profile?: string,
    @Option({
      flags: "--capabilities <list>",
      description: "Comma-separated explicit capabilities (permission:objectType:objectId)",
    })
    capabilitiesInput?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--clear-capabilities",
      description: "Remove explicit capabilities while preserving profile",
    })
    clearCapabilities?: boolean,
    @Option({
      flags: "--contact-sandbox <mode>",
      description:
        "How a contact turn runs on codex: agent (default: the agent's own sandbox; the contact gets the agent's disk write power, and every ravi call is still bounded by the contact's ceiling) or restricted (opt-in: a read-only sandbox without network). Leaving restricted is break-glass: the owner approves it in the channel (`ravi permissions request contact-sandbox --to agent:<id> --execute`), or the operator terminal sets it",
    })
    contactSandboxInput?: string,
    @Option({
      flags: "--execute",
      description:
        "Actually change the runtime permission profile; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const agent = getAgent(id);
    if (!agent) {
      failAgentNotFound("agents permissions", id, asJson);
    }

    const before = getAgentRuntimePermissionsConfigFromDefaults(agent.defaults);
    if (clearCapabilities && capabilitiesInput !== undefined) {
      fail("Use either --capabilities or --clear-capabilities, not both");
    }
    const explicitCapabilities = clearCapabilities ? [] : parseRuntimePermissionCapabilities(capabilitiesInput);

    let contactSandbox: "agent" | "restricted" | undefined;
    if (contactSandboxInput !== undefined) {
      const mode = contactSandboxInput.trim().toLowerCase();
      if (mode !== "agent" && mode !== "restricted") {
        fail(`Invalid --contact-sandbox: ${contactSandboxInput}. Valid values: restricted, agent`);
      }
      contactSandbox = mode;
    }

    if (profile === undefined && explicitCapabilities === undefined && contactSandbox === undefined) {
      const payload = {
        action: "permissions" as const,
        changed: false as const,
        agentId: id,
        profile: before?.profile ?? "bootstrap",
        runtimePermissions: before,
        command: `ravi agents permissions ${id}`,
        inspectCommand: buildAgentPermissionsInspectCommand(id),
        recurringAccessCommand: buildAgentPermissionsRecurringAccessCommand(id),
        leastPrivilegeExample: `ravi agents permissions ${id} bootstrap --capabilities <permission>:<objectType>:<objectId> --execute`,
        chatOnlyCommand: `ravi agents permissions ${id} chat-only`,
        resetToBootstrapCommand: `ravi agents permissions ${id} none`,
        breakGlassCommand: `ravi agents permissions ${id} full-access --execute`,
        agent: buildAgentJson(agent, loadRouterConfig().defaultAgent),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`Runtime defaults for ${id}: ${describeRuntimePermissionConfig(before)}`);
        console.log(`  Inspect materialized: ${buildAgentPermissionsInspectCommand(id)}`);
        console.log(
          `  Recurring access:     ${buildAgentPermissionsRecurringAccessCommand(id)} (the owner's turn or the operator terminal)`,
        );
        console.log(
          `  Defaults-only:       ravi agents permissions ${id} bootstrap --capabilities <permission>:<objectType>:<objectId> --execute`,
        );
        console.log(`  Reception only:    ravi agents permissions ${id} chat-only`);
        console.log(
          `  Public, scoped:    ravi agents permissions ${id} explicit-only --capabilities use:tool:Bash,<permission>:<objectType>:<objectId> --execute`,
        );
        console.log(`  Reset to bootstrap: ravi agents permissions ${id} none`);
        console.log(`  Break-glass only:  ravi agents permissions ${id} full-access --execute`);
      }
      return payload;
    }

    const normalizedProfile = profile === undefined ? before?.profile : normalizeAgentRuntimePermissionProfile(profile);
    if (profile !== undefined && normalizedProfile === null) {
      fail(
        `Invalid runtime permission profile: ${profile}. Valid profiles: ${formatAgentRuntimePermissionProfileChoices()}`,
      );
    }

    const nextConfig =
      normalizedProfile === "none"
        ? null
        : normalizedProfile === "chat-only"
          ? ({ profile: "chat-only" } satisfies AgentRuntimePermissionsConfig)
          : {
              ...(before ?? {}),
              ...(normalizedProfile ? { profile: normalizedProfile } : {}),
            };
    if (nextConfig && explicitCapabilities !== undefined) {
      if (explicitCapabilities.length > 0) {
        nextConfig.capabilities = explicitCapabilities;
      } else {
        delete nextConfig.capabilities;
      }
    }
    if (nextConfig && contactSandbox !== undefined) {
      // "agent" is the default, so it is stored as nothing; only an explicit "restricted" is kept.
      if (contactSandbox === "restricted") {
        nextConfig.contactSandbox = "restricted";
      } else {
        delete nextConfig.contactSandbox;
      }
    }
    const after: AgentRuntimePermissionsConfig | null =
      nextConfig && Object.keys(nextConfig).length > 0 ? nextConfig : null;

    // Spec permissions/break-glass: an agent never raises ANOTHER agent to break-glass.
    // The write path throws; a preview (no --execute) shows the plan and says the
    // operator applies it, because a dry-run writes nothing (Console bug 91c4bcf9).
    const raiseCheck = () =>
      assertAgentBreakGlassRaiseAllowed("agents permissions", id, before, after, { warnOperator: false });
    if (execute === true) raiseCheck();
    const raiseRefusal = execute === true ? null : previewBreakGlassRefusal(raiseCheck);

    if (execute !== true && (raiseRefusal || expandsRuntimePermissionAuthority(before, after))) {
      // A brake protects only authority expansion. Revocation, capability
      // removal, and no-op updates execute immediately to reduce exposure.
      contractDryRun(
        "agents permissions",
        {
          agentId: id,
          beforePresent: before !== null,
          beforeProfile: before?.profile ?? null,
          beforeCapabilitiesCount: before?.capabilities?.length ?? 0,
          afterPresent: after !== null,
          afterProfile: after?.profile ?? null,
          afterCapabilitiesCount: after?.capabilities?.length ?? 0,
          // Raising an agent and turning on contactSandbox agent both go through the owner's
          // approval in their channel (`ravi permissions request full-access|contact-sandbox`).
          ...(raiseRefusal ? breakGlassPreviewPlanFields("owner-request") : {}),
        },
        {
          asJson,
          ...(raiseRefusal
            ? {
                rerun: {
                  message: `Applying it needs approval: ${raiseRefusal.message}`,
                  suggestedAction:
                    raiseRefusal.suggestedAction ?? "Ask the operator to run this command from a terminal",
                },
              }
            : {}),
        },
      );
    }

    const nextDefaults = buildAgentRuntimePermissionsDefaults(agent.defaults, after);
    // Sweep before the config write so a revocation failure cannot leave the
    // mutation applied with all previous authority snapshots still live.
    // Sweep again after the write to catch a context issued concurrently from
    // the old configuration while the mutation was in progress.
    revokeLiveRuntimeContextsForAgent(id);
    // dbUpdateAgent's break-glass sink guard runs again inside the write
    // transaction, against the row as stored there.
    routerConfig.rebaseAgentDefaults(id, agent.defaults, nextDefaults);
    revokeLiveRuntimeContextsForAgent(id);
    const updated = getAgent(id) ?? { ...agent, defaults: nextDefaults };
    // Report what was stored: the rebase may have kept a grant another writer
    // landed between this command's read and its write.
    const storedAfter = getAgentRuntimePermissionsConfigFromDefaults(updated.defaults);
    const payload = {
      action: "permissions" as const,
      changed: true as const,
      agentId: id,
      before,
      after: storedAfter,
      defaults: updated.defaults ?? null,
      inspectCommand: buildAgentPermissionsInspectCommand(id),
      recurringAccessCommand: buildAgentPermissionsRecurringAccessCommand(id),
      authorityLayer: "agent-defaults" as const,
      effectiveOn: "next-issued-runtime-context" as const,
      agent: buildAgentJson(updated, loadRouterConfig().defaultAgent),
    };

    if (asJson) {
      printJson(payload);
    } else {
      console.log(`\u2713 Agent runtime defaults updated: ${id} -> ${describeRuntimePermissionConfig(storedAfter)}`);
      printAgentRuntimeDefaultsGuidance(id);
      if (agentContactSandboxMode(storedAfter) === "restricted" && agentContactSandboxMode(before) !== "restricted") {
        console.log(
          `  Contact sandbox on: a person held below this agent (a chat grant included) now runs read-only and without network on codex; their ravi calls fail with GATEWAY_REQUIRED until escalated. Lifting it is break-glass: the operator runs \`ravi agents permissions ${id} --contact-sandbox agent --execute\` in a terminal, or the owner approves \`ravi permissions request contact-sandbox --to agent:${id} --execute\`.`,
        );
      }
      if (after?.profile === "full-access") {
        console.log(
          "  Break-glass: materializes admin system:*, execute executable:*, use tool:*, and use skill:* for the agent and its own automation turns",
        );
        console.log(
          "  This unlocks the Ravi Bash execute ceiling on the next tool check. Provider-native hooks and unconditional dangerous-pattern blocks still apply.",
        );
        console.log(
          "  Prefer replacing this with a provider-owned permission profile or narrow explicit capabilities.",
        );
      } else if (after?.profile === "chat-only") {
        console.log(
          "  Reception: conversation only. Host denies tools/shell/CLI groups on every runtime. none/clear/off resets to the bootstrap minimum, not zero-authority.",
        );
      } else if (after?.profile === "explicit-only") {
        console.log(
          "  Explicit-only: no bootstrap floor (no tool:*, no default executables). The agent holds exactly the capabilities listed; `ravi` stays runnable through Bash only if use:tool:Bash is granted.",
        );
      }
    }
    emitConfigChanged();
    return payload;
  }

  @Command({
    name: "model-broker",
    description: "Set or inspect an agent's generic model-broker profile",
    helpAfter: `
USE
  Select a broker-managed model profile without storing provider accounts or credentials in Ravi.

DO NOT USE
  Do not pass API keys, tokens, connection IDs, provider URLs, or transport headers. Configure those in the broker.

RULES
  --broker and --profile are public opaque references. --required true activates fail-closed routing only when a runtime adapter declares verified principal isolation.

EXAMPLES
  ravi agents model-broker support --broker hub --profile 550e8400-e29b-41d4-a716-446655440000 --required false --json
  ravi agents model-broker support --clear --json

ON ERROR
  MODEL_BROKER_UNAVAILABLE: keep the selection as a draft with --required false until an isolated runtime adapter is available.
  Invalid boolean/reference: correct the shown flag and rerun the same command.

OUTPUT
  --json returns { action, changed, agentId, modelBroker, defaults, agent }. Exit 0=success, 1=execution error, 2=usage error, 3=policy block.

SEE ALSO
  ravi settings set runtime.model_broker.required true --json

SOURCES
  src/runtime/model-broker.ts; src/cli/commands/agents.ts`,
  })
  @CommandAccess({
    kind: "mutate",
    resource: "agents",
    action: "model-broker",
    risk: "medium",
    requiresConfirmation: true,
  })
  @Returns(agentModelBrokerReturnSchema)
  modelBroker(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Option({ flags: "--broker <id>", description: "Registered model-broker ID" }) brokerId?: string,
    @Option({ flags: "--profile <ref>", description: "Opaque public profile reference owned by the broker" })
    profileRef?: string,
    @Option({ flags: "--required <boolean>", description: "Require broker routing (true or false)" })
    requiredInput?: string,
    @Option({ flags: "--clear", description: "Remove this agent's model-broker selection" }) clear?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "Apply a required broker selection after capability preflight" })
    execute?: boolean,
  ) {
    const agent = getAgent(id);
    if (!agent) failAgentNotFound("agents model-broker", id, asJson);
    const current = readRuntimeModelBrokerSelection(agent);
    const hasMutation =
      clear === true || brokerId !== undefined || profileRef !== undefined || requiredInput !== undefined;

    if (!hasMutation) {
      const payload = {
        action: "model-broker" as const,
        changed: false,
        agentId: id,
        modelBroker: current ?? null,
        agent: buildAgentJson(agent, loadRouterConfig().defaultAgent),
      };
      if (asJson) printJson(payload);
      else console.log(payload.modelBroker ? JSON.stringify(payload.modelBroker, null, 2) : "No model broker selected");
      return payload;
    }
    if (clear && (brokerId !== undefined || profileRef !== undefined || requiredInput !== undefined)) {
      fail("Use --clear by itself");
    }

    const defaults = { ...(agent.defaults ?? {}) };
    if (clear) {
      delete defaults.modelBroker;
    } else {
      const normalizedBrokerId = brokerId?.trim() || current?.brokerId;
      const normalizedProfileRef = profileRef?.trim() || current?.profileRef;
      if (!normalizedBrokerId || !normalizedProfileRef) {
        fail("Both --broker and --profile are required when no model-broker selection is configured");
      }
      let required = current?.required;
      if (requiredInput !== undefined) {
        if (requiredInput !== "true" && requiredInput !== "false") fail("--required must be true or false");
        required = requiredInput === "true";
      }
      defaults.modelBroker = {
        brokerId: normalizedBrokerId,
        profileRef: normalizedProfileRef,
        ...(required !== undefined ? { required } : {}),
      };
      readRuntimeModelBrokerSelection({ defaults });
    }

    const nextDefaults = Object.keys(defaults).length > 0 ? defaults : null;
    const prospectiveAgent = { ...agent, defaults: nextDefaults };
    const globalRequired = dbGetSetting(MODEL_BROKER_REQUIRED_SETTING) ?? undefined;
    const brokerRequired = isRuntimeModelBrokerRequired(prospectiveAgent, globalRequired);
    resolveRequiredRuntimeModelBrokerSelection(prospectiveAgent, globalRequired);
    if (brokerRequired) {
      const capableProviders = listRegisteredRuntimeProviderIds().filter((providerId) => {
        const isolation = createRuntimeProvider(providerId).getCapabilities().modelBroker?.principalIsolation;
        return isolation !== undefined && isolation !== "none";
      });
      if (execute !== true) {
        contractDryRun(
          "agents model-broker",
          {
            agentId: id,
            brokerId: readRuntimeModelBrokerSelection(prospectiveAgent)?.brokerId,
            brokerRequired: true,
            capableProviders,
          },
          { asJson },
        );
      }
      if (capableProviders.length === 0) {
        contractFail(
          "agents model-broker",
          "MODEL_BROKER_UNAVAILABLE",
          "No registered runtime provider has verified principal isolation; the required broker selection was not persisted.",
          {
            ...{
              asJson,
              details: {
                suggestedAction:
                  "Keep the selection as a draft with --required false until a runtime adapter is verified",
              },
            },
            diagnostic: errorDiagnostic(
              "No registered runtime provider has verified principal isolation; the required broker selection was not persisted.",
              { operation: "agents model-broker" },
            ),
          },
        );
      }
    }
    routerConfig.rebaseAgentDefaults(id, agent.defaults, nextDefaults);
    const updated = getAgent(id) ?? { ...agent, defaults: nextDefaults };
    const next = readRuntimeModelBrokerSelection(updated);
    const payload = {
      action: "model-broker" as const,
      changed: true,
      agentId: id,
      modelBroker: next ?? null,
      defaults: nextDefaults,
      agent: buildAgentJson(updated, loadRouterConfig().defaultAgent),
    };
    if (asJson) printJson(payload);
    else
      console.log(
        next ? `\u2713 Model broker set: ${next.brokerId}/${next.profileRef}` : "\u2713 Model-broker selection cleared",
      );
    emitConfigChanged();
    return payload;
  }

  @Command({ name: "debounce", description: "Set message debounce time" })
  @CommandAccess({
    kind: "mutate",
    resource: "agents",
    action: "debounce",
    risk: "low",
  })
  debounce(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Arg("ms", {
      required: false,
      description: "Debounce time in ms (0 to disable)",
    })
    ms?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const agent = getAgent(id);
    if (!agent) {
      failAgentNotFound("agents debounce", id, asJson);
    }

    // No ms = show current debounce
    if (ms === undefined) {
      const current = agent.debounceMs;
      const showPayload = {
        agentId: id,
        debounceMs: current && current > 0 ? current : null,
        enabled: Boolean(current && current > 0),
      };
      if (asJson) {
        printJson(showPayload);
      } else {
        if (current && current > 0) {
          console.log(`\nDebounce for agent: ${id}`);
          console.log(`  Time: ${current}ms`);
          console.log(`\nMessages arriving within ${current}ms will be grouped.`);
        } else {
          console.log(`\nDebounce for agent: ${id}`);
          console.log("  Status: disabled");
        }
        console.log("\nUsage:");
        console.log("  ravi agents debounce <id> <ms>   # Set debounce time");
        console.log("  ravi agents debounce <id> 0      # Disable debounce");
        console.log("\nExamples:");
        console.log("  ravi agents debounce main 2000   # Group messages within 2 seconds");
        console.log("  ravi agents debounce main 500    # Group messages within 500ms");
      }
      return showPayload;
    }

    const debounceMs = parseInt(ms, 10);
    if (Number.isNaN(debounceMs) || debounceMs < 0) {
      fail(`Invalid debounce time: ${ms}. Must be a positive integer (ms) or 0 to disable`);
    }

    try {
      setAgentDebounce(id, debounceMs);
      const setPayload = {
        action: "set-debounce" as const,
        changed: true,
        agentId: id,
        debounceMs: debounceMs === 0 ? null : debounceMs,
        enabled: debounceMs > 0,
      };
      if (asJson) {
        printJson(setPayload);
      } else {
        if (debounceMs === 0) {
          console.log(`✓ Debounce disabled: ${id}`);
        } else {
          console.log(`✓ Debounce set: ${id} -> ${debounceMs}ms`);
        }
      }
      return setPayload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({
    name: "spec-mode",
    description: "Enable or disable spec mode for an agent",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "agents",
    action: "spec-mode",
    risk: "low",
  })
  specMode(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Arg("enabled", { required: false, description: "true/false" })
    enabled?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const agent = getAgent(id);
    if (!agent) {
      failAgentNotFound("agents spec-mode", id, asJson);
    }

    if (enabled === undefined) {
      const showPayload = {
        agentId: id,
        specMode: Boolean(agent.specMode),
      };
      if (asJson) {
        printJson(showPayload);
      } else {
        console.log(`\nSpec mode for agent: ${id}`);
        console.log(`  Status: ${agent.specMode ? "enabled" : "disabled"}`);
        console.log("\nUsage:");
        console.log("  ravi agents spec-mode <id> true    # Enable spec mode");
        console.log("  ravi agents spec-mode <id> false   # Disable spec mode");
      }
      return showPayload;
    }

    if (enabled !== "true" && enabled !== "false") {
      fail(`Invalid value: ${enabled}. Must be 'true' or 'false'`);
    }

    const value = enabled === "true";
    try {
      setAgentSpecMode(id, value);
      const setPayload = {
        action: "set-spec-mode" as const,
        changed: true,
        agentId: id,
        specMode: value,
      };
      if (asJson) {
        printJson(setPayload);
      } else {
        console.log(`✓ Spec mode ${value ? "enabled" : "disabled"}: ${id}`);
      }
      emitConfigChanged();
      return setPayload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({ name: "session", description: "Show agent session status" })
  @CommandAccess({
    kind: "read",
    resource: "agents",
    action: "session",
    risk: "low",
  })
  session(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const agent = getAgent(id);
    if (!agent) {
      failAgentNotFound("agents session", id, asJson);
    }

    const sessions = getSessionsByAgent(id);
    const payload = {
      agent: buildAgentJson(agent, loadRouterConfig().defaultAgent),
      total: sessions.length,
      sessions: sessions.map(buildDebugSessionSummary),
    };

    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log(`\n📋 Sessions for agent: ${id}\n`);

    if (sessions.length === 0) {
      console.log("  No active sessions");
      console.log(`\n  Start a session with: ravi agents run ${id} "hello"`);
      return payload;
    }

    for (const session of sessions) {
      const lifetimeTokens = sessionLifetimeTokens(session);
      const turnUsage = getSessionTurnUsageSummary(session.sessionKey);
      const lastTurn = turnUsage.lastTurn;
      const recent = turnUsage.recent;
      const contextTokens = session.contextTokens || lastTurn?.effectiveContextTokens || 0;
      const updated = new Date(session.updatedAt).toLocaleString();

      console.log(`  ${session.name ?? session.sessionKey}`);
      console.log(`    Runtime: ${session.providerSessionId ?? session.sdkSessionId ?? "(none)"}`);
      console.log(
        `    Lifetime tokens: ${formatTokenCount(lifetimeTokens)} (input=${formatTokenCount(
          session.inputTokens ?? 0,
        )} output=${formatTokenCount(session.outputTokens ?? 0)})`,
      );
      console.log(`    Effective context: ${formatTokenCount(contextTokens)}`);
      if (lastTurn) {
        console.log(
          `    Last turn: context=${formatTurnTokenCount(lastTurn.effectiveContextTokens)} input=${formatTurnTokenCount(
            lastTurn.inputTokens,
          )} cache=${formatTurnTokenCount(
            lastTurn.cacheReadTokens === null && lastTurn.cacheCreationTokens === null
              ? null
              : (lastTurn.cacheReadTokens ?? 0) + (lastTurn.cacheCreationTokens ?? 0),
          )} output=${formatTurnTokenCount(lastTurn.outputTokens)} duration=${formatDurationMs(lastTurn.durationMs)}`,
        );
      } else {
        console.log("    Last turn: (none)");
      }
      console.log(
        `    Recent 24h: turns=${recent.completeTurns} avgContext=${formatTokenCount(
          recent.effectiveContextTokensAvg,
        )} maxContext=${formatTokenCount(recent.effectiveContextTokensMax)} avgInput=${formatTokenCount(
          recent.inputTokensAvg,
        )} cost=${formatCostUsd(recent.costUsdTotal)}${
          recent.unknownUsageTurns > 0 ? ` unknownUsage=${recent.unknownUsageTurns}` : ""
        }`,
      );
      console.log(`    Updated: ${updated}`);
      console.log();
    }
    return payload;
  }

  @Command({ name: "reset", description: "Reset agent session" })
  @CommandAccess({
    kind: "mutate",
    resource: "agents",
    action: "reset",
    risk: "medium",
    requiresConfirmation: true,
  })
  async reset(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Arg("nameOrKey", {
      required: false,
      description: "Session name/key, 'all' to reset all, or omit for main",
    })
    nameOrKey?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually reset the session(s); default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const agent = getAgent(id);
    if (!agent) {
      failAgentNotFound("agents reset", id, asJson);
    }

    // Helper: abort SDK session + delete from DB
    const resetOne = async (key: string, name?: string): Promise<boolean> => {
      // Abort SDK streaming session in daemon (use session name for topic)
      const abortRequest = {
        sessionKey: key,
        ...(name ? { sessionName: name } : {}),
        source: "cli",
        action: "agents.reset-session",
        reason: "cli_agent_session_reset",
        actor: "cli",
      };
      await nats.emit("ravi.session.abort", abortRequest);
      return deleteSession(key);
    };

    // Reset all sessions for this agent
    if (nameOrKey === "all") {
      const sessions = getSessionsByAgent(id);
      if (sessions.length === 0) {
        const emptyPayload = {
          action: "reset" as const,
          changed: false,
          agentId: id,
          target: "all" as const,
          resetSessions: [],
          count: 0,
        };
        if (asJson) {
          printJson(emptyPayload);
        } else {
          console.log(`ℹ️  No sessions to reset for agent: ${id}`);
        }
        return emptyPayload;
      }
      if (execute !== true) {
        // Write brake (Manual v2 7.8): resetting discards session context
        // irrecoverably, so dry-run by default and exit 3 before any abort.
        contractDryRun(
          "agents reset",
          {
            agentId: id,
            target: "all",
            count: sessions.length,
          },
          { asJson },
        );
      }
      let count = 0;
      const resetSessions: Array<{
        sessionKey: string;
        name?: string;
        deleted: boolean;
      }> = [];
      for (const s of sessions) {
        const deleted = await resetOne(s.sessionKey, s.name);
        if (deleted) count++;
        resetSessions.push({
          sessionKey: s.sessionKey,
          ...(s.name ? { name: s.name } : {}),
          deleted,
        });
      }
      const allPayload = {
        action: "reset" as const,
        changed: count > 0,
        agentId: id,
        target: "all" as const,
        resetSessions,
        count,
      };
      if (asJson) {
        printJson(allPayload);
      } else {
        console.log(`✅ Reset ${count} session${count !== 1 ? "s" : ""} for agent: ${id}`);
      }
      return allPayload;
    }

    // Resolve by name, or find main session
    let session;
    if (nameOrKey) {
      session = resolveSession(nameOrKey);
    } else {
      session = getMainSession(id);
    }

    if (session) {
      if (execute !== true) {
        // Write brake (Manual v2 7.8): the session context is irrecoverable
        // after a reset, so dry-run by default and exit 3 before any abort.
        contractDryRun(
          "agents reset",
          {
            agentId: id,
            target: nameOrKey ?? "main",
            sessionKey: session.sessionKey,
          },
          { asJson },
        );
      }
      const deleted = await resetOne(session.sessionKey, session.name);
      const label = session.name ?? session.sessionKey;
      const sessionPayload = {
        action: "reset" as const,
        changed: deleted,
        agentId: id,
        target: nameOrKey ?? "main",
        session: buildDebugSessionSummary(session),
      };
      if (asJson) {
        printJson(sessionPayload);
      } else {
        if (deleted) {
          console.log(`✅ Session reset: ${label}`);
        } else {
          console.log(`ℹ️  Session already clean: ${label}`);
        }
      }
      return sessionPayload;
    } else {
      // Show available sessions as hint
      const sessions = getSessionsByAgent(id);
      const notFoundPayload = {
        action: "reset" as const,
        changed: false,
        agentId: id,
        target: nameOrKey ?? "main",
        reason: "not_found" as const,
        availableSessions: sessions.map((s) => s.name ?? s.sessionKey),
      };
      if (asJson) {
        printJson(notFoundPayload);
      } else {
        if (sessions.length > 0) {
          console.log(`ℹ️  No session found: ${nameOrKey ?? "(main)"}`);
          console.log(`\n  Available sessions for ${id}:`);
          for (const s of sessions) {
            console.log(`    ${s.name ?? s.sessionKey}`);
          }
          console.log(`\n  Usage:`);
          console.log(`    ravi agents reset ${id} <name> --execute   Reset specific session`);
          console.log(`    ravi agents reset ${id} all --execute      Reset all sessions`);
        } else {
          console.log(`ℹ️  No sessions to reset for agent: ${id}`);
        }
      }
      return notFoundPayload;
    }
  }

  @Command({
    name: "debug",
    description: "Show last turns of an agent session (what it received, what it responded)",
  })
  @CommandAccess({
    kind: "read",
    resource: "agents",
    action: "debug",
    risk: "low",
  })
  debug(
    @Arg("id", { description: "Agent ID" }) id: string,
    @Arg("nameOrKey", {
      required: false,
      description: "Session name/key (omit for main)",
    })
    nameOrKey?: string,
    @Option({
      flags: "-n, --turns <count>",
      description: "Number of recent turns to show (default: 5)",
    })
    turnsStr?: string,
    @Option({ flags: "--json", description: "Output raw debug data as JSON" })
    asJson?: boolean,
  ) {
    const agent = getAgent(id);
    if (!agent) {
      failAgentNotFound("agents debug", id, asJson);
    }

    let session;
    if (nameOrKey) {
      session = resolveSession(nameOrKey);
    } else {
      session = getMainSession(id);
    }

    if (!session) {
      const sessions = getSessionsByAgent(id);
      const notFoundPayload = {
        error: `No session found: ${nameOrKey ?? "(main)"}` as const,
        agentId: id,
        availableSessions: sessions.map((s) => s.name ?? s.sessionKey),
      };
      if (asJson) {
        console.log(JSON.stringify(notFoundPayload));
      } else {
        console.log(`ℹ️  No session found: ${nameOrKey ?? "(main)"}`);
        if (sessions.length > 0) {
          console.log(`\n  Available sessions for ${id}:`);
          for (const s of sessions) {
            console.log(`    ${s.name ?? s.sessionKey}`);
          }
        }
      }
      return notFoundPayload;
    }

    const maxTurns = parseInt(turnsStr ?? "5", 10);
    const sessionSummary = buildDebugSessionSummary(session);

    if (!asJson) {
      // Session metadata
      console.log(`\n🔍 Debug: ${session.name ?? session.sessionKey}\n`);
      console.log(`  Agent:       ${session.agentId}`);
      console.log(`  CWD:         ${session.agentCwd}`);
      console.log(`  Runtime ID:  ${session.providerSessionId ?? session.sdkSessionId ?? "(none)"}`);
      console.log(`  Channel:     ${session.lastChannel ?? "-"} → ${session.lastTo ?? "-"}`);
      console.log(
        `  Lifetime:    in=${session.inputTokens} out=${session.outputTokens} total=${session.totalTokens} ctx=${session.contextTokens}`,
      );
      console.log(`  Compactions:  ${session.compactionCount}`);
      console.log(`  Created:     ${new Date(session.createdAt).toLocaleString()}`);
      console.log(`  Updated:     ${new Date(session.updatedAt).toLocaleString()}`);
    }

    // Try to read provider transcript
    const providerSessionId = session.providerSessionId ?? session.sdkSessionId;
    if (!providerSessionId) {
      const noRuntimePayload = {
        session: sessionSummary,
        transcript: {
          available: false as const,
          reason: "No runtime session ID" as const,
        },
        entries: [] as const,
      };
      if (asJson) {
        console.log(JSON.stringify(noRuntimePayload));
      } else {
        console.log(`\n  ⚠️  No runtime session ID — cannot read transcript`);
      }
      return noRuntimePayload;
    }

    const agentConfig = getAgent(session.agentId);
    const transcript = locateRuntimeTranscript({
      runtimeProvider: session.runtimeProvider,
      providerSessionId,
      agentCwd: session.agentCwd,
      remote: agentConfig?.remote,
    });

    if (!transcript.path) {
      const noTranscriptPayload = {
        session: sessionSummary,
        transcript: {
          available: false as const,
          reason: transcript.reason ?? "Transcript not found",
        },
        entries: [] as const,
      };
      if (asJson) {
        console.log(JSON.stringify(noTranscriptPayload));
      } else {
        console.log(`\n  ⚠️  ${transcript.reason ?? "Transcript not found"}`);
      }
      return noTranscriptPayload;
    }

    // Read and parse JSONL
    const raw = readFileSync(transcript.path, "utf-8");
    const { parsedEntries, turns } = parseTranscriptEntries(raw);

    // Show last N turns
    const recent = turns.slice(-maxTurns * 2); // user+assistant pairs
    const recentRawEntries = parsedEntries
      .filter((entry) => entry.type === "user" || entry.type === "assistant")
      .slice(-maxTurns * 2);
    const transcriptPayload = {
      session: sessionSummary,
      transcript: {
        available: true as const,
        path: transcript.path,
        totalEntries: parsedEntries.length,
        selectedEntries: recentRawEntries.length,
      },
      entries: recentRawEntries,
    };

    if (asJson) {
      console.log(JSON.stringify(transcriptPayload));
      return transcriptPayload;
    }

    console.log(`\n  📋 Last ${Math.min(recent.length, maxTurns * 2)} entries (of ${turns.length} total):\n`);

    for (const turn of recent) {
      const time = turn.timestamp ? new Date(turn.timestamp).toLocaleTimeString() : "";
      const prefix = turn.type === "user" ? "  👤 USER" : "  🤖 ASST";

      if (turn.text) {
        console.log(`${prefix} [${time}] ${turn.text}`);
      }
      if (turn.toolUse) {
        console.log(`${prefix} [${time}] 🔧 ${turn.toolUse}`);
      }
    }

    console.log();
    return transcriptPayload;
  }
}

declareCommandReturns(AgentsCommands, {
  create: agentCreateReturnSchema,
  debounce: agentDebounceReturnSchema,
  debug: agentDebugReturnSchema,
  delete: agentDeleteReturnSchema,
  list: agentsListReturnSchema,
  permissions: agentPermissionsReturnSchema,
  reset: agentResetReturnSchema,
  session: agentSessionReturnSchema,
  set: agentSetReturnSchema,
  show: agentShowReturnSchema,
  specMode: agentSpecModeReturnSchema,
  syncInstructions: agentInstructionSyncReturnSchema,
});
