import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { CloudAuthError } from "./errors.js";
import { rememberCloudIdentity } from "./last-identity.js";
import { clearCloudLoginLost, clearCloudLoginLostOf, readCloudLoginLost } from "./login-lost.js";
import { repairUnreadableUncertainRefresh } from "./refresh-uncertain.js";
import {
  CLOUD_AUTH_BACKEND_ENV,
  getCloudUserCredentialsPath,
  selectCloudAuthBackend,
  writeUserOnlyFile,
  type CloudAuthBackendDeps,
  type CloudAuthSecretBackend,
} from "./secret-backends.js";
import type { CloudAuthBackendName, CloudAuthStorePointer, CloudCredentials, SafeCloudAuthSession } from "./types.js";
import { LEGACY_CLOUD_AUTH_USER_ID } from "./types.js";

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
  const raw = backend.read(sanitizeUserId(userId));
  if (raw == null) return null;
  return parseStoredCredentials(raw, getCloudUserCredentialsPath(getCloudAuthUsersDir(env), sanitizeUserId(userId)));
}

export interface WriteCloudCredentialsOptions {
  /**
   * Called right before the active login would become these credentials, with the login that is active NOW (read after
   * the credentials were written, not before). Returning false stores the login without making it active: a restored
   * login that was approved for a loss never takes the place of another account that became the saved one meanwhile.
   */
  activateIf?: (active: CloudCredentials | null) => boolean;
  /** Test seam: runs after the activation was decided (and before the pointer moves), still inside the store lock. */
  afterActivationDecision?: () => void;
}

const STORE_WRITE_LOCK = "store-write.lock";
const STORE_WRITE_LOCK_WAIT_MS = 5_000;
const STORE_WRITE_LOCK_STALE_MS = 30_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The lock every write of a saved login takes (a login, a renewal, an approval): the decision of which login is active
 * and the move of the pointer happen under it, so two processes cannot decide on the same pointer and then both move
 * it (a restored account overwriting an account saved a moment later). It is a directory created atomically; a lock
 * whose holder died is broken after a while. Returns null when it could not be taken in time.
 */
function acquireStoreWriteLock(env: NodeJS.ProcessEnv): (() => void) | null {
  try {
    ensureStoreDirs(env);
  } catch {
    // no-cause: without the directory there is no lock to take; the write below reports its own failure.
    return null;
  }
  const path = join(getCloudAuthDir(env), STORE_WRITE_LOCK);
  const deadline = Date.now() + STORE_WRITE_LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(path, { mode: STORE_DIR_MODE });
      return () => rmSync(path, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") return null;
      try {
        if (Date.now() - statSync(path).mtimeMs > STORE_WRITE_LOCK_STALE_MS) {
          rmSync(path, { recursive: true, force: true });
          continue;
        }
      } catch {
        // no-cause: the lock went away between the two calls; the next turn of the loop takes it.
        continue;
      }
      if (Date.now() >= deadline) return null;
      sleepSync(15);
    }
  }
}

export function writeCloudCredentials(
  credentials: CloudCredentials,
  env: NodeJS.ProcessEnv = process.env,
  options: WriteCloudCredentialsOptions = {},
): void {
  const release = acquireStoreWriteLock(env);
  try {
    writeCloudCredentialsLocked(credentials, env, options, release !== null);
  } finally {
    release?.();
  }
}

function writeCloudCredentialsLocked(
  credentials: CloudCredentials,
  env: NodeJS.ProcessEnv,
  options: WriteCloudCredentialsOptions,
  locked: boolean,
): void {
  migrateLegacyCloudAuthStore(env);
  const userId = resolveWriteUserId(credentials);
  const backend = resolveBackend(env);
  const previousActive = readPointer(env)?.activeUserId ?? null;

  ensureStoreDirs(env);
  try {
    backend.write(userId, `${JSON.stringify(credentials, null, 2)}\n`);
  } catch (error) {
    if (backend.name !== "file") {
      const fileBackend = resolveBackend({ ...env, [CLOUD_AUTH_BACKEND_ENV]: "file" }, "file");
      fileBackend.write(userId, `${JSON.stringify(credentials, null, 2)}\n`);
      if (shouldActivate(options, env, locked))
        writePointer({ version: 1, activeUserId: userId, backend: "file" }, env);
      maybeDeletePromotedLegacy(userId, previousActive, env);
      removeLegacyCredentialsFile(env);
      clearCloudLoginLost(env);
      repairUnreadableUncertainRefresh(env);
      rememberIdentitySafely(credentials, env);
      return;
    }
    throw error;
  }

  if (shouldActivate(options, env, locked))
    writePointer({ version: 1, activeUserId: userId, backend: backend.name }, env);
  maybeDeletePromotedLegacy(userId, previousActive, env);
  removeLegacyCredentialsFile(env);
  // A working login is stored again: the loss the owner was warned about is over.
  clearCloudLoginLost(env);
  repairUnreadableUncertainRefresh(env);
  rememberIdentitySafely(credentials, env);
}

function shouldActivate(options: WriteCloudCredentialsOptions, env: NodeJS.ProcessEnv, locked: boolean): boolean {
  if (!options.activateIf) return true;
  // A decision that depends on the active login is only made under the store lock: without it the login is stored and
  // not activated (safe), never decided against a pointer another process may be moving.
  if (!locked) return false;
  let active: CloudCredentials | null = null;
  try {
    active = readCloudCredentials(env);
  } catch {
    // no-cause: an unreadable active login is no active login here; the caller's rule decides with null.
  }
  const activate = options.activateIf(active);
  if (activate) options.afterActivationDecision?.();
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

export function deleteCloudCredentials(env: NodeJS.ProcessEnv = process.env): void {
  migrateLegacyCloudAuthStore(env);
  const pointer = readPointer(env);
  const activeUserId = pointer?.activeUserId;
  if (activeUserId) {
    clearLossOfDeletedUser(activeUserId, env);
    resolveBackend(env).delete(sanitizeUserId(activeUserId));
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

export function deleteCloudCredentialsForUser(userId: string, env: NodeJS.ProcessEnv = process.env): void {
  migrateLegacyCloudAuthStore(env);
  const sanitized = sanitizeUserId(userId);
  clearLossOfDeletedUser(userId, env);
  resolveBackend(env).delete(sanitized);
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

export function migrateLegacyCloudAuthStore(env: NodeJS.ProcessEnv = process.env): void {
  const legacyPath = getCloudCredentialsPath(env);
  if (!existsSync(legacyPath)) return;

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
