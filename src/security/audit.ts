/**
 * `ravi security audit`: a read-only posture report for sensitive data.
 *
 * Every check reads; none writes, chmods, revokes or restarts anything. A
 * finding names WHERE a risk is (a path, an env key name, an agent id, a
 * contact id) and never WHAT a secret is: values read from `.env` or from the
 * process env are only classified, never copied into the report.
 *
 * Origin: study of 01/12/2026 on how other agent harnesses protect sensitive
 * data (OpenClaw `security audit`, Hermes `doctor`). See SPEC
 * `.ravi/specs/security/audit/SPEC.md`.
 */

import type { Stats } from "node:fs";
import { join } from "node:path";
import {
  AGENT_ENV_PASSTHROUGH_VAR,
  isSecretShapedEnvName,
  isSecretShapedEnvValue,
  parseAgentEnvPassthrough,
  resolveProviderLoginEnvKeys,
} from "../runtime/agent-env-policy.js";

export type SecurityAuditSeverity = "high" | "medium" | "low" | "info";
export type SecurityAuditCheckStatus = "pass" | "finding" | "skip";

export interface SecurityAuditEvidence {
  label: string;
  value: string;
}

export interface SecurityAuditFinding {
  /** Stable id: `<check>.<problem>`. */
  id: string;
  check: string;
  severity: SecurityAuditSeverity;
  title: string;
  evidence: SecurityAuditEvidence[];
  fix: string;
}

export interface SecurityAuditCheck {
  id: string;
  title: string;
  status: SecurityAuditCheckStatus;
  findings: number;
  /** Why a check was skipped, or what a pass means. */
  note: string | null;
}

export interface SecurityAuditReport {
  generatedAt: string;
  ok: boolean;
  stateDir: string;
  summary: {
    high: number;
    medium: number;
    low: number;
    info: number;
    checks: { total: number; pass: number; finding: number; skip: number };
  };
  findings: SecurityAuditFinding[];
  checks: SecurityAuditCheck[];
}

export interface SecurityAuditAgent {
  id: string;
  provider: string;
  /** Agent runtime permissions profile (`full-access`, `explicit-only`, `chat-only`, ...); null when unset. */
  profile: string | null;
  /** True when the agent has no shell or tool execution at all (`agentConfigHasNoExec`). */
  noExec: boolean;
  /** Break-glass its runtime config carries (`agentConfigBreakGlassReasons`). */
  breakGlass: string[];
}

export interface SecurityAuditPowerHolder {
  contactId: string;
  breakGlass: string[];
}

export interface SecurityAuditChatGrantPower {
  contactId: string;
  profile: string;
  scope: string;
  breakGlass: string[];
}

export interface SecurityAuditDeps {
  stateDir: string;
  homeDir: string;
  /** The env of the process that runs the daemon (or the CLI, which loads the same `.env`). */
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  getuid: () => number | undefined;
  lstat: (path: string) => Stats;
  readFile: (path: string) => string;
  readDir: (path: string) => string[];
  parseEnvFile: (content: string) => Map<string, string>;
  listAgents: () => SecurityAuditAgent[];
  /** Contacts whose GLOBAL permission tags carry capabilities (break-glass may be empty). */
  listContactPower: () => SecurityAuditPowerHolder[];
  /** Chat-scoped grants whose profile carries capabilities. */
  listChatGrantPower: () => SecurityAuditChatGrantPower[];
  now: () => Date;
}

/** Evidence lists longer than this are cut, with the cut said in the last line. */
export const SECURITY_AUDIT_EVIDENCE_LIMIT = 50;

const GROUP_OTHER_BITS = 0o077;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const PROXY_ENV_NAMES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
/** Credential stores a shell can read under the operator's home, besides `~/.ravi`. */
const HOME_SECRET_PATHS = [".ssh", ".aws", ".config/gh", ".netrc", ".npmrc", ".docker/config.json", ".kube/config"];

type CheckOutcome = { findings: SecurityAuditFinding[]; status?: SecurityAuditCheckStatus; note?: string | null };

interface CheckDefinition {
  id: string;
  title: string;
  run: (ctx: AuditContext) => CheckOutcome;
}

interface AuditContext {
  deps: SecurityAuditDeps;
  envFilePath: string;
  /** Parsed `.env`, or null when absent/unreadable. Values never leave this module. */
  envFile: Map<string, string> | null;
  envFileError: string | null;
  /** `.env` merged under the process env: the env the daemon runs with. */
  effectiveEnv: Map<string, string>;
  agents: SecurityAuditAgent[];
}

