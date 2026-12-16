import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NatsExposureReport } from "../../security/nats-exposure.js";
import type { OmniDbAuthReport } from "../../security/omni-db-auth.js";
import type { StateDirPermissionsInspection } from "../../security/state-dir-permissions.js";
import { PREPARE_STATE_COMMAND } from "../../db/state-readiness.js";
import type { ManagedRuntimeMemberIdentity } from "../../managed-runtime.js";
import { runnerReleaseGuardAdapter } from "../../channels/runner-release-status.js";
import {
  buildChannelRunnerReleaseCheck,
  buildNativeChannelRuntimeCheck,
  buildAgentIdentityHygieneReport,
  buildHeldMessagesReport,
  buildRuntimeCredentialPoolsCheck,
  inspectDoctor,
  probeDoctorRunnerAdapters,
  runDoctor,
  buildContactSandboxCheck,
  buildOwnerPresenceCheck,
} from "./doctor.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function natsReport(overrides: Partial<NatsExposureReport> = {}): NatsExposureReport {
  return {
    status: "loopback_only",
    natsUrl: "nats://127.0.0.1:4222",
    host: "127.0.0.1",
    port: 4222,
    reachableAddresses: [],
    authRequired: null,
    tlsRequired: null,
    firewall: "on",
    message: "NATS port 4222 is not reachable on any non-loopback address",
    remediation: [],
    ...overrides,
  };
}

function stateDirPermissions(
  path: string,
  overrides: Partial<StateDirPermissionsInspection> = {},
): StateDirPermissionsInspection {
  return {
    path,
    supported: true,
    exists: true,
    isDirectory: true,
    isSymlink: false,
    ownedByCurrentUser: true,
    mode: 0o700,
    modeOctal: "0700",
    groupOrOtherAccess: false,
    setgid: false,
    ...overrides,
  };
}

const EXPOSED_NATS = natsReport({
  status: "exposed",
  reachableAddresses: ["192.168.1.10:4222"],
  authRequired: false,
  tlsRequired: false,
  firewall: "off",
  message: "NATS port 4222 accepts unauthenticated connections from the network (192.168.1.10:4222)",
  remediation: ["bind nats-server to loopback: start it with `-a 127.0.0.1`", "enable the host firewall"],
});

