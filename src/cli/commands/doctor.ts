import {
  displayRuntimeCredentialIdentifier,
  displayRuntimeCredentialLabel,
  displayRuntimeCredentialText,
} from "../../runtime/credential-label.js";
import { type DiskThresholds, classifyDiskFree, resolveDiskThresholds } from "../../runtime/disk-space.js";
import {
  type MeasuredStorageArea,
  type RetentionCandidate,
  countRetentionCandidates,
  measureStorageAreas,
  storageAreas,
} from "../../runtime/storage-usage.js";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SQLQueryBindings } from "bun:sqlite";
import { checkAppManifests, discoverAppManifests } from "../../apps/service.js";
import { type NoOwnerState, noOwnerNotice, observeNoOwner } from "../../permissions/source/no-owner.js";
import {
  DEFAULT_PERMISSION_PROVIDER_IDS,
  PERMISSION_PROVIDER_IDS_SETTING,
  PINNED_PERMISSION_PROVIDER_ID,
  getConfiguredCapabilityMaterializers,
  getConfiguredPermissionProviders,
} from "../../permissions/provider-registry.js";
import {
  agentContactSandboxMode,
  getAgentRuntimePermissionsConfigFromDefaults,
  isToolOrExecCapability,
} from "../../permissions/agent-default-capabilities-provider.js";
import { isUnknownContactSandboxValue } from "../../permissions/contact-sandbox-mode.js";
import type { AgentConfig } from "../../router/types.js";
import { resolveAgentRuntimeDefaultProvider } from "../../runtime/agent-session-runtime-sync.js";
import {
  authorizePermission,
  localOperatorCan,
  materializeSubjectCapabilities,
} from "../../permissions/provider-runtime.js";
import { askResourceSourceOrRefuse } from "../../permissions/source/resource-ask.js";
import { inspectAgentInstructionFiles, type AgentInstructionState } from "../../runtime/agent-instructions.js";
import {
  inspectExecutionPlane,
  looksLikeRaviSourceTree,
  type ExecutionPlaneSnapshot,
} from "../../isolation/execution-plane.js";
import {
  ensureCodexBashHookConfig,
  inspectCodexHookConfig,
  RAVI_CODEX_BASH_HOOK_COMMAND,
  RAVI_CODEX_BASH_HOOK_MATCHER,
  RAVI_CODEX_LEGACY_TOOL_HOOK_COMMAND,
} from "../../runtime/codex-hooks.js";
import {
  DEFAULT_RUNTIME_PROVIDER_ID,
  getRuntimeCompatibilityIssues,
  listRegisteredRuntimeProviderIds,
} from "../../runtime/provider-registry.js";
import type { RuntimeCompatibilityIssue, RuntimeProviderId } from "../../runtime/types.js";
import {
  dbGetAgent,
  dbListAgents,
  dbListChannels,
  dbListInstances,
  dbListRoutes,
  getDb,
  getDefaultAgentId,
  getRaviDbPath,
} from "../../router/router-db.js";
import { probeChannelRunnerHealth, type ChannelAdapterHealth } from "../../channels/health.js";
import { listHeldMessageSummaries, type ChannelHeldMessagesSummary } from "../../channels/held-messages.js";
import { inspectNativeChannelRuntime, type NativeChannelRuntimeSnapshot } from "../../channels/native-readiness.js";
import {
  type AgentContactIdentityConflict,
  listAgentContactIdentityConflicts,
  listRetiredAgentPlatformIdentities,
  type PlatformIdentity,
} from "../../contacts.js";
import { inspectRuntimeCredentialPools, type RuntimeCredentialPoolInspection } from "../../runtime/credential-pool.js";
import { classifyRejectedCredentialReason, formatDuration } from "../../runtime/credential-unavailable.js";
import { describeRunnerRelease, inspectRunnerRelease } from "../../channels/runner-release-status.js";
import { buildManagedRuntimeIdentity, type ManagedRuntimeIdentity } from "../../managed-runtime.js";
import { CHANNELS_PM2_PROCESS_NAME, getPm2Process, getPm2Processes, isPm2Available } from "../../pm2.js";
import {
  currentCliOnlyCommands,
  currentWeakPublicReturnCommands,
} from "../../sdk/client-codegen/return-schema-quality.js";
import { listTaskAutomations } from "../../tasks/index.js";
import { getRaviStateDir } from "../../utils/paths.js";
import { getRegistry, type RegistrySnapshot } from "../registry-snapshot.js";
import { inspectCliRuntimeTarget, type CliRuntimeTargetSummary } from "../runtime-target.js";
import { dbListCronJobs } from "../../cron/cron-db.js";
import { dbListTriggers } from "../../triggers/triggers-db.js";
import { resolveCronTarget, type CronTargetState } from "../../cron/target-resolver.js";
import { resolveSession } from "../../router/sessions.js";
import { inspectOutsideReachableExec, agentHasNoExec } from "../../knowledge/safety/exposure.js";
import { redactDiagnosticText } from "../../utils/error-diagnostic.js";
import { knowledgeSettings } from "../../knowledge/settings.js";
import { resolveOwnerDirectTarget } from "../../knowledge/owner.js";
import { codexKnowledgeParityHolds } from "../../permissions/codex-knowledge-parity.js";
import { listSubscriptions } from "../../inbox/inbox-db.js";
import { deriveSourceFromSessionKey } from "../../router/session-key.js";
import {
  isRiskyNatsExposure,
  natsExposureLogData,
  probeNatsExposure,
  resolveNatsUrl,
  type NatsExposureReport,
} from "../../security/nats-exposure.js";
import {
  isRiskyOmniDbAuth,
  omniDatabaseUrlFromConfig,
  probeOmniDatabaseAuth,
  type OmniDbAuthReport,
} from "../../security/omni-db-auth.js";
import { readOmniConfig } from "../../omni-config.js";
import { inspectStateDirPermissions } from "../../security/state-dir-permissions.js";
import {
  findShellAutomationsInAgentWorkspaces,
  type ShellAutomationLike,
} from "../../automation/shell-workspace-exposure.js";
import {
  discoverNativeMcpEntries,
  findUnregisteredNativeMcpEntries,
  type McpImportRegisteredView,
} from "../../mcp/import.js";
import { mcpImportAgentsOf } from "../../mcp/import-agents.js";
import type { McpImportAgent } from "../../mcp/import.js";
import {
  CODEX_MANAGED_CONFIG_PATH,
  CODEX_SYSTEM_CONFIG_PATH,
  CodexMcpIsolationError,
  collectCodexMcpConfigSources,
  isCodexOverridableMcpKey,
} from "../../runtime/codex-mcp-isolation.js";

export type DoctorSeverity = "error" | "warn" | "info";
export type DoctorCheckStatus = "pass" | "fail" | "skip";

export interface DoctorEvidence {
  label: string;
  value?: string | number | boolean | null;
  entity?: {
    type: string;
    id?: string;
    name?: string;
  };
  source?: string;
}

export interface DoctorFinding {
  id: string;
  severity: DoctorSeverity;
  domain: string;
  title: string;
  summary: string;
  evidence: DoctorEvidence[];
  fixHint?: string;
  data?: Record<string, unknown>;
}

export interface DoctorCheck {
  id: string;
  domain: string;
  title: string;
  status: DoctorCheckStatus;
  severity: DoctorSeverity;
  findings: string[];
  durationMs: number;
  data?: Record<string, unknown>;
}

export interface DoctorRuntimeSnapshot {
  version?: string;
  branch?: string;
  commit?: string;
  dirty?: boolean;
  cwd?: string;
  daemon?: {
    online?: boolean;
    version?: string;
    pid?: number;
    memoryMb?: number;
    cpuPercent?: number;
  };
  database?: {
    path?: string;
    schemaVersion?: string;
    migrationsKnown?: boolean;
  };
}

export interface DoctorReport {
  generatedAt: string;
  ok: boolean;
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    checks: {
      total: number;
      passed: number;
      failed: number;
      skipped: number;
    };
    domains: Record<
      string,
      {
        errors: number;
        warnings: number;
        infos: number;
        totalChecks: number;
        failedChecks: number;
        skippedChecks: number;
      }
    >;
  };
  runtime: DoctorRuntimeSnapshot;
  findings: DoctorFinding[];
  checks: DoctorCheck[];
}

type LegacyDoctorCheckStatus = "ok" | "warn" | "fail" | "skip";

interface LegacyDoctorCheck {
  id: string;
  title: string;
  status: LegacyDoctorCheckStatus;
  summary: string;
  domain?: string;
  severity?: DoctorSeverity;
  details?: string[];
  fixHint?: string;
  data?: Record<string, unknown>;
  durationMs?: number;
}

type GitInfo = {
  branch?: string;
  commit?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
};

type QueryRows = <T extends Record<string, unknown>>(sql: string, params?: SQLQueryBindings[]) => T[];

export interface DiskUsageStat {
  totalBytes: number;
  freeBytes: number;
  deviceId?: number;
}

export interface DiskProbeResult {
  ok: boolean;
  error?: string;
}

type DoctorDeps = {
  listShellAutomations?: () => ShellAutomationLike[];
  inspectCliRuntimeTarget: (instanceName?: string | null) => CliRuntimeTargetSummary;
  getRaviStateDir: () => string;
  getRaviDbPath: () => string;
  dbListAgents: typeof dbListAgents;
  dbListInstances: typeof dbListInstances;
  dbListRoutes: typeof dbListRoutes;
  getDefaultAgentId: typeof getDefaultAgentId;
  inspectAgentInstructionFiles: typeof inspectAgentInstructionFiles;
  listTaskAutomations: typeof listTaskAutomations;
  getRuntimeCompatibilityIssues: (
    provider: RuntimeProviderId,
    request: {
      toolAccessMode?: "restricted" | "unrestricted";
      requiresMcpServers?: boolean;
      requiresRemoteSpawn?: boolean;
    },
  ) => RuntimeCompatibilityIssue[];
  listRegisteredRuntimeProviderIds: typeof listRegisteredRuntimeProviderIds;
  inspectExecutionPlane: (input?: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    stateDir?: string;
    exists?: (path: string) => boolean;
  }) => ExecutionPlaneSnapshot;
  getConfiguredPermissionProviders: typeof getConfiguredPermissionProviders;
  getConfiguredCapabilityMaterializers: typeof getConfiguredCapabilityMaterializers;
  authorizePermission: typeof authorizePermission;
  localOperatorCan: typeof localOperatorCan;
  materializeSubjectCapabilities: typeof materializeSubjectCapabilities;
  checkAppManifests: typeof checkAppManifests;
  /** Whether the installation has an owner, and the clock of the grace period (spec permissions/owner-claim). */
  observeOwnerPresence: () => NoOwnerState;
  discoverAppManifests: typeof discoverAppManifests;
  getRegistry: typeof getRegistry;
  currentWeakPublicReturnCommands: typeof currentWeakPublicReturnCommands;
  currentCliOnlyCommands: typeof currentCliOnlyCommands;
  queryRows: QueryRows;
  listSpecFiles: () => string[];
  listSkillFiles: () => string[];
  getGitInfo: () => GitInfo;
  dbListCronJobs: typeof dbListCronJobs;
  dbGetAgent: typeof dbGetAgent;
  resolveSession: typeof resolveSession;
  deriveSourceFromSessionKey: typeof deriveSourceFromSessionKey;
  exists: (path: string) => boolean;
  readFile: (path: string) => string;
  readDir: (path: string) => Dirent[];
  homeDir: () => string;
  /** `$CODEX_HOME`, or null for the default `~/.codex`. */
  codexHome: () => string | null;
  /** Codex's system and managed configuration files, which every Codex session loads. */
  codexSystemConfigPaths: () => { system: string; managed: string };
  /** The operating system the daemon host runs (`process.platform`). */
  platform: () => NodeJS.Platform;
  cwd: () => string;
  now: () => Date;
  tempDir: () => string;
  statDisk: (path: string) => DiskUsageStat | null;
  probeDir: (path: string) => DiskProbeResult;
  /** The configured disk bands (`disk.warn_free_gib`, `disk.critical_free_gib`). */
  diskThresholds: () => DiskThresholds;
  /** What uses the disk, measured only when the state disk is out of the ok band. */
  measureStorage: (stateDir: string) => Promise<DoctorStorageReport>;
  probeNatsExposure: () => Promise<NatsExposureReport>;
  /** Whether Omni's own database logs Omni's user in without a password. */
  probeOmniDatabaseAuth: () => Promise<OmniDbAuthReport>;
  inspectStateDirPermissions: typeof inspectStateDirPermissions;
  inspectOutsideReachableExec: typeof inspectOutsideReachableExec;
  knowledgeSettings: typeof knowledgeSettings;
  resolveOwnerDirectTarget: () => ReturnType<typeof resolveOwnerDirectTarget>;
  agentHasNoExec: (agentId: string) => boolean;
  codexKnowledgeParityHolds: typeof codexKnowledgeParityHolds;
  listInboxSubscriptions: (opts?: { enabledOnly?: boolean }) => unknown[];
  inspectNativeChannelRuntime: () => NativeChannelRuntimeSnapshot;
  /** Each runtime provider's managed credential pool, read-only. */
  inspectRuntimeCredentialPools: () => RuntimeCredentialPoolInspection[];
  listRetiredAgentPlatformIdentities: () => PlatformIdentity[];
  listAgentContactIdentityConflicts: () => AgentContactIdentityConflict[];
  /** What each channel line holds (answered `retry`, not accepted since), read from the store, not from the runner. */
  listHeldMessageSummaries: () => HeldMessageSummaryRow[];
  /** The daemon and the channel runner as PM2 and their boot receipts show them; null when PM2 is unavailable. */
  inspectManagedRuntime: () => Pick<ManagedRuntimeIdentity, "daemon" | "channels"> | null;
  /** The adapter health the runner with this PM2 PID reports over NATS; null when it does not answer. */
  probeChannelRunnerAdapters: (pid: number) => Promise<readonly ChannelAdapterHealth[] | null>;
};

export interface InspectDoctorOptions {
  domain?: string | null;
  /** Async NATS probe result; inspectDoctor is synchronous, so runDoctor probes first. */
  natsExposure?: NatsExposureReport | null;
  /** Async probe of Omni's database authentication, for the same reason. */
  omniDbAuth?: OmniDbAuthReport | null;
  /** The runner's adapter health, probed by runDoctor for the same reason. */
  runnerAdapters?: readonly ChannelAdapterHealth[] | null;
  /** The PM2 read runDoctor already made to find the runner's PID, so the check and the probe agree and PM2 is read once. */
  managedRuntime?: ReturnType<DoctorDeps["inspectManagedRuntime"]>;
  /** What uses the disk, measured by runDoctor only when the state disk is short. */
  storage?: DoctorStorageReport | null;
}

export interface DoctorStorageReport {
  areas: MeasuredStorageArea[];
  retentionCandidates: RetentionCandidate[];
}

export interface RunDoctorOptions extends InspectDoctorOptions {
  json?: boolean;
  full?: boolean;
  strict?: boolean;
  setExitCode?: boolean;
}

const DEFAULT_DEPS: DoctorDeps = {
  listShellAutomations: () => [
    ...dbListCronJobs().map((job) => ({
      kind: "cron" as const,
      id: job.id,
      name: job.name,
      enabled: job.enabled,
      shellCommand: job.shellCommand,
    })),
    ...dbListTriggers().map((trigger) => ({
      kind: "trigger" as const,
      id: trigger.id,
      name: trigger.name,
      enabled: trigger.enabled,
      shellCommand: trigger.shellCommand,
    })),
  ],
  inspectCliRuntimeTarget,
  getRaviStateDir,
  getRaviDbPath,
  dbListAgents,
  dbListInstances,
  dbListRoutes,
  getDefaultAgentId,
  inspectAgentInstructionFiles,
  listTaskAutomations,
  getRuntimeCompatibilityIssues,
  listRegisteredRuntimeProviderIds,
  inspectExecutionPlane,
  getConfiguredPermissionProviders,
  getConfiguredCapabilityMaterializers,
  authorizePermission,
  localOperatorCan,
  materializeSubjectCapabilities,
  checkAppManifests,
  observeOwnerPresence: observeNoOwner,
  discoverAppManifests,
  getRegistry,
  currentWeakPublicReturnCommands,
  currentCliOnlyCommands,
  queryRows: <T extends Record<string, unknown>>(sql: string, params: SQLQueryBindings[] = []) =>
    getDb()
      .prepare(sql)
      .all(...params) as T[],
  listSpecFiles: () => listFilesUnder(join(process.cwd(), ".ravi", "specs"), "SPEC.md"),
  listSkillFiles: () => [
    ...listFilesUnder(join(process.cwd(), "src", "plugins", "internal"), "SKILL.md"),
    ...listFilesUnder(join(process.cwd(), "src", "skills"), "SKILL.md"),
  ],
  getGitInfo: () => readGitInfo(process.cwd()),
  dbListCronJobs,
  dbGetAgent,
  resolveSession,
  deriveSourceFromSessionKey,
  exists: existsSync,
  readFile: (path: string) => readFileSync(path, "utf8"),
  readDir: (path: string) => readdirSync(path, { withFileTypes: true }),
  homeDir: homedir,
  codexHome: () => process.env.CODEX_HOME?.trim() || null,
  codexSystemConfigPaths: () => ({ system: CODEX_SYSTEM_CONFIG_PATH, managed: CODEX_MANAGED_CONFIG_PATH }),
  platform: () => process.platform,
  cwd: () => process.cwd(),
  now: () => new Date(),
  tempDir: () => tmpdir(),
  statDisk: defaultStatDisk,
  probeDir: defaultProbeDir,
  diskThresholds: () => resolveDiskThresholds(),
  measureStorage: async (stateDir: string) => ({
    areas: await measureStorageAreas(storageAreas(stateDir), { timeoutMs: 20_000 }),
    retentionCandidates: countRetentionCandidates(stateDir),
  }),
  probeNatsExposure: () => probeNatsExposure(resolveNatsUrl()),
  probeOmniDatabaseAuth: () => probeOmniDatabaseAuth(omniDatabaseUrlFromConfig(readOmniConfig())),
  inspectStateDirPermissions,
  inspectOutsideReachableExec,
  knowledgeSettings,
  resolveOwnerDirectTarget: () => resolveOwnerDirectTarget(),
  agentHasNoExec: (agentId: string) => agentHasNoExec(agentId),
  codexKnowledgeParityHolds,
  listInboxSubscriptions: listSubscriptions,
  inspectNativeChannelRuntime: () =>
    inspectNativeChannelRuntime({
      listChannels: dbListChannels,
      runnerStatus: () => (isPm2Available() ? (getPm2Process(CHANNELS_PM2_PROCESS_NAME)?.status ?? "missing") : null),
    }),
  inspectRuntimeCredentialPools: () => inspectRuntimeCredentialPools(),
  listRetiredAgentPlatformIdentities: () => listRetiredAgentPlatformIdentities(),
  listAgentContactIdentityConflicts: () => listAgentContactIdentityConflicts(),
  listHeldMessageSummaries: () => listHeldMessageSummaries(),
  inspectManagedRuntime: () =>
    isPm2Available()
      ? buildManagedRuntimeIdentity(getPm2Processes({ strict: true }), process.env.RAVI_BUNDLE ?? process.argv[1])
      : null,
  probeChannelRunnerAdapters: probeRunnerAdapters,
};

async function probeRunnerAdapters(pid: number): Promise<readonly ChannelAdapterHealth[] | null> {
  const result = await probeChannelRunnerHealth({ pid });
  return result.reachable ? result.snapshot.adapters : null;
}

function defaultStatDisk(path: string): DiskUsageStat | null {
  try {
    const stats = statfsSync(path);
    const blockSize = Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * blockSize;
    const freeBytes = Number(stats.bavail) * blockSize;
    if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes)) return null;
    let deviceId: number | undefined;
    try {
      deviceId = Number(statSync(path).dev);
      if (!Number.isFinite(deviceId)) deviceId = undefined;
    } catch {
      deviceId = undefined;
    }
    return { totalBytes, freeBytes, ...(deviceId !== undefined ? { deviceId } : {}) };
  } catch {
    return null;
  }
}

