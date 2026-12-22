import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { underStoreExclusion } from "./store-exclusion.js";

/**
 * A login renewal that stopped waiting may have rotated the refresh token at the Console (it rotates it on every use),
 * and this client cannot find out: it only has the old token. What the Console does with the old token after a
 * rotation (ravi-console `src/server/cli/auth.ts`, refresh reuse): within 2 minutes it answers 409 `AUTH_PENDING` and
 * leaves the login alone; after 2 minutes it revokes the login (401 `AUTH_EXPIRED`). No wait is safe, so there is no
 * wait: once a renewal with a refresh token did not finish, that refresh token is NOT sent again, by this process or
 * any other on this machine, until the saved login is a different one (a new login, or a login another process saved).
 * Work that needed the login (sync and trace batches) stays queued and goes out after it.
 *
 * One entry per credential: this machine keeps several logins (accounts), and a renewal that did not finish for one of
 * them must not be forgotten when another is renewed, logged in or logged out. An entry is a hash of the refresh token
 * (never the token) and when it happened (for the diagnostic only: no clock decides anything). Only the entry of a
 * renewal that finished is removed.
 *
 * Failures are told apart from "nothing remembered": a store that exists and cannot be read holds every renewal (fail
 * closed) until a new login repairs it; a write that fails still holds in this process (memory) and is reported to the
 * caller (it is logged), and only another process can send that token (the limit of a best-effort file).
 */
/** Not a policy: a guard against a runaway file. An entry of a credential that is still saved is never dropped for it. */
const MAX_ENTRIES = 4096;

interface Entry {
  tokenHash: string;
  at: number;
}

type Store = { state: "absent" } | { state: "unreadable" } | { state: "ok"; entries: Entry[] };

/** Entries this process wrote or learned of, so a failed write does not let this same process send the token again. */
const remembered = new Set<string>();

export function uncertainRefreshPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "cloud-auth", "refresh-uncertain.json");
}

function tokenHash(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("hex").slice(0, 32);
}

/** The memory is per store: the same token under another state directory is another fact. */
function memoryKey(hash: string, env: NodeJS.ProcessEnv): string {
  return `${uncertainRefreshPath(env)}|${hash}`;
}

function readStore(env: NodeJS.ProcessEnv): Store {
  let text: string;
  try {
    text = readFileSync(uncertainRefreshPath(env), "utf8");
  } catch (error) {
    // no-cause: the cause decides the state here: no file is "nothing remembered", any other failure is "unreadable".
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { state: "absent" } : { state: "unreadable" };
  }
  try {
    const parsed = JSON.parse(text) as { version?: unknown; entries?: unknown };
    if (parsed?.version !== 2 || !Array.isArray(parsed.entries)) return { state: "unreadable" };
    const entries: Entry[] = [];
    for (const item of parsed.entries as Array<Record<string, unknown>>) {
      if (typeof item?.tokenHash !== "string" || typeof item?.at !== "number") return { state: "unreadable" };
      entries.push({ tokenHash: item.tokenHash, at: item.at });
    }
    return { state: "ok", entries };
  } catch {
    // no-cause: an unparsable store is "unreadable" (fail closed), not "nothing remembered".
    return { state: "unreadable" };
  }
}

function writeStore(entries: Entry[], env: NodeJS.ProcessEnv): boolean {
  const path = uncertainRefreshPath(env);
  try {
    if (entries.length === 0) {
      rmSync(path, { force: true });
      return true;
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 2, entries }), { mode: 0o600 });
    renameSync(temp, path);
    return true;
  } catch {
    // no-cause: the caller is told the write failed; this process keeps the fact in memory.
    return false;
  }
}

/**
 * Remember that a renewal with this refresh token did not finish. Returns whether it reached the file: false still
 * holds in this process, and another process cannot know.
 */
