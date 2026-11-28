/**
 * Authority Commands - the Console's authority document as this machine's daemon holds it (spec cloud/authority).
 */

import "reflect-metadata";
import { Command, CommandAccess, Group, Option } from "../decorators.js";
import { declareCommandReturns } from "./operational-return-schemas.js";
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
}

declareCommandReturns(AuthorityCommands, { status: authorityStatusViewSchema });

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
