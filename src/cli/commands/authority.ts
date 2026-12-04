/**
 * Authority Commands - the Console's authority document as this machine's daemon holds it (spec cloud/authority).
 */

import "reflect-metadata";
import { Command, CommandAccess, Group, Option } from "../decorators.js";
import { fail } from "../context.js";
import { declareCommandReturns } from "./operational-return-schemas.js";
import {
  AUTHORITY_PARITY_DEFAULT_DAYS,
  type ParityDeps,
  type ParityJob,
  type ParityReport,
  authorityParityReportSchema,
  buildParityReport,
} from "../../cloud-auth/authority-parity.js";
import type { AuthorityDocument } from "../../cloud-auth/authority-document.js";
import {
  type AuthorityState,
  type AuthorityStatusView,
  authorityStatusViewSchema,
  readAuthorityStatus,
} from "../../cloud-auth/authority-status.js";

const STATE_TEXT: Record<AuthorityState, string> = {
  current: "current",
  expiring: "expiring soon (the daemon has not read a new copy for a while)",
  no_document: "no valid document",
  no_login: "no ravi login on this machine",
  not_reading: "not being read (the daemon is not running, or predates the reader)",
};

@Group({
  name: "authority",
  description: "The Console's authority document, as this machine's daemon reads and keeps it",
  scope: "admin",
})
export class AuthorityCommands {
  @Command({
    name: "status",
    description: "Show whether the daemon holds a valid authority document and how its reads go",
  })
  @CommandAccess({ kind: "read", resource: "authority", action: "status", risk: "low" })
  status(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false): AuthorityStatusView {
    const now = Date.now();
    const view = readAuthorityStatus(process.env, now);
    if (asJson) console.log(JSON.stringify(view, null, 2));
    else for (const line of authorityStatusLines(view, now)) console.log(line);
    return view;
  }

  @Command({
    name: "parity",
    description:
      "Compare what each person active here can do today with what the authority document would give them (read-only)",
  })
  @CommandAccess({ kind: "read", resource: "authority", action: "parity", risk: "low" })
  async parity(
    @Option({ flags: "--days <days>", description: "How many days back counts as active (default 30)" }) days?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ): Promise<ParityReport> {
    const report = buildParityReport(await defaultParityDeps(), parseDays(days));
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else for (const line of parityLines(report)) console.log(line);
    return report;
  }
}

declareCommandReturns(AuthorityCommands, { status: authorityStatusViewSchema, parity: authorityParityReportSchema });

function parseDays(value: string | undefined): number {
  if (value === undefined) return AUTHORITY_PARITY_DEFAULT_DAYS;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 365) fail(`Invalid --days: ${value}. Expected 1 to 365.`);
  return days;
}