function makeHealthyDeps() {
  const home = makeTempDir("ravi-doctor-home-");
  const stateDir = join(home, ".ravi");
  const tempDir = join(home, "tmp");
  mkdirSync(tempDir, { recursive: true });
  const cwd = "/repo";
  const providerRuntimePath = join(cwd, "src", "permissions", "provider-runtime.ts");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "ravi.db"), "");
  writeFileSync(join(stateDir, "insights.db"), "");
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(
    join(home, ".codex", "hooks.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "^(Bash|shell)$",
              hooks: [
                {
                  type: "command",
                  command: "ravi context codex-bash-hook",
                  statusMessage: "ravi codex bash permission gate",
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
  );

  return {
    inspectCliRuntimeTarget: () => ({
      cliExecPath: "/usr/local/bin/ravi",
      cliBundlePath: "/repo/dist/bundle/index.js",
      dbPath: join(stateDir, "ravi.db"),
      daemon: {
        online: true,
        execPath: "/repo/dist/bundle/index.js",
        cwd: "/repo",
        matchesCli: true,
      },
      instance: null,
    }),
    getRaviStateDir: () => stateDir,
    getRaviDbPath: () => join(stateDir, "ravi.db"),
    dbListAgents: () =>
      [
        { id: "main", cwd: "/agents/main", provider: "claude" },
        { id: "codex-dev", cwd: "/agents/codex-dev", provider: "codex" },
      ] as any,
    dbListInstances: () =>
      [
        {
          name: "main",
          enabled: true,
          channel: "whatsapp",
          instanceId: "inst_main",
          dmPolicy: "open",
          groupPolicy: "open",
          createdAt: 1,
          updatedAt: 1,
        },
      ] as any,
    dbListRoutes: () => [] as any,
    getDefaultAgentId: () => "main",
    inspectAgentInstructionFiles: () => ({
      state: "agents-canonical" as const,
      agents: null,
      claude: null,
    }),
    listTaskAutomations: () =>
      [
        { id: "a1", enabled: true },
        { id: "a2", enabled: false },
      ] as any,
    getRuntimeCompatibilityIssues: () => [],
    listRegisteredRuntimeProviderIds: () => ["codex", "claude"] as any,
    inspectExecutionPlane: () =>
      ({
        plane: "host",
        runtimeContext: false,
        hostEvidence: { stateDir: true, sqliteDb: true, cloudCredentials: true, cliGatewaySocket: false },
        markers: [],
        daemonIsolationLikely: false,
        sourceTree: true,
      }) as any,
    getConfiguredPermissionProviders: () => [{ id: "operator-control" }, { id: "context-capabilities" }] as any,
    getConfiguredCapabilityMaterializers: () =>
      [
        { id: "runtime-bootstrap" },
        { id: "agent-default-capabilities" },
        { id: "agent-identity-permissions" },
        { id: "contact-policy-permissions" },
      ] as any,
    authorizePermission: () => ({ allowed: false, reasonCode: "missing_subject" }) as any,
    localOperatorCan: () => true,
    materializeSubjectCapabilities: (subjectType: string, subjectId: string) =>
      subjectType === "agent" && subjectId === "main"
        ? [{ permission: "view", objectType: "agent", objectId: "*" }]
        : [],
    checkAppManifests: () => [] as any,
    observeOwnerPresence: () => ({ kind: "owner" as const, ownerContactIds: ["owner-1"] }),
    discoverAppManifests: () => [] as any,
    getRegistry: () => ({ commands: [] }) as any,
    currentWeakPublicReturnCommands: () => [],
    currentCliOnlyCommands: () => [],
    queryRows: (sql: string) => {
      if (sql.includes("sqlite_master")) {
        return [
          { name: "agents" },
          { name: "instances" },
          { name: "routes" },
          { name: "chats" },
          { name: "message_metadata" },
          { name: "cost_events" },
          { name: "session_turns" },
          { name: "schema_migrations" },
        ] as any;
      }
      if (sql.includes("PRAGMA user_version")) {
        return [{ user_version: 1 }] as any;
      }
      if (sql.includes("message_metadata")) {
        return [{ total: 0, unresolved_actor: 0, unresolved_owner: 0 }] as any;
      }
      if (sql.includes("COUNT(*) AS total")) {
        return [{ total: 0 }] as any;
      }
      return [] as any;
    },
    listSpecFiles: () => [],
    listSkillFiles: () => [],
    getGitInfo: () => ({ branch: "main", commit: "abc123", dirty: false, ahead: 0, behind: 0 }),
    dbListCronJobs: () =>
      [
        {
          id: "cron-1",
          name: "Daily",
          enabled: true,
          agentId: "main",
          executionType: "agent",
          schedule: { type: "every", every: 1_800_000 },
          sessionTarget: "main",
          message: "hello",
          deleteAfterRun: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ] as any,
    dbGetAgent: (id: string) => (id === "main" || id === "codex-dev" ? { id } : null) as any,
    resolveSession: () => null as any,
    deriveSourceFromSessionKey: () => null as any,
    exists: (path: string) =>
      [
        stateDir,
        tempDir,
        cwd,
        join(stateDir, "ravi.db"),
        join(stateDir, "insights.db"),
        join(home, ".codex", "hooks.json"),
        providerRuntimePath,
      ].includes(path),
    readFile: (path: string) =>
      path === providerRuntimePath
        ? 'import { contextCapabilitiesProvider } from "./context-capabilities-provider.js";'
        : readFileSync(path, "utf8"),
    readDir: () => [] as any,
    homeDir: () => home,
    cwd: () => cwd,
    now: () => new Date("2026-06-08T12:00:00.000Z"),
    tempDir: () => tempDir,
    statDisk: () => ({ totalBytes: 500 * 1024 ** 3, freeBytes: 200 * 1024 ** 3, deviceId: 66 }),
    probeDir: () => ({ ok: true }),
    diskThresholds: () => ({ warnFreeBytes: 15 * 1024 ** 3, criticalFreeBytes: 5 * 1024 ** 3 }),
    measureStorage: async () => ({ areas: [], retentionCandidates: [] }),
    probeNatsExposure: async () => natsReport(),
    probeOmniDatabaseAuth: async () => omniDbReport(),
    inspectStateDirPermissions: (path: string) => stateDirPermissions(path),
    inspectOutsideReachableExec: () => ({ ok: true, offenders: [], checkedAgents: 2 }),
    knowledgeSettings: () => knowledgeSettingsFixture(),
    resolveOwnerDirectTarget: () => ({
      channel: "whatsapp",
      accountId: "main",
      to: "5511999999999@s.whatsapp.net",
      chatId: "5511999999999@s.whatsapp.net",
      contactId: "c_owner",
    }),
    agentHasNoExec: () => true,
    codexKnowledgeParityHolds: () => true,
    listInboxSubscriptions: () => [{ id: "sub_1" }],
    inspectNativeChannelRuntime: () => ({ channels: [], runnerStatus: null }),
    inspectRuntimeCredentialPools: () => [],
    listRetiredAgentPlatformIdentities: () => [],
    listAgentContactIdentityConflicts: () => [],
    listHeldMessageSummaries: () => [],
    inspectManagedRuntime: () => null,
    probeChannelRunnerAdapters: async () => null,
  };
}

function knowledgeSettingsFixture(overrides: Record<string, unknown> = {}) {
  return {
    contactMemoryAgents: [] as string[],
    project: null as string | null,
    curatorAgent: null as string | null,
    digestTime: "08:00",
    digestTimezone: "America/Sao_Paulo",
    ownerTarget: null as string | null,
    egressAllow: () => null,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("inspectDoctor", () => {
  it("reports a healthy runtime when all critical substrates are in place", async () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor(deps);

    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.id === "runtime.daemon")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "codex.bash-hook")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "agents.instructions")?.status).toBe("pass");
    expect(report.findings.find((finding) => finding.id === "tasks.automations")?.summary).toContain(
      "2 task automations",
    );
    expect(report.findings.every((finding) => finding.severity !== "error")).toBe(true);
  });

  it("fails and rewrites a stale codex-tool-hook command", () => {
    const deps = makeHealthyDeps();
    const hooksPath = join(deps.homeDir(), ".codex", "hooks.json");
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "^(Bash|shell)$",
                hooks: [
                  {
                    type: "command",
                    command: "ravi context codex-tool-hook",
                    statusMessage: "ravi codex native tool permission gate",
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    const report = inspectDoctor(deps);
    const check = report.checks.find((item) => item.id === "codex.bash-hook");
    const finding = report.findings.find((item) => item.id === "codex.bash-hook");
    expect(check?.status).toBe("fail");
    expect(check?.data?.staleCommand).toBe(true);
    expect(finding?.summary).toContain("codex-tool-hook");
    expect(finding?.summary).toContain("codex-bash-hook");

    const rewritten = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(rewritten.hooks.PreToolUse).toHaveLength(1);
    expect(rewritten.hooks.PreToolUse[0]?.matcher).toBe("^(Bash|shell)$");
    expect(rewritten.hooks.PreToolUse[0]?.hooks[0]?.command).toContain("codex-bash-hook");
    expect(rewritten.hooks.PreToolUse[0]?.hooks[0]?.command).not.toContain("codex-tool-hook");
  });

  it("fails and repairs an invalid PreToolUse matcher", () => {
    const deps = makeHealthyDeps();
    const hooksPath = join(deps.homeDir(), ".codex", "hooks.json");
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "^(Bash|shell|exec_command|view_image)$",
                hooks: [
                  {
                    type: "command",
                    command: "ravi context codex-bash-hook",
                    statusMessage: "ravi codex bash permission gate",
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    const report = inspectDoctor(deps);
    const check = report.checks.find((item) => item.id === "codex.bash-hook");
    const finding = report.findings.find((item) => item.id === "codex.bash-hook");
    expect(check?.status).toBe("fail");
    expect(check?.data?.matcherOk).toBe(false);
    expect(finding?.summary).toContain("^(Bash|shell)$");

    const rewritten = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(rewritten.hooks.PreToolUse[0]?.matcher).toBe("^(Bash|shell)$");
  });

  it("accepts a custom authorization chain made of registered providers", () => {
    const deps = makeHealthyDeps();
    deps.getConfiguredPermissionProviders = () => [{ id: "operator-control" }, { id: "external-authority" }] as any;
    const report = inspectDoctor(deps);
    const check = report.checks.find((item) => item.id === "permissions.provider_runtime_default_chain");
    expect(check?.status).toBe("pass");
    expect(check?.data?.customAuthorization).toBe(true);
  });

  it("fails the authorization chain check when operator-control is missing", () => {
    const deps = makeHealthyDeps();
    deps.getConfiguredPermissionProviders = () => [{ id: "external-authority" }] as any;
    const report = inspectDoctor(deps);
    const check = report.checks.find((item) => item.id === "permissions.provider_runtime_default_chain");
    expect(check?.status).toBe("fail");
  });

  it("fails the authorization chain check when a configured provider is unregistered", () => {
    const deps = makeHealthyDeps();
    deps.getConfiguredPermissionProviders = () => [{ id: "operator-control" }, { id: "unavailable:nao-existe" }] as any;
    const report = inspectDoctor(deps);
    const check = report.checks.find((item) => item.id === "permissions.provider_runtime_default_chain");
    expect(check?.status).toBe("fail");
    expect(check?.data?.unavailableAuthorization).toEqual(["unavailable:nao-existe"]);
  });

  it("passes the disk/temp pressure check when free space is healthy", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor(deps);
    const check = report.checks.find((item) => item.id === "runtime.disk_space_low");
    expect(check?.status).toBe("pass");
    expect(check?.domain).toBe("runtime");
    expect(check?.data?.thresholds).toEqual({
      criticalFreeBytes: 5 * 1024 ** 3,
      warnFreeBytes: 15 * 1024 ** 3,
    });
    const targets = (check?.data?.targets ?? []) as Array<{ label: string; writeProbeOk: boolean }>;
    expect(targets.map((t) => t.label).sort()).toEqual(["cwd", "state", "temp"]);
    expect(targets.every((t) => t.writeProbeOk)).toBe(true);
  });

  it("warns the disk/temp pressure check when free space is below the operational margin", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      statDisk: () => ({ totalBytes: 100 * 1024 ** 3, freeBytes: 10 * 1024 ** 3, deviceId: 66 }),
    });
    const check = report.checks.find((item) => item.id === "runtime.disk_space_low");
    expect(check?.status).toBe("fail");
    expect(check?.severity).toBe("warn");
  });

  it("judges free space in absolute GiB, not percent: 14 GiB free on a 460 GiB disk is a warning", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      statDisk: () => ({ totalBytes: 460 * 1024 ** 3, freeBytes: 14 * 1024 ** 3, deviceId: 66 }),
    });
    const check = report.checks.find((item) => item.id === "runtime.disk_space_low");
    expect(check?.severity).toBe("warn");
    const healthy = inspectDoctor({
      ...deps,
      statDisk: () => ({ totalBytes: 460 * 1024 ** 3, freeBytes: 30 * 1024 ** 3, deviceId: 66 }),
    });
    // 93% used, 30 GiB free: above the warn band, so no warning.
    expect(healthy.checks.find((item) => item.id === "runtime.disk_space_low")?.status).toBe("pass");
  });

  it("uses the configured bands", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      diskThresholds: () => ({ warnFreeBytes: 50 * 1024 ** 3, criticalFreeBytes: 20 * 1024 ** 3 }),
      statDisk: () => ({ totalBytes: 460 * 1024 ** 3, freeBytes: 30 * 1024 ** 3, deviceId: 66 }),
    });
    const check = report.checks.find((item) => item.id === "runtime.disk_space_low");
    expect(check?.severity).toBe("warn");
    expect(check?.data?.thresholds).toEqual({ warnFreeBytes: 50 * 1024 ** 3, criticalFreeBytes: 20 * 1024 ** 3 });
  });

  it("names what uses the disk and the dry-run retention candidates when the disk is short", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor(
      {
        ...deps,
        statDisk: () => ({ totalBytes: 460 * 1024 ** 3, freeBytes: 2 * 1024 ** 3, deviceId: 66 }),
      },
      {
        storage: {
          areas: [
            { id: "updates", path: `${deps.homeDir()}/.ravi/updates`, kind: "retention", bytes: 4 * 1024 ** 3 },
            {
              id: "jetstream",
              path: `${deps.homeDir()}/.ravi/jetstream`,
              kind: "state",
              bytes: 1024 ** 3,
              note: "message queue; never delete",
            },
          ],
          retentionCandidates: [
            {
              area: "tasks",
              path: `${deps.homeDir()}/.ravi/tasks`,
              count: 12,
              olderThanDays: 30,
              oldest: "2026-09-01",
            },
          ],
        },
      },
    );
    const check = report.checks.find((item) => item.id === "runtime.disk_space_low");
    const storage = check?.data?.storage as {
      areas: Array<{ id: string; path: string; kind: string }>;
      retentionCandidates: Array<{ area: string; count: number }>;
      deletes: string;
    };
    expect(storage.areas.map((area) => area.id)).toEqual(["updates", "jetstream"]);
    expect(storage.areas[0]?.path.startsWith("~/")).toBe(true);
    expect(storage.retentionCandidates[0]).toMatchObject({ area: "tasks", count: 12 });
    expect(storage.deletes).toContain("nothing");
    const finding = report.findings.find((item) => item.id === "runtime.disk_space_low");
    expect(JSON.stringify(finding?.evidence)).toContain("dry-run, nothing deleted");
  });

  it("keeps every retention count in the evidence when many areas are measured", () => {
    const deps = makeHealthyDeps();
    const areas = Array.from({ length: 8 }, (_, index) => ({
      id: `area-${index}`,
      path: `${deps.homeDir()}/.ravi/area-${index}`,
      kind: "retention" as const,
      bytes: (10 - index) * 1024 ** 3,
    }));
    const report = inspectDoctor(
      {
        ...deps,
        statDisk: () => ({ totalBytes: 460 * 1024 ** 3, freeBytes: 2 * 1024 ** 3, deviceId: 66 }),
      },
      {
        storage: {
          areas,
          retentionCandidates: [
            { area: "tasks", path: `${deps.homeDir()}/.ravi/tasks`, count: 12, olderThanDays: 30 },
            { area: "jobs", path: `${deps.homeDir()}/.ravi/jobs/runs`, count: 7, olderThanDays: 14 },
            {
              area: "artifacts",
              path: `${deps.homeDir()}/.ravi/artifacts/blobs`,
              count: 5000,
              olderThanDays: 90,
              partial: true,
            },
          ],
        },
      },
    );
    const finding = report.findings.find((item) => item.id === "runtime.disk_space_low");
    const evidence = JSON.stringify(finding?.evidence);
    expect(finding?.evidence?.length).toBe(12);
    expect(evidence).toContain("tasks: 12 entries");
    expect(evidence).toContain("jobs: 7 entries");
    expect(evidence).toContain("artifacts: at least 5000 entries");
    expect(evidence).toContain("scan stopped early");
    expect(evidence).toContain("area-0");
    const check = report.checks.find((item) => item.id === "runtime.disk_space_low");
    expect((check?.data?.storage as { areas: unknown[] } | undefined)?.areas).toHaveLength(8);
  });

  it("errors the disk/temp pressure check when free space is critically low", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      statDisk: () => ({ totalBytes: 100 * 1024 ** 3, freeBytes: 512 * 1024 ** 2, deviceId: 66 }),
    });
    const check = report.checks.find((item) => item.id === "runtime.disk_space_low");
    expect(check?.status).toBe("fail");
    expect(check?.severity).toBe("error");
    expect(report.summary.errors).toBeGreaterThan(0);
  });

  it("errors the disk/temp pressure check when a directory cannot pass the write/remove smoke test", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      probeDir: (path: string) =>
        path === deps.tempDir() ? { ok: false, error: "ENOSPC: no space left on device" } : { ok: true },
    });
    const check = report.checks.find((item) => item.id === "runtime.disk_space_low");
    expect(check?.status).toBe("fail");
    expect(check?.severity).toBe("error");
    const targets = (check?.data?.targets ?? []) as Array<{ label: string; writeProbeOk: boolean; severity: string }>;
    expect(targets.find((t) => t.label === "temp")?.writeProbeOk).toBe(false);
    expect(targets.find((t) => t.label === "temp")?.severity).toBe("fail");
  });

  it("redacts home-relative paths in the disk/temp pressure evidence", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor(deps);
    const check = report.checks.find((item) => item.id === "runtime.disk_space_low");
    const targets = (check?.data?.targets ?? []) as Array<{ label: string; path: string }>;
    expect(targets.find((t) => t.label === "state")?.path.startsWith("~/")).toBe(true);
  });

  it("returns the disk/temp pressure check under the runtime domain filter", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor(deps, { domain: "runtime" });
    expect(report.checks.some((item) => item.id === "runtime.disk_space_low")).toBe(true);
  });

  it("surfaces fail and warn states when critical config is missing or divergent", () => {
    const home = makeTempDir("ravi-doctor-bad-home-");
    const stateDir = join(home, ".ravi");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "ravi.db"), "");

    const report = inspectDoctor({
      inspectCliRuntimeTarget: () => ({
        cliExecPath: "/old/bin/ravi",
        cliBundlePath: "/old/dist/bundle/index.js",
        dbPath: join(stateDir, "ravi.db"),
        daemon: {
          online: false,
          execPath: null,
          cwd: null,
          matchesCli: null,
        },
        instance: null,
      }),
      getRaviStateDir: () => stateDir,
      getRaviDbPath: () => join(stateDir, "ravi.db"),
      dbListAgents: () =>
        [
          { id: "legacy", cwd: "/agents/legacy", provider: "claude" },
          { id: "broken", cwd: "/agents/broken", provider: "codex" },
        ] as any,
      dbListInstances: () => [] as any,
      dbListRoutes: () => [] as any,
      inspectAgentInstructionFiles: (cwd: string) =>
        ({
          state: cwd.includes("legacy") ? "legacy-claude-canonical" : "divergent-custom-both",
          agents: null,
          claude: null,
        }) as any,
      listTaskAutomations: () => [] as any,
      getRuntimeCompatibilityIssues: (provider) =>
        provider === "codex"
          ? [
              {
                code: "restricted_tool_access_unsupported",
                message: "codex cannot do restricted access",
              },
            ]
          : [],
      inspectExecutionPlane: () =>
        ({
          plane: "host",
          runtimeContext: false,
          hostEvidence: { stateDir: true, sqliteDb: true, cloudCredentials: false, cliGatewaySocket: false },
          markers: [],
          daemonIsolationLikely: false,
          sourceTree: false,
        }) as any,
      checkAppManifests: () => [] as any,
      observeOwnerPresence: () => ({ kind: "owner" as const, ownerContactIds: ["owner-1"] }),
      discoverAppManifests: () => [] as any,
      getRegistry: () => ({ commands: [] }) as any,
      currentWeakPublicReturnCommands: () => [],
      currentCliOnlyCommands: () => [],
      queryRows: (sql: string) => {
        if (sql.includes("sqlite_master")) {
          return [] as any;
        }
        if (sql.includes("PRAGMA user_version")) {
          return [{ user_version: 0 }] as any;
        }
        if (sql.includes("message_metadata")) {
          return [{ total: 0, unresolved_actor: 0, unresolved_owner: 0 }] as any;
        }
        if (sql.includes("COUNT(*) AS total")) {
          return [{ total: 0 }] as any;
        }
        return [] as any;
      },
      listSpecFiles: () => [],
      listSkillFiles: () => [],
      getGitInfo: () => ({ branch: "main", commit: "abc123", dirty: false, ahead: 0, behind: 0 }),
      exists: (path: string) => path === stateDir || path === join(stateDir, "ravi.db"),
      readFile: () => "",
      readDir: () => [] as any,
      homeDir: () => home,
      cwd: () => "/repo",
      now: () => new Date("2026-06-08T12:00:00.000Z"),
    });

    expect(report.summary.errors).toBeGreaterThan(0);
    expect(report.summary.warnings).toBeGreaterThan(0);
    expect(report.checks.find((check) => check.id === "runtime.daemon")?.status).toBe("fail");
    expect(report.checks.find((check) => check.id === "substrate.insights-db")?.severity).toBe("warn");
    expect(report.checks.find((check) => check.id === "codex.bash-hook")?.status).toBe("fail");
    expect(report.checks.find((check) => check.id === "agents.instructions")?.status).toBe("fail");
    expect(report.checks.find((check) => check.id === "runtime.providers")?.status).toBe("fail");
  });

  it("does not flag mutating public commands that declare command access metadata", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      getRegistry: () =>
        ({
          commands: [
            {
              fullName: "demo.create",
              scope: "open",
              returns: true,
              access: { kind: "mutate", resource: "demo", action: "create", risk: "medium" },
            },
          ],
        }) as any,
    });

    expect(report.checks.find((check) => check.id === "permissions.command_mutation_unclassified")?.status).toBe(
      "pass",
    );
    expect(report.checks.find((check) => check.id === "permissions.command_access.coverage")?.data).toMatchObject({
      publicCommands: 1,
      annotated: 1,
      missing: 0,
    });
  });

  it("fails mutation metadata when a mutating action is declared as read access", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      getRegistry: () =>
        ({
          commands: [
            {
              fullName: "daemon.restart",
              scope: "open",
              returns: true,
              access: { kind: "read", resource: "daemon", action: "restart", risk: "low" },
            },
          ],
        }) as any,
    });

    const check = report.checks.find((item) => item.id === "permissions.command_mutation_unclassified");
    expect(check?.status).toBe("fail");
    expect(check?.data).toMatchObject({
      total: 1,
      readMutating: ["daemon.restart"],
    });
  });

  it("does not flag explicitly allowlisted read-only commands with mutating-looking names", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      getRegistry: () =>
        ({
          commands: [
            {
              fullName: "crm.pipeline.policy.send-window-check",
              scope: "open",
              returns: true,
              access: { kind: "read", resource: "crm.pipeline.policy", action: "send-window-check", risk: "low" },
            },
          ],
        }) as any,
    });

    const check = report.checks.find((item) => item.id === "permissions.command_mutation_unclassified");
    expect(check?.status).toBe("pass");
    expect(check?.data).toMatchObject({ total: 0 });
  });

  it("fails command access coverage when a public command lacks metadata", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      getRegistry: () =>
        ({
          commands: [
            {
              fullName: "demo.list",
              scope: "open",
              returns: true,
            },
          ],
        }) as any,
    });

    expect(report.checks.find((check) => check.id === "permissions.command_access.coverage")?.status).toBe("fail");
    expect(report.checks.find((check) => check.id === "permissions.command_access.coverage")?.data).toMatchObject({
      publicCommands: 1,
      annotated: 0,
      missing: 1,
    });
  });

  it("reports cron targets with stale agents as fail", () => {
    const deps = makeHealthyDeps();
    deps.dbListCronJobs = () =>
      [
        {
          id: "cron-stale",
          name: "Stale Job",
          enabled: true,
          agentId: "deleted-agent",
          executionType: "agent",
          schedule: { type: "every", every: 1_800_000 },
          sessionTarget: "main",
          message: "hello",
          deleteAfterRun: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ] as any;
    deps.dbGetAgent = () => null as any;

    const report = inspectDoctor(deps);
    const cronCheck = report.checks.find((check) => check.id === "cron.targets");
    expect(cronCheck).toBeDefined();
    expect(cronCheck!.status).toBe("fail");
    const findings = (cronCheck!.data as any).findings;
    expect(findings).toHaveLength(1);
    expect(findings[0].id).toBe("cron.agent_missing");
    expect(findings[0].fixHint).toContain("ravi cron show");
  });

  it("reports derived-key routing as warn", () => {
    const deps = makeHealthyDeps();
    deps.dbListCronJobs = () =>
      [
        {
          id: "cron-derived",
          name: "Derived Job",
          enabled: true,
          agentId: "main",
          executionType: "agent",
          replySession: "agent:main:whatsapp:main:group:123",
          schedule: { type: "every", every: 1_800_000 },
          sessionTarget: "main",
          message: "hello",
          deleteAfterRun: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ] as any;
    deps.resolveSession = () => null as any;
    deps.deriveSourceFromSessionKey = () => ({
      channel: "whatsapp",
      accountId: "main",
      chatId: "group:123",
    });

    const report = inspectDoctor(deps);
    const cronCheck = report.checks.find((check) => check.id === "cron.targets");
    expect(cronCheck).toBeDefined();
    expect(cronCheck!.status).toBe("pass");
    expect(cronCheck!.severity).toBe("warn");
    const findings = (cronCheck!.data as any).findings;
    expect(findings[0].id).toBe("cron.routing_derived_key");
  });

  it("reports ok when all cron targets are valid", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor(deps);
    const cronCheck = report.checks.find((check) => check.id === "cron.targets");
    expect(cronCheck).toBeDefined();
    expect(cronCheck!.status).toBe("pass");
  });

  it("reports ok when no enabled crons exist", () => {
    const deps = makeHealthyDeps();
    deps.dbListCronJobs = () => [] as any;

    const report = inspectDoctor(deps);
    const cronCheck = report.checks.find((check) => check.id === "cron.targets");
    expect(cronCheck).toBeDefined();
    expect(cronCheck!.status).toBe("pass");
    expect(report.findings.find((finding) => finding.id === "cron.targets")?.summary).toContain("no enabled");
  });

  it("shell jobs without notification targets are ok, not agent_missing", () => {
    const deps = makeHealthyDeps();
    deps.dbListCronJobs = () =>
      [
        {
          id: "cron-shell",
          name: "Shell Job",
          enabled: true,
          agentId: "ghost",
          executionType: "shell",
          shellCommand: "echo ok",
          schedule: { type: "every", every: 1_800_000 },
          sessionTarget: "main",
          message: "",
          deleteAfterRun: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ] as any;
    deps.dbGetAgent = () => null as any;

    const report = inspectDoctor(deps);
    const cronCheck = report.checks.find((check) => check.id === "cron.targets");
    expect(cronCheck).toBeDefined();
    expect(cronCheck!.status).toBe("pass");
  });

  it("does not fail restricted providers for unused built-in pi", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      listRegisteredRuntimeProviderIds: () => ["codex", "claude", "pi"] as any,
      dbListAgents: () => [{ id: "main", cwd: "/agents/main", provider: "codex" }] as any,
      getRuntimeCompatibilityIssues: (provider) =>
        provider === "pi"
          ? [
              {
                code: "restricted_tool_access_unsupported",
                message:
                  "Runtime provider 'pi' requires full tool and executable access because Ravi permission hooks are unsupported",
              },
            ]
          : [],
    });

    expect(report.checks.find((check) => check.id === "runtime.providers")?.status).toBe("pass");
    expect(JSON.stringify(report.checks.find((check) => check.id === "runtime.providers"))).not.toContain("pi");
  });

  it("does not treat a sandboxed daemon probe as host-offline", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      inspectCliRuntimeTarget: () => ({
        ...deps.inspectCliRuntimeTarget(),
        daemon: { online: false, execPath: null, cwd: null, matchesCli: null },
      }),
      inspectExecutionPlane: () =>
        ({
          plane: "provider-sandbox",
          runtimeContext: true,
          hostEvidence: { stateDir: true, sqliteDb: true, cloudCredentials: true, cliGatewaySocket: true },
          markers: ["codex-sandbox", "runtime-context-key"],
          daemonIsolationLikely: true,
          sourceTree: false,
        }) as any,
    });

    const daemon = report.checks.find((check) => check.id === "runtime.daemon");
    const isolation = report.checks.find((check) => check.id === "runtime.isolation");
    expect(daemon?.status).toBe("skip");
    expect(daemon?.severity).toBe("warn");
    expect(daemon?.data).toMatchObject({ isolated: true, plane: "provider-sandbox" });
    expect(isolation?.status).toBe("pass");
    expect(isolation?.severity).toBe("warn");
    expect(JSON.stringify(isolation)).not.toContain("pi");
  });

  it("skips provider-runtime source checks outside a Ravi source tree", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      cwd: () => "/agents/main",
      exists: (path: string) => path === deps.getRaviStateDir() || path === deps.getRaviDbPath(),
    });

    expect(report.checks.find((check) => check.id === "permissions.provider_runtime_boundaries")?.status).toBe("skip");
  });

  it("reports chat-only ceiling honestly", () => {
    const deps = makeHealthyDeps();
    const unused = inspectDoctor(deps);
    expect(unused.checks.find((check) => check.id === "permissions.chat_only_ceiling")?.status).toBe("pass");
    expect(unused.findings.find((finding) => finding.id === "permissions.chat_only_ceiling")?.summary).toContain(
      "no chat-only agents configured",
    );

    const leaking = inspectDoctor({
      ...deps,
      dbListAgents: () =>
        [
          {
            id: "reception",
            cwd: "/agents/reception",
            provider: "claude",
            defaults: { runtimePermissions: { profile: "chat-only" } },
          },
        ] as any,
      materializeSubjectCapabilities: (subjectType: string) =>
        subjectType === "agent" ? [{ permission: "use", objectType: "tool", objectId: "*" }] : [],
    });
    expect(leaking.checks.find((check) => check.id === "permissions.chat_only_ceiling")?.status).toBe("fail");
    expect(leaking.findings.find((finding) => finding.id === "permissions.chat_only_ceiling")?.summary).toContain(
      "still materialize tool or exec authority",
    );

    const honest = inspectDoctor({
      ...deps,
      dbListAgents: () =>
        [
          {
            id: "reception",
            cwd: "/agents/reception",
            provider: "claude",
            defaults: { runtimePermissions: { profile: "chat-only" } },
          },
        ] as any,
      materializeSubjectCapabilities: () => [],
    });
    expect(honest.checks.find((check) => check.id === "permissions.chat_only_ceiling")?.status).toBe("pass");
    expect(honest.findings.find((finding) => finding.id === "permissions.chat_only_ceiling")?.summary).toContain(
      "1 chat-only agent",
    );
  });

  it("fails provider-runtime boundaries only inside a Ravi source tree", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor({
      ...deps,
      cwd: () => "/repo",
      exists: (path: string) =>
        path === "/repo/src/cli/commands/doctor.ts" ||
        path === "/repo/src/cli/commands/pages.ts" ||
        path === deps.getRaviStateDir() ||
        path === deps.getRaviDbPath(),
    });

    expect(report.checks.find((check) => check.id === "permissions.provider_runtime_boundaries")?.status).toBe("fail");
  });
});

