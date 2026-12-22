import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { serve, spawn, spawnSync } from "bun";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsoleApiClient, refreshCredentialsForStore, savedRefreshTokens } from "./client.js";
import { CloudAuthError, isConsoleRequestInterruptedError } from "./errors.js";
import { readCloudLastIdentity, rememberCloudIdentity } from "./last-identity.js";
import {
  clearCloudLoginLostIf,
  clearCloudLoginLostOfAccount,
  cloudLoginLostPath,
  readCloudLoginLost,
  recordCloudLoginLost,
} from "./login-lost.js";
import { cloudRefreshLockPath } from "./refresh-lock.js";
import {
  clearUncertainRefresh,
  forgetProcessMemoryForTests,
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
  breakStoreWriteLockForTests,
  deleteCloudCredentials,
  deleteCloudCredentialsIfHolding,
  getCloudAuthDir,
  resetStoreLockSweepForTests,
  readCloudCredentials,
  readCloudCredentialsForUser,
  STORE_WRITE_LOCK_WAIT_ENV,
  writeCloudCredentials,
} from "./storage.js";
import { HELPER_LOCK_LOST_STATUS, helperRegistrationEnded, runSecretHelperForTests } from "./secret-backends.js";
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
        return JSON.parse(line) as { ok: boolean; refreshToken?: string; code?: string };
      }),
    );

    expect(outcomes.map((o) => o.ok)).toEqual([true, true, true, true, true, true]);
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

    test("N6/B11: a holder killed while it holds the lock is broken at once, a writer takes over, and nothing of the dead one survives", async () => {
      const holder = spawnChild("H", null);
      await waitForFile(mark("H-holding"));
      expect(readFileSync(mark("H-holding"), "utf8")).toBe("1");
      holder.kill("SIGKILL");
      await holder.exited;
      // The lock directory is still there (nobody released it) and its owner is dead.
      expect(existsSync(join(getCloudAuthDir(), "store-write.lock"))).toBe(true);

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

    /** Rewrites the owner file of the lock a real process holds: the holder is the same process, its lock looks ancient. */
    const makeLockLookAncient = () => {
      const ownerFile = join(getCloudAuthDir(), "store-write.lock", "owner");
      const owner = JSON.parse(readFileSync(ownerFile, "utf8")) as Record<string, unknown>;
      writeFileSync(ownerFile, JSON.stringify({ ...owner, at: Date.now() - 86_400_000 }));
    };
    const tombstones = () => readdirSync(getCloudAuthDir()).filter((name) => name.startsWith("store-write.lock.dead."));

    test("B11: a holder suspended for any length of time is never replaced, nobody commits over it, and its death frees the lock at once", async () => {
      writeCloudCredentials(accountA());
      const holder = spawnChild("H", null);
      await waitForFile(mark("H-holding"));
      makeLockLookAncient();
      // The holder is stopped for good (SIGSTOP): alive, owner of what it is in the middle of, and its lock is a day old.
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

    test("B11: a writer paused between its last check and its commit keeps the lock to the end; a late release removes nothing of anybody else", async () => {
      const writerA = spawnChild("A", accountA());
      await waitForFile(mark("a-decided"));
      makeLockLookAncient();
      // B tries for the length of a long wait: A is alive and mid-commit, so B never gets in.
      const writerB = spawnChild("B", accountB(), { [STORE_WRITE_LOCK_WAIT_ENV]: "700" });
      await waitForFile(mark("B-error"));
      await writerB.exited;
      expect(existsSync(mark("A-done"))).toBe(false);
      expect(existsSync(mark("B-done"))).toBe(false);
      // A finishes (its late release is its own): A is stored and active, then B is stored after it, active (later wins).
      writeFileSync(mark("go"), "1");
      await writerA.exited;
      expect(existsSync(mark("A-done"))).toBe(true);
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
      expect(existsSync(join(getCloudAuthDir(), "store-write.lock"))).toBe(false);
      writeCloudCredentials(accountB());
      expect(readCloudCredentials()?.user?.id).toBe("user-2");
      expect(readCloudCredentialsForUser("user-1")?.refreshToken).toBe("refresh-0");
    });

    test("B11: six real processes recovering the same dead holder at once, then taking the lock back to back, never share it; exactly one breaks it", async () => {
      mkdirSync(join(barrier, "markers"));
      const holder = spawnChild("H", null);
      await waitForFile(mark("H-holding"));
      holder.kill("SIGKILL");
      await holder.exited;
      const racers = [1, 2, 3, 4, 5, 6].map(() => spawnChild("C", null, { RAVI_TEST_ITERATIONS: "40" }));
      await Promise.all(racers.map((child) => child.exited));
      const done = readdirSync(barrier).filter((name) => name.startsWith("C-done-"));
      expect(done).toHaveLength(6);
      // Mutual exclusion held through 240 short critical sections that release and take the lock back to back, with the recovery in the middle of it.
      expect(existsSync(mark("violations"))).toBe(false);
      expect(existsSync(mark("C-no-lock"))).toBe(false);
      expect(existsSync(join(getCloudAuthDir(), "store-write.lock"))).toBe(false);
      expect(tombstones()).toHaveLength(1);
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
  find-generic-password|lookup) [ -f "$dir/store/$account" ] || exit 44; cat "$dir/store/$account";;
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
        expect(existsSync(join(getCloudAuthDir(), "store-write.lock"))).toBe(false);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");

        // The prompt is answered late: the helper stores the login its holder meant to store, with nothing newer under it.
        await waitForFile(join(shimDir, "late-write"), 10_000);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-1");
        // Now the helper has ended: the next login goes through and it is the one that stays.
        writeCloudCredentials(versioned("refresh-2", 2));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-2");
      });

      /** A long-lived process whose command line names the helper, like a real one that somebody else started. */
      const startDecoy = (name: "security" | "secret-tool") => {
        writeFileSync(join(shimDir, `${name}-decoy`), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
        return spawn([join(shimDir, `${name}-decoy`), name], { stdout: "ignore", stderr: "ignore" });
      };
      const aliveFor = async (pid: number, ms: number) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      /** A dead holder's lock the way a crash leaves it, with a registration the test describes. */
      const leaveDeadHolderLock = (registration: "fifo" | "file" | "none") => {
        const dir = join(getCloudAuthDir(), "store-write.lock");
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "owner"),
          JSON.stringify({ pid: 999_999, nonce: "dead-holder", at: Date.now() - 60_000 }),
        );
        const file = join(dir, "helper");
        if (registration === "fifo") spawnSync(["mkfifo", file]);
        if (registration === "file") writeFileSync(file, "");
        return file;
      };

      test("a process that opens the registration on its own, even as its descriptor 3, is never signalled: the recovery waits for it and fails retryable, then goes through", async () => {
        writeCloudCredentials(versioned("refresh-0", 0));
        const registration = leaveDeadHolderLock("fifo");
        // A process that is not the helper (any tool that looks at the file) has it open as descriptor 3.
        const fd = openSync(registration, "r+");
        writeFileSync(join(shimDir, "other"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
        const other = spawn([join(shimDir, "other")], {
          stdout: "ignore",
          stderr: "ignore",
          stdio: ["ignore", "ignore", "ignore", fd],
        });
        closeSync(fd);
        try {
          const impatient = { ...process.env, [STORE_WRITE_LOCK_WAIT_ENV]: "400" };
          expect(() => writeCloudCredentials(versioned("refresh-2", 2), impatient)).toThrow(/Try again/);
          expect(await aliveFor(other.pid, 100)).toBe(true);
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
        } finally {
          other.kill("SIGKILL");
          await other.exited;
        }
        // It let go on its own: the proof is there and the login goes through.
        writeCloudCredentials(versioned("refresh-2", 2));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-2");
      });

      test("a registration that is not a pipe is no proof of anything: nothing is signalled, the lock is not handed on, and it goes through once it is gone", async () => {
        writeCloudCredentials(versioned("refresh-0", 0));
        const decoy = startDecoy(process.platform === "darwin" ? "security" : "secret-tool");
        const registration = leaveDeadHolderLock("file");
        try {
          const impatient = { ...process.env, [STORE_WRITE_LOCK_WAIT_ENV]: "400" };
          expect(() => writeCloudCredentials(versioned("refresh-2", 2), impatient)).toThrow(/Try again/);
          expect(await aliveFor(decoy.pid, 100)).toBe(true);
          expect(existsSync(join(getCloudAuthDir(), "store-write.lock"))).toBe(false);
        } finally {
          decoy.kill("SIGKILL");
        }
        // The registration of a lock that was broken goes with its tombstone: without it there is nothing left to wait for.
        for (const name of readdirSync(getCloudAuthDir())) {
          if (name.startsWith("store-write.lock.dead."))
            rmSync(join(getCloudAuthDir(), name), { recursive: true, force: true });
        }
        expect(existsSync(registration)).toBe(false);
        writeCloudCredentials(versioned("refresh-2", 2));
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-2");
      });

      test("a helper is never started under a lock that is not its holder's, also when the lock moves after the registration is open", async () => {
        const dir = join(getCloudAuthDir(), "store-write.lock");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "owner"), JSON.stringify({ pid: process.pid, nonce: "holder-x", at: Date.now() }));
        const helper = process.platform === "darwin" ? "security" : "secret-tool";
        const args =
          process.platform === "darwin"
            ? ["add-generic-password", "-a", "user-1", "-s", "svc", "-w", "payload", "-U"]
            : ["store", "--label", "l", "service", "svc", "account", "user-1"];
        const stored = () => existsSync(join(shimDir, "store", "user-1"));
        // The lock is another holder's: nothing starts.
        expect(runSecretHelperForTests({ lockDir: dir, nonce: "holder-y" }, helper, args).status).toBe(
          HELPER_LOCK_LOST_STATUS,
        );
        // ... and nothing was left in that lock's directory by the attempt.
        expect(existsSync(join(dir, "helper"))).toBe(false);
        // The lock is gone.
        expect(runSecretHelperForTests({ lockDir: join(dir, "nowhere"), nonce: "holder-x" }, helper, args).status).toBe(
          HELPER_LOCK_LOST_STATUS,
        );
        expect(stored()).toBe(false);
        // The last check: the registration is open and the process waits at a barrier; the lock changes hands meanwhile; the
        // helper is not started when the process goes on.
        const runner = spawnChild("R", null, {
          RAVI_TEST_LOCK_DIR: dir,
          RAVI_TEST_LOCK_NONCE: "holder-x",
          RAVI_TEST_HELPER_COMMAND: helper,
          RAVI_TEST_HELPER_ARGS: JSON.stringify(args),
          RAVI_TEST_HELPER_BARRIER: mark("pause"),
          ...secretStoreEnv(),
        });
        await waitForFile(mark("pause.reached"));
        writeFileSync(join(dir, "owner"), JSON.stringify({ pid: 999_999, nonce: "holder-z", at: Date.now() }));
        writeFileSync(mark("pause.go"), "1");
        await runner.exited;
        expect(readFileSync(mark("R-status"), "utf8")).toBe(String(HELPER_LOCK_LOST_STATUS));
        expect(stored()).toBe(false);
        // Its own lock: it runs, with the registration open for its whole life and closed here afterwards.
        writeFileSync(join(dir, "owner"), JSON.stringify({ pid: process.pid, nonce: "holder-x", at: Date.now() }));
        expect(runSecretHelperForTests({ lockDir: dir, nonce: "holder-x" }, helper, args).status).toBe(0);
        expect(stored()).toBe(true);
        expect(existsSync(join(dir, "helper"))).toBe(true);
      });

      test("the holder dies after its last check and before the helper starts (paused at a barrier): nothing started, the next login goes through at once", async () => {
        writeCloudCredentials(versioned("refresh-0", 0));
        setMode("hang");
        const holder = spawnChild("B", versioned("refresh-1", 1), {
          ...secretStoreEnv(),
          RAVI_TEST_HELPER_BARRIER: mark("start"),
        });
        // The registration is open and the holder is paused right before the helper would start.
        await waitForFile(mark("start.reached"));
        holder.kill("SIGKILL");
        await holder.exited;
        setMode("ok");
        const started = Date.now();
        writeCloudCredentials(versioned("refresh-2", 2));
        expect(Date.now() - started).toBeLessThan(3_000);
        // The helper never existed: nothing was waiting on a prompt and nothing lands later.
        await new Promise((resolve) => setTimeout(resolve, 4_500));
        expect(existsSync(join(shimDir, "hang-pid"))).toBe(false);
        expect(existsSync(join(shimDir, "late-write"))).toBe(false);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-2");
      });

      test("no process between the writer and the helper repeats the payload: only the helper itself carries it, as before", async () => {
        setMode("hang");
        const holder = spawnChild("B", versioned("refresh-marker-9z", 1), secretStoreEnv());
        await waitForFile(join(shimDir, "hang-pid"));
        // The helper is waiting on its prompt: every process whose command line holds the payload, right now.
        const listing = spawnSync(["ps", "-axo", "command="]).stdout.toString().split("\n");
        const carriers = listing.filter((line) => line.includes("refresh-marker-9z"));
        if (process.platform === "darwin") {
          // The keychain helper takes the payload as an argument: it, and nothing else, has it.
          expect(carriers.length).toBeGreaterThan(0);
          for (const line of carriers) {
            expect(line).toContain("add-generic-password");
            expect(line).not.toMatch(/\bsh -c\b/);
          }
        } else {
          // Secret Service takes the payload on its input: no command line holds it.
          expect(carriers).toEqual([]);
        }
        holder.kill("SIGKILL");
        await holder.exited;
        // The helper is left alone (nobody is signalled): the next writer waits for the helper's own end, then stores.
        setMode("ok");
        writeCloudCredentials(versioned("refresh-2", 2));
      });

      test("the declared limit: a helper that closes its inherited descriptor early cannot be waited for (the stand-in does; see the next test for the real binary)", async () => {
        writeCloudCredentials(versioned("refresh-0", 0));
        setMode("closefd");
        const holder = spawnChild("B", versioned("refresh-1", 1), secretStoreEnv());
        await waitForFile(join(shimDir, "hang-pid"));
        holder.kill("SIGKILL");
        await holder.exited;
        // The stand-in is alive but no longer has the registration: the kernel can only say that nobody has it.
        expect(helperRegistrationEnded(join(getCloudAuthDir(), "store-write.lock", "helper"))).toBe(true);
      });

      test.skipIf(process.platform !== "darwin")(
        "the real macOS `security` keeps the inherited descriptor for as long as it runs (idle interactive mode: no keychain item, no credential)",
        async () => {
          const dir = join(getCloudAuthDir(), "store-write.lock");
          mkdirSync(dir, { recursive: true });
          const registration = join(dir, "helper");
          spawnSync(["mkfifo", registration]);
          const fd = openSync(registration, "r+");
          // `security -i` waits for commands on its input and touches nothing; it stands for a helper that is waiting.
          const real = spawn(["/usr/bin/security", "-i"], {
            stdin: "pipe",
            stdout: "ignore",
            stderr: "ignore",
            stdio: ["pipe", "ignore", "ignore", fd],
          });
          closeSync(fd);
          try {
            await new Promise((resolve) => setTimeout(resolve, 500));
            expect(helperRegistrationEnded(registration)).toBe(false);
          } finally {
            real.stdin?.end();
            real.kill("SIGKILL");
            await real.exited;
          }
          expect(helperRegistrationEnded(registration)).toBe(true);
        },
      );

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

      test("N14: a helper whose registration cannot be made is not a refusal of the secret store: nothing is written to the file store, and the error says what to fix", () => {
        writeCloudCredentials(versioned("refresh-0", 0));
        // `mkfifo` fails here (a filesystem that has no named pipes): the stand-in comes first on the PATH.
        writeFileSync(join(shimDir, "mkfifo"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        try {
          expect(() => writeCloudCredentials(versioned("refresh-1", 1))).toThrow(/cannot be used safely here/);
        } finally {
          rmSync(join(shimDir, "mkfifo"), { force: true });
        }
        // Nothing in clear: no file copy, the secret store still holds the previous login.
        expect(existsSync(join(getCloudAuthDir(), "users", "user-1", "credentials.json"))).toBe(false);
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-0");
      });

      test("N15: the once-an-hour sweep keeps the registration of a broken lock while a helper still holds it, and removes it once it ended", async () => {
        const old = new Date(Date.now() - 2 * 3_600_000);
        const tomb = join(getCloudAuthDir(), "store-write.lock.dead.old-holder");
        mkdirSync(tomb, { recursive: true });
        const registration = join(tomb, "helper");
        spawnSync(["mkfifo", registration]);
        // A helper (any process with the pipe open) is still there.
        const fd = openSync(registration, "r+");
        utimesSync(tomb, old, old);
        resetStoreLockSweepForTests();
        const impatient = { ...process.env, [STORE_WRITE_LOCK_WAIT_ENV]: "150" };
        // While a helper holds it the lock is not handed on (settling waits for it) and the registration stays.
        expect(acquireStoreWriteLock(impatient)).toBeNull();
        expect(existsSync(tomb)).toBe(true);
        closeSync(fd);
        resetStoreLockSweepForTests();
        acquireStoreWriteLock(process.env)?.release();
        expect(existsSync(tomb)).toBe(false);
      });

      test("a staging directory older than an hour is swept only when its writer is gone (CodeRabbit 5011228587)", () => {
        const authDir = getCloudAuthDir();
        mkdirSync(authDir, { recursive: true });
        const old = new Date(Date.now() - 2 * 60 * 60_000);
        const mk = (name: string, pid: number) => {
          const dir = join(authDir, `store-write.lock.new.${name}`);
          mkdirSync(dir);
          writeFileSync(join(dir, "owner"), JSON.stringify({ pid, nonce: name, at: 0, startedAt: 0 }));
          utimesSync(dir, old, old);
          return dir;
        };
        const alive = mk("alive", process.pid);
        const gone = mk("gone", 2 ** 22 - 3);
        resetStoreLockSweepForTests();
        acquireStoreWriteLock(process.env)?.release();
        expect(existsSync(alive)).toBe(true);
        expect(existsSync(gone)).toBe(false);
        rmSync(alive, { recursive: true, force: true });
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

    test("B11: a pid that now belongs to another process (it started at another time) is not a holder; the same process is", async () => {
      const startedHere = Math.round(Date.now() - process.uptime() * 1000);
      const leave = (startedAt: number) => {
        mkdirSync(join(getCloudAuthDir(), "store-write.lock"), { recursive: true });
        writeFileSync(
          join(getCloudAuthDir(), "store-write.lock", "owner"),
          JSON.stringify({ pid: process.pid, nonce: "left", at: Date.now(), startedAt }),
        );
      };
      const quick = { ...process.env, [STORE_WRITE_LOCK_WAIT_ENV]: "200" };
      // The same process (the recorded start is this process's own): alive, not broken.
      leave(startedHere);
      expect(() => writeCloudCredentials(accountA(), quick)).toThrow(/Try again/);
      rmSync(join(getCloudAuthDir(), "store-write.lock"), { recursive: true, force: true });
      // A start an hour away: the pid was reused by another process, so there is no holder and the lock is broken at once.
      leave(startedHere - 3_600_000);
      const started = Date.now();
      writeCloudCredentials(accountA(), quick);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
    });

    test("B11: a holder suspended past the break of its lock never commits late and does not remove its successor's lock", () => {
      const lockDir = join(getCloudAuthDir(), "store-write.lock");
      let successor: ReturnType<typeof acquireStoreWriteLock> = null;
      writeCloudCredentials(accountB());
      // A's write decides to activate A; before the pointer moves it is "suspended": its lock is broken and B's writer
      // takes the lock (the successor), then A continues.
      expect(() =>
        writeCloudCredentials(accountA(), process.env, {
          activateIf: () => true,
          afterActivationDecision: () => {
            rmSync(lockDir, { recursive: true, force: true });
            successor = acquireStoreWriteLock(process.env);
          },
        }),
      ).toThrow(/taken over/);
      // The pointer did not move to A, and the successor's lock was not removed by the late holder.
      expect(readCloudCredentials()?.user?.id).toBe("user-2");
      expect(existsSync(lockDir)).toBe(true);
      (successor as ReturnType<typeof acquireStoreWriteLock>)?.release();
      expect(existsSync(lockDir)).toBe(false);
    });
  });

  describe("the store write lock", () => {
    const lockDir = () => join(getCloudAuthDir(), "store-write.lock");
    const shortWait = () => ({ ...process.env, [STORE_WRITE_LOCK_WAIT_ENV]: "150" });
    const restore = { activateIf: () => true } as const;
    const accountA = () => login("https://console.example.test", "refresh-0");

    /** A lock as another process left it: the owner file says who and when. */
    function leaveLock(owner: { pid: number; at: number } | null, ageMs = 0): void {
      mkdirSync(lockDir(), { recursive: true });
      if (owner) writeFileSync(join(lockDir(), "owner"), JSON.stringify({ ...owner, nonce: "left-by-another" }));
      if (ageMs > 0) {
        const old = new Date(Date.now() - ageMs);
        utimesSync(lockDir(), old, old);
      }
    }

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

    test("N4/N6: a lock whose holder died is broken at once, with no wait", () => {
      const dead = spawnSync(["true"]);
      leaveLock({ pid: dead.pid ?? 999_999, at: Date.now() });
      const started = Date.now();
      writeCloudCredentials(accountA(), shortWait(), restore);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
      expect(existsSync(lockDir())).toBe(false);
    });

    test("N4/B11: a holder that is alive keeps the lock whatever its age; an empty lock directory a previous version left is taken at once", () => {
      // Alive and recent: not broken, so the guarded write cannot take it in the short wait.
      leaveLock({ pid: process.pid, at: Date.now() });
      expect(() => writeCloudCredentials(accountA(), shortWait(), restore)).toThrow(/Try again/);
      rmSync(lockDir(), { recursive: true, force: true });
      // Alive and ANCIENT: still not broken (a suspended process still owns what it is in the middle of).
      leaveLock({ pid: process.pid, at: Date.now() - 86_400_000 });
      expect(() => writeCloudCredentials(accountA(), shortWait(), restore)).toThrow(/Try again/);
      expect(readCloudCredentials()).toBeNull();
      rmSync(lockDir(), { recursive: true, force: true });
      // An empty lock directory (no owner file): taken over at once, even when fresh.
      leaveLock(null);
      writeCloudCredentials(accountA(), shortWait(), restore);
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
      expect(existsSync(lockDir())).toBe(false);
    });

    test("B11: a lock never exists without its owner (made whole and put in place by one rename), and leaves nothing behind", () => {
      const lock = acquireStoreWriteLock(process.env);
      expect(lock).not.toBeNull();
      const owner = JSON.parse(readFileSync(join(lockDir(), "owner"), "utf8")) as { pid: number; nonce: string };
      expect(owner.pid).toBe(process.pid);
      expect(typeof owner.nonce).toBe("string");
      expect(lock?.stillMine()).toBe(true);
      // A second taker finds an owned lock (not an empty directory it could replace) and waits for the deadline.
      const wait = process.env[STORE_WRITE_LOCK_WAIT_ENV];
      process.env[STORE_WRITE_LOCK_WAIT_ENV] = "100";
      try {
        expect(acquireStoreWriteLock(process.env)).toBeNull();
      } finally {
        if (wait === undefined) delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
        else process.env[STORE_WRITE_LOCK_WAIT_ENV] = wait;
      }
      lock?.release();
      // No staging directory of either taker stays behind.
      const leftovers = readdirSync(getCloudAuthDir()).filter((name) => name.startsWith("store-write.lock"));
      expect(leftovers).toEqual([]);
    });

    test("N7/B11: two breakers that observed the same dead holder: only the first breaks it, the second cannot move a successor's lock", () => {
      leaveLock({ pid: 999_999, at: Date.now() });
      // Both looked at the dead holder "left-by-another". The first breaks it and a new holder takes the lock.
      expect(breakStoreWriteLockForTests("left-by-another")).toBe(true);
      const successor = acquireStoreWriteLock(process.env);
      expect(successor).not.toBeNull();
      // The second one's break is for the holder it saw, which is gone: it fails and the successor keeps its lock.
      expect(breakStoreWriteLockForTests("left-by-another")).toBe(false);
      expect(successor?.stillMine()).toBe(true);
      successor?.release();
      expect(existsSync(lockDir())).toBe(false);
    });

    test("N7: the fences stop a holder that lost its lock before the credentials, and before the pointer, are written", () => {
      writeCloudCredentials({
        ...login("https://console.example.test", "refresh-b0", "access-b0"),
        installationId: "inst-b",
        user: { id: "user-2", email: "b@example.test" },
      });
      // Taken over before anything is stored (the lock goes away inside the exclusion, before the write): nothing is written.
      expect(() =>
        writeCloudCredentials(accountA(), process.env, {
          validate: () => rmSync(lockDir(), { recursive: true, force: true }),
        }),
      ).toThrow(/taken over/);
      expect(readCloudCredentialsForUser("user-1")).toBeNull();
      expect(readCloudCredentials()?.user?.id).toBe("user-2");
      // Taken over right after the credentials were written, before the pointer is looked at: the pointer does not move.
      expect(() =>
        writeCloudCredentials(accountA(), process.env, {
          afterCredentialWrite: () => rmSync(lockDir(), { recursive: true, force: true }),
        }),
      ).toThrow(/taken over/);
      expect(readCloudCredentials()?.user?.id).toBe("user-2");
    });

    test("an owner file that cannot be read says nothing about the holder: the lock is waited for, never broken as an orphan", () => {
      leaveLock({ pid: process.pid, at: Date.now() }, 10_000);
      const ownerFile = join(lockDir(), "owner");
      chmodSync(ownerFile, 0o000);
      try {
        expect(() => writeCloudCredentials(accountA(), shortWait(), restore)).toThrow(/Try again/);
        expect(existsSync(lockDir())).toBe(true);
        expect(readCloudCredentials()).toBeNull();
      } finally {
        chmodSync(ownerFile, 0o600);
      }
    });

    test("N5: a holder that lost its lock to a break does not remove the lock of the one who took it", () => {
      const first = acquireStoreWriteLock(process.env);
      expect(first).not.toBeNull();
      // The first holder's lock is broken (stale) and a second holder takes it.
      rmSync(lockDir(), { recursive: true, force: true });
      const second = acquireStoreWriteLock(process.env);
      expect(second).not.toBeNull();
      first?.release();
      expect(existsSync(lockDir())).toBe(true);
      second?.release();
      expect(existsSync(lockDir())).toBe(false);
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