function defaultProbeDir(path: string): DiskProbeResult {
  // Read-only smoke test: create and immediately remove a minimal temp file to
  // confirm the directory is writable and can allocate space. Never touches
  // pre-existing files.
  let probe: string | undefined;
  try {
    probe = mkdtempSync(join(path, ".ravi-doctor-probe-"));
    const file = join(probe, "probe");
    writeFileSync(file, "ok");
    rmSync(probe, { recursive: true, force: true });
    probe = undefined;
    return { ok: true };
  } catch (error) {
    if (probe) {
      try {
        rmSync(probe, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const SEVERITY_LABEL: Record<DoctorSeverity, string> = {
  error: "ERROR",
  warn: "WARN",
  info: "INFO",
};

const INSTRUCTION_STATE_SEVERITY: Record<AgentInstructionState, LegacyDoctorCheckStatus> = {
  "agents-canonical": "ok",
  "agents-only": "warn",
  "claude-only": "fail",
  "legacy-claude-canonical": "warn",
  "duplicated-custom": "warn",
  "divergent-custom-both": "fail",
  "missing-both": "fail",
  "agents-bridge-only": "fail",
  "claude-bridge-only": "fail",
  "double-bridge": "fail",
};

const MUTATING_VERBS = new Set([
  "add",
  "approve",
  "archive",
  "assign",
  "attach",
  "block",
  "clear",
  "comment",
  "create",
  "cleanup",
  "delete",
  "demote",
  "deny",
  "detach",
  "disable",
  "dispatch",
  "done",
  "enable",
  "execute",
  "fail",
  "grant",
  "import",
  "init",
  "link",
  "merge",
  "mute",
  "push",
  "promote",
  "prune",
  "refresh",
  "recompute",
  "reject",
  "remove",
  "rename",
  "reply",
  "reset",
  "resume",
  "restart",
  "revoke",
  "run",
  "seed",
  "send",
  "set",
  "start",
  "stop",
  "sync",
  "tag",
  "trigger",
  "unlink",
  "unmute",
  "unarchive",
  "untag",
  "update",
  "upsert",
  "write",
]);

const READ_COMMAND_ACCESS_MUTATION_ALLOWLIST = new Set([
  // This command only renders the plan for a policy materialization and never writes.
  "permissions.policies.dry-run",
  // This command only evaluates metadata.send_window and never sends or writes.
  "crm.pipeline.policy.send-window-check",
]);

export function inspectDoctor(overrides: Partial<DoctorDeps> = {}, options: InspectDoctorOptions = {}): DoctorReport {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const checks: LegacyDoctorCheck[] = [];

  const runtimeTarget = deps.inspectCliRuntimeTarget();
  const stateDir = deps.getRaviStateDir();
  const raviDbPath = deps.getRaviDbPath();
  const insightsDbPath = join(stateDir, "insights.db");
  const codexHooksPath = join(deps.homeDir(), ".codex", "hooks.json");

  addCheck(checks, () => buildDaemonCheck(runtimeTarget, deps));
  addCheck(checks, () => buildIsolationCheck(deps));
  addCheck(checks, () => buildRuntimeMatchCheck(runtimeTarget));
  addCheck(checks, () => buildDaemonCwdCheck(runtimeTarget));
  addCheck(checks, () => buildStateDirCheck(stateDir, deps));
  addCheck(checks, () => buildStateDirPermissionsCheck(stateDir, deps));
  addCheck(checks, () => buildNatsExposureCheck(options.natsExposure ?? null));
  addCheck(checks, () => buildOmniDbAuthCheck(options.omniDbAuth ?? null));
  addCheck(checks, () => buildDiskSpaceCheck(stateDir, deps, options.storage));
  addCheck(checks, () => buildRaviDbCheck(raviDbPath, deps));
  addCheck(checks, () => buildInsightsDbCheck(insightsDbPath, deps));
  addCheck(checks, () => buildProviderCompatibilityCheck(deps));
  addCheck(checks, () => buildGitRuntimeCheck(deps));

  const raviDbExists = deps.exists(raviDbPath);
  if (!raviDbExists) {
    addStaticChecks(checks, [
      {
        id: "instances.main",
        title: "Main instance",
        status: "fail",
        summary: "cannot inspect instances because ravi.db is missing",
        details: [raviDbPath],
        fixHint: "restore or initialize ~/.ravi/ravi.db before relying on runtime routing",
        data: { dbPath: raviDbPath },
      },
      {
        id: "runtime.schema_missing",
        domain: "runtime",
        title: "Runtime schema",
        status: "fail",
        summary: "cannot inspect runtime schema because ravi.db is missing",
        details: [raviDbPath],
        fixHint: "restore or initialize ~/.ravi/ravi.db before relying on runtime health checks",
        data: { dbPath: raviDbPath },
      },
      {
        id: "runtime.migration_unverifiable",
        domain: "runtime",
        title: "Runtime migration state",
        status: "fail",
        severity: "warn",
        summary: "cannot verify migration state because ravi.db is missing",
        details: [raviDbPath],
        fixHint: "restore or initialize ~/.ravi/ravi.db, then rerun `ravi doctor`",
        data: { dbPath: raviDbPath },
      },
      {
        id: "agents.registered",
        title: "Registered agents",
        status: "fail",
        summary: "cannot inspect agents because ravi.db is missing",
        details: [raviDbPath],
        fixHint: "restore or initialize ~/.ravi/ravi.db before inspecting workspace health",
        data: { dbPath: raviDbPath },
      },
      {
        id: "agents.instructions",
        title: "AGENTS-first workspaces",
        status: "fail",
        summary: "cannot inspect workspace instructions because ravi.db is missing",
        details: [raviDbPath],
        fixHint: "restore or initialize ~/.ravi/ravi.db, then run `ravi agents sync-instructions --all` if needed",
        data: { dbPath: raviDbPath },
      },
      {
        id: "tasks.automations",
        title: "Task automations substrate",
        status: "fail",
        summary: "cannot inspect task automations because ravi.db is missing",
        details: [raviDbPath],
        fixHint: "restore or initialize ~/.ravi/ravi.db before relying on task automations",
        data: { dbPath: raviDbPath },
      },
    ]);
  } else {
    let agents: ReturnType<typeof dbListAgents> | null = null;
    let instances: ReturnType<typeof dbListInstances> | null = null;
    let routes: ReturnType<typeof dbListRoutes> | null = null;

    addCheck(checks, () => {
      instances = deps.dbListInstances();
      return buildMainInstanceCheck(instances);
    });

    addCheck(checks, () => {
      agents = deps.dbListAgents();
      return buildRegisteredAgentsCheck(agents);
    });
    addCheck(checks, () => {
      if (!agents) agents = deps.dbListAgents();
      return buildAgentVisibilityMigrationCheck(agents, deps);
    });

    addCheck(checks, () => {
      if (!agents) {
        agents = deps.dbListAgents();
      }
      return buildAgentInstructionCheck(agents, deps);
    });

    addCheck(checks, () => {
      if (!agents) agents = deps.dbListAgents();
      return buildContactSandboxCheck(agents);
    });

    addCheck(checks, () => buildOwnerPresenceCheck(deps.observeOwnerPresence));

    addCheck(checks, () => buildTaskAutomationsCheck(deps));
    addCheck(checks, () => buildCronTargetsCheck(deps));
    addCheck(checks, () => buildRuntimeSchemaCheck(deps));
    addCheck(checks, () => buildRuntimeMigrationCheck(deps));
    addCheck(checks, () => {
      if (!agents) agents = deps.dbListAgents();
      if (!instances) instances = deps.dbListInstances();
      routes = deps.dbListRoutes();
      return buildRouteIntegrityCheck(routes, agents, instances);
    });
    addCheck(checks, () => buildSessionIntegrityCheck(deps));
    addCheck(checks, () => buildChatRouteCoverageCheck(deps));
    addCheck(checks, () => {
      if (!instances) instances = deps.dbListInstances();
      return buildInstanceHealthMetadataCheck(instances);
    });
    addCheck(checks, () => buildInboundIdentityResolutionCheck(deps));
    addCheck(checks, () => buildAgentIdentityHygieneCheck(deps));
    addCheck(checks, () => buildHeldMessagesReport(deps.listHeldMessageSummaries(), deps.now().getTime()));
    addCheck(checks, () => buildNativeChannelRuntimeCheck(deps.inspectNativeChannelRuntime()));
    addCheck(checks, () => buildRuntimeCredentialPoolsCheck(deps.inspectRuntimeCredentialPools()));
    addCheck(checks, () => {
      try {
        return buildChannelRunnerReleaseCheck({
          runtime: options.managedRuntime !== undefined ? options.managedRuntime : deps.inspectManagedRuntime(),
          adapters: options.runnerAdapters ?? null,
        });
      } catch (error) {
        // addCheck's own fallback belongs to the runtime domain and `--domain channels` would filter it out.
        return buildChannelRunnerReleaseReadFailureCheck(error);
      }
    });
    addCheck(checks, () => buildCostPricingCoverageCheck(deps));
    addCheck(checks, () => buildCostCompletenessCheck(deps));
    addCheck(checks, () => buildNativeMcpCheck(deps));
  }

  addCheck(checks, () => buildCodexHookCheck(codexHooksPath, deps));
  addCheck(checks, () => buildAppManifestCheck(deps));
  addCheck(checks, () => buildAppRegistryCheck(deps));
  addCheck(checks, () => buildDraftSpecProductionCheck(deps));
  addCheck(checks, () => buildSkillSpecReferenceCheck(deps));
  addCheck(checks, () => buildSdkReturnCoverageCheck(deps));
  addCheck(checks, () => buildCliCommandAccessCoverageCheck(deps));
  addCheck(checks, () => buildCliMutationMetadataCheck(deps));
  addCheck(checks, () => buildPermissionProviderRuntimeChainCheck(deps));
  addCheck(checks, () => buildPermissionProviderRuntimeBoundaryCheck(deps));
  addCheck(checks, () => buildPermissionLocalOperatorExplicitCheck(deps));
  addCheck(checks, () => buildPermissionBootstrapScopeCheck(deps));
  addCheck(checks, () => buildPermissionChatOnlyCeilingCheck(deps));
  addCheck(checks, () => buildPermissionAgentIdentityReadinessCheck(deps));
  addCheck(checks, () => buildOutsideReachableExecCheck(deps));
  addCheck(checks, () => buildShellAutomationWorkspaceCheck(deps));
  addCheck(checks, () => buildKnowledgeF2SetupCheck(deps));
  const filtered = filterChecksByDomain(checks, options.domain);
  return buildReport(filtered, {
    generatedAt: deps.now().toISOString(),
    runtimeTarget,
    git: deps.getGitInfo(),
    dbPath: raviDbPath,
    cwd: deps.cwd(),
  });
}

export async function runDoctor(
  options: RunDoctorOptions = {},
  overrides: Partial<DoctorDeps> = {},
): Promise<DoctorReport> {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const natsExposure = await probeDoctorNatsExposure(deps, options.domain);
  const omniDbAuth = await probeDoctorOmniDbAuth(deps, options.domain);
  const managedRuntime = readDoctorManagedRuntime(deps, options.domain);
  const runnerAdapters = await probeDoctorRunnerAdapters(
    deps.probeChannelRunnerAdapters,
    managedRuntime?.channels ?? null,
    options.domain,
  );
  const storage = await measureDoctorStorage(deps, options.domain);
  const report = inspectDoctor(overrides, {
    domain: options.domain,
    natsExposure,
    omniDbAuth,
    runnerAdapters,
    storage,
    ...(managedRuntime !== undefined ? { managedRuntime } : {}),
  });
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printDoctorReport(report, { full: options.full === true });
  }

  if (options.setExitCode) {
    process.exitCode = doctorExitCode(report, options.strict === true);
  }
  return report;
}

/**
 * Measuring what uses the disk walks large trees, so it runs only when the
 * state disk is already out of the ok band, under a time budget, at low priority.
 */
async function measureDoctorStorage(
  deps: DoctorDeps,
  domain: string | null | undefined,
): Promise<DoctorStorageReport | null> {
  const normalized = domain?.trim();
  if (normalized && normalized !== "runtime") return null;
  try {
    const stateDir = deps.getRaviStateDir();
    const stat = deps.statDisk(stateDir);
    if (!stat || classifyDiskFree(stat.freeBytes, deps.diskThresholds()) === "ok") return null;
    return await deps.measureStorage(stateDir);
  } catch {
    // no-cause: the breakdown is extra evidence; the disk check still reports the free space without it.
    return null;
  }
}

async function probeDoctorNatsExposure(
  deps: DoctorDeps,
  domain: string | null | undefined,
): Promise<NatsExposureReport | null> {
  const normalized = domain?.trim();
  if (normalized && normalized !== "runtime") return null;
  try {
    return await deps.probeNatsExposure();
  } catch {
    return null;
  }
}

async function probeDoctorOmniDbAuth(
  deps: DoctorDeps,
  domain: string | null | undefined,
): Promise<OmniDbAuthReport | null> {
  const normalized = domain?.trim();
  if (normalized && normalized !== "runtime") return null;
  try {
    return await deps.probeOmniDatabaseAuth();
  } catch {
    // no-cause: the probe never throws by contract; a throw here means "not probed", shown as a skipped check.
    return null;
  }
}

/**
 * PM2 is read once, here, for the channels domain: the runner's PID for the probe and the release
 * check in `inspectDoctor` come from the same read. Undefined means "not read" (another domain, or the
 * read threw), so `inspectDoctor` reads it itself and reports a failed read as a failed check.
 */
function readDoctorManagedRuntime(
  deps: DoctorDeps,
  domain: string | null | undefined,
): ReturnType<DoctorDeps["inspectManagedRuntime"]> | undefined {
  const normalized = domain?.trim();
  if (normalized && normalized !== "channels") return undefined;
  try {
    return deps.inspectManagedRuntime();
  } catch {
    // no-cause: inspectDoctor reads it again inside a check, which reports the failure with its cause.
    return undefined;
  }
}

/** Doctor is what runs when things are broken: a runner or NATS that does not answer must not hold it. */
const RUNNER_PROBE_BUDGET_MS = 3_000;

/**
 * Asks the online runner for its adapter health. Everything it does after the PM2 read is async, so the
 * budget bounds it: the runner (or NATS) not answering returns null after `budgetMs`, never holds the doctor.
 */
export async function probeDoctorRunnerAdapters(
  probe: (pid: number) => Promise<readonly ChannelAdapterHealth[] | null>,
  runner: { online: boolean; pid: number | null } | null,
  domain: string | null | undefined,
  budgetMs = RUNNER_PROBE_BUDGET_MS,
): Promise<readonly ChannelAdapterHealth[] | null> {
  const normalized = domain?.trim();
  if (normalized && normalized !== "channels") return null;
  if (!runner?.online || runner.pid === null || !Number.isSafeInteger(runner.pid) || runner.pid <= 0) return null;
  const pid = runner.pid;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe(pid),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs);
      }),
    ]);
  } catch {
    // no-cause: a runner that cannot be probed is reported as "no runner evidence" by the check, never as a doctor failure.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function addCheck(checks: LegacyDoctorCheck[], build: () => LegacyDoctorCheck): void {
  const started = Date.now();
  try {
    const check = build();
    checks.push({ ...check, durationMs: Date.now() - started });
  } catch (error) {
    checks.push({
      ...buildUnexpectedFailureCheck("doctor.check", "Doctor check", error),
      durationMs: Date.now() - started,
    });
  }
}

function addStaticChecks(checks: LegacyDoctorCheck[], next: LegacyDoctorCheck[]): void {
  for (const check of next) {
    checks.push({ ...check, durationMs: 0 });
  }
}

function buildReport(
  legacyChecks: LegacyDoctorCheck[],
  input: {
    generatedAt: string;
    runtimeTarget: CliRuntimeTargetSummary;
    git: GitInfo;
    dbPath: string;
    cwd: string;
  },
): DoctorReport {
  const findings: DoctorFinding[] = [];
  const checks: DoctorCheck[] = [];

  for (const legacy of legacyChecks) {
    const domain = legacy.domain ?? inferDomain(legacy.id);
    const severity = legacy.severity ?? legacySeverity(legacy.status);
    const status = legacyStatus(legacy.status);
    const finding: DoctorFinding = {
      id: legacy.id,
      severity,
      domain,
      title: legacy.title,
      summary: legacy.summary,
      evidence: detailsToEvidence(legacy.details),
      ...(legacy.fixHint ? { fixHint: legacy.fixHint } : {}),
      ...(legacy.data ? { data: legacy.data } : {}),
    };
    findings.push(finding);
    checks.push({
      id: legacy.id,
      domain,
      title: legacy.title,
      status,
      severity,
      findings: [legacy.id],
      durationMs: legacy.durationMs ?? 0,
      data: legacy.data,
    });
  }

  const summary = summarizeReport(checks, findings);
  const schemaCheck = checks.find((check) => check.id === "runtime.schema_missing");
  const migrationCheck = checks.find((check) => check.id === "runtime.migration_unverifiable");
  const schemaVersion =
    typeof schemaCheck?.data?.userVersion === "number" ? String(schemaCheck.data.userVersion) : undefined;
  const migrationsKnown = migrationCheck ? migrationCheck.status === "pass" : undefined;
  return {
    generatedAt: input.generatedAt,
    ok: summary.errors === 0,
    summary,
    runtime: {
      version: readPackageVersion(),
      branch: input.git.branch,
      commit: input.git.commit,
      dirty: input.git.dirty,
      cwd: input.cwd,
      daemon: {
        online: input.runtimeTarget.daemon.online,
      },
      database: {
        path: input.dbPath,
        ...(schemaVersion ? { schemaVersion } : {}),
        ...(migrationsKnown !== undefined ? { migrationsKnown } : {}),
      },
    },
    findings,
    checks,
  };
}

function summarizeReport(checks: DoctorCheck[], findings: DoctorFinding[]): DoctorReport["summary"] {
  const domains: DoctorReport["summary"]["domains"] = {};
  const summary: DoctorReport["summary"] = {
    errors: 0,
    warnings: 0,
    infos: 0,
    checks: {
      total: checks.length,
      passed: 0,
      failed: 0,
      skipped: 0,
    },
    domains,
  };

  for (const finding of findings) {
    if (finding.severity === "error") summary.errors++;
    if (finding.severity === "warn") summary.warnings++;
    if (finding.severity === "info") summary.infos++;
    const domain = (domains[finding.domain] ??= {
      errors: 0,
      warnings: 0,
      infos: 0,
      totalChecks: 0,
      failedChecks: 0,
      skippedChecks: 0,
    });
    if (finding.severity === "error") domain.errors++;
    if (finding.severity === "warn") domain.warnings++;
    if (finding.severity === "info") domain.infos++;
  }

  for (const check of checks) {
    if (check.status === "pass") summary.checks.passed++;
    if (check.status === "fail") summary.checks.failed++;
    if (check.status === "skip") summary.checks.skipped++;
    const domain = (domains[check.domain] ??= {
      errors: 0,
      warnings: 0,
      infos: 0,
      totalChecks: 0,
      failedChecks: 0,
      skippedChecks: 0,
    });
    domain.totalChecks++;
    if (check.status === "fail") domain.failedChecks++;
    if (check.status === "skip") domain.skippedChecks++;
  }

  return summary;
}

function doctorExitCode(report: DoctorReport, strict: boolean): number {
  if (report.summary.errors > 0) return 1;
  if (strict && report.summary.warnings > 0) return 3;
  return 0;
}

function filterChecksByDomain(checks: LegacyDoctorCheck[], domain: string | null | undefined): LegacyDoctorCheck[] {
  const normalized = domain?.trim();
  if (!normalized) return checks;
  return checks.filter((check) => (check.domain ?? inferDomain(check.id)) === normalized);
}

function legacySeverity(status: LegacyDoctorCheckStatus): DoctorSeverity {
  if (status === "fail") return "error";
  if (status === "warn") return "warn";
  return "info";
}

function legacyStatus(status: LegacyDoctorCheckStatus): DoctorCheckStatus {
  if (status === "ok") return "pass";
  if (status === "skip") return "skip";
  return "fail";
}

const DOCTOR_EVIDENCE_ROWS = 12;

function detailsToEvidence(details: string[] | undefined): DoctorEvidence[] {
  return (details ?? []).slice(0, DOCTOR_EVIDENCE_ROWS).map((detail) => ({ label: detail }));
}

