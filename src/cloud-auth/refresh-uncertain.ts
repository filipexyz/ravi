import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";

/**
 * A login renewal that stopped waiting may have rotated the refresh token at the Console (it rotates it on every use).
 * Sending the same refresh token again right away, from the next queue or the next command of the same pass, is the
 * repeat the Console punishes; one later is the next scheduled attempt. This file keeps the fact across processes: which
 * refresh token the last unfinished renewal used (only a hash of it) and when.
 */
export const CLOUD_REFRESH_UNCERTAIN_COOLDOWN_MS = 45_000;

export function uncertainRefreshPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "cloud-auth", "refresh-uncertain.json");
}

function tokenHash(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("hex").slice(0, 32);
}

/** Remember that a renewal with this refresh token did not finish at `now`. Best effort: a failed write is no fact. */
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

/** How long ago a renewal with this refresh token did not finish, or `null` when none is on record for it. */
export function uncertainRefreshAgeMs(
  refreshToken: string,
  now: number,
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  try {
    const record = JSON.parse(readFileSync(uncertainRefreshPath(env), "utf8")) as { tokenHash?: unknown; at?: unknown };
    if (record.tokenHash !== tokenHash(refreshToken) || typeof record.at !== "number") return null;
    return Math.max(0, now - record.at);
  } catch {
    // no-cause: no readable record means no renewal is on hold.
    return null;
  }
}

/** The renewal finished (the login was replaced or refused): nothing is on hold any more. */
export function clearUncertainRefresh(env: NodeJS.ProcessEnv = process.env): void {
  try {
    rmSync(uncertainRefreshPath(env), { force: true });
  } catch {
    // no-cause: a record that cannot be removed ages out by itself (the cooldown is short).
  }
}
