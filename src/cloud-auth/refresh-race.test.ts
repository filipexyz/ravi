import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { serve, spawn, spawnSync } from "bun";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runLogout, runWhoami } from "../cli/commands/cloud-auth.js";
import { ConsoleApiClient, RENEWAL_NOT_WRITTEN, refreshCredentialsForStore, savedRefreshTokens } from "./client.js";
import {
  CloudAuthError,
  isConsoleRequestInterruptedError,
  keepsQueuedAttempt,
  RenewalAnswerUnreadableError,
} from "./errors.js";
import { readCloudLastIdentity, rememberCloudIdentity } from "./last-identity.js";
import {
  clearCloudLoginLostIf,
  clearCloudLoginLostOfAccount,
  cloudLoginLostPath,
  readCloudLoginLost,
  recordCloudLoginLost,
} from "./login-lost.js";
import { cloudRefreshLockPath } from "./refresh-lock.js";
import { currentStoreExclusionForTests, setStoreExclusion } from "./store-exclusion.js";
import { acquireKernelLock } from "./store-lock.js";
import {
  clearUncertainRefresh,
  forgetProcessMemoryForTests,
  forgetUnstoredRenewal,
  isRefreshUncertain,
  recordUncertainRefresh,
  rememberUnstoredRenewal,
  repairUnreadableUncertainRefresh,
  unstoredRenewalOf,
  resetUncertainRefreshForTests,
  uncertainRefreshPath,
} from "./refresh-uncertain.js";
import {
  acquireStoreWriteLock,
  deleteCloudCredentials,
  deleteCloudCredentialsIfHolding,
  getCloudCredentialsPath,
  readSelectedCloudAuthUserIdStrict,
  setCloudAuthFileModeReaderForTests,
  removeUnreadableLoginOnLogout,
  getCloudAuthDir,
  readActiveCloudAuthUserId,
  readCloudCredentials,
  readCloudCredentialsForUser,
  STORE_WRITE_LOCK_WAIT_ENV,
  writeCloudCredentials,
  deleteCloudCredentialsOfLogout,
} from "./storage.js";
import { type RotatingConsole, startRotatingConsole } from "./test-fixtures/rotating-console.js";
import type { CloudCredentials } from "./types.js";

const CHILD = join(import.meta.dir, "test-fixtures", "refresh-child.ts");
const STORE_CHILD = join(import.meta.dir, "test-fixtures", "store-write-child.ts");
const INSTALLATION = "inst-race";

let stateDir: string;
let previousStateDir: string | undefined;
let previousBackend: string | undefined;
let consoleServer: RotatingConsole | null = null;

function login(consoleUrl: string, refreshToken: string, accessToken = "access-0"): CloudCredentials {
  const at = new Date().toISOString();
  return {
    version: 1,
    consoleUrl,
    installationId: INSTALLATION,
    accessToken,
    refreshToken,
    // Expired: every holder has a reason to refresh.
    accessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    refreshTokenExpiresAt: null,
    scopes: [],
    user: { id: "user-1", email: "owner@example.test" },
    organization: { id: "org-1", name: "Org" },
    createdAt: at,
    updatedAt: at,
  };
}