function inferDomain(id: string): string {
  if (id.startsWith("apps.") || id.startsWith("specs.") || id.startsWith("skills.") || id.startsWith("sdk.")) {
    return "apps";
  }
  if (id.startsWith("permissions.")) return "permissions";
  if (id.startsWith("costs.")) return "costs";
  if (id.startsWith("routes.") || id.startsWith("sessions.") || id.startsWith("chats.")) return "sessions";
  if (id.startsWith("channels.") || id.startsWith("instances.")) return "channels";
  return "runtime";
}

function buildDaemonCheck(summary: CliRuntimeTargetSummary, deps: DoctorDeps): LegacyDoctorCheck {
  if (summary.daemon.online) {
    return {
      id: "runtime.daemon",
      title: "Live daemon",
      status: "ok",
      summary: "live daemon is online",
      details: [`daemon bundle: ${summary.daemon.execPath ?? "-"}`, `daemon cwd: ${summary.daemon.cwd ?? "-"}`],
      data: {
        online: true,
        bundle: summary.daemon.execPath,
        cwd: summary.daemon.cwd,
      },
    };
  }

  const isolation = inspectIsolation(deps);
  if (isolation.daemonIsolationLikely) {
    return {
      id: "runtime.daemon",
      title: "Live daemon",
      status: "skip",
      severity: "warn",
      summary: "live daemon is not visible from this provider sandbox; host state is present",
      details: [
        `execution plane: ${isolation.plane}`,
        `host sqlite: ${isolation.hostEvidence.sqliteDb ? "present" : "missing"}`,
        `cli bundle: ${summary.cliBundlePath ?? "-"}`,
      ],
      fixHint: "inspect the daemon from a host terminal, not from the provider sandbox",
      data: {
        online: false,
        isolated: true,
        plane: isolation.plane,
        cliBundle: summary.cliBundlePath,
      },
    };
  }

  return {
    id: "runtime.daemon",
    title: "Live daemon",
    status: "fail",
    summary: "live daemon is offline or unreadable",
    details: [`cli bundle: ${summary.cliBundlePath ?? "-"}`],
    fixHint: "bring the live daemon back before trusting runtime-facing mutations",
    data: {
      online: false,
      cliBundle: summary.cliBundlePath,
    },
  };
}

function inspectIsolation(deps: DoctorDeps): ExecutionPlaneSnapshot {
  return deps.inspectExecutionPlane({
    cwd: deps.cwd(),
    stateDir: deps.getRaviStateDir(),
    exists: deps.exists,
  });
}

function buildIsolationCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const isolation = inspectIsolation(deps);
  const details = [
    `execution plane: ${isolation.plane}`,
    `runtime context: ${isolation.runtimeContext ? "yes" : "no"}`,
    `source tree: ${isolation.sourceTree ? "yes" : "no"}`,
    `host state dir: ${isolation.hostEvidence.stateDir ? "present" : "missing"}`,
    `host sqlite: ${isolation.hostEvidence.sqliteDb ? "present" : "missing"}`,
    `host credentials: ${isolation.hostEvidence.cloudCredentials ? "present" : "missing"}`,
    `host cli gateway socket: ${isolation.hostEvidence.cliGatewaySocket ? "present" : "missing"}`,
    ...(isolation.markers.length > 0 ? [`markers: ${isolation.markers.join(", ")}`] : []),
  ];

  if (isolation.plane === "provider-sandbox") {
    return {
      id: "runtime.isolation",
      domain: "runtime",
      title: "Execution plane",
      status: "ok",
      severity: "warn",
      summary: "this CLI is running inside a provider sandbox; host Pages/daemon probes may be unreachable",
      details,
      fixHint:
        "use the host CLI or the host unix-socket CLI gateway for Pages publish/read; do not treat unused providers as the cause",
      data: {
        plane: isolation.plane,
        runtimeContext: isolation.runtimeContext,
        hostEvidence: isolation.hostEvidence,
        markers: isolation.markers,
        daemonIsolationLikely: isolation.daemonIsolationLikely,
        sourceTree: isolation.sourceTree,
        stateDirPresent: isolation.hostEvidence.stateDir,
      },
    };
  }

  return {
    id: "runtime.isolation",
    domain: "runtime",
    title: "Execution plane",
    status: "ok",
    summary: "this CLI is running on the host execution plane",
    details,
    data: {
      plane: isolation.plane,
      runtimeContext: isolation.runtimeContext,
      hostEvidence: isolation.hostEvidence,
      markers: isolation.markers,
      daemonIsolationLikely: isolation.daemonIsolationLikely,
      sourceTree: isolation.sourceTree,
    },
  };
}

function buildRuntimeMatchCheck(summary: CliRuntimeTargetSummary): LegacyDoctorCheck {
  if (!summary.daemon.online) {
    return {
      id: "runtime.bundle-match",
      title: "CLI/runtime match",
      status: "skip",
      severity: "warn",
      summary: "skipped because the live daemon is offline",
      details: [`cli bundle: ${summary.cliBundlePath ?? "-"}`],
      data: {
        cliBundle: summary.cliBundlePath,
        daemonBundle: summary.daemon.execPath,
        matches: summary.daemon.matchesCli,
      },
    };
  }

  if (summary.daemon.matchesCli === true) {
    return {
      id: "runtime.bundle-match",
      title: "CLI/runtime match",
      status: "ok",
      summary: "current CLI bundle matches the live daemon bundle",
      details: [`cli bundle: ${summary.cliBundlePath ?? "-"}`, `daemon bundle: ${summary.daemon.execPath ?? "-"}`],
      data: {
        cliBundle: summary.cliBundlePath,
        daemonBundle: summary.daemon.execPath,
        matches: true,
      },
    };
  }

  if (summary.daemon.matchesCli === false) {
    return {
      id: "runtime.bundle-match",
      title: "CLI/runtime match",
      status: "fail",
      summary: "current CLI bundle does not match the live daemon bundle",
      details: [`cli bundle: ${summary.cliBundlePath ?? "-"}`, `daemon bundle: ${summary.daemon.execPath ?? "-"}`],
      fixHint: "run the repo wrapper that matches the live daemon before trusting mutations",
      data: {
        cliBundle: summary.cliBundlePath,
        daemonBundle: summary.daemon.execPath,
        matches: false,
      },
    };
  }

  return {
    id: "runtime.bundle-match",
    title: "CLI/runtime match",
    status: "warn",
    summary: "could not prove whether the current CLI matches the live daemon",
    details: [`cli bundle: ${summary.cliBundlePath ?? "-"}`, `daemon bundle: ${summary.daemon.execPath ?? "-"}`],
    data: {
      cliBundle: summary.cliBundlePath,
      daemonBundle: summary.daemon.execPath,
      matches: null,
    },
  };
}

function buildDaemonCwdCheck(summary: CliRuntimeTargetSummary): LegacyDoctorCheck {
  if (!summary.daemon.online) {
    return {
      id: "runtime.daemon-cwd",
      title: "Daemon cwd trust",
      status: "skip",
      severity: "warn",
      summary: "skipped because the live daemon is offline",
      details: [`daemon cwd: ${summary.daemon.cwd ?? "-"}`],
      data: {
        daemonCwd: summary.daemon.cwd,
        expectedProjectRoot: inferProjectRootFromBundlePath(summary.cliBundlePath),
      },
    };
  }

  const expectedProjectRoot = inferProjectRootFromBundlePath(summary.cliBundlePath);
  if (!expectedProjectRoot || !summary.daemon.cwd) {
    return {
      id: "runtime.daemon-cwd",
      title: "Daemon cwd trust",
      status: "warn",
      summary: "could not verify whether the daemon cwd points at the expected repo root",
      details: [`expected project root: ${expectedProjectRoot ?? "-"}`, `daemon cwd: ${summary.daemon.cwd ?? "-"}`],
      data: {
        daemonCwd: summary.daemon.cwd,
        expectedProjectRoot,
      },
    };
  }

  if (summary.daemon.cwd === expectedProjectRoot) {
    return {
      id: "runtime.daemon-cwd",
      title: "Daemon cwd trust",
      status: "ok",
      summary: "daemon cwd points at the expected Ravi repo root",
      details: [`expected project root: ${expectedProjectRoot}`, `daemon cwd: ${summary.daemon.cwd}`],
      data: {
        daemonCwd: summary.daemon.cwd,
        expectedProjectRoot,
      },
    };
  }

  return {
    id: "runtime.daemon-cwd",
    title: "Daemon cwd trust",
    status: "fail",
    summary: "daemon cwd does not point at the expected Ravi repo root",
    details: [`expected project root: ${expectedProjectRoot}`, `daemon cwd: ${summary.daemon.cwd}`],
    fixHint: "restart the daemon from the Ravi repo wrapper so relative paths resolve against the right project root",
    data: {
      daemonCwd: summary.daemon.cwd,
      expectedProjectRoot,
    },
  };
}

function buildGitRuntimeCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const git = deps.getGitInfo();
  const details = [
    `branch: ${git.branch ?? "-"}`,
    `commit: ${git.commit ?? "-"}`,
    `dirty: ${git.dirty === true ? "yes" : "no"}`,
  ];
  if (typeof git.behind === "number" && git.behind > 0) details.push(`behind: ${git.behind}`);
  if (typeof git.ahead === "number" && git.ahead > 0) details.push(`ahead: ${git.ahead}`);

  if ((git.behind ?? 0) > 0) {
    return {
      id: "runtime.branch_drift",
      title: "Git branch drift",
      status: "warn",
      summary: `current branch is behind upstream by ${git.behind} commit(s)`,
      details,
      fixHint: "pull/rebase before release or deploy work",
      data: git,
    };
  }

  return {
    id: "runtime.branch_drift",
    title: "Git branch drift",
    status: "ok",
    summary: git.dirty ? "git branch is current, with local dirty worktree context" : "git branch appears current",
    details,
    data: git,
  };
}

function buildStateDirCheck(stateDir: string, deps: DoctorDeps): LegacyDoctorCheck {
  if (deps.exists(stateDir)) {
    return {
      id: "substrate.state-dir",
      title: "Ravi state dir",
      status: "ok",
      summary: "state directory is present",
      details: [stateDir],
      data: { path: stateDir },
    };
  }

  return {
    id: "substrate.state-dir",
    title: "Ravi state dir",
    status: "fail",
    summary: "state directory is missing",
    details: [stateDir],
    fixHint: "initialize ~/.ravi before relying on the local runtime substrate",
    data: { path: stateDir },
  };
}

function buildStateDirPermissionsCheck(stateDir: string, deps: DoctorDeps): LegacyDoctorCheck {
  const inspection = deps.inspectStateDirPermissions(stateDir);
  const base = {
    id: "substrate.state-dir-permissions",
    title: "Ravi state dir permissions",
  };
  const data = {
    path: stateDir,
    mode: inspection.modeOctal,
    ownedByCurrentUser: inspection.ownedByCurrentUser,
    isSymlink: inspection.isSymlink,
    groupOrOtherAccess: inspection.groupOrOtherAccess,
  };
  const details = [`path: ${stateDir}`, `mode: ${inspection.modeOctal ?? "unknown"}`];
  if (inspection.isSymlink) details.push("state dir is a symlink (mode shown for its target)");
  if (inspection.ownedByCurrentUser === false) details.push("state dir is owned by another user");

  if (!inspection.supported) {
    return { ...base, status: "skip", summary: "POSIX permissions are not inspected on this platform", data };
  }
  if (!inspection.exists || inspection.error) {
    return {
      ...base,
      status: "skip",
      summary: inspection.error
        ? `could not inspect state dir permissions: ${inspection.error}`
        : "state directory is missing; permissions not inspected",
      details,
      data,
    };
  }
  if (inspection.groupOrOtherAccess) {
    return {
      ...base,
      status: "fail",
      severity: "warn",
      summary: `state directory is accessible by group/other (${inspection.modeOctal}); credentials and databases may be readable by other local users`,
      details,
      fixHint: `chmod 700 ${stateDir} (the daemon tightens it at boot when you own it)`,
      data,
    };
  }
  return { ...base, status: "ok", summary: `state directory is private (${inspection.modeOctal})`, details, data };
}

function buildNatsExposureCheck(report: NatsExposureReport | null): LegacyDoctorCheck {
  const base = {
    id: "runtime.nats_exposure",
    domain: "runtime",
    title: "NATS network exposure",
  };
  if (!report) {
    return { ...base, status: "skip", summary: "NATS exposure was not probed" };
  }

  const data = { ...natsExposureLogData(report), message: report.message };
  const details = [
    `status: ${report.status}`,
    `nats url: ${report.natsUrl}`,
    `reachable: ${report.reachableAddresses.length > 0 ? report.reachableAddresses.join(", ") : "none"}`,
    `host firewall: ${report.firewall}`,
    ...report.remediation.map((step) => `remediation: ${step}`),
  ];

  if (isRiskyNatsExposure(report.status)) {
    return {
      ...base,
      status: "fail",
      severity: "warn",
      summary: report.message,
      details,
      fixHint: report.remediation.join("; "),
      data,
    };
  }
  if (report.status === "unknown") {
    return { ...base, status: "skip", summary: report.message, details, data };
  }
  return {
    ...base,
    status: "ok",
    summary: report.message,
    details,
    ...(report.remediation.length > 0 ? { fixHint: report.remediation.join("; ") } : {}),
    data,
  };
}

function buildOmniDbAuthCheck(report: OmniDbAuthReport | null): LegacyDoctorCheck {
  const base = {
    id: "runtime.omni_db_auth",
    domain: "runtime",
    title: "Omni database authentication",
  };
  if (!report) {
    return { ...base, status: "skip", summary: "Omni's database authentication was not probed" };
  }
  const data = {
    status: report.status,
    databaseUrl: report.databaseUrl,
    host: report.host,
    port: report.port,
    user: report.user,
    database: report.database,
    passwordlessAddresses: report.passwordlessAddresses,
    addresses: report.addresses,
  };
  const details = [
    `status: ${report.status}`,
    ...(report.databaseUrl ? [`database url: ${report.databaseUrl}`] : []),
    ...report.addresses.map((item) => `address ${item.address}: ${item.state} (plaintext probe, no TLS)`),
    ...report.remediation.map((step) => `remediation: ${step}`),
  ];
  if (isRiskyOmniDbAuth(report.status)) {
    return {
      ...base,
      status: "fail",
      severity: "warn",
      summary: report.message,
      details,
      fixHint: report.remediation.join("; "),
      data,
    };
  }
  if (report.status === "requires_credentials") {
    return { ...base, status: "ok", summary: report.message, details, data };
  }
  return { ...base, status: "skip", summary: report.message, details, data };
}

interface DiskTargetReport {
  label: string;
  path: string;
  freeBytes: number | null;
  totalBytes: number | null;
  percentUsed: number | null;
  deviceId?: number;
  probeOk: boolean;
  probeError?: string;
  severity: LegacyDoctorCheckStatus;
  reason?: string;
}