function omniDbReport(overrides: Partial<OmniDbAuthReport> = {}): OmniDbAuthReport {
  return {
    status: "requires_credentials",
    databaseUrl: "postgresql://omni:***@127.0.0.1:5432/omni",
    host: "127.0.0.1",
    port: 5432,
    user: "omni",
    database: "omni",
    passwordlessAddresses: [],
    addresses: [{ address: "127.0.0.1", state: "password_required" }],
    message: 'Omni\'s database asks user "omni" for a password',
    remediation: [],
    ...overrides,
  };
}

const PASSWORDLESS_OMNI_DB: OmniDbAuthReport = omniDbReport({
  status: "no_password_login",
  databaseUrl: "postgresql://root@localhost:5432/omni",
  user: "root",
  passwordlessAddresses: ["127.0.0.1", "::1"],
  addresses: [
    { address: "127.0.0.1", state: "accepts_without_password" },
    { address: "::1", state: "accepts_without_password" },
  ],
  message: 'Omni\'s database lets user "root" log in to "omni" without a password on 127.0.0.1, ::1',
  remediation: ["replace the `trust` lines for Omni's database in pg_hba.conf with `scram-sha-256`"],
});

describe("doctor Omni database authentication check", () => {
  it("passes when Omni's database asks for a password", () => {
    const report = inspectDoctor(makeHealthyDeps(), { omniDbAuth: omniDbReport() });
    const check = report.checks.find((item) => item.id === "runtime.omni_db_auth");
    expect(check?.status).toBe("pass");
    expect(check?.domain).toBe("runtime");
    expect(report.summary.warnings).toBe(0);
  });

  it("warns when Omni's database lets its user in without a password, with remediation", () => {
    const report = inspectDoctor(makeHealthyDeps(), { omniDbAuth: PASSWORDLESS_OMNI_DB });
    const check = report.checks.find((item) => item.id === "runtime.omni_db_auth");
    expect(check?.status).toBe("fail");
    expect(check?.severity).toBe("warn");
    expect(report.summary.warnings).toBe(1);
    const finding = report.findings.find((item) => item.id === "runtime.omni_db_auth");
    expect(finding?.fixHint).toContain("scram-sha-256");
    const labels = finding?.evidence.map((evidence) => evidence.label) ?? [];
    expect(labels).toContain("address ::1: accepts_without_password (plaintext probe, no TLS)");
    expect(finding?.data).toMatchObject({ status: "no_password_login", passwordlessAddresses: ["127.0.0.1", "::1"] });
  });

  it("skips when not probed, not configured, remote or unknown", () => {
    expect(inspectDoctor(makeHealthyDeps()).checks.find((item) => item.id === "runtime.omni_db_auth")?.status).toBe(
      "skip",
    );
    for (const status of ["not_configured", "remote", "unknown"] as const) {
      const report = inspectDoctor(makeHealthyDeps(), { omniDbAuth: omniDbReport({ status }) });
      expect(report.checks.find((item) => item.id === "runtime.omni_db_auth")?.status).toBe("skip");
      expect(report.summary.warnings).toBe(0);
    }
  });

  it("runs the async probe in runDoctor, only for the runtime domain, and survives a throwing probe", async () => {
    const deps = makeHealthyDeps();
    let probes = 0;
    const originalLog = console.log;
    console.log = () => {};
    try {
      const warned = await runDoctor(
        { json: true },
        {
          ...deps,
          probeOmniDatabaseAuth: async () => {
            probes++;
            return PASSWORDLESS_OMNI_DB;
          },
        },
      );
      expect(warned.checks.find((item) => item.id === "runtime.omni_db_auth")?.status).toBe("fail");
      await runDoctor(
        { json: true, domain: "apps" },
        {
          ...deps,
          probeOmniDatabaseAuth: async () => {
            probes++;
            return PASSWORDLESS_OMNI_DB;
          },
        },
      );
      const thrown = await runDoctor(
        { json: true },
        {
          ...deps,
          probeOmniDatabaseAuth: async () => {
            throw new Error("probe exploded");
          },
        },
      );
      expect(thrown.checks.find((item) => item.id === "runtime.omni_db_auth")?.status).toBe("skip");
    } finally {
      console.log = originalLog;
    }
    expect(probes).toBe(1);
  });
});

