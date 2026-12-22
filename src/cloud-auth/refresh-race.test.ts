import { spawn } from "bun";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsoleApiClient, refreshCredentialsForStore } from "./client.js";
import { CloudAuthError } from "./errors.js";
import { readCloudLastIdentity, rememberCloudIdentity } from "./last-identity.js";
import { cloudLoginLostPath, readCloudLoginLost, recordCloudLoginLost } from "./login-lost.js";
import { cloudRefreshLockPath } from "./refresh-lock.js";
import {
  clearUncertainRefresh,
  forgetProcessMemoryForTests,
  isRefreshUncertain,
  recordUncertainRefresh,
  repairUnreadableUncertainRefresh,
  resetUncertainRefreshForTests,
  uncertainRefreshPath,
} from "./refresh-uncertain.js";
import {
  deleteCloudCredentials,
  readCloudCredentials,
  readCloudCredentialsForUser,
  writeCloudCredentials,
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

  test("B5: with no list of saved logins nothing is pruned, 31, 32 and 33 entries alike", () => {
    for (const count of [31, 32, 33]) {
      resetUncertainRefreshForTests();
      for (let n = 0; n < count; n += 1) recordUncertainRefresh(`refresh-${count}-${n}`, n);
      forgetProcessMemoryForTests();
      expect(isRefreshUncertain(`refresh-${count}-0`)).toBe(true);
      expect(isRefreshUncertain(`refresh-${count}-${count - 1}`)).toBe(true);
    }
  });

  test("B10: another login saved exactly between the activation decision and the pointer write is never overwritten", async () => {
    const barrier = join(stateDir, "barrier");
    mkdirSync(barrier);
    const accountA = login("https://console.example.test", "refresh-0");
    const accountB = {
      ...login("https://console.example.test", "refresh-b0", "access-b0"),
      installationId: "inst-b",
      user: { id: "user-2", email: "b@example.test" },
    };
    const spawnWriter = (role: "A" | "B", credentials: CloudCredentials) =>
      spawn(["bun", STORE_CHILD], {
        env: {
          ...process.env,
          RAVI_STATE_DIR: stateDir,
          RAVI_CLOUD_AUTH_BACKEND: "file",
          RAVI_TEST_ROLE: role,
          RAVI_TEST_BARRIER_DIR: barrier,
          RAVI_TEST_CREDENTIALS: JSON.stringify(credentials),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    const waitForFile = async (file: string) => {
      const deadline = Date.now() + 15_000;
      while (!existsSync(file)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    // Process A (the approved login of account A) decides to activate A and stops at the barrier, inside its write.
    const writerA = spawnWriter("A", accountA);
    await waitForFile(join(barrier, "a-decided"));
    // Process B (`ravi login` as account B) starts exactly now. It must wait for A's write to finish: whatever the
    // length of the window, B cannot decide or move the pointer in the middle of A's.
    const writerB = spawnWriter("B", accountB);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(existsSync(join(barrier, "B-done"))).toBe(false);
    writeFileSync(join(barrier, "go"), "1");
    await Promise.all([writerA.exited, writerB.exited]);

    expect(existsSync(join(barrier, "A-done"))).toBe(true);
    expect(existsSync(join(barrier, "B-done"))).toBe(true);
    // B was saved after A's decision: B is the active login and A is stored, not active.
    expect(readCloudCredentials()?.user?.id).toBe("user-2");
    expect(readCloudCredentialsForUser("user-1")?.refreshToken).toBe("refresh-0");
  });
});
