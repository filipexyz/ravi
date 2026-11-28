// The status of the daemon's authority reader, for `ravi authority status` (spec cloud/authority).
//
// The reader runs in the daemon; the command runs in its own process. After every read the reader writes a small
// status file next to the copy of the document, and the command reads it. The file is informational: nothing decides
// from it, and it holds no part of the document beyond its version, validity and counts.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AuthorityReaderStatus } from "./authority-reader.js";
import { writeUserOnlyFile } from "./secret-backends.js";
import { getCloudAuthDir } from "./storage.js";

const STATUS_FORMAT = 1;
/** A document this close to expiring is reported as `expiring`: the Console re-signs well before, so reads are failing. */
export const AUTHORITY_EXPIRY_WARNING_SECONDS = 20 * 60;
/**
 * The reader writes after every read. Between two writes there are at most the longest backoff (five minutes) and one
 * read of up to four requests of ten seconds each; ten minutes leaves room for both, so a long Console outage reads as
 * `no_document` with its error, and only a reader that stopped reads as `not_reading`.
 */
export const AUTHORITY_STATUS_STALE_MS = 10 * 60_000;
/** A file written further ahead of this clock than this is not trusted to be current either. */
const STATUS_CLOCK_SKEW_MS = 5 * 60_000;

const failureSchema = z.object({ code: z.string(), reason: z.string().optional(), message: z.string() });

export const authorityStatusRecordSchema = z.object({
  v: z.literal(STATUS_FORMAT),
  writtenAt: z.number(),
  installationId: z.string().nullable(),
  document: z
    .object({
      version: z.number(),
      epoch: z.number(),
      issuedAt: z.number(),
      expiresAt: z.number(),
      kid: z.string(),
      organizationId: z.string(),
      people: z.number(),
      agents: z.number(),
      surfaces: z.number(),
    })
    .nullable(),
  held: z.object({ version: z.number(), epoch: z.number(), expiresAt: z.number() }).nullable(),
  lastAttemptAt: z.number().nullable(),
  lastSuccessAt: z.number().nullable(),
  consecutiveFailures: z.number(),
  lastError: failureSchema.nullable(),
});

export type AuthorityStatusRecord = z.infer<typeof authorityStatusRecordSchema>;

/**
 * - `current`: a valid document, more than 20 minutes from expiring;
 * - `expiring`: a valid document, 20 minutes or less from expiring (reads have been failing);
 * - `no_document`: logged in, but no valid document (never read, refused, or expired);
 * - `no_login`: no `ravi login` on this machine;
 * - `not_reading`: the daemon's reader wrote nothing recently (the daemon is down, or older than the reader).
 */
export const AUTHORITY_STATES = ["current", "expiring", "no_document", "no_login", "not_reading"] as const;
export type AuthorityState = (typeof AUTHORITY_STATES)[number];

export const authorityStatusViewSchema = z.object({
  state: z.enum(AUTHORITY_STATES),
  /** Seconds until the document expires, when there is a valid one. */
  expiresInSeconds: z.number().nullable(),
  record: authorityStatusRecordSchema.nullable(),
});

export type AuthorityStatusView = z.infer<typeof authorityStatusViewSchema>;

export function authorityStatusPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getCloudAuthDir(env), "authority", "status.json");
}

export function authorityStatusRecord(status: AuthorityReaderStatus, now: number): AuthorityStatusRecord {
  const document = status.document;
  return {
    v: STATUS_FORMAT,
    writtenAt: now,
    installationId: status.installationId,
    document: document
      ? {
          version: document.version,
          epoch: document.epoch,
          issuedAt: document.issuedAt,
          expiresAt: document.expiresAt,
          kid: document.kid,
          organizationId: document.organizationId,
          people: document.content.people.length,
          agents: document.content.agents.length,
          surfaces: document.content.surfaces.length,
        }
      : null,
    held: status.held,
    lastAttemptAt: status.lastAttemptAt,
    lastSuccessAt: status.lastSuccessAt,
    consecutiveFailures: status.consecutiveFailures,
    lastError: status.lastError,
  };
}

export function writeAuthorityStatus(env: NodeJS.ProcessEnv, status: AuthorityReaderStatus, now: number): void {
  writeUserOnlyFile(authorityStatusPath(env), `${JSON.stringify(authorityStatusRecord(status, now), null, 2)}\n`);
}

/** The status as of `now`, from the file the daemon's reader wrote. */
export function readAuthorityStatus(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): AuthorityStatusView {
  const path = authorityStatusPath(env);
  let record: AuthorityStatusRecord | null = null;
  if (existsSync(path)) {
    const parsed = authorityStatusRecordSchema.safeParse(parseJson(readFileSync(path, "utf8")));
    record = parsed.success ? parsed.data : null;
  }
  return describeAuthorityStatus(record, now);
}

export function describeAuthorityStatus(record: AuthorityStatusRecord | null, now: number): AuthorityStatusView {
  const view = (state: AuthorityState, expiresInSeconds: number | null = null): AuthorityStatusView => ({
    state,
    expiresInSeconds,
    record,
  });
  // A file from the future (this clock went back, or the file was written elsewhere) would never grow old: not current.
  const age = record ? now - record.writtenAt : Number.POSITIVE_INFINITY;
  if (age > AUTHORITY_STATUS_STALE_MS || age < -STATUS_CLOCK_SKEW_MS) return view("not_reading");
  if (!record) return view("not_reading");
  if (!record.installationId) return view("no_login");
  const expiresInSeconds = record.document ? record.document.expiresAt - Math.floor(now / 1000) : null;
  if (expiresInSeconds === null || expiresInSeconds <= 0) return view("no_document");
  return view(expiresInSeconds <= AUTHORITY_EXPIRY_WARNING_SECONDS ? "expiring" : "current", expiresInSeconds);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // no-cause: a status file that is not JSON reads as no status; the reader rewrites it on its next read.
    return null;
  }
}
