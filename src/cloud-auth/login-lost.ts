import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { writeUserOnlyFile } from "./secret-backends.js";
import { underStoreExclusion } from "./store-exclusion.js";

/**
 * A record that the Console login of this machine was lost: a refresh was
 * refused for good (the session was revoked or expired), or a renewal did not
 * finish and is not sent again (it may have rotated the login), so every Console
 * command fails until the operator logs in again. The daemon reads it to warn
 * the owner once; a new login (any successful write of credentials) removes it.
 * No token is ever written here.
 */
export interface CloudLoginLost {
  version: 1;
  /** Stable id of this loss; the owner is warned once per id. */
  id: string;
  /** When the refusal happened (ISO). */
  at: string;
  /**
   * The Console code of the refusal (AUTH_EXPIRED, INSTALLATION_REVOKED, ...), or the local code of a renewal that did
   * not finish (CONSOLE_REQUEST_TIMEOUT, CONSOLE_REQUEST_CANCELLED): made on this machine, never from a response.
   */
  code: string;
  /** Why it happened, in a sentence, with no secret. */
  reason: string;
  consoleUrl: string | null;
  /** The Console user whose login was lost; a re-login is accepted only for this user. */
  userId: string | null;
  userEmail: string | null;
  organizationName: string | null;
}

export function cloudLoginLostPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "cloud-auth", "login-lost.json");
}

/**
 * Record the loss once. While a loss is recorded (until a new login removes
 * it), later refusals are the same loss: several processes that still held
 * the login in memory each get refused in turn, and each one must not become
 * a new notice to the owner.
 */
