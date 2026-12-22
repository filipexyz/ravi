import { assertRuntimeMaintenanceInactive, assertRuntimeReplacementPrepared } from "../../runtime-maintenance.js";
import { settleThreadFenceLeftovers } from "../../threads/fence-adoption.js";
import { getRaviStateDir } from "../../utils/paths.js";
/**
 * Channels Commands - manage native Ravi channel runner.
 */

import "reflect-metadata";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { which } from "bun";
import { z } from "zod";
import {
  probeChannelRunnerHealth,
  type ChannelRunnerHealthProbeResult,
  type ChannelRunnerHealthSnapshot,
} from "../../channels/health.js";
import { ChannelRunner, runChannelRunnerFromEnv } from "../../channels/runner.js";
import { inspectManagedChannelRunner } from "../../channels/runner-liveness.js";
import {
  inspectRunnerRelease,
  runnerReleaseHealthReason,
  runnerReleaseWarning,
} from "../../channels/runner-release-status.js";
import { buildRunnerPm2Env } from "../../channels/pm2-env.js";
import { buildChannelsPm2Env, buildChannelsPm2StartArgs } from "../../daemon-stdin.js";
import { buildManagedRuntimeIdentity, managedRuntimeWarnings } from "../../managed-runtime.js";
import { getCredentialConnection, listCredentialConnections } from "../../credentials/index.js";
import { nats } from "../../nats.js";
import {
  CHANNELS_PM2_PROCESS_NAME,
  buildPm2Env,
  getPm2Process,
  getPm2Processes,
  isPm2Available,
  isPm2ProcessRunning,
  runPm2,
  type Pm2EnvOptions,
} from "../../pm2.js";
import {
  ACCOUNT_CONFIG_DEFAULTS_KEY,
  isAccountConfigKey,
  patchChannelAccountDefaults,
} from "../../channels/account-config.js";
import {
  assertModeTransitionAllowed,
  parseChannelMode,
  registerShadowVerdictLookup,
} from "../../channels/channel-mode.js";
import {
  buildShadowReport,
  saveShadowVerdict,
  shadowVerdictForModeGate,
  type ShadowReport,
} from "../../channels/shadow.js";
import { parseDurationMs } from "../../cron/schedule.js";
import {
  dbGetAgent,
  dbGetChannel,
  dbListChannels,
  dbUpdateChannel,
  dbUpsertChannel,
  type ChannelMode,
} from "../../router/router-db.js";
import { ContractError, contractDryRun, contractFail, pickFields, suggestSimilar } from "../agent-contract.js";
import { logger } from "../../utils/logger.js";
import { Arg, CliOnly, Command, CommandAccess, Entrypoint, Group, Option, Returns, Scope } from "../decorators.js";
import { fail } from "../context.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import { jsonObjectSchema, strictCliOffsetPaginationSchema } from "../return-schemas.js";
import { inspectCliRuntimeTarget, type CliRuntimeTargetSummary } from "../runtime-target.js";
import { resolveDaemonRuntimeTarget, type DaemonRuntimeTarget } from "./daemon.js";
import { managedRuntimeIdentityReturnSchema, managedRuntimeMemberReturnSchema } from "./operational-return-schemas.js";

const pm2ProcessReturnSchema = z
  .object({
    name: z.string(),
    managed: z.boolean(),
    running: z.boolean(),
    status: z.string(),
    pid: z.number().nullable(),
    pmId: z.number().nullable(),
    cpu: z.number().nullable(),
    memoryBytes: z.number().nullable(),
    memoryMb: z.number().nullable(),
  })
  .strict();

const channelAdapterHealthReturnSchema = z
  .object({
    id: z.string(),
    channelId: z.string(),
    status: z.enum(["disabled", "starting", "connected", "degraded", "reconnecting", "disconnected", "failed"]),
    reason: z.string().optional(),
    detail: z.string().optional(),
    connectedAt: z.number().optional(),
    lastPongAt: z.number().optional(),
    reconnectCount: z.number().int().nonnegative().optional(),
    held: z
      .object({
        count: z.number().int().nonnegative(),
        oldestHeldAt: z.number().optional(),
        lastHeldAt: z.number().optional(),
        reasons: z.array(z.object({ reason: z.string(), count: z.number().int().nonnegative() }).strict()),
      })
      .strict()
      .optional(),
  })
  .strict();

