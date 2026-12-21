import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";

/**
 * A login renewal that stopped waiting may have rotated the refresh token at the Console (it rotates it on every use),
 * and this client cannot find out: it only has the old token. What the Console does with the old token after a
 * rotation (ravi-console `src/server/cli/auth.ts`, refresh reuse): within 2 minutes it answers 409 `AUTH_PENDING` and
 * leaves the login alone; after 2 minutes it revokes the login (401 `AUTH_EXPIRED`). No wait is safe, so there is no
 * wait: once a renewal with a refresh token did not finish, that refresh token is NOT sent again, by this process or
 * any other on this machine, until the saved login is a different one (`ravi login`, or a login another process
 * saved). Work that needed the login (sync and trace batches) stays queued and goes out after it.
 *
 * This file keeps that fact across processes: a hash of the refresh token (never the token) and when it happened. The
 * time is for the diagnostic only; it never decides anything.
 */
export function uncertainRefreshPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "cloud-auth", "refresh-uncertain.json");
}

function tokenHash(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("hex").slice(0, 32);
}

/** Remember that a renewal with this refresh token did not finish. Best effort: a failed write is no fact. */
export function recordUncertainRefresh(refreshToken: string, now: number, env: NodeJS.ProcessEnv = process.env): void {
  const path = uncertainRefreshPath(env);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ tokenHash: tokenHash(refreshToken), at: now }), { mode: 0o600 });
    renameSync(temp, path);
  } catch {
    // no-cause: the record only holds back a repeat; without it the renewal behaves as it did before the record existed.
  }
}

/** Whether a renewal with this refresh token did not finish and is therefore not sent again. */
export function isRefreshUncertain(refreshToken: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const record = JSON.parse(readFileSync(uncertainRefreshPath(env), "utf8")) as { tokenHash?: unknown };
    return record.tokenHash === tokenHash(refreshToken);
  } catch {
    // no-cause: no readable record means no renewal is on hold.
    return false;
  }
}

/** The renewal finished (the login was replaced or refused): nothing is on hold any more. */
export function clearUncertainRefresh(env: NodeJS.ProcessEnv = process.env): void {
  try {
    rmSync(uncertainRefreshPath(env), { force: true });
  } catch {
    // no-cause: a record that cannot be removed only matches a refresh token that is no longer the saved one.
  }
}