function modeOctal(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function safeLstat(deps: SecurityAuditDeps, path: string): { info: Stats | null; code?: string } {
  try {
    return { info: deps.lstat(path) };
  } catch (error) {
    // no-cause: the audit reports only the errno code; a filesystem message can carry paths the report does not choose.
    return { info: null, code: errnoCode(error) ?? "unreadable" };
  }
}

function capEvidence(items: SecurityAuditEvidence[]): SecurityAuditEvidence[] {
  if (items.length <= SECURITY_AUDIT_EVIDENCE_LIMIT) return items;
  const kept = items.slice(0, SECURITY_AUDIT_EVIDENCE_LIMIT);
  kept.push({ label: "truncated", value: `${items.length - SECURITY_AUDIT_EVIDENCE_LIMIT} more not shown` });
  return kept;
}

function finding(
  check: string,
  problem: string,
  severity: SecurityAuditSeverity,
  title: string,
  evidence: SecurityAuditEvidence[],
  fix: string,
): SecurityAuditFinding {
  return { id: `${check}.${problem}`, check, severity, title, evidence: capEvidence(evidence), fix };
}

/** Ownership, symlink, group/other bits and hard links of one secret-holding file. */
function inspectSecretFile(
  ctx: AuditContext,
  check: string,
  path: string,
  label: string,
  expectedMode: number,
): SecurityAuditFinding[] {
  const { deps } = ctx;
  const { info } = safeLstat(deps, path);
  if (!info) return [];
  const out: SecurityAuditFinding[] = [];
  if (info.isSymbolicLink()) {
    out.push(
      finding(
        check,
        "symlink",
        "high",
        `${label} is a symlink`,
        [{ label: "path", value: path }],
        "Replace the symlink with a regular file owned by the Ravi user (mode 0600). A symlink lets whoever controls its target swap what Ravi reads.",
      ),
    );
    return out;
  }
  const uid = deps.getuid();
  if (uid !== undefined && info.uid !== uid) {
    out.push(
      finding(
        check,
        "foreign_owner",
        "high",
        `${label} is owned by another user`,
        [
          { label: "path", value: path },
          { label: "owner_uid", value: String(info.uid) },
          { label: "ravi_uid", value: String(uid) },
        ],
        "Make the Ravi user the owner (`chown`), or move the file: another account can rewrite what Ravi reads.",
      ),
    );
  }
  if ((info.mode & GROUP_OTHER_BITS) !== 0) {
    out.push(
      finding(
        check,
        "group_or_other_access",
        "high",
        `${label} is readable or writable by other local users`,
        [
          { label: "path", value: path },
          { label: "mode", value: modeOctal(info.mode) },
          { label: "expected", value: modeOctal(expectedMode) },
        ],
        `chmod ${modeOctal(expectedMode).slice(1)} ${path}`,
      ),
    );
  }
  if (info.isFile() && info.nlink > 1) {
    out.push(
      finding(
        check,
        "hard_link",
        "medium",
        `${label} has more than one hard link`,
        [
          { label: "path", value: path },
          { label: "links", value: String(info.nlink) },
        ],
        "Find the other names with `find / -samefile <path>` and remove them: a hard link is a second path to the secret that a path or realpath check does not see.",
      ),
    );
  }
  return out;
}

const CHECKS: CheckDefinition[] = [
  {
    id: "state_dir.permissions",
    title: "State dir (~/.ravi) is private",
    run: (ctx) => {
      const { deps } = ctx;
      if (deps.platform === "win32") return { findings: [], status: "skip", note: "No POSIX modes on this platform." };
      const path = deps.stateDir;
      const { info, code } = safeLstat(deps, path);
      if (!info) return { findings: [], status: "skip", note: `State dir not readable (${code}).` };
      const out: SecurityAuditFinding[] = [];
      if (info.isSymbolicLink()) {
        out.push(
          finding(
            "state_dir.permissions",
            "symlink",
            "medium",
            "The state dir is a symlink",
            [{ label: "path", value: path }],
            "Point RAVI_STATE_DIR at the real directory; a symlinked state dir lets the link's owner redirect every secret Ravi stores.",
          ),
        );
        return { findings: out };
      }
      if ((info.mode & GROUP_OTHER_BITS) !== 0) {
        out.push(
          finding(
            "state_dir.permissions",
            "group_or_other_access",
            "high",
            "The state dir is open to other local users",
            [
              { label: "path", value: path },
              { label: "mode", value: modeOctal(info.mode) },
            ],
            `chmod 700 ${path} (the daemon also tightens it on boot unless RAVI_STATE_DIR_KEEP_PERMISSIONS=1).`,
          ),
        );
      }
      return { findings: out };
    },
  },
  {
    id: "env_file.permissions",
    title: "The daemon env file (~/.ravi/.env) is a private regular file",
    run: (ctx) => {
      const { deps } = ctx;
      if (deps.platform === "win32") return { findings: [], status: "skip", note: "No POSIX modes on this platform." };
      const { info, code } = safeLstat(deps, ctx.envFilePath);
      if (!info)
        return { findings: [], status: "skip", note: code === "ENOENT" ? "No .env file." : `Not readable (${code}).` };
      return { findings: inspectSecretFile(ctx, "env_file.permissions", ctx.envFilePath, "The .env file", 0o600) };
    },
  },
  {
    id: "env_file.plaintext_secrets",
    title: "Secrets kept in plain text in ~/.ravi/.env",
    run: (ctx) => {
      if (!ctx.envFile) {
        return {
          findings: [],
          status: "skip",
          note: ctx.envFileError ? `Not readable (${ctx.envFileError}).` : "No .env file.",
        };
      }
      const keys = [...ctx.envFile.entries()]
        .filter(([key, value]) => value !== "" && (isSecretShapedEnvName(key) || isSecretShapedEnvValue(value, key)))
        .map(([key]) => key)
        .sort();
      if (keys.length === 0) return { findings: [] };
      return {
        findings: [
          finding(
            "env_file.plaintext_secrets",
            "secrets_at_rest",
            "low",
            `${keys.length} secret${keys.length === 1 ? "" : "s"} stored in plain text in .env`,
            [{ label: "path", value: ctx.envFilePath }, ...keys.map((key) => ({ label: "key", value: key }))],
            "Values are protected only by the file mode. Move what a consumer can read from the credential broker (`ravi credentials`, `keychain:` backend) out of .env; keep in .env only what the daemon must read at boot.",
          ),
        ],
      };
    },
  },
  {
    id: "credentials.local_files",
    title: "Broker credential files (~/.ravi/credential-secrets) are intact",
    run: (ctx) => {
      const { deps } = ctx;
      if (deps.platform === "win32") return { findings: [], status: "skip", note: "No POSIX modes on this platform." };
      const directory = join(deps.stateDir, "credential-secrets");
      const { info, code } = safeLstat(deps, directory);
      if (!info) {
        return {
          findings: [],
          status: code === "ENOENT" ? "pass" : "skip",
          note: code === "ENOENT" ? "No local file-backed credentials." : `Not readable (${code}).`,
        };
      }
      const out: SecurityAuditFinding[] = [];
      if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700) {
        out.push(
          finding(
            "credentials.local_files",
            "unsafe_directory",
            "high",
            "The broker secret directory is not a private directory",
            [
              { label: "path", value: directory },
              { label: "kind", value: info.isSymbolicLink() ? "symlink" : info.isDirectory() ? "directory" : "other" },
              { label: "mode", value: modeOctal(info.mode) },
            ],
            `The broker refuses to read from it until it is a real directory with mode 0700: chmod 700 ${directory}.`,
          ),
        );
        return { findings: out };
      }
      let names: string[];
      try {
        names = deps.readDir(directory);
      } catch (error) {
        // no-cause: only the errno code is reported.
        return { findings: out, status: "skip", note: `Not listable (${errnoCode(error) ?? "unreadable"}).` };
      }
      const unsafe: SecurityAuditEvidence[] = [];
      const leftovers: SecurityAuditEvidence[] = [];
      const uid = deps.getuid();
      for (const name of names.sort()) {
        const path = join(directory, name);
        if (name.endsWith(".tmp")) {
          leftovers.push({ label: "file", value: name });
          continue;
        }
        if (!name.endsWith(".secret")) continue;
        const { info: file } = safeLstat(deps, path);
        if (!file) continue;
        const problems: string[] = [];
        if (file.isSymbolicLink()) problems.push("symlink");
        else if (!file.isFile()) problems.push("not a regular file");
        if ((file.mode & 0o777) !== 0o600) problems.push(`mode ${modeOctal(file.mode)}`);
        if (file.nlink !== 1) problems.push(`${file.nlink} hard links`);
        if (uid !== undefined && file.uid !== uid) problems.push(`owner uid ${file.uid}`);
        if (problems.length > 0) unsafe.push({ label: name, value: problems.join(", ") });
      }
      if (unsafe.length > 0) {
        out.push(
          finding(
            "credentials.local_files",
            "unsafe_secret_file",
            "high",
            `${unsafe.length} broker secret file${unsafe.length === 1 ? "" : "s"} fail the broker's own file rule`,
            [{ label: "directory", value: directory }, ...unsafe],
            "The broker refuses these files (regular, 0600, one link, owned by Ravi), so the credential is unusable and the file may be exposed. Store the credential again with `ravi credentials` and remove the bad file.",
          ),
        );
      }
      if (leftovers.length > 0) {
        out.push(
          finding(
            "credentials.local_files",
            "leftover_temp_file",
            "low",
            `${leftovers.length} leftover temporary secret file${leftovers.length === 1 ? "" : "s"}`,
            [{ label: "directory", value: directory }, ...leftovers],
            "A write was interrupted. The file may hold a secret no reference points to; delete it.",
          ),
        );
      }
      return { findings: out };
    },
  },
  {
    id: "agent_env.passthrough",
    title: "Operator passthrough sends no secret-named variable to agents",
    run: (ctx) => {
      const names = parseAgentEnvPassthrough(ctx.effectiveEnv.get(AGENT_ENV_PASSTHROUGH_VAR));
      if (names.length === 0) return { findings: [], note: `${AGENT_ENV_PASSTHROUGH_VAR} is not set.` };
      const secretNames = names.filter((name) => {
        const value = ctx.effectiveEnv.get(name);
        return isSecretShapedEnvName(name) || (value !== undefined && isSecretShapedEnvValue(value, name));
      });
      if (secretNames.length === 0) return { findings: [] };
      return {
        findings: [
          finding(
            "agent_env.passthrough",
            "secret_passthrough",
            "medium",
            `${secretNames.length} secret-like variable${secretNames.length === 1 ? "" : "s"} reach every agent's shell`,
            [
              { label: "setting", value: AGENT_ENV_PASSTHROUGH_VAR },
              ...secretNames.sort().map((name) => ({ label: "variable", value: name })),
            ],
            `Every command an agent runs can read these. Remove them from ${AGENT_ENV_PASSTHROUGH_VAR}, or give the agent the credential through the broker instead.`,
          ),
        ],
      };
    },
  },
  {
    id: "agent_env.provider_login_tokens",
    title: "Provider login tokens are not readable from agent shells",
    run: (ctx) => {
      const evidence: SecurityAuditEvidence[] = [];
      const providers = [...new Set(ctx.agents.filter((agent) => !agent.noExec).map((agent) => agent.provider))].sort();
      for (const provider of providers) {
        for (const key of resolveProviderLoginEnvKeys(provider)) {
          if (ctx.effectiveEnv.get(key)) evidence.push({ label: provider, value: key });
        }
      }
      if (evidence.length === 0) {
        return {
          findings: [],
          note: "No provider login variable is set for a provider that runs an agent with a shell.",
        };
      }
      return {
        findings: [
          finding(
            "agent_env.provider_login_tokens",
            "token_in_process_env",
            "medium",
            "Provider login tokens are in the provider process env, readable from the agent's shell",
            evidence,
            "The provider process must hold its login, and its env is readable with `ps -E` or `/proc/<pid>/environ` from any command the agent runs (src/runtime/agent-env-policy.ts says so). Only an OS sandbox or a credential proxy (sentinel) closes this; until then, give agents with a shell the narrowest credential (a dedicated key with spend limits) rather than the operator's subscription token.",
          ),
        ],
      };
    },
  },
  {
    id: "agents.shell_reads_secrets",
    title: "Agents with a shell cannot read the operator's secrets",
    run: (ctx) => {
      const withShell = ctx.agents.filter((agent) => !agent.noExec);
      if (withShell.length === 0) return { findings: [], note: "No agent has a shell." };
      const readable = [
        join(ctx.deps.stateDir, ".env"),
        ...HOME_SECRET_PATHS.map((rel) => join(ctx.deps.homeDir, rel)),
      ].filter((path) => safeLstat(ctx.deps, path).info !== null);
      const pathEvidence = readable.map((path) => ({ label: "readable_path", value: path }));
      const describe = (agent: SecurityAuditAgent): SecurityAuditEvidence => ({
        label: agent.id,
        value: [`provider ${agent.provider}`, `profile ${agent.profile ?? "default"}`, ...agent.breakGlass].join(", "),
      });
      const out: SecurityAuditFinding[] = [];
      const fix =
        "Ravi starts these shells with the host user's full filesystem access: it configures no OS sandbox for them (Claude runs unsandboxed outside the model-broker mode; Codex runs `danger-full-access` or `read-only`, and read-only still reads). Until an OS sandbox with deny-read on ~/.ravi, ~/.ssh and ~/.aws lands, keep full-access to agents only the operator talks to, and move contacts' agents to `explicit-only` or `chat-only`.";
      const breakGlass = withShell.filter((agent) => agent.breakGlass.length > 0);
      const plain = withShell.filter((agent) => agent.breakGlass.length === 0);
      if (breakGlass.length > 0) {
        out.push(
          finding(
            "agents.shell_reads_secrets",
            "break_glass_agent_unsandboxed",
            "high",
            `${breakGlass.length} agent${breakGlass.length === 1 ? "" : "s"} with break-glass power run a shell without an OS sandbox`,
            [...breakGlass.map(describe), ...pathEvidence],
            fix,
          ),
        );
      }
      if (plain.length > 0) {
        out.push(
          finding(
            "agents.shell_reads_secrets",
            "agent_unsandboxed",
            "medium",
            `${plain.length} agent${plain.length === 1 ? "" : "s"} run a shell without an OS sandbox`,
            [...plain.map(describe), ...pathEvidence],
            fix,
          ),
        );
      }
      return { findings: out };
    },
  },
  {
    id: "network.egress_policy",
    title: "Agent shells have an egress policy",
    run: (ctx) => {
      const withShell = ctx.agents.filter((agent) => !agent.noExec);
      if (withShell.length === 0) return { findings: [], status: "skip", note: "No agent has a shell." };
      const proxies = PROXY_ENV_NAMES.filter((name) => ctx.effectiveEnv.get(name));
      if (proxies.length > 0) {
        return {
          findings: [
            finding(
              "network.egress_policy",
              "proxy_unverified",
              "info",
              "A proxy is configured for agent shells; Ravi does not verify that it enforces an allowlist",
              proxies.map((name) => ({ label: "variable", value: name })),
              "A proxy variable is advisory: a command can unset it. Only an OS sandbox that forces traffic through the proxy makes it a boundary.",
            ),
          ],
        };
      }
      return {
        findings: [
          finding(
            "network.egress_policy",
            "no_egress_policy",
            "medium",
            "Agent shells can reach any host",
            [
              { label: "agents_with_shell", value: String(withShell.length) },
              { label: "proxy", value: "none" },
            ],
            "Nothing limits where an agent's commands send data, so an injected instruction that reads a secret can also send it out. The fix is an egress allowlist enforced by an OS sandbox (Claude Code's proxy, Codex network-off); there is no Ravi setting for it yet.",
          ),
        ],
      };
    },
  },
  {
    id: "network.http_bind",
    title: "The Ravi HTTP server listens on loopback only",
    run: (ctx) => {
      const host =
        ctx.effectiveEnv.get("RAVI_HTTP_HOST")?.trim() ||
        ctx.effectiveEnv.get("RAVI_WEBHOOK_HOST")?.trim() ||
        "127.0.0.1";
      if (LOOPBACK_HOSTS.has(host.toLowerCase())) return { findings: [] };
      const authorized = ctx.effectiveEnv.get("RAVI_GATEWAY_NETWORK_AUTHORIZED")?.trim() === "1";
      return {
        findings: [
          finding(
            "network.http_bind",
            "non_loopback_bind",
            authorized ? "medium" : "info",
            authorized
              ? "The Ravi HTTP server (gateway and webhooks) is bound off loopback"
              : "RAVI_HTTP_HOST names a non-loopback host, which the daemon refuses without RAVI_GATEWAY_NETWORK_AUTHORIZED=1",
            [
              { label: "host", value: host },
              { label: "RAVI_GATEWAY_NETWORK_AUTHORIZED", value: authorized ? "1" : "unset" },
            ],
            "Bind to 127.0.0.1 and reach the gateway through a tunnel or reverse proxy with its own auth, unless the network is trusted on purpose.",
          ),
        ],
      };
    },
  },
  {
    id: "grants.global_break_glass",
    title: "No contact holds break-glass power outside a conversation",
    run: (ctx) => {
      const holders = ctx.deps
        .listContactPower()
        .filter((holder) => holder.breakGlass.length > 0)
        .sort((a, b) => a.contactId.localeCompare(b.contactId));
      if (holders.length === 0) return { findings: [] };
      return {
        findings: [
          finding(
            "grants.global_break_glass",
            "global_break_glass",
            "medium",
            `${holders.length} contact${holders.length === 1 ? "" : "s"} hold break-glass power in every conversation`,
            holders.map((holder) => ({ label: `contact:${holder.contactId}`, value: holder.breakGlass.join(", ") })),
            "Expected for the operator's own contact (permission-owner bootstrap). For anyone else, remove the tag and grant full access per conversation with `ravi permissions request full-access --chat <chat>`.",
          ),
        ],
      };
    },
  },
  {
    id: "grants.chat_break_glass",
    title: "Conversation grants that carry break-glass power",
    run: (ctx) => {
      const grants = ctx.deps
        .listChatGrantPower()
        .filter((grant) => grant.breakGlass.length > 0)
        .sort((a, b) => a.contactId.localeCompare(b.contactId) || a.scope.localeCompare(b.scope));
      if (grants.length === 0) return { findings: [] };
      return {
        findings: [
          finding(
            "grants.chat_break_glass",
            "chat_break_glass",
            "low",
            `${grants.length} conversation grant${grants.length === 1 ? "" : "s"} carry break-glass power`,
            grants.map((grant) => ({
              label: `contact:${grant.contactId}`,
              value: `${grant.profile} in ${grant.scope} (${grant.breakGlass.join(", ")})`,
            })),
            "Each was approved for one conversation. Review that each person still needs it; `ravi permissions list --chat <chat>` shows the rest before you revoke (revoking the last grant of a chat can widen access).",
          ),
        ],
      };
    },
  },
];

