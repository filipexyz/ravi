import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvAssignments } from "../runtime/ravi-env-file.js";
import {
  buildSecurityAuditReport,
  SECURITY_AUDIT_CHECK_IDS,
  SECURITY_AUDIT_EVIDENCE_LIMIT,
  type SecurityAuditAgent,
  type SecurityAuditDeps,
  type SecurityAuditReport,
} from "./audit.js";
import { securityAuditReturnSchema } from "../cli/commands/security.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const posixOnly = process.platform === "win32" ? it.skip : it;

// Fake secrets shaped like the real ones; none is a live credential.
const FAKE_OAUTH = "sk-ant-oat01-FAKEFAKEFAKEFAKEFAKEFAKEFAKE";
const FAKE_GITHUB = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKE1234";

interface Fixture {
  home: string;
  stateDir: string;
  envPath: string;
}

function fixture(options: { envContent?: string | null; stateMode?: number } = {}): Fixture {
  const home = mkdtempSync(join(tmpdir(), "ravi-security-audit-"));
  tempDirs.push(home);
  const stateDir = join(home, ".ravi");
  mkdirSync(stateDir);
  chmodSync(stateDir, options.stateMode ?? 0o700);
  const envPath = join(stateDir, ".env");
  if (options.envContent !== null) {
    writeFileSync(envPath, options.envContent ?? "RAVI_LOG_LEVEL=info\n");
    chmodSync(envPath, 0o600);
  }
  return { home, stateDir, envPath };
}

function deps(fx: Fixture, overrides: Partial<SecurityAuditDeps> = {}): SecurityAuditDeps {
  return {
    stateDir: fx.stateDir,
    homeDir: fx.home,
    env: {},
    platform: "darwin",
    getuid: () => (typeof process.getuid === "function" ? process.getuid() : undefined),
    lstat: (path) => lstatSync(path),
    readFile: (path) => readFileSync(path, "utf8"),
    readDir: (path) => readdirSync(path),
    parseEnvFile: parseEnvAssignments,
    listAgents: () => [],
    listContactPower: () => [],
    listChatGrantPower: () => [],
    now: () => new Date("2026-12-01T16:00:00.000Z"),
    ...overrides,
  };
}

function agent(overrides: Partial<SecurityAuditAgent> & { id: string }): SecurityAuditAgent {
  return { provider: "claude", profile: "explicit-only", noExec: false, breakGlass: [], ...overrides };
}

function ids(report: SecurityAuditReport): string[] {
  return report.findings.map((item) => item.id);
}

function findingById(report: SecurityAuditReport, id: string) {
  const found = report.findings.find((item) => item.id === id);
  if (!found) throw new Error(`missing finding ${id}; have ${ids(report).join(", ")}`);
  return found;
}

