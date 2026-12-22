import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CloudAuthError } from "./errors.js";
import type { CloudAuthBackendName } from "./types.js";
import { CLOUD_AUTH_BACKENDS } from "./types.js";

const STORE_DIR_MODE = 0o700;
const CREDENTIALS_FILE_MODE = 0o600;
const CREDENTIALS_FILE = "credentials.json";
const LIBSECRET_SERVICE = "ravi.cloud-auth";
const KEYCHAIN_SERVICE = "ravi.cloud-auth";

export const CLOUD_AUTH_BACKEND_ENV = "RAVI_CLOUD_AUTH_BACKEND";

export interface CloudAuthSecretBackend {
  readonly name: CloudAuthBackendName;
  available(): boolean;
  read(userId: string): string | null;
  write(userId: string, payload: string): void;
  delete(userId: string): void;
}

export interface CloudAuthBackendCapability {
  name: CloudAuthBackendName;
  available: boolean;
  default: boolean;
}

export interface CloudAuthBackendDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  usersDir: string;
  commandExists?: (command: string) => boolean;
  runCommand?: (command: string, args: string[], options?: { input?: string; track?: boolean }) => CommandResult;
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function detectCloudAuthBackends(deps: CloudAuthBackendDeps): CloudAuthBackendCapability[] {
  const selected = selectCloudAuthBackend(deps);
  return CLOUD_AUTH_BACKENDS.map((name) => ({
    name,
    available: createBackend(name, deps).available(),
    default: name === selected.name,
  }));
}

export function selectCloudAuthBackend(deps: CloudAuthBackendDeps): CloudAuthSecretBackend {
  const preference = (deps.env?.[CLOUD_AUTH_BACKEND_ENV] ?? "file").trim().toLowerCase();
  const platform = deps.platform ?? process.platform;

  if (preference === "auto") {
    if (platform === "linux") {
      const libsecret = createBackend("libsecret", deps);
      if (libsecret.available()) return libsecret;
    }
    if (platform === "darwin") {
      const keychain = createBackend("keychain", deps);
      if (keychain.available()) return keychain;
    }
    return createBackend("file", deps);
  }

  if (preference === "libsecret") {
    const libsecret = createBackend("libsecret", deps);
    if (libsecret.available()) return libsecret;
    return createBackend("file", deps);
  }

  if (preference === "keychain") {
    const keychain = createBackend("keychain", deps);
    if (keychain.available()) return keychain;
    return createBackend("file", deps);
  }

  return createBackend("file", deps);
}

export function createBackend(name: CloudAuthBackendName, deps: CloudAuthBackendDeps): CloudAuthSecretBackend {
  if (name === "libsecret") return createLibsecretBackend(deps);
  if (name === "keychain") return createKeychainBackend(deps);
  return createFileBackend(deps);
}

export function getCloudUserDir(usersDir: string, userId: string): string {
  return join(usersDir, userId);
}

export function getCloudUserCredentialsPath(usersDir: string, userId: string): string {
  return join(getCloudUserDir(usersDir, userId), CREDENTIALS_FILE);
}

export function writeUserOnlyFile(path: string, contents: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: STORE_DIR_MODE });
  chmodSync(dir, STORE_DIR_MODE);
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, contents, { mode: CREDENTIALS_FILE_MODE });
    chmodSync(tmpPath, CREDENTIALS_FILE_MODE);
    renameSync(tmpPath, path);
  } catch (error) {
    // A failed write (a full disk, a directory in the way) leaves no temporary file behind: callers that retry on
    // every read would otherwise pile them up.
    rmSync(tmpPath, { force: true });
    throw error;
  }
  chmodSync(path, CREDENTIALS_FILE_MODE);
}

function createFileBackend(deps: CloudAuthBackendDeps): CloudAuthSecretBackend {
  return {
    name: "file",
    available() {
      return true;
    },
    read(userId) {
      const path = getCloudUserCredentialsPath(deps.usersDir, userId);
      if (!existsSync(path)) return null;
      return readFileSync(path, "utf8");
    },
    write(userId, payload) {
      const userDir = getCloudUserDir(deps.usersDir, userId);
      mkdirSync(deps.usersDir, { recursive: true, mode: STORE_DIR_MODE });
      chmodSync(deps.usersDir, STORE_DIR_MODE);
      mkdirSync(userDir, { recursive: true, mode: STORE_DIR_MODE });
      chmodSync(userDir, STORE_DIR_MODE);
      writeUserOnlyFile(getCloudUserCredentialsPath(deps.usersDir, userId), payload);
    },
    delete(userId) {
      rmSync(getCloudUserDir(deps.usersDir, userId), { recursive: true, force: true });
    },
  };
}

function createLibsecretBackend(deps: CloudAuthBackendDeps): CloudAuthSecretBackend {
  const commandExists = deps.commandExists ?? defaultCommandExists;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  return {
    name: "libsecret",
    available() {
      return commandExists("secret-tool");
    },
    read(userId) {
      const result = runCommand("secret-tool", ["lookup", "service", LIBSECRET_SERVICE, "account", userId]);
      if (result.status !== 0) return null;
      const payload = result.stdout.trim();
      return payload || null;
    },
    write(userId, payload) {
      const result = runCommand(
        "secret-tool",
        ["store", "--label", `Ravi Cloud ${userId}`, "service", LIBSECRET_SERVICE, "account", userId],
        { input: payload, track: true },
      );
      if (result.status !== 0) {
        throw new CloudAuthError(
          "CREDENTIALS_INVALID",
          "FreeDesktop Secret Service is unavailable. Ravi fell back to the portable file store.",
          { cause: new Error(result.stderr || result.stdout) },
        );
      }
    },
    delete(userId) {
      runCommand("secret-tool", ["clear", "service", LIBSECRET_SERVICE, "account", userId]);
    },
  };
}