export function recordUncertainRefresh(
  refreshToken: string,
  now: number,
  env: NodeJS.ProcessEnv = process.env,
  liveRefreshTokens?: readonly string[],
): boolean {
  const hash = tokenHash(refreshToken);
  remembered.add(memoryKey(hash, env));
  // The read, the pruning and the write are one step under the store lock, the one a repair of an unreadable file runs under.
  // Without the lock the mark is still written (a mark that does not reach the disk is a token another process sends again,
  // and the Console revokes the login), but ADDITIVELY: no pruning, so no mark another writer is protecting is dropped.
  return underStoreExclusion(
    env,
    () => recordUncertainRefreshUnlocked(hash, now, env, liveRefreshTokens),
    () => recordUncertainRefreshUnlocked(hash, now, env, undefined),
  );
}

function recordUncertainRefreshUnlocked(
  hash: string,
  now: number,
  env: NodeJS.ProcessEnv,
  liveRefreshTokens?: readonly string[],
): boolean {
  const store = readStore(env);
  // An unreadable file already holds every renewal (fail closed, on disk): it is not replaced by a file that names only this
  // one, which would release the marks of the other saved logins. Repair (a new login) is what rewrites it.
  if (store.state === "unreadable" && existsSync(uncertainRefreshPath(env))) return true;
  let kept = store.state === "ok" ? store.entries.filter((entry) => entry.tokenHash !== hash) : [];
  if (liveRefreshTokens) {
    // The entries of refresh tokens no saved login holds any more (replaced by a renewal, or removed with a logout) can
    // never be sent again by anyone: they go. The entries of every saved login stay, whatever their age.
    const live = new Set(liveRefreshTokens.map(tokenHash));
    kept = kept.filter((entry) => live.has(entry.tokenHash));
  }
  const next = [...kept, { tokenHash: hash, at: now }];
  // With the list of saved logins no entry of one is ever dropped (they are bounded by the saved logins themselves).
  // Without it nothing says which entries are still of a saved login, so none is dropped either: at the guard against a
  // runaway file the new entry is held in this process only, and the caller says so (it is not written over a live one).
  if (!liveRefreshTokens && next.length > MAX_ENTRIES) return false;
  return writeStore(next, env);
}

/**
 * Whether a renewal that may not finish can still be remembered on disk. With the list of the saved logins nothing is ever
 * refused (the marks are bounded by the saved logins); without it, a file at its cap takes no new mark, so the renewal must
 * not be sent at all: a mark held only in this process is a token another process sends again.
 */
export function canRememberUncertainRefresh(
  env: NodeJS.ProcessEnv = process.env,
  liveRefreshTokens?: readonly string[],
): boolean {
  if (liveRefreshTokens) return true;
  const store = readStore(env);
  // An unreadable file already holds every renewal; a missing or short one has room.
  return store.state !== "ok" || store.entries.length < MAX_ENTRIES;
}

/** Whether a renewal with this refresh token did not finish and is therefore not sent again. */
export function isRefreshUncertain(refreshToken: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const hash = tokenHash(refreshToken);
  if (remembered.has(memoryKey(hash, env))) return true;
  const store = readStore(env);
  if (store.state === "unreadable") return true;
  return store.state === "ok" && store.entries.some((entry) => entry.tokenHash === hash);
}

/** The renewal with this refresh token finished: only its entry is removed. */
export function clearUncertainRefresh(refreshToken: string, env: NodeJS.ProcessEnv = process.env): void {
  const hash = tokenHash(refreshToken);
  remembered.delete(memoryKey(hash, env));
  // No file, nothing to remove, and no wait for the store lock. Without the lock the mark stays on disk (held a little
  // longer, never released early).
  if (!existsSync(uncertainRefreshPath(env))) return;
  underStoreExclusion(
    env,
    () => clearUncertainRefreshUnlocked(hash, env),
    () => {},
  );
}