/** The live sources: the daemon's database, the permission source's turn authority and the reader's document. */
async function defaultParityDeps(): Promise<ParityDeps> {
  const [router, permissionSource, reader, contacts, cron, triggers] = await Promise.all([
    import("../../router/router-db.js"),
    import("../../permissions/source/local-default.js"),
    import("../../cloud-auth/authority-reader.js"),
    import("../../contacts.js"),
    import("../../cron/cron-db.js"),
    import("../../triggers/triggers-db.js"),
  ]);
  // In the daemon, the reader holds the document; the operator's terminal runs commands in its own process and reads
  // the copy the daemon keeps, verified now against keys fetched from the Console.
  const held = reader.authorityDocumentReaderStatus()?.document ?? null;
  let source: { document: AuthorityDocument | null; error: string | null } = { document: held, error: null };
  if (!held) {
    try {
      source = { document: await reader.readVerifiedStoredAuthorityDocument(), error: null };
    } catch (error) {
      // no-cause: the report says why it has no document and goes on without one.
      source = { document: null, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return {
    now: Date.now,
    listActiveContactSessions: router.dbListActiveContactSessions,
    sessionChatId: router.dbGetSessionDefaultChatId,
    contactTurnAuthority: (input) => {
      const decision = permissionSource.getLocalPermissionSource().decide({ kind: "person-turn", ...input });
      return { today: [...decision.capabilities], ceiling: [...decision.ceiling] };
    },
    document: () => source,
    contactName: (contactId) => contacts.getContactById(contactId)?.name ?? null,
    listCronJobs: () => cron.dbListCronJobs(),
    listTriggers: () => triggers.dbListTriggers(),
  };
}

const JOB_REASON_TEXT: Record<ParityJob["reason"], string> = {
  linked_owner: "owner linked",
  operator: "the operator's",
  owner_not_linked: "owner not linked",
  no_owner: "no owner",
  owner_not_a_person: "owner is not a person",
};

export function parityLines(report: ParityReport): string[] {
  const { summary } = report;
  const document = report.document
    ? `document version ${report.document.version} (epoch ${report.document.epoch}), ${report.document.people} people linked in it`
    : `no valid authority document (${report.documentError ?? "unknown"}): nobody counts as linked`;
  const lines = [
    `Authority parity, last ${report.days} days: ${document}`,
    `  ${summary.people} people on ${summary.rows} agent and chat pairs; ${summary.linkedPeople} linked`,
    `  pairs that would gain power: ${summary.rowsWithGains}; pairs that would lose power: ${summary.rowsWithLosses}`,
    ...(summary.rowsWithGains > 0
      ? ["  each gain stays out of the cut until Luís accepts it in writing, row by row; nobody else can accept it"]
      : []),
    `  jobs that stop running after the cut: ${summary.jobsStopping}`,
  ];
  if (report.sessionsWithoutChat > 0) {
    lines.push(`  sessions with no chat, not compared: ${report.sessionsWithoutChat}`);
  }
  for (const row of report.rows) {
    const who = row.contactName ? `${row.contactName} (${row.contactId})` : row.contactId;
    const link = row.linked ? `linked: ${row.actions.join(", ") || "no Ravi action"}` : "not linked";
    lines.push(`${who}, agent ${row.agentId}, chat ${row.chatId}: ${link}`);
    if (row.gains.length > 0) lines.push(`  GAINS: ${row.gains.join(", ")}`);
    if (row.losses.length > 0) {
      const shown = row.losses.slice(0, 6).join(", ");
      lines.push(`  loses ${row.losses.length}: ${shown}${row.losses.length > 6 ? ", ..." : ""}`);
    }
  }
  const stopping = report.jobs.filter((job) => job.enabled && !job.runsAfterCut);
  if (stopping.length > 0) {
    lines.push("Jobs that stop running after the cut:");
    for (const job of stopping) {
      lines.push(
        `  ${job.kind} ${job.name} (${job.id}): ${JOB_REASON_TEXT[job.reason]}${job.owner ? `, ${job.owner}` : ""}`,
      );
    }
  }
  return lines;
}

export function authorityStatusLines(view: AuthorityStatusView, now: number): string[] {
  const lines = [`Authority document: ${STATE_TEXT[view.state]}`];
  const record = view.record;
  if (!record) return lines;
  lines.push(`  installation: ${record.installationId ?? "-"}`);
  const document = record.document;
  if (document && view.expiresInSeconds !== null && view.expiresInSeconds > 0) {
    lines.push(
      `  version ${document.version} (epoch ${document.epoch}), key ${document.kid}; expires in ${duration(view.expiresInSeconds)} (${new Date(document.expiresAt * 1000).toISOString()})`,
      `  people ${document.people}, agents ${document.agents}, surfaces ${document.surfaces}`,
    );
  } else if (record.held) {
    lines.push(`  last version held: ${record.held.version} (epoch ${record.held.epoch}), expired`);
  }
  lines.push(
    `  last read: ${ago(record.lastAttemptAt, now)}; last good read: ${ago(record.lastSuccessAt, now)}; failures in a row: ${record.consecutiveFailures}`,
  );
  if (record.lastError) {
    const reason = record.lastError.reason ? ` (${record.lastError.reason})` : "";
    lines.push(`  last error: ${record.lastError.code}${reason}: ${record.lastError.message}`);
  }
  return lines;
}

function ago(at: number | null, now: number): string {
  return at === null ? "never" : `${duration(Math.max(0, Math.round((now - at) / 1000)))} ago`;
}

function duration(seconds: number): string {
  if (seconds < 90) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}