function createKeychainBackend(deps: CloudAuthBackendDeps): CloudAuthSecretBackend {
  const commandExists = deps.commandExists ?? defaultCommandExists;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const platform = deps.platform ?? process.platform;
  return {
    name: "keychain",
    available() {
      return platform === "darwin" && commandExists("security");
    },
    read(userId) {
      const result = runCommand("security", ["find-generic-password", "-a", userId, "-s", KEYCHAIN_SERVICE, "-w"]);
      if (result.status !== 0) return null;
      const payload = result.stdout.trim();
      return payload || null;
    },
    write(userId, payload) {
      const result = runCommand(
        "security",
        ["add-generic-password", "-a", userId, "-s", KEYCHAIN_SERVICE, "-w", payload, "-U"],
        { track: true },
      );
      if (result.status !== 0) {
        throw new CloudAuthError(
          "CREDENTIALS_INVALID",
          "macOS Keychain is unavailable. Ravi fell back to the portable file store.",
          { cause: new Error(redactSecurityError(result.stderr || result.stdout)) },
        );
      }
    },
    delete(userId) {
      runCommand("security", ["delete-generic-password", "-a", userId, "-s", KEYCHAIN_SERVICE]);
    },
  };
}

function defaultCommandExists(command: string): boolean {
  const lookup = process.platform === "win32" ? "where" : "which";
  // The environment is passed on as it is NOW (a PATH changed after this process started counts).
  const result = spawnSync(lookup, [command], { encoding: "utf8", env: process.env });
  return result.status === 0;
}

/**
 * The lock a secret-store helper runs under: its directory and the nonce of its holder. While it is set, a helper that
 * writes a secret is started with an open file of the lock directory handed to it as an extra descriptor. The helper
 * carries it from the moment it exists, through any prompt, until it ends: whoever finds the lock of a holder that died
 * can tell, by who holds that file open, exactly which processes are the helper (a process that merely got the pid later
 * does not hold it), and end them before anything else is written. There is no pid or start time to compare and no shell
 * in between: the registration cannot be missing for a helper that was started.
 */
let helperLock: { lockDir: string; nonce: string } | null = null;

export function withBackendHelperLock<T>(lock: { lockDir: string; nonce: string } | null, run: () => T): T {
  const previous = helperLock;
  helperLock = lock;
  try {
    return run();
  } finally {
    helperLock = previous;
  }
}

/** The status of a helper that was not started because the lock is no longer its holder's. */
export const HELPER_LOCK_LOST_STATUS = 111;
/** The file of a lock directory the helper holds open. */
export const HELPER_REGISTRATION_FILE = "helper";
/** Test knob: a file path; the helper start waits there (after the registration is open, before the last check). */
export const HELPER_BARRIER_ENV = "RAVI_TEST_HELPER_BARRIER";

function lockIsStillHolders(lock: { lockDir: string; nonce: string }): boolean {
  try {
    const owner = JSON.parse(readFileSync(join(lock.lockDir, "owner"), "utf8")) as { nonce?: unknown };
    return owner.nonce === lock.nonce;
  } catch {
    // no-cause: no readable owner is a lock that is not this holder's.
    return false;
  }
}

const HELPER_LOCK_LOST: CommandResult = {
  status: HELPER_LOCK_LOST_STATUS,
  stdout: "",
  stderr: "the lock is no longer this helper's holder's; the helper was not started",
};

function defaultRunCommand(
  command: string,
  args: string[],
  options: { input?: string; track?: boolean } = {},
): CommandResult {
  const lock = options.track ? helperLock : null;
  if (!lock) {
    const result = spawnSync(command, args, { encoding: "utf8", input: options.input, env: process.env });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }
  if (!lockIsStillHolders(lock)) return HELPER_LOCK_LOST;
  let registration: number;
  try {
    registration = openSync(join(lock.lockDir, HELPER_REGISTRATION_FILE), "a", 0o600);
  } catch {
    // no-cause: the registration cannot be opened (the lock is gone): the helper is not started.
    return HELPER_LOCK_LOST;
  }
  try {
    const barrier = process.env[HELPER_BARRIER_ENV];
    if (barrier) {
      writeFileSync(`${barrier}.reached`, "1");
      while (!existsSync(`${barrier}.go`)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    // The last check, with the registration already open: a lock that moved on since is never written under.
    if (!lockIsStillHolders(lock)) return HELPER_LOCK_LOST;
    const result = spawnSync(command, args, {
      encoding: "utf8",
      input: options.input,
      env: process.env,
      // The registration goes to the helper as its descriptor 3 (and stays open in this process until the helper ends).
      stdio: ["pipe", "pipe", "pipe", registration],
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } finally {
    closeSync(registration);
  }
}

/** Tests only: runs a helper the way a secret-store write does, under the given lock. */
export function runSecretHelperForTests(
  lock: { lockDir: string; nonce: string },
  command: string,
  args: string[],
): CommandResult {
  return withBackendHelperLock(lock, () => defaultRunCommand(command, args, { track: true }));
}

function redactSecurityError(value: string): string {
  return value.replace(/(-w\s+)\S+/g, "$1[redacted]").trim();
}
