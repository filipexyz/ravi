import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { logger } from "../utils/logger.js";
import { getRaviStateDir } from "../utils/paths.js";
import { CloudAuthError, LocalLoginStoreError, type LocalSelectionFailure } from "./errors.js";
import { rememberCloudIdentity } from "./last-identity.js";
import { clearCloudLoginLostOf, clearCloudLoginLostOfAccount, readCloudLoginLost } from "./login-lost.js";
import { repairUnreadableUncertainRefresh } from "./refresh-uncertain.js";
import { setStoreExclusion } from "./store-exclusion.js";
import { acquireKernelLock, kernelLockAvailable, readLockNote } from "./store-lock.js";
import {
  CLOUD_AUTH_BACKEND_ENV,
  getCloudUserCredentialsPath,
  selectCloudAuthBackend,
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

/**
 * What the writer knows about the active login besides what it could read: the pointer's account (when there is one) and
 * whether reading that login threw. A pointer that points somewhere while the login reads as nothing is NOT "no active
 * login": the selection exists and the login could not be read (an error, a cancelled prompt, a refused lookup).
 */
export interface ActivationContext {
  pointerActiveUserId: string | null;
  readFailed: boolean;
}

/** What a continuation write answers when it stored nothing (the same marker the renewal code calls `RENEWAL_NOT_WRITTEN`). */
export const WRITE_NOT_STORED = "renewal-not-written" as const;

/** The login a write CONTINUES (a renewal of it, the identity a `whoami` learned for it): its refresh tokens and its `loginId`. */
export interface ContinuedLogin {
  refreshTokens: string[];
  loginId?: string;
}

export interface WriteCloudCredentialsOptions {
  /**
   * Set by a write that continues a login that already exists (a renewal, the identity a `whoami` learned). A continuation never
   * replaces ANOTHER login in the slot it writes (the slot is looked at in every store, before anything is stored) and never takes
   * the selection from another login (the selection is only moved while the active login is the continued one, read before the
   * write). When the slot holds another login the continuation is stored in ITS OWN copy (in place) and never touches the other
   * login's; when it has no copy of its own there, or the store that must take it refuses the write while the other login holds
   * the other store's copy, nothing is stored and the write answers `WRITE_NOT_STORED`. Another login is told by
   * its `loginId` when both have one; when only ONE of them has one (no tie of version between them) it is another login; and by
   * the account when neither does.
   */
  continues?: ContinuedLogin;
  /**
   * Called right before the active login would become these credentials, with the login that is active NOW (read after
   * the credentials were written, not before). Returning false stores the login without making it active: a restored
   * login that was approved for a loss never takes the place of another account that became the saved one meanwhile.
   */
  activateIf?: (active: CloudCredentials | null, context: ActivationContext) => boolean;
  /**
   * Runs under the store lock, before anything is stored: throwing refuses the write. The restored-login approval uses
   * it to check, inside the exclusion, that the loss it was approved for is still the recorded one.
   */
  validate?: () => void;
  /**
   * Decided under the store lock BEFORE anything is stored, with the login that is active now: returning false stores nothing and
   * activates nothing (the call returns as if there was nothing to do). A write that only makes sense while the login it learned
   * about is still the active one (the identity a `whoami` learned) uses it: a login another process made the active one
   * meanwhile is never written over, and a selection that cannot be read stores nothing.
   */
  writeIf?: (active: CloudCredentials | null, context: ActivationContext) => boolean;
  /** Test seam: runs after the activation was decided (and before the pointer moves), still inside the store lock. */
  afterActivationDecision?: () => void;
  /** Test seam: runs right after the credentials were written and before the activation is looked at, inside the lock. */
  afterCredentialWrite?: () => void;
  /**
   * The refresh token this write REPLACES: set by a renewal of a login, which knows the token it renewed. When the write takes
   * the active pointer from the legacy login and that login holds this token, the identified login is proven to be the same
   * login (a renewal that rotated the token and learned the account in one step) and the legacy copies are removed.
   */
  replacesRefreshToken?: string;
}

/** The lock file of the saved logins (a kernel `flock`, see `store-lock.ts`). */
const STORE_WRITE_LOCK_FILE = "store.lock";
const STORE_WRITE_LOCK_WAIT_MS = 10_000;
/** How long to wait for the lock, in ms; read from the environment also in production (a process of the same user controls its own environment). */
export const STORE_WRITE_LOCK_WAIT_ENV = "RAVI_CLOUD_AUTH_LOCK_WAIT_MS";

function storeLockPath(env: NodeJS.ProcessEnv): string {
  return join(getCloudAuthDir(env), STORE_WRITE_LOCK_FILE);
}

/**
 * The lock every write and every removal of a saved login takes: the decision of which login is active and the move of
 * the pointer happen under it, so two processes cannot decide on the same pointer and then both move it. It is a kernel
 * lock (`flock`): there is no way to take it from a holder, the kernel frees it when the holder is gone, and a secret-store
 * helper the holder started keeps it (it inherits the descriptor) until the helper itself ends. Returns null when it could
 * not be taken in time.
 */
export interface StoreWriteLock {
  /** The descriptor that holds the kernel lock, null for a lock that serializes nothing (no usable state directory or no `flock` here). */
  fd: number | null;
  release: () => void;
}

export function acquireStoreWriteLock(env: NodeJS.ProcessEnv): StoreWriteLock | null {
  try {
    ensureStoreDirs(env);
  } catch {
    // no-cause: without a usable state directory there is nothing to serialize against; the write below reports its own
    // failure, and this pass-through lock owns everything it can.
    return { fd: null, release: () => {} };
  }
  if (!kernelLockAvailable()) return { fd: null, release: () => {} };
  const waitMs = Number(env[STORE_WRITE_LOCK_WAIT_ENV]) || STORE_WRITE_LOCK_WAIT_MS;
  let lock: ReturnType<typeof acquireKernelLock>;
  try {
    lock = acquireKernelLock(storeLockPath(env), waitMs);
  } catch (error) {
    // The lock file exists in the way of a lock (a directory, no permission) while the credentials directory may be fine:
    // going on without exclusion would let writers and removers cross each other. Nothing is changed; the cause is kept.
    throw new CloudAuthError(
      "SERVER_UNAVAILABLE",
      "The lock file of the saved logins cannot be opened; nothing was changed. Fix or remove the lock file in the Ravi Cloud state directory and try again.",
      { retryable: true, cause: error },
    );
  }
  return lock ? { fd: lock.fd, release: lock.release } : null;
}

/**
 * The lock for the callers that go on without it when they cannot have it (the exclusion of the mark and notice files, the
 * migration of a legacy login, which a read leaves for the next call): a lock file that cannot be opened is a lock not had,
 * never an exception that takes down what the caller was keeping (a renewal the Console already rotated).
 */
function tryAcquireStoreWriteLock(env: NodeJS.ProcessEnv): StoreWriteLock | null {
  try {
    return acquireStoreWriteLock(env);
  } catch {
    // no-cause: the lock file cannot be opened; the caller goes on as it does when the lock does not come in time.
    return null;
  }
}

/**
 * Whether the lock file of the saved logins can be opened here (it is not asked to be held: a lock held by another process
 * is fine). A renewal is sent only when its result can be stored: a rotated login that no lock can protect is a login at the
 * mercy of a restart. A system without `flock` and a state directory not made yet answer yes (nothing to open).
 */
export function storeLockOpens(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!kernelLockAvailable()) return true;
  const path = storeLockPath(env);
  if (!existsSync(dirname(path))) return true;
  try {
    closeSync(openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600));
    return true;
  } catch {
    // no-cause: the lock file cannot be opened; the caller refuses to send a renewal it could not store.
    return false;
  }
}