describe("doctor security checks", () => {
  it("passes NATS exposure and state dir permissions when private", () => {
    const deps = makeHealthyDeps();
    const report = inspectDoctor(deps, { natsExposure: natsReport() });

    expect(report.summary.warnings).toBe(0);
    const nats = report.checks.find((check) => check.id === "runtime.nats_exposure");
    expect(nats?.status).toBe("pass");
    expect(nats?.domain).toBe("runtime");
    expect(report.checks.find((check) => check.id === "substrate.state-dir-permissions")?.status).toBe("pass");
  });

  it("skips the NATS exposure check when it was not probed", () => {
    const report = inspectDoctor(makeHealthyDeps());
    expect(report.checks.find((check) => check.id === "runtime.nats_exposure")?.status).toBe("skip");
  });

  it("warns when NATS is exposed to the network, with evidence and remediation", () => {
    const report = inspectDoctor(makeHealthyDeps(), { natsExposure: EXPOSED_NATS });

    const check = report.checks.find((item) => item.id === "runtime.nats_exposure");
    expect(check?.status).toBe("fail");
    expect(check?.severity).toBe("warn");
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(1);

    const finding = report.findings.find((item) => item.id === "runtime.nats_exposure");
    const labels = finding?.evidence.map((evidence) => evidence.label) ?? [];
    expect(labels).toContain("status: exposed");
    expect(labels).toContain("reachable: 192.168.1.10:4222");
    expect(labels).toContain("host firewall: off");
    expect(labels.some((label) => label.includes("-a 127.0.0.1"))).toBe(true);
    expect(finding?.fixHint).toContain("-a 127.0.0.1");
    expect(finding?.data).toMatchObject({ status: "exposed", firewall: "off" });
  });

  it("warns when NATS is remote over plaintext", () => {
    const report = inspectDoctor(makeHealthyDeps(), {
      natsExposure: natsReport({ status: "remote_plaintext", message: "NATS is remote over plaintext" }),
    });
    const check = report.checks.find((item) => item.id === "runtime.nats_exposure");
    expect(check?.status).toBe("fail");
    expect(check?.severity).toBe("warn");
  });

  it("does not warn when NATS is reachable but requires auth, or remote over TLS", () => {
    for (const status of ["exposed_auth_required", "remote"] as const) {
      const report = inspectDoctor(makeHealthyDeps(), { natsExposure: natsReport({ status }) });
      expect(report.checks.find((item) => item.id === "runtime.nats_exposure")?.status).toBe("pass");
      expect(report.summary.warnings).toBe(0);
    }
  });

  it("warns when the state dir has group/other permission bits", () => {
    const deps = makeHealthyDeps();
    const stateDir = deps.getRaviStateDir();
    const report = inspectDoctor({
      ...deps,
      inspectStateDirPermissions: (path: string) =>
        stateDirPermissions(path, { mode: 0o755, modeOctal: "0755", groupOrOtherAccess: true }),
    });

    const check = report.checks.find((item) => item.id === "substrate.state-dir-permissions");
    expect(check?.status).toBe("fail");
    expect(check?.severity).toBe("warn");
    const finding = report.findings.find((item) => item.id === "substrate.state-dir-permissions");
    expect(finding?.evidence.map((evidence) => evidence.label)).toEqual([`path: ${stateDir}`, "mode: 0755"]);
    expect(finding?.fixHint).toContain(`chmod 700 ${stateDir}`);
    expect(finding?.data).toMatchObject({ path: stateDir, mode: "0755" });
  });

  it("skips state dir permissions when unsupported or missing", () => {
    const deps = makeHealthyDeps();
    for (const overrides of [{ supported: false }, { exists: false, mode: null, modeOctal: null }]) {
      const report = inspectDoctor({
        ...deps,
        inspectStateDirPermissions: (path: string) => stateDirPermissions(path, overrides),
      });
      expect(report.checks.find((item) => item.id === "substrate.state-dir-permissions")?.status).toBe("skip");
    }
  });
});