function redactHomePath(path: string, home: string): string {
  if (home && (path === home || path.startsWith(`${home}/`))) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "unknown";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

function evaluateDiskTarget(
  label: string,
  rawPath: string,
  deps: DoctorDeps,
  thresholds: DiskThresholds,
): DiskTargetReport {
  const home = deps.homeDir();
  const path = redactHomePath(rawPath, home);

  if (!deps.exists(rawPath)) {
    return {
      label,
      path,
      freeBytes: null,
      totalBytes: null,
      percentUsed: null,
      probeOk: false,
      probeError: "path does not exist",
      severity: "warn",
      reason: "path is not present yet",
    };
  }

  const stat = deps.statDisk(rawPath);
  const probe = deps.probeDir(rawPath);

  const freeBytes = stat ? stat.freeBytes : null;
  const totalBytes = stat ? stat.totalBytes : null;
  const percentUsed =
    stat && stat.totalBytes > 0 ? Math.round(((stat.totalBytes - stat.freeBytes) / stat.totalBytes) * 100) : null;

  let severity: LegacyDoctorCheckStatus = "ok";
  let reason: string | undefined;

  if (!probe.ok) {
    severity = "fail";
    reason = `cannot create/remove a temp file (${probe.error ?? "unknown error"})`;
  } else if (!stat) {
    severity = "warn";
    reason = "free space could not be measured on this platform";
  } else if (freeBytes !== null) {
    // Absolute free space, not a percentage: 10% of a 460 GiB disk is 46 GiB
    // and says nothing about running out (02/12: 226 MiB free warned nobody).
    const band = classifyDiskFree(freeBytes, thresholds);
    if (band === "critical") {
      severity = "fail";
      reason = `free space ${formatBytes(freeBytes)} is below the critical threshold ${formatBytes(thresholds.criticalFreeBytes)}`;
    } else if (band === "warn") {
      severity = "warn";
      reason = `free space ${formatBytes(freeBytes)} is below the warning threshold ${formatBytes(thresholds.warnFreeBytes)}`;
    }
  }

  return {
    label,
    path,
    freeBytes,
    totalBytes,
    percentUsed,
    ...(stat?.deviceId !== undefined ? { deviceId: stat.deviceId } : {}),
    probeOk: probe.ok,
    ...(probe.error ? { probeError: probe.error } : {}),
    severity,
    ...(reason ? { reason } : {}),
  };
}

function buildDiskSpaceCheck(
  stateDir: string,
  deps: DoctorDeps,
  storage: DoctorStorageReport | null | undefined,
): LegacyDoctorCheck {
  const targets: Array<{ label: string; path: string }> = [
    { label: "cwd", path: deps.cwd() },
    { label: "temp", path: deps.tempDir() },
    { label: "state", path: stateDir },
  ];

  const diskThresholds = deps.diskThresholds();
  const reports = targets.map((target) => evaluateDiskTarget(target.label, target.path, deps, diskThresholds));

  let worst: LegacyDoctorCheckStatus = "ok";
  for (const report of reports) {
    if (report.severity === "fail") worst = "fail";
    else if (report.severity === "warn" && worst !== "fail") worst = "warn";
  }

  const details = reports.map((report) => {
    const parts = [
      `${report.label} (${report.path})`,
      `free ${formatBytes(report.freeBytes)}`,
      `used ${report.percentUsed === null ? "unknown" : `${report.percentUsed}%`}`,
      `write-probe ${report.probeOk ? "ok" : "failed"}`,
    ];
    if (report.reason) parts.push(report.reason);
    return parts.join(" · ");
  });

  const thresholds = {
    criticalFreeBytes: diskThresholds.criticalFreeBytes,
    warnFreeBytes: diskThresholds.warnFreeBytes,
  };
  const home = deps.homeDir();
  const storageData = storage
    ? {
        storage: {
          areas: storage.areas.map((area) => ({
            id: area.id,
            path: redactHomePath(area.path, home),
            kind: area.kind,
            bytes: area.bytes,
            ...(area.note ? { note: area.note } : {}),
          })),
          retentionCandidates: storage.retentionCandidates.map((candidate) => ({
            ...candidate,
            path: redactHomePath(candidate.path, home),
          })),
          deletes: "nothing; doctor only reports",
        },
      }
    : {};
  // The evidence keeps DOCTOR_EVIDENCE_ROWS rows: the targets and every
  // retention count first, then as many of the largest areas as fit.
  const retentionDetails = storage
    ? storage.retentionCandidates.map(
        (candidate) =>
          `retention candidate · ${candidate.area}: ${candidate.partial ? "at least " : ""}${candidate.count} entries older than ${candidate.olderThanDays} days` +
          (candidate.oldest ? ` (oldest ${candidate.oldest})` : "") +
          (candidate.partial ? " · scan stopped early" : "") +
          " · dry-run, nothing deleted",
      )
    : [];
  const areaRows = Math.max(0, DOCTOR_EVIDENCE_ROWS - details.length - retentionDetails.length);
  const storageDetails = storage
    ? [
        ...retentionDetails,
        ...storage.areas
          .slice(0, areaRows)
          .map(
            (area) =>
              `uses ${formatBytes(area.bytes)} · ${area.id} (${area.kind}) · ${redactHomePath(area.path, home)}`,
          ),
      ]
    : [];

  const data = {
    thresholds,
    ...storageData,
    targets: reports.map((report) => ({
      label: report.label,
      path: report.path,
      freeBytes: report.freeBytes,
      totalBytes: report.totalBytes,
      percentUsed: report.percentUsed,
      ...(report.deviceId !== undefined ? { deviceId: report.deviceId } : {}),
      writeProbeOk: report.probeOk,
      ...(report.probeError ? { writeProbeError: report.probeError } : {}),
      severity: report.severity,
      ...(report.reason ? { reason: report.reason } : {}),
    })),
  };

  if (worst === "ok") {
    return {
      id: "runtime.disk_space_low",
      domain: "runtime",
      title: "Disk and temp space",
      status: "ok",
      summary: "working, temp, and state directories have healthy free space and are writable",
      details: [...details, ...storageDetails],
      data,
    };
  }

  const pressured = reports.filter((report) => report.severity !== "ok").map((report) => report.label);
  return {
    id: "runtime.disk_space_low",
    domain: "runtime",
    title: "Disk and temp space",
    status: worst === "fail" ? "fail" : "warn",
    severity: worst === "fail" ? "error" : "warn",
    summary:
      worst === "fail"
        ? `disk/temp pressure detected on: ${pressured.join(", ")}`
        : `disk/temp free space is below the warning threshold on: ${pressured.join(", ")}`,
    details: [...details, ...storageDetails],
    fixHint:
      'free space from caches first (kind "cache"); never delete ~/.ravi/jetstream, databases or backups by hand (see .ravi/specs/doctor/RUNBOOK.md); ravi doctor never deletes files',
    data,
  };
}

function buildRaviDbCheck(dbPath: string, deps: DoctorDeps): LegacyDoctorCheck {
  if (deps.exists(dbPath)) {
    return {
      id: "substrate.ravi-db",
      title: "ravi.db",
      status: "ok",
      summary: "primary runtime database is present",
      details: [dbPath],
      data: { path: dbPath },
    };
  }

  return {
    id: "substrate.ravi-db",
    title: "ravi.db",
    status: "fail",
    summary: "primary runtime database is missing",
    details: [dbPath],
    fixHint: "restore or initialize ~/.ravi/ravi.db before operating the runtime",
    data: { path: dbPath },
  };
}

/**
 * Native channels (Slack) queue every reply for `ravi-channels`, so a channel
 * whose broker connection is missing, or a runner that is not online, leaves
 * replies queued with nothing else in the logs (7984bc41).
 */
/**
 * A provider whose managed pool has nothing usable fails every start for that
 * provider (01/12: every Claude session down for ~36 min after the weekly
 * limit). Say which credentials, why, and when the first one frees up.
 */
export function buildRuntimeCredentialPoolsCheck(
  pools: readonly RuntimeCredentialPoolInspection[],
  now = Date.now(),
): LegacyDoctorCheck {
  const base = { id: "runtime.credential_pools", domain: "runtime", title: "Runtime credential pools" } as const;
  if (pools.length === 0) {
    return { ...base, status: "ok", summary: "no managed runtime credentials configured", data: { pools: [] } };
  }
  const empty = pools.filter((pool) => pool.total > 0 && pool.usable === 0);
  const details: string[] = [];
  for (const pool of pools) {
    details.push(`${displayRuntimeCredentialIdentifier(pool.runtimeProvider)}: ${pool.usable} of ${pool.total} usable`);
    for (const item of pool.rejected) {
      const kind = classifyRejectedCredentialReason(item.reason);
      const parts = [
        `  ${displayRuntimeCredentialLabel(item.label)}: ${kind.replace(/_/g, " ")} (${displayRuntimeCredentialText(item.reason)})`,
      ];
      if (item.lastFailureAt !== undefined) parts.push(`failed ${formatDuration(now - item.lastFailureAt)} ago`);
      if (item.readyAt !== undefined) {
        parts.push(
          item.readyAt > now
            ? `frees up in ${formatDuration(item.readyAt - now)} (${new Date(item.readyAt).toISOString()})`
            : "window ended; recovers on the next start",
        );
      }
      details.push(parts.join(", "));
    }
  }
  if (empty.length === 0) {
    return {
      ...base,
      status: "ok",
      summary: `every provider pool has a usable credential (${pools.map((pool) => displayRuntimeCredentialIdentifier(pool.runtimeProvider)).join(", ")})`,
      details,
      data: { pools },
    };
  }
  // A pool is only "waiting for its reset" while a reset is ahead. When every
  // rejected credential is past its window, the next start (or a held session's
  // recheck) refreshes it: say so instead of failing and telling the operator to wait.
  const windowEnded = (pool: RuntimeCredentialPoolInspection) =>
    pool.rejected.length > 0 &&
    pool.rejected.every((item) => {
      const kind = classifyRejectedCredentialReason(item.reason);
      return (kind === "usage_limit" || kind === "cooldown") && item.readyAt !== undefined && item.readyAt <= now;
    });
  if (empty.every(windowEnded)) {
    return {
      ...base,
      status: "warn",
      summary: empty
        .map(
          (pool) =>
            `${displayRuntimeCredentialIdentifier(pool.runtimeProvider)}: usage windows ended; the pool recovers on the next start`,
        )
        .join("; "),
      details,
      data: { pools },
    };
  }
  const summary = empty
    .filter((pool) => !windowEnded(pool))
    .map((pool) => {
      const outage = pool.outage;
      const since = outage?.since !== undefined ? ` for ${formatDuration(now - outage.since)}` : "";
      const next =
        outage?.nextRecheckAt !== undefined ? `, first frees up in ${formatDuration(outage.nextRecheckAt - now)}` : "";
      return `${displayRuntimeCredentialIdentifier(pool.runtimeProvider)}: no usable credential (${(outage?.kind ?? "unavailable").replace(/_/g, " ")})${since}${next}`;
    })
    .join("; ");
  return {
    ...base,
    status: "fail",
    summary,
    details,
    fixHint:
      "add or enable a credential with `ravi runtime credentials add|enable`, or wait for the reset; held sessions resume by themselves when one is usable (no restart needed)",
    data: { pools },
  };
}

export function buildNativeChannelRuntimeCheck(snapshot: NativeChannelRuntimeSnapshot): LegacyDoctorCheck {
  const id = "channels.native_runtime";
  const title = "Native channel runtime";
  if (snapshot.channels.length === 0) {
    return { id, title, status: "ok", summary: "no enabled native channels", data: { channels: 0 } };
  }

  const details: string[] = [];
  const problems: string[] = [];
  for (const channel of snapshot.channels) {
    if (channel.transport === "hub_gateway_v1") {
      details.push(`${channel.name}: hub gateway transport (no broker connection needed)`);
      continue;
    }
    const connection = channel.credentialConnection ?? "-";
    if (channel.issue) {
      problems.push(channel.name);
      details.push(`${channel.name}: connection ${connection} ${channel.issue.replaceAll("_", " ")}`);
    } else if (channel.missingPrerequisites.length > 0) {
      problems.push(channel.name);
      details.push(
        `${channel.name}: ${channel.backend} backend is missing ${channel.missingPrerequisites.join(", ")} in this CLI's environment (the runner's PM2 environment may differ)`,
      );
    } else {
      details.push(`${channel.name}: connection ${connection} active (${channel.backend ?? "unknown"} backend)`);
    }
  }

  const runnerOnline = snapshot.runnerStatus === "online";
  if (snapshot.runnerStatus === null) {
    details.push(`${CHANNELS_PM2_PROCESS_NAME}: PM2 not available, runner state unknown`);
  } else {
    details.push(`${CHANNELS_PM2_PROCESS_NAME}: ${snapshot.runnerStatus}`);
  }
  const runnerDown = snapshot.runnerStatus !== null && !runnerOnline;

  const data = {
    channels: snapshot.channels.length,
    undeliverable: problems,
    runnerStatus: snapshot.runnerStatus,
  };
  if (problems.length === 0 && snapshot.runnerStatus === null) {
    return {
      id,
      title,
      status: "skip",
      severity: "warn",
      summary: `${snapshot.channels.length} enabled native channel(s) passed the checked prerequisites (an active broker connection, or the hub gateway transport), but ${CHANNELS_PM2_PROCESS_NAME} could not be checked (PM2 not available); live adapter health is in \`ravi channels status\``,
      details,
      fixHint: `confirm the runner from a host terminal with \`ravi channels status\``,
      data,
    };
  }
  if (problems.length === 0 && !runnerDown) {
    return {
      id,
      title,
      status: "ok",
      summary: `${snapshot.channels.length} enabled native channel(s) passed the checked prerequisites (an active broker connection, or the hub gateway transport) and ${CHANNELS_PM2_PROCESS_NAME} is online; live adapter health is in \`ravi channels status\``,
      details,
      data,
    };
  }

  const parts: string[] = [];
  if (problems.length > 0) parts.push(`${problems.length} native channel(s) cannot start: ${problems.join(", ")}`);
  if (runnerDown) parts.push(`${CHANNELS_PM2_PROCESS_NAME} is not online`);
  return {
    id,
    title,
    status: "warn",
    summary: `${parts.join("; ")}; their replies stay queued and are not delivered`,
    details,
    fixHint:
      problems.length > 0
        ? "add or enable the broker connection with `ravi credentials add` (keychain needs macOS; elsewhere use vault with VAULT_ADDR and VAULT_TOKEN), then `ravi channels restart`"
        : "start the runner with `ravi channels start`",
    data,
  };
}

/** A PM2 that cannot be read leaves the releases uncompared; say so in the channels domain, where it is looked for. */
function buildChannelRunnerReleaseReadFailureCheck(error: unknown): LegacyDoctorCheck {
  return {
    id: "channels.runner_release",
    title: "Channel runner release",
    status: "skip",
    severity: "warn",
    summary: `PM2 could not be read, so the ${CHANNELS_PM2_PROCESS_NAME} and daemon releases could not be compared: ${error instanceof Error ? error.message : String(error)}`,
    fixHint: "check PM2 with `pm2 jlist`, then compare the releases with `ravi channels status`",
    data: { state: "unverified", why: "pm2_unreadable" },
  };
}

/**
 * After a daemon restart onto a new release, `ravi-channels` can keep running the old one:
 * PM2 reports it online and its Slack socket stays connected while the state guard refuses
 * it and its replies queue (observed 2026-11-19). Only the release each process booted with,
 * and what the runner reports about its own guard, show it.
 */
export function buildChannelRunnerReleaseCheck(input: {
  runtime: Pick<ManagedRuntimeIdentity, "daemon" | "channels"> | null;
  adapters: readonly ChannelAdapterHealth[] | null;
}): LegacyDoctorCheck {
  const id = "channels.runner_release";
  const title = "Channel runner release";
  if (!input.runtime) {
    return {
      id,
      title,
      status: "skip",
      summary: `PM2 is not available, so the ${CHANNELS_PM2_PROCESS_NAME} and daemon releases could not be compared`,
      fixHint: "compare them from a host terminal with `ravi channels status`",
      data: { state: "unverified", why: "pm2_unavailable" },
    };
  }

  const { daemon, channels } = input.runtime;
  const verdict = inspectRunnerRelease(input.runtime, input.adapters);
  const details = [
    `${CHANNELS_PM2_PROCESS_NAME}: ${channels.runningVersion ?? "unknown"}`,
    `daemon: ${daemon.runningVersion ?? "unknown"}`,
  ];
  const data = { state: verdict.state, runnerVersion: channels.runningVersion, daemonVersion: daemon.runningVersion };

  if (verdict.state === "aligned") {
    return {
      id,
      title,
      status: "ok",
      summary: `${CHANNELS_PM2_PROCESS_NAME} and the daemon run ${verdict.version}`,
      details,
      data,
    };
  }
  if (verdict.state === "unverified") {
    const summary = {
      runner_not_online: `${CHANNELS_PM2_PROCESS_NAME} is not online, so there is no runner release to compare`,
      daemon_not_online: `the daemon is not online, so the ${CHANNELS_PM2_PROCESS_NAME} release could not be compared`,
      version_unknown: `the release ${CHANNELS_PM2_PROCESS_NAME} or the daemon booted with is not verified (no boot receipt for its PID and start time)`,
    }[verdict.why];
    return {
      id,
      title,
      status: "skip",
      ...(verdict.why === "version_unknown" ? { severity: "warn" as const } : {}),
      summary,
      details,
      ...(verdict.why === "version_unknown"
        ? { fixHint: "restart the unverified process so it records its release; `ravi channels status` names it" }
        : {}),
      data: { ...data, why: verdict.why },
    };
  }

  // A drifted runner is an outage with a healthy-looking process; a refusal with matching
  // releases is usually a daemon still preparing state, which clears on the next pass.
  const described = describeRunnerRelease(verdict);
  return {
    id,
    title,
    status: verdict.state === "drift" ? "fail" : "warn",
    summary: described?.problem ?? `${CHANNELS_PM2_PROCESS_NAME} release is not aligned with the daemon`,
    details,
    ...(described ? { fixHint: described.fix } : {}),
    data,
  };
}

function buildInsightsDbCheck(dbPath: string, deps: DoctorDeps): LegacyDoctorCheck {
  if (deps.exists(dbPath)) {
    return {
      id: "substrate.insights-db",
      title: "insights.db",
      status: "ok",
      summary: "insights substrate is initialized",
      details: [dbPath],
      data: { path: dbPath, initialized: true },
    };
  }

  return {
    id: "substrate.insights-db",
    title: "insights.db",
    status: "warn",
    summary: "insights substrate is not initialized yet",
    details: [dbPath],
    fixHint: "the file is created on first real insight write; this is okay until the feature is used",
    data: { path: dbPath, initialized: false },
  };
}

function buildMainInstanceCheck(instances: ReturnType<typeof dbListInstances>): LegacyDoctorCheck {
  if (instances.length === 0) {
    return {
      id: "instances.main",
      title: "Main instance",
      status: "fail",
      summary: "no instances are configured in ravi.db",
      fixHint: "configure the main instance before relying on chat routing",
      data: { total: 0 },
    };
  }

  const enabled = instances.filter((instance) => instance.enabled !== false);
  const main = instances.find((instance) => instance.name === "main");

  if (!main) {
    return {
      id: "instances.main",
      title: "Main instance",
      status: "fail",
      summary: "main instance is missing",
      details: [`configured instances: ${instances.length}`],
      fixHint: "create or restore the `main` instance before operating the primary channel",
      data: { total: instances.length, enabled: enabled.length, hasMain: false },
    };
  }

  if (main.enabled === false) {
    return {
      id: "instances.main",
      title: "Main instance",
      status: "fail",
      summary: "main instance exists but is disabled",
      details: [`channel: ${main.channel}`, `instance id: ${main.instanceId ?? "-"}`],
      fixHint: "re-enable the main instance before relying on live channel traffic",
      data: {
        total: instances.length,
        enabled: enabled.length,
        hasMain: true,
        mainEnabled: false,
      },
    };
  }

  return {
    id: "instances.main",
    title: "Main instance",
    status: "ok",
    summary: `main instance is enabled (${enabled.length}/${instances.length} instances enabled)`,
    details: [`channel: ${main.channel}`, `instance id: ${main.instanceId ?? "-"}`],
    data: {
      total: instances.length,
      enabled: enabled.length,
      hasMain: true,
      mainEnabled: true,
      channel: main.channel,
    },
  };
}

function buildRegisteredAgentsCheck(agents: ReturnType<typeof dbListAgents>): LegacyDoctorCheck {
  if (agents.length === 0) {
    return {
      id: "agents.registered",
      title: "Registered agents",
      status: "fail",
      summary: "no agents are registered in ravi.db",
      fixHint: "create at least one agent before relying on task dispatch or routing",
      data: { total: 0 },
    };
  }

  const providers = agents.reduce<Record<string, number>>((acc, agent) => {
    const key = agent.provider ?? "claude";
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

  return {
    id: "agents.registered",
    title: "Registered agents",
    status: "ok",
    summary: `${agents.length} agents registered`,
    details: Object.entries(providers).map(([provider, count]) => `${provider}: ${count}`),
    data: {
      total: agents.length,
      providers,
    },
  };
}

/**
 * The contact sandbox is off unless an agent sets `contactSandbox: "restricted"` (02/12/2026). After an
 * update, the operator learns here which codex agents run their contacts in the agent's own sandbox
 * (disk and network of the agent; every ravi call still bounded by the contact's ceiling), and how to
 * turn the sandbox on for one of them. Informational: nothing is wrong by default.
 */
/**
 * Whether the installation has an owner (a contact that holds the owner tag and is not blocked). Without one, a
 * direct message from anyone lands in the operator's own agent session; the operator has a grace period to claim
 * ownership before that door is closed (spec permissions/owner-claim).
 */
export function buildOwnerPresenceCheck(observe: () => NoOwnerState = observeNoOwner): LegacyDoctorCheck {
  const state = observe();
  if (state.kind === "owner") {
    return {
      id: "permissions.owner_presence",
      domain: "permissions",
      title: "Installation owner",
      status: "ok",
      summary: `${state.ownerContactIds.length} owner contact(s)`,
      data: { ownerContacts: state.ownerContactIds.length },
    };
  }
  if (state.kind === "unknown") {
    return {
      id: "permissions.owner_presence",
      domain: "permissions",
      title: "Installation owner",
      status: "warn",
      severity: "warn",
      summary: "the owner contacts could not be read, so the owner presence is unknown",
      details: [state.cause],
      fixHint: "check that the Ravi database is readable (`ravi doctor --domain runtime`), then run this check again",
    };
  }
  const dmClosed = state.graceExpired;
  return {
    id: "permissions.owner_presence",
    domain: "permissions",
    title: "Installation owner",
    status: "warn",
    // `warn` while nothing is closed: a doctor that exits 1 for a missing owner would turn a cron that runs
    // `ravi doctor` red on an installation that has done nothing wrong. It is an `error` only when the DM of this
    // installation IS closed (the grace period is over): people are being held.
    severity: dmClosed ? "error" : "warn",
    summary: dmClosed
      ? `${noOwnerNotice(state)} The DM of this installation is CLOSED (NO_OWNER): a direct message to the operator's agent is held for review.`
      : noOwnerNotice(state),
    fixHint: "at the host terminal: `ravi owner claim`, then send the code to the bot in a direct message",
    data: {
      since: state.since,
      graceDays: state.graceDays,
      graceEndsAt: state.graceEndsAt,
      graceExpired: state.graceExpired,
      daysLeft: state.daysLeft,
      dmClosed,
    },
  };
}

export function buildContactSandboxCheck(
  agents: ReadonlyArray<Pick<AgentConfig, "id" | "provider" | "model" | "modelPresetId" | "defaults">>,
  resolveProvider: (
    agent: Pick<AgentConfig, "provider" | "model" | "modelPresetId">,
  ) => string = resolveAgentRuntimeDefaultProvider,
): LegacyDoctorCheck {
  const unresolved: string[] = [];
  const codex = agents.filter((agent) => {
    try {
      return resolveProvider(agent) === "codex";
    } catch (error) {
      // The provider could not be resolved (defaults unreadable, bad preset): fall back to the stored
      // provider and say so in the check, instead of hiding the agent. Only the error name and a short
      // message: no stack, no paths beyond what the message itself carries.
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      unresolved.push(`${agent.id}: ${reason.slice(0, 200)}`);
      return agent.provider === "codex";
    }
  });
  // A stored value nobody understands keeps the sandbox on (fail closed); the operator should find it.
  const unknownValue = codex.filter((agent) => {
    const permissions = agent.defaults?.runtimePermissions;
    const raw =
      permissions && typeof permissions === "object" && !Array.isArray(permissions)
        ? (permissions as Record<string, unknown>).contactSandbox
        : undefined;
    return isUnknownContactSandboxValue(raw);
  });
  const open = codex.filter(
    (agent) =>
      agentContactSandboxMode(getAgentRuntimePermissionsConfigFromDefaults(agent.defaults ?? null)) === "agent",
  );
  const restricted = codex.length - open.length;
  const extraDetails = [
    ...unknownValue.map(
      (agent) => `unknown contactSandbox value kept as restricted (fail closed): ${agent.id}; set agent or restricted`,
    ),
    ...unresolved.map((line) => `provider unresolved, used stored value: ${line}`),
  ];
  const data = {
    codexAgents: codex.length,
    openAgents: open.map((agent) => agent.id),
    restrictedAgents: restricted,
    unknownValueAgents: unknownValue.map((agent) => agent.id),
    unresolved,
  };
  if (open.length === 0) {
    return {
      id: "agents.contact_sandbox",
      domain: "permissions",
      title: "Codex contact sandbox",
      status: "ok",
      ...(extraDetails.length ? { severity: "info" as const, details: extraDetails } : {}),
      summary:
        codex.length === 0
          ? "no codex agents"
          : `all ${codex.length} codex agent(s) run their contacts in the restricted sandbox`,
      data,
    };
  }
  return {
    id: "agents.contact_sandbox",
    domain: "permissions",
    title: "Codex contact sandbox",
    status: "ok",
    severity: "info",
    summary: `${open.length} codex agent(s) run their contacts in the agent's own sandbox (contact sandbox off by default since 02/12): ${open.map((agent) => agent.id).join(", ")}`,
    details: [...open.map((agent) => agent.id), ...extraDetails],
    fixHint:
      "to keep a contact read-only and without network on an agent: ravi agents permissions <id> --contact-sandbox restricted --execute",
    data,
  };
}

export function buildAgentVisibilityMigrationCheck(
  agents: ReturnType<typeof dbListAgents>,
  deps: DoctorDeps,
): LegacyDoctorCheck {
  if (agents.length === 0) {
    return {
      id: "permissions.agents_visibility_migration",
      domain: "permissions",
      title: "Agent visibility migration",
      status: "skip",
      summary: "no agents are registered",
      data: { totalAgents: 0 },
    };
  }

  const defaultAgentId = deps.getDefaultAgentId();
  const defaultAgent = agents.find((agent) => agent.id === defaultAgentId);
  if (!defaultAgent) {
    return {
      id: "permissions.agents_visibility_migration",
      domain: "permissions",
      title: "Agent visibility migration",
      status: "fail",
      severity: "error",
      summary: `default agent ${defaultAgentId} is missing, so agent visibility backfill cannot protect list/show`,
      fixHint: "create the default agent or set defaultAgent to an existing agent, then rerun doctor",
      data: { defaultAgentId, totalAgents: agents.length },
    };
  }

  const capabilities = deps.materializeSubjectCapabilities("agent", defaultAgentId);
  const invisible = agents
    .filter((agent) => agent.id !== defaultAgentId)
    // Judged by the configured provider chain, as it always was: a chain that names a missing provider fails the check.
    .filter((agent) => !askResourceSourceOrRefuse({ kind: "capabilities", capabilities }, "view", "agent", [agent.id]))
    .map((agent) => agent.id);

  if (invisible.length > 0) {
    return {
      id: "permissions.agents_visibility_migration",
      domain: "permissions",
      title: "Agent visibility migration",
      status: "fail",
      severity: "error",
      summary: `${invisible.length} agent(s) are not visible to default agent ${defaultAgentId}`,
      details: limitStrings(invisible, 12),
      fixHint:
        "rerun the router DB migration/backfill path; default agent must materialize view agent:* through provider-runtime defaults",
      data: {
        defaultAgentId,
        invisible,
        totalAgents: agents.length,
      },
    };
  }

  return {
    id: "permissions.agents_visibility_migration",
    domain: "permissions",
    title: "Agent visibility migration",
    status: "ok",
    summary: `default agent ${defaultAgentId} can view all ${agents.length} registered agent(s)`,
    data: {
      defaultAgentId,
      totalAgents: agents.length,
      capabilityCount: capabilities.length,
    },
  };
}

function buildAgentInstructionCheck(agents: ReturnType<typeof dbListAgents>, deps: DoctorDeps): LegacyDoctorCheck {
  if (agents.length === 0) {
    return {
      id: "agents.instructions",
      title: "AGENTS-first workspaces",
      status: "fail",
      summary: "no agents available to inspect workspace instructions",
      fixHint: "create agents first, then run `ravi agents sync-instructions --all`",
      data: { total: 0, byState: {} },
    };
  }

  const byState: Record<string, number> = {};
  const failing: string[] = [];
  const warning: string[] = [];

  for (const agent of agents) {
    const inspection = deps.inspectAgentInstructionFiles(agent.cwd);
    byState[inspection.state] = (byState[inspection.state] ?? 0) + 1;
    const severity = INSTRUCTION_STATE_SEVERITY[inspection.state];
    if (severity === "fail") {
      failing.push(`${agent.id}: ${inspection.state}`);
    } else if (severity === "warn") {
      warning.push(`${agent.id}: ${inspection.state}`);
    }
  }

  const details = [
    ...Object.entries(byState).map(([state, count]) => `${state}: ${count}`),
    ...limitIssueDetails(failing, "failing"),
    ...limitIssueDetails(warning, "warning"),
  ];

  if (failing.length > 0) {
    return {
      id: "agents.instructions",
      title: "AGENTS-first workspaces",
      status: "fail",
      summary: `${failing.length} agent workspaces are not healthy under AGENTS-first`,
      details,
      fixHint: "run `ravi agents sync-instructions --all` and inspect divergent workspaces manually",
      data: {
        total: agents.length,
        byState,
        failing,
        warning,
      },
    };
  }

  if (warning.length > 0) {
    return {
      id: "agents.instructions",
      title: "AGENTS-first workspaces",
      status: "warn",
      summary: `${warning.length} agent workspaces still need instruction cleanup`,
      details,
      fixHint: "run `ravi agents sync-instructions --all` to finish the AGENTS-first migration",
      data: {
        total: agents.length,
        byState,
        failing,
        warning,
      },
    };
  }

  return {
    id: "agents.instructions",
    title: "AGENTS-first workspaces",
    status: "ok",
    summary: `all ${agents.length} agent workspaces are AGENTS-first healthy`,
    details,
    data: {
      total: agents.length,
      byState,
      failing,
      warning,
    },
  };
}

function buildTaskAutomationsCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const automations = deps.listTaskAutomations();
  const enabled = automations.filter((automation) => automation.enabled).length;
  return {
    id: "tasks.automations",
    title: "Task automations substrate",
    status: "ok",
    summary: `${automations.length} task automations loaded`,
    details: [`enabled: ${enabled}`, `disabled: ${automations.length - enabled}`],
    data: {
      total: automations.length,
      enabled,
      disabled: automations.length - enabled,
    },
  };
}

function buildRuntimeSchemaCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const requiredTables = ["agents", "instances", "routes", "chats", "message_metadata", "cost_events", "session_turns"];
  const rows = deps.queryRows<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
  const existing = new Set(rows.map((row) => row.name).filter(Boolean));
  const missing = requiredTables.filter((table) => !existing.has(table));
  const userVersionRows = deps.queryRows<{ user_version?: number }>("PRAGMA user_version");
  const userVersion = Number(userVersionRows[0]?.user_version ?? 0);

  if (missing.length > 0) {
    return {
      id: "runtime.schema_missing",
      domain: "runtime",
      title: "Runtime schema",
      status: "fail",
      summary: `${missing.length} required runtime table(s) are missing`,
      details: missing,
      fixHint:
        "run the runtime database initialization/migration path before trusting router, sessions, costs or permissions",
      data: {
        userVersion,
        requiredTables,
        missingTables: missing,
      },
    };
  }

  return {
    id: "runtime.schema_missing",
    domain: "runtime",
    title: "Runtime schema",
    status: "ok",
    summary: `${requiredTables.length} required runtime table(s) are present`,
    data: {
      userVersion,
      requiredTables,
      missingTables: [],
    },
  };
}

function buildRuntimeMigrationCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const knownLedgerTables = ["schema_migrations", "migrations", "migration_ledger", "db_migrations"];
  const rows = deps.queryRows<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
  const existing = new Set(rows.map((row) => row.name).filter(Boolean));
  const ledgers = knownLedgerTables.filter((table) => existing.has(table));

  if (ledgers.length === 0) {
    return {
      id: "runtime.migration_unverifiable",
      domain: "runtime",
      title: "Runtime migration state",
      status: "warn",
      summary: "runtime schema is present but migration state has no verifiable ledger",
      details: ["no schema_migrations/migrations/migration_ledger/db_migrations table found"],
      fixHint: "introduce a migration ledger or explicit schema version check before using doctor as a release gate",
      data: {
        knownLedgerTables,
        foundLedgerTables: [],
      },
    };
  }

  return {
    id: "runtime.migration_unverifiable",
    domain: "runtime",
    title: "Runtime migration state",
    status: "ok",
    summary: `migration ledger available: ${ledgers.join(", ")}`,
    data: {
      knownLedgerTables,
      foundLedgerTables: ledgers,
    },
  };
}