/** The error of a change of the saved logins that could not take the lock: nothing was changed. */
function storeBusyError(env: NodeJS.ProcessEnv, what: string): CloudAuthError {
  const holder = readLockNote(storeLockPath(env));
  return new CloudAuthError(
    "SERVER_UNAVAILABLE",
    `The saved logins of this machine are being changed by another process${holder ? ` (pid ${holder.pid}, or a helper it started)` : ""}; ${what} Try again.`,
    { retryable: true },
  );
}

// Declared `void` so every stand-in writer (and every dependency typed after this function) keeps its shape; a continuation that
// stored nothing answers `WRITE_NOT_STORED` at run time. Only the renewal code compares the answer to that marker, and the two
// writers that wrap this one (the daemon's reader and the logout's) pass it on: each has a test that goes through the real store.
export function writeCloudCredentials(
  credentials: CloudCredentials,
  env?: NodeJS.ProcessEnv,
  options?: WriteCloudCredentialsOptions,
): void;
export function writeCloudCredentials(
  credentials: CloudCredentials,
  env: NodeJS.ProcessEnv = process.env,
  options: WriteCloudCredentialsOptions = {},
): unknown {
  const lock = acquireStoreWriteLock(env);
  // Every write of a saved login (a login, a renewal, an approval) needs the exclusion: without it nothing is stored, the
  // loss record stays and the caller is told to try again (never a restored login that is not there, never a pointer
  // moved by a writer another process is racing).
  if (!lock) throw storeBusyError(env, "the login was not stored.");
  try {
    // A legacy login file is migrated first, under THIS lock: the check below reads the stores, and a read that finds the
    // file would otherwise ask for the lock this very call holds and wait out its whole time.
    migrateLegacyCloudAuthStore(env, true);
    options.validate?.();
    return writeCloudCredentialsLocked(credentials, env, options, lock);
  } finally {
    lock.release();
  }
}

function writeCloudCredentialsLocked(
  credentials: CloudCredentials,
  env: NodeJS.ProcessEnv,
  options: WriteCloudCredentialsOptions,
  lock: StoreWriteLock,
): typeof WRITE_NOT_STORED | undefined {
  migrateLegacyCloudAuthStore(env, true);
  const userId = resolveWriteUserId(credentials);
  const backend = resolveBackend(env);
  const previousActive = readPointer(env)?.activeUserId ?? null;
  // The legacy login that is the active one now, told by its refresh token before anything is written: a promotion removes the
  // copies of THIS login and nothing else (another login a store holds in the same slot is not its to remove).
  const originalLegacy =
    previousActive === LEGACY_CLOUD_AUTH_USER_ID ? savedLoginOf(LEGACY_CLOUD_AUTH_USER_ID, env) : null;

  if (options.writeIf) {
    const { active, context } = activeLoginContext(env);
    if (!options.writeIf(active, context)) return WRITE_NOT_STORED;
  }
  // A continuation is judged before anything is stored: the slot it writes and the selection are read under the lock as they are.
  let continuesActive = true;
  // Where the continued login lives when ANOTHER login holds a copy of the same slot in the other store (the fallback of a refused
  // write leaves two logins in one slot): the continuation replaces ITS OWN copy in place and never touches the other login's.
  let writeInFileStoreOnly = false;
  let keepFileCopy = false;
  // What is stored: the credentials, except that the renewal of a login that is NOT the effective one never becomes newer than the
  // other login's copy of the slot (a read returns the newest copy of a slot, so a newer date would change which login it finds).
  let stored = credentials;
  // The slot the login is written in: its own, unless it is a continuation of a login that is NOT the active one and lives in the
  // legacy slot (no account known): learning the account must not move it to a slot that nothing lists (a secret store has no
  // list) while another login is selected, so it is renewed where it is.
  let writeSlot = userId;
  const isContinued = (saved: CloudCredentials): boolean => continuesLogin(saved, credentials, options.continues);
  if (options.continues) {
    let copies: LoginCopy[];
    const { active, context } = activeLoginContext(env);
    continuesActive = !context.readFailed && active !== null && isContinued(active);
    try {
      if (!continuesActive && userId !== LEGACY_CLOUD_AUTH_USER_ID) {
        const here = copiesOfSlot(userId, env).some((copy) => isContinued(copy.saved));
        if (!here && copiesOfSlot(LEGACY_CLOUD_AUTH_USER_ID, env).some((copy) => isContinued(copy.saved))) {
          writeSlot = LEGACY_CLOUD_AUTH_USER_ID;
        }
      }
      copies = copiesOfSlot(writeSlot, env);
    } catch {
      // no-cause: a copy of the slot that cannot be read cannot be shown to be the continued login: nothing is stored over it.
      return WRITE_NOT_STORED;
    }
    const foreign = copies.filter((copy) => !isContinued(copy.saved));
    const own = copies.filter((copy) => isContinued(copy.saved));
    // Lowered only when the continued login is NOT the one the slot reads (the newest copy; on a tie, the primary store's, as
    // `readCloudCredentialsForUser` reads it). The login that is selected is not what decides it: the effective login of a slot that
    // is not selected renews with its own date, and stays the one the slot reads.
    if (foreign.length > 0) {
      const newestForeign = Math.max(...foreign.map((copy) => Date.parse(copy.saved.updatedAt)));
      if (Number.isFinite(newestForeign)) {
        if (!isEffectiveCopyContinued(copies, isContinued)) {
          if (Date.parse(credentials.updatedAt) >= newestForeign) {
            stored = { ...credentials, updatedAt: new Date(newestForeign - 1).toISOString() };
          }
        } else if (
          Date.parse(credentials.updatedAt) <= newestForeign &&
          newestForeign <= Date.now() + FILE_COPY_FUTURE_SKEW_MS
        ) {
          // The clock went back since the other login's copy was written: the login the slot reads keeps being the one it reads.
          stored = { ...credentials, updatedAt: new Date(newestForeign + 1).toISOString() };
        }
      }
    }
    if (foreign.length > 0) {
      // Another login is in the slot and the continued login is not: nothing is stored over it.
      if (own.length === 0) return WRITE_NOT_STORED;
      if (foreign.some((copy) => copy.store.name === backend.name)) {
        // The other login holds the primary store's copy: the continued login must live in the file store to be replaced there.
        if (backend.name === "file" || !own.some((copy) => copy.store.name === "file")) return WRITE_NOT_STORED;
        writeInFileStoreOnly = true;
      } else {
        // The other login is the file copy: the primary store takes the renewal and that copy stays.
        keepFileCopy = true;
      }
    }
  }

  ensureStoreDirs(env);
  const finishInFileStore = (): undefined => {
    const fileBackend = resolveBackend({ ...env, [CLOUD_AUTH_BACKEND_ENV]: "file" }, "file");
    fileBackend.write(writeSlot, `${JSON.stringify(stored, null, 2)}\n`);
    const activated = continuesActive && shouldActivate(options, env, lock);
    if (activated) writePointer({ version: 1, activeUserId: userId, backend: "file" }, env);
    // The legacy login is replaced only when the identified one really took its place as the active login.
    if (activated)
      maybeDeletePromotedLegacy(userId, previousActive, originalLegacy, credentials, options.replacesRefreshToken, env);
    removeLegacyCredentialsFile(env);
    clearCloudLoginLostOfAccount(credentials.user, env);
    repairUnreadableUncertainRefresh(env, otherLoginTokens(writeSlot, env));
    rememberIdentitySafely(credentials, env);
    return undefined;
  };
  if (writeInFileStoreOnly) return finishInFileStore();
  try {
    withBackendHelperLock(lock.fd, () => backend.write(writeSlot, `${JSON.stringify(stored, null, 2)}\n`));
  } catch (error) {
    if (backend.name !== "file") {
      // The slot's file copy is ANOTHER login's: the write that the secret store refused does not fall back over it. Nothing is
      // stored, and the renewal is kept to be stored later.
      if (keepFileCopy) return WRITE_NOT_STORED;
      log.warn(`The ${backend.name} secret store refused the write; the login was stored in the file store instead`);
      return finishInFileStore();
    }
    throw error;
  }

  // The secret store took it: the copy a refused write left in the file store is older and does not stay behind (unless it is
  // ANOTHER login's, which a continuation never removes).
  if (backend.name !== "file" && !keepFileCopy) {
    rmSync(getCloudUserCredentialsPath(getCloudAuthUsersDir(env), writeSlot), { force: true });
  }
  options.afterCredentialWrite?.();
  const activated = continuesActive && shouldActivate(options, env, lock);
  if (activated) writePointer({ version: 1, activeUserId: userId, backend: backend.name }, env);
  // The legacy login is replaced only when the identified one really took its place as the active login: a write that did not
  // take the pointer (another account stays active) never deletes the legacy login that is still the saved one of somebody.
  if (activated)
    maybeDeletePromotedLegacy(userId, previousActive, originalLegacy, credentials, options.replacesRefreshToken, env);
  removeLegacyCredentialsFile(env);
  // A working login of this account is stored again: the loss the owner was warned about for THIS account is over. The loss
  // of another account (one a refusal removed while this one stayed saved) is not.
  clearCloudLoginLostOfAccount(credentials.user, env);
  repairUnreadableUncertainRefresh(env, otherLoginTokens(writeSlot, env));
  rememberIdentitySafely(credentials, env);
}

