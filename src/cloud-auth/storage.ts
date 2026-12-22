import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { logger } from "../utils/logger.js";
import { getRaviStateDir } from "../utils/paths.js";
import { CloudAuthError } from "./errors.js";
import { rememberCloudIdentity } from "./last-identity.js";
import { clearCloudLoginLostOf, clearCloudLoginLostOfAccount, readCloudLoginLost } from "./login-lost.js";
import { repairUnreadableUncertainRefresh } from "./refresh-uncertain.js";
import { setStoreExclusion } from "./store-exclusion.js";
import {
  CLOUD_AUTH_BACKEND_ENV,
  getCloudUserCredentialsPath,
  selectCloudAuthBackend,
  HELPER_REGISTRATION_FILE,
  HelperRegistrationUnavailableError,
  helperRegistrationEnded,
  withBackendHelperLock,
  writeUserOnlyFile,
  type CloudAuthBackendDeps,
  type CloudAuthSecretBackend,
} from "./secret-backends.js";
import type { CloudAuthBackendName, CloudAuthStorePointer, CloudCredentials, SafeCloudAuthSession } from "./types.js";
import { LEGACY_CLOUD_AUTH_USER_ID } from "./types.js";

const log = logger.child("cloud-auth:storage");

/** A file copy of a secret-store login dated this far ahead of the clock is not one a write of this machine made. */
const FILE_COPY_FUTURE_SKEW_MS = 10 * 60_000;

const STORE_DIR_MODE = 0o700;
const LEGACY_CREDENTIALS_FILE = "credentials.json";
const ACTIVE_POINTER_FILE = "active.json";
const USERS_DIR = "users";

export function getCloudAuthDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "cloud-auth");
}

export function getCloudAuthUsersDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getCloudAuthDir(env), USERS_DIR);
}

/** Legacy single-slot path. Kept for migration only. */
export function getCloudCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getCloudAuthDir(env), LEGACY_CREDENTIALS_FILE);
}

export function getActiveCloudAuthPointerPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getCloudAuthDir(env), ACTIVE_POINTER_FILE);
}

export function getActiveCloudCredentialsPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const userId = readActiveCloudAuthUserId(env);
  if (!userId) return null;
  return getCloudUserCredentialsPath(getCloudAuthUsersDir(env), userId);
}

export function readActiveCloudAuthUserId(env: NodeJS.ProcessEnv = process.env): string | null {
  migrateLegacyCloudAuthStore(env);
  return readPointer(env)?.activeUserId ?? null;
}