function buildRouteIntegrityCheck(
  routes: ReturnType<typeof dbListRoutes>,
  agents: ReturnType<typeof dbListAgents>,
  instances: ReturnType<typeof dbListInstances>,
): LegacyDoctorCheck {
  const agentIds = new Set(agents.map((agent) => agent.id));
  const instanceNames = new Set(instances.map((instance) => instance.name));
  const missingAgents = routes.filter((route) => !agentIds.has(route.agent));
  const missingInstances = routes.filter((route) => !instanceNames.has(route.accountId));
  const duplicateKeys = duplicateRouteKeys(routes);

  const details = [
    ...limitIssueDetails(
      missingAgents.map((route) => `${route.id ?? "-"} ${route.accountId}/${route.pattern} -> ${route.agent}`),
      "missing-agent",
    ),
    ...limitIssueDetails(
      missingInstances.map((route) => `${route.id ?? "-"} ${route.accountId}/${route.pattern}`),
      "missing-instance",
    ),
    ...limitIssueDetails(duplicateKeys, "duplicate"),
  ];

  if (missingAgents.length > 0) {
    return {
      id: "routes.agent_missing",
      domain: "sessions",
      title: "Route agent integrity",
      status: "fail",
      summary: `${missingAgents.length} active route(s) point to missing agents`,
      details,
      fixHint: "recreate the missing agent or update/delete the affected route",
      data: {
        missingAgents: missingAgents.length,
        missingInstances: missingInstances.length,
        duplicateEffectiveRoutes: duplicateKeys.length,
      },
    };
  }

  if (missingInstances.length > 0) {
    return {
      id: "routes.instance_missing",
      domain: "sessions",
      title: "Route instance integrity",
      status: "fail",
      summary: `${missingInstances.length} active route(s) point to missing instances`,
      details,
      fixHint: "restore the instance or update/delete the affected route",
      data: {
        missingAgents: missingAgents.length,
        missingInstances: missingInstances.length,
        duplicateEffectiveRoutes: duplicateKeys.length,
      },
    };
  }

  if (duplicateKeys.length > 0) {
    return {
      id: "routes.duplicate_effective_route",
      domain: "sessions",
      title: "Route uniqueness",
      status: "warn",
      summary: `${duplicateKeys.length} duplicate effective route key(s) found`,
      details,
      fixHint: "dedupe route rows with the same effective channel/account/pattern",
      data: { duplicateEffectiveRoutes: duplicateKeys },
    };
  }

  return {
    id: "routes.integrity",
    domain: "sessions",
    title: "Route integrity",
    status: "ok",
    summary: `${routes.length} active route(s) have valid agents and instances`,
    data: { total: routes.length },
  };
}

function duplicateRouteKeys(routes: ReturnType<typeof dbListRoutes>): string[] {
  const counts = new Map<string, number>();
  for (const route of routes) {
    const key = `${route.channel ?? ""}:${route.accountId}:${route.pattern}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .filter(([, count]) => count > 1)
    .map(([key, count]) => `${key} (${count})`)
    .sort((a, b) => a.localeCompare(b));
}

function buildSessionIntegrityCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const orphanSessions = deps.queryRows<{ session_key: string; name: string | null; agent_id: string }>(
    `SELECT s.session_key, s.name, s.agent_id
       FROM sessions s
       LEFT JOIN agents a ON a.id = s.agent_id
      WHERE a.id IS NULL
      ORDER BY s.updated_at DESC
      LIMIT 25`,
  );
  const aborted =
    deps.queryRows<{ total: number }>(
      "SELECT COUNT(*) AS total FROM sessions WHERE COALESCE(aborted_last_run, 0) = 1",
    )[0]?.total ?? 0;
  const noProvider =
    deps.queryRows<{ total: number }>(
      "SELECT COUNT(*) AS total FROM sessions WHERE runtime_provider IS NULL OR runtime_provider = ''",
    )[0]?.total ?? 0;

  if (orphanSessions.length > 0) {
    return {
      id: "sessions.agent_missing",
      domain: "sessions",
      title: "Session agent integrity",
      status: "fail",
      summary: `${orphanSessions.length} sampled session(s) point to missing agents`,
      details: orphanSessions.map((row) => `${row.name ?? row.session_key} -> ${row.agent_id}`),
      fixHint: "restore the agent or reassign/delete the affected session",
      data: { sampled: orphanSessions, aborted, noProvider },
    };
  }

  if (aborted > 0) {
    return {
      id: "sessions.aborted_last_run",
      domain: "sessions",
      title: "Aborted session runs",
      status: "warn",
      summary: `${aborted} session(s) have aborted_last_run set`,
      fixHint: "inspect session traces before assuming the agent is healthy",
      data: { aborted, noProvider },
    };
  }

  return {
    id: "sessions.integrity",
    domain: "sessions",
    title: "Session integrity",
    status: "ok",
    summary:
      noProvider > 0
        ? `sessions are linked to agents; ${noProvider} have no runtime provider`
        : "sessions are linked to agents",
    data: { orphanSessions: 0, aborted, noProvider },
  };
}

function buildChatRouteCoverageCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const rows = deps.queryRows<{ total: number }>(
    `SELECT COUNT(*) AS total
       FROM chats c
      WHERE c.chat_type IN ('group', 'dm')
        AND NOT EXISTS (
          SELECT 1 FROM routes r
           WHERE r.deleted_at IS NULL
             AND r.account_id = c.instance_id
             AND (
               r.pattern = c.normalized_chat_id
               OR r.pattern = c.platform_chat_id
               OR r.pattern = ('group:' || c.normalized_chat_id)
               OR r.pattern = ('dm:' || c.normalized_chat_id)
             )
        )`,
  );
  const total = rows[0]?.total ?? 0;
  if (total > 0) {
    return {
      id: "chats.eligible_without_route",
      domain: "sessions",
      title: "Chat route coverage",
      status: "ok",
      severity: "info",
      summary: `${total} group/dm chat(s) do not have a direct route`,
      fixHint: "treat as drift only for chats expected to be actively routed",
      data: { total },
    };
  }
  return {
    id: "chats.eligible_without_route",
    domain: "sessions",
    title: "Chat route coverage",
    status: "ok",
    summary: "all eligible group/dm chats have direct routes",
    data: { total: 0 },
  };
}

function buildInstanceHealthMetadataCheck(instances: ReturnType<typeof dbListInstances>): LegacyDoctorCheck {
  const enabled = instances.filter((instance) => instance.enabled !== false);
  const missingInstanceId = enabled.filter((instance) => !instance.instanceId);
  if (missingInstanceId.length > 0) {
    return {
      id: "channels.instance_health_missing",
      domain: "channels",
      title: "Instance health metadata",
      status: "warn",
      summary: `${missingInstanceId.length} enabled instance(s) have no provider instance id`,
      details: missingInstanceId.map((instance) => `${instance.name} (${instance.channel})`),
      fixHint: "configure provider instance ids or mark non-live instances disabled",
      data: { enabled: enabled.length, missingInstanceId: missingInstanceId.length },
    };
  }

  return {
    id: "channels.instance_health_missing",
    domain: "channels",
    title: "Instance health metadata",
    status: "ok",
    summary: `${enabled.length} enabled instance(s) expose provider instance ids`,
    data: { enabled: enabled.length },
  };
}

export interface AgentOriginDropRow {
  account: string;
  agent: string | null;
  platformIdentityId: string | null;
  drops: number;
  lastAt: number;
}

/**
 * An inbound message whose sender resolves to an agent identity is dropped as
 * agent-origin before policy and route, and the person sees it read with no
 * answer (02/12, native WhatsApp line). Show those drops, and the agent
 * identities left behind by deleted instances that cause them.
 */
export type HeldMessageSummaryRow = { channelInstance: string } & ChannelHeldMessagesSummary;

/**
 * Messages a channel line holds: it answered the provider `retry` and has not accepted them since. Before WA-6 a line
 * stayed `connected` while every redelivery failed the same way and nothing counted them. Any held message is a
 * warning with its reasons; one held for more than a day says the line will not heal by itself.
 */
export function buildHeldMessagesReport(rows: readonly HeldMessageSummaryRow[], nowMs: number): LegacyDoctorCheck {
  const base = { id: "channels.held_messages", domain: "channels", title: "Held channel messages" } as const;
  const held = rows.filter((row) => row.count > 0);
  if (held.length === 0) {
    return { ...base, status: "ok", summary: "no channel line holds a message" };
  }
  const total = held.reduce((sum, row) => sum + row.count, 0);
  const details = held.map((row) => {
    const reasons = row.reasons.map((entry) => `${entry.reason} ${entry.count}`).join(", ");
    const oldest =
      row.oldestHeldAt !== undefined ? `, oldest held ${Math.round((nowMs - row.oldestHeldAt) / 60000)} min ago` : "";
    return `${row.channelInstance}: ${row.count} held (${reasons || "no reason"})${oldest}`;
  });
  return {
    ...base,
    status: "warn",
    summary: `${total} message(s) held across ${held.length} channel line(s)`,
    details,
    fixHint:
      "a held message is redelivered by the provider and refused the same way each time: read the reason, fix its cause; see ravi channels status",
    data: { lines: held.map((row) => ({ ...row })) },
  };
}

export function buildAgentIdentityHygieneReport(
  retired: readonly PlatformIdentity[],
  drops: readonly AgentOriginDropRow[],
  conflicts: readonly AgentContactIdentityConflict[] = [],
): LegacyDoctorCheck {
  const base = {
    id: "channels.agent_identity_hygiene",
    domain: "channels",
    title: "Agent identities and agent-origin drops",
  } as const;
  const retiredIds = new Set(retired.map((identity) => identity.id));
  const totalDrops = drops.reduce((sum, row) => sum + row.drops, 0);
  const details: string[] = [];
  for (const row of drops) {
    details.push(
      `${row.drops} agent-origin drop(s) on account ${row.account || "-"} as agent ${row.agent ?? "-"} (identity ${
        row.platformIdentityId ?? "-"
      }), last at ${new Date(row.lastAt).toISOString()}`,
    );
  }
  for (const identity of retired) {
    details.push(
      `agent ${identity.ownerId ?? "-"} still owns ${identity.channel} identity ${identity.id} from deleted instance ${
        identity.instanceId
      } (${identity.linkReason ?? "no reason"}): ravi contacts unlink-agent ${identity.id}`,
    );
  }
  for (const { agentIdentity, contactIdentity } of conflicts) {
    details.push(
      `${agentIdentity.channel} ${agentIdentity.platformUserId} is owned by agent ${agentIdentity.ownerId ?? "-"} (${
        agentIdentity.id
      }) and by contact ${contactIdentity.ownerId ?? "-"} (${contactIdentity.id}, instance ${
        contactIdentity.instanceId || "-"
      }): keep one with ravi contacts unlink ${contactIdentity.id} or ravi contacts unlink-agent ${agentIdentity.id}`,
    );
  }
  const data = {
    retiredAgentIdentities: retired.map((identity) => identity.id),
    drops,
    agentContactConflicts: conflicts.map(({ agentIdentity, contactIdentity }) => ({
      agentIdentityId: agentIdentity.id,
      contactIdentityId: contactIdentity.id,
    })),
  };
  const staleDrops = drops.filter((row) => row.platformIdentityId && retiredIds.has(row.platformIdentityId));
  if (staleDrops.length > 0) {
    return {
      ...base,
      status: "fail",
      summary: `${staleDrops.reduce((sum, row) => sum + row.drops, 0)} message(s) in 24h dropped as agent-origin through an identity of a deleted instance`,
      details,
      fixHint:
        "unlink the identities listed below with `ravi contacts unlink-agent <id>`, then ask the senders to write again",
      data,
    };
  }
  if (retired.length > 0 || conflicts.length > 0) {
    const parts = [
      ...(retired.length > 0
        ? [
            `${retired.length} agent identit${retired.length === 1 ? "y" : "ies"} left by deleted instances (ignored by routing; clean up)`,
          ]
        : []),
      ...(conflicts.length > 0
        ? [`${conflicts.length} id(s) owned by both a live agent and a contact (the contact can win on its instance)`]
        : []),
    ];
    return {
      ...base,
      status: "warn",
      summary: parts.join("; "),
      details,
      fixHint: "run the command listed with each identity below",
      data,
    };
  }
  return {
    ...base,
    status: "ok",
    summary:
      totalDrops > 0
        ? `${totalDrops} message(s) in 24h dropped as agent-origin by live agent identities (expected for bot loops)`
        : "no agent-origin drops in 24h and no agent identity left by a deleted instance",
    ...(details.length > 0 ? { details } : {}),
    data,
  };
}

function buildAgentIdentityHygieneCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const since = deps.now().getTime() - 24 * 60 * 60 * 1000;
  const drops = deps
    .queryRows<{ account: string | null; agent: string | null; pi: string | null; drops: number; last_at: number }>(
      `SELECT
         COALESCE(source_account_id, '') AS account,
         json_extract(payload_json, '$.actorAgentId') AS agent,
         json_extract(payload_json, '$.platformIdentityId') AS pi,
         COUNT(*) AS drops,
         MAX(timestamp) AS last_at
       FROM session_events
       WHERE event_type = 'route.rejected'
         AND json_extract(payload_json, '$.reason') = 'agent_actor_observed'
         AND timestamp >= ?
       GROUP BY 1, 2, 3
       ORDER BY drops DESC
       LIMIT 20`,
      [since],
    )
    .map((row) => ({
      account: row.account ?? "",
      agent: row.agent,
      platformIdentityId: row.pi,
      drops: Number(row.drops ?? 0),
      lastAt: Number(row.last_at ?? 0),
    }));
  return buildAgentIdentityHygieneReport(
    deps.listRetiredAgentPlatformIdentities(),
    drops,
    deps.listAgentContactIdentityConflicts(),
  );
}

function buildInboundIdentityResolutionCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const since = deps.now().getTime() - 24 * 60 * 60 * 1000;
  const rows = deps.queryRows<{
    total: number;
    unresolved_actor: number;
    unresolved_owner: number;
  }>(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN actor_type IS NULL OR actor_type = '' OR actor_type = 'unknown' THEN 1 ELSE 0 END) AS unresolved_actor,
       SUM(CASE WHEN contact_id IS NULL AND agent_id IS NULL THEN 1 ELSE 0 END) AS unresolved_owner
     FROM message_metadata
     WHERE created_at >= ?`,
    [since],
  );
  const row = rows[0] ?? { total: 0, unresolved_actor: 0, unresolved_owner: 0 };
  const unresolvedActor = Number(row.unresolved_actor ?? 0);
  const unresolvedOwner = Number(row.unresolved_owner ?? 0);

  if (unresolvedActor > 0) {
    return {
      id: "channels.inbound_actor_unresolved",
      domain: "channels",
      title: "Inbound actor resolution",
      status: "fail",
      summary: `${unresolvedActor} recent inbound metadata row(s) lack actor resolution`,
      fixHint: "fix platform identity to actor resolution before routing/policy debugging",
      data: row,
    };
  }
  if (unresolvedOwner > 0) {
    return {
      id: "channels.inbound_contact_unresolved",
      domain: "channels",
      title: "Inbound owner resolution",
      status: "fail",
      summary: `${unresolvedOwner} recent inbound metadata row(s) lack contact/agent resolution`,
      fixHint: "fix platform identity to contact/agent resolution before routing/policy debugging",
      data: row,
    };
  }
  return {
    id: "channels.inbound_actor_unresolved",
    domain: "channels",
    title: "Inbound identity resolution",
    status: "ok",
    summary: `${row.total ?? 0} recent inbound metadata row(s) have actor and owner resolution`,
    data: row,
  };
}

function buildCostPricingCoverageCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const since = deps.now().getTime() - 7 * 24 * 60 * 60 * 1000;
  const rows = deps.queryRows<{
    model: string;
    pricing_status: string;
    events: number;
    tokens: number;
    total_cost: number;
  }>(
    `SELECT
       model,
       pricing_status,
       COUNT(*) AS events,
       SUM(input_tokens + output_tokens + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)) AS tokens,
       SUM(total_cost_usd) AS total_cost
     FROM cost_events
     WHERE created_at >= ?
     GROUP BY model, pricing_status
     ORDER BY events DESC
     LIMIT 50`,
    [since],
  );
  const unpriced = rows.filter((row) => row.pricing_status !== "priced" && Number(row.tokens ?? 0) > 0);
  if (unpriced.length > 0) {
    return {
      id: "costs.pricing_unpriced_usage",
      domain: "costs",
      title: "Cost pricing coverage",
      status: "warn",
      summary: `${unpriced.length} recent provider/model pricing bucket(s) have token usage without pricing`,
      details: unpriced.slice(0, 8).map((row) => `${row.model}: ${row.events} events, ${row.tokens} tokens`),
      fixHint: "add pricing aliases/catalog coverage, then recompute pricing metadata explicitly",
      data: { unpriced, sampledBuckets: rows.length },
    };
  }
  return {
    id: "costs.pricing_unpriced_usage",
    domain: "costs",
    title: "Cost pricing coverage",
    status: "ok",
    summary: `${rows.length} recent pricing bucket(s) checked`,
    data: { buckets: rows.length },
  };
}

function buildCostCompletenessCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const since = deps.now().getTime() - 7 * 24 * 60 * 60 * 1000;
  const row = deps.queryRows<{ total: number }>(
    `SELECT COUNT(*) AS total
       FROM cost_events
      WHERE created_at >= ?
        AND input_tokens = 0
        AND output_tokens = 0
        AND COALESCE(cache_read_tokens, 0) = 0
        AND COALESCE(cache_creation_tokens, 0) = 0`,
    [since],
  )[0];
  const total = Number(row?.total ?? 0);
  if (total > 0) {
    return {
      id: "costs.event_incomplete_usage",
      domain: "costs",
      title: "Cost event completeness",
      status: "warn",
      summary: `${total} recent cost event(s) have zero token usage`,
      fixHint: "verify provider usage extraction before trusting cost rollups",
      data: { total },
    };
  }
  return {
    id: "costs.event_incomplete_usage",
    domain: "costs",
    title: "Cost event completeness",
    status: "ok",
    summary: "recent cost events include token usage",
    data: { total: 0 },
  };
}

function buildAppManifestCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const results = deps.checkAppManifests(undefined, { cwd: deps.cwd() });
  const invalid = results.filter((result) => !result.ok);
  if (invalid.length > 0) {
    return {
      id: "apps.manifest.invalid",
      domain: "apps",
      title: "App manifests",
      status: "fail",
      summary: `${invalid.length} app manifest(s) are invalid`,
      details: invalid.flatMap((app) => [`${app.id}: ${app.path}`, ...app.errors.slice(0, 3)]),
      fixHint: "run `ravi apps check --json` and fix the manifest errors",
      data: { checked: results.length, invalid },
    };
  }
  const warnings = results.filter((result) => result.warnings.length > 0);
  if (warnings.length > 0) {
    return {
      id: "apps.manifest.invalid",
      domain: "apps",
      title: "App manifests",
      status: "warn",
      summary: `${warnings.length} app manifest(s) have warnings`,
      details: warnings.flatMap((app) => [`${app.id}: ${app.path}`, ...app.warnings.slice(0, 3)]),
      fixHint: "run `ravi apps check --json` and review manifest warnings",
      data: { checked: results.length, warnings },
    };
  }
  return {
    id: "apps.manifest.invalid",
    domain: "apps",
    title: "App manifests",
    status: "ok",
    summary: `${results.length} app manifest(s) are valid`,
    data: { checked: results.length },
  };
}

function buildAppRegistryCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const records = deps.discoverAppManifests({ cwd: deps.cwd() });
  const repo = records
    .filter((record) => record.source === "repo")
    .map((record) => record.id)
    .sort();
  const state = records
    .filter((record) => record.source === "state")
    .map((record) => record.id)
    .sort();
  if (repo.length === 1 && repo[0] === "apps" && state.length > 0) {
    return {
      id: "apps.registry.meta_only",
      domain: "apps",
      title: "App registry source coverage",
      status: "warn",
      summary: `repo registry only exposes meta-app while state has ${state.length} app(s)`,
      details: [`repo: ${repo.join(", ")}`, `state: ${state.join(", ")}`],
      fixHint: "decide whether state apps should be source-controlled or explicitly local-only",
      data: { repo, state },
    };
  }
  return {
    id: "apps.registry.meta_only",
    domain: "apps",
    title: "App registry source coverage",
    status: "ok",
    summary: `${records.length} app manifest(s) discovered across sources`,
    data: { repo, state, total: records.length },
  };
}

function buildDraftSpecProductionCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const draftProduction = deps
    .listSpecFiles()
    .map((path) => ({ path, content: safeRead(path, deps) }))
    .filter((entry) => /^status:\s*draft\s*$/m.test(entry.content))
    .filter((entry) => specAppliesToProduction(entry.content))
    .map((entry) => normalizeRelative(deps.cwd(), entry.path))
    .sort();

  if (draftProduction.length > 0) {
    return {
      id: "specs.draft_applies_to_production",
      domain: "apps",
      title: "Draft specs on production code",
      status: "warn",
      summary: `${draftProduction.length} draft spec(s) apply to production code`,
      details: limitStrings(draftProduction, 12),
      fixHint: "promote stable specs or keep draft status intentional for experimental production surfaces",
      data: { total: draftProduction.length, examples: draftProduction.slice(0, 20) },
    };
  }
  return {
    id: "specs.draft_applies_to_production",
    domain: "apps",
    title: "Draft specs on production code",
    status: "ok",
    summary: "no draft specs apply to production code",
    data: { total: 0 },
  };
}

function buildSkillSpecReferenceCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const missing: string[] = [];
  for (const path of deps.listSkillFiles()) {
    const content = safeRead(path, deps);
    for (const specId of extractSpecReferences(content)) {
      const specPath = join(deps.cwd(), ".ravi", "specs", specId, "SPEC.md");
      if (!deps.exists(specPath)) {
        missing.push(`${normalizeRelative(deps.cwd(), path)} -> ${specId}`);
      }
    }
  }

  if (missing.length > 0) {
    return {
      id: "skills.spec_reference_missing",
      domain: "apps",
      title: "Skill spec references",
      status: "warn",
      summary: `${missing.length} skill spec reference(s) point to missing specs`,
      details: limitStrings(missing, 12),
      fixHint: "fix the skill reference or create the missing spec before relying on that skill",
      data: { total: missing.length, examples: missing.slice(0, 20) },
    };
  }
  return {
    id: "skills.spec_reference_missing",
    domain: "apps",
    title: "Skill spec references",
    status: "ok",
    summary: "skill spec references resolve",
    data: { total: 0 },
  };
}

function buildSdkReturnCoverageCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const registry = deps.getRegistry();
  const publicCommands = registry.commands.filter((command) => !command.cliOnly);
  const missing = publicCommands
    .filter((command) => !command.binary && !command.returns)
    .map((command) => command.fullName)
    .sort();
  const weak = deps.currentWeakPublicReturnCommands(registry);
  const cliOnly = deps.currentCliOnlyCommands(registry);

  if (missing.length > 0) {
    return {
      id: "sdk.returns.missing_public",
      domain: "apps",
      title: "SDK return coverage",
      status: "fail",
      summary: `${missing.length} public command(s) lack @Returns`,
      details: limitStrings(missing, 12),
      fixHint: "add @Returns or @Returns.binary before exposing the command to SDK/OpenAPI",
      data: { publicCommands: publicCommands.length, missing, weak, cliOnly },
    };
  }
  if (weak.length > 0) {
    return {
      id: "sdk.returns.weak_public_new",
      domain: "apps",
      title: "SDK return coverage",
      status: "warn",
      summary: `${weak.length} public command(s) have weak return schemas`,
      details: limitStrings(weak, 12),
      fixHint: "tighten weak return schemas and run `ravi sdk returns validate --json`",
      data: { publicCommands: publicCommands.length, missing, weak, cliOnly },
    };
  }
  return {
    id: "sdk.returns.missing_public",
    domain: "apps",
    title: "SDK return coverage",
    status: "ok",
    summary: `${publicCommands.length} public command(s) have typed returns`,
    data: { publicCommands: publicCommands.length, missing: 0, weak: 0, cliOnly: cliOnly.length },
  };
}

function buildCliMutationMetadataCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const registry = deps.getRegistry();
  const missing = openMutatingCandidates(registry);
  const readMutating = readAccessMutatingCandidates(registry);
  if (missing.length > 0 || readMutating.length > 0) {
    const details = [
      ...missing.map((command) => `missing @CommandAccess: ${command}`),
      ...readMutating.map((command) => `read access on mutating action: ${command}`),
    ];
    return {
      id: "permissions.command_mutation_unclassified",
      domain: "permissions",
      title: "CLI mutation metadata",
      status: "fail",
      severity: "error",
      summary: `${missing.length + readMutating.length} command access metadata issue(s) need review`,
      details: limitStrings(details, 12),
      fixHint:
        'declare mutating commands as @CommandAccess({ kind: "mutate", ... }) or add an explicit allowlist entry for true read-only verbs',
      data: {
        total: missing.length + readMutating.length,
        missing,
        readMutating,
        examples: details.slice(0, 20),
      },
    };
  }
  return {
    id: "permissions.command_mutation_unclassified",
    domain: "permissions",
    title: "CLI mutation metadata",
    status: "ok",
    summary: "no open-scope mutating candidates found by heuristic",
    data: { total: 0 },
  };
}

function buildCliCommandAccessCoverageCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const registry = deps.getRegistry();
  const executableCommands = registry.commands;
  const missing = executableCommands
    .filter((command) => !command.access)
    .map((command) => command.fullName)
    .sort((a, b) => a.localeCompare(b));
  const annotated = executableCommands.length - missing.length;

  if (missing.length > 0) {
    return {
      id: "permissions.command_access.coverage",
      domain: "permissions",
      title: "CLI command access coverage",
      status: "fail",
      summary: `${missing.length} executable command(s) lack @CommandAccess`,
      details: limitStrings(missing, 12),
      fixHint: "add @CommandAccess to every CLI command before treating CLI authorization as complete",
      data: {
        executableCommands: executableCommands.length,
        publicCommands: executableCommands.filter((command) => !command.cliOnly).length,
        cliOnlyCommands: executableCommands.filter((command) => command.cliOnly).length,
        annotated,
        missing: missing.length,
        examples: missing.slice(0, 20),
      },
    };
  }

  return {
    id: "permissions.command_access.coverage",
    domain: "permissions",
    title: "CLI command access coverage",
    status: "ok",
    summary: `${annotated}/${executableCommands.length} executable command(s) declare @CommandAccess`,
    data: {
      executableCommands: executableCommands.length,
      publicCommands: executableCommands.filter((command) => !command.cliOnly).length,
      cliOnlyCommands: executableCommands.filter((command) => command.cliOnly).length,
      annotated,
      missing: 0,
      examples: [],
    },
  };
}

function openMutatingCandidates(registry: RegistrySnapshot): string[] {
  return registry.commands
    .filter((command) => command.scope === "open")
    .filter((command) => !command.access)
    .filter((command) => isLikelyMutatingCommand(command.fullName))
    .map((command) => command.fullName)
    .sort((a, b) => a.localeCompare(b));
}

function readAccessMutatingCandidates(registry: RegistrySnapshot): string[] {
  return registry.commands
    .filter((command) => command.access?.kind === "read")
    .filter((command) => !READ_COMMAND_ACCESS_MUTATION_ALLOWLIST.has(command.fullName))
    .filter((command) => isLikelyMutatingCommand(command.access?.action ?? command.fullName))
    .map((command) => command.fullName)
    .sort((a, b) => a.localeCompare(b));
}

function isLikelyMutatingCommand(fullName: string): boolean {
  const parts = fullName.split(/[^a-zA-Z0-9]+/);
  return parts.some((part) => MUTATING_VERBS.has(part));
}

function buildPermissionProviderRuntimeChainCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const authorizationProviders = deps.getConfiguredPermissionProviders().map((provider) => provider.id);
  const capabilityMaterializers = deps.getConfiguredCapabilityMaterializers().map((provider) => provider.id);
  // A cadeia de autorização é configurável (setting permissions.provider_ids);
  // drift aqui é só id que não resolve para um provider registrado.
  const unavailableAuthorization = authorizationProviders.filter((id) => id.startsWith("unavailable:"));
  const customAuthorization = !sameStringList(authorizationProviders, [...DEFAULT_PERMISSION_PROVIDER_IDS]);
  const expectedMaterializers = [
    "runtime-bootstrap",
    "agent-default-capabilities",
    "agent-identity-permissions",
    "contact-policy-permissions",
  ];
  const authOk =
    authorizationProviders.includes(PINNED_PERMISSION_PROVIDER_ID) && unavailableAuthorization.length === 0;
  const materializersOk = sameStringList(capabilityMaterializers, expectedMaterializers);

  if (!authOk || !materializersOk) {
    return {
      id: "permissions.provider_runtime_default_chain",
      domain: "permissions",
      title: "Permission provider runtime default chain",
      status: "fail",
      severity: "error",
      summary: !authOk
        ? `authorization provider chain is missing ${PINNED_PERMISSION_PROVIDER_ID} or references unregistered providers (${PERMISSION_PROVIDER_IDS_SETTING})`
        : "default permission provider chain drifted from the provider-runtime contract",
      details: [
        `authorization: ${authorizationProviders.join(", ") || "(none)"}`,
        `materializers: ${capabilityMaterializers.join(", ") || "(none)"}`,
      ],
      fixHint: !authOk
        ? `fix or delete the ${PERMISSION_PROVIDER_IDS_SETTING} setting`
        : "restore provider-registry defaults or document the explicit production provider configuration",
      data: {
        authorizationProviders,
        capabilityMaterializers,
        unavailableAuthorization,
        expectedMaterializers,
      },
    };
  }

  return {
    id: "permissions.provider_runtime_default_chain",
    domain: "permissions",
    title: "Permission provider runtime default chain",
    status: "ok",
    summary: customAuthorization
      ? `custom authorization chain from ${PERMISSION_PROVIDER_IDS_SETTING}; materializers match the provider-runtime contract`
      : "default authorization and capability materializer chains match the provider-runtime contract",
    data: {
      authorizationProviders,
      capabilityMaterializers,
      customAuthorization,
    },
  };
}

function buildPermissionProviderRuntimeBoundaryCheck(deps: DoctorDeps): LegacyDoctorCheck {
  if (!looksLikeRaviSourceTree(deps.cwd(), deps.exists)) {
    return {
      id: "permissions.provider_runtime_boundaries",
      domain: "permissions",
      title: "Permission provider runtime boundaries",
      status: "skip",
      severity: "info",
      summary: "cwd is not a Ravi source tree; skipped provider-runtime source check",
      details: ["agent or sandbox cwd is not the Ravi repository"],
      fixHint: "run this check from the Ravi source checkout, not from an agent workspace",
      data: { skipped: true, reason: "not_source_tree" },
    };
  }

  const providerRuntimePath = join(deps.cwd(), "src", "permissions", "provider-runtime.ts");
  const enginePath = join(deps.cwd(), "src", "permissions", "engine.ts");
  const providerRuntimeSource = deps.exists(providerRuntimePath) ? deps.readFile(providerRuntimePath) : "";
  const forbiddenImportPattern = /from\s+["']\.\/(?:engine|capability-context)(?:\.js)?["']/;
  const failures: string[] = [];

  if (deps.exists(enginePath)) {
    failures.push("src/permissions/engine.ts still exists");
  }
  if (!providerRuntimeSource) {
    failures.push("src/permissions/provider-runtime.ts is missing or unreadable");
  } else if (forbiddenImportPattern.test(providerRuntimeSource)) {
    failures.push("provider-runtime imports a retired permission evaluator directly");
  }

  if (failures.length > 0) {
    return {
      id: "permissions.provider_runtime_boundaries",
      domain: "permissions",
      title: "Permission provider runtime boundaries",
      status: "fail",
      severity: "error",
      summary: "provider-runtime boundary checks failed",
      details: failures,
      fixHint: "keep provider storage behind explicit providers and keep deleted native engines out of source",
      data: { failures },
    };
  }

  return {
    id: "permissions.provider_runtime_boundaries",
    domain: "permissions",
    title: "Permission provider runtime boundaries",
    status: "ok",
    summary: "provider-runtime facade is isolated from native engines and provider storage internals",
    data: { enginePresent: false },
  };
}

function buildPermissionLocalOperatorExplicitCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const implicit = deps.authorizePermission({
    permission: "admin",
    objectType: "system",
    objectId: "*",
  });
  const explicitAllowed = deps.localOperatorCan("admin", "system", "*");

  if (implicit.allowed || !explicitAllowed) {
    return {
      id: "permissions.local_operator_explicit",
      domain: "permissions",
      title: "Explicit operator-control authorization",
      status: "fail",
      severity: "error",
      summary: "operator-control authorization is not explicit and fail-closed",
      details: [
        `implicit no-subject decision: ${implicit.allowed ? "allowed" : "denied"} (${implicit.reasonCode})`,
        `explicit operator-control decision: ${explicitAllowed ? "allowed" : "denied"}`,
      ],
      fixHint: "missing subject/context requests must deny; direct local CLI must opt into localOperator explicitly",
      data: {
        implicitAllowed: implicit.allowed,
        implicitReasonCode: implicit.reasonCode,
        explicitAllowed,
      },
    };
  }

  return {
    id: "permissions.local_operator_explicit",
    domain: "permissions",
    title: "Explicit operator-control authorization",
    status: "ok",
    summary: "missing subject/context denies unless the caller explicitly requests operator-control mode",
    data: {
      implicitAllowed: false,
      explicitAllowed: true,
    },
  };
}

function buildPermissionBootstrapScopeCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const contactCapabilities = deps.materializeSubjectCapabilities("contact", "doctor-contact");
  const chatCapabilities = deps.materializeSubjectCapabilities("chat", "doctor-chat");
  const agentCapabilities = deps.materializeSubjectCapabilities("agent", "doctor-agent");
  const automationCapabilities = deps.materializeSubjectCapabilities("automation", "doctor-automation");
  const privilegedBootstrap = [...agentCapabilities, ...automationCapabilities].filter(
    (capability) =>
      capability.permission === "admin" ||
      (capability.objectType === "toolgroup" && capability.permission === "admin") ||
      (capability.objectType === "group" && capability.permission === "admin"),
  );
  const failures: string[] = [];

  if (contactCapabilities.length > 0)
    failures.push(`contact bootstrap grants ${contactCapabilities.length} capability`);
  if (chatCapabilities.length > 0) failures.push(`chat bootstrap grants ${chatCapabilities.length} capability`);
  if (privilegedBootstrap.length > 0) {
    failures.push(`bootstrap grants ${privilegedBootstrap.length} admin capability`);
  }

  if (failures.length > 0) {
    return {
      id: "permissions.runtime_bootstrap_scope",
      domain: "permissions",
      title: "Runtime bootstrap scope",
      status: "fail",
      severity: "error",
      summary: "runtime bootstrap still grants actor/surface or admin authority",
      details: failures,
      fixHint:
        "bootstrap may bridge executor operation only; actor/surface and admin authority must come from real providers",
      data: {
        contactCapabilities: contactCapabilities.length,
        chatCapabilities: chatCapabilities.length,
        privilegedBootstrap: privilegedBootstrap.length,
      },
    };
  }

  return {
    id: "permissions.runtime_bootstrap_scope",
    domain: "permissions",
    title: "Runtime bootstrap scope",
    status: "ok",
    summary: "runtime bootstrap does not grant actor/surface or admin authority",
    data: {
      contactCapabilities: 0,
      chatCapabilities: 0,
      privilegedBootstrap: 0,
    },
  };
}

function buildPermissionChatOnlyCeilingCheck(deps: DoctorDeps): LegacyDoctorCheck {
  let agents: ReturnType<typeof dbListAgents> = [];
  try {
    agents = deps.dbListAgents();
  } catch {
    return {
      id: "permissions.chat_only_ceiling",
      domain: "permissions",
      title: "Chat-only permission ceiling",
      status: "skip",
      severity: "info",
      summary: "cannot inspect chat-only agents because the agent table is unavailable",
      data: { skipped: true, reason: "agents_unavailable" },
    };
  }

  const chatOnlyAgentIds: string[] = [];
  const leaks: string[] = [];
  for (const agent of agents) {
    const config = getAgentRuntimePermissionsConfigFromDefaults(agent.defaults);
    if (config?.profile !== "chat-only") continue;
    chatOnlyAgentIds.push(agent.id);
    const capabilities = deps.materializeSubjectCapabilities("agent", agent.id);
    const effectCaps = capabilities.filter(isToolOrExecCapability);
    if (effectCaps.length > 0) {
      leaks.push(`agent:${agent.id} materializes ${effectCaps.length} tool/exec capability`);
    }
    const identityCaps = deps.materializeSubjectCapabilities("agent_identity", `${agent.id}:chat:doctor-chat-only`, {
      executorAgentId: agent.id,
      compartmentType: "chat",
      compartmentId: "doctor-chat-only",
    });
    const identityEffect = identityCaps.filter(isToolOrExecCapability);
    if (identityEffect.length > 0) {
      leaks.push(`agent_identity:${agent.id} materializes ${identityEffect.length} tool/exec capability`);
    }
  }

  if (leaks.length > 0) {
    return {
      id: "permissions.chat_only_ceiling",
      domain: "permissions",
      title: "Chat-only permission ceiling",
      status: "fail",
      severity: "error",
      summary: "chat-only agents still materialize tool or exec authority",
      details: leaks,
      fixHint:
        'chat-only must persist { profile: "chat-only" } and suppress runtime-bootstrap for the agent and its identity',
      data: {
        chatOnlyAgents: chatOnlyAgentIds.length,
        leaks: leaks.length,
      },
    };
  }

  return {
    id: "permissions.chat_only_ceiling",
    domain: "permissions",
    title: "Chat-only permission ceiling",
    status: "ok",
    summary:
      chatOnlyAgentIds.length > 0
        ? `${chatOnlyAgentIds.length} chat-only agent(s) materialize no tool/exec authority`
        : "no chat-only agents configured; bootstrap birth default unchanged",
    data: {
      chatOnlyAgents: chatOnlyAgentIds.length,
      leaks: 0,
    },
  };
}

function buildPermissionAgentIdentityReadinessCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const now = deps.now().getTime();
  const rows = deps.queryRows<{
    context_id: string;
    kind: string;
    agent_id: string | null;
    session_name: string | null;
    metadata_json: string | null;
  }>(
    `SELECT context_id, kind, agent_id, session_name, metadata_json
     FROM contexts
     WHERE (revoked_at IS NULL OR revoked_at > ?)
       AND (expires_at IS NULL OR expires_at > ?)`,
    [now, now],
  );

  const nonAgentIdentityTurns = rows.filter((row) => {
    if (row.kind !== "turn-runtime") return false;
    const metadata = parseDoctorJsonRecord(row.metadata_json);
    return metadata.authorityMode !== "agent-identity";
  });
  const liveAgentRuntime = rows.filter((row) => row.kind === "agent-runtime");
  const liveAdminBootstrap = rows.filter((row) => row.kind === "admin-bootstrap");

  const failures: string[] = [];
  if (nonAgentIdentityTurns.length > 0) {
    failures.push(`${nonAgentIdentityTurns.length} live turn-runtime context(s) are not agent-identity`);
  }
  if (liveAgentRuntime.length > 0) {
    failures.push(`${liveAgentRuntime.length} live agent-runtime context(s) remain`);
  }
  if (liveAdminBootstrap.length > 0) {
    failures.push(`${liveAdminBootstrap.length} live admin-bootstrap context(s) remain`);
  }

  const sample = [...nonAgentIdentityTurns, ...liveAgentRuntime, ...liveAdminBootstrap].slice(0, 10).map((row) => ({
    contextId: row.context_id,
    kind: row.kind,
    agentId: row.agent_id,
    sessionName: row.session_name,
  }));

  if (failures.length > 0) {
    return {
      id: "permissions.agent_identity_readiness",
      domain: "permissions",
      title: "Agent identity production readiness",
      status: "fail",
      severity: "error",
      summary: "live context inventory still contains non-agent-identity authority roots",
      details: failures,
      fixHint:
        "new dispatch must issue agent-identity turn-runtime contexts only; revoke or migrate remaining agent-runtime/admin-bootstrap roots before full production cutover",
      data: {
        nonAgentIdentityTurns: nonAgentIdentityTurns.length,
        liveAgentRuntime: liveAgentRuntime.length,
        liveAdminBootstrap: liveAdminBootstrap.length,
        sample,
      },
    };
  }

  return {
    id: "permissions.agent_identity_readiness",
    domain: "permissions",
    title: "Agent identity production readiness",
    status: "ok",
    summary: "all live runtime authority roots are agent-identity turn-runtime contexts",
    data: {
      nonAgentIdentityTurns: 0,
      liveAgentRuntime: 0,
      liveAdminBootstrap: 0,
    },
  };
}

function parseDoctorJsonRecord(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function sameStringList(actual: string[], expected: string[]): boolean {
  if (actual.length !== expected.length) return false;
  return actual.every((value, index) => value === expected[index]);
}

function buildUnexpectedFailureCheck(id: string, title: string, error: unknown): LegacyDoctorCheck {
  return {
    id,
    title,
    status: "fail",
    summary: "inspection crashed before this surface could be evaluated",
    details: [error instanceof Error ? error.message : String(error)],
    fixHint: "fix the underlying runtime error before trusting this slice of the doctor report",
    data: {
      error: error instanceof Error ? error.message : String(error),
    },
  };
}

function buildProviderCompatibilityCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const providers = providersUsedByRegisteredAgents(deps);
  const results = providers.map((provider) => ({
    provider,
    issues: deps.getRuntimeCompatibilityIssues(provider, { toolAccessMode: "restricted" }),
  }));
  const failing = results.filter((entry) => entry.issues.length > 0);

  if (failing.length > 0) {
    return {
      id: "runtime.providers",
      title: "Restricted provider compatibility",
      status: "fail",
      summary: `${failing.length} used runtime providers do not support restricted tool access`,
      details: failing.flatMap((entry) => entry.issues.map((issue) => `${entry.provider}: ${issue.message}`)),
      fixHint: "bring the providers used by registered agents back in sync before relying on restricted sessions",
      data: {
        failing: failing.map((entry) => ({
          provider: entry.provider,
          issues: entry.issues.map((issue) => issue.code),
        })),
        checked: providers,
      },
    };
  }

  return {
    id: "runtime.providers",
    title: "Restricted provider compatibility",
    status: "ok",
    summary: "runtime providers used by registered agents support restricted tool access",
    details: results.map((entry) => `${entry.provider}: restricted tool access supported`),
    data: {
      providers: results.map((entry) => entry.provider),
    },
  };
}

function providersUsedByRegisteredAgents(deps: DoctorDeps): RuntimeProviderId[] {
  const registered = deps.listRegisteredRuntimeProviderIds();
  const used = new Set<string>();
  try {
    const agents = deps.dbListAgents();
    if (agents.length === 0) {
      used.add(DEFAULT_RUNTIME_PROVIDER_ID);
    }
    for (const agent of agents) {
      const provider =
        typeof agent.provider === "string" && agent.provider.trim()
          ? agent.provider.trim()
          : DEFAULT_RUNTIME_PROVIDER_ID;
      used.add(provider);
    }
  } catch {
    used.add(DEFAULT_RUNTIME_PROVIDER_ID);
  }
  return registered.filter((id) => used.has(id));
}

const CRON_TARGET_STATUS: Record<CronTargetState, LegacyDoctorCheckStatus> = {
  ok: "ok",
  agent_missing: "fail",
  reply_session_missing: "warn",
  derived_key: "warn",
  unresolved: "warn",
};

const FINDING_ID_MAP: Record<CronTargetState, string> = {
  ok: "cron.ok",
  agent_missing: "cron.agent_missing",
  reply_session_missing: "cron.reply_session_missing",
  derived_key: "cron.routing_derived_key",
  unresolved: "cron.routing_unresolved",
};

const FIX_HINT_MAP: Record<CronTargetState, (job: { id: string }) => string> = {
  ok: () => "",
  agent_missing: (job) => `ravi cron show ${job.id}; ravi cron set ${job.id} agent <agent>`,
  reply_session_missing: (job) => `ravi cron show ${job.id}; ravi cron set ${job.id} reply-session -`,
  derived_key: (job) => `ravi cron show ${job.id}`,
  unresolved: (job) => `ravi cron show ${job.id}; ravi cron disable ${job.id}`,
};

function buildCronTargetsCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const jobs = deps.dbListCronJobs();
  const enabledJobs = jobs.filter((j) => j.enabled);

  if (enabledJobs.length === 0) {
    return {
      id: "cron.targets",
      title: "Cron target resolution",
      status: "ok",
      summary: "no enabled cron jobs to check",
      data: { total: 0, enabled: 0, findings: [] },
    };
  }

  const resolverDeps = {
    getAgent: deps.dbGetAgent,
    getDefaultAgentId: deps.getDefaultAgentId,
    resolveSession: deps.resolveSession,
    deriveSourceFromSessionKey: deps.deriveSourceFromSessionKey,
  };

  const MAX_FINDINGS = 20;
  const findings: Array<{
    id: string;
    cronId: string;
    cronName: string;
    severity: LegacyDoctorCheckStatus;
    state: CronTargetState;
    detail?: string;
    fixHint: string;
  }> = [];

  let worstSeverity: LegacyDoctorCheckStatus = "ok";

  for (const job of enabledJobs) {
    const resolution = resolveCronTarget(job, resolverDeps);
    if (resolution.state === "ok") continue;

    const severity = CRON_TARGET_STATUS[resolution.state];
    if (severity === "fail") worstSeverity = "fail";
    else if (severity === "warn" && worstSeverity !== "fail") worstSeverity = "warn";

    if (findings.length < MAX_FINDINGS) {
      findings.push({
        id: FINDING_ID_MAP[resolution.state],
        cronId: job.id,
        cronName: job.name,
        severity,
        state: resolution.state,
        detail: resolution.detail,
        fixHint: FIX_HINT_MAP[resolution.state](job),
      });
    }
  }

  const totalIssues = findings.length;
  const details = findings.map((f) => `${f.cronId} (${f.cronName}): ${f.state}${f.detail ? ` — ${f.detail}` : ""}`);

  if (totalIssues === 0) {
    return {
      id: "cron.targets",
      title: "Cron target resolution",
      status: "ok",
      summary: `all ${enabledJobs.length} enabled cron jobs have valid targets`,
      data: { total: jobs.length, enabled: enabledJobs.length, findings: [] },
    };
  }

  return {
    id: "cron.targets",
    title: "Cron target resolution",
    status: worstSeverity === "fail" ? "fail" : "ok",
    severity: worstSeverity === "warn" ? "warn" : undefined,
    summary: `${totalIssues} enabled cron jobs have stale or unresolved targets`,
    details,
    fixHint: findings[0]?.fixHint,
    data: {
      total: jobs.length,
      enabled: enabledJobs.length,
      findings,
    },
  };
}

/**
 * Where Claude Code looks for its enterprise MCP configuration
 * (`managed-mcp.json`) on each platform, as Claude Code's documentation of
 * managed MCP lists it: macOS, Windows, and Linux and WSL (spec mcp, RUNBOOK).
 */
export function claudeEnterpriseMcpConfigPath(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-mcp.json";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode\\managed-mcp.json";
  return "/etc/claude-code/managed-mcp.json";
}

/** What the RUNBOOK recorded with that file present, and nothing more. */
function claudeEnterpriseMcpConfigDetail(path: string): string {
  return `${path}: with this enterprise MCP configuration present, Claude Code refused to start with --strict-mcp-config ("You cannot use --strict-mcp-config when an enterprise MCP config is present"), so Ravi's Claude sessions cannot run on this host`;
}

/**
 * The Codex keys the launch would refuse, read from the same layers the launch
 * reads for each Codex agent's directory (system, managed, `$CODEX_HOME`, and
 * the trusted project layers from the project root down to the cwd), so an
 * untrusted project file is left out and a trusted parent layer is counted.
 * File and key only, never a value.
 */
function findCodexKeysNotOverridable(
  agents: readonly McpImportAgent[],
  deps: DoctorDeps,
): { keys: Array<{ path: string; key: string; agentIds: string[] }>; unreadable: string[] } {
  const { system, managed } = deps.codexSystemConfigPaths();
  const codexHome = deps.codexHome();
  const found = new Map<string, { path: string; key: string; agentIds: string[] }>();
  const unreadable = new Set<string>();
  for (const agent of agents) {
    if (agent.runtime !== "codex" || !agent.cwd) continue;
    let sources: ReturnType<typeof collectCodexMcpConfigSources>;
    try {
      sources = collectCodexMcpConfigSources({
        cwd: agent.cwd,
        env: codexHome ? { CODEX_HOME: codexHome } : {},
        homeDir: deps.homeDir(),
        systemConfigPath: system,
        managedConfigPath: managed,
      });
    } catch (error) {
      if (!(error instanceof CodexMcpIsolationError)) throw error;
      // no-cause: the message names the file the launch cannot read (a path, never a value) and becomes a finding.
      unreadable.add(error.message);
      continue;
    }
    for (const source of sources) {
      for (const key of source.keys) {
        if (isCodexOverridableMcpKey(key)) continue;
        const id = `${source.path}\0${key}`;
        const entry = found.get(id) ?? { path: source.path, key, agentIds: [] };
        if (!entry.agentIds.includes(agent.id)) entry.agentIds.push(agent.id);
        found.set(id, entry);
      }
    }
  }
  return { keys: [...found.values()], unreadable: [...unreadable] };
}

interface McpServerViewRow extends Record<string, unknown> {
  name: string;
  origin: string;
  transport: string;
  url_display: string | null;
  command: string | null;
  args_json: string | null;
  env_keys_json: string | null;
}