describe("runDoctor", () => {
  it("runs the async NATS probe and reports exposure", async () => {
    const deps = makeHealthyDeps();
    const originalLog = console.log;
    console.log = () => {};
    let report: Awaited<ReturnType<typeof runDoctor>>;
    try {
      report = await runDoctor({ json: true }, { ...deps, probeNatsExposure: async () => EXPOSED_NATS });
    } finally {
      console.log = originalLog;
    }
    expect(report.checks.find((item) => item.id === "runtime.nats_exposure")?.status).toBe("fail");
  });

  it("skips the NATS probe for unrelated domains and survives probe failures", async () => {
    const deps = makeHealthyDeps();
    let probes = 0;
    const originalLog = console.log;
    console.log = () => {};
    try {
      await runDoctor(
        { json: true, domain: "apps" },
        {
          ...deps,
          probeNatsExposure: async () => {
            probes++;
            return EXPOSED_NATS;
          },
        },
      );
      const report = await runDoctor(
        { json: true },
        {
          ...deps,
          probeNatsExposure: async () => {
            throw new Error("probe exploded");
          },
        },
      );
      expect(report.checks.find((item) => item.id === "runtime.nats_exposure")?.status).toBe("skip");
    } finally {
      console.log = originalLog;
    }
    expect(probes).toBe(0);
  });

  it("prints JSON output when requested", async () => {
    const deps = makeHealthyDeps();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      await runDoctor({ json: true }, deps);
    } finally {
      console.log = originalLog;
    }

    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? "{}");
    expect(payload.summary.errors).toBe(0);
    expect(payload.ok).toBe(true);
    expect(Array.isArray(payload.checks)).toBe(true);
    expect(payload.checks.some((check: { id: string }) => check.id === "codex.bash-hook")).toBe(true);
    expect(Array.isArray(payload.findings)).toBe(true);
  });

  describe("knowledge checks", () => {
    function knowledgeChecks(report: ReturnType<typeof inspectDoctor>) {
      return {
        exposure: report.checks.find((check) => check.id === "permissions.outside_reachable_exec"),
        f2: report.checks.find((check) => check.id === "knowledge.f2_setup"),
        f2Finding: report.findings.find((finding) => finding.id === "knowledge.f2_setup"),
      };
    }

    it("passes both checks with healthy deps", () => {
      const { exposure, f2 } = knowledgeChecks(inspectDoctor(makeHealthyDeps()));
      expect(exposure?.status).toBe("pass");
      expect(f2?.status).toBe("pass");
    });

    it("passes the F2 check when contact memory is configured", () => {
      const { f2 } = knowledgeChecks(
        inspectDoctor({
          ...makeHealthyDeps(),
          knowledgeSettings: () =>
            knowledgeSettingsFixture({ contactMemoryAgents: ["main"], project: "acme", curatorAgent: "main" }),
        } as any),
      );
      expect(f2?.status).toBe("pass");
    });

    it("warns (never fails) about an outside-reachable agent that runs code", () => {
      const report = inspectDoctor({
        ...makeHealthyDeps(),
        inspectOutsideReachableExec: () => ({
          ok: false,
          checkedAgents: 2,
          offenders: [
            { agentId: "main", profile: "bootstrap", reasons: ["instance main admits open DMs", "profile bootstrap"] },
          ],
        }),
      } as any);
      const { exposure } = knowledgeChecks(report);
      // A legacy "warn" check reports as fail with warn severity.
      expect(exposure?.status).toBe("fail");
      expect(exposure?.severity).toBe("warn");
      expect(JSON.stringify(exposure)).not.toContain("Knowledge");
      const finding = report.findings.find((item) => item.id === "permissions.outside_reachable_exec");
      expect(finding?.fixHint).toContain("chat-only");
      expect(JSON.stringify(finding?.evidence)).toContain("agent:main");
      expect(report.checks.some((check) => check.id === "permissions.knowledge_exposure")).toBe(false);
      expect(report.summary.errors).toBe(0);
    });

    it("warns with a redacted cause when agents, instances or routes cannot be read", () => {
      const token = ["fixture", "token"].join("-");
      const report = inspectDoctor({
        ...makeHealthyDeps(),
        inspectOutsideReachableExec: () => {
          throw new Error(`db locked at https://user:pw@db.example.test/x?token=${token}`);
        },
      } as any);
      const { exposure } = knowledgeChecks(report);
      expect(exposure?.severity).toBe("warn");
      expect(JSON.stringify(report)).toContain("cannot read agents, instances and routes");
      const serialized = JSON.stringify(report);
      expect(serialized).toContain("exposure_unavailable");
      expect(serialized).toContain("db locked");
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain("user:pw");
      expect(report.summary.errors).toBe(0);
    });

    it("warns when a shell automation runs code from an agent workspace", () => {
      const report = inspectDoctor({
        ...makeHealthyDeps(),
        dbListAgents: () => [{ id: "workflows", cwd: "/srv/agents/workflows" }],
        listShellAutomations: () => [
          { kind: "trigger", id: "t1", enabled: true, shellCommand: "cd /srv/agents/workflows && bun run.ts" },
        ],
      } as any);
      const check = report.checks.find((item) => item.id === "permissions.shell_automation_in_agent_workspace");
      // A legacy "warn" check reports as fail with warn severity.
      expect(check?.status).toBe("fail");
      expect(check?.severity).toBe("warn");
      expect(JSON.stringify(check?.data)).toContain('"agentId":"workflows"');
      const finding = report.findings.find((item) => item.id === "permissions.shell_automation_in_agent_workspace");
      expect(JSON.stringify(finding?.evidence)).toContain("agent:workflows");
    });

    it("passes the shell automation check when no command touches an agent workspace", () => {
      const report = inspectDoctor({
        ...makeHealthyDeps(),
        dbListAgents: () => [{ id: "workflows", cwd: "/srv/agents/workflows" }],
        listShellAutomations: () => [{ kind: "cron", id: "c1", enabled: true, shellCommand: "/opt/tools/run.sh" }],
      } as any);
      const check = report.checks.find((item) => item.id === "permissions.shell_automation_in_agent_workspace");
      expect(check?.status).toBe("pass");
    });

    it("warns on F2 misconfigurations without failing", () => {
      const report = inspectDoctor({
        ...makeHealthyDeps(),
        knowledgeSettings: () => knowledgeSettingsFixture({ contactMemoryAgents: ["codex-dev"], curatorAgent: "main" }),
        dbGetAgent: (id: string) => ({ id, provider: id === "codex-dev" ? "codex" : "claude" }) as any,
        resolveOwnerDirectTarget: () => null,
        agentHasNoExec: () => false,
        codexKnowledgeParityHolds: () => false,
        listInboxSubscriptions: () => [],
      } as any);
      const { f2, f2Finding } = knowledgeChecks(report);
      expect(f2?.status).toBe("fail");
      expect(f2?.severity).toBe("warn");
      const text = JSON.stringify(f2Finding);
      expect(text).toContain("knowledge.project");
      expect(text).toContain("owner contact");
      expect(text).toContain("curator agent main");
      expect(text).toContain("codex parity fixture fails for codex-dev");
      expect(text).toContain("inbox subscription");
    });
  });
});

describe("channels.native_runtime", () => {
  const ready = {
    name: "slack-a",
    provider: "slack",
    transport: "broker" as const,
    credentialConnection: "slack-a",
    issue: null,
    backend: "vault" as const,
    missingPrerequisites: [],
  };

  it("passes when there are no enabled native channels", () => {
    const check = buildNativeChannelRuntimeCheck({ channels: [], runnerStatus: null });
    expect(check).toMatchObject({ id: "channels.native_runtime", status: "ok" });
  });

  it("passes when every channel can start and the runner is online", () => {
    const check = buildNativeChannelRuntimeCheck({ channels: [ready], runnerStatus: "online" });
    expect(check.status).toBe("ok");
    expect(check.details).toContain("slack-a: connection slack-a active (vault backend)");
  });

  it("warns when a channel's broker connection does not exist", () => {
    const check = buildNativeChannelRuntimeCheck({
      channels: [{ ...ready, issue: "connection_not_found", backend: undefined }],
      runnerStatus: "online",
    });
    expect(check.status).toBe("warn");
    expect(check.summary).toContain("1 native channel(s) cannot start: slack-a");
    expect(check.details).toContain("slack-a: connection slack-a connection not found");
    expect(check.fixHint).toContain("ravi credentials add");
  });

  it("warns when the backend is missing a prerequisite, naming it without its value", () => {
    const check = buildNativeChannelRuntimeCheck({
      channels: [{ ...ready, missingPrerequisites: ["VAULT_TOKEN"] }],
      runnerStatus: "online",
    });
    expect(check.status).toBe("warn");
    expect(check.details).toContain(
      "slack-a: vault backend is missing VAULT_TOKEN in this CLI's environment (the runner's PM2 environment may differ)",
    );
  });

  it("does not pass when the runner's state cannot be checked", () => {
    const check = buildNativeChannelRuntimeCheck({ channels: [ready], runnerStatus: null });
    expect(check).toMatchObject({ status: "skip", severity: "warn" });
    expect(check.summary).toContain("could not be checked");
  });

  it("warns when the runner is not online, and exempts the hub gateway transport", () => {
    const check = buildNativeChannelRuntimeCheck({
      channels: [
        { name: "slack-hub", provider: "slack", transport: "hub_gateway_v1", issue: null, missingPrerequisites: [] },
      ],
      runnerStatus: "stopped",
    });
    expect(check.status).toBe("warn");
    expect(check.summary).toContain("ravi-channels is not online");
    expect(check.fixHint).toContain("ravi channels start");
  });

  it("is reported in the channels domain of the doctor report", () => {
    const report = inspectDoctor(
      {
        ...makeHealthyDeps(),
        inspectNativeChannelRuntime: () => ({
          channels: [{ ...ready, issue: "connection_not_found" }],
          runnerStatus: "online",
        }),
      },
      { domain: "channels" },
    );
    const check = report.checks.find((entry) => entry.id === "channels.native_runtime");
    expect(check).toMatchObject({ domain: "channels", status: "fail", severity: "warn" });
  });
});