export function listCloudAuthUserIds(env: NodeJS.ProcessEnv = process.env): string[] {
  migrateLegacyCloudAuthStore(env);
  const usersDir = getCloudAuthUsersDir(env);
  if (!existsSync(usersDir)) return [];
  return readdirSync(usersDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
}

export function readCloudCredentials(env: NodeJS.ProcessEnv = process.env): CloudCredentials | null {
  migrateLegacyCloudAuthStore(env);
  const userId = readPointer(env)?.activeUserId;
  if (!userId) return null;
  return readCloudCredentialsForUser(userId, env);
}

export function readCloudCredentialsForUser(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
): CloudCredentials | null {
  migrateLegacyCloudAuthStore(env);
  const backend = resolveBackend(env);
  const id = sanitizeUserId(userId);
  const path = getCloudUserCredentialsPath(getCloudAuthUsersDir(env), id);
  const preferred = backend.read(id);
  if (backend.name === "file") return preferred == null ? null : parseStoredCredentials(preferred, path);
  // A keychain or libsecret that could not take a write left that login in the file store (the portable fallback): the
  // newer of the two is the saved login, so a renewed login is never hidden behind an older item the secret store kept.
  let fallback: string | null = null;
  try {
    fallback = resolveBackend(env, "file").read(id);
  } catch (error) {
    // A concurrent secret-store write removes the file copy between the existence check and the read: absent, not a failure.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  const first = preferred == null ? null : parseStoredCredentials(preferred, path);
  let second: CloudCredentials | null = null;
  if (fallback != null) {
    try {
      second = parseStoredCredentials(fallback, path);
    } catch (error) {
      // The mode check of the file copy can race the same removal: a vanished copy is absent, a bad one still fails.
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
  // A copy in the file store stamped in the future is not something a write of this machine made: it is ignored (and said).
  if (second && Date.parse(second.updatedAt) > Date.now() + FILE_COPY_FUTURE_SKEW_MS) {
    log.warn(`The file copy of a ${backend.name} login is dated in the future and was ignored`);
    second = null;
  }
  if (!first || !second) return first ?? second;
  return Date.parse(second.updatedAt) > Date.parse(first.updatedAt) ? second : first;
}

export interface WriteCloudCredentialsOptions {
  /**
   * Called right before the active login would become these credentials, with the login that is active NOW (read after
   * the credentials were written, not before). Returning false stores the login without making it active: a restored
   * login that was approved for a loss never takes the place of another account that became the saved one meanwhile.
   */
  activateIf?: (active: CloudCredentials | null) => boolean;
  /**
   * Runs under the store lock, before anything is stored: throwing refuses the write. The restored-login approval uses
   * it to check, inside the exclusion, that the loss it was approved for is still the recorded one.
   */
  validate?: () => void;
  /** Test seam: runs after the activation was decided (and before the pointer moves), still inside the store lock. */
  afterActivationDecision?: () => void;
  /** Test seam: runs right after the credentials were written and before the activation is looked at, inside the lock. */
  afterCredentialWrite?: () => void;
}

const STORE_WRITE_LOCK = "store-write.lock";
const STORE_WRITE_LOCK_OWNER = "owner";
const STORE_WRITE_LOCK_WAIT_MS = 10_000;
/** A lock directory with no owner file (one a previous version left) is taken over once it is clearly orphaned. */
const STORE_WRITE_LOCK_ORPHAN_MS = 2_000;
/** Broken-lock and staging directories this old are removed: nobody still holds an observation of them. */
const STORE_LOCK_LEFTOVER_MS = 60 * 60_000;
/** Two readings of one process start (a recorded one and the system's) closer than this are the same process. */
const PROCESS_START_TOLERANCE_MS = 10_000;
/** Test knob: how long to wait for the lock, in ms. */
export const STORE_WRITE_LOCK_WAIT_ENV = "RAVI_CLOUD_AUTH_LOCK_WAIT_MS";

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

interface StoreLockOwner {
  pid: number;
  nonce: string;
  at: number;
  /** When the holder's process started (ms): tells a holder from another process that got its pid later. */
  startedAt?: number;
}

/** When this process started, taken once (the owner file carries it). */
const OWN_STARTED_AT = Math.round(Date.now() - process.uptime() * 1000);

function readLockOwner(lockDir: string): StoreLockOwner | null {
  const read = readLockOwnerState(lockDir);
  return read.state === "ok" ? read.owner : null;
}

/** The owner file as it is: readable, absent (or never complete), or unreadable for a reason that says nothing about the holder. */
function readLockOwnerState(
  lockDir: string,
): { state: "ok"; owner: StoreLockOwner } | { state: "absent" } | { state: "unreadable" } {
  let text: string;
  try {
    text = readFileSync(join(lockDir, STORE_WRITE_LOCK_OWNER), "utf8");
  } catch (error) {
    // Only a file that is not there says nobody wrote it; EACCES, EIO and the like say nothing about the holder.
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { state: "absent" } : { state: "unreadable" };
  }
  try {
    const parsed = JSON.parse(text) as Partial<StoreLockOwner>;
    if (
      Number.isInteger(parsed.pid) &&
      (parsed.pid as number) > 0 &&
      typeof parsed.nonce === "string" &&
      typeof parsed.at === "number"
    ) {
      return {
        state: "ok",
        owner: {
          pid: parsed.pid as number,
          nonce: parsed.nonce,
          at: parsed.at,
          ...(typeof parsed.startedAt === "number" ? { startedAt: parsed.startedAt } : {}),
        },
      };
    }
  } catch {
    // no-cause: a file that is not an owner record is no holder (a half-written or corrupt one): treated as absent below.
  }
  return { state: "absent" };
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and is somebody else's. ESRCH: it is gone.
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** When the process with this pid started, as the system tells it; null when it cannot be told here. */
function processStartedAt(pid: number): number | null {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command name sits between parentheses and may hold spaces: the fields count from the last ")".
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ticks = Number(fields[19]);
      const bootSeconds = Number(/^btime (\d+)/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      return Number.isFinite(ticks) && Number.isFinite(bootSeconds) ? bootSeconds * 1000 + (ticks / 100) * 1000 : null;
    }
    // The elapsed time, not the start date: a date comes back in the local time of `ps`, the elapsed time has no zone.
    const result = spawnSync("ps", ["-o", "etime=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2_000,
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
    });
    if (result.status !== 0) return null;
    const match = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(result.stdout);
    if (!match) return null;
    const [, days, hours, minutes, seconds] = match;
    const elapsedSeconds =
      Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60 + Number(seconds);
    return Date.now() - elapsedSeconds * 1000;
  } catch {
    // no-cause: the system could not tell; the caller then treats the holder as alive (never replaced on a guess).
    return null;
  }
}

/**
 * Whether the holder of a lock is still the process that took it. A holder that is alive is NEVER replaced because of
 * its age (a suspended process still owns what it is in the middle of); one that is gone, or whose pid now belongs to a
 * process that started at another time, is not a holder any more.
 */
function holderIsAlive(owner: StoreLockOwner): boolean {
  if (!processIsAlive(owner.pid)) return false;
  if (owner.startedAt === undefined) return true;
  const actual = processStartedAt(owner.pid);
  if (actual === null) return true;
  return Math.abs(actual - owner.startedAt) <= PROCESS_START_TOLERANCE_MS;
}

/** Whether a lock that is in the way may be broken, and what the observer saw (so only that lock is broken). */
function breakableStoreLock(lockDir: string): { breakable: boolean; nonce: string | null; at: number } {
  const read = readLockOwnerState(lockDir);
  // An owner file that cannot be read (EACCES, EIO) is inconclusive: a live holder may be behind it, so it is waited for.
  if (read.state === "unreadable") return { breakable: false, nonce: null, at: 0 };
  if (read.state === "ok") return { breakable: !holderIsAlive(read.owner), nonce: read.owner.nonce, at: read.owner.at };
  let age = 0;
  try {
    age = Date.now() - statSync(lockDir).mtimeMs;
  } catch {
    // no-cause: the lock went away while it was looked at; nothing is in the way any more.
    return { breakable: false, nonce: null, at: 0 };
  }
  return { breakable: age > STORE_WRITE_LOCK_ORPHAN_MS, nonce: null, at: 0 };
}

/**
 * Break the lock of a holder that is gone. The lock is moved to a name made from THAT holder's nonce and the moved
 * directory stays there (it is swept an hour later): a second process that observed the same dead holder finds the name
 * taken, so exactly one of them breaks it, and neither can move the lock of a successor aside by mistake.
 */
function breakStoreLock(lockDir: string, observedNonce: string | null): boolean {
  try {
    renameSync(lockDir, `${lockDir}.dead.${observedNonce ?? randomUUID()}`);
    return true;
  } catch {
    // no-cause: somebody else broke or released it first (or it cannot be moved): the caller looks again, within its deadline.
    return false;
  }
}

/**
 * Waits out the secret-store helpers that a dead holder's lock left running (a write waiting on a prompt would store its
 * payload later, over a login written since), for every lock that was broken. Nobody is signalled: the kernel is asked
 * whether any process still has the helper's registration pipe open, and the lock goes to the caller only when none does
 * (a proof). If one does, or the question has no clear answer, the lock is given back (false) and the writer waits, then
 * fails with the retryable error; the helper's late answer then lands on the login its holder meant to store, with nothing
 * newer written over it.
 */
function settleBrokenHolders(authDir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(authDir).filter((name) => name.startsWith(`${STORE_WRITE_LOCK}.dead.`));
  } catch {
    // no-cause: no state directory to look in: nothing was broken.
    return true;
  }
  for (const name of names) {
    const registration = join(authDir, name, HELPER_REGISTRATION_FILE);
    if (helperRegistrationEnded(registration) !== true) return false;
    rmSync(registration, { force: true });
  }
  return true;
}

/** Tests only: one breaker's attempt to break the lock it observed (by the nonce it saw). */
export function breakStoreWriteLockForTests(observedNonce: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return breakStoreLock(join(getCloudAuthDir(env), STORE_WRITE_LOCK), observedNonce);
}

/** Test hook: lets the once-a-minute sweep of leftovers run again in the same process. */
export function resetStoreLockSweepForTests(): void {
  lastLeftoverSweepAt = 0;
}

/**
 * Removes broken-lock and staging directories nobody can still be looking at. A broken lock whose secret-store helper
 * registration still has a writer is NOT removed, however old: it is the only thing that tells the next writer a helper is
 * still waiting on its prompt. Best effort, at most once a minute.
 */
let lastLeftoverSweepAt = 0;
/** A staging directory whose writer is still alive (paused, not gone) is not clutter. */
function stagingOwnerAlive(path: string): boolean {
  try {
    const owner = JSON.parse(readFileSync(join(path, STORE_WRITE_LOCK_OWNER), "utf8")) as { pid?: unknown };
    if (typeof owner.pid !== "number") return false;
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists; anything else (unreadable owner, no such process) is not a live writer.
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}
function sweepStoreLockLeftovers(authDir: string): void {
  const now = Date.now();
  if (now - lastLeftoverSweepAt < 60_000) return;
  lastLeftoverSweepAt = now;
  try {
    for (const name of readdirSync(authDir)) {
      const dead = name.startsWith(`${STORE_WRITE_LOCK}.dead.`);
      if (!dead && !name.startsWith(`${STORE_WRITE_LOCK}.new.`)) continue;
      const path = join(authDir, name);
      if (now - statSync(path).mtimeMs <= STORE_LOCK_LEFTOVER_MS) continue;
      if (!dead && stagingOwnerAlive(path)) continue;
      if (dead && helperRegistrationEnded(join(path, HELPER_REGISTRATION_FILE)) !== true) continue;
      rmSync(path, { recursive: true, force: true });
    }
  } catch {
    // no-cause: leftovers are only clutter; the next sweep tries again.
  }
}

/**
 * The lock every write and every removal of a saved login takes: the decision of which login is active and the move of
 * the pointer happen under it, so two processes cannot decide on the same pointer and then both move it. It is a
 * directory made whole with its owner (pid, the process start and a nonce of its own) and put in place by one rename. A
 * holder that is alive keeps it for as long as it lives, however long it is suspended: it is never replaced because of
 * its age. A holder that died (or whose pid now belongs to another process) loses it at once, and a holder only ever
 * removes its own lock. Returns null when it could not be taken in time.
 */
export interface StoreWriteLock {
  /** The nonce of the holder, null for a lock that serializes nothing (the state directory is unusable). */
  nonce: string | null;
  release: () => void;
  /** Whether this holder still owns the lock (it may have been broken as stale while the holder was suspended). */
  stillMine: () => boolean;
}

export function acquireStoreWriteLock(env: NodeJS.ProcessEnv): StoreWriteLock | null {
  try {
    ensureStoreDirs(env);
  } catch {
    // no-cause: without a usable state directory there is nothing to serialize against; the write below reports its own
    // failure, and this pass-through lock owns everything it can.
    return { nonce: null, release: () => {}, stillMine: () => true };
  }
  const authDir = getCloudAuthDir(env);
  const lockDir = join(authDir, STORE_WRITE_LOCK);
  sweepStoreLockLeftovers(authDir);
  const waitMs = Number(env[STORE_WRITE_LOCK_WAIT_ENV]) || STORE_WRITE_LOCK_WAIT_MS;
  const deadline = Date.now() + waitMs;
  let inTheWay: { breakable: boolean; nonce: string | null; at: number } = { breakable: false, nonce: null, at: 0 };
  let lookedAt = 0;
  for (;;) {
    // The lock is made WITH its owner and put in place by one rename: a lock with no owner never exists, so a holder
    // paused between "created" and "owner written" cannot end up writing its nonce into somebody else's lock. A rename
    // onto a directory that already has an owner fails; that is "somebody holds it".
    const nonce = randomUUID();
    const staging = `${lockDir}.new.${nonce}`;
    try {
      mkdirSync(staging, { mode: STORE_DIR_MODE });
      writeFileSync(
        join(staging, STORE_WRITE_LOCK_OWNER),
        JSON.stringify({
          pid: process.pid,
          nonce,
          at: Date.now(),
          startedAt: OWN_STARTED_AT,
        } satisfies StoreLockOwner),
      );
    } catch {
      // no-cause: the lock cannot even be prepared here (the directory is unusable): nothing to serialize against; the
      // write below reports its own failure.
      rmSync(staging, { recursive: true, force: true });
      return { nonce: null, release: () => {}, stillMine: () => true };
    }
    try {
      renameSync(staging, lockDir);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      const code = (error as NodeJS.ErrnoException)?.code;
      // The staging directory was swept while this writer was paused: nothing was placed, so acquisition starts over
      // (never a lock this writer does not hold).
      if (code === "ENOENT" && existsSync(authDir)) {
        if (Date.now() >= deadline) return null;
        continue;
      }
      if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM" && code !== "EBUSY") {
        // Not "somebody holds it": the directory cannot be used here, so there is nothing to serialize against.
        return { nonce: null, release: () => {}, stillMine: () => true };
      }
      // Whether the holder is alive is asked at most every 250 ms (on macOS that is a `ps`): a wait of 10 s is not 600 of them.
      if (!lookedAt || Date.now() - lookedAt >= 250) {
        inTheWay = breakableStoreLock(lockDir);
        lookedAt = Date.now();
      }
      // A lock that is in the way and cannot be broken (or whose break did not go through) is waited for until the
      // deadline: a failing break never turns the loop into a spin.
      if (inTheWay.breakable && breakStoreLock(lockDir, inTheWay.nonce)) continue;
      if (Date.now() >= deadline) return null;
      sleepSync(15);
      continue;
    }
    const lock: StoreWriteLock = {
      nonce,
      release: () => {
        // Only the owner removes it: a lock broken as stale and taken by somebody else is not ours any more. It goes away
        // by ONE rename (then it is deleted under its new name): taken apart in place, the lock would show as an empty
        // directory for a moment, and another taker's rename would replace it while this one was still deleting.
        if (readLockOwner(lockDir)?.nonce !== nonce) return;
        const released = `${lockDir}.dead.${nonce}`;
        try {
          renameSync(lockDir, released);
        } catch {
          // no-cause: somebody else already moved it (broken as dead): there is nothing of ours left to remove.
          return;
        }
        rmSync(released, { recursive: true, force: true });
      },
      stillMine: () => readLockOwner(lockDir)?.nonce === nonce,
    };
    // A holder that died may have left a secret-store helper behind: it is ended, and confirmed gone, while this lock is
    // held and before it goes to the caller (nobody writes a newer login for a helper's late answer to land on). If that
    // cannot be proven the lock is given back and the wait goes on to the deadline.
    if (!settleBrokenHolders(authDir)) {
      lock.release();
      if (Date.now() >= deadline) return null;
      sleepSync(50);
      continue;
    }
    return lock;
  }
}

/** The error of a change of the saved logins that could not take the lock: nothing was changed. */
function storeBusyError(env: NodeJS.ProcessEnv, what: string): CloudAuthError {
  const holder = readLockOwner(join(getCloudAuthDir(env), STORE_WRITE_LOCK));
  return new CloudAuthError(
    "SERVER_UNAVAILABLE",
    `The saved logins of this machine are being changed by another process${holder ? ` (pid ${holder.pid})` : ""}; ${what} Try again.`,
    { retryable: true },
  );
}

export function writeCloudCredentials(
  credentials: CloudCredentials,
  env: NodeJS.ProcessEnv = process.env,
  options: WriteCloudCredentialsOptions = {},
): void {
  const lock = acquireStoreWriteLock(env);
  // Every write of a saved login (a login, a renewal, an approval) needs the exclusion: without it nothing is stored, the
  // loss record stays and the caller is told to try again (never a restored login that is not there, never a pointer
  // moved by a writer another process is racing).
  if (!lock) throw storeBusyError(env, "the login was not stored.");
  try {
    options.validate?.();
    writeCloudCredentialsLocked(credentials, env, options, lock);
  } finally {
    lock.release();
  }
}

function writeCloudCredentialsLocked(
  credentials: CloudCredentials,
  env: NodeJS.ProcessEnv,
  options: WriteCloudCredentialsOptions,
  lock: StoreWriteLock,
): void {
  migrateLegacyCloudAuthStore(env, true);
  const userId = resolveWriteUserId(credentials);
  const backend = resolveBackend(env);
  const previousActive = readPointer(env)?.activeUserId ?? null;

  ensureStoreDirs(env);
  assertStillOwner(lock);
  const helperLock = lock.nonce ? { lockDir: join(getCloudAuthDir(env), STORE_WRITE_LOCK), nonce: lock.nonce } : null;
  try {
    withBackendHelperLock(helperLock, () => backend.write(userId, `${JSON.stringify(credentials, null, 2)}\n`));
  } catch (error) {
    // The helper could not even be registered (no named pipe here): that is not the secret store refusing, so the login is not
    // quietly written in clear to the file store; the error says what to fix.
    if (error instanceof HelperRegistrationUnavailableError) throw error;
    if (backend.name !== "file") {
      log.warn(`The ${backend.name} secret store refused the write; the login was stored in the file store instead`);
      // The fallback is a write too: a holder that lost its lock while the secret store was asked writes nothing here.
      assertStillOwner(lock);
      const fileBackend = resolveBackend({ ...env, [CLOUD_AUTH_BACKEND_ENV]: "file" }, "file");
      fileBackend.write(userId, `${JSON.stringify(credentials, null, 2)}\n`);
      if (shouldActivate(options, env, lock)) writePointer({ version: 1, activeUserId: userId, backend: "file" }, env);
      maybeDeletePromotedLegacy(userId, previousActive, env);
      removeLegacyCredentialsFile(env);
      clearCloudLoginLostOfAccount(credentials.user, env);
      repairUnreadableUncertainRefresh(env, otherLoginTokens(userId, env));
      rememberIdentitySafely(credentials, env);
      return;
    }
    throw error;
  }

  // The secret store took it: the copy a refused write left in the file store is older and does not stay behind.
  if (backend.name !== "file") {
    rmSync(getCloudUserCredentialsPath(getCloudAuthUsersDir(env), userId), { force: true });
  }
  options.afterCredentialWrite?.();
  if (shouldActivate(options, env, lock))
    writePointer({ version: 1, activeUserId: userId, backend: backend.name }, env);
  maybeDeletePromotedLegacy(userId, previousActive, env);
  removeLegacyCredentialsFile(env);
  // A working login of this account is stored again: the loss the owner was warned about for THIS account is over. The loss
  // of another account (one a refusal removed while this one stayed saved) is not.
  clearCloudLoginLostOfAccount(credentials.user, env);
  repairUnreadableUncertainRefresh(env, otherLoginTokens(userId, env));
  rememberIdentitySafely(credentials, env);
}

function assertStillOwner(lock: StoreWriteLock): void {
  if (!lock.stillMine()) {
    throw new CloudAuthError(
      "SERVER_UNAVAILABLE",
      "The saved logins of this machine were taken over by another process while this one was written; nothing more was written. Try again.",
      { retryable: true },
    );
  }
}

/** The refresh tokens of every other saved login, when they can all be listed (the file store); undefined when not. */
function otherLoginTokens(writtenUserId: string, env: NodeJS.ProcessEnv): string[] | undefined {
  if (!cloudAuthBackendEnumeratesLogins(env)) return undefined;
  const tokens: string[] = [];
  try {
    for (const id of listCloudAuthUserIds(env)) {
      if (id === writtenUserId) continue;
      const saved = readCloudCredentialsForUser(id, env);
      if (saved) tokens.push(saved.refreshToken);
    }
  } catch {
    // no-cause: a login that cannot be read cannot be listed either: the caller falls back to dropping the unreadable file.
    return undefined;
  }
  return tokens;
}

/** Whether this machine's saved logins can all be listed (the file backend keeps one file per account; keychains do not). */
export function cloudAuthBackendEnumeratesLogins(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return resolveBackend(env).name === "file";
  } catch {
    // no-cause: a backend that cannot be resolved cannot be enumerated either.
    return false;
  }
}

function shouldActivate(options: WriteCloudCredentialsOptions, env: NodeJS.ProcessEnv, lock: StoreWriteLock): boolean {
  // The pointer only moves while this holder still owns the lock: one suspended past its lock's break never commits late.
  assertStillOwner(lock);
  if (!options.activateIf) return true;
  let active: CloudCredentials | null = null;
  try {
    active = readCloudCredentials(env);
  } catch {
    // no-cause: an unreadable active login is no active login here; the caller's rule decides with null.
  }
  const activate = options.activateIf(active);
  if (activate) options.afterActivationDecision?.();
  // Once more right before the pointer moves: a holder suspended past the break of its lock never commits late.
  assertStillOwner(lock);
  return activate;
}

function rememberIdentitySafely(credentials: CloudCredentials, env: NodeJS.ProcessEnv): void {
  try {
    rememberCloudIdentity(credentials, env);
  } catch {
    // no-cause: the identity record only helps a later chat re-login; the login itself is already stored.
  }
}

/**
 * A login removed on purpose (a logout, a refusal that deleted it) ends the loss recorded for its account: the loss the
 * owner would be sent to approve is for an account that left. A refusal records its loss AFTER deleting, so it is kept.
 */
function clearLossOfDeletedUser(userId: string, env: NodeJS.ProcessEnv): void {
  try {
    const lost = readCloudLoginLost(env);
    if (lost?.userId && sanitizeUserId(lost.userId) === sanitizeUserId(userId)) clearCloudLoginLostOf(lost.userId, env);
  } catch {
    // no-cause: the record is a notice only; a failed cleanup leaves the sweep's own staleness check to end it.
  }
}

/**
 * Runs a removal of saved logins under the store lock. A removal that cannot take it is not made (a retryable error, the
 * logins untouched): a logout or a change of account never crosses a writer that is in the middle of its work.
 */
function underStoreLock<T>(env: NodeJS.ProcessEnv, what: string, run: (lock: StoreWriteLock) => T): T {
  const lock = acquireStoreWriteLock(env);
  if (!lock) throw storeBusyError(env, what);
  try {
    return run(lock);
  } finally {
    lock.release();
  }
}

export function deleteCloudCredentials(env: NodeJS.ProcessEnv = process.env): void {
  underStoreLock(env, "nothing was removed.", (lock) => deleteCloudCredentialsLocked(env, lock));
}

function deleteCloudCredentialsLocked(env: NodeJS.ProcessEnv, lock?: StoreWriteLock): void {
  migrateLegacyCloudAuthStore(env, true);
  if (lock) assertStillOwner(lock);
  const pointer = readPointer(env);
  const activeUserId = pointer?.activeUserId;
  if (activeUserId) {
    removeFromEveryStore(sanitizeUserId(activeUserId), env);
    clearLossOfDeletedUser(activeUserId, env);
  }
  rmSync(getCloudCredentialsPath(env), { force: true });

  const remaining = listCloudAuthUserIds(env).filter((userId) => userId !== activeUserId);
  if (remaining[0]) {
    writePointer(
      {
        version: 1,
        activeUserId: remaining[0],
        backend: pointer?.backend ?? "file",
      },
      env,
    );
    return;
  }
  rmSync(getActiveCloudAuthPointerPath(env), { force: true });
}

/**
 * Removes the active login only if it still holds this refresh token (the login a refusal was about), decided inside the
 * store lock. A login saved meanwhile (another account, a new login of the same one) is never the one removed. Returns
 * whether something was removed; without the lock nothing is, and the refused login is tried again by the next renewal.
 */
export function deleteCloudCredentialsIfHolding(
  refreshToken: string,
  env: NodeJS.ProcessEnv = process.env,
): "removed" | "replaced" | "busy" {
  const lock = acquireStoreWriteLock(env);
  // Busy is not "replaced": the refused login is still the saved one and nothing was decided about it.
  if (!lock) return "busy";
  try {
    migrateLegacyCloudAuthStore(env, true);
    let active: CloudCredentials | null = null;
    try {
      active = readCloudCredentials(env);
    } catch {
      // no-cause: an unreadable active login cannot be shown to hold the refused token, so nothing is removed.
      return "replaced";
    }
    if (!active || active.refreshToken !== refreshToken) return "replaced";
    deleteCloudCredentialsLocked(env, lock);
    return "removed";
  } finally {
    lock.release();
  }
}

export function deleteCloudCredentialsForUser(userId: string, env: NodeJS.ProcessEnv = process.env): void {
  underStoreLock(env, "nothing was removed.", (lock) => deleteCloudCredentialsForUserLocked(userId, env, lock));
}

function deleteCloudCredentialsForUserLocked(userId: string, env: NodeJS.ProcessEnv, lock?: StoreWriteLock): void {
  migrateLegacyCloudAuthStore(env, true);
  if (lock) assertStillOwner(lock);
  const sanitized = sanitizeUserId(userId);
  removeFromEveryStore(sanitized, env);
  clearLossOfDeletedUser(userId, env);
  const pointer = readPointer(env);
  if (pointer?.activeUserId === sanitized) {
    const remaining = listCloudAuthUserIds(env);
    if (remaining[0]) {
      writePointer({ version: 1, activeUserId: remaining[0], backend: pointer.backend }, env);
    } else {
      rmSync(getActiveCloudAuthPointerPath(env), { force: true });
    }
  }
}

export function toSafeCloudAuthSession(credentials: CloudCredentials): SafeCloudAuthSession {
  return {
    consoleUrl: credentials.consoleUrl,
    user: credentials.user ?? null,
    organization: credentials.organization ?? null,
    installation: {
      id: credentials.installationId,
    },
    scopes: credentials.scopes,
    accessTokenExpiresAt: credentials.accessTokenExpiresAt,
    refreshTokenExpiresAt: credentials.refreshTokenExpiresAt ?? null,
  };
}

/**
 * Merge `/api/cli/me` into stored credentials. The Console's
 * `localInstallation.id` replaces a locally generated installation id, so
 * calls pinned to the CLI session's installation name the one Console knows.
 */
export function persistMeIntoCredentials(
  credentials: CloudCredentials,
  me: {
    user?: CloudCredentials["user"];
    organization?: CloudCredentials["organization"];
    org?: CloudCredentials["organization"];
    localInstallation?: { id?: string | null } | null;
  },
): CloudCredentials {
  const installationId = me.localInstallation?.id?.trim();
  return {
    ...credentials,
    ...(installationId ? { installationId } : {}),
    user: me.user ?? credentials.user ?? null,
    organization: me.organization ?? me.org ?? credentials.organization ?? null,
    updatedAt: new Date().toISOString(),
  };
}

export function shouldPersistHydratedIdentity(previous: CloudCredentials, next: CloudCredentials): boolean {
  const previousUserId = previous.user?.id?.trim() || "";
  const nextUserId = next.user?.id?.trim() || "";
  const previousOrgId = previous.organization?.id?.trim() || "";
  const nextOrgId = next.organization?.id?.trim() || "";
  const installationChanged = Boolean(next.installationId && next.installationId !== previous.installationId);
  return Boolean(
    (nextUserId && nextUserId !== previousUserId) || (nextOrgId && nextOrgId !== previousOrgId) || installationChanged,
  );
}

export function migrateLegacyCloudAuthStore(env: NodeJS.ProcessEnv = process.env, lockHeld = false): void {
  const legacyPath = getCloudCredentialsPath(env);
  if (!existsSync(legacyPath)) return;
  if (!lockHeld) {
    // The migration moves the pointer and removes the legacy file: it runs under the store lock like every other change.
    // If another process holds it, the legacy login is migrated by the next call (a read does not wait for it).
    const lock = acquireStoreWriteLock(env);
    if (!lock) return;
    try {
      migrateLegacyCloudAuthStore(env, true);
    } finally {
      lock.release();
    }
    return;
  }

  let credentials: CloudCredentials;
  try {
    assertUserOnlyFileMode(legacyPath);
    credentials = normalizeStoredCredentials(JSON.parse(readFileSync(legacyPath, "utf8")));
  } catch (error) {
    throw error instanceof CloudAuthError
      ? error
      : new CloudAuthError(
          "CREDENTIALS_INVALID",
          "Stored Ravi Cloud credentials are invalid. Run `ravi logout` and login again.",
          { cause: error },
        );
  }

  const userId = resolveWriteUserId(credentials);
  const usersDir = getCloudAuthUsersDir(env);
  ensureStoreDirs(env);
  const fileBackend = resolveBackend({ ...env, [CLOUD_AUTH_BACKEND_ENV]: "file" }, "file");
  fileBackend.write(userId, `${JSON.stringify(credentials, null, 2)}\n`);
  if (!readPointer(env)?.activeUserId) {
    writePointer({ version: 1, activeUserId: userId, backend: "file" }, env);
  }
  rmSync(legacyPath, { force: true });
  chmodSync(usersDir, STORE_DIR_MODE);
}

function resolveWriteUserId(credentials: CloudCredentials): string {
  const userId = credentials.user?.id?.trim();
  return userId ? sanitizeUserId(userId) : LEGACY_CLOUD_AUTH_USER_ID;
}

function maybeDeletePromotedLegacy(userId: string, previousActive: string | null, env: NodeJS.ProcessEnv): void {
  if (userId === LEGACY_CLOUD_AUTH_USER_ID) return;
  if (previousActive === LEGACY_CLOUD_AUTH_USER_ID) {
    resolveBackend(env).delete(LEGACY_CLOUD_AUTH_USER_ID);
  }
}

function removeLegacyCredentialsFile(env: NodeJS.ProcessEnv): void {
  rmSync(getCloudCredentialsPath(env), { force: true });
}

/** A login lives in the secret store, or in the file store when that one could not take it: a removal clears both. */
function removeFromEveryStore(userId: string, env: NodeJS.ProcessEnv): void {
  const backend = resolveBackend(env);
  backend.delete(userId);
  // A secret store that refused to remove the login (a cancelled prompt) leaves it there: the logout is not done, nothing
  // else is removed (the file copy and the pointer stay), and the caller is told to try again. Never a half logout that a
  // later read could bring back.
  if (backend.name !== "file" && backend.read(userId) != null) {
    throw new CloudAuthError(
      "SERVER_UNAVAILABLE",
      "The secret store did not remove the saved login (its prompt may have been cancelled); nothing was removed. Try again.",
      { retryable: true },
    );
  }
  if (backend.name !== "file") resolveBackend(env, "file").delete(userId);
}

function resolveBackend(env: NodeJS.ProcessEnv, forceName?: CloudAuthBackendName): CloudAuthSecretBackend {
  const deps: CloudAuthBackendDeps = {
    env: forceName ? { ...env, [CLOUD_AUTH_BACKEND_ENV]: forceName } : env,
    usersDir: getCloudAuthUsersDir(env),
    platform: process.platform,
  };
  return selectCloudAuthBackend(deps);
}

function ensureStoreDirs(env: NodeJS.ProcessEnv): void {
  const dir = getCloudAuthDir(env);
  const usersDir = getCloudAuthUsersDir(env);
  mkdirSync(dir, { recursive: true, mode: STORE_DIR_MODE });
  chmodSync(dir, STORE_DIR_MODE);
  mkdirSync(usersDir, { recursive: true, mode: STORE_DIR_MODE });
  chmodSync(usersDir, STORE_DIR_MODE);
}

function readPointer(env: NodeJS.ProcessEnv): CloudAuthStorePointer | null {
  const path = getActiveCloudAuthPointerPath(env);
  if (!existsSync(path)) return null;
  assertUserOnlyFileMode(path);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const input = parsed as Record<string, unknown>;
    const activeUserId = typeof input.activeUserId === "string" ? input.activeUserId.trim() : "";
    if (!activeUserId) return null;
    const backend = input.backend === "libsecret" || input.backend === "keychain" ? input.backend : "file";
    return { version: 1, activeUserId, backend };
  } catch {
    return null;
  }
}

function writePointer(pointer: CloudAuthStorePointer, env: NodeJS.ProcessEnv): void {
  ensureStoreDirs(env);
  writeUserOnlyFile(getActiveCloudAuthPointerPath(env), `${JSON.stringify(pointer, null, 2)}\n`);
}

function parseStoredCredentials(raw: string, pathForMode: string): CloudCredentials {
  if (existsSync(pathForMode)) {
    assertUserOnlyFileMode(pathForMode);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new CloudAuthError(
      "CREDENTIALS_INVALID",
      "Stored Ravi Cloud credentials are invalid. Run `ravi logout` and login again.",
      { cause: error },
    );
  }
  return normalizeStoredCredentials(parsed);
}

function normalizeStoredCredentials(value: unknown): CloudCredentials {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CloudAuthError(
      "CREDENTIALS_INVALID",
      "Stored Ravi Cloud credentials are invalid. Run `ravi logout` and login again.",
    );
  }

  const input = value as Record<string, unknown>;
  const accessToken = asString(input.accessToken);
  const refreshToken = asString(input.refreshToken);
  const consoleUrl = asString(input.consoleUrl);
  const installationId = asString(input.installationId);

  if (!accessToken || !refreshToken || !consoleUrl || !installationId) {
    throw new CloudAuthError(
      "CREDENTIALS_INVALID",
      "Stored Ravi Cloud credentials are incomplete. Run `ravi logout` and login again.",
    );
  }

  return {
    version: 1,
    consoleUrl,
    installationId,
    accessToken,
    refreshToken,
    accessTokenExpiresAt: asString(input.accessTokenExpiresAt),
    refreshTokenExpiresAt: asString(input.refreshTokenExpiresAt),
    scopes: Array.isArray(input.scopes)
      ? input.scopes.filter((scope): scope is string => typeof scope === "string")
      : [],
    user: objectOrNull(input.user),
    organization: objectOrNull(input.organization),
    createdAt: asString(input.createdAt) ?? new Date().toISOString(),
    updatedAt: asString(input.updatedAt) ?? new Date().toISOString(),
  };
}

export function sanitizeUserId(userId: string): string {
  const trimmed = userId.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new CloudAuthError("CREDENTIALS_INVALID", "Console user id is not a valid local store key.");
  }
  if (!/^[A-Za-z0-9._:@-]+$/.test(trimmed)) {
    throw new CloudAuthError("CREDENTIALS_INVALID", "Console user id is not a valid local store key.");
  }
  return trimmed;
}

function assertUserOnlyFileMode(path: string): void {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) {
    throw new CloudAuthError(
      "CREDENTIALS_INVALID",
      `Stored Ravi Cloud credentials file has mode 0${mode.toString(8).padStart(3, "0")}; expected 0600.`,
    );
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function objectOrNull<T extends Record<string, unknown>>(value: unknown): T | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as T;
}

// The files kept next to the saved logins (the uncertain-renewal marks, the lost-login notice) read, decide and write under
// the same lock the writers of the saved logins take.
setStoreExclusion((env, run) => {
  const lock = acquireStoreWriteLock(env);
  try {
    run();
  } finally {
    lock?.release();
  }
});