const channelRunnerHealthSnapshotReturnSchema = z
  .object({
    schemaVersion: z.literal(1),
    observedAt: z.number(),
    running: z.boolean(),
    startedAt: z.number().nullable(),
    pid: z.number().int().positive(),
    outbound: z
      .object({
        stream: z.string(),
        consumer: z.string(),
        enabled: z.boolean(),
        infrastructureReady: z.boolean(),
        consuming: z.boolean(),
        lastMessageAt: z.number().optional(),
        lastError: z
          .object({
            phase: z.literal("consume_loop"),
            message: z.string(),
            at: z.number(),
          })
          .strict()
          .optional(),
        publishOutbox: z
          .object({
            pendingCount: z.number().int().nonnegative(),
            oldestPendingAt: z.number().optional(),
            nextAttemptAt: z.number().optional(),
            lastPublishedAt: z.number().optional(),
            lastError: z
              .object({
                message: z.string(),
                at: z.number(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    adapters: z.array(channelAdapterHealthReturnSchema),
  })
  .strict();

const channelsHealthReturnSchema = z
  .object({
    status: z.enum(["ready", "starting", "degraded", "unreachable", "stopped"]),
    reachable: z.boolean(),
    checkedAt: z.number(),
    reason: z.string().optional(),
    /** Unreachable only: how long the CLI waited for the runner's answer, across attempts. */
    waitedMs: z.number().int().nonnegative().optional(),
    /** Unreachable only: how many health requests were sent. */
    attempts: z.number().int().nonnegative().optional(),
    /** Unreachable only: what the reason means, in words (no answer in N ms from a live process, or nobody listening). */
    detail: z.string().optional(),
  })
  .strict();

const channelsStatusReturnSchema = z.object({
  pm2Available: z.boolean(),
  processName: z.string(),
  channels: pm2ProcessReturnSchema.extend(managedRuntimeMemberReturnSchema.shape),
  runtime: managedRuntimeIdentityReturnSchema,
  warnings: z.array(z.string()),
  processes: z.array(pm2ProcessReturnSchema),
  health: channelsHealthReturnSchema.optional(),
  runner: channelRunnerHealthSnapshotReturnSchema.nullable().optional(),
});

const runtimeTargetReturnSchema = z
  .object({
    bundlePath: z.string(),
    cwd: z.string(),
    sourceProjectRoot: z.string().optional(),
  })
  .strict();

const runnerEnvReturnSchema = z
  .object({
    slackSocketMode: z.boolean(),
    consumeOutbound: z.string(),
  })
  .strict();

const channelsMutationReturnSchema = z
  .object({
    action: z.string(),
    changed: z.boolean(),
    pm2Status: z.number().nullable().optional(),
    target: runtimeTargetReturnSchema.optional(),
    runnerEnv: runnerEnvReturnSchema.optional(),
    status: channelsStatusReturnSchema.optional(),
    reason: z.string().optional(),
    previousPid: z.number().int().positive().optional(),
  })
  .strict();

const channelsRunStatusReturnSchema = z
  .object({
    running: z.boolean(),
    startedAt: z.number().nullable(),
    pid: z.number(),
    outbound: jsonObjectSchema,
    adapters: z.array(jsonObjectSchema),
  })
  .strict();

export const channelConfigReturnSchema = z
  .object({
    name: z.string(),
    provider: z.string(),
    enabled: z.boolean().optional(),
    mode: z.enum(["active", "shadow"]).optional(),
    modeSince: z.number().optional(),
    credentialConnection: z.string().optional(),
    defaults: jsonObjectSchema.optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
    deletedAt: z.number().optional(),
  })
  .strict();

const channelsListReturnSchema = z
  .object({
    total: z.number(),
    pagination: strictCliOffsetPaginationSchema,
    channels: z.array(channelConfigReturnSchema),
    items: z.array(channelConfigReturnSchema),
  })
  .strict();

const channelMutationReturnSchema = z
  .object({
    status: z.string(),
    channel: channelConfigReturnSchema,
    changedCount: z.number(),
  })
  .strict();

const shadowReportBodySchema = z
  .object({
    account: z.string(),
    generatedAt: z.number(),
    windowStart: z.number(),
    verdict: z.enum(["PASSA", "NAO_PASSA"]),
    reasons: z.array(z.string()),
    thresholds: z.object({ minMessages: z.number(), minGroups: z.number(), toleranceMs: z.number() }).strict(),
    counts: z
      .object({
        matched: z.number(),
        identical: z.number(),
        divergent: z.number(),
        onlyNative: z.number(),
        onlyReference: z.number(),
        pending: z.number(),
        groupsWithLid: z.number(),
        history: z.number(),
      })
      .strict(),
    divergences: z.array(
      z.object({ messageKey: z.string(), fields: z.array(z.string()), blocking: z.boolean() }).strict(),
    ),
    onlyNative: z.array(z.string()),
    onlyReference: z.array(z.string()),
  })
  .strict();

const channelShadowReportReturnSchema = z.object({ status: z.literal("ok"), report: shadowReportBodySchema }).strict();

function parseNonNegativeInt(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${label} must be a whole number, 0 or more`);
  return parsed;
}

function printShadowReport(report: ShadowReport): void {
  const { counts } = report;
  console.log(`Shadow report: ${report.account}`);
  console.log(`  verdict: ${report.verdict === "PASSA" ? "PASSA" : "NÃO PASSA"}`);
  console.log(
    `  matched ${counts.matched} (identical ${counts.identical}, divergent ${counts.divergent}), ` +
      `only native ${counts.onlyNative}, only reference ${counts.onlyReference}, pending ${counts.pending}, ` +
      `history ${counts.history}`,
  );
  console.log(
    `  groups with a LID participant: ${counts.groupsWithLid} (need ${report.thresholds.minGroups}); ` +
      `messages need ${report.thresholds.minMessages}`,
  );
  for (const reason of report.reasons) console.log(`  - ${reason}`);
  for (const divergence of report.divergences.slice(0, 10)) {
    console.log(
      `  divergent${divergence.blocking ? " (blocking)" : ""}: ${divergence.messageKey} [${divergence.fields.join(", ")}]`,
    );
  }
  for (const key of report.onlyReference.slice(0, 10)) console.log(`  only reference: ${key}`);
  for (const key of report.onlyNative.slice(0, 10)) console.log(`  only native: ${key}`);
}

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function emitConfigChanged() {
  nats.emit("ravi.config.changed", {}).catch(() => {});
}

/**
 * Manual v2 not-found envelope (exit 1) for the native channel CONFIG domain.
 * `CHANNEL_NOT_FOUND` here refers to a Ravi channel config record in the local
 * router DB — not to a Slack workspace channel (the `slack` domain reuses the
 * same code for that distinct resource). Config names feed `suggestions`.
 */
const log = logger.child("cli:channels");

// The shadow report is how an account earns `active`: `assertModeTransitionAllowed` reads its last verdict from here.
registerShadowVerdictLookup(shadowVerdictForModeGate);

const FORCE_MODE_DESCRIPTION =
  "Emergency: move the account to active WITHOUT a passing shadow verdict (needs --execute; the use is recorded in the command audit and the log)";

/** `--force` only previews until `--execute`: skipping the shadow verdict is never an accident. */
function forceModePreview(
  op: string,
  name: string,
  to: ChannelMode,
  force: boolean | undefined,
  execute: boolean | undefined,
  asJson: boolean | undefined,
): void {
  if (force !== true || to !== "active" || execute === true) return;
  contractDryRun(op, { action: "force-mode-active", channel: name, to, skipsShadowVerdict: true }, { asJson });
}

function failChannelNotFound(op: string, name: string, asJson?: boolean): never {
  const candidates = dbListChannels().map((channel) => channel.name);
  contractFail(op, "CHANNEL_NOT_FOUND", `Channel not found: ${name}`, {
    asJson,
    diagnostic: errorDiagnostic("No native channel config with this name exists in the local Ravi config store.", {
      operation: op,
      provider: "ravi",
      code: "LOCAL_CHANNEL_CONFIG_NOT_FOUND",
    }),
    details: {
      suggestedAction: "Check the channel config name (see suggestions; list with: ravi channels list --json)",
      suggestions: suggestSimilar(name, candidates),
    },
  });
}

function requireCredentialConnectionForChannel(
  op: string,
  provider: string,
  connection: string,
  asJson?: boolean,
): void {
  const record = getCredentialConnection(provider, connection);
  if (!record) {
    // Cross-domain not-found envelope: the referenced Credential Manager
    // connection does not exist. Suggestions carry only provider:connection
    // ids — never secret values or secret refs.
    const candidates = listCredentialConnections({ includeDisabled: true, limit: 100 }).items.map(
      (item) => `${item.provider}:${item.connection}`,
    );
    contractFail(op, "CREDENTIAL_CONNECTION_NOT_FOUND", `Credential connection not found: ${provider}:${connection}`, {
      asJson,
      diagnostic: errorDiagnostic(
        "The referenced credential connection does not exist in the local credential store.",
        {
          operation: op,
          provider,
          code: "LOCAL_CREDENTIAL_CONNECTION_NOT_FOUND",
        },
      ),
      details: {
        suggestedAction: `Add it with: ravi credentials connections add --provider ${provider} --connection ${connection}`,
        suggestions: suggestSimilar(`${provider}:${connection}`, candidates),
      },
    });
  }
  if (record.status !== "active") {
    fail(`Credential connection is not active: ${provider}:${connection}`);
  }
}

function parseEnabledValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "on", "open", "enabled"].includes(normalized)) return true;
  if (["false", "0", "off", "closed", "disabled"].includes(normalized)) return false;
  fail(`Invalid enabled value: ${value}. Valid: true, false`);
}

function isClearValue(value: string): boolean {
  return ["-", "null", "none", "undefined", ""].includes(value.trim().toLowerCase());
}

function runPm2Quiet(
  args: string[],
  options: { cwd?: string; envOverrides?: Record<string, string> } & Pm2EnvOptions = {},
): { status: number } {
  const executable = which("pm2", { PATH: process.env.PATH });
  if (!executable) return { status: 1 };
  const result = spawnSync(executable, args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf-8",
    cwd: options.cwd,
    env: buildPm2Env(options.envOverrides, { inheritPath: options.inheritPath }),
  });
  return { status: result.status ?? 1 };
}

function persistPm2ProcessList(): number {
  return runPm2Quiet(["save", "--force"]).status;
}

export { buildRunnerPm2Env };

/** PM2 delete (when an entry exists) + start from `target` + save. */
function recreateChannelRunner(
  target: DaemonRuntimeTarget,
  runnerEnv: Record<string, string>,
  asJson?: boolean,
): { status: number; saveStatus: number | null } {
  assertRuntimeReplacementPrepared();
  const args = buildChannelsPm2StartArgs({
    bundlePath: target.bundlePath,
    processes: getPm2Processes({ strict: true }),
  });
  const env = { ...runnerEnv, ...buildChannelsPm2Env() };
  // Read before the delete: the new runner keeps the PATH of the one it replaces.
  const previous = getPm2Process(CHANNELS_PM2_PROCESS_NAME);
  const inheritPath = previous?.pathEnv ?? null;
  if (previous) {
    const stopped = asJson
      ? runPm2Quiet(["delete", CHANNELS_PM2_PROCESS_NAME])
      : runPm2(["delete", CHANNELS_PM2_PROCESS_NAME]);
    if (stopped.status !== 0) fail("Failed to stop channel runner before restart");
  }

  const { status } = asJson
    ? runPm2Quiet(args, { cwd: target.cwd, envOverrides: env, inheritPath })
    : runPm2(args, env, { cwd: target.cwd, inheritPath });
  return { status, saveStatus: status === 0 ? persistPm2ProcessList() : null };
}

function publicRunnerEnv(envOverrides: Record<string, string>): Record<string, unknown> {
  return {
    slackSocketMode: true,
    consumeOutbound: envOverrides.RAVI_CHANNELS_CONSUME_OUTBOUND ?? "default",
  };
}

function serializePm2Process(process: ReturnType<typeof getPm2Process>, fallbackName: string): Record<string, unknown> {
  if (!process) {
    return {
      name: fallbackName,
      managed: false,
      running: false,
      status: "not_managed_by_pm2",
      pid: null,
      pmId: null,
      cpu: null,
      memoryBytes: null,
      memoryMb: null,
    };
  }

  return {
    name: process.name,
    managed: true,
    running: process.status === "online",
    status: process.status,
    pid: process.pid,
    pmId: process.pm_id,
    cpu: process.cpu,
    memoryBytes: process.memory,
    memoryMb: Number((process.memory / 1024 / 1024).toFixed(1)),
  };
}

type Pm2ProcessSnapshot = ReturnType<typeof getPm2Processes>[number];

function buildChannelsStatusJson(
  options: { pm2Available?: boolean; processes?: Pm2ProcessSnapshot[]; warn?: boolean } = {},
) {
  const pm2Available = options.pm2Available ?? isPm2Available();
  const processes = options.processes ?? (pm2Available ? getPm2Processes() : []);
  const channels = processes.find((process) => process.name === CHANNELS_PM2_PROCESS_NAME);
  const runtime = buildManagedRuntimeIdentity(processes, process.env.RAVI_BUNDLE ?? process.argv[1]);
  const warnings = managedRuntimeWarnings(runtime);
  // A runner on another release than its daemon is invisible to PM2 and to a healthy socket; the boot receipts show it.
  const drift = runnerReleaseWarning(inspectRunnerRelease(runtime));
  if (drift) warnings.push(drift);
  if (options.warn) for (const warning of warnings) console.warn(warning);

  return {
    pm2Available,
    processName: CHANNELS_PM2_PROCESS_NAME,
    channels: { ...serializePm2Process(channels, CHANNELS_PM2_PROCESS_NAME), ...runtime.channels },
    runtime,
    warnings,
    processes: processes.map((process) => serializePm2Process(process, process.name)),
  };
}

export type ChannelsRunnerHealthState = "ready" | "starting" | "degraded" | "unreachable" | "stopped";

export function classifyChannelRunnerHealth(snapshot: ChannelRunnerHealthSnapshot): ChannelsRunnerHealthState {
  if (!snapshot.running) return "degraded";
  if (!snapshot.outbound.infrastructureReady) return "starting";
  if (snapshot.outbound.lastError) return "degraded";
  if (snapshot.outbound.publishOutbox?.lastError && snapshot.outbound.publishOutbox.pendingCount > 0) return "degraded";

  if (snapshot.adapters.some((adapter) => ["failed", "degraded", "disconnected"].includes(adapter.status))) {
    return "degraded";
  }
  if (snapshot.adapters.some((adapter) => ["starting", "reconnecting"].includes(adapter.status))) {
    return "starting";
  }
  if (snapshot.outbound.enabled && !snapshot.outbound.consuming) return "starting";
  return "ready";
}

export async function buildChannelsLiveStatusJson(
  options: {
    pm2Available?: boolean;
    processes?: Pm2ProcessSnapshot[];
    refreshProcesses?: () => Pm2ProcessSnapshot[];
    probe?: (options: { pid: number }) => Promise<ChannelRunnerHealthProbeResult>;
    now?: () => number;
  } = {},
): Promise<Record<string, unknown>> {
  const pm2Available = options.pm2Available ?? isPm2Available();
  const processes = options.processes ?? (pm2Available ? getPm2Processes() : []);
  const refreshProcesses = options.refreshProcesses ?? (options.processes === undefined ? getPm2Processes : undefined);
  const payload = buildChannelsStatusJson({ pm2Available, processes });
  const checkedAt = options.now?.() ?? Date.now();
  const channels = processes.find((process) => process.name === CHANNELS_PM2_PROCESS_NAME);

  if (!pm2Available) {
    return {
      ...payload,
      health: { status: "stopped", reachable: false, checkedAt, reason: "pm2_unavailable" },
      runner: null,
    };
  }
  if (!channels || channels.status !== "online") {
    return {
      ...payload,
      health: { status: "stopped", reachable: false, checkedAt, reason: "not_running" },
      runner: null,
    };
  }
  if (!Number.isSafeInteger(channels.pid) || channels.pid <= 0) {
    return {
      ...payload,
      health: { status: "unreachable", reachable: false, checkedAt, reason: "invalid_pid" },
      runner: null,
    };
  }

  const result = await (options.probe ?? probeChannelRunnerHealth)({ pid: channels.pid });
  if (!result.reachable) {
    const refreshed = refreshProcesses?.();
    const refreshedChannels = refreshed?.find((process) => process.name === CHANNELS_PM2_PROCESS_NAME);
    if (refreshed && (refreshedChannels?.pid !== channels.pid || refreshedChannels?.status !== channels.status)) {
      return buildChannelsLiveStatusJson({
        ...options,
        processes: refreshed,
        refreshProcesses: undefined,
      });
    }
    return {
      ...payload,
      health: {
        status: "unreachable",
        reachable: false,
        checkedAt,
        reason: result.reason,
        ...(result.waitedMs !== undefined ? { waitedMs: result.waitedMs } : {}),
        ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
        detail: unreachableRunnerDetail(result, channels.pid),
      },
      runner: null,
    };
  }

  // A release problem makes the runner unhealthy whatever its sockets say. Drift is already in the
  // warnings (receipts alone show it); a refusal the runner reports about itself is added here.
  const release = inspectRunnerRelease(payload.runtime, result.snapshot.adapters);
  const releaseReason = runnerReleaseHealthReason(release);
  const refusal = release.state === "refused" ? runnerReleaseWarning(release) : null;
  return {
    ...payload,
    ...(refusal ? { warnings: [...payload.warnings, refusal] } : {}),
    health: {
      status: releaseReason ? "degraded" : classifyChannelRunnerHealth(result.snapshot),
      reachable: true,
      checkedAt,
      ...(releaseReason ? { reason: releaseReason } : {}),
    },
    runner: result.snapshot,
  };
}

/** `3 held (native_media_unsupported 2, ingress_failed 1)`: the count and the stable reasons, never message data. */
export function formatHeldMessages(held: {
  count: number;
  reasons: ReadonlyArray<{ reason: string; count: number }>;
}): string {
  const reasons = held.reasons.map((entry) => `${entry.reason} ${entry.count}`).join(", ");
  return `${held.count} held${reasons ? ` (${reasons})` : ""}`;
}

/**
 * What an unreachable runner means, in words. A `timeout` comes from a process PM2 still shows online that did not
 * answer in time (alive and busy, or stuck); `no_responders` means nothing listens on that process's health subject
 * (it is gone or has not subscribed yet). Neither carries anything but the PID and the wait.
 */
export function unreachableRunnerDetail(
  result: { reason: string; waitedMs?: number; attempts?: number },
  pid: number,
): string {
  switch (result.reason) {
    case "timeout": {
      const waited = result.waitedMs !== undefined ? `${result.waitedMs} ms` : "the wait";
      const tries = result.attempts !== undefined && result.attempts > 1 ? ` (${result.attempts} attempts)` : "";
      return `no answer in ${waited}${tries} from PID ${pid}, which PM2 shows online: the runner is alive but busy or stuck`;
    }
    case "no_responders":
      return `nothing listens on the health subject of PID ${pid}: the runner is gone or has not subscribed yet`;
    case "nats_unavailable":
      return "NATS is unavailable from this process: the runner's health could not be asked";
    case "pid_mismatch":
      return `the answer came from another runner than PID ${pid}`;
    default:
      return "the runner's answer could not be read";
  }
}

function requirePm2(): void {
  if (!isPm2Available()) {
    fail("PM2 not found. Install it: bun add -g pm2");
  }
}

function requireRuntimeTarget(build?: boolean): DaemonRuntimeTarget {
  const target = resolveDaemonRuntimeTarget({ build });
  if (!target) {
    fail("Could not resolve Ravi runtime bundle. Use --build from the source repo or set RAVI_BUNDLE.");
  }
  const validation = validateChannelRunnerRuntimeTarget(target);
  if (!validation.ok) fail(validation.message);
  return target;
}

export type ChannelRunnerRuntimeTargetValidation =
  | { ok: true }
  | {
      ok: false;
      message: string;
      targetBundle: string;
      daemonBundle: string | null;
    };

export function validateChannelRunnerRuntimeTarget(
  target: DaemonRuntimeTarget,
  options: { inspectRuntimeTarget?: () => CliRuntimeTargetSummary } = {},
): ChannelRunnerRuntimeTargetValidation {
  const summary = (options.inspectRuntimeTarget ?? inspectCliRuntimeTarget)();
  if (!summary.daemon.online) return { ok: true };

  const targetBundle = normalizeComparablePath(target.bundlePath) ?? target.bundlePath.toLowerCase();
  const daemonBundle = normalizeComparablePath(summary.daemon.execPath);
  if (!daemonBundle) {
    return {
      ok: false,
      targetBundle,
      daemonBundle,
      message: [
        "Cannot start channel runner because the live daemon bundle is unknown.",
        `Target bundle: ${target.bundlePath}`,
        "Run `ravi daemon status --json` and restart channels only from the daemon-authoritative runtime.",
      ].join("\n"),
    };
  }
  if (targetBundle === daemonBundle) return { ok: true };

  return {
    ok: false,
    targetBundle,
    daemonBundle,
    message: [
      "Refusing to start channel runner from a bundle that diverges from the live daemon.",
      `Target bundle: ${target.bundlePath}`,
      `Daemon bundle: ${summary.daemon.execPath ?? "-"}`,
      "Use the same repo/runtime as the live daemon, or restart the daemon first with the intended bundle.",
    ].join("\n"),
  };
}

function normalizeComparablePath(path: string | null | undefined): string | null {
  const trimmed = path?.trim();
  if (!trimmed) return null;
  try {
    return realpathSync(trimmed).toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

@Group({
  name: "channels",
  description: "Manage native Ravi channel runner",
  scope: "admin",
})
export class ChannelsCommands {
  @Command({ name: "list", description: "List configured native channels" })
  @CommandAccess({ kind: "read", resource: "channels", action: "list", risk: "low" })
  @Returns(channelsListReturnSchema)
  list(
    @Option({ flags: "--provider <provider>", description: "Filter by provider, e.g. slack" }) provider?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching channels to skip (default: 0)" }) offset?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each item" })
    fields?: string,
  ) {
    const providerFilter = provider?.trim();
    const channels = dbListChannels().filter((channel) => !providerFilter || channel.provider === providerFilter);
    const page = paginateCliItems(channels, { limit, offset });
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "channels", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: page.items.length,
      total: page.total,
      options: [providerFilter ? "--provider" : null, providerFilter],
    });
    const items = pickFields(page.items, fields);
    const payload = {
      total: page.total,
      pagination,
      channels: items,
      items,
    };
    if (asJson) printJson(payload);
    else if (page.total === 0) {
      console.log("No channels configured.");
    } else {
      for (const channel of page.items) {
        const credential = channel.credentialConnection ? ` credential=${channel.credentialConnection}` : "";
        const status = channel.enabled === false ? "disabled" : "enabled";
        const mode = channel.mode === "shadow" ? ", shadow" : "";
        console.log(`${channel.name} (${channel.provider}, ${status}${mode})${credential}`);
      }
      console.log(
        `\nTotal: ${page.total} channels (${page.items.length} returned, limit ${page.limit}, offset ${page.offset})`,
      );
      if (pagination.nextCommand) {
        console.log("Next page:");
        console.log(`  ${pagination.nextCommand}`);
      }
    }
    return payload;
  }

  @Command({ name: "show", description: "Show one configured native channel" })
  @CommandAccess({ kind: "read", resource: "channels", action: "show", risk: "low" })
  @Returns(channelConfigReturnSchema)
  show(
    @Arg("name", { description: "Channel config name" }) name: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const channel = dbGetChannel(name);
    if (!channel) failChannelNotFound("channels show", name, asJson);
    if (asJson) printJson(channel);
    else {
      console.log(`Channel: ${channel.name}`);
      console.log(`  provider: ${channel.provider}`);
      console.log(`  enabled: ${channel.enabled === false ? "false" : "true"}`);
      console.log(`  mode: ${channel.mode ?? "active"}`);
      if (channel.modeSince !== undefined) console.log(`  modeSince: ${channel.modeSince}`);
      console.log(`  credentialConnection: ${channel.credentialConnection ?? "(not set)"}`);
    }
    return channel;
  }

  // Writes only the stored verdict (the last report per channel); it starts and stops nothing.
  @Command({
    name: "shadow-report",
    description: "Compare what the native path and the reference path each saw for a channel in shadow mode",
  })
  @CommandAccess({ kind: "mutate", resource: "channels", action: "shadow-report", risk: "low" })
  @Returns(channelShadowReportReturnSchema)
  shadowReport(
    @Arg("name", { description: "Channel config name (the account being compared)" }) name: string,
    @Option({
      flags: "--since <duration>",
      description: "Only compare observations from this far back, e.g. 2h or 7d (default: everything kept, 7d)",
    })
    since?: string,
    @Option({ flags: "--min-messages <n>", description: "Matched messages required to pass (default 50)" })
    minMessages?: string,
    @Option({
      flags: "--min-groups <n>",
      description:
        "Groups with a LID participant required to pass (default 1; lower it only if groups are not supported yet)",
    })
    minGroups?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const existing = dbGetChannel(name);
    if (!existing) failChannelNotFound("channels shadow-report", name, asJson);
    const options: { windowMs?: number; minMessages?: number; minGroups?: number } = {};
    try {
      if (since !== undefined) options.windowMs = parseDurationMs(since);
      if (minMessages !== undefined) options.minMessages = parseNonNegativeInt(minMessages, "--min-messages");
      if (minGroups !== undefined) options.minGroups = parseNonNegativeInt(minGroups, "--min-groups");
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    const report = buildShadowReport(name, options);
    // The stored verdict is what lets `mode active` through; it is the last report run, with the thresholds it used.
    saveShadowVerdict(report);
    const payload = { status: "ok" as const, report };
    if (asJson) printJson(payload);
    else printShadowReport(report);
    return payload;
  }

  // Manual v2: `create` and `set` write reversible local channel CONFIG rows (create ⇄ set enabled=false, set has
  // an inverse `set` for every key) and nothing starts or stops the runner, so a plain call runs immediately. The one
  // exception is `--force` (move to `active` without a passing shadow verdict): it only previews until `--execute`.
  // `requiresConfirmation` is the declaration of that brake (the body reads `execute`).
  @Command({ name: "create", description: "Create or update a native channel config" })
  @CommandAccess({ kind: "mutate", resource: "channels", action: "create", risk: "medium", requiresConfirmation: true })
  @Returns(channelMutationReturnSchema)
  create(
    @Arg("name", { description: "Channel config name" }) name: string,
    @Option({ flags: "--provider <provider>", description: "Channel provider, e.g. slack" }) provider?: string,
    @Option({ flags: "--credential-connection <id>", description: "Credential Manager connection id" })
    credentialConnection?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--mode <mode>",
      description:
        "active (the native channel owns the account) or shadow (it observes, the reference path delivers). Default: shadow, except for a provider with no other path (slack), which is active",
    })
    mode?: string,
    @Option({
      flags: "--force",
      description: FORCE_MODE_DESCRIPTION,
    })
    force?: boolean,
    @Option({ flags: "--execute", description: "Apply a --force switch (without it --force only previews)" })
    execute?: boolean,
  ) {
    const resolvedProvider = provider?.trim();
    if (!resolvedProvider) fail("Missing --provider <provider>");
    let resolvedMode: ChannelMode | undefined;
    if (mode !== undefined) {
      try {
        resolvedMode = parseChannelMode(mode);
        forceModePreview("channels create", name, resolvedMode, force, execute, asJson);
        assertModeTransitionAllowed({ name, current: dbGetChannel(name), to: resolvedMode }, { force: force === true });
        if (force === true)
          log.warn("Channel mode forced without a passing shadow verdict", { channel: name, to: resolvedMode });
      } catch (error) {
        if (error instanceof ContractError) throw error;
        fail(error instanceof Error ? error.message : String(error));
      }
    }
    const connection = credentialConnection?.trim();
    if (connection) requireCredentialConnectionForChannel("channels create", resolvedProvider, connection, asJson);
    const channel = dbUpsertChannel({
      name,
      provider: resolvedProvider,
      ...(resolvedMode ? { mode: resolvedMode } : {}),
      credentialConnection: connection || undefined,
    });
    emitConfigChanged();
    const payload = { status: "created", channel, changedCount: 1, ...(force === true ? { forced: true } : {}) };
    if (asJson) printJson(payload);
    else console.log(`Channel configured: ${channel.name} (${channel.provider})`);
    return payload;
  }

  @Command({ name: "set", description: "Set a native channel config property" })
  @CommandAccess({ kind: "mutate", resource: "channels", action: "set", risk: "medium", requiresConfirmation: true })
  @Returns(channelMutationReturnSchema)
  set(
    @Arg("name", { description: "Channel config name" }) name: string,
    @Arg("key", {
      description:
        "Property key: provider|enabled|mode|credentialConnection|defaults, or an account setting kept on the line: agent|dmPolicy|groupPolicy|dmScope|contactIntakeMode",
    })
    key: string,
    @Arg("value", { description: "Property value, or '-' to clear nullable fields" }) value: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--force",
      description: FORCE_MODE_DESCRIPTION,
    })
    force?: boolean,
    @Option({ flags: "--execute", description: "Apply a --force switch (without it --force only previews)" })
    execute?: boolean,
  ) {
    const existing = dbGetChannel(name);
    if (!existing) failChannelNotFound("channels set", name, asJson);
    const clear = isClearValue(value);
    if (key === "provider") {
      if (clear) fail("provider cannot be cleared");
      dbUpdateChannel(name, { provider: value.trim() });
    } else if (key === "enabled") {
      if (clear) fail("enabled cannot be cleared");
      dbUpdateChannel(name, { enabled: parseEnabledValue(value) });
    } else if (key === "mode") {
      if (clear) fail("mode cannot be cleared");
      let nextMode: ChannelMode;
      try {
        nextMode = parseChannelMode(value);
        forceModePreview("channels set", name, nextMode, force, execute, asJson);
        assertModeTransitionAllowed({ name, current: existing, to: nextMode }, { force: force === true });
        if (force === true)
          log.warn("Channel mode forced without a passing shadow verdict", { channel: name, to: nextMode });
      } catch (error) {
        if (error instanceof ContractError) throw error;
        fail(error instanceof Error ? error.message : String(error));
      }
      dbUpdateChannel(name, { mode: nextMode });
    } else if (key === "credentialConnection") {
      if (clear) {
        dbUpdateChannel(name, { credentialConnection: null });
      } else {
        const connection = value.trim();
        if (!connection) fail("credentialConnection cannot be empty");
        requireCredentialConnectionForChannel("channels set", existing.provider, connection, asJson);
        dbUpdateChannel(name, { credentialConnection: connection });
      }
    } else if (key === "defaults") {
      if (clear) {
        dbUpdateChannel(name, { defaults: null });
      } else {
        try {
          const parsed = JSON.parse(value) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            fail(`defaults must be a JSON object, e.g. '{"subscriptionScope":"chat_and_thread"}'`);
          }
          // `defaults` is one object, so a new JSON replaces it whole. The account's agent and policies live under
          // `defaults.account`: a JSON that does not carry that key keeps the stored one, so switching a dispatcher flag
          // never drops the agent or turns a closed policy back into `open`. An explicit `account` in the JSON wins.
          const next = parsed as Record<string, unknown>;
          const kept = existing.defaults?.[ACCOUNT_CONFIG_DEFAULTS_KEY];
          dbUpdateChannel(name, {
            defaults:
              kept !== undefined && !(ACCOUNT_CONFIG_DEFAULTS_KEY in next)
                ? { ...next, [ACCOUNT_CONFIG_DEFAULTS_KEY]: kept }
                : next,
          });
        } catch {
          fail(`defaults must be valid JSON object, e.g. '{"subscriptionScope":"chat_and_thread"}'`);
        }
      }
    } else if (isAccountConfigKey(key)) {
      // The account's default agent and policies, for an account that has no instance row. They sit under
      // `defaults.account`, so the dispatcher flags in the same `defaults` are never touched.
      let nextDefaults: Record<string, unknown> | null;
      try {
        if (key === "agent" && !clear && !dbGetAgent(value.trim())) fail(`Agent not found: ${value.trim()}`);
        nextDefaults = patchChannelAccountDefaults(existing.defaults, key, clear ? null : value);
      } catch (error) {
        if (error instanceof ContractError) throw error;
        fail(error instanceof Error ? error.message : String(error));
      }
      dbUpdateChannel(name, { defaults: nextDefaults });
    } else {
      fail(
        "Invalid key. Valid: provider, enabled, mode, credentialConnection, defaults, agent, dmPolicy, groupPolicy, dmScope, contactIntakeMode",
      );
    }
    emitConfigChanged();
    const channel = dbGetChannel(name)!;
    const payload = {
      status: "updated",
      channel,
      changedCount: 1,
      ...(force === true && key === "mode" ? { forced: true } : {}),
    };
    if (asJson) printJson(payload);
    else console.log(`Channel updated: ${channel.name}`);
    return payload;
  }

  @Command({ name: "start", description: "Start the channel runner via PM2" })
  @CommandAccess({ kind: "mutate", resource: "channels", action: "start", risk: "high" })
  @Returns(channelsMutationReturnSchema)
  async start(
    @Option({ flags: "-b, --build", description: "Use dist bundle from source repo" }) build?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    settleThreadFenceLeftovers(getRaviStateDir());
    assertRuntimeMaintenanceInactive();
    requirePm2();
    assertRuntimeReplacementPrepared();

    // PM2 "online" alone is not liveness: a runner whose Slack Socket Mode
    // loop died keeps its PM2 entry. Probe the PID-scoped health subject and
    // bounce a stale runner instead of reporting it as already running.
    const decision = await inspectManagedChannelRunner();
    if (decision.action === "already_running") {
      const payload = {
        action: "start" as const,
        changed: false,
        reason: "already_running",
        status: buildChannelsStatusJson({ warn: !asJson }),
      };
      if (asJson) printJson(payload);
      else console.log("Channel runner is already running");
      return payload;
    }
    if (decision.action === "unconfirmed") {
      fail(
        [
          `Channel runner PM2 process is online (PID ${decision.pid}) but its health could not be confirmed (${decision.reason}).`,
          "Refusing to report it as running. Check `ravi daemon status`, then `ravi channels status`, or force it with `ravi channels restart`.",
        ].join("\n"),
      );
    }

    const target = requireRuntimeTarget(build);
    const runnerEnv = buildRunnerPm2Env();

    if (decision.action === "bounce") {
      const reason = `stale_${decision.reason}`;
      const { status, saveStatus } = recreateChannelRunner(target, runnerEnv, asJson);
      const payload = {
        action: "start" as const,
        changed: status === 0 && saveStatus === 0,
        pm2Status: status,
        reason,
        ...(decision.pid !== null ? { previousPid: decision.pid } : {}),
        target,
        runnerEnv: publicRunnerEnv(runnerEnv),
        status: buildChannelsStatusJson({ warn: !asJson }),
      };
      if (asJson) printJson(payload);
      if (status !== 0) fail("Failed to restart stale channel runner");
      if (saveStatus !== 0) fail("Stale channel runner restarted, but failed to save the PM2 process list");
      if (!asJson) {
        console.log(
          `Channel runner was online but not responding (${decision.reason}${decision.pid !== null ? `, PID ${decision.pid}` : ""}); restarted via PM2`,
        );
      }
      return payload;
    }

    const args = buildChannelsPm2StartArgs({
      bundlePath: target.bundlePath,
      processes: getPm2Processes({ strict: true }),
    });
    const env = { ...runnerEnv, ...buildChannelsPm2Env() };
    const { status } = asJson
      ? runPm2Quiet(args, { cwd: target.cwd, envOverrides: env })
      : runPm2(args, env, { cwd: target.cwd });
    const payload = {
      action: "start" as const,
      changed: status === 0,
      pm2Status: status,
      target,
      runnerEnv: publicRunnerEnv(runnerEnv),
      status: buildChannelsStatusJson({ warn: !asJson }),
    };

    if (asJson) {
      printJson(payload);
      if (status !== 0) fail("Failed to start channel runner");
      return payload;
    }
    if (status === 0) console.log("Channel runner started via PM2");
    else fail("Failed to start channel runner");
    return payload;
  }

  @Command({ name: "stop", description: "Stop the channel runner" })
  @CommandAccess({ kind: "mutate", resource: "channels", action: "stop", risk: "medium" })
  @Returns(channelsMutationReturnSchema)
  stop(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    requirePm2();

    if (!isPm2ProcessRunning(CHANNELS_PM2_PROCESS_NAME)) {
      const payload = {
        action: "stop" as const,
        changed: false,
        reason: "not_running",
        status: buildChannelsStatusJson({ warn: !asJson }),
      };
      if (asJson) printJson(payload);
      else console.log("Channel runner is not running");
      return payload;
    }

    const { status } = asJson
      ? runPm2Quiet(["delete", CHANNELS_PM2_PROCESS_NAME])
      : runPm2(["delete", CHANNELS_PM2_PROCESS_NAME]);
    const payload = {
      action: "stop" as const,
      changed: status === 0,
      pm2Status: status,
      status: buildChannelsStatusJson({ warn: !asJson }),
    };
    if (asJson) {
      printJson(payload);
      if (status !== 0) fail("Failed to stop channel runner");
      return payload;
    }
    if (status === 0) console.log("Channel runner stopped");
    else fail("Failed to stop channel runner");
    return payload;
  }

  @Command({ name: "restart", description: "Restart the channel runner" })
  @CommandAccess({ kind: "mutate", resource: "channels", action: "restart", risk: "high" })
  @Returns(channelsMutationReturnSchema)
  restart(
    @Option({ flags: "-b, --build", description: "Use dist bundle from source repo" }) build?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    settleThreadFenceLeftovers(getRaviStateDir());
    assertRuntimeMaintenanceInactive();
    requirePm2();
    const runnerEnv = buildRunnerPm2Env();
    const target = requireRuntimeTarget(build);

    const { status, saveStatus } = recreateChannelRunner(target, runnerEnv, asJson);
    const payload = {
      action: "restart" as const,
      changed: status === 0 && saveStatus === 0,
      pm2Status: status,
      target,
      runnerEnv: publicRunnerEnv(runnerEnv),
      status: buildChannelsStatusJson({ warn: !asJson }),
    };
    if (asJson) {
      printJson(payload);
      if (status !== 0) fail("Failed to restart channel runner");
      if (saveStatus !== 0) fail("Channel runner restarted, but failed to save the PM2 process list");
      return payload;
    }
    if (status !== 0) fail("Failed to restart channel runner");
    if (saveStatus !== 0) fail("Channel runner restarted, but failed to save the PM2 process list");
    console.log("Channel runner restarted and PM2 startup state saved");
    return payload;
  }

  @Command({ name: "status", description: "Show channel runner status" })
  @CommandAccess({ kind: "read", resource: "channels", action: "status", risk: "low" })
  @Returns(channelsStatusReturnSchema)
  async status(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    const payload = await buildChannelsLiveStatusJson();
    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log("\nRavi Channels Status");
    console.log("--------------------");
    if (!payload.pm2Available) {
      console.log("  PM2 not installed. Install: bun add -g pm2");
      return payload;
    }
    const channels = payload.channels as Record<string, unknown>;
    console.log(
      `  ${CHANNELS_PM2_PROCESS_NAME}: ${String(channels.status)}${channels.pid ? ` (PID ${channels.pid})` : ""}`,
    );
    console.log(`  running: ${channels.runningVersion ?? "unknown"}  disk: ${channels.diskVersion ?? "unknown"}`);
    console.log(`  stale: ${channels.stale}  code: ${channels.codeStale}  env: ${channels.envStale}`);
    if (typeof channels.startedAt === "number") console.log(`  started: ${new Date(channels.startedAt).toISOString()}`);
    for (const warning of payload.warnings as string[]) console.warn(warning);
    const health = payload.health as Record<string, unknown>;
    console.log(`  health: ${String(health.status)}${health.reason ? ` (${String(health.reason)})` : ""}`);
    if (typeof health.detail === "string") console.log(`    ${health.detail}`);
    const runner = payload.runner as ChannelRunnerHealthSnapshot | null;
    for (const adapter of runner?.adapters ?? []) {
      const why = [adapter.reason, adapter.detail].filter(Boolean).join(": ");
      const held = adapter.held && adapter.held.count > 0 ? ` · ${formatHeldMessages(adapter.held)}` : "";
      console.log(`  ${adapter.id}: ${adapter.status}${why ? ` (${why})` : ""}${held}`);
    }
    return payload;
  }

  @Command({ name: "logs", description: "Show channel runner PM2 logs" })
  @CommandAccess({ kind: "read", resource: "channels", action: "logs", risk: "low" })
  @CliOnly()
  logs(@Option({ flags: "--lines <n>", description: "Number of log lines", defaultValue: "100" }) lines?: string) {
    requirePm2();
    return runPm2(["logs", CHANNELS_PM2_PROCESS_NAME, "--lines", lines ?? "100"]);
  }

  @Command({ name: "run", description: "Run channel runner in foreground (used by PM2)" })
  @CommandAccess({ kind: "mutate", resource: "channels", action: "run", risk: "high" })
  @Scope("open")
  @Entrypoint({ control: "ravi channels status, ravi channels restart" })
  async run() {
    await runChannelRunnerFromEnv();
  }

  @Command({ name: "probe", description: "Start channel runner infrastructure and print foreground status" })
  @CommandAccess({ kind: "mutate", resource: "channels", action: "probe", risk: "high" })
  @Returns(channelsRunStatusReturnSchema)
  async probe(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    const runner = new ChannelRunner({ consumeOutbound: false });
    try {
      await runner.start();
      const payload = runner.status();
      if (asJson) printJson(payload);
      else {
        console.log("\nChannel runner probe");
        console.log(`  running: ${payload.running ? "yes" : "no"}`);
        console.log(`  outbound stream: ${payload.outbound.stream}`);
        console.log(`  outbound consumer: ${payload.outbound.consumer}`);
        console.log(`  adapters: ${payload.adapters.length}`);
      }
      return payload;
    } finally {
      await runner.stop();
    }
  }
}