/** The refresh tokens of every other saved login, when they can all be listed (the file store); undefined when not. */
function otherLoginTokens(writtenUserId: string, env: NodeJS.ProcessEnv): string[] | undefined | null {
  if (!cloudAuthBackendEnumeratesLogins(env)) return undefined;
  const tokens: string[] = [];
  try {
    for (const id of listCloudAuthUserIds(env)) {
      if (id === writtenUserId) continue;
      const saved = readCloudCredentialsForUser(id, env);
      if (saved) tokens.push(saved.refreshToken);
    }
  } catch {
    // no-cause: a login that cannot be read right now is not an empty list: the caller keeps the unreadable file (it holds every
    // renewal) instead of dropping the marks of a login it could not see.
    return null;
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

/** The login that is active now and what is known about the selection (a read that failed is told, never taken for "none"). */
function activeLoginContext(env: NodeJS.ProcessEnv): { active: CloudCredentials | null; context: ActivationContext } {
  let active: CloudCredentials | null = null;
  let readFailed = false;
  try {
    active = readCloudCredentials(env);
  } catch {
    // no-cause: the caller's rule decides with null and is told the read failed (an unreadable login is not an absent one).
    readFailed = true;
  }
  let pointerActiveUserId: string | null = null;
  try {
    pointerActiveUserId = readPointerStrict(env)?.activeUserId ?? null;
  } catch {
    // no-cause: a pointer that cannot be read is told as a failed read of the active login.
    readFailed = true;
  }
  return { active, context: { pointerActiveUserId, readFailed } };
}

function shouldActivate(options: WriteCloudCredentialsOptions, env: NodeJS.ProcessEnv, _lock: StoreWriteLock): boolean {
  // The pointer only moves while this holder still owns the lock: one suspended past its lock's break never commits late.
  if (!options.activateIf) return true;
  const { active, context } = activeLoginContext(env);
  const activate = options.activateIf(active, context);
  if (activate) options.afterActivationDecision?.();
  // Once more right before the pointer moves: a holder suspended past the break of its lock never commits late.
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

/** Whether the copy a read of the slot returns (the newest; on a tie the primary store's) is the continued login. */
function isEffectiveCopyContinued(copies: LoginCopy[], isContinued: (saved: CloudCredentials) => boolean): boolean {
  let effective: LoginCopy | null = null;
  for (const copy of copies) {
    if (effective === null) {
      effective = copy;
      continue;
    }
    // The copies are listed primary store first (`copiesOfSlot`), so on a tie the first one, the primary store's, stays.
    if (Date.parse(copy.saved.updatedAt) > Date.parse(effective.saved.updatedAt)) effective = copy;
  }
  return effective !== null && isContinued(effective.saved);
}

/**
 * Whether a saved login is the one a continuation write is about: one of its refresh tokens (or the very token being written), the
 * same `loginId` when both carry one (another `loginId` is another login even under the same account), and the same account only
 * when NEITHER carries one: when only one side carries a `loginId` there is no tie of version and it is another login.
 */
function continuesLogin(saved: CloudCredentials, written: CloudCredentials, spec: ContinuedLogin | undefined): boolean {
  if (saved.refreshToken === written.refreshToken) return true;
  if (spec?.refreshTokens.includes(saved.refreshToken)) return true;
  const ourLoginId = written.loginId ?? spec?.loginId;
  if (saved.loginId && ourLoginId) return saved.loginId === ourLoginId;
  // Only one side names its login: with no tie of version there is no proof that they are the same login.
  if (saved.loginId || ourLoginId) return false;
  const savedId = saved.user?.id?.trim() || null;
  const ourId = written.user?.id?.trim() || null;
  return savedId !== null && ourId !== null && savedId === ourId;
}

function deleteCloudCredentialsLocked(env: NodeJS.ProcessEnv, _lock?: StoreWriteLock): void {
  migrateLegacyCloudAuthStore(env, true);
  const pointer = readPointer(env);
  const activeUserId = pointer?.activeUserId;
  if (activeUserId) {
    removeFromEveryStore(sanitizeUserId(activeUserId), env);
    clearLossOfDeletedUser(activeUserId, env);
  }
  rmSync(getCloudCredentialsPath(env), { force: true });

  // The legacy login (no account) is never selected by a removal (see `deleteCloudCredentialsForUserLocked`).
  const remaining = listCloudAuthUserIds(env).filter(
    (userId) => userId !== activeUserId && userId !== LEGACY_CLOUD_AUTH_USER_ID,
  );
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
 * Removes the saved login that still holds this refresh token (the login a refusal was about), decided inside the
 * store lock. A login saved meanwhile (another account, a new login of the same one) is never the one removed. Returns
 * whether something was removed; without the lock nothing is, and the refused login is tried again by the next renewal.
 */
export function deleteCloudCredentialsIfHolding(
  refreshToken: string,
  env: NodeJS.ProcessEnv = process.env,
): "removed" | "removed-inactive" | "replaced" | "busy" {
  let lock: StoreWriteLock | null;
  try {
    lock = acquireStoreWriteLock(env);
  } catch {
    // no-cause: a lock file that cannot be opened is a lock not had: the refused login is still saved and nothing was decided.
    return "busy";
  }
  // Busy is not "replaced": the refused login is still the saved one and nothing was decided about it.
  if (!lock) return "busy";
  try {
    migrateLegacyCloudAuthStore(env, true);
    // The selection is read ONCE, strictly: a selection that cannot be read now is not "no selection" (nothing is decided on that
    // evidence, and the refused login stays saved), and the account it names is the active one for every answer below.
    let selectedSlot: string | null;
    try {
      selectedSlot = readSelectedCloudAuthUserIdStrict(env);
    } catch {
      // no-cause: a selection that cannot be read leaves the refused login saved to be tried again.
      return "busy";
    }
    let active: CloudCredentials | null = null;
    try {
      active = readCloudCredentials(env);
    } catch {
      // no-cause: an unreadable active login cannot be shown to hold the refused token, so nothing is removed.
      return "replaced";
    }
    if (active && active.refreshToken === refreshToken) {
      // Only the copies that hold the refused token go: another login the slot holds in the other store (the fallback of a refused
      // write) stays saved and, with the refused copy gone, is what the selection reads.
      const slot = selectedSlot;
      const copies = slot ? safeCopiesOfSlot(slot, env) : [];
      const matched = copies.filter((copy) => copy.saved.refreshToken === refreshToken);
      if (slot && matched.length > 0) {
        // Only the stores whose copy was SEEN holding the refused token are touched: a store that did not answer (a lookup the
        // secret store could not make reads as empty) is never taken for holding it, and never emptied for that reason.
        removeLoginCopies(
          slot,
          matched.map((copy) => copy.store),
          env,
        );
        return "removed";
      }
      // The login was READ as holding the refused token, but no store's copy was seen holding it on the second look (a lookup the
      // secret store could not make reads as empty): which store holds it is not proved, so nothing is removed and the refused login
      // stays saved to be tried again. The slot is never emptied on the strength of a read that did not repeat.
      return "busy";
    }
    // Not the active login any more (another account was saved and became active meanwhile): the refused login may still be
    // saved in its own slot, and only that slot is removed (the active account is never touched). Only the READING of a slot
    // is forgiven; a removal the secret store refuses reaches the caller (the login is still saved).
    let ids: string[] = [];
    try {
      ids = listCloudAuthUserIds(env);
    } catch {
      // no-cause: the slots cannot be listed, so none can be shown to hold the refused token and nothing is removed.
    }
    for (const id of ids) {
      let saved: CloudCredentials | null = null;
      try {
        saved = readCloudCredentialsForUser(id, env);
      } catch {
        // no-cause: a login that cannot be read cannot be shown to hold the refused token, so it is not removed.
        continue;
      }
      if (saved && saved.refreshToken === refreshToken) {
        const copies = safeCopiesOfSlot(id, env);
        const matched = copies.filter((copy) => copy.saved.refreshToken === refreshToken);
        if (matched.length > 0) {
          removeLoginCopies(
            id,
            matched.map((copy) => copy.store),
            env,
          );
          // The slot the selection names is the active login whatever the first read of it said (the owner is told of its loss).
          return id === selectedSlot ? "removed" : "removed-inactive";
        }
        // Read as holding the token, not seen so by any store on the second look: not proved, nothing is removed (see above).
        return "busy";
      }
    }
    return "replaced";
  } finally {
    lock.release();
  }
}

/** Every slot a logout looks at: the listed ones and the active one (a secret-store login may not have a slot directory). */
function slotsToLookAt(env: NodeJS.ProcessEnv, account: string): string[] {
  const ids = new Set(listCloudAuthUserIds(env));
  const active = readPointer(env)?.activeUserId;
  if (active) ids.add(active);
  // The slot of the account that logged out is looked at whatever the pointer says now: a secret-store login has no slot
  // directory to list, and the pointer may have moved to another account while the logout request was out.
  ids.add(account);
  return [...ids];
}

/**
 * Whether a saved login is the very login a logout is about: the same account id when both name one, otherwise the same
 * `loginId` (every renewal of a login carries the one it renews; a new `ravi login`, even by the same person on the same
 * machine, mints another), or the same refresh token (it is the same login, byte for byte). Nothing else proves it:
 * not the installation (every login of a machine has the same one) and not `createdAt` (a new login copies the one of the
 * login it is saved next to). A login that names no account id is therefore never taken for another login saved next to it.
 */
export function isSameLoginLineage(saved: CloudCredentials, ours: CloudCredentials): boolean {
  if (saved.refreshToken === ours.refreshToken) return true;
  const savedId = saved.user?.id?.trim() || null;
  const ourId = ours.user?.id?.trim() || null;
  if (savedId && ourId) return savedId === ourId;
  return Boolean(saved.loginId) && saved.loginId === ours.loginId;
}

/** What a logout removes: the login it read, the one a renewal made of it, and any saved login of the same account. */
export interface LoggedOutLogin {
  refreshTokens: string[];
  /** The account of the login, when it names one. */
  userId?: string | null | undefined;
  /** The e-mail of the login: a saved login with the same e-mail and no account id is the same person's. */
  userEmail?: string | null | undefined;
  /** Which login it is (`loginId`): every renewal of it carries the same one, another login saved next to it does not. */
  loginId?: string | undefined;
  /**
   * What was saved when the logout began (see `snapshotSavedLogins`). A login saved before `loginId` existed has no name its
   * renewal could carry, so a saved login with no name that is new or changed since then MAY be that renewal.
   */
  before?: SavedLoginsSnapshot | undefined;
  /**
   * Refresh tokens of saved logins this very command already removed before the removal runs (the refusal of its own renewal
   * removes the login it refused): a slot that held one of them and is empty now was emptied by this command, not by another
   * process, so it is no sign that the login moved.
   */
  removedMeanwhile?: string[] | undefined;
}

/** The refresh token of every login saved in the slots a logout looks at (null: the slot could not be read). */
export interface SavedLoginsSnapshot {
  slots: Record<string, string | null>;
}

/**
 * The login a logout is about and what is saved around it, read in one step under the store lock: a writer that saves a renewal
 * (its slot first, the selection after) holds the lock for both, so the logout sees the state before it or after it, never
 * between. When the lock does not come in its wait the logout stops here, before it asks the Console for anything, with a
 * retryable local error and nothing changed: a logout that read the login without the lock could not tell a renewal being saved
 * from nothing left, and one that revoked the session but could not then remove the login would leave the two apart.
 */
export function readCloudCredentialsWithSnapshot(env: NodeJS.ProcessEnv = process.env): {
  credentials: CloudCredentials | null;
  before: SavedLoginsSnapshot | undefined;
} {
  let lock: StoreWriteLock | null;
  try {
    lock = acquireStoreWriteLock(env);
  } catch (error) {
    // no-cause: said apart from a lock another process holds (which passes): a lock file this user cannot open stays so until
    // it is fixed, and a failure that passes (I/O, a busy descriptor) can be repeated.
    throw new LocalLoginStoreError(localLockFailureOf(error));
  }
  const readLogin = (): CloudCredentials | null => {
    const credentials = readCloudCredentials(env);
    if (credentials) return credentials;
    // No login came out: that is "no login saved" only when the file that names the selection is not there. One that exists
    // and cannot be read hides the login, and a logout never says there is nothing to remove on that evidence.
    let pointer: CloudAuthStorePointer | null;
    try {
      pointer = readPointerStrict(env);
    } catch (error) {
      // A local failure told as one (never the Console's "unavailable"): the contract gives it its own words and next step.
      throw new LocalLoginStoreError(localSelectionFailureOf(error));
    }
    // The tolerant read can fail once and the strict one answer: the selection it names is the one to read, never "no login".
    if (pointer) return readCloudCredentialsForUser(pointer.activeUserId, env);
    // Nothing is selected: a login that names no account and is still saved (a removal never selects it) is the one a logout is
    // about. `ravi logout` is the explicit act that reaches it; nothing else does.
    return readCloudCredentialsForUser(LEGACY_CLOUD_AUTH_USER_ID, env);
  };
  if (!lock) throw new LocalLoginStoreError("busy");
  try {
    migrateLegacyCloudAuthStore(env, true);
    const before = snapshotSavedLogins(env);
    return { credentials: readLogin(), before };
  } finally {
    lock.release();
  }
}

/** What is saved now, by slot, taken before a logout reads its login. A slot that cannot be read is recorded as unknown. */
export function snapshotSavedLogins(env: NodeJS.ProcessEnv = process.env): SavedLoginsSnapshot {
  const slots: Record<string, string | null> = {};
  for (const id of slotsToLookAt(env, LEGACY_CLOUD_AUTH_USER_ID)) {
    try {
      slots[id] = readCloudCredentialsForUser(id, env)?.refreshToken ?? null;
      if (slots[id] === null) delete slots[id];
    } catch {
      // no-cause: a slot that cannot be read is recorded as unknown, and an unknown slot is never taken for unchanged.
      slots[id] = null;
    }
  }
  return { slots };
}

/**
 * The removal of a logout, decided under one store lock: every saved login of the account that logged out is removed (the
 * one that was read, the renewed one, a renewal another process stored meanwhile), and no other account's. It does not end
 * until no saved login of that account is left: a removal the secret store refuses or a login still there afterwards is a
 * retryable error (never a logout that reports success with the login still saved). Returns how many saved logins it removed.
 */
export interface LogoutRemoval {
  /** How many saved logins were removed. */
  removed: number;
  /**
   * The removal cannot say it is complete (`ambiguousReason` says why): a saved login that names no account id and no e-mail was
   * kept, a saved login with no name that is new or changed since the logout began may be the renewal of the login, a slot that
   * held it was emptied or taken, or a slot could not be read. Nothing of that is removed on a guess.
   */
  ambiguousKept: boolean;
  /**
   * Why it is incomplete: a kept login names nothing (no id, no e-mail); a kept login with no name is new or changed since the
   * logout began and may be the renewal of a login saved before `loginId` existed; or a slot could not be read, so the logout
   * cannot confirm that nothing of the login is left.
   */
  ambiguousReason: "names-nothing" | "may-be-renewal" | "unconfirmed" | null;
  /**
   * The removal left no selected login while a login that names no account is still saved: the removal never selects it (that
   * is an act of the operator, not a side effect), so it is said here.
   */
  unselectedLegacy: boolean;
}

export function deleteCloudCredentialsOfLogout(
  login: LoggedOutLogin,
  env: NodeJS.ProcessEnv = process.env,
): LogoutRemoval {
  const tokens = new Set(login.refreshTokens);
  const accountId = login.userId?.trim() ? sanitizeUserId(login.userId.trim()) : null;
  const accountSlot = accountId ?? LEGACY_CLOUD_AUTH_USER_ID;
  const email = login.userEmail?.trim().toLowerCase() || null;
  const isIt = (saved: CloudCredentials): boolean => {
    if (tokens.has(saved.refreshToken)) return true;
    const savedId = saved.user?.id?.trim() ? sanitizeUserId(saved.user.id.trim()) : null;
    // A login that names an account is also the one whose copy still has no account (a copy a promotion left behind: it carries
    // the `loginId` of the lineage, and only that proves it is the same login).
    if (accountId) {
      return (
        savedId === accountId || (savedId === null && login.loginId !== undefined && saved.loginId === login.loginId)
      );
    }
    // The login names no account id: a saved login is it when it is a renewal of it (the same `loginId`, even if the renewal
    // learned the id) or, with no id, carries the same e-mail. Another login (another e-mail, or a new login with none) is
    // never removed by this logout: the installation and `createdAt` prove nothing, a new login of the machine copies both.
    if (login.loginId !== undefined && saved.loginId === login.loginId) return true;
    const savedEmail = saved.user?.email?.trim().toLowerCase() || null;
    return savedId === null && email !== null && savedEmail === email;
  };
  // The legacy position is always looked at: a copy of the login that never learned its account (or one a promotion left) lives
  // there, and a secret store has no directory that would list it.
  const slotsOf = (): string[] => [...new Set([...slotsToLookAt(env, accountSlot), LEGACY_CLOUD_AUTH_USER_ID])];
  return underStoreLock(env, "nothing was removed.", (lock) => {
    migrateLegacyCloudAuthStore(env, true);
    let removed = 0;
    let unconfirmed = false;
    const removedSlots = new Set<string>();
    // The refresh tokens of the logins this removal took out, wherever they were saved: a slot whose login moved to a slot that
    // this very removal found and removed has not lost anything.
    const removedTokens = new Set<string>();
    // The `loginId` of the logins this removal took out: a login that was renewed (a new token) and moved keeps its `loginId`.
    const removedLoginIds = new Set<string>();
    // Where the selection was before anything is removed (removing the active login moves it).
    const activeBefore = readPointer(env)?.activeUserId ?? null;
    for (const id of slotsOf()) {
      let copies: LoginCopy[] = [];
      try {
        copies = copiesOfSlot(id, env);
      } catch (error) {
        // A slot that cannot be read cannot be told from another account's, unless it is this account's own slot.
        if (accountId && id === accountId) {
          deleteCloudCredentialsForUserLocked(id, env, lock);
          removed += 1;
          continue;
        }
        if (!accountId && id === LEGACY_CLOUD_AUTH_USER_ID) throw error;
        // The login of an id-less account may have been renewed into any slot: one that cannot be read is not confirmed empty.
        // The legacy position is looked at for an account too (a copy of its login the promotion left lives there): when it cannot
        // be read, the logout cannot confirm that nothing of the login is left, and says so.
        if (!accountId || id === LEGACY_CLOUD_AUTH_USER_ID) unconfirmed = true;
        continue;
      }
      // Each store is judged by its OWN copy: a slot can hold this login in one store and another login in the other (the
      // fallback of a refused write), and only the copies of this login go.
      const matched = copies.filter((copy) => isIt(copy.saved));
      if (matched.length === 0) continue;
      if (matched.length === copies.length) deleteCloudCredentialsForUserLocked(id, env, lock);
      else
        removeCopiesOf(
          id,
          matched.map((copy) => copy.store),
        );
      removed += 1;
      removedSlots.add(id);
      for (const copy of matched) {
        removedTokens.add(copy.saved.refreshToken);
        if (copy.saved.loginId) removedLoginIds.add(copy.saved.loginId);
      }
    }
    for (const id of slotsOf()) {
      let copies: LoginCopy[] = [];
      try {
        copies = copiesOfSlot(id, env);
      } catch {
        // no-cause: a slot that cannot be read is not shown to be this account's; the pass above removed what it could tell.
        if (!accountId || id === LEGACY_CLOUD_AUTH_USER_ID) unconfirmed = true;
        continue;
      }
      if (copies.some((copy) => isIt(copy.saved))) {
        throw new CloudAuthError(
          "SERVER_UNAVAILABLE",
          "The login to remove is still saved after the removal; the logout is not complete. Try again.",
          { retryable: true },
        );
      }
    }
    // Kept on purpose, and said: a login with no id and no e-mail saved next to one that has neither is not provably a renewal of
    // it (that would carry its `loginId`), so it is neither removed nor taken for removed.
    // The same for a login saved before `loginId` existed: its renewal (saved by another process while the logout ran, even one
    // that learned the account id or changed the installation) carries no name either. A saved login with no name that is new
    // or whose token changed since the logout began may be that renewal: it is kept and said, never counted as removed. A saved
    // login with no name that did not change (another account saved before this version) is not a renewal: a renewal rotates
    // the token. A slot that cannot be read at any point leaves the logout unable to confirm, and it says so.
    type Reason = "names-nothing" | "may-be-renewal" | "unconfirmed";
    const rank: Record<Reason, number> = { "may-be-renewal": 1, unconfirmed: 2, "names-nothing": 3 };
    let ambiguousReason: Reason | null = unconfirmed ? "unconfirmed" : null;
    // The reason said is the most telling one: a saved login that names nothing, then a slot that cannot be read, then a renewal.
    const raise = (next: Reason): void => {
      if (ambiguousReason === null || rank[next] > rank[ambiguousReason]) ambiguousReason = next;
    };
    if (!accountId) {
      // The legacy position was the only one removed while the selection was on another account, in a store that cannot list its
      // logins: the login may have been saved under the account a `whoami` learned (a promotion, or a renewal that learned the
      // account), where such a store does not show it. One removed position proves nothing about the rest of the lineage, so it
      // says so instead of "removed". A store that lists everything (the file store) would have shown it.
      const listsEverything = resolveBackend(env).name === "file";
      if (
        !listsEverything &&
        removedSlots.size === 1 &&
        removedSlots.has(LEGACY_CLOUD_AUTH_USER_ID) &&
        activeBefore !== null &&
        activeBefore !== LEGACY_CLOUD_AUTH_USER_ID
      ) {
        raise("may-be-renewal");
      }
      for (const id of slotsOf()) {
        try {
          for (const { saved } of copiesOfSlot(id, env)) {
            if (isIt(saved)) continue;
            const namesNothing = email === null && !saved.user?.id?.trim() && !saved.user?.email?.trim();
            const known = login.before?.slots[id];
            const mayBeRenewal =
              login.loginId === undefined &&
              saved.loginId === undefined &&
              (login.before === undefined || known !== saved.refreshToken);
            if (namesNothing) raise("names-nothing");
            else if (mayBeRenewal) raise("may-be-renewal");
          }
        } catch {
          // no-cause: a slot that cannot be read is not shown to be an ambiguous login; the logout says it cannot confirm.
          raise("unconfirmed");
        }
      }
      // A slot that held this login (or a renewal of it this process made) when the logout began, that this removal did not
      // remove and that no longer holds that token, was emptied or taken by another process: the login moved (a renewal that
      // learned the account is saved in the slot of that account, which a store that cannot list its logins does not show).
      // The logout cannot find it, so it says so instead of "nothing left".
      // A renewal of a login that has a `loginId` carries the name and is found wherever it is saved, but only where the saved
      // logins can be listed: the files of the file store are all under the users directory, while a secret store has no list,
      // so a renewal that learned the account and was saved in that account's slot is not seen (the name says WHAT it is, not
      // WHERE). There the rule holds for a login with a `loginId` too, and another login that took the slot proves nothing about
      // where the renewal went.
      const looksForMoves = login.loginId === undefined || !listsEverything;
      for (const [id, known] of Object.entries(looksForMoves ? (login.before?.slots ?? {}) : {})) {
        // A slot that could not be read when the logout began may have held the login: it is not confirmed empty of it.
        if (known === null && !removedSlots.has(id)) {
          raise("unconfirmed");
          continue;
        }
        if (!known || !tokens.has(known) || removedSlots.has(id)) continue;
        // This command removed it itself (the refusal of its own renewal): not a move.
        if (login.removedMeanwhile?.includes(known)) continue;
        // The login that left this slot was found where it went (the same token, removed from another slot): nothing moved out of reach.
        if (removedTokens.has(known)) continue;
        // The same, renewed on the way (a new token, the same `loginId`): this removal found it where it went.
        if (login.loginId !== undefined && removedLoginIds.has(login.loginId)) continue;
        let held = false;
        try {
          held = copiesOfSlot(id, env).some((copy) => copy.saved.refreshToken === known);
        } catch {
          // no-cause: a slot that cannot be read is not confirmed to still hold the login; the logout says it cannot confirm.
          raise("unconfirmed");
          continue;
        }
        if (!held) raise("may-be-renewal");
      }
    }
    // Nothing is selected after this removal while the login that names no account is still saved: said, never selected for the operator.
    let unselectedLegacy = false;
    if (removed > 0 || (login.removedMeanwhile?.length ?? 0) > 0) {
      try {
        if (readPointer(env) === null && copiesOfSlot(LEGACY_CLOUD_AUTH_USER_ID, env).length > 0)
          unselectedLegacy = true;
      } catch {
        // no-cause: a legacy slot that cannot be read is not told as saved; the logout does not claim what it cannot see.
      }
    }
    return { removed, ambiguousKept: ambiguousReason !== null, ambiguousReason, unselectedLegacy };
  });
}

/** `copiesOfSlot`, or none when a copy cannot be read (what cannot be read is not shown to hold anything). */
function safeCopiesOfSlot(userId: string, env: NodeJS.ProcessEnv): LoginCopy[] {
  try {
    return copiesOfSlot(userId, env);
  } catch {
    // no-cause: a slot that cannot be read cannot be shown to hold the token, so the caller falls back to its whole-slot rule.
    return [];
  }
}

/**
 * Removes the copies of ONE login from the stores that were seen holding it (never from another store) and, when nothing is left in
 * the slot, tidies what depends on it: the owner's loss record and the selection (moved to another account, never to the legacy
 * login; with none left nothing is selected).
 */
function removeLoginCopies(userId: string, stores: CloudAuthSecretBackend[], env: NodeJS.ProcessEnv): void {
  removeCopiesOf(userId, stores);
  let left: LoginCopy[];
  try {
    left = copiesOfSlot(userId, env);
  } catch {
    // no-cause: a slot that cannot be read is not shown to be empty: the selection and the record stay as they are.
    return;
  }
  if (left.length > 0) return;
  const sanitized = sanitizeUserId(userId);
  clearLossOfDeletedUser(userId, env);
  const pointer = readPointer(env);
  if (pointer?.activeUserId === sanitized) {
    const remaining = listCloudAuthUserIds(env).filter((id) => id !== LEGACY_CLOUD_AUTH_USER_ID && id !== sanitized);
    if (remaining[0]) writePointer({ version: 1, activeUserId: remaining[0], backend: pointer.backend }, env);
    else rmSync(getActiveCloudAuthPointerPath(env), { force: true });
  }
}

/** One store's own copy of a saved login (the secret store's and the file store's can differ). */
interface LoginCopy {
  store: CloudAuthSecretBackend;
  saved: CloudCredentials;
}

/** The copy EACH store holds in a slot, parsed; throws like a read does when a copy cannot be read. */
function copiesOfSlot(userId: string, env: NodeJS.ProcessEnv): LoginCopy[] {
  const id = sanitizeUserId(userId);
  const path = getCloudUserCredentialsPath(getCloudAuthUsersDir(env), id);
  const primary = resolveBackend(env);
  const stores = primary.name === "file" ? [primary] : [primary, resolveBackend(env, "file")];
  const copies: LoginCopy[] = [];
  for (const store of stores) {
    let raw: string | null = null;
    try {
      raw = store.read(id);
    } catch (error) {
      // A concurrent secret-store write removes the file copy between the existence check and the read: absent, not a failure.
      if (store.name === "file" && (error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw error;
    }
    if (raw == null) continue;
    const saved = parseStoredCredentials(raw, store.name === "file" ? path : "");
    // A file copy dated in the future is not something a write of this machine made: no read uses it (see
    // `readCloudCredentialsForUser`) and it is not judged here either.
    if (
      primary.name !== "file" &&
      store.name === "file" &&
      Date.parse(saved.updatedAt) > Date.now() + FILE_COPY_FUTURE_SKEW_MS
    )
      continue;
    copies.push({ store, saved });
  }
  return copies;
}

/**
 * Removes the copies a logout proved to be its login from the stores that hold them, and leaves what the slot holds in another
 * store (another login) where it is. A store that did not remove its copy is a retryable error, never a success.
 */
function removeCopiesOf(userId: string, stores: CloudAuthSecretBackend[]): void {
  const id = sanitizeUserId(userId);
  for (const store of stores) {
    store.delete(id);
    if (store.read(id) != null) {
      throw new CloudAuthError(
        "SERVER_UNAVAILABLE",
        `The ${store.name} store did not remove the saved login; the logout is not complete. Try again.`,
        { retryable: true },
      );
    }
  }
}

/**
 * What `ravi logout` removes when it could not read the login it was asked to log out, decided in ONE critical section under the
 * store lock (the read that failed was made before it, and another terminal may have changed what is saved since). The slot it
 * is about is read ONCE, strictly (the selected account, or the legacy slot when nothing is selected), and every decision below is
 * about that slot, copy by copy; nothing chooses the target again:
 *  - a login that reads now is never removed ("readable-now": the command stops and the operator runs it again);
 *  - only a copy that was READ and does not parse (wider permissions, broken JSON) is removed, from the store that holds it: a copy
 *    that parses is another login that stays saved (the next logout reaches and revokes it), and a copy whose read FAILED says
 *    nothing about it (a transient error is not an invalid copy) and stays too;
 *  - when a copy was kept ("removed-kept-valid"), the logout is not complete: the command reports it as incomplete, never as removed;
 *  - when no copy the slot holds could be read as a login, the unreadable copies go and the selection moves on to another account;
 *    a store whose lookup answered "nothing" is not wiped (that answer is the same as a refused lookup);
 *  - a valid legacy login when what could not be read was another file stays saved ("nothing-removed").
 */
export function removeUnreadableLoginOnLogout(
  env: NodeJS.ProcessEnv = process.env,
): "removed" | "removed-kept-valid" | "nothing-removed" | "readable-now" {
  return underStoreLock(env, "nothing was removed.", (lock) => {
    // An old credentials file that cannot be read is the error the operator can act on (its mode, its content): it is raised here,
    // under the lock this call already holds, instead of letting each read below wait for a second grip on the same lock and then
    // report a change that never happened. Nothing is removed on that evidence.
    migrateLegacyCloudAuthStore(env, true);
    let selected: string | null;
    try {
      selected = readSelectedCloudAuthUserIdStrict(env);
    } catch {
      // no-cause: a selection that exists and cannot be read is not "nothing selected": nothing is removed on that evidence.
      return "nothing-removed";
    }
    if (selected !== null) {
      try {
        if (readCloudCredentials(env) !== null) return "readable-now";
      } catch {
        // no-cause: the selected login still cannot be read as a whole: each of its copies is judged on its own below.
      }
    }
    const slot = selected ?? LEGACY_CLOUD_AUTH_USER_ID;
    const id = sanitizeUserId(slot);
    const path = getCloudUserCredentialsPath(getCloudAuthUsersDir(env), id);
    const primary = resolveBackend(env);
    const stores = primary.name === "file" ? [primary] : [primary, resolveBackend(env, "file")];
    const unreadable: CloudAuthSecretBackend[] = [];
    let keptCopies = 0;
    // A secret store that answered "nothing" is not proved empty: its lookup answers the same when the item is absent, when the store
    // is locked and when the prompt was refused. The file store answers "nothing" only when the file is not there.
    let secretStoreAnsweredNothing = false;
    for (const store of stores) {
      let raw: string | null = null;
      try {
        raw = store.read(id);
      } catch (error) {
        // no-cause: a read that FAILED (an I/O error, a descriptor limit) says nothing about the copy: only a copy that was read and
        // does not parse is removed, never one that could not be read at that moment. A file that is not there is not a copy.
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") keptCopies += 1;
        continue;
      }
      if (raw == null) {
        if (store.name !== "file") secretStoreAnsweredNothing = true;
        continue;
      }
      try {
        parseStoredCredentials(raw, store.name === "file" ? path : "");
        keptCopies += 1;
      } catch (error) {
        // no-cause: only a copy PROVED invalid (broken JSON, wider permissions: `CREDENTIALS_INVALID`) is removed; a failure of the
        // check itself (an I/O error reading the mode) proves nothing about the copy, which stays saved.
        if (isProvenInvalidCopy(error)) unreadable.push(store);
        else keptCopies += 1;
      }
    }
    if (unreadable.length === 0) return "nothing-removed";
    if (keptCopies === 0 && selected !== null && !secretStoreAnsweredNothing) {
      // Every store was asked and none holds a copy that reads: the copies proved unreadable go and the selection moves on to
      // another account.
      deleteCloudCredentialsForUserLocked(slot, env, lock, unreadable, selected);
      return "removed";
    }
    if (keptCopies === 0 && selected !== null) {
      // A secret store answered "nothing" and that is not proof that it holds nothing: the copies proved unreadable go, the
      // selection STAYS on the slot (the next logout, with the store answering, reads and revokes what it holds) and the command
      // says the logout is not complete.
      removeCopiesOf(slot, unreadable);
      return "removed-kept-valid";
    }
    removeCopiesOf(slot, unreadable);
    // A copy of the slot was kept (one that parses, or one whose read failed): the login is not logged out of this machine. The
    // command says so and does not count it as removed; the next logout reaches the copy and revokes it.
    // Nothing selected and a secret store that answered "nothing" is the same: the store may hold the login (CX-B25), so the logout
    // is not complete either.
    return keptCopies > 0 || secretStoreAnsweredNothing ? "removed-kept-valid" : "removed";
  });
}

export function deleteCloudCredentialsForUser(userId: string, env: NodeJS.ProcessEnv = process.env): void {
  underStoreLock(env, "nothing was removed.", (lock) => deleteCloudCredentialsForUserLocked(userId, env, lock));
}

/**
 * `onlyStores`: the copies a logout PROVED unreadable are the only ones removed (a store whose lookup answered "nothing" is not
 * proof that it holds nothing: that answer is the same as a refused lookup); the selection still moves off the slot.
 */
function deleteCloudCredentialsForUserLocked(
  userId: string,
  env: NodeJS.ProcessEnv,
  _lock?: StoreWriteLock,
  onlyStores?: CloudAuthSecretBackend[],
  selectedStrict?: string | null,
): void {
  migrateLegacyCloudAuthStore(env, true);
  const sanitized = sanitizeUserId(userId);
  if (onlyStores) removeCopiesOf(userId, onlyStores);
  else removeFromEveryStore(sanitized, env);
  clearLossOfDeletedUser(userId, env);
  const pointer = readPointer(env);
  // The selection the caller already read strictly decides whether it moves; a tolerant read that fails now must not leave the
  // slot that was just emptied selected.
  const selectsSlot = selectedStrict !== undefined ? selectedStrict === sanitized : pointer?.activeUserId === sanitized;
  if (selectsSlot) {
    // The legacy login (no account) is never selected by a removal: another account is, and with none left nothing is selected
    // (the legacy login stays saved; coming back to it is an explicit act, never a side effect of a logout).
    const remaining = listCloudAuthUserIds(env).filter((id) => id !== LEGACY_CLOUD_AUTH_USER_ID && id !== sanitized);
    if (remaining[0]) {
      writePointer({ version: 1, activeUserId: remaining[0], backend: pointer?.backend ?? "file" }, env);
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
    const lock = tryAcquireStoreWriteLock(env);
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

/** The saved login of a slot (what a read finds); null when none can be read. */
function savedLoginOf(userId: string, env: NodeJS.ProcessEnv): CloudCredentials | null {
  try {
    return readCloudCredentialsForUser(userId, env);
  } catch {
    // no-cause: a slot that cannot be read is not shown to hold a login; the caller keeps whatever it could not tell.
    return null;
  }
}

/** The refresh token of the saved login of a slot (what a read finds, the newer copy when two stores hold one); null when none can be read. */
function savedTokenOf(userId: string, env: NodeJS.ProcessEnv): string | null {
  try {
    return readCloudCredentialsForUser(userId, env)?.refreshToken ?? null;
  } catch {
    // no-cause: a slot that cannot be read is not shown to hold a login; the caller keeps whatever it could not tell.
    return null;
  }
}

/** The refresh token and `loginId` of the copy ONE store holds in a slot (null: no copy, or one that cannot be read). */
function copyIn(
  store: CloudAuthSecretBackend,
  userId: string,
): { refreshToken: string; loginId: string | undefined } | null {
  try {
    const raw = store.read(userId);
    if (raw == null) return null;
    const parsed = JSON.parse(raw) as { refreshToken?: unknown; loginId?: unknown };
    if (typeof parsed.refreshToken !== "string") return null;
    return {
      refreshToken: parsed.refreshToken,
      loginId: typeof parsed.loginId === "string" ? parsed.loginId : undefined,
    };
  } catch {
    // no-cause: a copy that cannot be read is not shown to be the login to remove; it stays.
    return null;
  }
}

/**
 * The identified login took the active pointer from the legacy one. The legacy login is removed only when the identified one
 * is PROVEN to be that same login (the same refresh token, the same `loginId`, or a renewal that says it replaces the legacy
 * login's token): `ravi whoami` learning the account of the login it renews, a renewal that carries its `loginId`. A login that is another one (a `ravi login` of another account while
 * the legacy login is active, with no tie to it) leaves the legacy login saved: it is somebody's session that was never
 * logged out, and discarding the only local handle on it would leave that session alive on the Console with nothing here to
 * log it out with. The removal is also limited to the copy of that very login in each store (another login a store holds in the
 * legacy slot, or a copy that cannot be told, stays), done only after the destination reads back, and a removal a store
 * refuses leaves the copy: in doubt the copy is kept. Nothing here revokes anything on the Console.
 */
function maybeDeletePromotedLegacy(
  userId: string,
  previousActive: string | null,
  originalLegacy: CloudCredentials | null,
  promoted: CloudCredentials,
  replacesRefreshToken: string | undefined,
  env: NodeJS.ProcessEnv,
): void {
  if (userId === LEGACY_CLOUD_AUTH_USER_ID) return;
  if (previousActive !== LEGACY_CLOUD_AUTH_USER_ID) return;
  if (savedTokenOf(userId, env) !== promoted.refreshToken) {
    log.warn("The promoted login does not read back under its account yet; the legacy login was kept");
    return;
  }
  if (originalLegacy === null) {
    log.warn("The legacy login could not be told before the write; its copies were kept");
    return;
  }
  const sameLogin =
    originalLegacy.refreshToken === promoted.refreshToken ||
    (Boolean(promoted.loginId) && originalLegacy.loginId === promoted.loginId) ||
    (replacesRefreshToken !== undefined && replacesRefreshToken === originalLegacy.refreshToken);
  if (!sameLogin) {
    log.warn("The login that took the selection is not shown to be the legacy login; the legacy login was kept");
    return;
  }
  const primary = resolveBackend(env);
  const stores = primary.name === "file" ? [primary] : [primary, resolveBackend(env, "file")];
  // Each store may hold a DIFFERENT version of the legacy login (a renewal the secret store refused fell back to the file): a
  // copy goes when it is the original login (its token), a version of the lineage the link was proven by (the same `loginId`
  // as the promoted login) or the token the renewal says it replaced. Another login in the slot, or a copy that cannot be told,
  // stays.
  const lineageId = promoted.loginId && originalLegacy.loginId === promoted.loginId ? promoted.loginId : undefined;
  for (const store of stores) {
    const copy = copyIn(store, LEGACY_CLOUD_AUTH_USER_ID);
    if (copy === null) continue;
    const isOriginal =
      copy.refreshToken === originalLegacy.refreshToken ||
      (lineageId !== undefined && copy.loginId === lineageId) ||
      (replacesRefreshToken !== undefined && copy.refreshToken === replacesRefreshToken);
    if (!isOriginal) continue;
    try {
      store.delete(LEGACY_CLOUD_AUTH_USER_ID);
    } catch {
      // no-cause: the store refused the removal (a cancelled prompt): the copy stays, as the logout of this login may still need it.
      log.warn(`The ${store.name} store did not remove the promoted legacy login; its copy was kept`);
    }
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

const TRANSIENT_FILE_ERRORS = new Set(["EIO", "EAGAIN", "EBUSY", "EINTR", "ETIMEDOUT", "EMFILE", "ENFILE", "ENOMEM"]);
const DENIED_FILE_ERRORS = new Set(["EACCES", "EPERM", "EROFS", "EISDIR", "ELOOP", "ENAMETOOLONG"]);

/** The failure of opening the lock file: one that passes can be repeated, anything else is the file or its access. */
export function localLockFailureOf(error: unknown): LocalSelectionFailure {
  // `acquireStoreWriteLock` wraps the cause of the open; the wrapper itself says nothing of the kind.
  const cause = (error as { cause?: unknown } | null)?.cause ?? error;
  return localSelectionFailureOf(cause) === "transient" ? "transient" : "lockfile";
}

/**
 * What kind of failure kept the selection file from being read: it does not parse or names nobody (permanent until it is
 * saved again), this user cannot open it (permanent until the access is restored), or the read failed for a reason that
 * passes. A failure of unknown kind counts as passing: repeating a logout that changed nothing is harmless.
 */
export function localSelectionFailureOf(error: unknown): LocalSelectionFailure {
  if (error instanceof SyntaxError) return "unreadable";
  if (error instanceof CloudAuthError) return "unreadable";
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string") {
    if (DENIED_FILE_ERRORS.has(code)) return "denied";
    if (TRANSIENT_FILE_ERRORS.has(code)) return "transient";
  }
  return "transient";
}

/**
 * The selection, told apart from its absence: a pointer file that is not there is "no selection" (null), but one that is there
 * and cannot be read or parsed is a selection that exists and cannot be known, so it throws. A writer that must not write over
 * a login it cannot confirm uses this one; the plain reader above answers null for both.
 */
function readPointerStrict(env: NodeJS.ProcessEnv): CloudAuthStorePointer | null {
  const path = getActiveCloudAuthPointerPath(env);
  try {
    statSync(path);
  } catch (error) {
    // Only a file that is not there is "no selection"; a stat that fails for another reason is a selection that cannot be known.
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  assertUserOnlyFileMode(path);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  const input =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const activeUserId = typeof input?.activeUserId === "string" ? input.activeUserId.trim() : "";
  if (!input || !activeUserId) {
    throw new CloudAuthError("CREDENTIALS_INVALID", "The saved selection of the active login is not readable.");
  }
  const backend = input.backend === "libsecret" || input.backend === "keychain" ? input.backend : "file";
  return { version: 1, activeUserId, backend };
}

/** The account the selection names (null when there is none); throws when the selection exists and cannot be read. */
export function readSelectedCloudAuthUserIdStrict(env: NodeJS.ProcessEnv = process.env): string | null {
  migrateLegacyCloudAuthStore(env);
  return readPointerStrict(env)?.activeUserId ?? null;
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
    ...(asString(input.loginId) ? { loginId: asString(input.loginId) as string } : {}),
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

/** Test seam: reads the mode of a credentials file (a failing read is an I/O error that proves nothing about the copy). */
let readFileMode: (path: string) => number = (path) => statSync(path).mode;

export function setCloudAuthFileModeReaderForTests(reader: ((path: string) => number) | null): void {
  readFileMode = reader ?? ((path) => statSync(path).mode);
}

/** Whether a failure of reading a copy PROVES the copy invalid (its content, format or mode), as opposed to an I/O error. */
function isProvenInvalidCopy(error: unknown): boolean {
  return error instanceof CloudAuthError && error.code === "CREDENTIALS_INVALID";
}

function assertUserOnlyFileMode(path: string): void {
  const mode = readFileMode(path) & 0o777;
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
setStoreExclusion((env, run, withoutLock) => {
  const lock = tryAcquireStoreWriteLock(env);
  if (!lock && withoutLock) {
    withoutLock();
    return;
  }
  try {
    run();
  } finally {
    lock?.release();
  }
});