describe("channels.runner_release", () => {
  function member(overrides: Partial<ManagedRuntimeMemberIdentity> = {}): ManagedRuntimeMemberIdentity {
    return {
      name: "ravi",
      managed: true,
      online: true,
      status: "online",
      pid: 100,
      bundlePath: "/pkg/dist/bundle/index.js",
      cwd: "/pkg",
      runningVersion: "3.261119.9",
      diskVersion: "3.261119.9",
      startedAt: 1_000,
      stale: false,
      codeStale: false,
      envStale: false,
      identityVerified: true,
      warnings: [],
      matchesCli: true,
      ...overrides,
    };
  }
  const runtime = (
    daemon: Partial<ManagedRuntimeMemberIdentity> = {},
    channels: Partial<ManagedRuntimeMemberIdentity> = {},
  ) => ({ daemon: member(daemon), channels: member({ name: "ravi-channels", pid: 200, ...channels }) });

  it("passes when the runner and the daemon run the same release", () => {
    const check = buildChannelRunnerReleaseCheck({ runtime: runtime(), adapters: [] });
    expect(check).toMatchObject({
      id: "channels.runner_release",
      status: "ok",
      summary: "ravi-channels and the daemon run 3.261119.9",
      data: { state: "aligned", runnerVersion: "3.261119.9", daemonVersion: "3.261119.9" },
    });
  });

  it("fails on a runner left on the previous release, naming both releases and the restart", () => {
    // 2026-11-19: PM2 online, Slack socket connected, replies queued behind the state guard for ~51 minutes.
    const check = buildChannelRunnerReleaseCheck({
      runtime: runtime({}, { runningVersion: "3.261119.6", diskVersion: "3.261119.9" }),
      adapters: [],
    });
    expect(check).toMatchObject({
      status: "fail",
      summary:
        "ravi-channels runs 3.261119.6 but the daemon runs 3.261119.9: the state guard refuses a runner on another release, so replies stay queued while PM2 still reports it online",
      fixHint: "ravi channels restart",
      details: ["ravi-channels: 3.261119.6", "daemon: 3.261119.9"],
      data: { state: "drift", runnerVersion: "3.261119.6", daemonVersion: "3.261119.9" },
    });
    expect(check.severity).toBeUndefined();
  });

  it("warns, not fails, when only the runner says its guard refuses it on matching releases", () => {
    const check = buildChannelRunnerReleaseCheck({ runtime: runtime(), adapters: [runnerReleaseGuardAdapter()] });
    expect(check).toMatchObject({
      status: "warn",
      fixHint: PREPARE_STATE_COMMAND,
      data: { state: "refused" },
    });
    expect(check.summary).toContain(
      "ravi-channels is refused by its state guard (runner 3.261119.9, daemon 3.261119.9)",
    );
  });

  it("treats the runner's own report of a refused guard as evidence on its own, whatever the releases are", () => {
    // Unknown runner release, and a daemon that is down: still a warning, never a skip.
    const unknownRelease = buildChannelRunnerReleaseCheck({
      runtime: runtime({}, { runningVersion: null }),
      adapters: [runnerReleaseGuardAdapter()],
    });
    expect(unknownRelease).toMatchObject({
      status: "warn",
      data: { state: "refused" },
      fixHint: PREPARE_STATE_COMMAND,
    });

    const daemonDown = buildChannelRunnerReleaseCheck({
      runtime: runtime({ online: false, status: "stopped", runningVersion: null }),
      adapters: [runnerReleaseGuardAdapter()],
    });
    expect(daemonDown).toMatchObject({ status: "warn", data: { state: "refused" }, fixHint: "ravi daemon start" });
  });

  it("skips what it cannot verify instead of calling it drift", () => {
    expect(buildChannelRunnerReleaseCheck({ runtime: null, adapters: null })).toMatchObject({
      status: "skip",
      data: { state: "unverified", why: "pm2_unavailable" },
    });
    expect(
      buildChannelRunnerReleaseCheck({
        runtime: runtime({}, { online: false, status: "stopped", runningVersion: null }),
        adapters: null,
      }),
    ).toMatchObject({ status: "skip", data: { why: "runner_not_online" } });
    expect(
      buildChannelRunnerReleaseCheck({ runtime: runtime({ online: false, status: "stopped" }), adapters: null }),
    ).toMatchObject({ status: "skip", data: { why: "daemon_not_online" } });

    const unverified = buildChannelRunnerReleaseCheck({
      runtime: runtime({}, { runningVersion: null }),
      adapters: null,
    });
    expect(unverified).toMatchObject({ status: "skip", severity: "warn", data: { why: "version_unknown" } });
    expect(unverified.fixHint).toContain("records its release");
  });

  it("is reported in the channels domain of the doctor report, as an error when the releases differ", () => {
    const report = inspectDoctor(
      {
        ...makeHealthyDeps(),
        inspectManagedRuntime: () => runtime({}, { runningVersion: "3.261119.6" }),
      },
      { domain: "channels" },
    );
    expect(report.checks.find((entry) => entry.id === "channels.runner_release")).toMatchObject({
      domain: "channels",
      status: "fail",
      severity: "error",
    });
  });

  it("uses what the runner reported over NATS, handed over by runDoctor", () => {
    const report = inspectDoctor(
      { ...makeHealthyDeps(), inspectManagedRuntime: () => runtime() },
      { domain: "channels", runnerAdapters: [runnerReleaseGuardAdapter()] },
    );
    expect(report.checks.find((entry) => entry.id === "channels.runner_release")).toMatchObject({
      status: "fail",
      severity: "warn",
    });
  });

  it("uses the PM2 read runDoctor already made instead of reading it again", () => {
    const report = inspectDoctor(
      {
        ...makeHealthyDeps(),
        inspectManagedRuntime: () => {
          throw new Error("PM2 must not be read a second time");
        },
      },
      { domain: "channels", managedRuntime: runtime({}, { runningVersion: "3.261119.6" }) },
    );
    expect(report.checks.find((entry) => entry.id === "channels.runner_release")).toMatchObject({
      status: "fail",
      severity: "error",
    });
  });

  it("runDoctor probes the runner by its PM2 PID for the channels domain only, and survives a probe that fails", async () => {
    const deps = makeHealthyDeps();
    const probed: number[] = [];
    const originalLog = console.log;
    console.log = () => {};
    try {
      const report = await runDoctor(
        { json: true, domain: "channels" },
        {
          ...deps,
          inspectManagedRuntime: () => runtime(),
          probeChannelRunnerAdapters: async (pid) => {
            probed.push(pid);
            return [runnerReleaseGuardAdapter()];
          },
        },
      );
      expect(report.checks.find((entry) => entry.id === "channels.runner_release")?.status).toBe("fail");

      await runDoctor(
        { json: true, domain: "apps" },
        {
          ...deps,
          probeChannelRunnerAdapters: async (pid) => {
            probed.push(pid);
            return [];
          },
        },
      );
      // A runner that is not online has nothing to ask.
      await runDoctor(
        { json: true, domain: "channels" },
        {
          ...deps,
          inspectManagedRuntime: () => runtime({}, { online: false, status: "stopped", pid: null }),
          probeChannelRunnerAdapters: async (pid) => {
            probed.push(pid);
            return [];
          },
        },
      );
      const failed = await runDoctor(
        { json: true, domain: "channels" },
        {
          ...deps,
          inspectManagedRuntime: () => runtime(),
          probeChannelRunnerAdapters: async () => {
            throw new Error("probe exploded");
          },
        },
      );
      expect(failed.checks.find((entry) => entry.id === "channels.runner_release")?.status).toBe("pass");
    } finally {
      console.log = originalLog;
    }
    expect(probed).toEqual([200]);
  });

  it("reports a PM2 read that throws as an unverified check in the channels domain instead of dropping it", async () => {
    const deps = makeHealthyDeps();
    const originalLog = console.log;
    console.log = () => {};
    try {
      // `--domain channels` filters out addCheck's own fallback (runtime domain), so the check reports it itself.
      const report = await runDoctor(
        { json: true, domain: "channels" },
        {
          ...deps,
          inspectManagedRuntime: () => {
            throw new Error("pm2 jlist failed");
          },
        },
      );
      const check = report.checks.find((entry) => entry.id === "channels.runner_release");
      expect(check).toMatchObject({ domain: "channels", status: "skip", severity: "warn" });
      const finding = report.findings.find((entry) => entry.id === "channels.runner_release");
      expect(finding?.summary).toContain("PM2 could not be read");
      expect(finding?.summary).toContain("pm2 jlist failed");
    } finally {
      console.log = originalLog;
    }
  });
});