function clearUncertainRefreshUnlocked(hash: string, env: NodeJS.ProcessEnv): void {
  const store = readStore(env);
  if (store.state !== "ok" || !store.entries.some((entry) => entry.tokenHash === hash)) return;
  writeStore(
    store.entries.filter((entry) => entry.tokenHash !== hash),
    env,
  );
}

/**
 * A new login repairs a store that cannot be read (it would hold every renewal for good). The marks of the OTHER saved
 * logins are not forgotten with it: when they can be listed (`otherLoginTokens`) they are written into the repaired file, so
 * saving one account never releases another's held renewal (that login needs a new login of its own). When they cannot be
 * listed (a keychain or libsecret) the unreadable file is dropped as before, and that is the declared limit.
 */
export function repairUnreadableUncertainRefresh(
  env: NodeJS.ProcessEnv = process.env,
  otherLoginTokens?: readonly string[] | null,
): void {
  if (readStore(env).state !== "unreadable") return;
  // `null`: the other logins could not be read just now (a failure, not an empty list): the unreadable file stays, holding every
  // renewal, and the next saved login repairs it.
  if (otherLoginTokens === null) return;
  if (otherLoginTokens) {
    const now = Date.now();
    // When the marks cannot be preserved the unreadable file stays: it holds every renewal (fail closed); the next login retries.
    writeStore(
      otherLoginTokens.map((token) => ({ tokenHash: tokenHash(token), at: now })),
      env,
    );
    return;
  }
  try {
    rmSync(uncertainRefreshPath(env), { force: true });
  } catch {
    // no-cause: a store that cannot even be removed keeps holding; the next new login tries again.
  }
}

/**
 * A renewal the Console already rotated whose result could not be stored (the store lock did not come in time). Kept
 * only in this process's memory, never on disk and never in the uncertain file (which holds hashes), keyed by the token
 * the Console rotated away. At most a few: a process that renews has one login to store.
 */
const MAX_UNSTORED_RENEWALS = 8;
const unstoredRenewals = new Map<string, unknown>();

/** Per state directory: the same token string under another state directory is another login. */
function unstoredKey(rotatedAwayToken: string, env: NodeJS.ProcessEnv): string {
  return `${uncertainRefreshPath(env)}\u0000${tokenHash(rotatedAwayToken)}`;
}

/** Keeps the renewed login that could not be stored, so a later try in this process stores it instead of renewing again. */
export function rememberUnstoredRenewal<T>(
  rotatedAwayToken: string,
  renewed: T,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const key = unstoredKey(rotatedAwayToken, env);
  unstoredRenewals.delete(key);
  unstoredRenewals.set(key, renewed);
  while (unstoredRenewals.size > MAX_UNSTORED_RENEWALS) {
    const oldest = unstoredRenewals.keys().next().value;
    if (oldest === undefined) break;
    unstoredRenewals.delete(oldest);
  }
}

/** The renewed login kept for this rotated-away token, if this process holds one. */
export function unstoredRenewalOf<T>(rotatedAwayToken: string, env: NodeJS.ProcessEnv = process.env): T | undefined {
  return unstoredRenewals.get(unstoredKey(rotatedAwayToken, env)) as T | undefined;
}

/** Drops the kept renewal: it was stored, or the saved login is not the one it renews any more. */
export function forgetUnstoredRenewal(rotatedAwayToken: string, env: NodeJS.ProcessEnv = process.env): void {
  unstoredRenewals.delete(unstoredKey(rotatedAwayToken, env));
}

/** Tests only: a new process (nothing in memory) over the same file. */
export function forgetProcessMemoryForTests(): void {
  remembered.clear();
  unstoredRenewals.clear();
}

/** Tests only: forget everything this process and the file remember. */
export function resetUncertainRefreshForTests(env: NodeJS.ProcessEnv = process.env): void {
  remembered.clear();
  unstoredRenewals.clear();
  rmSync(uncertainRefreshPath(env), { force: true });
}