export const SECURITY_AUDIT_CHECK_IDS: readonly string[] = CHECKS.map((check) => check.id);

const SEVERITY_ORDER: Record<SecurityAuditSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 };

export function buildSecurityAuditReport(deps: SecurityAuditDeps): SecurityAuditReport {
  const envFilePath = join(deps.stateDir, ".env");
  let envFile: Map<string, string> | null = null;
  let envFileError: string | null = null;
  try {
    const info = deps.lstat(envFilePath);
    // Never follow a symlinked .env: its target is not ours to read.
    if (!info.isSymbolicLink() && info.isFile()) envFile = deps.parseEnvFile(deps.readFile(envFilePath));
  } catch (error) {
    // no-cause: only the errno code is reported; ENOENT is the normal "no file".
    const code = errnoCode(error);
    if (code !== "ENOENT") envFileError = code ?? "unreadable";
  }
  const effectiveEnv = new Map<string, string>();
  for (const [key, value] of envFile ?? []) effectiveEnv.set(key, value);
  for (const [key, value] of Object.entries(deps.env)) if (typeof value === "string") effectiveEnv.set(key, value);

  const ctx: AuditContext = {
    deps,
    envFilePath,
    envFile,
    envFileError,
    effectiveEnv,
    agents: deps.listAgents(),
  };

  const findings: SecurityAuditFinding[] = [];
  const checks: SecurityAuditCheck[] = [];
  for (const check of CHECKS) {
    let outcome: CheckOutcome;
    try {
      outcome = check.run(ctx);
    } catch (error) {
      // no-cause: a failing check is reported as skipped with its error class, never with a message that may carry data.
      outcome = {
        findings: [],
        status: "skip",
        note: `Check failed (${error instanceof Error ? error.name : "error"}).`,
      };
    }
    const status = outcome.status ?? (outcome.findings.length > 0 ? "finding" : "pass");
    findings.push(...outcome.findings);
    checks.push({
      id: check.id,
      title: check.title,
      status,
      findings: outcome.findings.length,
      note: outcome.note ?? null,
    });
  }
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.id.localeCompare(b.id));

  const count = (severity: SecurityAuditSeverity) => findings.filter((item) => item.severity === severity).length;
  const summary = {
    high: count("high"),
    medium: count("medium"),
    low: count("low"),
    info: count("info"),
    checks: {
      total: checks.length,
      pass: checks.filter((check) => check.status === "pass").length,
      finding: checks.filter((check) => check.status === "finding").length,
      skip: checks.filter((check) => check.status === "skip").length,
    },
  };
  return {
    generatedAt: deps.now().toISOString(),
    ok: summary.high === 0 && summary.medium === 0,
    stateDir: deps.stateDir,
    summary,
    findings,
    checks,
  };
}