describe("buildSecurityAuditReport", () => {
  posixOnly("a private install with no agent has no high or medium finding", () => {
    const report = buildSecurityAuditReport(deps(fixture()));
    expect(report.ok).toBe(true);
    expect(report.summary.high).toBe(0);
    expect(report.summary.medium).toBe(0);
    expect(report.checks.map((check) => check.id)).toEqual([...SECURITY_AUDIT_CHECK_IDS]);
    expect(securityAuditReturnSchema.parse(report)).toEqual(report);
  });

  posixOnly("flags a state dir open to other users", () => {
    const report = buildSecurityAuditReport(deps(fixture({ stateMode: 0o755 })));
    const item = findingById(report, "state_dir.permissions.group_or_other_access");
    expect(item.severity).toBe("high");
    expect(item.evidence).toContainEqual({ label: "mode", value: "0755" });
    expect(report.ok).toBe(false);
  });

  posixOnly("flags a .env readable by others", () => {
    const fx = fixture();
    chmodSync(fx.envPath, 0o644);
    const item = findingById(buildSecurityAuditReport(deps(fx)), "env_file.permissions.group_or_other_access");
    expect(item.severity).toBe("high");
    expect(item.evidence).toContainEqual({ label: "mode", value: "0644" });
  });

  posixOnly("flags a symlinked .env and does not read through it", () => {
    const fx = fixture({ envContent: null });
    const target = join(fx.home, "elsewhere.env");
    writeFileSync(target, `CLAUDE_CODE_OAUTH_TOKEN=${FAKE_OAUTH}\n`);
    symlinkSync(target, fx.envPath);
    const report = buildSecurityAuditReport(deps(fx));
    expect(findingById(report, "env_file.permissions.symlink").severity).toBe("high");
    expect(ids(report)).not.toContain("env_file.plaintext_secrets.secrets_at_rest");
  });

  posixOnly("flags a .env with a second hard link", () => {
    const fx = fixture();
    linkSync(fx.envPath, join(fx.home, "copy.env"));
    const item = findingById(buildSecurityAuditReport(deps(fx)), "env_file.permissions.hard_link");
    expect(item.severity).toBe("medium");
    expect(item.evidence).toContainEqual({ label: "links", value: "2" });
  });

  posixOnly("lists secret keys kept in .env by name and never copies a value", () => {
    const fx = fixture({
      envContent: [
        `CLAUDE_CODE_OAUTH_TOKEN=${FAKE_OAUTH}`,
        `SOME_SETTING=${FAKE_GITHUB}`,
        "RAVI_LOG_LEVEL=debug",
        "EMPTY_TOKEN=",
      ].join("\n"),
    });
    const report = buildSecurityAuditReport(
      deps(fx, {
        env: { CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH, RAVI_AGENT_ENV_PASSTHROUGH: "SOME_SETTING" },
        listAgents: () => [agent({ id: "worker" })],
      }),
    );
    const item = findingById(report, "env_file.plaintext_secrets.secrets_at_rest");
    const keys = item.evidence.filter((e) => e.label === "key").map((e) => e.value);
    expect(keys).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "SOME_SETTING"]);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(FAKE_OAUTH);
    expect(serialized).not.toContain(FAKE_GITHUB);
    expect(serialized).not.toContain("FAKEFAKE");
  });

  posixOnly("checks broker secret files against the broker's own rule", () => {
    const fx = fixture();
    const directory = join(fx.stateDir, "credential-secrets");
    mkdirSync(directory);
    chmodSync(directory, 0o700);
    const good = join(directory, `${"a".repeat(64)}.secret`);
    const loose = join(directory, `${"b".repeat(64)}.secret`);
    const linked = join(directory, `${"c".repeat(64)}.secret`);
    for (const path of [good, loose, linked]) {
      writeFileSync(path, "x");
      chmodSync(path, 0o600);
    }
    chmodSync(loose, 0o644);
    linkSync(linked, join(fx.home, "stolen"));
    writeFileSync(join(directory, `${"d".repeat(64)}.1234.tmp`), "x");
    const report = buildSecurityAuditReport(deps(fx));
    const unsafe = findingById(report, "credentials.local_files.unsafe_secret_file");
    expect(unsafe.severity).toBe("high");
    expect(unsafe.evidence).toContainEqual({ label: `${"b".repeat(64)}.secret`, value: "mode 0644" });
    expect(unsafe.evidence).toContainEqual({ label: `${"c".repeat(64)}.secret`, value: "2 hard links" });
    expect(unsafe.evidence.map((e) => e.label)).not.toContain(`${"a".repeat(64)}.secret`);
    expect(findingById(report, "credentials.local_files.leftover_temp_file").severity).toBe("low");
  });

  posixOnly("flags a broker secret directory that is not 0700", () => {
    const fx = fixture();
    const directory = join(fx.stateDir, "credential-secrets");
    mkdirSync(directory);
    chmodSync(directory, 0o755);
    expect(findingById(buildSecurityAuditReport(deps(fx)), "credentials.local_files.unsafe_directory").severity).toBe(
      "high",
    );
  });

  posixOnly("flags secret-like names in the operator passthrough, not plain settings", () => {
    const report = buildSecurityAuditReport(
      deps(fixture(), { env: { RAVI_AGENT_ENV_PASSTHROUGH: "GITHUB_TOKEN, MY_FLAG", MY_FLAG: "on" } }),
    );
    const item = findingById(report, "agent_env.passthrough.secret_passthrough");
    expect(item.evidence.filter((e) => e.label === "variable").map((e) => e.value)).toEqual(["GITHUB_TOKEN"]);
  });

  posixOnly("flags a provider login token only for a provider that runs an agent with a shell", () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH, OPENAI_API_KEY: "sk-FAKEFAKEFAKEFAKEFAKE" };
    const withShell = buildSecurityAuditReport(deps(fixture(), { env, listAgents: () => [agent({ id: "main" })] }));
    const item = findingById(withShell, "agent_env.provider_login_tokens.token_in_process_env");
    expect(item.evidence).toEqual([{ label: "claude", value: "CLAUDE_CODE_OAUTH_TOKEN" }]);
    expect(JSON.stringify(withShell)).not.toContain(FAKE_OAUTH);

    const noShell = buildSecurityAuditReport(
      deps(fixture(), { env, listAgents: () => [agent({ id: "bot", noExec: true, profile: "chat-only" })] }),
    );
    expect(ids(noShell)).not.toContain("agent_env.provider_login_tokens.token_in_process_env");
  });

  posixOnly("splits agents with a shell by break-glass and names the secret paths a shell can read", () => {
    const fx = fixture();
    mkdirSync(join(fx.home, ".ssh"));
    const report = buildSecurityAuditReport(
      deps(fx, {
        listAgents: () => [
          agent({ id: "main", profile: "full-access", breakGlass: ["full-access"] }),
          agent({ id: "worker", provider: "codex" }),
          agent({ id: "bot", profile: "chat-only", noExec: true }),
        ],
      }),
    );
    const high = findingById(report, "agents.shell_reads_secrets.break_glass_agent_unsandboxed");
    expect(high.severity).toBe("high");
    expect(high.evidence.map((e) => e.label)).toContain("main");
    expect(high.evidence.map((e) => e.label)).not.toContain("worker");
    const medium = findingById(report, "agents.shell_reads_secrets.agent_unsandboxed");
    expect(medium.evidence.map((e) => e.label)).toEqual(["worker", "readable_path", "readable_path"]);
    expect(medium.evidence.filter((e) => e.label === "readable_path").map((e) => e.value)).toEqual([
      fx.envPath,
      join(fx.home, ".ssh"),
    ]);
    expect(JSON.stringify(report)).not.toContain('"bot"');
  });

  posixOnly("reports no egress policy, and only notes a proxy variable", () => {
    const agents = () => [agent({ id: "worker" })];
    const none = buildSecurityAuditReport(deps(fixture(), { listAgents: agents }));
    expect(findingById(none, "network.egress_policy.no_egress_policy").severity).toBe("medium");
    const proxied = buildSecurityAuditReport(
      deps(fixture(), { listAgents: agents, env: { HTTPS_PROXY: "http://127.0.0.1:3128" } }),
    );
    expect(ids(proxied)).not.toContain("network.egress_policy.no_egress_policy");
    expect(findingById(proxied, "network.egress_policy.proxy_unverified").severity).toBe("info");
    const noAgents = buildSecurityAuditReport(deps(fixture()));
    expect(noAgents.checks.find((check) => check.id === "network.egress_policy")?.status).toBe("skip");
  });

  posixOnly("flags an HTTP bind off loopback", () => {
    const loopback = buildSecurityAuditReport(deps(fixture(), { env: { RAVI_HTTP_HOST: "127.0.0.1" } }));
    expect(ids(loopback)).not.toContain("network.http_bind.non_loopback_bind");
    const exposed = buildSecurityAuditReport(
      deps(fixture({ envContent: "RAVI_HTTP_HOST=0.0.0.0\nRAVI_GATEWAY_NETWORK_AUTHORIZED=1\n" })),
    );
    expect(findingById(exposed, "network.http_bind.non_loopback_bind").severity).toBe("medium");
    const refused = buildSecurityAuditReport(deps(fixture(), { env: { RAVI_HTTP_HOST: "0.0.0.0" } }));
    expect(findingById(refused, "network.http_bind.non_loopback_bind").severity).toBe("info");
  });

  posixOnly("reports break-glass held everywhere apart from break-glass held in one conversation", () => {
    const report = buildSecurityAuditReport(
      deps(fixture(), {
        listContactPower: () => [
          { contactId: "c-owner", breakGlass: ["permission-owner (admin profile)"] },
          { contactId: "c-plain", breakGlass: [] },
        ],
        listChatGrantPower: () => [
          { contactId: "c-guest", profile: "permission-full", scope: "chat:abc", breakGlass: ["admin:system:*"] },
          { contactId: "c-reader", profile: "permission-read", scope: "chat:abc", breakGlass: [] },
        ],
      }),
    );
    const global = findingById(report, "grants.global_break_glass.global_break_glass");
    expect(global.severity).toBe("medium");
    expect(global.evidence).toEqual([{ label: "contact:c-owner", value: "permission-owner (admin profile)" }]);
    const chat = findingById(report, "grants.chat_break_glass.chat_break_glass");
    expect(chat.severity).toBe("low");
    expect(chat.evidence).toEqual([
      { label: "contact:c-guest", value: "permission-full in chat:abc (admin:system:*)" },
    ]);
  });

  posixOnly("a failing check is skipped with its error class only", () => {
    const report = buildSecurityAuditReport(
      deps(fixture(), {
        listContactPower: () => {
          throw new TypeError(`boom ${FAKE_OAUTH}`);
        },
      }),
    );
    const check = report.checks.find((item) => item.id === "grants.global_break_glass");
    expect(check?.status).toBe("skip");
    expect(check?.note).toBe("Check failed (TypeError).");
    expect(JSON.stringify(report)).not.toContain(FAKE_OAUTH);
  });

  posixOnly("caps long evidence lists and says so", () => {
    const holders = Array.from({ length: SECURITY_AUDIT_EVIDENCE_LIMIT + 7 }, (_, index) => ({
      contactId: `c-${String(index).padStart(3, "0")}`,
      breakGlass: ["admin:system:*"],
    }));
    const item = findingById(
      buildSecurityAuditReport(deps(fixture(), { listContactPower: () => holders })),
      "grants.global_break_glass.global_break_glass",
    );
    expect(item.title).toContain(`${holders.length} contacts`);
    expect(item.evidence).toHaveLength(SECURITY_AUDIT_EVIDENCE_LIMIT + 1);
    expect(item.evidence.at(-1)).toEqual({ label: "truncated", value: "7 more not shown" });
  });

  it("skips filesystem-mode checks where POSIX modes do not exist", () => {
    const report = buildSecurityAuditReport(deps(fixture(), { platform: "win32" }));
    for (const id of ["state_dir.permissions", "env_file.permissions", "credentials.local_files"]) {
      expect(report.checks.find((check) => check.id === id)?.status).toBe("skip");
    }
  });
});