describe("probeDoctorRunnerAdapters", () => {
  const onlineRunner = { online: true, pid: 200 };

  it("does not let a runner or NATS that never answers hold the doctor", async () => {
    const started = Date.now();
    const adapters = await probeDoctorRunnerAdapters(() => new Promise(() => {}), onlineRunner, undefined, 20);
    expect(adapters).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("asks the runner by PID and returns what it reported when it answers in time", async () => {
    const reported = [runnerReleaseGuardAdapter()];
    const pids: number[] = [];
    const adapters = await probeDoctorRunnerAdapters(
      async (pid) => {
        pids.push(pid);
        return reported;
      },
      onlineRunner,
      null,
    );
    expect(adapters).toEqual(reported);
    expect(pids).toEqual([200]);
  });

  it("has nothing to ask a runner that is not online or has no PID, or outside the channels domain", async () => {
    let probes = 0;
    const probe = async () => {
      probes++;
      return [];
    };
    expect(await probeDoctorRunnerAdapters(probe, null, undefined)).toBeNull();
    expect(await probeDoctorRunnerAdapters(probe, { online: false, pid: 200 }, undefined)).toBeNull();
    expect(await probeDoctorRunnerAdapters(probe, { online: true, pid: null }, undefined)).toBeNull();
    expect(await probeDoctorRunnerAdapters(probe, { online: true, pid: 0 }, undefined)).toBeNull();
    expect(await probeDoctorRunnerAdapters(probe, onlineRunner, "runtime")).toBeNull();
    expect(probes).toBe(0);
  });
});

describe("mcp.native_unregistered", () => {
  const TOKEN = "doctorTOKENvalue0123456789abcdef";

  function mcpDeps(registeredRows: Array<Record<string, unknown>> = []) {
    const deps = makeHealthyDeps();
    const home = deps.homeDir();
    const cwd = join(home, "agents", "main");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      join(cwd, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          docs: { type: "http", url: "https://docs.example.com/mcp" },
          bridge: { type: "http", url: `https://mcp.example.com/b/${TOKEN}/mcp` },
          hdr: { type: "http", url: "https://h.example.com/mcp", headers: { Authorization: `Bearer ${TOKEN}` } },
        },
      }),
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      `[mcp_servers.files]\ncommand = "files"\n[mcp_servers.files.env]\nK = "${TOKEN}"\n`,
    );
    const baseExists = deps.exists;
    return {
      ...deps,
      dbListAgents: () =>
        [
          { id: "main", cwd, provider: "claude" },
          { id: "coder", cwd, provider: "codex" },
          { id: "far", cwd, provider: "claude", remote: "worker.example" },
        ] as any,
      codexHome: () => null,
      codexSystemConfigPaths: () => ({
        system: join(home, "etc-codex", "config.toml"),
        managed: join(home, "etc-codex", "managed_config.toml"),
      }),
      exists: (path: string) => baseExists(path) || existsSync(path),
      queryRows: (sql: string) => (sql.includes("FROM mcp_servers") ? (registeredRows as any) : deps.queryRows(sql)),
    };
  }

  it("warns about native entries no registered server covers, without a URL or a value", () => {
    const report = inspectDoctor(mcpDeps(), { domain: "mcp" });
    const check = report.checks.find((entry) => entry.id === "mcp.native_unregistered");
    expect(check).toMatchObject({ domain: "mcp", status: "fail", severity: "warn" });
    const unregistered = (check?.data?.unregistered ?? []) as Array<Record<string, unknown>>;
    expect(unregistered.map((entry) => entry.nativeName).sort()).toEqual(["bridge", "docs", "files", "hdr"]);
    expect(unregistered.find((entry) => entry.nativeName === "hdr")?.unsupported).toContain("HTTP headers");
    // Remote agents load their own host's configuration.
    expect(unregistered.every((entry) => !(entry.agentIds as string[]).includes("far"))).toBe(true);
    expect(JSON.stringify(report)).not.toContain(TOKEN);
    const finding = report.findings.find((entry) => entry.id === "mcp.native_unregistered");
    expect(finding?.fixHint).toContain("ravi mcp import");
  });

  it("passes once every importable entry is registered; unsupported ones stay listed", () => {
    const rows = [
      {
        name: "docs",
        origin: "import:/x",
        transport: "http",
        url_display: "https://docs.example.com/mcp",
        command: null,
        args_json: "[]",
        env_keys_json: "[]",
      },
      {
        name: "bridge-renamed",
        origin: "manual",
        transport: "http",
        url_display: "https://mcp.example.com/b/…/mcp",
        command: null,
        args_json: "[]",
        env_keys_json: "[]",
      },
      {
        name: "files",
        origin: "import:/y",
        transport: "stdio",
        url_display: null,
        command: "files",
        args_json: "[]",
        env_keys_json: '["K"]',
      },
    ];
    const report = inspectDoctor(mcpDeps(rows), { domain: "mcp" });
    const check = report.checks.find((entry) => entry.id === "mcp.native_unregistered");
    const unregistered = (check?.data?.unregistered ?? []) as Array<Record<string, unknown>>;
    expect(unregistered.map((entry) => entry.nativeName)).toEqual(["hdr"]);
    expect(report.findings.find((entry) => entry.id === "mcp.native_unregistered")?.fixHint).toContain("ravi mcp add");
  });

  it("leaves out entries no runtime loaded: a server disabled in Claude Code never ran", () => {
    const deps = mcpDeps();
    const cwd = join(deps.homeDir(), "agents", "main");
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ disabledMcpjsonServers: ["hdr"] }));
    const report = inspectDoctor(deps, { domain: "mcp" });
    const check = report.checks.find((entry) => entry.id === "mcp.native_unregistered");
    const unregistered = (check?.data?.unregistered ?? []) as Array<Record<string, unknown>>;
    expect(unregistered.map((entry) => entry.nativeName).sort()).toEqual(["bridge", "docs", "files"]);
    // Each runtime's file is counted for that runtime's agents only.
    expect(unregistered.find((entry) => entry.nativeName === "files")?.agentIds).toEqual(["coder"]);
    expect(unregistered.find((entry) => entry.nativeName === "docs")?.agentIds).toEqual(["main"]);
  });

  it("warns about a Codex key the launch overrides cannot address, even once a registered server covers it", () => {
    const deps = mcpDeps([
      {
        name: "my-server",
        origin: "import:/z",
        transport: "stdio",
        url_display: null,
        command: "files",
        args_json: "[]",
        env_keys_json: '["K"]',
      },
    ]);
    const codexFile = join(deps.homeDir(), ".codex", "config.toml");
    writeFileSync(
      codexFile,
      `[mcp_servers."my.server"]\ncommand = "files"\n[mcp_servers."my.server".env]\nK = "${TOKEN}"\n`,
    );
    const report = inspectDoctor(deps, { domain: "mcp" });
    const check = report.checks.find((entry) => entry.id === "mcp.native_unregistered");
    expect(check).toMatchObject({ status: "fail", severity: "warn" });
    // The registered server covers the entry, so it is not listed as unregistered...
    const unregistered = (check?.data?.unregistered ?? []) as Array<Record<string, unknown>>;
    expect(unregistered.map((entry) => entry.nativeName)).not.toContain("my.server");
    // ...but Codex sessions are still refused until the entry leaves the file.
    expect(check?.data?.codexKeysNotOverridable).toEqual([{ path: codexFile, key: "my.server", agentIds: ["coder"] }]);
    const finding = report.findings.find((entry) => entry.id === "mcp.native_unregistered");
    const text = JSON.stringify(finding);
    expect(text).toContain(codexFile);
    expect(text).toContain('\\"my.server\\" is not a bare key');
    expect(text).toContain("until the entry is removed from it");
    expect(finding?.fixHint).toContain("remove each named entry from its Codex configuration file");
    expect(JSON.stringify(report)).not.toContain(TOKEN);
  });

  it("reads the Codex layers the launch reads: an untrusted project file is left out, a trusted one is counted", () => {
    const deps = mcpDeps();
    const home = deps.homeDir();
    const cwd = join(home, "agents", "main");
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    const projectFile = join(cwd, ".codex", "config.toml");
    writeFileSync(projectFile, '[mcp_servers."my.server"]\ncommand = "files"\n');
    const keysOf = () =>
      inspectDoctor(deps, { domain: "mcp" }).checks.find((entry) => entry.id === "mcp.native_unregistered")?.data
        ?.codexKeysNotOverridable;
    // Codex does not load an untrusted project file, so the launch never refuses on it.
    expect(keysOf()).toEqual([]);
    const userFile = join(home, ".codex", "config.toml");
    const userText = readFileSync(userFile, "utf8");
    writeFileSync(userFile, `${userText}\n[projects.${JSON.stringify(realpathSync(cwd))}]\ntrust_level = "trusted"\n`);
    expect(keysOf()).toEqual([
      { path: join(realpathSync(cwd), ".codex", "config.toml"), key: "my.server", agentIds: ["coder"] },
    ]);
  });

  it("counts a trusted parent layer between the git root and the cwd, and the system files", () => {
    const deps = mcpDeps();
    const home = deps.homeDir();
    const repo = join(home, "repo");
    const cwd = join(repo, "packages", "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "packages", ".codex"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(repo, "packages", ".codex", "config.toml"), '[mcp_servers."a.b"]\ncommand = "x"\n');
    const userFile = join(home, ".codex", "config.toml");
    writeFileSync(
      userFile,
      `${readFileSync(userFile, "utf8")}\n[projects.${JSON.stringify(realpathSync(repo))}]\ntrust_level = "trusted"\n`,
    );
    mkdirSync(join(home, "etc-codex"), { recursive: true });
    const systemFile = join(home, "etc-codex", "config.toml");
    writeFileSync(systemFile, '[mcp_servers."sys.tem"]\ncommand = "y"\n');
    const withAgent = {
      ...deps,
      dbListAgents: () => [{ id: "coder", cwd, provider: "codex" }] as any,
    };
    const check = inspectDoctor(withAgent, { domain: "mcp" }).checks.find(
      (entry) => entry.id === "mcp.native_unregistered",
    );
    expect(check).toMatchObject({ status: "fail", severity: "warn" });
    expect(check?.data?.codexKeysNotOverridable).toEqual([
      { path: systemFile, key: "sys.tem", agentIds: ["coder"] },
      { path: join(realpathSync(repo), "packages", ".codex", "config.toml"), key: "a.b", agentIds: ["coder"] },
    ]);
  });

  it("names a Codex file the launch reads but cannot use, without its content", () => {
    const deps = mcpDeps();
    const home = deps.homeDir();
    mkdirSync(join(home, "etc-codex", "managed_config.toml"), { recursive: true });
    const check = inspectDoctor(deps, { domain: "mcp" }).checks.find((entry) => entry.id === "mcp.native_unregistered");
    const unreadable = (check?.data?.codexConfigUnreadable ?? []) as string[];
    expect(unreadable).toHaveLength(1);
    expect(unreadable[0]).toContain(join(home, "etc-codex", "managed_config.toml"));
    expect(JSON.stringify(check)).not.toContain(TOKEN);
  });

  it("passes a bare Codex key once it is registered", () => {
    const rows = [
      {
        name: "files",
        origin: "import:/y",
        transport: "stdio",
        url_display: null,
        command: "files",
        args_json: "[]",
        env_keys_json: '["K"]',
      },
    ];
    const report = inspectDoctor(mcpDeps(rows), { domain: "mcp" });
    const check = report.checks.find((entry) => entry.id === "mcp.native_unregistered");
    expect(check?.data?.codexKeysNotOverridable).toEqual([]);
  });

  it("passes when no runtime configuration declares a server", () => {
    const report = inspectDoctor(makeHealthyDeps(), { domain: "mcp" });
    expect(report.checks.find((entry) => entry.id === "mcp.native_unregistered")).toMatchObject({ status: "pass" });
  });

  it("warns when an enterprise MCP configuration is present, with the refusal the runbook recorded", () => {
    const deps = makeHealthyDeps();
    const baseExists = deps.exists;
    const report = inspectDoctor(
      {
        ...deps,
        platform: () => "linux",
        exists: (path: string) => path === "/etc/claude-code/managed-mcp.json" || baseExists(path),
      },
      { domain: "mcp" },
    );
    const check = report.checks.find((entry) => entry.id === "mcp.native_unregistered");
    expect(check).toMatchObject({ status: "fail", severity: "warn" });
    expect(check?.data?.enterpriseMcpConfig).toBe("/etc/claude-code/managed-mcp.json");
    const finding = report.findings.find((entry) => entry.id === "mcp.native_unregistered");
    expect(JSON.stringify(finding)).toContain(
      "You cannot use --strict-mcp-config when an enterprise MCP config is present",
    );
    expect(finding?.fixHint).toContain("remove /etc/claude-code/managed-mcp.json");
  });

  it("looks for the enterprise MCP configuration where Claude Code reads it on macOS and Windows", () => {
    const cases = [
      { platform: "darwin", path: "/Library/Application Support/ClaudeCode/managed-mcp.json" },
      { platform: "win32", path: "C:\\Program Files\\ClaudeCode\\managed-mcp.json" },
      { platform: "linux", path: "/etc/claude-code/managed-mcp.json" },
    ] as const;
    for (const { platform, path } of cases) {
      const deps = makeHealthyDeps();
      const baseExists = deps.exists;
      const report = inspectDoctor(
        {
          ...deps,
          platform: () => platform,
          exists: (candidate: string) => candidate === path || baseExists(candidate),
        },
        { domain: "mcp" },
      );
      const check = report.checks.find((entry) => entry.id === "mcp.native_unregistered");
      expect(check).toMatchObject({ status: "fail", severity: "warn" });
      expect(check?.data?.enterpriseMcpConfig).toBe(path);
      expect(report.findings.find((entry) => entry.id === "mcp.native_unregistered")?.fixHint).toContain(
        `remove ${path}`,
      );
      // Another platform's path is not this host's file.
      const other = inspectDoctor(
        {
          ...deps,
          platform: () => (platform === "darwin" ? "linux" : "darwin"),
          exists: (candidate: string) => candidate === path || baseExists(candidate),
        },
        { domain: "mcp" },
      );
      expect(other.checks.find((entry) => entry.id === "mcp.native_unregistered")).toMatchObject({ status: "pass" });
    }
  });
});