function parseStringList(text: string | null): string[] {
  try {
    const parsed = JSON.parse(text ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    // no-cause: a damaged list matches no native entry, so the entry is reported as unregistered.
    return [];
  }
}

/**
 * Runtimes load only registered MCP servers. Entries still sitting in a
 * runtime's own configuration (Claude Code, Codex, plugins) are no longer
 * loaded; list them so the operator can import them. Names, paths and
 * reasons only: never a URL or an env value.
 */
function buildNativeMcpCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const agents = mcpImportAgentsOf(deps.dbListAgents().filter((agent) => !agent.remote));
  const discovery = discoverNativeMcpEntries({
    agents,
    homeDir: deps.homeDir(),
    codexHome: deps.codexHome(),
    fs: {
      exists: deps.exists,
      readFile: deps.readFile,
      listDirs: (path) => {
        try {
          return deps
            .readDir(path)
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
        } catch {
          // no-cause: a directory that cannot be listed holds no plugin to report.
          return [];
        }
      },
    },
  });
  let registered: McpImportRegisteredView[] = [];
  try {
    registered = deps
      .queryRows<McpServerViewRow>(
        "SELECT name, origin, transport, url_display, command, args_json, env_keys_json FROM mcp_servers",
      )
      .filter((row) => row.transport === "http" || row.transport === "stdio")
      .map((row) => ({
        name: row.name,
        origin: row.origin,
        transport: row.transport as "http" | "stdio",
        urlDisplay: row.url_display,
        command: row.command,
        args: parseStringList(row.args_json),
        envKeys: parseStringList(row.env_keys_json),
      }));
  } catch {
    // no-cause: without a registry table nothing is registered, so every native entry is reported.
    registered = [];
  }
  const { unregistered, invalidSources } = findUnregisteredNativeMcpEntries(discovery, registered);
  const importable = unregistered.filter((entry) => !entry.unsupported);
  // A Codex key the launch overrides cannot address makes Ravi refuse every Codex session that loads its file,
  // whether or not a registered server covers it: the entry has to leave the file.
  const codexLaunch = findCodexKeysNotOverridable(agents, deps);
  const codexKeysNotOverridable = codexLaunch.keys;
  // A file the launch reads but cannot use refuses every Codex session in that directory; a file discovery already
  // reported as unreadable is not repeated.
  const codexConfigUnreadable = codexLaunch.unreadable.filter(
    (message) => !invalidSources.some((source) => message.includes(source.path)),
  );
  // An enterprise MCP configuration makes Claude Code refuse the strict MCP flag Ravi starts every Claude session with.
  const enterpriseMcpConfigPath = claudeEnterpriseMcpConfigPath(deps.platform());
  const enterpriseMcpConfig = deps.exists(enterpriseMcpConfigPath);
  // Entries no agent's runtime loaded never ran, so they are not counted.
  const loadedEntries = discovery.entries.filter((entry) => entry.agentIds.length > 0).length;
  const data = {
    sources: discovery.sources.length,
    entries: loadedEntries,
    unregistered: unregistered.map((entry) => ({
      kind: entry.kind,
      path: entry.path,
      scope: entry.scope,
      nativeName: entry.nativeName,
      transport: entry.transport,
      agentIds: entry.agentIds,
      unsupported: entry.unsupported,
    })),
    invalidSources: invalidSources.map((source) => ({ kind: source.kind, path: source.path, problem: source.problem })),
    codexKeysNotOverridable,
    codexConfigUnreadable,
    enterpriseMcpConfig: enterpriseMcpConfig ? enterpriseMcpConfigPath : null,
  };
  if (
    unregistered.length === 0 &&
    invalidSources.length === 0 &&
    codexKeysNotOverridable.length === 0 &&
    codexConfigUnreadable.length === 0 &&
    !enterpriseMcpConfig
  ) {
    return {
      id: "mcp.native_unregistered",
      domain: "mcp",
      title: "Runtime-native MCP servers",
      status: "ok",
      summary:
        loadedEntries === 0
          ? "no runtime configuration declares an MCP server"
          : `every runtime-native MCP entry (${loadedEntries}) is registered`,
      data,
    };
  }
  const details = [
    ...unregistered.map(
      (entry) =>
        `${entry.path}${entry.scope ? ` [${entry.scope}]` : ""}: ${entry.nativeName} (${entry.unsupported ? `cannot be imported: ${entry.unsupported}` : (entry.transport ?? "unknown")})`,
    ),
    ...invalidSources.map((source) => `${source.path}: ${source.problem ?? "invalid"}`),
    ...codexKeysNotOverridable.map(
      (entry) =>
        `${entry.path}: Codex MCP server key ${JSON.stringify(entry.key)} is not a bare key, so Ravi cannot turn it off at launch and refuses every Codex session that loads this file until the entry is removed from it`,
    ),
    ...codexConfigUnreadable,
    ...(enterpriseMcpConfig ? [claudeEnterpriseMcpConfigDetail(enterpriseMcpConfigPath)] : []),
  ];
  const summaries = [
    ...(unregistered.length || invalidSources.length
      ? [
          `${unregistered.length} MCP server entr${unregistered.length === 1 ? "y" : "ies"} in runtime configuration ${unregistered.length === 1 ? "is not registered and no longer loads" : "are not registered and no longer load"}${invalidSources.length ? `; ${invalidSources.length} source file${invalidSources.length === 1 ? "" : "s"} could not be read` : ""}`,
        ]
      : []),
    ...(codexKeysNotOverridable.length
      ? [
          `${codexKeysNotOverridable.length} Codex MCP server entr${codexKeysNotOverridable.length === 1 ? "y stops" : "ies stop"} every Codex session that loads ${codexKeysNotOverridable.length === 1 ? "its file" : "their files"}`,
        ]
      : []),
    ...(enterpriseMcpConfig
      ? [`an enterprise MCP configuration (${enterpriseMcpConfigPath}) stops Claude sessions on this host`]
      : []),
    ...(codexConfigUnreadable.length
      ? [
          `${codexConfigUnreadable.length} Codex configuration file${codexConfigUnreadable.length === 1 ? "" : "s"} the launch reads could not be read`,
        ]
      : []),
  ];
  const fixHints = [
    ...(unregistered.length || invalidSources.length
      ? [
          importable.length
            ? "review the plan with `ravi mcp import`, then run it with --execute; entries that cannot be imported are registered with `ravi mcp add`"
            : "register these servers with `ravi mcp add`, or remove them from the runtime configuration",
        ]
      : []),
    ...(codexKeysNotOverridable.length
      ? [
          "remove each named entry from its Codex configuration file (register the server under a bare name with `ravi mcp import` or `ravi mcp add` first if it is still wanted)",
        ]
      : []),
    ...(enterpriseMcpConfig
      ? [`remove ${enterpriseMcpConfigPath} on the host or move the Claude agents to another runtime`]
      : []),
    ...(codexConfigUnreadable.length ? ["fix or remove each named Codex configuration file"] : []),
  ];
  return {
    id: "mcp.native_unregistered",
    domain: "mcp",
    title: "Runtime-native MCP servers",
    status: "warn",
    summary: summaries.join("; "),
    details,
    fixHint: fixHints.join("; "),
    data,
  };
}

function buildCodexHookCheck(hooksPath: string, deps: DoctorDeps): LegacyDoctorCheck {
  const raw = deps.exists(hooksPath) ? safeReadDoctorFile(hooksPath, deps) : null;
  const before = inspectCodexHookConfig(raw, hooksPath);
  let repaired = false;
  let after = before;

  if (!before.ok) {
    try {
      const result = ensureCodexBashHookConfig(dirname(hooksPath));
      repaired = result.changed;
      after = inspectCodexHookConfig(deps.exists(hooksPath) ? safeReadDoctorFile(hooksPath, deps) : null, hooksPath);
    } catch (error) {
      return {
        id: "codex.bash-hook",
        title: "Global Codex bash hook",
        status: "fail",
        summary: before.reasons[0] ?? "failed to inspect or rewrite ~/.codex/hooks.json",
        details: [hooksPath, ...before.reasons, error instanceof Error ? error.message : String(error)],
        fixHint: buildCodexHookFixHint(before),
        data: {
          path: hooksPath,
          exists: before.exists,
          valid: false,
          matcherOk: before.matcherOk,
          staleCommand: before.staleCommand,
          preferredCommand: before.preferredCommand,
          repaired: false,
          reasons: before.reasons,
        },
      };
    }
  }

  if (!after.ok) {
    return {
      id: "codex.bash-hook",
      title: "Global Codex bash hook",
      status: "fail",
      summary: after.reasons[0] ?? "global Codex hooks file exists but Ravi bash governance is missing",
      details: [hooksPath, ...after.reasons],
      fixHint: buildCodexHookFixHint(after),
      data: {
        path: hooksPath,
        exists: after.exists,
        valid: false,
        matcherOk: after.matcherOk,
        staleCommand: after.staleCommand,
        preferredCommand: after.preferredCommand,
        repaired,
        reasons: after.reasons,
      },
    };
  }

  if (before.staleCommand || !before.matcherOk || before.staleStatus) {
    return {
      id: "codex.bash-hook",
      title: "Global Codex bash hook",
      status: "fail",
      summary: before.staleCommand
        ? `stale PreToolUse command \`${RAVI_CODEX_LEGACY_TOOL_HOOK_COMMAND}\` was rewritten to \`${RAVI_CODEX_BASH_HOOK_COMMAND}\``
        : !before.matcherOk
          ? `invalid PreToolUse matcher was rewritten to \`${RAVI_CODEX_BASH_HOOK_MATCHER}\``
          : "legacy Ravi Codex hook group was rewritten to the bash-only matcher",
      details: [
        hooksPath,
        ...before.reasons,
        repaired ? "rewrote ~/.codex/hooks.json" : "hooks file already matched after reread",
      ],
      fixHint:
        "respawn the live Codex app-server without wiping session history so it reloads hooks.json; stale `codex-tool-hook` invocations are now accepted as an alias",
      data: {
        path: hooksPath,
        exists: true,
        valid: true,
        matcherOk: before.matcherOk,
        staleCommand: before.staleCommand,
        preferredCommand: before.preferredCommand,
        repaired,
        reasons: before.reasons,
      },
    };
  }

  return {
    id: "codex.bash-hook",
    title: "Global Codex bash hook",
    status: "ok",
    summary: "Ravi Codex bash governance is present in ~/.codex/hooks.json",
    details: [hooksPath],
    data: {
      path: hooksPath,
      exists: true,
      valid: true,
      matcherOk: true,
      staleCommand: false,
      preferredCommand: true,
      repaired: false,
    },
  };
}

function safeReadDoctorFile(path: string, deps: DoctorDeps): string | null {
  try {
    return deps.readFile(path);
  } catch {
    return null;
  }
}

function buildCodexHookFixHint(inspection: { staleCommand: boolean; matcherOk: boolean }): string {
  if (inspection.staleCommand) {
    return `rewrite ~/.codex/hooks.json so PreToolUse uses \`ravi context ${RAVI_CODEX_BASH_HOOK_COMMAND}\` instead of \`${RAVI_CODEX_LEGACY_TOOL_HOOK_COMMAND}\``;
  }
  if (!inspection.matcherOk) {
    return `rewrite ~/.codex/hooks.json so PreToolUse matcher is exactly \`${RAVI_CODEX_BASH_HOOK_MATCHER}\``;
  }
  return `rewrite ~/.codex/hooks.json so \`PreToolUse\` for \`${RAVI_CODEX_BASH_HOOK_MATCHER}\` points at \`ravi context ${RAVI_CODEX_BASH_HOOK_COMMAND}\``;
}

function printDoctorReport(report: DoctorReport, options: { full?: boolean } = {}): void {
  console.log("\nRavi doctor\n");
  console.log(
    `Summary: ${report.summary.errors} error, ${report.summary.warnings} warn, ${report.summary.infos} info (${report.summary.checks.total} checks)`,
  );

  if (options.full) {
    console.log(
      `Runtime: ${report.runtime.version ?? "-"} ${report.runtime.branch ?? "-"} ${report.runtime.commit ?? "-"}`,
    );
  }

  for (const severity of ["error", "warn", "info"] as const) {
    const findings = report.findings.filter((finding) => finding.severity === severity);
    if (findings.length === 0) continue;
    if (severity === "info" && !options.full) {
      console.log(`\n[INFO] ${findings.length} informational finding(s). Use --full to show them.`);
      continue;
    }
    console.log(`\n${SEVERITY_LABEL[severity]}`);
    for (const finding of findings) {
      console.log(`- ${finding.id}: ${finding.summary}`);
      if (options.full) {
        for (const evidence of finding.evidence) {
          console.log(`  - ${evidence.label}${evidence.value !== undefined ? `: ${evidence.value}` : ""}`);
        }
        if (finding.fixHint) {
          console.log(`  fix: ${finding.fixHint}`);
        }
      }
    }
  }

  console.log("");
}

function limitIssueDetails(entries: string[], label: string): string[] {
  if (entries.length === 0) {
    return [];
  }

  const limit = 8;
  const selected = entries.slice(0, limit).map((entry) => `${label}: ${entry}`);
  if (entries.length > limit) {
    selected.push(`${label}: +${entries.length - limit} more`);
  }
  return selected;
}

function limitStrings(entries: string[], limit: number): string[] {
  const selected = entries.slice(0, limit);
  if (entries.length > limit) selected.push(`+${entries.length - limit} more`);
  return selected;
}

function inferProjectRootFromBundlePath(bundlePath: string | null | undefined): string | null {
  if (!bundlePath) return null;
  const normalized = bundlePath.replace(/\\/g, "/");
  if (normalized.endsWith("/dist/bundle/index.js")) {
    return dirname(dirname(dirname(bundlePath)));
  }
  if (normalized.endsWith("/src/cli/index.ts")) {
    return dirname(dirname(dirname(bundlePath)));
  }
  return null;
}

function listFilesUnder(root: string, fileName: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > 8) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== ".git" && entry.name !== "dist") {
          visit(path, depth + 1);
        }
      } else if (entry.isFile() && entry.name === fileName) {
        found.push(path);
      }
    }
  };
  visit(root, 0);
  return found.sort();
}

function safeRead(path: string, deps: DoctorDeps): string {
  try {
    return deps.readFile(path);
  } catch {
    return "";
  }
}

function specAppliesToProduction(content: string): boolean {
  const appliesToMatch = content.match(/applies_to:\n([\s\S]*?)(?:\n[a-zA-Z_]+:|\n---)/);
  const body = appliesToMatch?.[1] ?? "";
  return /-\s+(src\/|packages\/|bin\/)/.test(body);
}

function extractSpecReferences(content: string): string[] {
  const refs = new Set<string>();
  const patterns = [/ravi\s+specs\s+get\s+([a-z0-9][a-z0-9/-]*)/gi, /specs\s+get\s+([a-z0-9][a-z0-9/-]*)/gi];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      if (match[1]) refs.add(match[1]);
    }
  }
  return Array.from(refs).sort((a, b) => a.localeCompare(b));
}

function normalizeRelative(root: string, path: string): string {
  const normalizedRoot = resolve(root);
  const normalizedPath = resolve(path);
  return normalizedPath.startsWith(normalizedRoot) ? normalizedPath.slice(normalizedRoot.length + 1) : normalizedPath;
}

function readGitInfo(cwd: string): GitInfo {
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8" }).trim();
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf8" }).trim();
    const porcelain = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
    const branchLine = execFileSync("git", ["status", "-sb"], { cwd, encoding: "utf8" }).split("\n")[0] ?? "";
    const ahead = Number(branchLine.match(/ahead (\d+)/)?.[1] ?? 0);
    const behind = Number(branchLine.match(/behind (\d+)/)?.[1] ?? 0);
    return {
      branch,
      commit,
      dirty: porcelain.trim().length > 0,
      ahead,
      behind,
    };
  } catch {
    return {};
  }
}

function readPackageVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

const OUTSIDE_REACHABLE_EXEC_FIX_HINT =
  "Make these agents chat-only (`ravi agents permissions <id> chat-only`) or close their outside routes if outsiders should not be able to drive them: such an agent can read local files and run commands, and a full-access one can run them as the operator (including `ravi knowledge`).";

/**
 * Agents people outside the org can reach and that can read local files or
 * run code (warning). It never gates `ravi knowledge`: the operator's own
 * turn does not depend on other agents (spec knowledge, owner decision
 * 07/12/2026). It stays here because such an agent can be talked into
 * reading what other sessions left on disk.
 */
function buildOutsideReachableExecCheck(deps: DoctorDeps): LegacyDoctorCheck {
  let report: ReturnType<typeof inspectOutsideReachableExec>;
  try {
    report = deps.inspectOutsideReachableExec({
      listAgents: deps.dbListAgents,
      listInstances: deps.dbListInstances,
      listRoutes: deps.dbListRoutes,
    });
  } catch (error) {
    return {
      id: "permissions.outside_reachable_exec",
      domain: "permissions",
      title: "Outside-reachable agents that run code",
      status: "warn",
      summary: "cannot read agents, instances and routes, so outside-reachable agents are unknown",
      fixHint: OUTSIDE_REACHABLE_EXEC_FIX_HINT,
      data: {
        reason: "exposure_unavailable",
        cause: redactDiagnosticText(error instanceof Error ? error.message : String(error)),
      },
    };
  }
  if (!report.ok) {
    return {
      id: "permissions.outside_reachable_exec",
      domain: "permissions",
      title: "Outside-reachable agents that run code",
      status: "warn",
      summary: `${report.offenders.length} agent(s) reachable from outside the org can read files or run code (a full-access one can run commands as the operator)`,
      details: report.offenders.map(
        (offender) => `agent:${offender.agentId} (${offender.profile}): ${offender.reasons.join("; ")}`,
      ),
      fixHint: OUTSIDE_REACHABLE_EXEC_FIX_HINT,
      data: {
        checkedAgents: report.checkedAgents,
        offenders: report.offenders.map((offender) => offender.agentId),
      },
    };
  }
  return {
    id: "permissions.outside_reachable_exec",
    domain: "permissions",
    title: "Outside-reachable agents that run code",
    status: "ok",
    summary: `no outside-reachable agent can read files or run code (${report.checkedAgents} agent(s) checked)`,
    data: { checkedAgents: report.checkedAgents, offenders: [] },
  };
}

/**
 * Shell cron and shell triggers run as the operator. A command that runs a
 * script from an agent's workspace lets that agent change what the operator
 * runs next (warn only: existing workflows rely on it).
 */
function buildShellAutomationWorkspaceCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const base = {
    id: "permissions.shell_automation_in_agent_workspace",
    domain: "permissions",
    title: "Shell automation in an agent workspace",
  };
  if (!deps.listShellAutomations) {
    return { ...base, status: "skip", summary: "shell automations are not available to this check" };
  }
  let exposures: ReturnType<typeof findShellAutomationsInAgentWorkspaces>;
  try {
    exposures = findShellAutomationsInAgentWorkspaces(deps.listShellAutomations(), deps.dbListAgents());
  } catch (error) {
    return {
      ...base,
      status: "warn",
      severity: "warn",
      summary: `cannot read crons, triggers or agents: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (exposures.length === 0) {
    return { ...base, status: "ok", summary: "no shell cron or trigger runs code from an agent workspace" };
  }
  return {
    ...base,
    status: "warn",
    severity: "warn",
    summary: `${exposures.length} shell cron/trigger(s) run as the operator from a folder an agent can write`,
    details: exposures.map(
      (item) => `${item.kind}:${item.id}${item.name ? ` (${item.name})` : ""} → agent:${item.agentId} at ${item.path}`,
    ),
    fixHint:
      "Move the script to a folder no agent writes (outside every agent cwd), or accept that the agent can change what the operator runs.",
    data: { exposures },
  };
}

/** Knowledge contact memory: misconfigurations that silently disable parts of F2 (warn only). */
function buildKnowledgeF2SetupCheck(deps: DoctorDeps): LegacyDoctorCheck {
  const base = { id: "knowledge.f2_setup", domain: "knowledge", title: "Knowledge contact memory" };
  let settings: ReturnType<typeof knowledgeSettings>;
  try {
    settings = deps.knowledgeSettings();
  } catch {
    return {
      ...base,
      status: "skip",
      severity: "info",
      summary: "cannot read the knowledge settings",
      data: { skipped: true, reason: "settings_unavailable" },
    };
  }
  const memoryAgents = settings.contactMemoryAgents;
  const curator = settings.curatorAgent;
  if (memoryAgents.length === 0 && !curator) {
    return { ...base, status: "ok", summary: "contact memory and the curator are off", data: { enabled: false } };
  }

  const problems: string[] = [];
  if (memoryAgents.length > 0 && !settings.project) {
    problems.push("knowledge.contactMemory.agents is set but knowledge.project is not: gaps stay pending");
  }
  if (memoryAgents.length > 0 && !safely(() => deps.resolveOwnerDirectTarget(), null)) {
    problems.push(
      "no single owner contact (tag permission-owner) with a direct chat: no morning DM and no write-after-read card",
    );
  }
  if (curator && !safely(() => deps.agentHasNoExec(curator), false)) {
    problems.push(`curator agent ${curator} can run tools or code: the curator is skipped`);
  }
  const codexAgents = [...new Set([...memoryAgents, ...(curator ? [curator] : [])])].filter((agentId) => {
    const agent = safely(() => deps.dbGetAgent(agentId), null);
    return (agent?.provider ?? DEFAULT_RUNTIME_PROVIDER_ID) === "codex";
  });
  if (codexAgents.length > 0 && !safely(() => deps.codexKnowledgeParityHolds(), false)) {
    problems.push(`codex parity fixture fails for ${codexAgents.join(", ")}: the packet and curator refuse codex`);
  }
  if (memoryAgents.length > 0 && safely(() => deps.listInboxSubscriptions({ enabledOnly: true }).length, 0) === 0) {
    problems.push(
      "no enabled Console inbox subscription: knowledge.gap.answered and knowledge.marks.changed never arrive",
    );
  }

  if (problems.length === 0) {
    return { ...base, status: "ok", summary: "contact memory is configured", data: { enabled: true, problems: 0 } };
  }
  return {
    ...base,
    status: "warn",
    severity: "warn",
    summary: `${problems.length} contact memory setting(s) need attention`,
    details: problems,
    fixHint: "Fix the listed knowledge.* settings (`ravi settings set <key> <value>`) and rerun `ravi doctor`.",
    data: { enabled: true, problems: problems.length },
  };
}

function safely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}