export function recordCloudLoginLost(
  input: Omit<CloudLoginLost, "version" | "id" | "at" | "userId"> & { at?: string; userId?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): CloudLoginLost {
  return recordCloudLoginLostIf(input, undefined, env) as CloudLoginLost;
}

/**
 * Records the loss only while `stillLost` holds, decided under the same lock as the write (null: nothing recorded). A login
 * that was saved again while the caller waited for the store is the good one, and no notice is made for the old token.
 */
export function recordCloudLoginLostIf(
  input: Omit<CloudLoginLost, "version" | "id" | "at" | "userId"> & { at?: string; userId?: string | null },
  stillLost: (() => boolean) | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CloudLoginLost | null {
  // The read of the current record and the write of the new one are one step under the store lock (the same one the
  // writers of the saved logins and the sweep's cleanup use): a record cannot be replaced between another's check and removal.
  // Recording only adds, so without the lock it still runs (best effort).
  const run = () => (stillLost && !stillLost() ? null : recordCloudLoginLostUnlocked(input, env));
  return underStoreExclusion(env, run, run);
}

function recordCloudLoginLostUnlocked(
  input: Omit<CloudLoginLost, "version" | "id" | "at" | "userId"> & { at?: string; userId?: string | null },
  env: NodeJS.ProcessEnv,
): CloudLoginLost {
  const existing = readCloudLoginLost(env);
  // The same account keeps its one loss (one notice). Another account's record is a different episode: the record is for
  // the login that matters now, so it is replaced and the old one cannot send the owner to approve the account that left.
  if (existing && sameLostEpisode(existing, input)) return existing;
  const at = input.at ?? new Date().toISOString();
  const record: CloudLoginLost = {
    version: 1,
    // The account is part of the episode: two accounts lost in the same instant are two episodes.
    id: `${at}:${input.code}:${input.userId ?? input.userEmail ?? ""}`,
    at,
    code: input.code,
    reason: input.reason,
    consoleUrl: input.consoleUrl,
    userId: input.userId ?? null,
    userEmail: input.userEmail,
    organizationName: input.organizationName,
  };
  writeUserOnlyFile(cloudLoginLostPath(env), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

/**
 * Recording: a record that names an account is never replaced by a loss that names nothing (that account's loss stands,
 * and its approval link keeps working); a record that names nothing stays for another loss that names nothing (the first
 * loss stands) but is replaced by a loss that names an account (only that loss can be given an approval link). A loss that
 * names ANOTHER account is a new episode and replaces the record.
 */
function sameLostEpisode(
  existing: CloudLoginLost,
  input: { userId?: string | null; userEmail: string | null },
): boolean {
  if (existing.userId && input.userId) return existing.userId === input.userId;
  if (existing.userEmail && input.userEmail) return existing.userEmail.toLowerCase() === input.userEmail.toLowerCase();
  const existingNamesNobody = !existing.userId && !existing.userEmail;
  const inputNamesNobody = !input.userId && !input.userEmail;
  // A record that names nobody gives way to a loss that names an account; a loss that names nobody never replaces a record.
  if (inputNamesNobody) return true;
  if (existingNamesNobody) return false;
  // Both name an account, by different keys (an id on one side, an email on the other): they are not told apart, so the
  // newer one is taken as the episode of the login that matters now and replaces the record.
  return false;
}

/** Clearing: a login stored for an account removes the record of THAT account; a login that names nothing removes only a record that names nothing. */
function sameLostAccount(
  existing: CloudLoginLost,
  input: { userId?: string | null; userEmail: string | null },
): boolean {
  if (existing.userId && input.userId) return existing.userId === input.userId;
  if (existing.userEmail && input.userEmail) return existing.userEmail.toLowerCase() === input.userEmail.toLowerCase();
  // A record that names no account cannot be told apart from this login: it goes with it. A record that names an account
  // is never cleared by a login that names nothing (that account's loss stands).
  return !existing.userId && !existing.userEmail;
}

export function readCloudLoginLost(env: NodeJS.ProcessEnv = process.env): CloudLoginLost | null {
  const path = cloudLoginLostPath(env);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CloudLoginLost> | null;
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.code !== "string") return null;
    return {
      version: 1,
      id: parsed.id,
      at: typeof parsed.at === "string" ? parsed.at : "",
      code: parsed.code,
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      consoleUrl: typeof parsed.consoleUrl === "string" ? parsed.consoleUrl : null,
      userId: typeof parsed.userId === "string" ? parsed.userId : null,
      userEmail: typeof parsed.userEmail === "string" ? parsed.userEmail : null,
      organizationName: typeof parsed.organizationName === "string" ? parsed.organizationName : null,
    };
  } catch {
    // no-cause: an unreadable record is treated as no record; the next refusal writes a fresh one.
    return null;
  }
}

export function clearCloudLoginLost(env: NodeJS.ProcessEnv = process.env): void {
  rmSync(cloudLoginLostPath(env), { force: true });
}

/** Remove the record when it names this account (the account left: its loss is over). Another account's record stays. */
export function clearCloudLoginLostOf(userId: string, env: NodeJS.ProcessEnv = process.env): void {
  const existing = readCloudLoginLost(env);
  if (existing?.userId && existing.userId === userId) clearCloudLoginLost(env);
}

/** Remove the record when it is about this account (a login of this account was stored again); another account's stays. */
export function clearCloudLoginLostOfAccount(
  account: { id?: string | null; email?: string | null } | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const existing = readCloudLoginLost(env);
  if (!existing) return;
  if (sameLostAccount(existing, { userId: account?.id ?? null, userEmail: account?.email ?? null })) {
    clearCloudLoginLost(env);
  }
}

/** Remove the record only if it is still this episode: a newer loss that replaced it meanwhile is not touched. */
export function clearCloudLoginLostIf(id: string, env: NodeJS.ProcessEnv = process.env): void {
  // Compare and remove as one step under the store lock: a newer loss written between the two is never removed.
  // Without the lock nothing is removed: a notice that stays is told once more at worst, a newer one removed is lost.
  underStoreExclusion(
    env,
    () => {
      if (readCloudLoginLost(env)?.id === id) clearCloudLoginLost(env);
    },
    () => {},
  );
}