describe("buildHeldMessagesReport", () => {
  const NOW = 1_800_000_000_000;

  it("is ok when no line holds a message", () => {
    expect(buildHeldMessagesReport([], NOW)).toMatchObject({ id: "channels.held_messages", status: "ok" });
    expect(buildHeldMessagesReport([{ channelInstance: "hana", count: 0, reasons: [] }], NOW).status).toBe("ok");
  });

  it("warns with the count, the reasons and the age of the oldest held message, never message data", () => {
    const check = buildHeldMessagesReport(
      [
        {
          channelInstance: "hana",
          count: 4,
          oldestHeldAt: NOW - 90 * 60_000,
          lastHeldAt: NOW - 60_000,
          reasons: [
            { reason: "ingress_failed", count: 3 },
            { reason: "native_media_unsupported", count: 1 },
          ],
        },
      ],
      NOW,
    );
    expect(check.status).toBe("warn");
    expect(check.summary).toBe("4 message(s) held across 1 channel line(s)");
    expect(check.details).toEqual([
      "hana: 4 held (ingress_failed 3, native_media_unsupported 1), oldest held 90 min ago",
    ]);
  });
});

describe("buildAgentIdentityHygieneReport", () => {
  const retired = {
    id: "pi_retired1",
    ownerType: "agent",
    ownerId: "generic",
    channel: "whatsapp",
    instanceId: "omni-deleted-uuid",
    platformUserId: "5511900000001",
    linkReason: "omni_instance_connected",
  } as never;

  it("is ok with no drop and no identity left by a deleted instance", () => {
    const check = buildAgentIdentityHygieneReport([], []);
    expect(check.id).toBe("channels.agent_identity_hygiene");
    expect(check.status).toBe("ok");
  });

  it("stays ok, and shows the count, when only live agent identities dropped messages", () => {
    const check = buildAgentIdentityHygieneReport(
      [],
      [{ account: "main", agent: "bot", platformIdentityId: "pi_live", drops: 3, lastAt: 1_000 }],
    );
    expect(check.status).toBe("ok");
    expect(check.summary).toContain("3 message(s)");
    expect(check.details?.[0]).toContain("pi_live");
  });

  it("warns with the cleanup command when a deleted instance left an agent identity", () => {
    const check = buildAgentIdentityHygieneReport([retired], []);
    expect(check.status).toBe("warn");
    expect(check.details?.join("\n")).toContain("ravi contacts unlink-agent pi_retired1");
  });

  it("warns, with both cleanup commands, when a live agent and a contact own the same id", () => {
    const agentIdentity = { ...(retired as object), id: "pi_agent_live", instanceId: "omni-live-uuid" } as never;
    const contactIdentity = {
      id: "pi_contact",
      ownerType: "contact",
      ownerId: "c_person",
      channel: "whatsapp",
      instanceId: "native-line",
      platformUserId: "lid:1",
    } as never;
    const check = buildAgentIdentityHygieneReport([], [], [{ agentIdentity, contactIdentity }]);
    expect(check.status).toBe("warn");
    const text = check.details?.join("\n") ?? "";
    expect(text).toContain("ravi contacts unlink pi_contact");
    expect(text).toContain("ravi contacts unlink-agent pi_agent_live");
  });

  it("fails when such an identity swallowed messages", () => {
    const check = buildAgentIdentityHygieneReport(
      [retired],
      [{ account: "hana", agent: "generic", platformIdentityId: "pi_retired1", drops: 2, lastAt: 1_000 }],
    );
    expect(check.status).toBe("fail");
    expect(check.summary).toContain("2 message(s)");
  });
});

describe("buildRuntimeCredentialPoolsCheck", () => {
  const NOW = Date.UTC(2026, 11, 1, 14, 30);
  const MIN = 60_000;

  it("fails when a provider pool has nothing usable, with labels, reasons and the first reset", () => {
    const check = buildRuntimeCredentialPoolsCheck(
      [
        {
          runtimeProvider: "claude",
          total: 2,
          usable: 0,
          outage: {
            kind: "usage_limit",
            since: NOW - 15 * MIN,
            nextRecheckAt: NOW + 72 * 60 * MIN,
          },
          rejected: [
            {
              label: "claude-oauth-luis",
              reason: "status:exhausted",
              readyAt: NOW + 72 * 60 * MIN,
              lastFailureAt: NOW - 15 * MIN,
            },
            { label: "claude-oauth-luis-local", reason: "status:exhausted", readyAt: NOW + 72 * 60 * MIN },
          ],
        },
        { runtimeProvider: "codex", total: 1, usable: 1, rejected: [] },
      ],
      NOW,
    );
    expect(check.id).toBe("runtime.credential_pools");
    expect(check.status).toBe("fail");
    expect(check.summary).toBe("claude: no usable credential (usage limit) for 15 min, first frees up in 3 d");
    expect(check.details).toContain("claude: 0 of 2 usable");
    expect(check.details?.join("\n")).toContain("claude-oauth-luis: usage limit (status:exhausted), failed 15 min ago");
    expect(check.fixHint).toContain("no restart needed");
  });

  it("passes when every pool has a usable credential and says when a window already ended", () => {
    const check = buildRuntimeCredentialPoolsCheck(
      [
        {
          runtimeProvider: "claude",
          total: 2,
          usable: 1,
          rejected: [{ label: "old", reason: "status:exhausted", readyAt: NOW - MIN }],
        },
      ],
      NOW,
    );
    expect(check.status).toBe("ok");
    expect(check.details?.join("\n")).toContain("window ended; recovers on the next start");
  });

  it("warns instead of failing when every usage window already ended (the next start recovers it)", () => {
    const check = buildRuntimeCredentialPoolsCheck(
      [
        {
          runtimeProvider: "claude",
          total: 1,
          usable: 0,
          outage: { kind: "usage_limit", since: NOW - 5 * 24 * 60 * MIN },
          rejected: [{ label: "luis", reason: "status:exhausted", readyAt: NOW - MIN }],
        },
      ],
      NOW,
    );
    expect(check.status).toBe("warn");
    expect(check.summary).toBe("claude: usage windows ended; the pool recovers on the next start");
    expect(check.fixHint).toBeUndefined();
  });

  it("passes with no managed credentials", () => {
    expect(buildRuntimeCredentialPoolsCheck([], NOW).status).toBe("ok");
  });
});

describe("doctor: codex contact sandbox (off by default since 02/12)", () => {
  it("lists the codex agents whose contacts run in the agent's own sandbox, and how to turn it on", () => {
    const check = buildContactSandboxCheck([
      { id: "nba-front", provider: "codex", defaults: null },
      { id: "cassia", provider: "codex", defaults: { runtimePermissions: { contactSandbox: "agent" } } },
      { id: "locked", provider: "codex", defaults: { runtimePermissions: { contactSandbox: "restricted" } } },
      { id: "chat", provider: "claude", defaults: null },
    ]);
    expect(check.id).toBe("agents.contact_sandbox");
    expect(check.status).toBe("ok");
    expect(check.severity).toBe("info");
    expect(check.details).toEqual(["nba-front", "cassia"]);
    expect(check.fixHint).toContain("--contact-sandbox restricted --execute");
    expect(check.data).toMatchObject({ codexAgents: 3, restrictedAgents: 1 });
  });

  it("says nothing to fix when every codex agent is restricted or there is none", () => {
    expect(buildContactSandboxCheck([{ id: "chat", provider: "claude", defaults: null }]).summary).toBe(
      "no codex agents",
    );
    const all = buildContactSandboxCheck([
      { id: "locked", provider: "codex", defaults: { runtimePermissions: { contactSandbox: "restricted" } } },
    ]);
    expect(all.severity).toBeUndefined();
    expect(all.details).toBeUndefined();
  });
});

describe("doctor: contact sandbox check, unknown values and unresolved providers", () => {
  it("names a codex agent whose stored contactSandbox nobody understands, kept as restricted", () => {
    const check = buildContactSandboxCheck([
      { id: "typo", provider: "codex", defaults: { runtimePermissions: { contactSandbox: "yes" } } },
      { id: "bool", provider: "codex", defaults: { runtimePermissions: { contactSandbox: false } } },
    ]);
    expect(check.data).toMatchObject({ openAgents: [], unknownValueAgents: ["typo", "bool"], restrictedAgents: 2 });
    expect(check.severity).toBe("info");
    expect(check.details?.join("\n")).toContain("unknown contactSandbox value kept as restricted (fail closed): typo");
  });

  it("falls back to the stored provider when the provider cannot be resolved, and says why", () => {
    const check = buildContactSandboxCheck(
      [
        { id: "broken", provider: "codex", defaults: null },
        { id: "other", provider: "claude", defaults: null },
      ],
      () => {
        throw new Error("model preset not found");
      },
    );
    expect(check.data).toMatchObject({ codexAgents: 1, openAgents: ["broken"] });
    expect(check.details).toContain("provider unresolved, used stored value: broken: Error: model preset not found");
  });
});

describe("doctor: installation owner presence", () => {
  const SINCE = Date.UTC(2026, 11, 3, 12, 0, 0);
  const noOwner = (graceExpired: boolean) => ({
    kind: "no_owner" as const,
    since: SINCE,
    graceDays: 14,
    graceEndsAt: SINCE + 14 * 86_400_000,
    graceExpired,
    daysLeft: graceExpired ? 0 : 9,
    blockedOwnerCount: 0,
  });

  it("is ok when a contact holds the owner tag", () => {
    const check = buildOwnerPresenceCheck(() => ({ kind: "owner", ownerContactIds: ["c1"] }));
    expect(check.id).toBe("permissions.owner_presence");
    expect(check.status).toBe("ok");
  });

  it("warns, with the way to claim ownership, while the grace period runs", () => {
    const check = buildOwnerPresenceCheck(() => noOwner(false));
    expect(check.status).toBe("warn");
    expect(check.severity).toBe("warn");
    expect(check.summary).toContain("ravi owner claim");
    expect(check.fixHint).toContain("ravi owner claim");
    expect(check.data).toMatchObject({ graceExpired: false, daysLeft: 9 });
  });

  it("is an error only when the DM is actually closed (the grace period is over)", () => {
    const closed = buildOwnerPresenceCheck(() => noOwner(true));
    expect(closed.status).toBe("warn");
    expect(closed.severity).toBe("error");
    expect(closed.summary).toContain("CLOSED (NO_OWNER)");
    expect(closed.summary).toContain("grace period ended");
    expect(closed.data).toMatchObject({ dmClosed: true });
    // Grace still running: nothing is closed, so the doctor stays a warning.
    const inGrace = buildOwnerPresenceCheck(() => noOwner(false));
    expect(inGrace.severity).toBe("warn");
    expect(inGrace.data).toMatchObject({ dmClosed: false });
  });

  it("an unreadable owner set is a warning that says why, never 'ok' and never 'no owner'", () => {
    const check = buildOwnerPresenceCheck(() => ({ kind: "unknown", cause: "db locked" }));
    expect(check.status).toBe("warn");
    expect(check.details).toEqual(["db locked"]);
    expect(check.summary).toContain("unknown");
  });
});