/** A real process that holds the store lock until stopped, for the tests of what must wait for it. */
function spawnChildForExclusion(): { ready: Promise<void>; stop: () => void } {
  const barrierDir = join(stateDir, "exclusion-barrier");
  mkdirSync(barrierDir, { recursive: true });
  const child = spawn(["bun", STORE_CHILD], {
    env: {
      ...process.env,
      RAVI_STATE_DIR: stateDir,
      RAVI_CLOUD_AUTH_BACKEND: "file",
      RAVI_TEST_ROLE: "H",
      RAVI_TEST_BARRIER_DIR: barrierDir,
      RAVI_TEST_CREDENTIALS: "null",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const ready = (async () => {
    const deadline = Date.now() + 15_000;
    while (!existsSync(join(barrierDir, "H-holding"))) {
      if (Date.now() > deadline) throw new Error("the holder never took the lock");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  return { ready, stop: () => child.kill("SIGKILL") };
}

function client(url: string): ConsoleApiClient {
  return new ConsoleApiClient({ consoleUrl: url, actorContact: () => null });
}

beforeEach(() => {
  previousStateDir = process.env.RAVI_STATE_DIR;
  previousBackend = process.env.RAVI_CLOUD_AUTH_BACKEND;
  stateDir = mkdtempSync(join(tmpdir(), "ravi-cloud-refresh-race-"));
  process.env.RAVI_STATE_DIR = stateDir;
  process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
});

afterEach(() => {
  consoleServer?.stop();
  consoleServer = null;
  if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = previousStateDir;
  if (previousBackend === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
  else process.env.RAVI_CLOUD_AUTH_BACKEND = previousBackend;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("one Console login refresh per machine", () => {
  test("six processes holding the same login refresh it once and the login survives", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION, delayMs: 150 });
    const held = login(consoleServer.url, "refresh-0");
    writeCloudCredentials(held);
    const startAt = Date.now() + 1_500;
    const children = Array.from({ length: 6 }, () =>
      spawn(["bun", CHILD], {
        env: {
          ...process.env,
          RAVI_STATE_DIR: stateDir,
          RAVI_CLOUD_AUTH_BACKEND: "file",
          RAVI_TEST_HELD_CREDENTIALS: JSON.stringify(held),
          RAVI_TEST_START_AT: String(startAt),
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const outcomes = await Promise.all(
      children.map(async (child) => {
        const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
        await child.exited;
        const line = out.trim().split("\n").pop() ?? "";
        if (!line.startsWith("{")) throw new Error(`child printed no result: ${out} ${err}`);
        return JSON.parse(line) as { ok: boolean; refreshToken?: string; code?: string; message?: string };
      }),
    );

    // (the code of a process that failed is in the report: an intermittent failure under load says what it was)
    expect(outcomes.map((o) => ({ ok: o.ok, code: o.code, message: o.message }))).toEqual(
      Array.from({ length: 6 }, () => ({ ok: true, code: undefined, message: undefined })),
    );
    expect(new Set(outcomes.map((o) => o.refreshToken))).toEqual(new Set(["refresh-1"]));
    expect(consoleServer.refreshCalls()).toBe(1);
    expect(consoleServer.revoked()).toBe(false);
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-1");
    expect(readCloudLoginLost()).toBeNull();
    expect(existsSync(cloudRefreshLockPath())).toBe(false);
  }, 60_000);

  test("a holder with an old token adopts the newer stored login instead of revoking it", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION });
    const old = login(consoleServer.url, "refresh-0");
    writeCloudCredentials(old);
    // Another process refreshed long ago: the old token is now outside the race grace.
    const first = await refreshCredentialsForStore({
      client: client(consoleServer.url),
      credentials: old,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
    });
    consoleServer.expireRaceGrace();

    const adopted = await refreshCredentialsForStore({
      client: client(consoleServer.url),
      credentials: old,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
    });

    expect(adopted.refreshToken).toBe(first.refreshToken);
    expect(consoleServer.refreshCalls()).toBe(1);
    expect(consoleServer.revoked()).toBe(false);
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-1");
  });

  test("a renewal the Console accepted but answered unreadably keeps the login and never sends the rotated token again", async () => {
    consoleServer = startRotatingConsole({
      refreshToken: "refresh-0",
      installationId: INSTALLATION,
      unreadableAnswer: true,
    });
    const held = login(consoleServer.url, "refresh-0");
    writeCloudCredentials(held);

    const first = await refreshCredentialsForStore({
      client: client(consoleServer.url),
      credentials: held,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(first).toBeInstanceOf(RenewalAnswerUnreadableError);
    expect(consoleServer.refreshCalls()).toBe(1);
    // The Console rotated: the saved login is kept as it was, not removed as a refusal.
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
    const lost = readCloudLoginLost();
    expect(lost?.reason).toContain("HTTP 200");
    expect(lost?.reason).toContain("text/html");
    expect(lost?.reason).not.toContain("upstream");

    // After the race grace, sending the old token would revoke the session: the next renewal must not send it.
    consoleServer.expireRaceGrace();
    const second = await refreshCredentialsForStore({
      client: client(consoleServer.url),
      credentials: held,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(second).toBeInstanceOf(CloudAuthError);
    expect(consoleServer.refreshCalls()).toBe(1);
    expect(consoleServer.revoked()).toBe(false);
  });

  test("a refusal never deletes a newer login another process stored meanwhile", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION });
    const old = login(consoleServer.url, "refresh-0");
    const newer = { ...login(consoleServer.url, "refresh-9", "access-9"), accessTokenExpiresAt: null };
    let reads = 0;
    let deleted = 0;
    const result = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new CloudAuthError("AUTH_EXPIRED", "session revoked", { status: 401 });
        },
      } as unknown as ConsoleApiClient,
      credentials: old,
      // Before the refresh the store still has the old login; an older Ravi outside the lock writes the newer one during it.
      read: () => (reads++ === 0 ? old : newer),
      write: () => {},
      delete: () => {
        deleted += 1;
      },
      lock: (fn) => fn(),
      onLoginLost: () => {
        throw new Error("must not record a loss");
      },
    });
    expect(result.refreshToken).toBe("refresh-9");
    expect(deleted).toBe(0);
  });

  test("a refusal never deletes another login the operator stored meanwhile", async () => {
    const old = login("http://127.0.0.1:9", "refresh-0");
    // A new `ravi login` (another installation) landed while the old token was being refused.
    const other = { ...login("http://127.0.0.1:9", "refresh-other"), installationId: "inst-other" };
    let reads = 0;
    let deleted = 0;
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new CloudAuthError("AUTH_EXPIRED", "session revoked", { status: 401 });
        },
      } as unknown as ConsoleApiClient,
      credentials: old,
      read: () => (reads++ === 0 ? old : other),
      write: () => {},
      delete: () => {
        deleted += 1;
      },
      lock: (fn) => fn(),
      onLoginLost: () => {},
    }).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );
    expect(error?.code).toBe("AUTH_EXPIRED");
    expect(deleted).toBe(0);
  });

  test("B10: a late refusal for an account that is no longer the saved one removes nothing and records no loss", async () => {
    const old = login("http://127.0.0.1:9", "refresh-0");
    const other = {
      ...login("http://127.0.0.1:9", "refresh-other"),
      installationId: "inst-other",
      user: { id: "user-2", email: "b@example.test" },
    };
    writeCloudCredentials(old);
    writeCloudCredentials(other);
    let reads = 0;
    let deleted = 0;
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new CloudAuthError("AUTH_EXPIRED", "session revoked", { status: 401 });
        },
      } as unknown as ConsoleApiClient,
      credentials: old,
      read: () => (reads++ === 0 ? old : other),
      write: () => {},
      delete: () => {
        deleted += 1;
      },
      lock: (fn) => fn(),
    }).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );
    expect(error?.code).toBe("AUTH_EXPIRED");
    expect(deleted).toBe(0);
    // Account B is the saved login: nobody is asked to approve account A.
    expect(readCloudLoginLost()).toBeNull();
    expect(readCloudCredentials()?.user?.id).toBe("user-2");
  });

  test("B12: a failure to STORE the renewed login is not a refusal of the Console: nothing is deleted and no loss is recorded", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    let deleted = 0;
    const storeFailure = new CloudAuthError("AUTH_EXPIRED", "could not store", { retryable: false });
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => ({ ...held, accessToken: "access-new", refreshToken: "refresh-new" }),
      } as unknown as ConsoleApiClient,
      credentials: held,
      read: () => held,
      write: () => {
        throw storeFailure;
      },
      delete: () => {
        deleted += 1;
      },
      lock: (fn) => fn(),
    }).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );
    expect(error).toBe(storeFailure);
    expect(deleted).toBe(0);
    expect(readCloudLoginLost()).toBeNull();
  });

  test("a lost login is deleted, recorded for the owner, and says how to fix it", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION });
    const old = login(consoleServer.url, "refresh-0");
    writeCloudCredentials(old);
    // The Console already rotated past this token and the grace is over: it revokes.
    await refreshCredentialsForStore({
      client: client(consoleServer.url),
      credentials: old,
      write: () => {},
      delete: deleteCloudCredentials,
    });
    consoleServer.expireRaceGrace();

    const error = await refreshCredentialsForStore({
      client: client(consoleServer.url),
      credentials: old,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
    }).then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(CloudAuthError);
    const cloudError = error as CloudAuthError;
    expect(cloudError.code).toBe("AUTH_EXPIRED");
    expect(cloudError.retryable).toBe(false);
    expect(cloudError.message).toContain("approves a new login");
    expect(cloudError.message).not.toContain("terminal");
    expect(cloudError.message).toContain("Cause:");
    expect(readCloudCredentials()).toBeNull();
    const lost = readCloudLoginLost();
    expect(lost?.code).toBe("AUTH_EXPIRED");
    expect(lost?.userEmail).toBe("owner@example.test");
    expect(JSON.stringify(lost)).not.toContain("refresh-0");
  });

  test("several holders refused in turn are one loss, so the owner is told once", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION });
    const old = login(consoleServer.url, "refresh-0");
    writeCloudCredentials(old);
    await refreshCredentialsForStore({
      client: client(consoleServer.url),
      credentials: old,
      write: () => {},
      delete: deleteCloudCredentials,
    });
    consoleServer.expireRaceGrace();
    const refuse = () =>
      refreshCredentialsForStore({
        client: client(consoleServer!.url),
        credentials: old,
        write: writeCloudCredentials,
        delete: deleteCloudCredentials,
      }).catch(() => null);
    await refuse();
    const first = readCloudLoginLost();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // A second process that still held the login in memory is refused later.
    await refuse();
    const second = readCloudLoginLost();
    expect(first).not.toBeNull();
    expect(second?.id).toBe(first?.id);
    expect(second?.userId).toBe("user-1");
  });

  test("a lost login stored without its identity names the last known account", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION });
    // An earlier login of this machine named the account (any stored login with identity is remembered).
    rememberCloudIdentity(login(consoleServer.url, "refresh-old"));
    const anonymous = { ...login(consoleServer.url, "refresh-0"), user: null, organization: null };
    // The saved login (without identity) is what the refusal removes: nothing is recorded for a login that was not there.
    writeCloudCredentials(anonymous);
    await refreshCredentialsForStore({
      client: client(consoleServer.url),
      credentials: anonymous,
      write: () => {},
      delete: deleteCloudCredentials,
    });
    consoleServer.expireRaceGrace();
    await refreshCredentialsForStore({
      client: client(consoleServer.url),
      credentials: anonymous,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
    }).catch(() => null);
    const lost = readCloudLoginLost();
    expect(lost?.userId).toBe("user-1");
    expect(lost?.userEmail).toBe("owner@example.test");
  });

  test("a stored login remembers its account; one without identity keeps the last one", () => {
    writeCloudCredentials(login("http://127.0.0.1:9", "refresh-a"));
    expect(readCloudLastIdentity()?.userId).toBe("user-1");
    writeCloudCredentials({ ...login("http://127.0.0.1:9", "refresh-b"), user: null });
    expect(readCloudLastIdentity()?.userEmail).toBe("owner@example.test");
  });

  test("a new login removes the loss record", () => {
    writeCloudCredentials(login("http://127.0.0.1:9", "refresh-0"));
    deleteCloudCredentials();
    recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "test",
      consoleUrl: null,
      userEmail: null,
      organizationName: null,
    });
    expect(existsSync(cloudLoginLostPath())).toBe(true);
    writeCloudCredentials(login("http://127.0.0.1:9", "refresh-new"));
    expect(existsSync(cloudLoginLostPath())).toBe(false);
  });

  test("a login that names no account never clears the loss notice of a named account (CodeRabbit 5011707185)", () => {
    recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "test",
      consoleUrl: null,
      userId: "user-named",
      userEmail: "named@example.test",
      organizationName: null,
    });
    clearCloudLoginLostOfAccount(null);
    clearCloudLoginLostOfAccount({ id: null, email: null });
    expect(existsSync(cloudLoginLostPath())).toBe(true);
    clearCloudLoginLostOfAccount({ id: "user-named" });
    expect(existsSync(cloudLoginLostPath())).toBe(false);
  });

  test("recording a mark never replaces an unreadable file (it already holds every renewal), and a failed repair keeps it (CodeRabbit 5011707191, 5011707201)", () => {
    mkdirSync(join(uncertainRefreshPath(), ".."), { recursive: true });
    writeFileSync(uncertainRefreshPath(), "{not json", { mode: 0o600 });
    recordUncertainRefresh("refresh-x", Date.now());
    expect(readFileSync(uncertainRefreshPath(), "utf8")).toBe("{not json");
    expect(isRefreshUncertain("refresh-other")).toBe(true);
    // A repair whose write cannot happen leaves the original, not a hole in the holds.
    const dirPath = uncertainRefreshPath();
    rmSync(dirPath, { force: true });
    mkdirSync(dirPath);
    repairUnreadableUncertainRefresh(process.env, ["refresh-keep"]);
    expect(existsSync(dirPath)).toBe(true);
    rmSync(dirPath, { recursive: true, force: true });
  });

  test("the race answer of the Console is retryable and points at the stored login", async () => {
    const old = login("http://127.0.0.1:9", "refresh-0");
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new CloudAuthError("AUTH_PENDING", "already refreshed", { status: 409 });
        },
      } as unknown as ConsoleApiClient,
      credentials: old,
      read: () => old,
      write: () => {},
      delete: () => {
        throw new Error("must not delete on a race");
      },
      lock: (fn) => fn(),
    }).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );
    expect(error?.code).toBe("AUTH_PENDING");
    expect(error?.retryable).toBe(true);
    expect(error?.message).toContain("newest stored login");
  });

  test("a renewal that does not finish is a lost login for the owner, once, and is never sent again", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION, delayMs: 600 });
    const held = login(consoleServer.url, "refresh-0");
    writeCloudCredentials(held);
    const slowClient = new ConsoleApiClient({
      consoleUrl: consoleServer.url,
      timeoutMs: 150,
      actorContact: () => null,
    });
    const renew = () =>
      refreshCredentialsForStore({
        client: slowClient,
        credentials: held,
        write: writeCloudCredentials,
        delete: deleteCloudCredentials,
      }).then(
        () => null,
        (caught: unknown) => caught as CloudAuthError & { deferred?: boolean; purpose?: string },
      );

    const first = await renew();
    expect(first).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", purpose: "login_refresh", retryable: false });
    // The login stays stored (the Console may or may not have rotated it) and the owner is told: one loss, with the
    // account, no token, and a way out that is not a terminal.
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
    const lost = readCloudLoginLost();
    expect(lost).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", userEmail: "owner@example.test" });
    expect(JSON.stringify(lost)).not.toContain("refresh-0");
    expect(isRefreshUncertain("refresh-0")).toBe(true);

    const second = await renew();
    expect(second).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", deferred: true, retryable: false });
    expect(consoleServer.refreshCalls()).toBe(1);
    expect(readCloudLoginLost()?.id).toBe(lost?.id);

    // A new login removes the loss and is not held by the old token's record.
    writeCloudCredentials(login(consoleServer.url, "refresh-new", "access-new"));
    expect(readCloudLoginLost()).toBeNull();
    expect(isRefreshUncertain("refresh-new")).toBe(false);
  });

  test("a login stored while the renewal waited is kept: no record of the old token, no loss reported", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION, delayMs: 600 });
    const held = login(consoleServer.url, "refresh-0");
    const newer = login(consoleServer.url, "refresh-1", "access-1");
    writeCloudCredentials(held);
    let reads = 0;
    const slowClient = new ConsoleApiClient({
      consoleUrl: consoleServer.url,
      timeoutMs: 150,
      actorContact: () => null,
    });

    const result = await refreshCredentialsForStore({
      client: slowClient,
      credentials: held,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
      // The first read (before the send) still sees the old login; by the time the wait ended another process (or the
      // owner, approving a new login) had stored the newer one.
      read: () => {
        reads += 1;
        return reads === 1 ? held : newer;
      },
    });

    expect(result.refreshToken).toBe("refresh-1");
    expect(isRefreshUncertain("refresh-0")).toBe(false);
    expect(readCloudLoginLost()).toBeNull();
  });

  test("the memory of an unfinished renewal is per account: another login, its renewal and its logout forget nothing", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION, delayMs: 600 });
    const second = startRotatingConsole({ refreshToken: "refresh-b0", installationId: "inst-b", delayMs: 600 });
    try {
      const accountA = login(consoleServer.url, "refresh-0");
      const accountB = {
        ...login(second.url, "refresh-b0", "access-b0"),
        installationId: "inst-b",
        user: { id: "user-2", email: "b@example.test" },
      };
      const renew = (consoleUrl: string, held: CloudCredentials) =>
        refreshCredentialsForStore({
          client: new ConsoleApiClient({ consoleUrl, timeoutMs: 150, actorContact: () => null }),
          credentials: held,
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
        }).then(
          () => null,
          (caught: unknown) => caught as CloudAuthError & { deferred?: boolean },
        );

      // A: the renewal does not finish. Then the operator logs in as B, whose renewal does not finish either.
      writeCloudCredentials(accountA);
      expect(await renew(consoleServer.url, accountA)).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT" });
      writeCloudCredentials(accountB);
      expect(await renew(second.url, accountB)).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT" });
      // The second record did not replace the first: both are remembered, in the file and not only in memory.
      const stored = JSON.parse(readFileSync(uncertainRefreshPath(), "utf8")) as { entries: unknown[] };
      expect(stored.entries).toHaveLength(2);
      expect(isRefreshUncertain("refresh-0")).toBe(true);
      expect(isRefreshUncertain("refresh-b0")).toBe(true);

      // B logs out: A is the saved login again, and its renewal is still not sent (the Console saw one request).
      deleteCloudCredentials();
      expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
      const again = await renew(consoleServer.url, readCloudCredentials() as CloudCredentials);
      expect(again).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", deferred: true });
      expect(consoleServer.refreshCalls()).toBe(1);

      // A renewal that finishes for another token removes only its own entry.
      clearUncertainRefresh("refresh-b0");
      expect(isRefreshUncertain("refresh-b0")).toBe(false);
      expect(isRefreshUncertain("refresh-0")).toBe(true);
    } finally {
      second.stop();
    }
  });

  test("a store that cannot be read holds every renewal until a new login repairs it, and a write that fails still holds here", () => {
    const path = uncertainRefreshPath();
    recordUncertainRefresh("refresh-x", 1);
    expect(isRefreshUncertain("refresh-x")).toBe(true);
    expect(isRefreshUncertain("refresh-other")).toBe(false);

    // Unreadable is not "nothing remembered": it fails closed, for any token.
    writeFileSync(path, "{ not json");
    expect(isRefreshUncertain("refresh-other")).toBe(true);
    // A readable store is left alone by the repair; an unreadable one is removed.
    repairUnreadableUncertainRefresh();
    expect(existsSync(path)).toBe(false);
    expect(isRefreshUncertain("refresh-other")).toBe(false);
    recordUncertainRefresh("refresh-y", 2);
    repairUnreadableUncertainRefresh();
    expect(existsSync(path)).toBe(true);

    // The write cannot happen (the state directory sits under a plain file): it says so, and this process still holds.
    const blocker = join(stateDir, "plain-file");
    writeFileSync(blocker, "x");
    const env = { ...process.env, RAVI_STATE_DIR: join(blocker, "state") };
    expect(recordUncertainRefresh("refresh-z", 3, env)).toBe(false);
    expect(isRefreshUncertain("refresh-z", env)).toBe(true);
  });

  test("no clock takes part: an entry stamped long ago or far ahead holds the same", () => {
    recordUncertainRefresh("refresh-old", 0);
    recordUncertainRefresh("refresh-future", Date.now() + 10 * 365 * 86_400_000);
    expect(isRefreshUncertain("refresh-old")).toBe(true);
    expect(isRefreshUncertain("refresh-future")).toBe(true);
  });

  test("a process holding another account's login does not report a lost login while a different account is the saved one", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION, delayMs: 600 });
    const accountA = login(consoleServer.url, "refresh-0");
    const accountB = {
      ...login(consoleServer.url, "refresh-b0", "access-b0"),
      user: { id: "user-2", email: "b@example.test" },
    };
    writeCloudCredentials(accountA);
    writeCloudCredentials(accountB);
    expect(readCloudCredentials()?.user?.id).toBe("user-2");
    const slowClient = new ConsoleApiClient({
      consoleUrl: consoleServer.url,
      timeoutMs: 150,
      actorContact: () => null,
    });

    const error = await refreshCredentialsForStore({
      client: slowClient,
      credentials: accountA,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
    }).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );

    // The caller still gets the interruption and the old token stays on hold, but no loss is recorded for the owner
    // (no approval link for account A while B works), and the active login is still B.
    expect(error).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT" });
    expect(isRefreshUncertain("refresh-0")).toBe(true);
    expect(readCloudLoginLost()).toBeNull();
    expect(readCloudCredentials()?.user?.id).toBe("user-2");
  });

  test("a loss recorded just before another login was stored is taken back", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION, delayMs: 600 });
    const held = login(consoleServer.url, "refresh-0");
    const newer = login(consoleServer.url, "refresh-1", "access-1");
    writeCloudCredentials(held);
    let reads = 0;
    const slowClient = new ConsoleApiClient({
      consoleUrl: consoleServer.url,
      timeoutMs: 150,
      actorContact: () => null,
    });

    const error = await refreshCredentialsForStore({
      client: slowClient,
      credentials: held,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
      // The first two reads (before the send, and after the wait) still see the old login, so the loss is recorded; the
      // third (after the record) sees the login another process stored in that gap, and the record is taken back.
      read: () => {
        reads += 1;
        return reads <= 2 ? held : newer;
      },
    }).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );

    expect(error).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT" });
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(readCloudLoginLost()).toBeNull();
  });

  test("B10: the loss of an account that logged out does not stand in for the account that is saved again", async () => {
    consoleServer = startRotatingConsole({ refreshToken: "refresh-0", installationId: INSTALLATION, delayMs: 600 });
    const second = startRotatingConsole({ refreshToken: "refresh-b0", installationId: "inst-b", delayMs: 600 });
    try {
      const accountA = login(consoleServer.url, "refresh-0");
      const accountB = {
        ...login(second.url, "refresh-b0", "access-b0"),
        installationId: "inst-b",
        user: { id: "user-2", email: "b@example.test" },
      };
      const renew = (url: string, held: CloudCredentials) =>
        refreshCredentialsForStore({
          client: new ConsoleApiClient({ consoleUrl: url, timeoutMs: 150, actorContact: () => null }),
          credentials: held,
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
        }).then(
          () => null,
          (caught: unknown) => caught as CloudAuthError,
        );

      // A is saved; the operator logs in as B (B is active), and B's renewal does not finish: B's loss is recorded.
      writeCloudCredentials(accountA);
      writeCloudCredentials(accountB);
      await renew(second.url, accountB);
      expect(readCloudLoginLost()).toMatchObject({ userEmail: "b@example.test" });

      // B logs out before the next sweep: its loss ends with it, and A is the saved login again.
      deleteCloudCredentials();
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
      expect(readCloudLoginLost()).toBeNull();

      // A's own renewal then does not finish: the record is A's (no approval is asked of B).
      await renew(consoleServer.url, readCloudCredentials() as CloudCredentials);
      expect(readCloudLoginLost()).toMatchObject({ userEmail: "owner@example.test" });
    } finally {
      second.stop();
    }
  });

  test("B10: a record of another account is replaced by the loss of the account that matters, and the same account keeps one", () => {
    const base = { code: "AUTH_EXPIRED", reason: "r", consoleUrl: "https://c.test", organizationName: null };
    // The same instant for both accounts: they are still two episodes (the account is part of the id).
    const at = "2026-12-22T00:00:00.000Z";
    const first = recordCloudLoginLost({ ...base, at, userId: "user-1", userEmail: "a@example.test" });
    expect(recordCloudLoginLost({ ...base, at, userId: "user-1", userEmail: "a@example.test" }).id).toBe(first.id);
    const other = recordCloudLoginLost({ ...base, at, userId: "user-2", userEmail: "b@example.test" });
    expect(other.id).not.toBe(first.id);
    expect(readCloudLoginLost()).toMatchObject({ userEmail: "b@example.test" });
  });

  test("B5: every saved login keeps its entry, whatever the others did, and a new process still holds it", () => {
    recordUncertainRefresh("refresh-keep", 1);
    // Forty other logins' renewals did not finish over time; only "refresh-keep" and the current one are still saved.
    for (let n = 0; n < 40; n += 1) {
      recordUncertainRefresh(`refresh-gone-${n}`, 10 + n, process.env, ["refresh-keep", `refresh-gone-${n}`]);
    }
    const stored = JSON.parse(readFileSync(uncertainRefreshPath(), "utf8")) as { entries: unknown[] };
    // The old ones that no saved login holds are gone; the live one and the newest remain (no cap by arrival order).
    expect(stored.entries).toHaveLength(2);
    forgetProcessMemoryForTests();
    expect(isRefreshUncertain("refresh-keep")).toBe(true);
    expect(isRefreshUncertain("refresh-gone-0")).toBe(false);
  });

  test("B5: every saved login keeps its entry at 255, 256 and 257 saved logins (the cap never drops a live one)", () => {
    for (const count of [255, 256, 257]) {
      resetUncertainRefreshForTests();
      const tokens: string[] = [];
      for (let n = 0; n < count; n += 1) {
        tokens.push(`refresh-live-${count}-${n}`);
        // The list of saved logins holds every token recorded so far: all of them are live.
        recordUncertainRefresh(tokens[n]!, n, process.env, tokens);
      }
      forgetProcessMemoryForTests();
      const stored = JSON.parse(readFileSync(uncertainRefreshPath(), "utf8")) as { entries: unknown[] };
      expect(stored.entries).toHaveLength(count);
      expect(isRefreshUncertain(tokens[0]!)).toBe(true);
      expect(isRefreshUncertain(tokens[count - 1]!)).toBe(true);
    }
  });

  test("B5: with no list of saved logins nothing is pruned, 31, 32 and 33 entries alike", () => {
    for (const count of [31, 32, 33]) {
      resetUncertainRefreshForTests();
      for (let n = 0; n < count; n += 1) recordUncertainRefresh(`refresh-${count}-${n}`, n);
      forgetProcessMemoryForTests();
      expect(isRefreshUncertain(`refresh-${count}-0`)).toBe(true);
      expect(isRefreshUncertain(`refresh-${count}-${count - 1}`)).toBe(true);
    }
  });

  test("B5: without a list of saved logins a full file never loses an entry to a new one: the new one is held in this process and reported", () => {
    const path = uncertainRefreshPath();
    mkdirSync(join(path, ".."), { recursive: true });
    const entries = Array.from({ length: 4095 }, (_, n) => ({ tokenHash: `old-${n}`, at: n }));
    writeFileSync(path, JSON.stringify({ version: 2, entries }));
    // 4096th: fits.
    expect(recordUncertainRefresh("refresh-4096", 4096)).toBe(true);
    // 4097th: not written (it would drop a mark that may be live), held here only, and said so.
    expect(recordUncertainRefresh("refresh-4097", 4097)).toBe(false);
    const stored = JSON.parse(readFileSync(path, "utf8")) as { entries: Array<{ tokenHash: string }> };
    expect(stored.entries).toHaveLength(4096);
    expect(stored.entries[0]?.tokenHash).toBe("old-0");
    expect(isRefreshUncertain("refresh-4097")).toBe(true);
    // A cold reader (another process) does not know the 4097th: the limit of a best-effort file, declared.
    forgetProcessMemoryForTests();
    expect(isRefreshUncertain("refresh-4097")).toBe(false);
    expect(isRefreshUncertain("refresh-4096")).toBe(true);
  });

  test("B10: a refusal of the login that was active when the renewal began does not remove a login saved meanwhile", async () => {
    const old = login("http://127.0.0.1:9", "refresh-0");
    const other = {
      ...login("http://127.0.0.1:9", "refresh-other"),
      installationId: "inst-other",
      user: { id: "user-2", email: "b@example.test" },
    };
    writeCloudCredentials(old);
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          // Another process saves B while the renewal of A is in flight (a `ravi login` as B).
          writeCloudCredentials(other);
          throw new CloudAuthError("AUTH_EXPIRED", "session revoked", { status: 401 });
        },
      } as unknown as ConsoleApiClient,
      credentials: old,
      // The read before the removal still says A (a stale read); by the time the removal runs, B is the active login (the
      // real store and the real default removal decide, inside the store lock).
      read: () => old,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
      lock: (fn) => fn(),
    }).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );
    expect(error?.code).toBe("AUTH_EXPIRED");
    // B stays the active login and nothing was recorded for A (A was not what was removed).
    expect(readCloudCredentials()?.user?.id).toBe("user-2");
    expect(readCloudLoginLost()).toBeNull();
  });

  test("B14: a 401 whose body does not come is the expired access it almost always is: it renews in the same attempt, as if the body had arrived", async () => {
    const server = serve({
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("{"));
              await new Promise((resolve) => setTimeout(resolve, 600));
              controller.close();
            },
          }),
          { status: 401 },
        );
      },
    });
    try {
      const consoleUrl = `http://127.0.0.1:${server.port}`;
      const client = new ConsoleApiClient({ consoleUrl, timeoutMs: 150, actorContact: () => null });
      const error = await client.me("access-x").then(
        () => null,
        (caught: unknown) => caught as CloudAuthError,
      );
      // The refusal says AUTH_EXPIRED (so the bridge renews), not the interruption of a request nobody answered and not
      // AUTH_REQUIRED (which no renewal would fix).
      expect(error?.code).toBe("AUTH_EXPIRED");
      expect(isConsoleRequestInterruptedError(error)).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("a kept renewal is stored only while the saved login is still the one it renews, decided inside the store lock: a logout between the look and the write is never written over", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    rememberUnstoredRenewal("refresh-0", renewed);
    recordUncertainRefresh("refresh-0", 1);
    // The look at the start sees the login; by the time the store runs the check inside its lock, the operator has logged out.
    let looks = 0;
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new Error("must not renew");
        },
      } as unknown as ConsoleApiClient,
      credentials: held,
      read: () => (looks++ === 0 ? held : null),
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
      lock: (fn) => fn(),
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(isConsoleRequestInterruptedError(error)).toBe(true);
    // Nothing of the kept renewal reached the store: the saved login is still the old one (the logout was simulated by the read).
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
    expect(unstoredRenewalOf("refresh-0")).toBeUndefined();
  });

  test("COR-N1 (c): a legacy login file with an unopenable lock file does not make a read throw; the migration is left for the next call", () => {
    const legacy = login("http://127.0.0.1:9", "refresh-legacy");
    mkdirSync(getCloudAuthDir(), { recursive: true, mode: 0o700 });
    const legacyPath = join(getCloudAuthDir(), "credentials.json");
    writeFileSync(legacyPath, `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
    const lockPath = join(getCloudAuthDir(), "store.lock");
    rmSync(lockPath, { force: true });
    mkdirSync(lockPath);
    try {
      expect(() => readCloudCredentials()).not.toThrow();
      // COR-N4: no login is read until the migration runs (the commands act as logged out), and nothing was migrated without the lock.
      expect(readCloudCredentials()).toBeNull();
      expect(existsSync(legacyPath)).toBe(true);
      // The writes and removals refuse meanwhile (nothing is lost, the legacy file stays), and each says what is wrong.
      expect(() => writeCloudCredentials(login("http://127.0.0.1:9", "refresh-other"))).toThrow(
        /lock file of the saved logins/,
      );
      expect(() => deleteCloudCredentials()).toThrow();
      expect(existsSync(legacyPath)).toBe(true);
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }
    // With the lock file usable again, the next read migrates it.
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-legacy");
  });

  test("COR-N3: a kept renewal whose writer decides not to store it again stays kept and the consumed token stays held back (the daemon, another account active between two renewals)", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    rememberUnstoredRenewal("refresh-0", renewed);
    recordUncertainRefresh("refresh-0", 1);
    try {
      const fresh = await refreshCredentialsForStore({
        client: {
          refresh: async () => {
            throw new Error("must not renew");
          },
        } as unknown as ConsoleApiClient,
        credentials: held,
        read: () => readCloudCredentials(),
        write: () => RENEWAL_NOT_WRITTEN,
        delete: deleteCloudCredentials,
        lock: (fn) => fn(),
      });
      expect(fresh.refreshToken).toBe("refresh-1");
      expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
      // Not stored, so neither forgotten nor unmarked.
      expect(unstoredRenewalOf("refresh-0")).toBeDefined();
      expect(isRefreshUncertain("refresh-0")).toBe(true);
    } finally {
      forgetUnstoredRenewal("refresh-0");
    }
  });

  test("SEG-N26: a lock file that cannot be opened after the Console rotated the token does not lose the renewal: it is kept in this process and the error is the retryable one", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    // A directory where the lock file should be, after the login was saved: every later write fails to open the lock.
    const lockPath = join(getCloudAuthDir(), "store.lock");
    try {
      const error = await refreshCredentialsForStore({
        client: {
          // The lock file opened when the renewal was sent and stops opening by the time its result is written.
          refresh: async () => {
            rmSync(lockPath, { force: true });
            mkdirSync(lockPath);
            return renewed;
          },
        } as unknown as ConsoleApiClient,
        credentials: held,
        read: () => readCloudCredentials(),
        write: writeCloudCredentials,
        delete: deleteCloudCredentials,
        lock: (fn) => fn(),
      }).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CloudAuthError);
      expect(keepsQueuedAttempt(error)).toBe(true);
      // The rotated login is not lost: it waits in this process for the next try.
      expect(unstoredRenewalOf<CloudCredentials>("refresh-0")?.refreshToken).toBe("refresh-1");
      // COR-N1: the mark of the consumed token still reaches the disk (additively, without the lock it could not open), so
      // another process that reads the file does not send the old token again.
      forgetProcessMemoryForTests();
      expect(isRefreshUncertain("refresh-0")).toBe(true);
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
      forgetUnstoredRenewal("refresh-0");
    }
  });

  test("COR-N3 (9d10010): a one-shot command whose renewal was accepted but not saved (EIO) says what happens if it ends before the next try; the next command is held, sends nothing, and the owner is told", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    let sent = 0;
    const client = {
      refresh: async () => {
        sent += 1;
        return renewed;
      },
    } as unknown as ConsoleApiClient;
    const input = {
      client,
      credentials: held,
      read: () => readCloudCredentials(),
      write: () => {
        throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      },
      delete: deleteCloudCredentials,
      lock: <T>(fn: () => Promise<T>) => fn(),
    };
    const first = await refreshCredentialsForStore(input).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );
    expect(first).toBeInstanceOf(CloudAuthError);
    expect(keepsQueuedAttempt(first)).toBe(true);
    // The message tells the truth about a command that ends here.
    expect(first?.message).toContain("if this command ends before then, a new login is needed");
    // The process ends (its memory is gone): the next command finds the mark of the consumed token on the disk.
    forgetProcessMemoryForTests();
    const second = await refreshCredentialsForStore(input).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(sent).toBe(1);
    expect(isConsoleRequestInterruptedError(second)).toBe(true);
    // And the owner is told, with the approval link, once (the loss is recorded).
    expect(readCloudLoginLost()).not.toBeNull();
  });

  test("COR-N5: a lock file that cannot be opened BEFORE the renewal: nothing is sent, the login is untouched, nothing is marked or reported as lost, and the queued attempt is kept", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    writeCloudCredentials(held);
    const lockPath = join(getCloudAuthDir(), "store.lock");
    rmSync(lockPath, { force: true });
    mkdirSync(lockPath);
    let sent = 0;
    try {
      const error = await refreshCredentialsForStore({
        client: {
          refresh: async () => {
            sent += 1;
            return { ...held, refreshToken: "refresh-1" };
          },
        } as unknown as ConsoleApiClient,
        credentials: held,
        read: () => readCloudCredentials(),
        write: writeCloudCredentials,
        delete: deleteCloudCredentials,
        lock: (fn) => fn(),
      }).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(sent).toBe(0);
      expect(error).toBeInstanceOf(CloudAuthError);
      expect(error).toMatchObject({ code: "SERVER_UNAVAILABLE", retryable: true });
      expect(keepsQueuedAttempt(error)).toBe(true);
      expect(isRefreshUncertain("refresh-0")).toBe(false);
      expect(readCloudLoginLost()).toBeNull();
      expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }
  });

  test("COR-N1 (the order): a store exclusion that throws never takes the rotated renewal with it: it is kept and the error is the retryable one", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    const original = currentStoreExclusionForTests();
    setStoreExclusion(() => {
      throw new Error("the exclusion itself failed");
    });
    try {
      const error = await refreshCredentialsForStore({
        client: { refresh: async () => renewed } as unknown as ConsoleApiClient,
        credentials: held,
        read: () => readCloudCredentials(),
        write: () => {
          throw new CloudAuthError("SERVER_UNAVAILABLE", "store busy", { retryable: true });
        },
        delete: deleteCloudCredentials,
        lock: (fn) => fn(),
      }).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CloudAuthError);
      expect(keepsQueuedAttempt(error)).toBe(true);
      expect(unstoredRenewalOf<CloudCredentials>("refresh-0")?.refreshToken).toBe("refresh-1");
    } finally {
      if (original) setStoreExclusion(original);
      forgetUnstoredRenewal("refresh-0");
    }
  });

  test("5012292959: a kept renewal whose storing fails again for a busy store keeps the queued attempt (same as the first failure)", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    rememberUnstoredRenewal("refresh-0", renewed);
    recordUncertainRefresh("refresh-0", 1);
    const holder = acquireKernelLock(join(getCloudAuthDir(), "store.lock"), 1000);
    const previousWait = process.env.RAVI_CLOUD_AUTH_LOCK_WAIT_MS;
    process.env.RAVI_CLOUD_AUTH_LOCK_WAIT_MS = "100";
    try {
      expect(holder).not.toBeNull();
      const error = await refreshCredentialsForStore({
        client: {
          refresh: async () => {
            throw new Error("must not renew");
          },
        } as unknown as ConsoleApiClient,
        credentials: held,
        read: () => readCloudCredentials(),
        write: writeCloudCredentials,
        delete: deleteCloudCredentials,
        lock: (fn) => fn(),
      }).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CloudAuthError);
      // The queued upload waits for the credentials; it did not fail, so its attempt is not spent.
      expect(keepsQueuedAttempt(error)).toBe(true);
      // The renewal is still kept for the next try.
      expect(unstoredRenewalOf("refresh-0")).toBeDefined();
    } finally {
      holder?.release();
      if (previousWait === undefined) delete process.env.RAVI_CLOUD_AUTH_LOCK_WAIT_MS;
      else process.env.RAVI_CLOUD_AUTH_LOCK_WAIT_MS = previousWait;
      forgetUnstoredRenewal("refresh-0");
    }
  });

  test("a legacy login file does not make the renewal check wait for the lock the write itself holds", async () => {
    const legacy = login("http://127.0.0.1:9", "refresh-legacy");
    const { getCloudCredentialsPath } = await import("./storage.js");
    const { chmodSync, mkdirSync: mkdir } = await import("node:fs");
    const { dirname } = await import("node:path");
    mkdir(dirname(getCloudCredentialsPath()), { recursive: true, mode: 0o700 });
    writeFileSync(getCloudCredentialsPath(), `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
    chmodSync(getCloudCredentialsPath(), 0o600);
    const previousWait = process.env.RAVI_CLOUD_AUTH_LOCK_WAIT_MS;
    process.env.RAVI_CLOUD_AUTH_LOCK_WAIT_MS = "3000";
    try {
      const started = Date.now();
      let seen: string | undefined;
      writeCloudCredentials({ ...legacy, refreshToken: "refresh-next" }, process.env, {
        validate: () => {
          seen = readCloudCredentials()?.refreshToken;
        },
      });
      // The check read the migrated login at once; it did not queue behind the lock this call holds.
      expect(seen).toBe("refresh-legacy");
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      if (previousWait === undefined) delete process.env.RAVI_CLOUD_AUTH_LOCK_WAIT_MS;
      else process.env.RAVI_CLOUD_AUTH_LOCK_WAIT_MS = previousWait;
    }
  });

  test("N24: a writer that decides not to store a renewal on purpose leaves it kept and the consumed token marked; the same for a kept renewal", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    const fresh = await refreshCredentialsForStore({
      client: { refresh: async () => renewed } as unknown as ConsoleApiClient,
      credentials: held,
      read: () => readCloudCredentials(),
      write: () => RENEWAL_NOT_WRITTEN,
      delete: deleteCloudCredentials,
      lock: (fn) => fn(),
    });
    // The caller still gets the renewal for its own call; the store holds nothing of it; it is kept and the old token is held back.
    expect(fresh.refreshToken).toBe("refresh-1");
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
    expect(unstoredRenewalOf("refresh-0")).toBeDefined();
    expect(isRefreshUncertain("refresh-0")).toBe(true);
    // Later, with the writer storing again, the kept renewal is stored and the marks go.
    const stored = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new Error("must not renew");
        },
      } as unknown as ConsoleApiClient,
      credentials: held,
      read: () => readCloudCredentials(),
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
      lock: (fn) => fn(),
    });
    expect(stored.refreshToken).toBe("refresh-1");
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-1");
    expect(unstoredRenewalOf("refresh-0")).toBeUndefined();
    expect(isRefreshUncertain("refresh-0")).toBe(false);
  });

  test("N16: a logout that completes between the look and the write of a kept renewal is NOT undone (a real logout, the stores read again)", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    rememberUnstoredRenewal("refresh-0", renewed);
    recordUncertainRefresh("refresh-0", 1);
    let looks = 0;
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new Error("must not renew");
        },
      } as unknown as ConsoleApiClient,
      credentials: held,
      // The first look (before the lock) sees the saved login; right after it the operator's `ravi logout` runs to the end,
      // with the real store and the real removal; the check the store makes inside its lock reads the stores again.
      read: () => {
        looks += 1;
        const saved = readCloudCredentials();
        if (looks === 1) deleteCloudCredentials();
        return saved;
      },
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
      lock: (fn) => fn(),
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(isConsoleRequestInterruptedError(error)).toBe(true);
    // Logged out stays logged out, whichever store is read again.
    expect(readCloudCredentials()).toBeNull();
    expect(readCloudCredentialsForUser("user-1")).toBeNull();
    expect(existsSync(join(getCloudAuthDir(), "users", "user-1", "credentials.json"))).toBe(false);
    expect(existsSync(join(getCloudAuthDir(), "active.json"))).toBe(false);
    expect(unstoredRenewalOf("refresh-0")).toBeUndefined();
  });

  test("N16 (second part): a wrapper around the store writer that forwards the options keeps the check inside the lock, whatever function it is (the daemon's writer)", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    rememberUnstoredRenewal("refresh-0", renewed);
    recordUncertainRefresh("refresh-0", 1);
    let insideLock = false;
    let optionsSeen = false;
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new Error("must not renew");
        },
      } as unknown as ConsoleApiClient,
      credentials: held,
      // Every look sees the saved login; the operator's real logout lands after the pre-check, right when the writer starts
      // (the point the identity-based check never covered). Only a check run INSIDE the lock sees it.
      read: () => readCloudCredentials(),
      write: (credentials, env, options) => {
        optionsSeen = options?.validate !== undefined;
        deleteCloudCredentials();
        writeCloudCredentials(credentials, env ?? process.env, {
          ...options,
          validate: () => {
            insideLock = true;
            options?.validate?.();
          },
        });
      },
      delete: deleteCloudCredentials,
      lock: (fn) => fn(),
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(optionsSeen).toBe(true);
    expect(insideLock).toBe(true);
    expect(isConsoleRequestInterruptedError(error)).toBe(true);
    expect(readCloudCredentials()).toBeNull();
    expect(existsSync(join(getCloudAuthDir(), "active.json"))).toBe(false);
    expect(unstoredRenewalOf("refresh-0")).toBeUndefined();
  });

  test("N16 (second part): a legitimate kept renewal is still stored through a wrapper that forwards the options", async () => {
    const held = login("http://127.0.0.1:9", "refresh-0");
    const renewed = { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
    writeCloudCredentials(held);
    rememberUnstoredRenewal("refresh-0", renewed);
    recordUncertainRefresh("refresh-0", 1);
    const result = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new Error("must not renew");
        },
      } as unknown as ConsoleApiClient,
      credentials: held,
      read: () => readCloudCredentials(),
      write: (credentials, env, options) => writeCloudCredentials(credentials, env ?? process.env, options),
      delete: deleteCloudCredentials,
      lock: (fn) => fn(),
    });
    expect(result.refreshToken).toBe("refresh-1");
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-1");
    expect(isRefreshUncertain("refresh-0")).toBe(false);
  });

  test("N20 (recording): a loss that names nothing never replaces the record of a named account; a loss of ANOTHER account does", () => {
    const named = recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "named",
      consoleUrl: "https://c.test",
      userId: "user-named",
      userEmail: "named@example.test",
      organizationName: null,
    });
    const again = recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "nameless",
      consoleUrl: "https://c.test",
      userEmail: null,
      organizationName: null,
    });
    expect(again.id).toBe(named.id);
    expect(readCloudLoginLost()).toMatchObject({ userId: "user-named", reason: "named" });
    const other = recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "other",
      consoleUrl: "https://c.test",
      userId: "user-other",
      userEmail: "other@example.test",
      organizationName: null,
    });
    expect(other.id).not.toBe(named.id);
    expect(readCloudLoginLost()).toMatchObject({ userId: "user-other" });
  });

  test("COR-N5: a record that names nobody gives way to a loss that names an account (the only one that can get a link); two losses that name nobody keep the first; an id and an email that cannot be told apart: the newer replaces", () => {
    const nobody = recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "nobody",
      consoleUrl: "https://c.test",
      userEmail: null,
      organizationName: null,
    });
    const second = recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "also nobody",
      consoleUrl: "https://c.test",
      userEmail: null,
      organizationName: null,
    });
    expect(second.id).toBe(nobody.id);
    const named = recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "named",
      consoleUrl: "https://c.test",
      userId: "user-named",
      userEmail: null,
      organizationName: null,
    });
    expect(named.id).not.toBe(nobody.id);
    expect(readCloudLoginLost()).toMatchObject({ userId: "user-named", reason: "named" });
    const byEmailOnly = recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "email only",
      consoleUrl: "https://c.test",
      userEmail: "someone@example.test",
      organizationName: null,
    });
    expect(byEmailOnly.id).not.toBe(named.id);
    expect(readCloudLoginLost()).toMatchObject({ userEmail: "someone@example.test", reason: "email only" });
  });

  test("N20 (clearing): a login stored with no account never clears the notice of a named account, and one of that account does", () => {
    recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "named",
      consoleUrl: "https://c.test",
      userId: "user-1",
      userEmail: "owner@example.test",
      organizationName: null,
    });
    const nameless = { ...login("https://c.test", "refresh-n"), user: undefined } as unknown as CloudCredentials;
    writeCloudCredentials(nameless);
    expect(existsSync(cloudLoginLostPath())).toBe(true);
    writeCloudCredentials(login("https://c.test", "refresh-same"));
    expect(existsSync(cloudLoginLostPath())).toBe(false);
  });

  test("N19: when the store lock does not come, a removal does nothing (a mark and a notice stay) and a new mark is written additively, never pruning the others", async () => {
    recordUncertainRefresh("refresh-kept", 1);
    const episode = recordCloudLoginLost({
      code: "AUTH_EXPIRED",
      reason: "r",
      consoleUrl: null,
      userId: "user-1",
      userEmail: null,
      organizationName: null,
    });
    const holder = spawnChildForExclusion();
    await holder.ready;
    const waited = process.env[STORE_WRITE_LOCK_WAIT_ENV];
    process.env[STORE_WRITE_LOCK_WAIT_ENV] = "150";
    try {
      // Removals do nothing without the lock (held a little longer, never released early).
      clearUncertainRefresh("refresh-kept");
      clearCloudLoginLostIf(episode.id);
      forgetProcessMemoryForTests();
      expect(isRefreshUncertain("refresh-kept")).toBe(true);
      expect(readCloudLoginLost()?.id).toBe(episode.id);
      // A new mark reaches the file (a restart must still not send the token) and the old one stays; with a list of the saved
      // logins that excludes the old one, a locked write would prune it and the unlocked one does not.
      expect(recordUncertainRefresh("refresh-new", 2, process.env, ["refresh-new"])).toBe(true);
      forgetProcessMemoryForTests();
      expect(isRefreshUncertain("refresh-new")).toBe(true);
      expect(isRefreshUncertain("refresh-kept")).toBe(true);
    } finally {
      if (waited === undefined) delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
      else process.env[STORE_WRITE_LOCK_WAIT_ENV] = waited;
      holder.stop();
    }
  });

  test("N19: without a file of marks, clearing one does not even ask for the store lock", async () => {
    const holder = spawnChildForExclusion();
    await holder.ready;
    const waited = process.env[STORE_WRITE_LOCK_WAIT_ENV];
    process.env[STORE_WRITE_LOCK_WAIT_ENV] = "2000";
    try {
      const started = Date.now();
      clearUncertainRefresh("refresh-nothing");
      expect(Date.now() - started).toBeLessThan(500);
    } finally {
      if (waited === undefined) delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
      else process.env[STORE_WRITE_LOCK_WAIT_ENV] = waited;
      holder.stop();
    }
  });

  test("N18: a 401 whose body does not come, on the renewal itself, is the same as a refused renewal: the login is removed, the loss is recorded, and the error is the loss", async () => {
    const stalled = serve({
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("{"));
              await new Promise((resolve) => setTimeout(resolve, 600));
              controller.close();
            },
          }),
          { status: 401 },
        );
      },
    });
    try {
      const url = `http://127.0.0.1:${stalled.port}`;
      const held = login(url, "refresh-0");
      writeCloudCredentials(held);
      const error = await refreshCredentialsForStore({
        client: new ConsoleApiClient({ consoleUrl: url, timeoutMs: 150, actorContact: () => null }),
        credentials: held,
        write: writeCloudCredentials,
        delete: deleteCloudCredentials,
      }).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CloudAuthError);
      expect(isConsoleRequestInterruptedError(error)).toBe(false);
      // Final state of the login: removed (the refused one), with the loss recorded for the owner.
      expect(readCloudCredentials()).toBeNull();
      expect(readCloudLoginLost()).toMatchObject({ userId: "user-1" });
    } finally {
      await stalled.stop(true);
    }
  });

  test("an unreadable uncertain-renewal file is repaired by saving another account without releasing the held renewal of the first", () => {
    writeCloudCredentials(login("https://c.test", "refresh-a"));
    mkdirSync(join(getCloudAuthDir()), { recursive: true });
    writeFileSync(uncertainRefreshPath(), "not json");
    expect(isRefreshUncertain("refresh-a")).toBe(true);
    // Account B is saved: its login is new, the file is readable again, and A's token is STILL held (it needs its own new login).
    writeCloudCredentials({ ...login("https://c.test", "refresh-b"), user: { id: "user-2", email: "b@example.test" } });
    forgetProcessMemoryForTests();
    expect(isRefreshUncertain("refresh-a")).toBe(true);
    expect(isRefreshUncertain("refresh-b")).toBe(false);
    JSON.parse(readFileSync(uncertainRefreshPath(), "utf8"));
  });

  test("the record of a loss and the marks of a held renewal wait for the store lock (one step with its other writers)", async () => {
    const holder = spawnChildForExclusion();
    await holder.ready;
    const waited = process.env[STORE_WRITE_LOCK_WAIT_ENV];
    process.env[STORE_WRITE_LOCK_WAIT_ENV] = "400";
    try {
      const started = Date.now();
      expect(recordUncertainRefresh("refresh-x", 1)).toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      const startedLoss = Date.now();
      recordCloudLoginLost({
        code: "AUTH_EXPIRED",
        reason: "r",
        consoleUrl: null,
        userId: "user-1",
        userEmail: null,
        organizationName: null,
      });
      expect(Date.now() - startedLoss).toBeGreaterThanOrEqual(300);
    } finally {
      if (waited === undefined) delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
      else process.env[STORE_WRITE_LOCK_WAIT_ENV] = waited;
      holder.stop();
    }
  });

  test("a refusal that finds the store busy for its whole wait still owes the owner the loss notice: the saved login is the refused one and nothing replaced it", async () => {
    const old = login("http://127.0.0.1:9", "refresh-0");
    writeCloudCredentials(old);
    const holder = spawnChildForExclusion();
    await holder.ready;
    const waited = process.env[STORE_WRITE_LOCK_WAIT_ENV];
    process.env[STORE_WRITE_LOCK_WAIT_ENV] = "200";
    try {
      const error = await refreshCredentialsForStore({
        client: {
          refresh: async () => {
            throw new CloudAuthError("AUTH_EXPIRED", "session revoked", { status: 401 });
          },
        } as unknown as ConsoleApiClient,
        credentials: old,
        write: writeCloudCredentials,
        delete: deleteCloudCredentials,
        lock: (fn) => fn(),
      }).then(
        () => null,
        (caught: unknown) => caught as CloudAuthError,
      );
      expect(error?.code).toBe("AUTH_EXPIRED");
      // Not removed (the store was busy) and not replaced: the notice is recorded for the owner anyway.
      expect(readCloudLoginLost()?.userEmail).toBe("owner@example.test");
      expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
    } finally {
      if (waited === undefined) delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
      else process.env[STORE_WRITE_LOCK_WAIT_ENV] = waited;
      holder.stop();
    }
  });

  test("B10 (Codex): a refusal that found the store busy records no notice if, under the lock that records it, the saved login is no longer the refused one (a new login of the account landed in the second wait)", async () => {
    const old = login("http://127.0.0.1:9", "refresh-0");
    writeCloudCredentials(old);
    let reads = 0;
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new CloudAuthError("AUTH_EXPIRED", "session revoked", { status: 401 });
        },
      } as unknown as ConsoleApiClient,
      credentials: old,
      // The first looks still see the refused login (so the removal is tried and finds the store busy); the look made inside the
      // lock that records the notice sees the new login of the same account.
      read: () => {
        reads += 1;
        return reads <= 2 ? old : login("http://127.0.0.1:9", "refresh-new");
      },
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
      deleteIfHolding: () => "busy",
      lock: (fn) => fn(),
    }).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );
    expect(error?.code).toBe("AUTH_EXPIRED");
    expect(readCloudLoginLost()).toBeNull();
  });

  test("B10 (Codex): the same busy refusal with the refused login still saved does record the notice (the control)", async () => {
    const old = login("http://127.0.0.1:9", "refresh-0");
    writeCloudCredentials(old);
    const error = await refreshCredentialsForStore({
      client: {
        refresh: async () => {
          throw new CloudAuthError("AUTH_EXPIRED", "session revoked", { status: 401 });
        },
      } as unknown as ConsoleApiClient,
      credentials: old,
      read: () => old,
      write: writeCloudCredentials,
      delete: deleteCloudCredentials,
      deleteIfHolding: () => "busy",
      lock: (fn) => fn(),
    }).then(
      () => null,
      (caught: unknown) => caught as CloudAuthError,
    );
    expect(error?.code).toBe("AUTH_EXPIRED");
    expect(readCloudLoginLost()).not.toBeNull();
  });

  test("N8: the renewal of one account does not erase the loss notice of another account", () => {
    const base = { code: "AUTH_EXPIRED", reason: "r", consoleUrl: "https://c.test", organizationName: null };
    const lostA = recordCloudLoginLost({ ...base, userId: "user-1", userEmail: "a@example.test" });
    // Account B (still saved) renews: the notice about A stays.
    writeCloudCredentials({ ...login("https://c.test", "refresh-b"), user: { id: "user-2", email: "b@example.test" } });
    expect(readCloudLoginLost()?.id).toBe(lostA.id);
    // Account A is stored again: its own notice ends.
    writeCloudCredentials(login("https://c.test", "refresh-a"));
    expect(readCloudLoginLost()).toBeNull();
  });

  describe("two real processes on the saved logins", () => {
    let barrier = "";
    const children: Array<{ kill: () => void }> = [];
    const accountA = () => login("https://console.example.test", "refresh-0");
    const accountB = () => ({
      ...login("https://console.example.test", "refresh-b0", "access-b0"),
      installationId: "inst-b",
      user: { id: "user-2", email: "b@example.test" },
    });
    const spawnChild = (
      role: "A" | "B" | "C" | "H" | "R",
      credentials: CloudCredentials | null,
      extraEnv: Record<string, string> = {},
    ) => {
      const child = spawn(["bun", STORE_CHILD], {
        env: {
          ...process.env,
          RAVI_STATE_DIR: stateDir,
          RAVI_CLOUD_AUTH_BACKEND: "file",
          RAVI_TEST_ROLE: role,
          RAVI_TEST_BARRIER_DIR: barrier,
          RAVI_TEST_CREDENTIALS: JSON.stringify(credentials),
          ...extraEnv,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      children.push(child);
      return child;
    };
    /** Waits for a file the child writes (its observable progress), with a limit: never an open-ended wait. */
    const waitForFile = async (file: string, limitMs = 15_000) => {
      const deadline = Date.now() + limitMs;
      while (!existsSync(file)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const mark = (name: string) => join(barrier, name);

    beforeEach(() => {
      barrier = join(stateDir, "barrier");
      mkdirSync(barrier);
    });
    afterEach(() => {
      // Never leave a child behind, whatever the test did.
      for (const child of children.splice(0)) {
        try {
          child.kill();
        } catch {
          // no-cause: the child already exited.
        }
      }
    });

    test("B11: a login saved while an approval holds the barrier waits for its write, even a plain login, and ends active", async () => {
      // A (the approved login of account A) decided to activate A and stops at the barrier, still inside its write.
      const writerA = spawnChild("A", accountA());
      await waitForFile(mark("a-decided"));
      // B (`ravi login` as account B) starts exactly now; its own file says it reached the write.
      const writerB = spawnChild("B", accountB());
      await waitForFile(mark("B-started"));
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Whatever the length of the window, B cannot decide or move the pointer in the middle of A's write.
      expect(existsSync(mark("B-done"))).toBe(false);
      expect(existsSync(mark("A-done"))).toBe(false);
      writeFileSync(mark("go"), "1");
      await Promise.all([writerA.exited, writerB.exited]);

      expect(existsSync(mark("A-done"))).toBe(true);
      expect(existsSync(mark("B-done"))).toBe(true);
      // B was saved after A's decision: B is the active login and A is stored, not active.
      expect(readCloudCredentials()?.user?.id).toBe("user-2");
      expect(readCloudCredentialsForUser("user-1")?.refreshToken).toBe("refresh-0");
    });

    test("SEG-N1 / CDX-B20 (two real processes): the logout begins while another process holds the lock between saving the renewal slot and moving the selection: it waits for the lock, reads the login after the move and never reports nothing left with the renewal saved; the neighbouring account is intact", async () => {
      const exitBefore = process.exitCode;
      const neighbour = {
        ...login("https://console.example.test", "refresh-c"),
        user: { id: "user-c", email: "c@example.test" },
      } as CloudCredentials;
      writeCloudCredentials(neighbour);
      // A login saved before `loginId` existed, with no account id, is the active one.
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-a"),
        user: undefined,
      } as CloudCredentials);
      const renewal = {
        ...login("https://console.example.test", "refresh-a2"),
        user: { id: "user-x", email: "x@example.test" },
      } as CloudCredentials;
      // The renewal is saved by another process: its slot is written, the selection has not moved, and it holds the lock.
      const writer = spawnChild("A", renewal, { TEST_REPLACES_REFRESH_TOKEN: "refresh-a" });
      await waitForFile(mark("a-decided"));
      expect(readFileSync(join(getCloudAuthDir(), "active.json"), "utf8")).toContain("_legacy");
      // The barrier opens shortly after the logout starts waiting for the lock (a separate process, because the wait blocks this one).
      spawn(["sh", "-c", `sleep 0.4; touch '${mark("go")}'`]);
      const client = {
        logout: async () => {
          throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
        },
      } as unknown as ConsoleApiClient;
      let result: Record<string, unknown>;
      try {
        result = (await runLogout({ json: true }, { client })) as unknown as Record<string, unknown>;
      } finally {
        process.exitCode = exitBefore ?? 0;
      }
      await writer.exited;
      // The logout read the login after the move: it is the renewal, with its account, and it was removed (no leftover).
      expect(result).toMatchObject({ localRemoval: "removed", success: true });
      expect(readCloudCredentialsForUser("user-x")).toBeNull();
      expect(readCloudCredentialsForUser("user-c")?.refreshToken).toBe("refresh-c");
      expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
    });

    test("N6 control (file store, which lists every saved login): the legacy login is removed while a third account took the selection and nothing else of the login exists: removed, exit 0, never a false incomplete; the third account is kept", async () => {
      const exitBefore = process.exitCode;
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-a"),
        user: undefined,
        loginId: "login-a",
      } as CloudCredentials);
      const client = {
        logout: async () => {
          writeCloudCredentials({
            ...login("https://console.example.test", "refresh-c"),
            user: { id: "user-c", email: "c@example.test" },
            loginId: "login-c",
          } as CloudCredentials);
          throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
        },
      } as unknown as ConsoleApiClient;
      let result: Record<string, unknown>;
      try {
        result = (await runLogout({ json: true }, { client })) as unknown as Record<string, unknown>;
      } finally {
        process.exitCode = exitBefore ?? 0;
      }
      expect(result).toMatchObject({ localRemoval: "removed", success: true });
      expect(readCloudCredentialsForUser("_legacy")).toBeNull();
      expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
    });

    const logoutOf = async (): Promise<Record<string, unknown>> => {
      const exitBefore = process.exitCode;
      try {
        return (await runLogout(
          { json: true },
          { client: { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient },
        )) as unknown as Record<string, unknown>;
      } finally {
        process.exitCode = exitBefore ?? 0;
      }
    };

    test("COR-N1 (file store): a new login over a legacy one, then the logout of the new one: nothing is selected, the legacy login stays saved and is told, and `whoami` has no login until the operator signs in", async () => {
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-a"),
        user: undefined,
        loginId: "login-a",
      } as CloudCredentials);
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-x"),
        user: { id: "user-x", email: "x@example.test" },
        loginId: "login-x",
      } as CloudCredentials);
      expect(readCloudCredentials()?.refreshToken).toBe("refresh-x");
      const result = await logoutOf();
      expect(result).toMatchObject({ localRemoval: "removed", success: true, unselectedLogin: true });
      // Reopened from disk: the legacy login is saved, nothing is selected.
      expect(readCloudCredentialsForUser("_legacy")?.refreshToken).toBe("refresh-a");
      expect(existsSync(join(getCloudAuthDir(), "active.json"))).toBe(false);
      expect(readCloudCredentials()).toBeNull();
      expect(existsSync(join(getCloudAuthDir(), "users", "user-x"))).toBe(false);
      // A new process reopens the store from disk: no login is selected, the legacy login is not picked up.
      const reopened = spawnSync(["bun", "src/cli/index.ts", "whoami", "--json"], {
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("RAVI_"))),
          RAVI_STATE_DIR: stateDir,
          RAVI_CLOUD_AUTH_BACKEND: "file",
          RAVI_SUPPRESS_AUDIT_EVENTS: "1",
        },
        cwd: process.cwd(),
      });
      expect(reopened.exitCode).toBe(1);
      expect(reopened.stdout.toString()).toContain("AUTH_REQUIRED");
      // (a real CLI process starts slowly under load: the test has its own limit)
    }, 60_000);

    test("COR-N1 control (file store): two named accounts, the active one logs out: the other account is selected, nothing is said as unselected", async () => {
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-c"),
        user: { id: "user-c", email: "c@example.test" },
        loginId: "login-c",
      } as CloudCredentials);
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-x"),
        user: { id: "user-x", email: "x@example.test" },
        loginId: "login-x",
      } as CloudCredentials);
      const result = await logoutOf();
      expect(result).toMatchObject({ localRemoval: "removed", success: true });
      expect(result.unselectedLogin).toBeUndefined();
      expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
    });

    test("COR-N1 (the second logout reaches the legacy login that nothing selects): it is revoked and removed, and a third logout finds nothing", async () => {
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-a"),
        user: undefined,
        loginId: "login-a",
      } as CloudCredentials);
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-x"),
        user: { id: "user-x", email: "x@example.test" },
        loginId: "login-x",
      } as CloudCredentials);
      const sent: string[] = [];
      const exitBefore = process.exitCode;
      const out = async (): Promise<Record<string, unknown>> => {
        try {
          return (await runLogout(
            { json: true },
            {
              client: {
                logout: async (input: { refreshToken: string }) => {
                  sent.push(input.refreshToken);
                  return { success: true };
                },
              } as unknown as ConsoleApiClient,
            },
          )) as unknown as Record<string, unknown>;
        } finally {
          process.exitCode = exitBefore ?? 0;
        }
      };
      expect(await out()).toMatchObject({ localRemoval: "removed", unselectedLogin: true });
      expect(readCloudCredentialsForUser("_legacy")?.refreshToken).toBe("refresh-a");
      const second = await out();
      expect(second).toMatchObject({ localRemoval: "removed", success: true, loggedOut: true });
      expect(second.unselectedLogin).toBeUndefined();
      expect(sent).toEqual(["refresh-x", "refresh-a"]);
      expect(readCloudCredentialsForUser("_legacy")).toBeNull();
      expect(await out()).toMatchObject({ localRemoval: "none-found" });
    });

    test("COR-N1 (the refusal of the daemon's writer, the plain delete): removing the active account never selects the legacy login", () => {
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-a"),
        user: undefined,
        loginId: "login-a",
      } as CloudCredentials);
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-x"),
        user: { id: "user-x", email: "x@example.test" },
        loginId: "login-x",
      } as CloudCredentials);
      deleteCloudCredentials();
      expect(readCloudCredentials()).toBeNull();
      expect(readCloudCredentialsForUser("_legacy")?.refreshToken).toBe("refresh-a");
    });

    test("SEG-N2/R6 (nothing selected and the legacy login file is unreadable: wider permissions): the logout does not say the credentials were removed while the file is still there: it removes the legacy slot, and a new reading finds nothing", async () => {
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-a"),
        user: undefined,
        loginId: "login-a",
      } as CloudCredentials);
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-x"),
        user: { id: "user-x", email: "x@example.test" },
        loginId: "login-x",
      } as CloudCredentials);
      deleteCloudCredentials();
      const legacyFile = join(getCloudAuthDir(), "users", "_legacy", "credentials.json");
      expect(existsSync(legacyFile)).toBe(true);
      chmodSync(legacyFile, 0o644);
      const exitBefore = process.exitCode;
      let result: Record<string, unknown>;
      try {
        result = (await runLogout(
          { json: true },
          { client: { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient },
        )) as unknown as Record<string, unknown>;
      } finally {
        process.exitCode = exitBefore ?? 0;
      }
      // What the command says and what is left agree: removed, and the file is gone.
      expect(result).toMatchObject({ success: true, localRemoval: "removed" });
      expect(existsSync(legacyFile)).toBe(false);
      expect(readCloudCredentialsForUser("_legacy")).toBeNull();
    });

    test("B11: a plain login that cannot get the lock in its wait stores nothing and is not a success; it works once the holder is done", async () => {
      const writerA = spawnChild("A", accountA());
      await waitForFile(mark("a-decided"));
      // B waits only 300 ms for the lock: the holder (A) is alive and recent, so B must give up without writing.
      const writerB = spawnChild("B", accountB(), { [STORE_WRITE_LOCK_WAIT_ENV]: "300" });
      await waitForFile(mark("B-error"));
      expect(readFileSync(mark("B-error"), "utf8")).toContain("Try again");
      expect(existsSync(mark("B-done"))).toBe(false);
      expect(existsSync(mark("A-done"))).toBe(false);
      await writerB.exited;
      writeFileSync(mark("go"), "1");
      await writerA.exited;
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
      expect(readCloudCredentialsForUser("user-2")).toBeNull();

      // Retried after the holder finished: B is stored and active (the later login wins).
      writeCloudCredentials(accountB());
      expect(readCloudCredentials()?.user?.id).toBe("user-2");
    });

    test("N6/B11: a holder killed while it holds the lock frees it at once (the kernel), a writer takes over, and nothing of the dead one survives", async () => {
      const holder = spawnChild("H", null);
      await waitForFile(mark("H-holding"));
      expect(readFileSync(mark("H-holding"), "utf8")).toBe("1");
      holder.kill("SIGKILL");
      await holder.exited;
      // Nobody released it, and nobody has to: the kernel frees a lock whose holder is gone.

      const started = Date.now();
      writeCloudCredentials(accountB());
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(readCloudCredentials()?.user?.id).toBe("user-2");
      // A second writer after the takeover is not blocked either: the successor released its own lock.
      writeCloudCredentials(accountA());
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
    });

    describe("N9: a renewal the Console already rotated, while the store lock does not come in its wait", () => {
      const rotatedOf = (held: CloudCredentials): CloudCredentials => ({
        ...held,
        accessToken: "access-1",
        refreshToken: "refresh-1",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      const renewal = (held: CloudCredentials, sent: string[]) => () =>
        refreshCredentialsForStore({
          client: {
            refresh: async (request: { refreshToken: string }) => {
              sent.push(request.refreshToken);
              return rotatedOf(held);
            },
          } as unknown as ConsoleApiClient,
          credentials: held,
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
          lock: (fn) => fn(),
        });
      const withShortWait = async <T>(run: () => Promise<T>): Promise<T> => {
        const previous = process.env[STORE_WRITE_LOCK_WAIT_ENV];
        process.env[STORE_WRITE_LOCK_WAIT_ENV] = "300";
        try {
          return await run();
        } finally {
          if (previous === undefined) delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
          else process.env[STORE_WRITE_LOCK_WAIT_ENV] = previous;
        }
      };
      const lockHeldByAnotherProcess = async () => {
        const holder = spawnChild("H", null);
        await waitForFile(mark("H-holding"));
        return holder;
      };

      test("the old token is never sent again and the new one is stored once the lock is free (same process)", async () => {
        const held = accountA();
        writeCloudCredentials(held);
        const holder = await lockHeldByAnotherProcess();
        const sent: string[] = [];
        const renew = renewal(held, sent);

        const first = await withShortWait(() =>
          renew().then(
            () => null,
            (caught: unknown) => caught as CloudAuthError,
          ),
        );
        expect(first?.code).toBe("SERVER_UNAVAILABLE");
        expect(first?.retryable).toBe(true);
        expect(sent).toEqual(["refresh-0"]);
        // Nothing was stored, and the old token is held back everywhere: the Console rotated it.
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
        expect(isRefreshUncertain("refresh-0")).toBe(true);

        // Asked again while the lock is still held: no second network call with the old token.
        await withShortWait(() =>
          renew().then(
            () => null,
            () => null,
          ),
        );
        expect(sent).toEqual(["refresh-0"]);

        holder.kill("SIGKILL");
        await holder.exited;
        const stored = await renew();
        expect(stored.refreshToken).toBe("refresh-1");
        expect(sent).toEqual(["refresh-0"]);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-1");
        expect(isRefreshUncertain("refresh-0")).toBe(false);
        expect(readCloudLoginLost()).toBeNull();
      });

      test("after a restart the old token is still not sent, and the owner is told once", async () => {
        const held = accountA();
        writeCloudCredentials(held);
        await lockHeldByAnotherProcess();
        const sent: string[] = [];
        await withShortWait(() =>
          renewal(held, sent)().then(
            () => null,
            () => null,
          ),
        );
        expect(sent).toEqual(["refresh-0"]);

        // A new process: nothing in memory, the same files.
        forgetProcessMemoryForTests();
        const error = await renewal(held, sent)().then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(isConsoleRequestInterruptedError(error)).toBe(true);
        expect(sent).toEqual(["refresh-0"]);
        expect(readCloudLoginLost()?.userEmail).toBe("owner@example.test");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
      });

      test("a login saved meanwhile (the same account renewed, or another account) is never overwritten by the kept renewal", async () => {
        const held = accountA();
        writeCloudCredentials(held);
        const holder = await lockHeldByAnotherProcess();
        const sent: string[] = [];
        await withShortWait(() =>
          renewal(held, sent)().then(
            () => null,
            () => null,
          ),
        );
        holder.kill("SIGKILL");
        await holder.exited;

        // Another account is saved now: the kept renewal is dropped and nothing of account A is written over it.
        writeCloudCredentials(accountB());
        const error = await renewal(held, sent)().then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(isConsoleRequestInterruptedError(error)).toBe(true);
        expect(sent).toEqual(["refresh-0"]);
        expect(readCloudCredentials()?.user?.id).toBe("user-2");
        expect(readCloudCredentialsForUser("user-1")?.refreshToken).toBe("refresh-0");
        expect(readCloudLoginLost()).toBeNull();
      });
    });

    test("B11: a holder suspended for any length of time is never replaced, nobody commits over it, and its death frees the lock at once", async () => {
      writeCloudCredentials(accountA());
      const holder = spawnChild("H", null);
      await waitForFile(mark("H-holding"));
      // The holder is stopped for good (SIGSTOP): alive, owner of what it is in the middle of,.
      holder.kill("SIGSTOP");
      const started = Date.now();
      const stopped = spawnChild("B", accountB(), { [STORE_WRITE_LOCK_WAIT_ENV]: "400" });
      await waitForFile(mark("B-error"));
      expect(readFileSync(mark("B-error"), "utf8")).toContain("Try again");
      // Far from the 10 s default wait (the child starts under load, so the margin is wide).
      expect(Date.now() - started).toBeLessThan(8_000);
      await stopped.exited;
      // Nothing of B was stored, the pointer did not move, the logout and a removal by identity do not cross it either.
      expect(readCloudCredentialsForUser("user-2")).toBeNull();
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
      process.env[STORE_WRITE_LOCK_WAIT_ENV] = "200";
      try {
        expect(() => deleteCloudCredentials()).toThrow(/Try again/);
        expect(deleteCloudCredentialsIfHolding("refresh-0")).toBe("busy");
      } finally {
        delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
      }
      expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");

      // Its death (even stopped) frees the lock at once, with no wait.
      holder.kill("SIGKILL");
      await holder.exited;
      const freed = Date.now();
      writeCloudCredentials(accountB());
      expect(Date.now() - freed).toBeLessThan(2_000);
      expect(readCloudCredentials()?.user?.id).toBe("user-2");
    });

    describe("a secret store (macOS keychain, Secret Service) written under the lock", () => {
      const SHIM = `#!/bin/sh
# Stands in for the macOS "security" and the libsecret "secret-tool", so a prompt that is answered late, or never, can be
# reproduced: the mode file says what the next write does (ok, fail, or hang for a few seconds and then store).
dir="$RAVI_TEST_SHIM_DIR"
mode=$(cat "$dir/mode" 2>/dev/null || echo ok)
name=$(basename "$0")
cmd="$1"; shift
account=""; payload=""; has_payload=0
if [ "$name" = security ]; then
  while [ $# -gt 0 ]; do
    case "$1" in
      -a) account="$2"; shift 2;;
      -w) if [ "$cmd" = add-generic-password ]; then payload="$2"; has_payload=1; shift 2; else shift; fi;;
      *) shift;;
    esac
  done
else
  while [ $# -gt 0 ]; do
    case "$1" in
      account) account="$2"; shift 2;;
      *) shift;;
    esac
  done
  if [ "$cmd" = store ]; then payload=$(cat); has_payload=1; fi
fi
mkdir -p "$dir/store"
case "$cmd" in
  find-generic-password|lookup)
    if [ -f "$dir/failfind" ] && [ "$(cat "$dir/failfind")" = "$account" ]; then echo "lookup refused" >&2; exit 1; fi
    if [ -f "$dir/failfind-after" ]; then
      fa=$(cat "$dir/failfind-after"); fa_account=\${fa% *}; fa_n=\${fa#* }
      if [ "$fa_account" = "$account" ]; then
        c=$(cat "$dir/ffcount" 2>/dev/null || echo 0); c=$((c+1)); echo $c > "$dir/ffcount"
        if [ "$c" -gt "$fa_n" ]; then echo "lookup refused" >&2; exit 1; fi
      fi
    fi
    [ -f "$dir/store/$account" ] || exit 44; cat "$dir/store/$account";;
  delete-generic-password|clear) if [ "$mode" = nodelete ]; then echo "user cancelled" >&2; exit 1; fi; rm -f "$dir/store/$account";;
  add-generic-password|store)
    if [ "$mode" = fail ]; then echo "user cancelled" >&2; exit 1; fi
    if [ "$mode" = closefd ]; then exec 3>&-; echo $$ > "$dir/hang-pid"; sleep 4; touch "$dir/late-write"; fi
    if [ "$mode" = hang ]; then echo $$ > "$dir/hang-pid"; sleep 4; touch "$dir/late-write"; fi
    printf '%s\n' "$payload" > "$dir/store/$account";;
esac
`;
      let shimDir = "";
      const saved: Record<string, string | undefined> = {};
      const secretStoreEnv = () => ({
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
        RAVI_CLOUD_AUTH_BACKEND: process.platform === "darwin" ? "keychain" : "libsecret",
        RAVI_TEST_SHIM_DIR: shimDir,
      });
      const setMode = (mode: "ok" | "fail" | "hang" | "closefd" | "nodelete") =>
        writeFileSync(join(shimDir, "mode"), mode);
      const versioned = (refreshToken: string, minute: number): CloudCredentials => ({
        ...login("https://console.example.test", refreshToken),
        updatedAt: new Date(Date.UTC(2026, 11, 22, 0, minute, 0)).toISOString(),
      });

      beforeEach(() => {
        shimDir = join(stateDir, "shim");
        mkdirSync(shimDir, { recursive: true });
        for (const name of ["security", "secret-tool"]) {
          writeFileSync(join(shimDir, name), SHIM, { mode: 0o755 });
        }
        setMode("ok");
        for (const [key, value] of Object.entries(secretStoreEnv())) {
          saved[key] = process.env[key];
          process.env[key] = value;
        }
        // Never the real secret store: the helper these tests reach must be the stand-in of this directory, or the test stops
        // before anything is written (a real `security` would prompt for, and could change, the operator's keychain).
        const helper = process.platform === "darwin" ? "security" : "secret-tool";
        const found = spawnSync(["which", helper], { env: process.env }).stdout.toString().trim();
        if (found !== join(shimDir, helper)) {
          for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
          throw new Error(`the stand-in ${helper} is not the one found first: ${found}`);
        }
      });
      afterEach(() => {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });

      test("a write the secret store refuses (the prompt is cancelled) is not a lost login: the renewed login is kept and read back, and a logout clears both stores", () => {
        writeCloudCredentials(versioned("refresh-1", 1));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-1");
        setMode("fail");
        // The renewal comes back while the prompt is cancelled: the portable file store takes it, and it is the saved login.
        writeCloudCredentials(versioned("refresh-2", 2));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-2");
        deleteCloudCredentials();
        expect(readCloudCredentials()).toBeNull();
        expect(existsSync(join(getCloudAuthDir(), "users", "user-1"))).toBe(false);
      });

      test("after a cancelled write the next try stores in the secret store again and the newest login wins", () => {
        writeCloudCredentials(versioned("refresh-1", 1));
        setMode("fail");
        writeCloudCredentials(versioned("refresh-2", 2));
        setMode("ok");
        writeCloudCredentials(versioned("refresh-3", 3));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-3");
        // The older copy the file store kept never wins over a newer one in the secret store.
        setMode("fail");
        writeCloudCredentials(versioned("refresh-4", 4));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-4");
      });

      test("the process that holds the lock dies while the secret store still waits on its prompt: nobody is signalled, the next writers wait for it, and nothing newer is written for its late answer to land on", async () => {
        writeCloudCredentials(versioned("refresh-0", 0));
        setMode("hang");
        const holder = spawnChild("B", versioned("refresh-1", 1), secretStoreEnv());
        await waitForFile(join(shimDir, "hang-pid"));
        const helper = Number(readFileSync(join(shimDir, "hang-pid"), "utf8").trim());
        // The holder is gone mid-write; the helper (the open prompt) outlives it.
        holder.kill("SIGKILL");
        await holder.exited;
        expect(() => process.kill(helper, 0)).not.toThrow();

        // The next writer finds a dead holder whose helper is still running: it does not signal it, does not take the lock,
        // and fails with the retryable error; nothing newer is stored.
        setMode("ok");
        const impatient = { ...process.env, [STORE_WRITE_LOCK_WAIT_ENV]: "400" };
        expect(() => writeCloudCredentials(versioned("refresh-2", 2), impatient)).toThrow(/Try again/);
        expect(() => process.kill(helper, 0)).not.toThrow();
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");

        // The prompt is answered late: the helper stores the login its holder meant to store, with nothing newer under it.
        await waitForFile(join(shimDir, "late-write"), 10_000);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-1");
        // Now the helper has ended: the next login goes through and it is the one that stays.
        writeCloudCredentials(versioned("refresh-2", 2));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-2");
      });

      test.skipIf(process.platform !== "darwin")(
        "the real macOS `security` keeps the inherited lock for as long as it runs, with its holder gone (idle interactive mode: no keychain item, no credential)",
        async () => {
          const lockPath = join(stateDir, "mac-lock");
          const holder = acquireKernelLock(lockPath, 200);
          expect(holder).not.toBeNull();
          // `security -i` waits for commands on its input and touches nothing; it stands for a helper that is waiting.
          const real = spawn(["/usr/bin/security", "-i"], {
            stdin: "pipe",
            stdout: "ignore",
            stderr: "ignore",
            stdio: ["pipe", "ignore", "ignore", holder?.fd ?? -1],
          });
          holder?.release();
          try {
            await new Promise((resolve) => setTimeout(resolve, 500));
            expect(acquireKernelLock(lockPath, 100)).toBeNull();
          } finally {
            real.stdin?.end();
            real.kill("SIGKILL");
            await real.exited;
          }
          const after = acquireKernelLock(lockPath, 1_000);
          expect(after).not.toBeNull();
          after?.release();
        },
      );

      test("B5 (Codex): with no list of the saved logins and a file of marks at its cap, a renewal is NOT sent (a mark that cannot reach the disk is a token another process sends again); the login stays", async () => {
        const held = versioned("refresh-0", 0);
        writeCloudCredentials(held);
        mkdirSync(join(uncertainRefreshPath(), ".."), { recursive: true });
        const entries = Array.from({ length: 4096 }, (_, n) => ({ tokenHash: `old-${n}`, at: n }));
        writeFileSync(uncertainRefreshPath(), JSON.stringify({ version: 2, entries }));
        let sent = 0;
        const error = await refreshCredentialsForStore({
          client: {
            refresh: async () => {
              sent += 1;
              throw new Error("must not be sent");
            },
          } as unknown as ConsoleApiClient,
          credentials: held,
          read: () => readCloudCredentials(),
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
          lock: (fn) => fn(),
        }).then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(sent).toBe(0);
        expect(isConsoleRequestInterruptedError(error)).toBe(true);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
        // With room in the file the same renewal goes out.
        writeFileSync(uncertainRefreshPath(), JSON.stringify({ version: 2, entries: entries.slice(0, 10) }));
        await refreshCredentialsForStore({
          client: {
            refresh: async () => {
              sent += 1;
              return { ...held, accessToken: "access-1", refreshToken: "refresh-1" };
            },
          } as unknown as ConsoleApiClient,
          credentials: held,
          read: () => readCloudCredentials(),
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
          lock: (fn) => fn(),
        });
        expect(sent).toBe(1);
      });

      test("B5 (Codex): an unreadable file is not dropped when the other saved logins could not be read just now (not an empty list)", () => {
        writeCloudCredentials(versioned("refresh-0", 0));
        mkdirSync(join(uncertainRefreshPath(), ".."), { recursive: true });
        writeFileSync(uncertainRefreshPath(), "not json");
        repairUnreadableUncertainRefresh(process.env, null);
        expect(readFileSync(uncertainRefreshPath(), "utf8")).toBe("not json");
        expect(isRefreshUncertain("refresh-any")).toBe(true);
        // A provably empty list repairs it.
        repairUnreadableUncertainRefresh(process.env, []);
        expect(isRefreshUncertain("refresh-any")).toBe(false);
      });

      test("N16 with the secret store: a logout that completes before a kept renewal is written is not undone, in the secret store or in the file store", async () => {
        const held = versioned("refresh-0", 0);
        writeCloudCredentials(held);
        const renewed = {
          ...held,
          accessToken: "access-1",
          refreshToken: "refresh-1",
          updatedAt: versioned("x", 1).updatedAt,
        };
        rememberUnstoredRenewal("refresh-0", renewed);
        recordUncertainRefresh("refresh-0", 1);
        let looks = 0;
        const error = await refreshCredentialsForStore({
          client: {
            refresh: async () => {
              throw new Error("must not renew");
            },
          } as unknown as ConsoleApiClient,
          credentials: held,
          read: () => {
            looks += 1;
            const saved = readCloudCredentials();
            if (looks === 1) deleteCloudCredentials();
            return saved;
          },
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
          lock: (fn) => fn(),
        }).then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(isConsoleRequestInterruptedError(error)).toBe(true);
        expect(readCloudCredentials()).toBeNull();
        expect(existsSync(join(shimDir, "store", "user-1"))).toBe(false);
        expect(existsSync(join(getCloudAuthDir(), "users", "user-1", "credentials.json"))).toBe(false);
      });

      test("SEG-N25: a logout whose account stopped being the active one while the request was out still removes that account's secret-store login, and not the other account's", () => {
        const accountA = { ...versioned("refresh-a", 1), user: { id: "user-a", email: "a@example.test" } };
        const accountB = { ...versioned("refresh-b", 2), user: { id: "user-b", email: "b@example.test" } };
        writeCloudCredentials(accountA);
        // Another process saves B and B becomes the active login while A's logout request is out.
        writeCloudCredentials(accountB);
        expect(readCloudCredentials()?.user?.id).toBe("user-b");
        expect(existsSync(join(shimDir, "store", "user-a"))).toBe(true);
        // A secret-store login has no slot directory to list: the slot of the account that logged out is looked at anyway.
        expect(existsSync(join(getCloudAuthDir(), "users", "user-a"))).toBe(false);
        const { removed } = deleteCloudCredentialsOfLogout({ refreshTokens: ["refresh-a"], userId: "user-a" });
        expect(removed).toBe(1);
        expect(existsSync(join(shimDir, "store", "user-a"))).toBe(false);
        expect(existsSync(join(shimDir, "store", "user-b"))).toBe(true);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
      });

      for (const revoke of ["succeeds", "fails"] as const) {
        test(`SEG-B1 (the command, secret store): another account becomes the active login while the logout request is out and the revocation ${revoke}: the logged-out account's item is removed, the other account's stays and stays active`, async () => {
          const accountA = { ...versioned("refresh-a", 1), user: { id: "user-a", email: "a@example.test" } };
          const accountB = { ...versioned("refresh-b", 2), user: { id: "user-b", email: "b@example.test" } };
          writeCloudCredentials(accountA);
          expect(existsSync(join(shimDir, "store", "user-a"))).toBe(true);
          expect(existsSync(join(getCloudAuthDir(), "users", "user-a"))).toBe(false);
          const client = {
            logout: async () => {
              // `ravi login` of another account lands in another terminal while this request is out.
              writeCloudCredentials(accountB);
              if (revoke === "fails")
                throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
              return { success: true };
            },
          } as unknown as ConsoleApiClient;
          const result = await runLogout({ json: true }, { client });
          expect(result).toMatchObject({ loggedOut: true, revoked: revoke === "succeeds" });
          expect(existsSync(join(shimDir, "store", "user-a"))).toBe(false);
          expect(existsSync(join(shimDir, "store", "user-b"))).toBe(true);
          expect(readCloudCredentials()?.user?.id).toBe("user-b");
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        });
      }

      for (const revoke of ["succeeds", "fails"] as const) {
        test(`CDX-B17 (the command, secret store): another account becomes active while the logout request is out, the Console answers AUTH_EXPIRED, the renewal for the logout is accepted, then the revocation ${revoke}: A is gone, B stays saved and stays the active login`, async () => {
          const accountA = { ...versioned("refresh-a", 1), user: { id: "user-a", email: "a@example.test" } };
          const accountB = { ...versioned("refresh-b", 2), user: { id: "user-b", email: "b@example.test" } };
          writeCloudCredentials(accountA);
          let logouts = 0;
          let renewals = 0;
          const client = {
            logout: async () => {
              logouts += 1;
              if (logouts === 1) {
                // `ravi login` of another account lands while this request is out, which the Console then answers as expired.
                writeCloudCredentials(accountB);
                throw new CloudAuthError("AUTH_EXPIRED", "expired");
              }
              if (revoke === "fails")
                throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
              return { success: true };
            },
            refresh: async () => {
              renewals += 1;
              return { ...accountA, accessToken: "access-a2", refreshToken: "refresh-a2" };
            },
          } as unknown as ConsoleApiClient;
          const result = await runLogout({ json: true }, { client });
          expect(renewals).toBe(1);
          expect(result).toMatchObject({ loggedOut: true, revoked: revoke === "succeeds" });
          expect(existsSync(join(shimDir, "store", "user-a"))).toBe(false);
          expect(existsSync(join(shimDir, "store", "user-b"))).toBe(true);
          // The renewal made for the logout did not take the active login from B, and removing A did not clear the pointer.
          expect(readCloudCredentials()?.user?.id).toBe("user-b");
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        });
      }

      for (const revoke of ["succeeds", "fails"] as const) {
        test(`CDX-B17 (residual): the lookup of the active login B is refused while the renewal made for A's logout is written, the revocation ${revoke}: the selection of B is kept (the pointer still names B), B stays saved, A is gone`, async () => {
          const accountA = { ...versioned("refresh-a", 1), user: { id: "user-a", email: "a@example.test" } };
          const accountB = { ...versioned("refresh-b", 2), user: { id: "user-b", email: "b@example.test" } };
          writeCloudCredentials(accountA);
          let logouts = 0;
          const failFind = join(shimDir, "failfind");
          const client = {
            logout: async () => {
              logouts += 1;
              if (logouts === 1) {
                writeCloudCredentials(accountB);
                // From now on the secret store refuses to look B up (a cancelled prompt, a refused lookup): B reads as nothing.
                writeFileSync(failFind, "user-b");
                throw new CloudAuthError("AUTH_EXPIRED", "expired");
              }
              rmSync(failFind, { force: true });
              if (revoke === "fails")
                throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
              return { success: true };
            },
            refresh: async () => ({ ...accountA, accessToken: "access-a2", refreshToken: "refresh-a2" }),
          } as unknown as ConsoleApiClient;
          try {
            await runLogout({ json: true }, { client });
          } finally {
            rmSync(failFind, { force: true });
          }
          // The selection was never moved to A (nor cleared with it): the pointer names B and B reads again.
          const pointer = JSON.parse(readFileSync(join(getCloudAuthDir(), "active.json"), "utf8")) as {
            activeUserId: string;
          };
          expect(pointer.activeUserId).toBe("user-b");
          expect(existsSync(join(shimDir, "store", "user-a"))).toBe(false);
          expect(existsSync(join(shimDir, "store", "user-b"))).toBe(true);
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        });
      }

      for (const [revoke, selection] of [
        ["succeeds", "readable"],
        ["fails", "readable"],
        ["succeeds", "unreadable"],
        ["fails", "unreadable"],
        ["succeeds", "denied"],
        ["fails", "denied"],
      ] as const) {
        test(`CDX-B19 (the command, secret store, the file that names the active login ${selection}): two logins with no id share one slot; B takes it before A's renewal is written and the lookup of that slot is refused when the renewal is checked, the revocation ${revoke}: the renewal is never written over B, B stays in the store and stays active`, async () => {
          const nameless = (refreshToken: string, minute: number, loginId: string): CloudCredentials =>
            ({ ...versioned(refreshToken, minute), user: undefined, loginId }) as CloudCredentials;
          const accountA = nameless("refresh-a", 1, "login-a");
          const accountB = nameless("refresh-b", 2, "login-b");
          writeCloudCredentials(accountA);
          let logouts = 0;
          const sentWith: string[] = [];
          const exitBefore = process.exitCode;
          let pointerBefore = "";
          const failFind = join(shimDir, "failfind");
          const client = {
            logout: async (input: { refreshToken: string }) => {
              logouts += 1;
              sentWith.push(input.refreshToken);
              if (logouts === 1) {
                // `ravi login` of another login with no id takes the one legacy slot, and from now on the store refuses to look it up.
                writeCloudCredentials(accountB);
                writeFileSync(failFind, "_legacy");
                // The file that names the active login cannot be read either: a selection that exists, not an empty one.
                if (selection !== "readable") {
                  pointerBefore = readFileSync(join(getCloudAuthDir(), "active.json"), "utf8");
                  // Unreadable: the content is not a selection. Denied: the file exists and the read itself fails (EACCES).
                  if (selection === "unreadable")
                    writeFileSync(join(getCloudAuthDir(), "active.json"), "{broken", { mode: 0o600 });
                  else chmodSync(join(getCloudAuthDir(), "active.json"), 0o000);
                }
                throw new CloudAuthError("AUTH_EXPIRED", "expired");
              }
              rmSync(failFind, { force: true });
              if (revoke === "fails")
                throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
              return { success: true };
            },
            refresh: async () => ({
              ...accountA,
              accessToken: "access-a2",
              refreshToken: "refresh-a2",
              updatedAt: new Date(Date.UTC(2026, 11, 22, 0, 3, 0)).toISOString(),
            }),
          } as unknown as ConsoleApiClient;
          try {
            await runLogout({ json: true }, { client });
          } finally {
            rmSync(failFind, { force: true });
            // The logout says the local removal is incomplete (B is kept): that sets the exit code of the process (N29).
            process.exitCode = exitBefore ?? 0;
          }
          const stored = readFileSync(join(shimDir, "store", "_legacy"), "utf8");
          expect(stored).toContain("refresh-b");
          expect(stored).not.toContain("refresh-a2");
          // The file that names the active login is readable again (it names B's slot).
          if (selection !== "readable") {
            chmodSync(join(getCloudAuthDir(), "active.json"), 0o600);
            writeFileSync(join(getCloudAuthDir(), "active.json"), pointerBefore, { mode: 0o600 });
          }
          // The lookup works again: B is whole, selected, and no logout request carried B's session.
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
          expect(readActiveCloudAuthUserId()).toBe("_legacy");
          expect(sentWith.length).toBeGreaterThan(0);
          expect(sentWith).not.toContain("refresh-b");
          // The second request is A's own (the renewal kept in the process), never B's.
          expect(sentWith[sentWith.length - 1]).toBe("refresh-a2");
        });
      }

      test("COR-N3 (secret store without a list of logins): the renewal of a login saved before `loginId` moved to another slot and a third account took the selection while the logout request was out: the logout cannot find the renewal, so it never says nothing is left (incomplete, exit 1); the renewal and the third account are kept", async () => {
        const nameless = (refreshToken: string, minute: number): CloudCredentials =>
          ({ ...versioned(refreshToken, minute), user: undefined }) as CloudCredentials;
        const accountA = nameless("refresh-a", 1);
        const renewedA = {
          ...versioned("refresh-a2", 2),
          user: { id: "user-x", email: "x@example.test" },
        } as CloudCredentials;
        const accountC = {
          ...versioned("refresh-c", 3),
          user: { id: "user-c", email: "c@example.test" },
          loginId: "login-c",
        } as CloudCredentials;
        writeCloudCredentials(accountA);
        const exitBefore = process.exitCode;
        const client = {
          logout: async () => {
            // Another terminal renews the old login (it learns the account and takes the legacy slot's place) and then another
            // account logs in and takes the selection; the store has no list of logins to find the renewal by.
            writeCloudCredentials(renewedA);
            writeCloudCredentials(accountC);
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        let result: Record<string, unknown> | null = null;
        try {
          result = (await runLogout({ json: true }, { client })) as unknown as Record<string, unknown>;
        } finally {
          const code = process.exitCode;
          process.exitCode = exitBefore ?? 0;
          expect(code).toBe(1);
        }
        expect(result).toMatchObject({ localRemoval: "incomplete", success: false, loggedOut: false });
        expect(readFileSync(join(shimDir, "store", "user-x"), "utf8")).toContain("refresh-a2");
        expect(readFileSync(join(shimDir, "store", "user-c"), "utf8")).toContain("refresh-c");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
      });

      test("CDX-B20 (secret store without a list, the login HAS a loginId): its renewal learned the account and was saved in that account's slot, and a third account took the selection while the logout request was out: the name says what it is, not where: the logout never says nothing is left (incomplete, exit 1); the renewal and the third account are kept", async () => {
        const accountA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        const renewedA = {
          ...versioned("refresh-a2", 2),
          user: { id: "user-x", email: "x@example.test" },
          loginId: "login-a",
        } as CloudCredentials;
        const accountC = {
          ...versioned("refresh-c", 3),
          user: { id: "user-c", email: "c@example.test" },
          loginId: "login-c",
        } as CloudCredentials;
        writeCloudCredentials(accountA);
        const exitBefore = process.exitCode;
        const client = {
          logout: async () => {
            writeCloudCredentials(renewedA);
            writeCloudCredentials(accountC);
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        let result: Record<string, unknown> | null = null;
        try {
          result = (await runLogout({ json: true }, { client })) as unknown as Record<string, unknown>;
        } finally {
          const code = process.exitCode;
          process.exitCode = exitBefore ?? 0;
          expect(code).toBe(1);
        }
        expect(result).toMatchObject({
          localRemoval: "incomplete",
          success: false,
          loggedOut: false,
          incompleteReason: "may-be-renewal",
        });
        expect(readFileSync(join(shimDir, "store", "user-x"), "utf8")).toContain("refresh-a2");
        expect(readFileSync(join(shimDir, "store", "user-c"), "utf8")).toContain("refresh-c");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
      });

      test("CDX-B20 (secret store without a list, the real `ravi whoami`): A has a loginId and no account; while its logout request is out another terminal's `whoami` learns the account (a successful `me`, nothing rotated) and saves A under that account, and a third account takes the selection: the logout never says nothing is left: incomplete, exit 1, A's login under the account and the third account kept, no logout request carried the third account's session", async () => {
        const accountA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        const accountC = {
          ...versioned("refresh-c", 3),
          user: { id: "user-c", email: "c@example.test" },
          loginId: "login-c",
        } as CloudCredentials;
        writeCloudCredentials(accountA);
        const exitBefore = process.exitCode;
        const sent: string[] = [];
        const consoleForWhoami = {
          me: async () => ({
            user: { id: "user-x", email: "x@example.test" },
            organization: { id: "org_1", name: "Acme" },
            localInstallation: { id: "ins_machine" },
            scopes: [],
            accessTokenExpiresAt: accountA.accessTokenExpiresAt,
          }),
        } as unknown as ConsoleApiClient;
        const client = {
          logout: async (input: { refreshToken: string }) => {
            sent.push(input.refreshToken);
            // Another terminal runs `ravi whoami`: the Console tells the account and the login is saved under it (the
            // store has no list to find it by), then another account logs in and takes the selection.
            const log = console.log;
            console.log = () => {};
            try {
              await runWhoami({ json: true }, { client: consoleForWhoami });
            } finally {
              console.log = log;
            }
            writeCloudCredentials(accountC);
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        let result: Record<string, unknown> | null = null;
        try {
          result = (await runLogout({ json: true }, { client })) as unknown as Record<string, unknown>;
        } finally {
          const code = process.exitCode;
          process.exitCode = exitBefore ?? 0;
          expect(code).toBe(1);
        }
        expect(result).toMatchObject({
          localRemoval: "incomplete",
          success: false,
          loggedOut: false,
          incompleteReason: "may-be-renewal",
        });
        // A is saved under the account it learned, intact (its loginId carried), and the third account is selected.
        const learned = readFileSync(join(shimDir, "store", "user-x"), "utf8");
        expect(learned).toContain("refresh-a");
        expect(learned).toContain("login-a");
        expect(readFileSync(join(shimDir, "store", "user-c"), "utf8")).toContain("refresh-c");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
        expect(sent).toEqual(["refresh-a"]);
      });

      // The legacy login first stored in the file store (the secret store refused that one write), then the secret store works:
      // the file and the secret store hold different copies, and the selection moves between accounts.
      const legacyFileCopyPath = () => join(getCloudAuthDir(), "users", "_legacy", "credentials.json");
      const accountAFile = (): CloudCredentials =>
        ({ ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" }) as CloudCredentials;
      const accountCSecret = (): CloudCredentials =>
        ({
          ...versioned("refresh-c", 3),
          user: { id: "user-c", email: "c@example.test" },
          loginId: "login-c",
        }) as CloudCredentials;
      // The exit code the command left (read before it is put back): 0 or 1.
      let lastLogoutExit: number | string = 0;
      const logoutWith = async (client: ConsoleApiClient): Promise<Record<string, unknown>> => {
        const exitBefore = process.exitCode;
        process.exitCode = 0;
        try {
          return (await runLogout({ json: true }, { client })) as unknown as Record<string, unknown>;
        } finally {
          lastLogoutExit = process.exitCode ?? 0;
          process.exitCode = exitBefore ?? 0;
        }
      };

      test("CDX-B20 (file and secret store, the promotion): the login first stored in the file store is learned as an account by a whoami and a third account takes the selection while the logout request is out: the promotion leaves no file copy of the legacy login, so the logout never takes a stale copy for the whole login: incomplete, exit 1; the login under its account and the third account are kept", async () => {
        setMode("fail");
        writeCloudCredentials(accountAFile());
        setMode("ok");
        expect(existsSync(legacyFileCopyPath())).toBe(true);
        let fileCopyAfterPromotion = true;
        const client = {
          logout: async () => {
            // `ravi whoami` of another terminal: the account is learned and the login is saved under it, in the secret store.
            writeCloudCredentials({ ...accountAFile(), user: { id: "user-x", email: "x@example.test" } });
            // The promotion removed the legacy copy from BOTH stores, before anything else happens.
            fileCopyAfterPromotion = existsSync(legacyFileCopyPath());
            writeCloudCredentials(accountCSecret());
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        expect(fileCopyAfterPromotion).toBe(false);
        expect(existsSync(legacyFileCopyPath())).toBe(false);
        expect(result).toMatchObject({
          localRemoval: "incomplete",
          success: false,
          loggedOut: false,
          incompleteReason: "may-be-renewal",
        });
        const learned = readFileSync(join(shimDir, "store", "user-x"), "utf8");
        expect(learned).toContain("refresh-a");
        expect(learned).toContain("login-a");
        expect(readFileSync(join(shimDir, "store", "user-c"), "utf8")).toContain("refresh-c");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
      });

      for (const [withLoginId, rotate] of [
        [false, false],
        [false, true],
        [true, true],
      ] as const) {
        test(`CDX-B20 (file and secret store, the promotion; ${withLoginId ? "with" : "without"} a loginId, ${rotate ? "with" : "without"} rotation): the logout never takes the file copy for the whole login: incomplete, exit 1; the login under its account and the third account are kept`, async () => {
          const base = (): CloudCredentials =>
            ({
              ...versioned("refresh-a", 1),
              user: undefined,
              ...(withLoginId ? { loginId: "login-a" } : {}),
            }) as CloudCredentials;
          setMode("fail");
          writeCloudCredentials(base());
          setMode("ok");
          const client = {
            logout: async () => {
              writeCloudCredentials({
                ...base(),
                ...(rotate ? { refreshToken: "refresh-a2" } : {}),
                user: { id: "user-x", email: "x@example.test" },
              });
              writeCloudCredentials(accountCSecret());
              throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
            },
          } as unknown as ConsoleApiClient;
          const result = await logoutWith(client);
          expect(existsSync(legacyFileCopyPath())).toBe(false);
          expect(result).toMatchObject({
            localRemoval: "incomplete",
            success: false,
            incompleteReason: "may-be-renewal",
          });
          expect(readFileSync(join(shimDir, "store", "user-x"), "utf8")).toContain(rotate ? "refresh-a2" : "refresh-a");
          expect(readFileSync(join(shimDir, "store", "user-c"), "utf8")).toContain("refresh-c");
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
        });
      }

      test("CDX-B20 control (N1 of the correction lens): the login moved to its account while the logout request was out, no third account, and this very removal found it there and removed it: removed, exit 0, never a false incomplete", async () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        const client = {
          logout: async () => {
            // `ravi whoami` of another terminal learns the account and moves the login (the selection follows it).
            writeCloudCredentials({
              ...versioned("refresh-a", 1),
              loginId: "login-a",
              user: { id: "user-x", email: "x@example.test" },
            } as CloudCredentials);
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        expect(result).toMatchObject({ localRemoval: "removed", success: true, loggedOut: true });
        expect(existsSync(join(shimDir, "store", "user-x"))).toBe(false);
        expect(readCloudCredentials()).toBeNull();
      });

      test("CDX-B20 (a stale copy an older version left): the legacy copy is still in the file store, the same login is saved under its account in the secret store and a third account is selected: removing the file copy proves nothing about the rest of the login: incomplete, exit 1, never removed; the login under its account and the third account are kept", async () => {
        setMode("fail");
        writeCloudCredentials(accountAFile());
        setMode("ok");
        const staleJson = readFileSync(legacyFileCopyPath(), "utf8");
        const client = {
          logout: async () => {
            writeCloudCredentials({ ...accountAFile(), user: { id: "user-x", email: "x@example.test" } });
            writeCloudCredentials(accountCSecret());
            // What an older version left behind: the promotion did not clear the file copy.
            mkdirSync(join(getCloudAuthDir(), "users", "_legacy"), { recursive: true, mode: 0o700 });
            writeFileSync(legacyFileCopyPath(), staleJson, { mode: 0o600 });
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        expect(result).toMatchObject({
          localRemoval: "incomplete",
          success: false,
          loggedOut: false,
          incompleteReason: "may-be-renewal",
        });
        expect(readFileSync(join(shimDir, "store", "user-x"), "utf8")).toContain("refresh-a");
        expect(readFileSync(join(shimDir, "store", "user-c"), "utf8")).toContain("refresh-c");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
      });

      test("CDX-B20 control (file and secret store): the stale file copy and the same login under its account, the account still selected: both are found and removed, success, exit 0, no other account touched", async () => {
        setMode("fail");
        writeCloudCredentials(accountAFile());
        setMode("ok");
        const staleJson = readFileSync(legacyFileCopyPath(), "utf8");
        writeCloudCredentials(accountCSecret());
        writeCloudCredentials({ ...accountAFile(), user: { id: "user-x", email: "x@example.test" } });
        mkdirSync(join(getCloudAuthDir(), "users", "_legacy"), { recursive: true, mode: 0o700 });
        writeFileSync(legacyFileCopyPath(), staleJson, { mode: 0o600 });
        const client = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        expect(result).toMatchObject({ localRemoval: "removed", success: true, loggedOut: true });
        expect(existsSync(join(shimDir, "store", "user-x"))).toBe(false);
        expect(existsSync(legacyFileCopyPath())).toBe(false);
        expect(readFileSync(join(shimDir, "store", "user-c"), "utf8")).toContain("refresh-c");
      });

      test("CDX-B20 control (file store only, the login is the active one): the secret store refused its write, nothing moved while the logout request was out: removed, exit 0, never a false incomplete", async () => {
        setMode("fail");
        writeCloudCredentials(accountAFile());
        setMode("ok");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-a");
        const client = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        expect(result).toMatchObject({ localRemoval: "removed", success: true, loggedOut: true });
        expect(existsSync(legacyFileCopyPath())).toBe(false);
        expect(readCloudCredentials()).toBeNull();
      });

      // The promotion of the legacy login to the account a `whoami` learned: what it removes, and when.
      const secretCopy = (id: string) => join(shimDir, "store", id);
      const writeFileCopy = (id: string, credentials: CloudCredentials) => {
        mkdirSync(join(getCloudAuthDir(), "users", id), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(getCloudAuthDir(), "users", id, "credentials.json"),
          `${JSON.stringify(credentials, null, 2)}\n`,
          {
            mode: 0o600,
          },
        );
      };
      const learned = (credentials: CloudCredentials): CloudCredentials =>
        ({ ...credentials, user: { id: "user-x", email: "x@example.test" } }) as CloudCredentials;

      test("promotion: it removes the copy of the original legacy login in each store and only that one: another login the file store holds in the legacy slot stays", () => {
        const original = {
          ...versioned("refresh-a", 2),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials;
        writeCloudCredentials(original);
        // Another login, older, in the file store's legacy slot: not the original, never removed by this promotion.
        writeFileCopy("_legacy", {
          ...versioned("refresh-b", 1),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-a");
        writeCloudCredentials(learned(original));
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(secretCopy("user-x"))).toBe(true);
        expect(readFileSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"), "utf8")).toContain(
          "refresh-b",
        );
      });

      test("promotion: the legacy login held by BOTH stores (the file copy a refused write left and the secret store's) is removed from both, at the moment of the promotion", () => {
        const original = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        setMode("fail");
        writeCloudCredentials(original);
        setMode("ok");
        // The same login, now also in the secret store (a later write the store accepted), with the file copy still there.
        writeFileCopy("_legacy", original);
        writeCloudCredentials(original);
        writeFileCopy("_legacy", original);
        expect(existsSync(secretCopy("_legacy"))).toBe(true);
        writeCloudCredentials(learned(original));
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
        expect(existsSync(secretCopy("user-x"))).toBe(true);
      });

      test("promotion: a removal that throws (the file copy cannot be unlinked) keeps that copy, does not fail the write and leaves the account's login saved", () => {
        if (process.getuid?.() === 0) return;
        const original = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        setMode("fail");
        writeCloudCredentials(original);
        setMode("ok");
        const legacyDir = join(getCloudAuthDir(), "users", "_legacy");
        chmodSync(legacyDir, 0o500);
        try {
          expect(() => writeCloudCredentials(learned(original))).not.toThrow();
          expect(existsSync(join(legacyDir, "credentials.json"))).toBe(true);
          expect(existsSync(secretCopy("user-x"))).toBe(true);
        } finally {
          chmodSync(legacyDir, 0o700);
        }
      });

      test("promotion: it removes only after the destination is confirmed: a destination that does not hold the write keeps every legacy copy, and the write does not fail", () => {
        const original = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        writeCloudCredentials(original);
        writeCloudCredentials(learned(original), process.env, {
          // The destination lost the write right after it (a store that took it and does not give it back).
          afterCredentialWrite: () => rmSync(secretCopy("user-x"), { force: true }),
        });
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(existsSync(secretCopy("_legacy"))).toBe(true);
      });

      test("promotion: a removal the store does not do leaves the copy and does not fail the write (in doubt the copy is kept)", () => {
        const original = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        writeCloudCredentials(original);
        setMode("nodelete");
        expect(() => writeCloudCredentials(learned(original))).not.toThrow();
        setMode("ok");
        expect(existsSync(secretCopy("user-x"))).toBe(true);
        expect(existsSync(secretCopy("_legacy"))).toBe(true);
      });

      test("promotion: a write the secret store refuses lands the account in the file store, and the account's login reads back", () => {
        const original = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        writeCloudCredentials(original);
        setMode("fail");
        expect(() => writeCloudCredentials(learned(original))).not.toThrow();
        setMode("ok");
        expect(readCloudCredentialsForUser("user-x")?.refreshToken).toBe("refresh-a");
        expect(readCloudCredentials()?.user?.id).toBe("user-x");
      });

      test("promotion: a login of ANOTHER account (no tie to the legacy login) taking the selection leaves the legacy login saved in the file store and in the secret store, and B is the selected login", () => {
        const legacyA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        // A in BOTH stores (the first write refused, the second accepted), as the active legacy login.
        setMode("fail");
        writeCloudCredentials(legacyA);
        setMode("ok");
        writeCloudCredentials(legacyA);
        // The secret store took the second write and dropped the older file copy; the file copy is put back (an older version's).
        writeFileCopy("_legacy", legacyA);
        expect(existsSync(secretCopy("_legacy"))).toBe(true);
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(true);
        const loginB = {
          ...versioned("refresh-b", 3),
          user: { id: "user-b", email: "b@example.test" },
          loginId: "login-b",
        } as CloudCredentials;
        writeCloudCredentials(loginB);
        // B is saved under its account and is the active login.
        expect(readFileSync(secretCopy("user-b"), "utf8")).toContain("refresh-b");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(readCloudCredentials()?.user?.id).toBe("user-b");
        // A stays where it was, in both stores, untouched and not revoked (nothing here reaches the Console).
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        expect(readFileSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"), "utf8")).toContain(
          "refresh-a",
        );
      });

      test("promotion: the same login renewed (a new refresh token with the same loginId) that learned its account is the legacy login's: both copies are removed", () => {
        const legacyA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        setMode("fail");
        writeCloudCredentials(legacyA);
        setMode("ok");
        writeCloudCredentials(legacyA);
        writeCloudCredentials({
          ...legacyA,
          refreshToken: "refresh-a2",
          user: { id: "user-x", email: "x@example.test" },
        } as CloudCredentials);
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a2");
      });

      test("promotion: a renewal that rotated the token of a login with NO loginId and learned the account in the same write cannot be tied to the legacy login: the legacy copies are kept, never guessed", () => {
        const legacyA = { ...versioned("refresh-a", 1), user: undefined } as CloudCredentials;
        writeCloudCredentials(legacyA);
        writeCloudCredentials({
          ...legacyA,
          refreshToken: "refresh-a2",
          user: { id: "user-x", email: "x@example.test" },
        } as CloudCredentials);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a2");
      });

      test("promotion: a renewal that says it replaces the legacy login's token (rotation, no loginId, the account learned in the same write) is proven to be the legacy login's: both copies are removed", () => {
        const legacyA = { ...versioned("refresh-a", 1), user: undefined } as CloudCredentials;
        writeCloudCredentials(legacyA);
        writeFileCopy("_legacy", legacyA);
        writeCloudCredentials(
          {
            ...legacyA,
            refreshToken: "refresh-a2",
            user: { id: "user-x", email: "x@example.test" },
          } as CloudCredentials,
          process.env,
          { replacesRefreshToken: "refresh-a" },
        );
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a2");
      });

      test("promotion: a renewal that replaces ANOTHER token than the legacy login's does not take the legacy login's copies", () => {
        const legacyA = { ...versioned("refresh-a", 1), user: undefined } as CloudCredentials;
        writeCloudCredentials(legacyA);
        writeCloudCredentials(
          {
            ...legacyA,
            refreshToken: "refresh-z2",
            user: { id: "user-z", email: "z@example.test" },
          } as CloudCredentials,
          process.env,
          { replacesRefreshToken: "refresh-z" },
        );
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
      });

      // COR-N5: the two stores may hold DIFFERENT versions of the legacy login (a renewal the secret store refused fell back to
      // the file, so one store has the older token and the other the newer one).
      const divergentLegacy = (secretMinute: number, fileMinute: number): void => {
        const base = { user: undefined, loginId: "login-a" };
        writeCloudCredentials({ ...versioned("refresh-a-secret", secretMinute), ...base } as CloudCredentials);
        writeFileCopy("_legacy", { ...versioned("refresh-a-file", fileMinute), ...base } as CloudCredentials);
      };

      for (const [name, secretMinute, fileMinute] of [
        ["the file copy is the newer one", 1, 2],
        ["the secret store copy is the newer one", 2, 1],
      ] as const) {
        test(`COR-N5 promotion (diverging versions, ${name}): the promoted login is the same login (the same loginId), so BOTH legacy copies are removed, not only the one that equals the newest token`, () => {
          divergentLegacy(secretMinute, fileMinute);
          const newest = secretMinute > fileMinute ? "refresh-a-secret" : "refresh-a-file";
          expect(readCloudCredentials()?.refreshToken).toBe(newest);
          writeCloudCredentials({
            ...versioned(newest, 3),
            loginId: "login-a",
            user: { id: "user-x", email: "x@example.test" },
          } as CloudCredentials);
          expect(existsSync(secretCopy("_legacy"))).toBe(false);
          expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
          expect(readFileSync(secretCopy("user-x"), "utf8")).toContain(newest);
        });
      }

      test("COR-N5 promotion (diverging versions): another login in the legacy slot of one store is not of the lineage and stays", () => {
        writeCloudCredentials({
          ...versioned("refresh-a-secret", 2),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        // The file copy is another login (older): a different loginId and token.
        writeFileCopy("_legacy", {
          ...versioned("refresh-b", 1),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        writeCloudCredentials({
          ...versioned("refresh-a-secret", 3),
          loginId: "login-a",
          user: { id: "user-x", email: "x@example.test" },
        } as CloudCredentials);
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(readFileSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"), "utf8")).toContain(
          "refresh-b",
        );
      });

      test("COR-N5 (diverging versions an older version left, a third account selected): the logout removes the legacy position, which proves nothing about the login saved under its account in a store with no list: incomplete, exit 1, never removed; the login under its account and the third account are kept", async () => {
        divergentLegacy(1, 2);
        const client = {
          logout: async () => {
            // The promotion, as an older version did it: the account's login is saved and only the newest copy was removed.
            writeCloudCredentials({
              ...versioned("refresh-a-file", 3),
              loginId: "login-a",
              user: { id: "user-x", email: "x@example.test" },
            } as CloudCredentials);
            writeCloudCredentials(accountCSecret());
            // What an older version left behind: the older secret store copy of the legacy login.
            writeFileSync(
              secretCopy("_legacy"),
              JSON.stringify({ ...versioned("refresh-a-secret", 1), user: undefined, loginId: "login-a" }),
              { mode: 0o600 },
            );
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        expect(result).toMatchObject({
          localRemoval: "incomplete",
          success: false,
          loggedOut: false,
          incompleteReason: "may-be-renewal",
        });
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a-file");
        expect(readFileSync(secretCopy("user-c"), "utf8")).toContain("refresh-c");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
      });

      test("N1 with rotation (control, no third account): the login learned its account and rotated its token, keeping its loginId; this very removal found it under the account and removed it: removed, exit 0, never a false incomplete", async () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        const client = {
          logout: async () => {
            writeCloudCredentials({
              ...versioned("refresh-a2", 2),
              loginId: "login-a",
              user: { id: "user-x", email: "x@example.test" },
            } as CloudCredentials);
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        expect(result).toMatchObject({ localRemoval: "removed", success: true, loggedOut: true });
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(readCloudCredentials()).toBeNull();
      });

      test("N6 (the outcome is fixed): a login only the file store holds, the selection moved to a third account while the request was out and nothing else of the login exists: the logout cannot confirm that nothing of it is left on this machine: incomplete, exit 1; the file copy is removed and the third account is kept", async () => {
        setMode("fail");
        writeCloudCredentials(accountAFile());
        setMode("ok");
        const client = {
          logout: async () => {
            writeCloudCredentials(accountCSecret());
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        expect(result).toMatchObject({
          localRemoval: "incomplete",
          success: false,
          incompleteReason: "may-be-renewal",
        });
        expect(existsSync(legacyFileCopyPath())).toBe(false);
        expect(readFileSync(secretCopy("user-c"), "utf8")).toContain("refresh-c");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
      });

      test("N8: a legacy login that cannot be read when the account takes the selection (a corrupt file copy) is not told: every copy stays, the write does not fail and the account's login is saved", () => {
        setMode("fail");
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        setMode("ok");
        writeFileSync(legacyFileCopyPath(), "{broken", { mode: 0o600 });
        expect(() =>
          writeCloudCredentials({
            ...versioned("refresh-a", 2),
            loginId: "login-a",
            user: { id: "user-x", email: "x@example.test" },
          } as CloudCredentials),
        ).not.toThrow();
        expect(existsSync(legacyFileCopyPath())).toBe(true);
        expect(existsSync(secretCopy("user-x"))).toBe(true);
      });

      // CDX-B20/N30 of 281ac1c: a promotion whose removal of the legacy copy had no effect, then a third account selected.
      for (const rotate of [false, true] as const) {
        test(`CDX-B20 (promotion whose removal had no effect, ${rotate ? "with" : "without"} rotation): the legacy copy A stays in the secret store next to the account's copy, a third account takes the selection and the logout removes the legacy position: incomplete, exit 1, never removed; the account's login and the third account are kept`, async () => {
          const base = () =>
            ({ ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" }) as CloudCredentials;
          writeCloudCredentials(base());
          const client = {
            logout: async () => {
              setMode("nodelete");
              writeCloudCredentials({
                ...base(),
                ...(rotate ? { refreshToken: "refresh-a2" } : {}),
                user: { id: "user-x", email: "x@example.test" },
              } as CloudCredentials);
              setMode("ok");
              writeCloudCredentials(accountCSecret());
              throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
            },
          } as unknown as ConsoleApiClient;
          const result = await logoutWith(client);
          expect(result).toMatchObject({
            localRemoval: "incomplete",
            success: false,
            incompleteReason: "may-be-renewal",
          });
          expect(readFileSync(secretCopy("user-x"), "utf8")).toContain(rotate ? "refresh-a2" : "refresh-a");
          expect(readFileSync(secretCopy("user-c"), "utf8")).toContain("refresh-c");
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
        });
      }

      // The other direction: the logout is of the account that the login learned, the legacy copy is what is left.
      test("CDX-B20 (the other direction, the account's logout, the legacy copy left, the account's token rotated, the same loginId): the legacy copy is the same login and goes with it: removed, nothing of the login is left in either position", () => {
        setMode("nodelete");
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: { id: "user-x", email: "x@example.test" },
          loginId: "login-a",
        } as CloudCredentials);
        setMode("ok");
        // The account's login was renewed since (a new token, the same loginId); the legacy copy is the older version.
        writeCloudCredentials({
          ...versioned("refresh-a2", 2),
          user: { id: "user-x", email: "x@example.test" },
          loginId: "login-a",
        } as CloudCredentials);
        expect(existsSync(secretCopy("_legacy"))).toBe(true);
        const outcome = deleteCloudCredentialsOfLogout({
          refreshTokens: ["refresh-a2"],
          userId: "user-x",
          userEmail: "x@example.test",
          loginId: "login-a",
        });
        expect(outcome).toMatchObject({ removed: 2, ambiguousKept: false });
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
      });

      test("CDX-B20 (the other direction, no loginId anywhere): a legacy copy of a login saved before loginId existed, with another token, cannot be told to be the account's login: it stays and the account's login is removed (the declared limit)", () => {
        setMode("nodelete");
        writeCloudCredentials({ ...versioned("refresh-a", 1), user: undefined } as CloudCredentials);
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: { id: "user-x", email: "x@example.test" },
        } as CloudCredentials);
        setMode("ok");
        writeCloudCredentials({
          ...versioned("refresh-a2", 2),
          user: { id: "user-x", email: "x@example.test" },
        } as CloudCredentials);
        const outcome = deleteCloudCredentialsOfLogout({
          refreshTokens: ["refresh-a2"],
          userId: "user-x",
          userEmail: "x@example.test",
        });
        expect(outcome.removed).toBe(1);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
      });

      // CDX-B21 of 281ac1c: a login that is NOT the one being promoted or removed must survive.
      test("CDX-B21 (the late `whoami` of A): A was read as the active login; while `me` was out a NEW login B (another loginId) took the legacy slot and the selection; A's identity is NOT stored (no copy under the account), and B stays saved, selected and readable", async () => {
        const accountA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        const loginB = { ...versioned("refresh-b", 3), user: undefined, loginId: "login-b" } as CloudCredentials;
        writeCloudCredentials(accountA);
        const consoleForWhoami = {
          me: async () => {
            // Another terminal logs in as B: the secret store refuses that write, so B lands in the file store's legacy slot.
            setMode("fail");
            writeCloudCredentials(loginB);
            setMode("ok");
            return {
              user: { id: "user-x", email: "x@example.test" },
              organization: { id: "org_1", name: "Acme" },
              localInstallation: { id: "ins_machine" },
              scopes: [],
              accessTokenExpiresAt: accountA.accessTokenExpiresAt,
            };
          },
        } as unknown as ConsoleApiClient;
        const log = console.log;
        console.log = () => {};
        try {
          await runWhoami({ json: true }, { client: consoleForWhoami });
        } finally {
          console.log = log;
        }
        // The `whoami` lost the selection: it stores NOTHING (no second copy of A under the account), and B is still the
        // selected, readable login.
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(readFileSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"), "utf8")).toContain(
          "refresh-b",
        );
      });

      test("CDX-B21 control (the `whoami` of the login that is still the active one): the account is learned, the login takes the selection and the legacy copy goes", async () => {
        const accountA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        writeCloudCredentials(accountA);
        const consoleForWhoami = {
          me: async () => ({
            user: { id: "user-x", email: "x@example.test" },
            organization: { id: "org_1", name: "Acme" },
            localInstallation: { id: "ins_machine" },
            scopes: [],
            accessTokenExpiresAt: accountA.accessTokenExpiresAt,
          }),
        } as unknown as ConsoleApiClient;
        const log = console.log;
        console.log = () => {};
        try {
          await runWhoami({ json: true }, { client: consoleForWhoami });
        } finally {
          console.log = log;
        }
        expect(readCloudCredentials()?.user?.id).toBe("user-x");
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
      });

      test("CDX-B21 (the logout of A with B in the other store of the legacy slot): A is in the file store (newer), B in the secret store (another loginId): only A's copy is removed; B stays saved and selectable; nothing is reported as the removal of B", () => {
        writeCloudCredentials({
          ...versioned("refresh-b", 1),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        writeFileCopy("_legacy", {
          ...versioned("refresh-a", 2),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-a");
        const outcome = deleteCloudCredentialsOfLogout({ refreshTokens: ["refresh-a"], loginId: "login-a" });
        // B names nothing, so the command says it cannot tell it from a renewal (the contract of N28): kept and said.
        expect(outcome).toMatchObject({ removed: 1, ambiguousKept: true, ambiguousReason: "names-nothing" });
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-b");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
      });

      test("CDX-B21 (the same, a removal the store does not do): the removal of A's copy from the secret store has no effect while B is in the file store: a retryable error, never a success", () => {
        writeFileCopy("_legacy", {
          ...versioned("refresh-b", 1),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        writeCloudCredentials({
          ...versioned("refresh-a", 2),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileCopy("_legacy", {
          ...versioned("refresh-b", 1),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        setMode("nodelete");
        expect(() => deleteCloudCredentialsOfLogout({ refreshTokens: ["refresh-a"], loginId: "login-a" })).toThrow(
          /Try again/,
        );
        setMode("ok");
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        expect(readFileSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"), "utf8")).toContain(
          "refresh-b",
        );
      });

      test("CDX-B21 (divergent versions of the SAME login in both stores): both are removed by the logout, whichever is the newer", () => {
        writeCloudCredentials({
          ...versioned("refresh-a-secret", 2),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileCopy("_legacy", {
          ...versioned("refresh-a-file", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        const outcome = deleteCloudCredentialsOfLogout({ refreshTokens: ["refresh-a-secret"], loginId: "login-a" });
        expect(outcome).toMatchObject({ removed: 1, ambiguousKept: false });
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
      });

      // COR-N2 of 891faa8: the late `whoami` leaves nothing behind, so a later logout of A is complete.
      test("COR-N2 (the late whoami, then the logouts): B and then A are logged out with nothing of A left under the account: the logout of A is removed, never a success with A saved", () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        // The `whoami` of A lost the selection to B (B in the file store's legacy slot): the write is refused by its condition.
        setMode("fail");
        writeCloudCredentials({
          ...versioned("refresh-b", 3),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        setMode("ok");
        writeCloudCredentials(
          {
            ...versioned("refresh-a", 1),
            user: { id: "user-x", email: "x@example.test" },
            loginId: "login-a",
          } as CloudCredentials,
          process.env,
          { writeIf: (active) => active?.loginId === "login-a" },
        );
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        deleteCloudCredentialsOfLogout({ refreshTokens: ["refresh-b"], loginId: "login-b" });
        const outcome = deleteCloudCredentialsOfLogout({ refreshTokens: ["refresh-a"], loginId: "login-a" });
        expect(outcome).toMatchObject({ removed: 1, ambiguousKept: false });
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
      });

      test("COR-N2 (a condition that says no): nothing is stored and nothing is activated, and a selection that cannot be read is told to the condition", () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        let seen: { readFailed: boolean } | null = null;
        writeCloudCredentials(
          {
            ...versioned("refresh-a", 1),
            user: { id: "user-x", email: "x@example.test" },
            loginId: "login-a",
          } as CloudCredentials,
          process.env,
          {
            writeIf: (_active, context) => {
              seen = context;
              return false;
            },
          },
        );
        expect(seen).not.toBeNull();
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-a");
        expect(readCloudCredentials()?.user?.id).toBeUndefined();
      });

      // COR-N3 of 891faa8: a NEW login of the same account took the slot while the `whoami` waited for `me`.
      test("COR-N3 (the late whoami of A, a new login B of the SAME account in the meantime): B stays in the account's slot and selected; A's identity does not overwrite it", async () => {
        const accountA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        writeCloudCredentials(accountA);
        const consoleForWhoami = {
          me: async () => {
            writeCloudCredentials({
              ...versioned("refresh-b", 3),
              user: { id: "user-x", email: "x@example.test" },
              loginId: "login-b",
            } as CloudCredentials);
            return {
              user: { id: "user-x", email: "x@example.test" },
              organization: { id: "org_1", name: "Acme" },
              localInstallation: { id: "ins_machine" },
              scopes: [],
              accessTokenExpiresAt: accountA.accessTokenExpiresAt,
            };
          },
        } as unknown as ConsoleApiClient;
        const log = console.log;
        console.log = () => {};
        try {
          await runWhoami({ json: true }, { client: consoleForWhoami });
        } finally {
          console.log = log;
        }
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-b");
        expect(readFileSync(secretCopy("user-x"), "utf8")).not.toContain("refresh-a");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
      });

      // COR-N4 of 891faa8: the real renewal passes the token it replaces.
      test("COR-N4 (the real renewal): a login saved before loginId existed whose renewal learned the account: the renewal says which token it replaced and both copies of the legacy login go", async () => {
        const legacy = { ...versioned("refresh-a", 1), user: undefined } as CloudCredentials;
        writeCloudCredentials(legacy);
        writeFileCopy("_legacy", legacy);
        const renewed = {
          ...versioned("refresh-a2", 2),
          user: { id: "user-x", email: "x@example.test" },
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        } as CloudCredentials;
        const result = await refreshCredentialsForStore({
          client: { refresh: async () => renewed } as unknown as ConsoleApiClient,
          credentials: legacy,
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
        });
        expect(result.refreshToken).toBe("refresh-a2");
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a2");
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
      });

      // COR-N1 of 891faa8: a login over a legacy one, then the logout: the legacy login is not selected again.
      test("COR-N1 (secret store): a new login over a legacy one, then the logout of the new one: nothing is selected, the legacy login stays saved and is told, and no later read picks it up", async () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        writeCloudCredentials({
          ...versioned("refresh-x", 3),
          user: { id: "user-x", email: "x@example.test" },
          loginId: "login-x",
        } as CloudCredentials);
        const client = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        expect(result).toMatchObject({ localRemoval: "removed", success: true, unselectedLogin: true });
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        expect(existsSync(join(getCloudAuthDir(), "active.json"))).toBe(false);
        expect(readCloudCredentials()).toBeNull();
      });

      // COR-N2 of 08ae482 / CX-COR-N1: the second logout reaches the legacy login in the secret store too.
      test("COR-N2 (secret store): after the logout of the new login, the second logout removes the legacy login it left selected-by-nobody: removed, exit 0, and the third says none-found", async () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        writeCloudCredentials({
          ...versioned("refresh-x", 3),
          user: { id: "user-x", email: "x@example.test" },
          loginId: "login-x",
        } as CloudCredentials);
        const ok = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        await logoutWith(ok);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        const second = await logoutWith(ok);
        expect(second).toMatchObject({ localRemoval: "removed", success: true });
        expect(lastLogoutExit).toBe(0);
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(readCloudCredentials()).toBeNull();
        const third = await logoutWith(ok);
        expect(third).toMatchObject({ localRemoval: "none-found" });
      });

      // CX-B21 of 08ae482: the login is READ as holding the refused token and the second look does not show it in any store.
      const resetStores = () => {
        rmSync(join(shimDir, "store"), { recursive: true, force: true });
        rmSync(join(shimDir, "failfind-after"), { force: true });
        rmSync(join(shimDir, "ffcount"), { force: true });
        rmSync(join(getCloudAuthDir(), "users"), { recursive: true, force: true });
        rmSync(join(getCloudAuthDir(), "active.json"), { force: true });
      };
      const fileCopyOf = (id: string) => join(getCloudAuthDir(), "users", id, "credentials.json");

      test("CX-B21 (the active login: A newest in the secret store, B older in the file store; the lookup answers once and then refuses): whatever the moment it stops answering, B's file copy is never removed and the answer is never 'removed' with A still there", () => {
        const outcomes: string[] = [];
        for (let answers = 0; answers <= 6; answers++) {
          resetStores();
          writeCloudCredentials({
            ...versioned("refresh-a", 3),
            user: sameSlotUser,
            loginId: "login-a",
          } as CloudCredentials);
          writeFileCopy("user-x", {
            ...versioned("refresh-b", 1),
            user: sameSlotUser,
            loginId: "login-b",
          } as CloudCredentials);
          writeFileSync(join(shimDir, "failfind-after"), `user-x ${answers}`);
          const outcome = deleteCloudCredentialsIfHolding("refresh-a");
          outcomes.push(outcome);
          rmSync(join(shimDir, "failfind-after"), { force: true });
          // B is another login of the slot: it is never removed on the strength of a lookup that stopped answering.
          expect(readFileSync(fileCopyOf("user-x"), "utf8")).toContain("refresh-b");
          if (outcome === "busy") expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a");
          if (outcome === "removed") expect(existsSync(secretCopy("user-x"))).toBe(false);
        }
        expect(outcomes).toContain("busy");
      });

      test("CX-B21 (an inactive login: the refused A is the newest of a slot that is not the selected one, B older in the file store; the lookup answers N times and then refuses): B's file copy is never removed", () => {
        const outcomes: string[] = [];
        for (let answers = 0; answers <= 8; answers++) {
          resetStores();
          writeCloudCredentials({
            ...versioned("refresh-a", 3),
            user: sameSlotUser,
            loginId: "login-a",
          } as CloudCredentials);
          writeFileCopy("user-x", {
            ...versioned("refresh-b", 1),
            user: sameSlotUser,
            loginId: "login-b",
          } as CloudCredentials);
          writeCloudCredentials({
            ...versioned("refresh-y", 5),
            user: { id: "user-y", email: "y@example.test" },
            loginId: "login-y",
          } as CloudCredentials);
          writeFileSync(join(shimDir, "failfind-after"), `user-x ${answers}`);
          const outcome = deleteCloudCredentialsIfHolding("refresh-a");
          outcomes.push(outcome);
          rmSync(join(shimDir, "failfind-after"), { force: true });
          expect(readFileSync(fileCopyOf("user-x"), "utf8")).toContain("refresh-b");
          expect(readFileSync(secretCopy("user-y"), "utf8")).toContain("refresh-y");
          if (outcome === "busy") expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a");
        }
        expect(outcomes).toContain("busy");
      });

      // CX-B22 of 08ae482: the secret store refuses the write of the renewal while another login holds the file copy of the slot.
      const bActiveAInFile = () => {
        const loginB = { ...versioned("refresh-b", 3), user: sameSlotUser, loginId: "login-b" } as CloudCredentials;
        writeCloudCredentials(loginB);
        writeFileCopy("user-x", {
          ...versioned("refresh-a", 1),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        return loginB;
      };
      const renewedB = (): CloudCredentials =>
        ({
          ...versioned("refresh-b2", 0),
          updatedAt: new Date().toISOString(),
          user: sameSlotUser,
          loginId: "login-b",
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }) as CloudCredentials;

      test("CX-B22 (the renewal, the secret store refuses the write, A holds the file copy): A is not overwritten, B stays the saved login, and the renewal is kept to be stored later", async () => {
        const loginB = bActiveAInFile();
        const renewed = renewedB();
        const result = await refreshCredentialsForStore({
          client: {
            refresh: async () => {
              setMode("fail");
              return renewed;
            },
          } as unknown as ConsoleApiClient,
          credentials: loginB,
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
        });
        setMode("ok");
        expect(result.refreshToken).toBe("refresh-b2");
        // Reopened from disk: A's file copy is exactly A, B's secret copy is B (the old token), B is what is read, and the renewal
        // that consumed B's token is marked as pending.
        expect(readFileSync(fileCopyOf("user-x"), "utf8")).toContain("refresh-a");
        expect(readFileSync(fileCopyOf("user-x"), "utf8")).not.toContain("refresh-b2");
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-b");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(isRefreshUncertain("refresh-b")).toBe(true);
      });

      test("CX-B22 (the logout's own writer, the same refusal): the logout is sent with the renewal, A's file copy is not overwritten and nothing says the renewal was stored", async () => {
        bActiveAInFile();
        const renewed = renewedB();
        const sent: string[] = [];
        let first = true;
        let fileCopyWhenSent = "";
        const client = {
          logout: async (request: { refreshToken: string }) => {
            sent.push(request.refreshToken);
            // What the slot's file copy holds while the logout request is out (the logout of the account removes the saved logins of
            // that account afterwards, A's included, so the proof is taken here).
            fileCopyWhenSent = readFileSync(fileCopyOf("user-x"), "utf8");
            if (first) {
              first = false;
              throw new CloudAuthError("AUTH_EXPIRED", "expired", { status: 401 });
            }
            return { success: true };
          },
          refresh: async () => {
            setMode("fail");
            return renewed;
          },
        } as unknown as ConsoleApiClient;
        const result = await logoutWith(client);
        setMode("ok");
        expect(sent).toEqual(["refresh-b", "refresh-b2"]);
        expect(result).toMatchObject({ success: true, revoked: true });
        expect(fileCopyWhenSent).toContain("refresh-a");
        expect(fileCopyWhenSent).not.toContain("refresh-b2");
        // The renewal was not stored, so the token it consumed stays marked (a writer that said "stored" would have cleared it).
        expect(isRefreshUncertain("refresh-b")).toBe(true);
      });

      // CX-B20 / COR-N1 of 08ae482, by the command, with the times a real renewal has (it is dated when the answer arrives).
      test("CX-B20 (the command, real times): A in the secret store, B (no name) stored later in the file store while the renewal is out, the renewal of A learns X and is dated NOW: B is still the login a new reading finds, A's renewal is where A was, nothing is created under X, and the logouts of B and then A leave nothing", async () => {
        const accountA = {
          ...versioned("refresh-a", 0),
          updatedAt: new Date(Date.now() - 10_000).toISOString(),
          user: undefined,
          loginId: "login-a",
          accessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        } as CloudCredentials;
        writeCloudCredentials(accountA);
        let expired = true;
        await quietWhoami({
          me: async () => {
            if (expired) {
              expired = false;
              throw new CloudAuthError("AUTH_EXPIRED", "expired", { status: 401 });
            }
            return meOf(null);
          },
          refresh: async () => {
            setMode("fail");
            writeCloudCredentials({
              ...versioned("refresh-b", 0),
              updatedAt: new Date(Date.now() - 1_000).toISOString(),
              user: undefined,
              loginId: "login-b",
            } as CloudCredentials);
            setMode("ok");
            return {
              ...versioned("refresh-a2", 0),
              updatedAt: new Date().toISOString(),
              user: sameSlotUser,
              loginId: "login-a",
              accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            } as CloudCredentials;
          },
        } as unknown as ConsoleApiClient);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a2");
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(existsSync(fileCopyOf("user-x"))).toBe(false);
        const ok = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        await logoutWith(ok);
        expect(existsSync(fileCopyOf("_legacy"))).toBe(false);
        const second = await logoutWith(ok);
        expect(second).toMatchObject({ localRemoval: "removed", success: true });
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(readCloudCredentials()).toBeNull();
      });

      const quietWhoami = async (client: ConsoleApiClient): Promise<void> => {
        const log = console.log;
        console.log = () => {};
        try {
          await runWhoami({ json: true }, { client });
        } finally {
          console.log = log;
        }
      };
      const meOf = (accessTokenExpiresAt: string | null) => ({
        user: { id: "user-x", email: "x@example.test" },
        organization: { id: "org_1", name: "Acme" },
        localInstallation: { id: "ins_machine" },
        scopes: [],
        accessTokenExpiresAt,
      });

      // CDX-B20/N30 of 891faa8, by the command from start to end: the late whoami of A, then the logout of B and the logout of A.
      test("CDX-B20 (the command, whole sequence): A in the secret store, B newer in the file store, the whoami of A learns X while B is the active login, then the logout of B and the logout of A: nothing of A is left anywhere and the last logout says removed only because it is", async () => {
        const accountA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        writeCloudCredentials(accountA);
        await quietWhoami({
          me: async () => {
            setMode("fail");
            writeCloudCredentials({
              ...versioned("refresh-b", 3),
              user: undefined,
              loginId: "login-b",
            } as CloudCredentials);
            setMode("ok");
            return meOf(accountA.accessTokenExpiresAt);
          },
        } as unknown as ConsoleApiClient);
        // The whoami lost the selection: nothing of A under the account.
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        const sent: string[] = [];
        const down = {
          logout: async (input: { refreshToken: string }) => {
            sent.push(input.refreshToken);
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        const first = await logoutWith(down);
        expect(lastLogoutExit).toBe(1);
        // B (the active login) is removed from the file store; A (no name) is saved next to it, so the command says it cannot tell.
        expect(first).toMatchObject({ localRemoval: "incomplete", success: false });
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        expect(sent).toEqual(["refresh-b"]);
        const second = await logoutWith(down);
        expect(lastLogoutExit).toBe(0);
        expect(second).toMatchObject({ localRemoval: "removed", success: true });
        expect(sent).toEqual(["refresh-b", "refresh-a"]);
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readCloudCredentials()).toBeNull();
      });

      // CDX-B21 of 891faa8: a refusal of the renewal of A removes A and never B, the other login of the same position.
      test("CDX-B21 (the command, a refused renewal): A newer in the file store and B in the secret store, same position, no names, other loginIds: the refusal removes only A's copy; B stays saved and selected, nothing was asked of the Console for B, and the command says it cannot tell (incomplete, exit 1)", async () => {
        writeCloudCredentials({
          ...versioned("refresh-b", 1),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        setMode("fail");
        writeCloudCredentials({
          ...versioned("refresh-a", 2),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        setMode("ok");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-a");
        const sent: string[] = [];
        const refused = {
          logout: async (input: { refreshToken: string }) => {
            sent.push(input.refreshToken);
            throw new CloudAuthError("AUTH_EXPIRED", "expired", { status: 401 });
          },
          refresh: async () => {
            throw new CloudAuthError("AUTH_EXPIRED", "revoked", { status: 401 });
          },
        } as unknown as ConsoleApiClient;
        const result = await logoutWith(refused);
        expect(result).toMatchObject({ localRemoval: "incomplete", success: false, incompleteReason: "names-nothing" });
        expect(lastLogoutExit).toBe(1);
        expect(sent.includes("refresh-b")).toBe(false);
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-b");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
      });

      // CDX-B21 of 891faa8: the destination is already taken by a new login of the same account, then the late answer arrives.
      test("CDX-B21 (the command, the renewal of A learns X while a NEW login B of X took the slot): the renewal is not stored over B; B stays saved and selected", async () => {
        const accountA = {
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
          accessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        } as CloudCredentials;
        writeCloudCredentials(accountA);
        let expired = true;
        await quietWhoami({
          me: async () => {
            if (expired) {
              expired = false;
              throw new CloudAuthError("AUTH_EXPIRED", "expired", { status: 401 });
            }
            return meOf(null);
          },
          refresh: async () => {
            // While the renewal waited for the Console, a new login B of the SAME account was saved and selected.
            writeCloudCredentials({
              ...versioned("refresh-b", 3),
              user: { id: "user-x", email: "x@example.test" },
              loginId: "login-b",
            } as CloudCredentials);
            return {
              ...versioned("refresh-a2", 2),
              user: { id: "user-x", email: "x@example.test" },
              loginId: "login-a",
              accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            } as CloudCredentials;
          },
        } as unknown as ConsoleApiClient);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-b");
        expect(readFileSync(secretCopy("user-x"), "utf8")).not.toContain("refresh-a2");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
      });

      test("CDX-B21 (the command, a renewal of A learns X while B, another account, is the active login): the renewal is stored under X but does not take the selection from B", async () => {
        const accountA = {
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
          accessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        } as CloudCredentials;
        writeCloudCredentials(accountA);
        let expired = true;
        const loginOfB = {
          ...versioned("refresh-b", 3),
          user: { id: "user-y", email: "y@example.test" },
          loginId: "login-b",
        } as CloudCredentials;
        await quietWhoami({
          me: async () => {
            if (expired) {
              expired = false;
              throw new CloudAuthError("AUTH_EXPIRED", "expired", { status: 401 });
            }
            return meOf(null);
          },
          refresh: async () => {
            writeCloudCredentials(loginOfB);
            return {
              ...versioned("refresh-a2", 2),
              user: { id: "user-x", email: "x@example.test" },
              loginId: "login-a",
              accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            } as CloudCredentials;
          },
        } as unknown as ConsoleApiClient);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(readFileSync(secretCopy("user-y"), "utf8")).toContain("refresh-b");
      });

      test("COR-N8 (the account's logout, the legacy slot half unreadable): a readable legacy copy of the same login in one store and a corrupt copy in the other: the logout never concludes that nothing is left: incomplete (unconfirmed), and it removes the account's own login", () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: { id: "user-x", email: "x@example.test" },
          loginId: "login-a",
        } as CloudCredentials);
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        mkdirSync(join(getCloudAuthDir(), "users", "_legacy"), { recursive: true, mode: 0o700 });
        writeFileSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"), "{broken", { mode: 0o600 });
        const outcome = deleteCloudCredentialsOfLogout({
          refreshTokens: ["refresh-a"],
          userId: "user-x",
          userEmail: "x@example.test",
          loginId: "login-a",
        });
        expect(outcome).toMatchObject({ ambiguousKept: true, ambiguousReason: "unconfirmed" });
        expect(outcome.removed).toBeGreaterThanOrEqual(1);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
      });

      // N1 of the security lens of cfa4164: the renewal of the ACTIVE login must reach the disk while another login of the same
      // slot sits in the other store.
      const renewActive = async (active: CloudCredentials, renewed: CloudCredentials): Promise<CloudCredentials> =>
        refreshCredentialsForStore({
          client: { refresh: async () => renewed } as unknown as ConsoleApiClient,
          credentials: active,
          write: writeCloudCredentials,
          delete: deleteCloudCredentials,
        });
      const sameSlotUser = { id: "user-x", email: "x@example.test" };

      test("SEC-N1 (the renewal of the active login B, newer in the file store, A of the same account in the secret store): the renewal is stored in the file store in place, A in the secret store is not touched, and B stays the active login", async () => {
        const loginA = { ...versioned("refresh-a", 1), user: sameSlotUser, loginId: "login-a" } as CloudCredentials;
        const loginB = { ...versioned("refresh-b", 3), user: sameSlotUser, loginId: "login-b" } as CloudCredentials;
        writeCloudCredentials(loginA);
        setMode("fail");
        writeCloudCredentials(loginB);
        setMode("ok");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        const renewed = {
          ...versioned("refresh-b2", 4),
          user: sameSlotUser,
          loginId: "login-b",
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        } as CloudCredentials;
        const result = await renewActive(loginB, renewed);
        expect(result.refreshToken).toBe("refresh-b2");
        // Reopened from disk: B' is the saved and active login, A is intact where it was.
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b2");
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a");
        expect(readFileSync(secretCopy("user-x"), "utf8")).not.toContain("refresh-b");
        expect(isRefreshUncertain("refresh-b")).toBe(false);
      });

      test("SEC-N1 (the other way: B newer in the secret store, A of the same account older in the file store): the renewal is stored in the secret store and the file copy of A stays", async () => {
        const loginA = { ...versioned("refresh-a", 1), user: sameSlotUser, loginId: "login-a" } as CloudCredentials;
        const loginB = { ...versioned("refresh-b", 3), user: sameSlotUser, loginId: "login-b" } as CloudCredentials;
        writeCloudCredentials(loginB);
        writeFileCopy("user-x", loginA);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        const renewed = {
          ...versioned("refresh-b2", 4),
          user: sameSlotUser,
          loginId: "login-b",
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        } as CloudCredentials;
        await renewActive(loginB, renewed);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b2");
        expect(readFileSync(join(getCloudAuthDir(), "users", "user-x", "credentials.json"), "utf8")).toContain(
          "refresh-a",
        );
      });

      // COR-N1 of 08ae482: the renewal of a login that is NOT the effective one is dated NOW, later than the other login's copy;
      // the effective login of the slot must still be the other one when the disk is read again.
      for (const slot of [
        { label: "a named slot", user: sameSlotUser as CloudCredentials["user"], id: "user-x" },
        { label: "the legacy slot", user: undefined as CloudCredentials["user"], id: "_legacy" },
      ]) {
        const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
        const renewalOfA = (): CloudCredentials =>
          ({
            ...versioned("refresh-a2", 0),
            updatedAt: at(0),
            user: slot.user,
            loginId: "login-a",
            accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          }) as CloudCredentials;
        const aOlder = (): CloudCredentials =>
          ({
            ...versioned("refresh-a", 0),
            updatedAt: at(10_000),
            user: slot.user,
            loginId: "login-a",
          }) as CloudCredentials;
        const bNewer = (): CloudCredentials =>
          ({
            ...versioned("refresh-b", 0),
            updatedAt: at(1_000),
            user: slot.user,
            loginId: "login-b",
          }) as CloudCredentials;
        const asContinuation = { continues: { refreshTokens: ["refresh-a"], loginId: "login-a" } };

        test(`COR-N1 (${slot.label}; A older in the secret store, B newer in the file store; A renews now): A's renewal is stored and B is still the login a new reading finds`, () => {
          writeCloudCredentials(aOlder());
          setMode("fail");
          writeCloudCredentials(bNewer());
          setMode("ok");
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
          const answer: unknown = writeCloudCredentials(renewalOfA(), process.env, asContinuation);
          expect(answer).toBeUndefined();
          // Read again from disk: the effective login is B, A's renewal is where A was.
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
          expect(readFileSync(secretCopy(slot.id), "utf8")).toContain("refresh-a2");
          expect(readFileSync(join(getCloudAuthDir(), "users", slot.id, "credentials.json"), "utf8")).toContain(
            "refresh-b",
          );
        });

        test(`COR-N1 (${slot.label}; B newer in the secret store, A older in the file store; A renews now): A's renewal is stored in the file store and B is still the login a new reading finds`, () => {
          writeCloudCredentials(bNewer());
          writeFileCopy(slot.id, aOlder());
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
          const answer: unknown = writeCloudCredentials(renewalOfA(), process.env, asContinuation);
          expect(answer).toBeUndefined();
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
          expect(readFileSync(join(getCloudAuthDir(), "users", slot.id, "credentials.json"), "utf8")).toContain(
            "refresh-a2",
          );
          expect(readFileSync(secretCopy(slot.id), "utf8")).toContain("refresh-b");
        });
      }

      // COR-N8 of fdb1039: the login a slot reads renews with its own date, whether or not the slot is the selected one.
      const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
      const selectOtherAccount = () =>
        writeCloudCredentials({
          ...versioned("refresh-y", 0),
          updatedAt: new Date().toISOString(),
          user: { id: "user-y", email: "y@example.test" },
          loginId: "login-y",
        } as CloudCredentials);
      for (const slot of [
        { label: "a named slot", user: sameSlotUser as CloudCredentials["user"], id: "user-x" },
        { label: "the legacy slot", user: undefined as CloudCredentials["user"], id: "_legacy" },
      ]) {
        const loginA = (): CloudCredentials =>
          ({
            ...versioned("refresh-a", 0),
            updatedAt: ago(10_000),
            user: slot.user,
            loginId: "login-a",
          }) as CloudCredentials;
        const loginB = (): CloudCredentials =>
          ({
            ...versioned("refresh-b", 0),
            updatedAt: ago(1_000),
            user: slot.user,
            loginId: "login-b",
          }) as CloudCredentials;
        const renewalOfB = (): CloudCredentials =>
          ({
            ...versioned("refresh-b2", 0),
            updatedAt: new Date().toISOString(),
            user: slot.user,
            loginId: "login-b",
            accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          }) as CloudCredentials;
        const continuesB = { continues: { refreshTokens: ["refresh-b"], loginId: "login-b" } };

        test(`COR-N8 (${slot.label} that is not selected; B, the login it reads, is in the file store, A older in the secret store): B renews with its own date and the slot still reads B`, () => {
          writeCloudCredentials(loginA());
          setMode("fail");
          writeCloudCredentials(loginB());
          setMode("ok");
          selectOtherAccount();
          expect(readCloudCredentialsForUser(slot.id)?.refreshToken).toBe("refresh-b");
          expect(writeCloudCredentials(renewalOfB(), process.env, continuesB) as unknown).toBeUndefined();
          expect(readCloudCredentialsForUser(slot.id)?.refreshToken).toBe("refresh-b2");
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-y");
          expect(readFileSync(secretCopy(slot.id), "utf8")).toContain("refresh-a");
        });

        test(`COR-N8 (${slot.label} that is not selected; B, the login it reads, is in the secret store, A older in the file store): B renews with its own date and the slot still reads B`, () => {
          writeCloudCredentials(loginB());
          writeFileCopy(slot.id, loginA());
          selectOtherAccount();
          expect(readCloudCredentialsForUser(slot.id)?.refreshToken).toBe("refresh-b");
          expect(writeCloudCredentials(renewalOfB(), process.env, continuesB) as unknown).toBeUndefined();
          expect(readCloudCredentialsForUser(slot.id)?.refreshToken).toBe("refresh-b2");
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-y");
          expect(readFileSync(join(getCloudAuthDir(), "users", slot.id, "credentials.json"), "utf8")).toContain(
            "refresh-a",
          );
          if (slot.id !== "_legacy") {
            // Y leaves: the only account left with a directory is X, and it is selected again: it is B, renewed, that is read.
            deleteCloudCredentials();
            expect(readCloudCredentials()?.refreshToken).toBe("refresh-b2");
          }
        });

        // CX-B20 of 7c2a532: the login the slot reads renews dated the same millisecond as the other login's copy, or earlier (the
        // clock went back), and the slot still reads the renewed login, whatever store holds which, and after the other account leaves.
        for (const layout of [
          { label: "B in the secret store wins by a tie, A in the file store", bIn: "secret", tie: true },
          { label: "B in the file store, newer than A in the secret store", bIn: "file", tie: false },
          { label: "B in the secret store, newer than A in the file store", bIn: "secret", tie: false },
        ] as const) {
          for (const renewalDate of ["the same millisecond as A", "earlier than A"] as const) {
            test(`CX-B20 (${slot.label}; ${layout.label}; the renewal of B is dated ${renewalDate}): the slot still reads B, renewed, with A kept`, () => {
              const base = Date.now() - 20_000;
              const aDate = new Date(base).toISOString();
              const bDate = new Date(layout.tie ? base : base + 5_000).toISOString();
              const a = { ...versioned("refresh-a", 0), updatedAt: aDate, user: slot.user, loginId: "login-a" };
              const b = { ...versioned("refresh-b", 0), updatedAt: bDate, user: slot.user, loginId: "login-b" };
              if (layout.bIn === "secret") {
                writeCloudCredentials(b as CloudCredentials);
                writeFileCopy(slot.id, a as CloudCredentials);
              } else {
                writeCloudCredentials(a as CloudCredentials);
                setMode("fail");
                writeCloudCredentials(b as CloudCredentials);
                setMode("ok");
              }
              selectOtherAccount();
              expect(readCloudCredentialsForUser(slot.id)?.refreshToken).toBe("refresh-b");
              const renewed = {
                ...renewalOfB(),
                updatedAt: new Date(renewalDate === "earlier than A" ? base - 3_000 : base).toISOString(),
              } as CloudCredentials;
              expect(writeCloudCredentials(renewed, process.env, continuesB) as unknown).toBeUndefined();
              expect(readCloudCredentialsForUser(slot.id)?.refreshToken).toBe("refresh-b2");
              const aCopy =
                layout.bIn === "secret"
                  ? readFileSync(join(getCloudAuthDir(), "users", slot.id, "credentials.json"), "utf8")
                  : readFileSync(secretCopy(slot.id), "utf8");
              expect(aCopy).toContain("refresh-a");
              if (slot.id !== "_legacy") {
                // Y leaves: X is the only account left and is selected again: B, renewed, is what it reads.
                deleteCloudCredentials();
                expect(readCloudCredentials()?.refreshToken).toBe("refresh-b2");
              }
            });
          }
        }
      }

      // COR-N6 of 08ae482: the inactive branch of the refusal when EVERY copy of the slot holds the refused token.
      test("COR-N6 (an inactive login whose copies in both stores hold the refused token): both copies go, nothing else, and the active account is untouched", () => {
        const loginA = { ...versioned("refresh-a", 3), user: sameSlotUser, loginId: "login-a" } as CloudCredentials;
        writeCloudCredentials(loginA);
        writeFileCopy("user-x", loginA);
        selectOtherAccount();
        expect(deleteCloudCredentialsIfHolding("refresh-a")).toBe("removed-inactive");
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(existsSync(join(getCloudAuthDir(), "users", "user-x", "credentials.json"))).toBe(false);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-y");
      });

      // COR-N10 of fdb1039 (the correction lens) and SEG-N2 of fdb1039 (the security lens): what the logout removes when it cannot read.
      const unselectedLegacyAlone = () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        writeCloudCredentials({
          ...versioned("refresh-x", 3),
          user: { id: "user-x", email: "x@example.test" },
          loginId: "login-x",
        } as CloudCredentials);
        deleteCloudCredentials();
      };
      test("COR-N10 (nothing selected; the legacy login is readable in the secret store and ANOTHER copy in the file store cannot be read): only the copy that cannot be read is removed, and the next logout revokes the readable login", async () => {
        unselectedLegacyAlone();
        writeFileCopy("_legacy", {
          ...versioned("refresh-b", 2),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        const legacyFile = join(getCloudAuthDir(), "users", "_legacy", "credentials.json");
        chmodSync(legacyFile, 0o644);
        const ok = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        const first = await logoutWith(ok);
        // A valid copy of the slot is still saved: the logout is not complete, and the command says so (SEG-B1 of 7013052).
        expect(first).toMatchObject({ success: false, loggedOut: false, localRemoval: "incomplete" });
        expect(lastLogoutExit).toBe(1);
        expect(existsSync(legacyFile)).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        const second = await logoutWith(ok);
        expect(second).toMatchObject({ localRemoval: "removed", success: true, revoked: true });
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
      });

      // CX-B25 of 50002c5 (the Codex lens): the same refused lookup with NOTHING selected must not read as a logout that worked.
      test("CX-B25 (nothing selected; the secret store REFUSES the lookup of the legacy login and the file copy cannot be read): incomplete, exit 1, nothing revoked, and once the store answers the next logout revokes the login", async () => {
        unselectedLegacyAlone();
        writeFileCopy("_legacy", {
          ...versioned("refresh-b", 2),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        const legacyFile = join(getCloudAuthDir(), "users", "_legacy", "credentials.json");
        chmodSync(legacyFile, 0o644);
        let revocations = 0;
        const ok = {
          logout: async () => {
            revocations += 1;
            return { success: true };
          },
        } as unknown as ConsoleApiClient;
        const refuse = join(shimDir, "failfind");
        writeFileSync(refuse, "_legacy");
        let first: Record<string, unknown>;
        try {
          first = await logoutWith(ok);
        } finally {
          rmSync(refuse, { force: true });
        }
        expect(first).toMatchObject({ success: false, loggedOut: false, localRemoval: "incomplete", revoked: false });
        expect(lastLogoutExit).toBe(1);
        expect(revocations).toBe(0);
        // Persisted state: the copy that cannot be read is gone; the secret-store copy is still saved; no pointer was made.
        expect(existsSync(legacyFile)).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        expect(readSelectedCloudAuthUserIdStrict()).toBeNull();
        // The store answers again: the next logout reads the legacy login, revokes it and removes it.
        const second = await logoutWith(ok);
        expect(second).toMatchObject({ success: true, loggedOut: true, revoked: true, localRemoval: "removed" });
        expect(lastLogoutExit).toBe(0);
        expect(revocations).toBe(1);
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
      });

      test("SEG-N2 of fdb1039 (nothing selected; a VALID legacy login, and the old credentials file cannot be read): the legacy login is not removed without being revoked", async () => {
        unselectedLegacyAlone();
        mkdirSync(dirname(getCloudCredentialsPath()), { recursive: true, mode: 0o700 });
        writeFileSync(getCloudCredentialsPath(), "{broken", { mode: 0o644 });
        const ok = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        // The file that cannot be read is not the legacy login: nothing is removed, the command stops with the error it had, and the
        // valid legacy login is still saved to be revoked by a logout that can read it.
        const started = Date.now();
        await expect(logoutWith(ok)).rejects.toMatchObject({ code: "CREDENTIALS_INVALID" });
        // It answers at once: it never waits for a lock it already holds (it took 10 s before the old file was read under the lock).
        expect(Date.now() - started).toBeLessThan(3_000);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
      });

      // SEG-N1 of 7c2a532: a SELECTED valid login and an old credentials file that cannot be read.
      test("SEG-N1 of 7c2a532 (a valid selected login and an old credentials file that cannot be read): the logout stops at once with the error of the file, removes nothing, and never waits for its own lock", async () => {
        writeCloudCredentials({
          ...versioned("refresh-x", 3),
          user: { id: "user-x", email: "x@example.test" },
          loginId: "login-x",
        } as CloudCredentials);
        mkdirSync(dirname(getCloudCredentialsPath()), { recursive: true, mode: 0o700 });
        writeFileSync(getCloudCredentialsPath(), "{broken", { mode: 0o644 });
        const ok = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        const started = Date.now();
        let failure: unknown = null;
        try {
          await logoutWith(ok);
        } catch (error) {
          failure = error;
        }
        const elapsed = Date.now() - started;
        // The cause the operator can act on, not "run it again".
        expect(String(failure)).not.toContain("changed while it was being logged out");
        expect(failure).toMatchObject({ code: "CREDENTIALS_INVALID" });
        expect(elapsed).toBeLessThan(3_000);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-x");
      });

      // CX-B23 of fdb1039: what is removed is decided under the lock, after the failed read, from what is saved NOW.
      test("CX-B23 (a login another terminal saved after the failed read): it reads now, so nothing is removed and the command says to run it again", () => {
        selectOtherAccount();
        expect(removeUnreadableLoginOnLogout()).toBe("readable-now");
        expect(readFileSync(secretCopy("user-y"), "utf8")).toContain("refresh-y");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-y");
      });

      test("CX-B23 (a selection whose login still cannot be read): the selected account is removed and nothing else", () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        selectOtherAccount();
        // Both copies of the selected slot cannot be parsed: every store was asked and none holds a login that reads.
        writeFileSync(secretCopy("user-y"), "{broken\n");
        writeFileCopy("user-y", {
          ...versioned("refresh-y", 2),
          user: { id: "user-y", email: "y@example.test" },
        } as CloudCredentials);
        chmodSync(join(getCloudAuthDir(), "users", "user-y", "credentials.json"), 0o644);
        expect(removeUnreadableLoginOnLogout()).toBe("removed");
        expect(existsSync(join(getCloudAuthDir(), "users", "user-y", "credentials.json"))).toBe(false);
        expect(existsSync(secretCopy("user-y"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
      });

      // CX-B23 of 7c2a532 (the correction lens), with a SELECTED slot: A is valid in the secret store, B is another login the file
      // store kept (a refused write) and its file cannot be read (wider permissions). Nothing here is a transient failure.
      test("CX-B23 (a selected named slot: A valid in the secret store, B unreadable in the file store): only B's copy goes, the selection stays, A is still saved and another account is untouched", () => {
        selectOtherAccount();
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileCopy("user-x", {
          ...versioned("refresh-b", 2),
          user: sameSlotUser,
          loginId: "login-b",
        } as CloudCredentials);
        const fileCopy = join(getCloudAuthDir(), "users", "user-x", "credentials.json");
        chmodSync(fileCopy, 0o644);
        // The slot cannot be read as a whole, as the logout found it.
        expect(() => readCloudCredentials()).toThrow();
        expect(removeUnreadableLoginOnLogout()).toBe("removed-kept-valid");
        expect(existsSync(fileCopy)).toBe(false);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a");
        expect(readFileSync(secretCopy("user-y"), "utf8")).toContain("refresh-y");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-a");
      });

      test("CX-B23 (the legacy slot, selected: A valid in the secret store, B unreadable in the file store), through the command: the unreadable copy is removed, A is revoked by the next logout", async () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileCopy("_legacy", {
          ...versioned("refresh-b", 2),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        const legacyFile = join(getCloudAuthDir(), "users", "_legacy", "credentials.json");
        chmodSync(legacyFile, 0o644);
        const ok = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        expect(await logoutWith(ok)).toMatchObject({
          success: false,
          loggedOut: false,
          localRemoval: "incomplete",
          incompleteReason: "valid-kept",
        });
        expect(lastLogoutExit).toBe(1);
        expect(existsSync(legacyFile)).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        expect(await logoutWith(ok)).toMatchObject({ success: true, revoked: true });
        expect(lastLogoutExit).toBe(0);
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
      });

      // SEG-B1 of 7013052: the command's answer and the persisted state when a valid copy of the SELECTED slot is still saved.
      test("SEG-B1 (a selected named slot, A valid in the secret store, B unreadable in the file store), through the command: loggedOut false and exit 1, the unreadable copy is gone, A is still the saved login, and the next logout revokes it", async () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileCopy("user-x", {
          ...versioned("refresh-b", 2),
          user: sameSlotUser,
          loginId: "login-b",
        } as CloudCredentials);
        const fileCopy = join(getCloudAuthDir(), "users", "user-x", "credentials.json");
        chmodSync(fileCopy, 0o644);
        let revocations = 0;
        const ok = {
          logout: async () => {
            revocations += 1;
            return { success: true };
          },
        } as unknown as ConsoleApiClient;
        const first = await logoutWith(ok);
        expect(first).toMatchObject({
          success: false,
          loggedOut: false,
          localRemoval: "incomplete",
          incompleteReason: "valid-kept",
        });
        expect(lastLogoutExit).toBe(1);
        // Persisted state: the unreadable copy is gone and the login that is still saved is the one in use.
        expect(existsSync(fileCopy)).toBe(false);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-a");
        expect(readSelectedCloudAuthUserIdStrict()).toBe("user-x");
        expect(revocations).toBe(0);
        const second = await logoutWith(ok);
        expect(second).toMatchObject({ success: true, loggedOut: true, revoked: true, localRemoval: "removed" });
        expect(lastLogoutExit).toBe(0);
        expect(revocations).toBe(1);
        expect(readCloudCredentials()).toBeNull();
      });

      test("CX-B23 (a selected slot whose only copy cannot be parsed, another account saved): the slot goes from both stores and the other account is not touched", () => {
        selectOtherAccount();
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileSync(secretCopy("user-x"), "{broken\n");
        writeFileCopy("user-x", {
          ...versioned("refresh-a", 1),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        chmodSync(join(getCloudAuthDir(), "users", "user-x", "credentials.json"), 0o644);
        expect(removeUnreadableLoginOnLogout()).toBe("removed");
        expect(existsSync(join(getCloudAuthDir(), "users", "user-x", "credentials.json"))).toBe(false);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        // The other account is not touched (a secret store keeps no list the selection could move on to by itself).
        expect(readFileSync(secretCopy("user-y"), "utf8")).toContain("refresh-y");
      });

      test("N14 (a selected slot whose secret-store lookup is refused and whose file copy cannot be parsed): only the file copy goes, the secret-store copy the lookup could not show is not wiped, and the selection stays on the slot", () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileCopy("user-x", {
          ...versioned("refresh-b", 2),
          user: sameSlotUser,
          loginId: "login-b",
        } as CloudCredentials);
        const fileCopy = join(getCloudAuthDir(), "users", "user-x", "credentials.json");
        chmodSync(fileCopy, 0o644);
        const refuse = join(shimDir, "failfind");
        writeFileSync(refuse, "user-x");
        let outcome: string;
        try {
          outcome = removeUnreadableLoginOnLogout();
        } finally {
          rmSync(refuse, { force: true });
        }
        expect(outcome).toBe("removed-kept-valid");
        expect(existsSync(fileCopy)).toBe(false);
        // The lookup that was refused says nothing about the copy: it is still saved, and the slot is still the selected one.
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a");
        expect(readSelectedCloudAuthUserIdStrict()).toBe("user-x");
      });

      // COR-N1 of 7013052: the command's answer and the retry when the secret store could not be asked.
      test("COR-N1 (a selected named slot, the secret store refuses the lookup, the file copy cannot be read), through the command: incomplete, loggedOut false, exit 1, the selection stays; after the store answers again the next logout revokes A", async () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileCopy("user-x", {
          ...versioned("refresh-b", 2),
          user: sameSlotUser,
          loginId: "login-b",
        } as CloudCredentials);
        const fileCopy = join(getCloudAuthDir(), "users", "user-x", "credentials.json");
        chmodSync(fileCopy, 0o644);
        let revocations = 0;
        const ok = {
          logout: async () => {
            revocations += 1;
            return { success: true };
          },
        } as unknown as ConsoleApiClient;
        const refuse = join(shimDir, "failfind");
        writeFileSync(refuse, "user-x");
        let first: Record<string, unknown>;
        try {
          first = await logoutWith(ok);
        } finally {
          rmSync(refuse, { force: true });
        }
        expect(first).toMatchObject({ success: false, loggedOut: false, localRemoval: "incomplete", revoked: false });
        expect(lastLogoutExit).toBe(1);
        // Persisted state: the unreadable copy is gone, the secret-store copy is still there, the slot is still selected.
        expect(existsSync(fileCopy)).toBe(false);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a");
        expect(readSelectedCloudAuthUserIdStrict()).toBe("user-x");
        expect(revocations).toBe(0);
        // The store answers again: the next logout reads A, revokes it and removes it.
        const second = await logoutWith(ok);
        expect(second).toMatchObject({ success: true, loggedOut: true, revoked: true, localRemoval: "removed" });
        expect(lastLogoutExit).toBe(0);
        expect(revocations).toBe(1);
        expect(readCloudCredentials()).toBeNull();
        expect(existsSync(secretCopy("user-x"))).toBe(false);
      });

      test("N14 (a selected slot: the secret-store copy cannot be parsed and the file store's read FAILS): only the unparsable copy goes, the slot is not wiped and stays selected", () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileSync(secretCopy("user-x"), "{broken\n");
        // A directory where the file copy would be: reading it fails with an I/O error that is not "no such file".
        const fileCopy = join(getCloudAuthDir(), "users", "user-x", "credentials.json");
        mkdirSync(fileCopy, { recursive: true });
        expect(removeUnreadableLoginOnLogout()).toBe("removed-kept-valid");
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        // What could not be read at that moment is not assumed empty: the slot stays selected for the next logout.
        expect(existsSync(fileCopy)).toBe(true);
        expect(readSelectedCloudAuthUserIdStrict()).toBe("user-x");
      });

      // CX-B23 of 7013052 (the third lens): an I/O error while CHECKING the mode of a valid file copy proves nothing about that copy.
      const failingModeReader = (path: string): number => {
        // Only the check of the slot's file copy fails; the pointer and the other files are checked as usual.
        if (path.endsWith(join("users", "user-x", "credentials.json"))) {
          throw Object.assign(new Error("input/output error"), { code: "EIO" });
        }
        return statSync(path).mode;
      };
      const unreadableVaultAndValidFile = () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        writeFileSync(secretCopy("user-x"), "{broken\n");
        writeFileCopy("user-x", {
          ...versioned("refresh-b", 2),
          user: sameSlotUser,
          loginId: "login-b",
        } as CloudCredentials);
        return join(getCloudAuthDir(), "users", "user-x", "credentials.json");
      };
      test("CX-B23 (a selected slot: the secret-store copy is invalid and the check of the file copy's mode fails with EIO): the valid file copy is kept, only the invalid copy goes, and the selection stays", () => {
        const fileCopy = unreadableVaultAndValidFile();
        let outcome: string;
        setCloudAuthFileModeReaderForTests(failingModeReader);
        try {
          outcome = removeUnreadableLoginOnLogout();
        } finally {
          setCloudAuthFileModeReaderForTests(null);
        }
        expect(outcome).toBe("removed-kept-valid");
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readFileSync(fileCopy, "utf8")).toContain("refresh-b");
        expect(readSelectedCloudAuthUserIdStrict()).toBe("user-x");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
      });

      test("CX-B23 (the same, through the command): while the check fails the command stops and removes nothing; once it works, the copy that cannot be parsed goes, the logout is incomplete (exit 1) and the next one revokes the valid copy's login", async () => {
        const fileCopy = unreadableVaultAndValidFile();
        let revocations = 0;
        const ok = {
          logout: async () => {
            revocations += 1;
            return { success: true };
          },
        } as unknown as ConsoleApiClient;
        setCloudAuthFileModeReaderForTests(failingModeReader);
        try {
          await expect(logoutWith(ok)).rejects.toBeDefined();
        } finally {
          setCloudAuthFileModeReaderForTests(null);
        }
        // Nothing was removed and nothing was revoked on the evidence of an I/O error.
        expect(readFileSync(fileCopy, "utf8")).toContain("refresh-b");
        expect(existsSync(secretCopy("user-x"))).toBe(true);
        expect(revocations).toBe(0);
        const second = await logoutWith(ok);
        expect(second).toMatchObject({ success: false, loggedOut: false, localRemoval: "incomplete", revoked: false });
        expect(lastLogoutExit).toBe(1);
        expect(readFileSync(fileCopy, "utf8")).toContain("refresh-b");
        expect(revocations).toBe(0);
        const third = await logoutWith(ok);
        expect(third).toMatchObject({ success: true, loggedOut: true, revoked: true, localRemoval: "removed" });
        expect(revocations).toBe(1);
        expect(existsSync(fileCopy)).toBe(false);
        expect(readCloudCredentials()).toBeNull();
      });

      // N14 of 7c2a532 (the correction lens): the command's own answer when what it was asked to log out reads now.
      test("N14 (the command, the login reads when the lock is taken): nothing is removed, the command stops with the retryable error that says to run it again, and the login stays saved", async () => {
        selectOtherAccount();
        const ok = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        await expect(
          runLogout(
            { json: true },
            {
              client: ok,
              readCredentials: () => {
                throw new CloudAuthError("CREDENTIALS_INVALID", "unreadable when it was read", {});
              },
            },
          ),
        ).rejects.toMatchObject({ code: "SERVER_UNAVAILABLE", retryable: true });
        expect(readFileSync(secretCopy("user-y"), "utf8")).toContain("refresh-y");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-y");
      });

      test("N14 (a read that FAILS, not a copy that does not parse): the legacy copy is not removed for an I/O error", () => {
        unselectedLegacyAlone();
        // The file copy cannot be READ (it is a directory): that says nothing about the copy, and the readable one in the secret store stays too.
        mkdirSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"), { recursive: true });
        expect(removeUnreadableLoginOnLogout()).toBe("nothing-removed");
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(true);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
      });

      // N13 of 7c2a532: the selection is read once and strictly; when it cannot be read nothing is decided.
      test("N13 (the selection cannot be read when a refusal is handled): the refused login stays saved and the answer is busy", () => {
        selectOtherAccount();
        writeFileSync(join(getCloudAuthDir(), "active.json"), "{broken", { mode: 0o600 });
        expect(deleteCloudCredentialsIfHolding("refresh-y")).toBe("busy");
        expect(readFileSync(secretCopy("user-y"), "utf8")).toContain("refresh-y");
      });

      // N15 of 7c2a532: the login a slot reads keeps being the one it reads when the clock went back.
      test("N15 (the clock went back): the login the slot reads renews after the other login's copy, and the slot still reads it", () => {
        const loginB = {
          ...versioned("refresh-b", 0),
          updatedAt: new Date(Date.now() + 120_000).toISOString(),
          user: sameSlotUser,
          loginId: "login-b",
        } as CloudCredentials;
        const loginA = {
          ...versioned("refresh-a", 0),
          updatedAt: new Date(Date.now() + 121_000).toISOString(),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials;
        writeCloudCredentials(loginB);
        writeFileCopy("user-x", loginA);
        selectOtherAccount();
        expect(readCloudCredentialsForUser("user-x")?.refreshToken).toBe("refresh-a");
        const renewed = {
          ...loginA,
          refreshToken: "refresh-a2",
          updatedAt: new Date().toISOString(),
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        } as CloudCredentials;
        writeCloudCredentials(renewed, process.env, {
          continues: { refreshTokens: ["refresh-a"], loginId: "login-a" },
        });
        expect(readCloudCredentialsForUser("user-x")?.refreshToken).toBe("refresh-a2");
      });

      // The tie: the renewal is dated the very millisecond the other login's copy is. A read prefers the primary store on a tie, so
      // the renewal of the login that is not the effective one must never be left equal to the other login's date.
      let tie = "";
      beforeEach(() => {
        // Taken when each test starts: a date taken when the file is collected would be older than the other logins of a test.
        tie = new Date(Date.now() - 500).toISOString();
      });
      const renewalAtTie = (): CloudCredentials =>
        ({
          ...versioned("refresh-a2", 0),
          updatedAt: tie,
          user: sameSlotUser,
          loginId: "login-a",
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }) as CloudCredentials;
      const tieContinuation = { continues: { refreshTokens: ["refresh-a"], loginId: "login-a" } };

      test("COR-N1 (tie, the renewal's own copy is the primary store's): B is in the file store, dated the same millisecond the renewal is: B is still the login a new reading finds", () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 0),
          updatedAt: new Date(Date.now() - 10_000).toISOString(),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        setMode("fail");
        writeCloudCredentials({
          ...versioned("refresh-b", 0),
          updatedAt: tie,
          user: sameSlotUser,
          loginId: "login-b",
        } as CloudCredentials);
        setMode("ok");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(writeCloudCredentials(renewalAtTie(), process.env, tieContinuation) as unknown).toBeUndefined();
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a2");
      });

      test("COR-N1 (tie, the renewal's own copy is the file store's): B is in the secret store, dated the same millisecond the renewal is: B is still the login a new reading finds", () => {
        writeCloudCredentials({
          ...versioned("refresh-b", 0),
          updatedAt: tie,
          user: sameSlotUser,
          loginId: "login-b",
        } as CloudCredentials);
        writeFileCopy("user-x", {
          ...versioned("refresh-a", 0),
          updatedAt: new Date(Date.now() - 10_000).toISOString(),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(writeCloudCredentials(renewalAtTie(), process.env, tieContinuation) as unknown).toBeUndefined();
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(readFileSync(join(getCloudAuthDir(), "users", "user-x", "credentials.json"), "utf8")).toContain(
          "refresh-a2",
        );
      });

      // CDX-B20/COR-N2 of cfa4164, by the renewal path: the account is learned by a RENEWAL while another login took the selection.
      test("CDX-B20 (the command, the renewal learns X while B, no name, took the legacy selection): the renewal is stored where A lives, nothing is created under X, and the logouts of B and then A leave nothing of A behind", async () => {
        const accountA = {
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
          accessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        } as CloudCredentials;
        writeCloudCredentials(accountA);
        let expired = true;
        await quietWhoami({
          me: async () => {
            if (expired) {
              expired = false;
              throw new CloudAuthError("AUTH_EXPIRED", "expired", { status: 401 });
            }
            return meOf(null);
          },
          refresh: async () => {
            setMode("fail");
            writeCloudCredentials({
              ...versioned("refresh-b", 3),
              user: undefined,
              loginId: "login-b",
            } as CloudCredentials);
            setMode("ok");
            return {
              ...versioned("refresh-a2", 2),
              user: { id: "user-x", email: "x@example.test" },
              loginId: "login-a",
              accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            } as CloudCredentials;
          },
        } as unknown as ConsoleApiClient);
        // Nothing under X (a secret store lists nothing: it would be lost); A's renewal is where A was.
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a2");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        const down = {
          logout: async () => {
            throw new CloudAuthError("SERVER_UNAVAILABLE", "console down", { retryable: true });
          },
        } as unknown as ConsoleApiClient;
        const first = await logoutWith(down);
        expect(first).toMatchObject({ localRemoval: "removed", success: true });
        expect(lastLogoutExit).toBe(0);
        // B is gone; A (renewed, now named) is what is left in the position and is the login the next logout is about.
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
        const second = await logoutWith(down);
        expect(second).toMatchObject({ localRemoval: "removed", success: true });
        expect(lastLogoutExit).toBe(0);
        expect(existsSync(secretCopy("_legacy"))).toBe(false);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readCloudCredentials()).toBeNull();
      });

      // CDX-B21/COR-N3 of cfa4164: only ONE side names its login, and the destination holds a new login of the same account.
      test("CDX-B21 (the command, only the new login has a loginId): a legacy login with no loginId renews and learns X while a NEW login B of X (with a loginId) took the slot: B is not overwritten and stays selected; the renewal is stored where A lives", async () => {
        const accountA = {
          ...versioned("refresh-a", 1),
          user: undefined,
          accessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        } as CloudCredentials;
        writeCloudCredentials(accountA);
        let expired = true;
        await quietWhoami({
          me: async () => {
            if (expired) {
              expired = false;
              throw new CloudAuthError("AUTH_EXPIRED", "expired", { status: 401 });
            }
            return meOf(null);
          },
          refresh: async () => {
            writeCloudCredentials({
              ...versioned("refresh-b", 3),
              user: { id: "user-x", email: "x@example.test" },
              loginId: "login-b",
            } as CloudCredentials);
            return {
              ...versioned("refresh-a2", 2),
              user: { id: "user-x", email: "x@example.test" },
              accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            } as CloudCredentials;
          },
        } as unknown as ConsoleApiClient);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-b");
        expect(readFileSync(secretCopy("user-x"), "utf8")).not.toContain("refresh-a2");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a2");
      });

      // CDX-B21 of cfa4164: the refusal when a store does not answer.
      test("CDX-B21 (the command, a refused renewal while the secret store does not answer the lookup of the slot): the copy that was seen is removed and the other store's copy is NOT removed on the strength of a lookup that did not answer", async () => {
        writeCloudCredentials({
          ...versioned("refresh-b", 1),
          user: undefined,
          loginId: "login-b",
        } as CloudCredentials);
        setMode("fail");
        writeCloudCredentials({
          ...versioned("refresh-a", 2),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        setMode("ok");
        const failFind = join(shimDir, "failfind");
        writeFileSync(failFind, "_legacy");
        const refused = {
          logout: async () => {
            throw new CloudAuthError("AUTH_EXPIRED", "expired", { status: 401 });
          },
          refresh: async () => {
            throw new CloudAuthError("AUTH_EXPIRED", "revoked", { status: 401 });
          },
        } as unknown as ConsoleApiClient;
        try {
          await logoutWith(refused);
        } finally {
          rmSync(failFind, { force: true });
        }
        expect(existsSync(join(getCloudAuthDir(), "users", "_legacy", "credentials.json"))).toBe(false);
        // The secret store's copy was never touched: it is still there when the store answers again.
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-b");
      });

      // COR-N1 of cfa4164: the refusal removed the login by itself, and the notice about the unselected login is still said.
      test("COR-N1 (the command, a refused renewal removes the new login): the legacy login stays saved and not selected, and the command says so (JSON and text), with the exit 0 of a removal", async () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        writeCloudCredentials({
          ...versioned("refresh-x", 3),
          user: { id: "user-x", email: "x@example.test" },
          loginId: "login-x",
        } as CloudCredentials);
        const refused = {
          logout: async () => {
            throw new CloudAuthError("AUTH_EXPIRED", "expired", { status: 401 });
          },
          refresh: async () => {
            throw new CloudAuthError("AUTH_EXPIRED", "revoked", { status: 401 });
          },
        } as unknown as ConsoleApiClient;
        const result = await logoutWith(refused);
        expect(result).toMatchObject({ localRemoval: "removed", success: true, unselectedLogin: true });
        expect(lastLogoutExit).toBe(0);
        expect(existsSync(join(getCloudAuthDir(), "active.json"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        expect(existsSync(secretCopy("user-x"))).toBe(false);
      });

      // COR-N5 of cfa4164: a file copy dated in the future is not judged by anyone.
      test("COR-N5 (a file copy dated in the future): the logout does not judge it (it stays) and a renewal of the same login is not blocked by it", async () => {
        const accountA = { ...versioned("refresh-a", 1), user: sameSlotUser, loginId: "login-a" } as CloudCredentials;
        writeCloudCredentials(accountA);
        writeFileCopy("user-x", {
          ...versioned("refresh-future", 1),
          updatedAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
          user: undefined,
          loginId: "login-future",
        } as CloudCredentials);
        const renewed = {
          ...versioned("refresh-a2", 4),
          user: sameSlotUser,
          loginId: "login-a",
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        } as CloudCredentials;
        await renewActive(accountA, renewed);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a2");
        // (a write clears the stale file copy of its slot, as it always did; the logout below meets a future-dated copy again)
        writeFileCopy("user-x", {
          ...versioned("refresh-future", 1),
          updatedAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
          user: undefined,
          loginId: "login-future",
        } as CloudCredentials);
        const outcome = deleteCloudCredentialsOfLogout({
          refreshTokens: ["refresh-a2"],
          userId: "user-x",
          userEmail: "x@example.test",
          loginId: "login-a",
        });
        // Not judged: it changes no answer (no `names-nothing`), and the removal of the whole slot clears it with the slot.
        expect(outcome).toMatchObject({ ambiguousKept: false });
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(existsSync(join(getCloudAuthDir(), "users", "user-x", "credentials.json"))).toBe(false);
      });

      test("COR-N2 (the whoami condition is told when the selection cannot be read): the context says so, and the condition of the command refuses with it", () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          user: undefined,
          loginId: "login-a",
        } as CloudCredentials);
        // The selection file is there and cannot be read: a failed read is told, never taken for "no selection".
        writeFileSync(join(getCloudAuthDir(), "active.json"), "{broken", { mode: 0o600 });
        const seen: { readFailed: boolean | null } = { readFailed: null };
        writeCloudCredentials(
          { ...versioned("refresh-a", 1), user: sameSlotUser, loginId: "login-a" } as CloudCredentials,
          process.env,
          {
            writeIf: (_active, context) => {
              seen.readFailed = context.readFailed;
              return !context.readFailed;
            },
          },
        );
        expect(seen.readFailed).toBe(true);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
      });

      // N5 of the correction lens of cfa4164: every changed point has a test that fails without it.
      test("COR-N5/R4 (the whoami stores the identity over nobody else): the active login A learns X while X already holds ANOTHER saved login Z that is not the active one: nothing is stored and Z is intact", async () => {
        const accountA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        writeCloudCredentials(accountA);
        writeCloudCredentials(
          { ...versioned("refresh-z", 2), user: sameSlotUser, loginId: "login-z" } as CloudCredentials,
          process.env,
          { activateIf: () => false },
        );
        await quietWhoami({ me: async () => meOf(accountA.accessTokenExpiresAt) } as unknown as ConsoleApiClient);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-z");
        expect(readFileSync(secretCopy("user-x"), "utf8")).not.toContain("refresh-a");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-a");
      });

      test("COR-N4/R4 (the renewal that was kept is stored again by the same rule): the first write is not made, another login Z takes the slot of the account meanwhile, and the second try stores nothing over Z and keeps the renewal", async () => {
        const accountA = {
          ...versioned("refresh-a", 1),
          user: undefined,
          accessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        } as CloudCredentials;
        writeCloudCredentials(accountA);
        const renewed = {
          ...versioned("refresh-a2", 2),
          user: sameSlotUser,
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        } as CloudCredentials;
        const client = { refresh: async () => renewed } as unknown as ConsoleApiClient;
        // The first try: the store is busy and the renewal that the Console already rotated is kept in this process.
        await refreshCredentialsForStore({
          client,
          credentials: accountA,
          write: () => {
            throw new CloudAuthError("SERVER_UNAVAILABLE", "busy", { retryable: true });
          },
          delete: deleteCloudCredentials,
        }).catch(() => undefined);
        writeCloudCredentials(
          { ...versioned("refresh-z", 3), user: sameSlotUser, loginId: "login-z" } as CloudCredentials,
          process.env,
          { activateIf: () => false },
        );
        try {
          await refreshCredentialsForStore({
            client,
            credentials: accountA,
            write: writeCloudCredentials,
            delete: deleteCloudCredentials,
          });
          expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-z");
          expect(readFileSync(secretCopy("user-x"), "utf8")).not.toContain("refresh-a2");
          expect(isRefreshUncertain("refresh-a")).toBe(true);
        } finally {
          forgetUnstoredRenewal("refresh-a");
        }
      });

      test("COR-N5/R4 (the refusal of an INACTIVE login): the refused login A (file store) and another login B (secret store) in one slot, a third account active: only A's copy goes, B stays", () => {
        writeCloudCredentials({
          ...versioned("refresh-c", 5),
          user: { id: "user-c", email: "c@example.test" },
          loginId: "login-c",
        } as CloudCredentials);
        writeCloudCredentials(
          { ...versioned("refresh-b", 1), user: sameSlotUser, loginId: "login-b" } as CloudCredentials,
          process.env,
          { activateIf: () => false },
        );
        writeFileCopy("user-x", {
          ...versioned("refresh-a", 3),
          user: sameSlotUser,
          loginId: "login-a",
        } as CloudCredentials);
        expect(deleteCloudCredentialsIfHolding("refresh-a")).toBe("removed-inactive");
        expect(existsSync(join(getCloudAuthDir(), "users", "user-x", "credentials.json"))).toBe(false);
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-b");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-c");
      });

      // SEG-N1 of 08ae482: the secret store refuses the write while another login holds the FILE copy of the slot.
      test("SEG-N1/R6 (the secret store refuses the continuation's write, another login holds the file copy of the slot): nothing is stored, the other login's file copy is intact and still the active login, and the answer is the not-stored one", () => {
        const loginA = { ...versioned("refresh-a", 1), user: sameSlotUser, loginId: "login-a" } as CloudCredentials;
        const loginB = { ...versioned("refresh-b", 3), user: sameSlotUser, loginId: "login-b" } as CloudCredentials;
        writeCloudCredentials(loginA);
        setMode("fail");
        writeCloudCredentials(loginB);
        setMode("ok");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        setMode("fail");
        const answer: unknown = writeCloudCredentials(
          { ...versioned("refresh-a2", 4), user: sameSlotUser, loginId: "login-a" } as CloudCredentials,
          process.env,
          { continues: { refreshTokens: ["refresh-a"], loginId: "login-a" } },
        );
        setMode("ok");
        expect(answer).toBe("renewal-not-written");
        // Read back from disk: B's file copy is untouched and B is still the active login; A is where it was.
        expect(readFileSync(join(getCloudAuthDir(), "users", "user-x", "credentials.json"), "utf8")).toContain(
          "refresh-b",
        );
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        expect(readFileSync(secretCopy("user-x"), "utf8")).toContain("refresh-a");
        expect(readFileSync(secretCopy("user-x"), "utf8")).not.toContain("refresh-a2");
      });

      test("CDX-B20 control (secret store, loginId): nothing moved while the logout request was out: the login is removed, exit 0, and the neighbouring account stays", async () => {
        const accountA = { ...versioned("refresh-a", 1), user: undefined, loginId: "login-a" } as CloudCredentials;
        const accountC = {
          ...versioned("refresh-c", 3),
          user: { id: "user-c", email: "c@example.test" },
          loginId: "login-c",
        } as CloudCredentials;
        writeCloudCredentials(accountC);
        writeCloudCredentials(accountA, process.env, { activateIf: () => true });
        const exitBefore = process.exitCode;
        const client = { logout: async () => ({ success: true }) } as unknown as ConsoleApiClient;
        let result: Record<string, unknown> | null = null;
        try {
          result = (await runLogout({ json: true }, { client })) as unknown as Record<string, unknown>;
        } finally {
          const code = process.exitCode;
          process.exitCode = exitBefore ?? 0;
          expect(code ?? 0).toBe(0);
        }
        expect(result).toMatchObject({ localRemoval: "removed", success: true, loggedOut: true });
        expect(existsSync(join(shimDir, "store", "_legacy"))).toBe(false);
        expect(readFileSync(join(shimDir, "store", "user-c"), "utf8")).toContain("refresh-c");
      });

      test("CDX-B20 (the slot could not be read when the logout began): the removal does not take it for empty of the login: unconfirmed, nothing removed", () => {
        const accountC = {
          ...versioned("refresh-c", 3),
          user: { id: "user-c", email: "c@example.test" },
          loginId: "login-c",
        } as CloudCredentials;
        writeCloudCredentials(accountC);
        const outcome = deleteCloudCredentialsOfLogout({
          refreshTokens: ["refresh-a"],
          userId: undefined,
          loginId: "login-a",
          before: { slots: { _legacy: null } },
        });
        expect(outcome).toMatchObject({ removed: 0, ambiguousKept: true, ambiguousReason: "unconfirmed" });
        expect(readFileSync(join(shimDir, "store", "user-c"), "utf8")).toContain("refresh-c");
      });

      test("M10 (the command's own guard): ravi whoami learns the account of a login while the selection file cannot be read: nothing is stored under the account and the saved login is untouched", async () => {
        writeCloudCredentials({
          ...versioned("refresh-a", 1),
          updatedAt: new Date(Date.now() - 10_000).toISOString(),
          user: undefined,
          loginId: "login-a",
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        } as CloudCredentials);
        writeFileSync(join(getCloudAuthDir(), "active.json"), "{broken", { mode: 0o600 });
        let outcome: unknown = "no error";
        try {
          await quietWhoami({ me: async () => meOf(null) } as unknown as ConsoleApiClient);
        } catch (error) {
          outcome = error;
        }
        // The command either stops with the error of the unreadable selection or goes on without storing anything under the
        // account: both leave the saved login untouched. (The guard of the command is the second line of that defence.)
        expect(outcome === "no error" || outcome instanceof Error).toBe(true);
        expect(existsSync(secretCopy("user-x"))).toBe(false);
        expect(readFileSync(secretCopy("_legacy"), "utf8")).toContain("refresh-a");
        expect(readFileSync(secretCopy("_legacy"), "utf8")).not.toContain("user-x");
      });

      test("COR-N2 (nameless): a login that names no account, saved but not active, is still removed by its logout from the legacy slot; the named active account stays", () => {
        const nameless = { ...versioned("refresh-n", 1), user: undefined } as CloudCredentials;
        const named = { ...versioned("refresh-b", 2), user: { id: "user-b", email: "b@example.test" } };
        writeCloudCredentials(named);
        // The nameless login is written (the legacy slot) without becoming the active one: B stays active.
        writeCloudCredentials(nameless, process.env, { activateIf: () => false });
        expect(readCloudCredentials()?.user?.id).toBe("user-b");
        expect(existsSync(join(shimDir, "store", "_legacy"))).toBe(true);
        const { removed } = deleteCloudCredentialsOfLogout({ refreshTokens: ["refresh-n"], userId: undefined });
        expect(removed).toBe(1);
        expect(existsSync(join(shimDir, "store", "_legacy"))).toBe(false);
        expect(existsSync(join(shimDir, "store", "user-b"))).toBe(true);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
      });

      test("N13: a file copy of a secret-store login dated in the future is not a write of this machine and never wins", () => {
        writeCloudCredentials(versioned("refresh-0", 0));
        const dir = join(getCloudAuthDir(), "users", "user-1");
        mkdirSync(dir, { recursive: true });
        const planted = { ...versioned("refresh-planted", 0), updatedAt: "2099-01-01T00:00:00.000Z" };
        writeFileSync(join(dir, "credentials.json"), `${JSON.stringify(planted)}\n`, { mode: 0o600 });
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
        // A copy dated in the past that is newer than the item (a real fallback of this machine) still wins.
        const real = { ...versioned("refresh-fallback", 5) };
        writeFileSync(join(dir, "credentials.json"), `${JSON.stringify(real)}\n`, { mode: 0o600 });
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-fallback");
      });

      test("the file copy a cancelled write left does not stay behind once the secret store accepts a write, and a logout the secret store refuses removes nothing", () => {
        const copy = join(getCloudAuthDir(), "users", "user-1", "credentials.json");
        writeCloudCredentials(versioned("refresh-1", 1));
        setMode("fail");
        writeCloudCredentials(versioned("refresh-2", 2));
        expect(existsSync(copy)).toBe(true);
        setMode("ok");
        writeCloudCredentials(versioned("refresh-3", 3));
        // The secret store holds the newest; the plain copy is gone.
        expect(existsSync(copy)).toBe(false);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-3");

        // A logout whose removal the secret store refuses: nothing is removed (the login is still the saved one), then it works.
        setMode("nodelete");
        expect(() => deleteCloudCredentials()).toThrow(/Try again/);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-3");
        setMode("ok");
        deleteCloudCredentials();
        expect(readCloudCredentials()).toBeNull();
        expect(existsSync(join(shimDir, "store", "user-1"))).toBe(false);
      });

      test("a prompt that stays open keeps the lock while its process lives: a competitor waits its limit and fails without writing", async () => {
        writeCloudCredentials(versioned("refresh-0", 0));
        setMode("hang");
        const holder = spawnChild("B", versioned("refresh-1", 1), secretStoreEnv());
        await waitForFile(join(shimDir, "hang-pid"));
        const started = Date.now();
        const competitor = spawnChild("B", versioned("refresh-2", 2), {
          ...secretStoreEnv(),
          [STORE_WRITE_LOCK_WAIT_ENV]: "500",
        });
        await waitForFile(mark("B-error"));
        expect(readFileSync(mark("B-error"), "utf8")).toContain("Try again");
        expect(Date.now() - started).toBeLessThan(4_000);
        await competitor.exited;
        // The competitor wrote nothing; the first writer's answer arrives and its login is the stored one.
        await holder.exited;
        expect(existsSync(join(shimDir, "late-write"))).toBe(true);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-1");
      });
    });
  });

  describe("the store write lock", () => {
    const shortWait = () => ({ ...process.env, [STORE_WRITE_LOCK_WAIT_ENV]: "150" });
    const restore = { activateIf: () => true } as const;
    const accountA = () => login("https://console.example.test", "refresh-0");

    test("N3: a write that decides on the active login does not store anything without the lock, and keeps the loss record", () => {
      recordCloudLoginLost({
        code: "CONSOLE_REQUEST_TIMEOUT",
        reason: "r",
        consoleUrl: "https://console.example.test",
        userId: "user-1",
        userEmail: "owner@example.test",
        organizationName: null,
      });
      const held = acquireStoreWriteLock(process.env);
      expect(held).not.toBeNull();
      try {
        expect(() => writeCloudCredentials(accountA(), shortWait(), restore)).toThrow(/Try again/);
        // Nothing was stored, nothing was activated and the loss the owner was told about still stands.
        expect(readCloudCredentials()).toBeNull();
        expect(readCloudLoginLost()).not.toBeNull();
        // A plain write (a login) is excluded as well: it does not cross the lock either.
        expect(() => writeCloudCredentials(accountA(), shortWait())).toThrow(/Try again/);
        expect(readCloudCredentials()).toBeNull();
      } finally {
        held?.release();
      }
      // The holder is done: the same writes now go through.
      writeCloudCredentials(accountA(), shortWait());
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
    });
  });

  test("N7: with a backend that cannot list its logins nothing is pruned; with the file backend the list is the saved logins", () => {
    writeCloudCredentials(login("https://console.example.test", "refresh-0"));
    const active = () => readCloudCredentials();
    expect(savedRefreshTokens(active, () => false)).toBeUndefined();
    expect(savedRefreshTokens(active, () => true)).toEqual(["refresh-0"]);
    // And without a list the memory keeps every entry, whatever else was recorded.
    recordUncertainRefresh("refresh-a", 1);
    recordUncertainRefresh(
      "refresh-b",
      2,
      process.env,
      savedRefreshTokens(active, () => false),
    );
    forgetProcessMemoryForTests();
    expect(isRefreshUncertain("refresh-a")).toBe(true);
    expect(isRefreshUncertain("refresh-b")).toBe(true);
  });

  test("a failure the Console answered by status (a 503) stays that failure when its body is slow: no hold, no login lost", async () => {
    const server = serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname !== "/api/cli/auth/refresh") return new Response("no", { status: 404 });
        // The headers say 503 at once; the body never comes inside the client's wait.
        return new Response(
          new ReadableStream({
            async start(controller) {
              // One chunk at once (so the headers go out), then nothing inside the client's wait.
              controller.enqueue(new TextEncoder().encode("{"));
              await new Promise((resolve) => setTimeout(resolve, 600));
              controller.close();
            },
          }),
          { status: 503 },
        );
      },
    });
    try {
      const held = login(`http://127.0.0.1:${server.port}`, "refresh-0");
      writeCloudCredentials(held);
      const client = new ConsoleApiClient({ consoleUrl: held.consoleUrl, timeoutMs: 150, actorContact: () => null });
      const error = await refreshCredentialsForStore({
        client,
        credentials: held,
        write: writeCloudCredentials,
        delete: deleteCloudCredentials,
      }).then(
        () => null,
        (caught: unknown) => caught as CloudAuthError,
      );
      // The status decides: an outage the Console reported, not a wait this process gave up.
      expect(error).toMatchObject({ code: "SERVER_UNAVAILABLE" });
      expect(isConsoleRequestInterruptedError(error)).toBe(false);
      expect(isRefreshUncertain("refresh-0")).toBe(false);
      expect(readCloudLoginLost()).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("the sweep's cleanup removes only the episode it read: a newer loss that replaced it stays", () => {
    const base = { code: "CONSOLE_REQUEST_TIMEOUT", reason: "r", consoleUrl: "https://c.test", organizationName: null };
    const older = recordCloudLoginLost({
      ...base,
      at: "2026-12-22T00:00:00.000Z",
      userId: "user-1",
      userEmail: "a@example.test",
    });
    const newer = recordCloudLoginLost({
      ...base,
      at: "2026-12-22T00:00:01.000Z",
      userId: "user-2",
      userEmail: "b@example.test",
    });
    clearCloudLoginLostIf(older.id);
    expect(readCloudLoginLost()?.id).toBe(newer.id);
    clearCloudLoginLostIf(newer.id);
    expect(readCloudLoginLost()).toBeNull();
  });
});
