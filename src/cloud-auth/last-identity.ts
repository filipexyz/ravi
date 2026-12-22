import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { writeUserOnlyFile } from "./secret-backends.js";
import type { CloudCredentials } from "./types.js";

/**
 * The last Console account this machine was logged in as, kept apart from
 * the credentials. A login lost before its identity was read (no user id or
 * email in the stored login) still names this account, so the owner can
 * restore it from a chat link instead of a terminal. No token is kept here.
 */
export interface CloudLastIdentity {
  consoleUrl: string;
  userId: string | null;
  userEmail: string | null;
  organizationName: string | null;
}

export function cloudLastIdentityPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "cloud-auth", "last-identity.json");
}

/** Keep the identity of a login that names one; a login without identity keeps the previous record. */
export function rememberCloudIdentity(credentials: CloudCredentials, env: NodeJS.ProcessEnv = process.env): void {
  const userId = credentials.user?.id?.trim() || null;
  const userEmail = credentials.user?.email?.trim() || null;
  if (!userId && !userEmail) return;
  const record: CloudLastIdentity = {
    consoleUrl: credentials.consoleUrl,
    userId,
    userEmail,
    organizationName: credentials.organization?.name ?? null,
  };
  writeUserOnlyFile(cloudLastIdentityPath(env), `${JSON.stringify(record, null, 2)}\n`);
}

export function readCloudLastIdentity(env: NodeJS.ProcessEnv = process.env): CloudLastIdentity | null {
  const path = cloudLastIdentityPath(env);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CloudLastIdentity> | null;
    if (!parsed || typeof parsed.consoleUrl !== "string") return null;
    const userId = typeof parsed.userId === "string" ? parsed.userId : null;
    const userEmail = typeof parsed.userEmail === "string" ? parsed.userEmail : null;
    if (!userId && !userEmail) return null;
    return {
      consoleUrl: parsed.consoleUrl,
      userId,
      userEmail,
      organizationName: typeof parsed.organizationName === "string" ? parsed.organizationName : null,
    };
  } catch {
    // no-cause: an unreadable record is no record; the loss then names no account and gets no link.
    return null;
  }
}
