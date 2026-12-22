import "reflect-metadata";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import { Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { listContactIdsWithPolicyTags } from "../../contacts.js";
import { agentConfigHasNoExec } from "../../knowledge/safety/exposure.js";
import { getAgentRuntimePermissionsConfigFromDefaults } from "../../permissions/agent-default-capabilities-provider.js";
import { agentConfigBreakGlassReasons } from "../../permissions/break-glass.js";
import {
  formatContactGrantScope,
  listContactScopedProfileGrants,
  materializeContactPolicyCapabilities,
} from "../../permissions/contact-policy-permissions-provider.js";
import { dbListAgents, getDb } from "../../router/router-db.js";
import { DEFAULT_RUNTIME_PROVIDER_ID } from "../../runtime/provider-registry.js";
import { parseEnvAssignments } from "../../runtime/ravi-env-file.js";
import {
  buildSecurityAuditReport,
  type SecurityAuditAgent,
  type SecurityAuditDeps,
  type SecurityAuditReport,
} from "../../security/audit.js";
import { buildTagDoctorReport } from "../../tags/doctor.js";
import { getRaviStateDir } from "../../utils/paths.js";

const severitySchema = z.enum(["high", "medium", "low", "info"]);

export const securityAuditReturnSchema = z
  .object({
    generatedAt: z.string(),
    ok: z.boolean(),
    stateDir: z.string(),
    summary: z
      .object({
        high: z.number(),
        medium: z.number(),
        low: z.number(),
        info: z.number(),
        checks: z.object({ total: z.number(), pass: z.number(), finding: z.number(), skip: z.number() }).strict(),
      })
      .strict(),
    findings: z.array(
      z
        .object({
          id: z.string(),
          check: z.string(),
          severity: severitySchema,
          title: z.string(),
          evidence: z.array(z.object({ label: z.string(), value: z.string() }).strict()),
          fix: z.string(),
        })
        .strict(),
    ),
    checks: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          status: z.enum(["pass", "finding", "skip"]),
          findings: z.number(),
          note: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();

/** Large enough that the power sections of `buildTagDoctorReport` are never cut. */
const POWER_LIST_LIMIT = 1_000_000;

function auditAgents(): SecurityAuditAgent[] {
  return dbListAgents().map((agent) => {
    const permissions = getAgentRuntimePermissionsConfigFromDefaults(agent.defaults ?? null);
    return {
      id: agent.id,
      provider: agent.provider ?? DEFAULT_RUNTIME_PROVIDER_ID,
      profile: permissions?.profile ?? null,
      noExec: agentConfigHasNoExec(agent),
      breakGlass: agentConfigBreakGlassReasons(permissions),
    };
  });
}

function chatGrantsWithCapabilities(): Array<{
  contactId: string;
  profile: string;
  scope: string;
  capabilities: string[];
}> {
  // The grant reader creates its table on first use; the audit only reads.
  const exists = getDb()
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'permission_contact_chat_grants'")
    .get();
  if (!exists) return [];
  return listContactScopedProfileGrants().map((grant) => ({
    contactId: grant.contactId,
    profile: grant.profile,
    scope: formatContactGrantScope(grant.scope),
    capabilities: grant.capabilities,
  }));
}

/** Who holds power, read exactly the way `ravi tags doctor` reads it. */
function powerSections(): Pick<SecurityAuditDeps, "listContactPower" | "listChatGrantPower"> {
  let report: ReturnType<typeof buildTagDoctorReport> | null = null;
  const load = () => {
    report ??= buildTagDoctorReport({
      limit: POWER_LIST_LIMIT,
      materializeContact: materializeContactPolicyCapabilities,
      listPolicyContactIds: listContactIdsWithPolicyTags,
      listChatGrants: chatGrantsWithCapabilities,
      includePower: true,
    });
    return report;
  };
  return {
    listContactPower: () => load().powerTags.map((row) => ({ contactId: row.contactId, breakGlass: row.breakGlass })),
    listChatGrantPower: () =>
      load().chatGrantPower.map((row) => ({
        contactId: row.contactId,
        profile: row.profile,
        scope: row.scope,
        breakGlass: row.breakGlass,
      })),
  };
}

export function defaultSecurityAuditDeps(): SecurityAuditDeps {
  return {
    stateDir: getRaviStateDir(),
    homeDir: homedir(),
    env: process.env,
    platform: process.platform,
    getuid: () => (typeof process.getuid === "function" ? process.getuid() : undefined),
    lstat: (path) => lstatSync(path),
    readFile: (path) => readFileSync(path, "utf8"),
    readDir: (path) => readdirSync(path),
    parseEnvFile: parseEnvAssignments,
    listAgents: auditAgents,
    ...powerSections(),
    now: () => new Date(),
  };
}

const SEVERITY_LABEL: Record<string, string> = { high: "HIGH", medium: "MEDIUM", low: "LOW", info: "INFO" };

function printSecurityAuditReport(report: SecurityAuditReport): void {
  const { summary } = report;
  console.log(
    `\nSecurity audit (${report.stateDir}): ${summary.high} high, ${summary.medium} medium, ${summary.low} low, ${summary.info} info`,
  );
  console.log(
    `Checks: ${summary.checks.pass} pass, ${summary.checks.finding} with findings, ${summary.checks.skip} skipped (of ${summary.checks.total})`,
  );
  for (const item of report.findings) {
    console.log(`\n[${SEVERITY_LABEL[item.severity]}] ${item.title}`);
    console.log(`  id: ${item.id}`);
    for (const evidence of item.evidence) console.log(`  - ${evidence.label}: ${evidence.value}`);
    console.log(`  fix: ${item.fix}`);
  }
  const skipped = report.checks.filter((check) => check.status === "skip");
  if (skipped.length > 0) {
    console.log("\nSkipped:");
    for (const check of skipped) console.log(`  - ${check.id}: ${check.note ?? ""}`);
  }
  if (report.findings.length === 0) console.log("\nNo findings.");
  console.log("\nRead-only: nothing was changed. No secret value is shown.");
}

@Group({
  name: "security",
  description: "Read-only security posture of this Ravi install",
  scope: "admin",
})
export class SecurityCommands {
  @Command({
    name: "audit",
    description:
      "Read-only audit of sensitive-data risks: .env and broker secret files, secrets in plain text, what agent shells can read, egress, HTTP bind, break-glass grants. Never prints a secret value.",
  })
  @CommandAccess({ kind: "read", resource: "security", action: "audit", risk: "low" })
  @Returns(securityAuditReturnSchema)
  audit(
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ): SecurityAuditReport {
    const report = buildSecurityAuditReport(defaultSecurityAuditDeps());
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printSecurityAuditReport(report);
    }
    return report;
  }
}
