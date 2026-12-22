import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatReloginPendingPath, resumeChatRelogin, startChatRelogin, type StartDeviceLogin } from "./chat-relogin.js";
import {
  acquireStoreWriteLock,
  deleteCloudCredentials,
  getCloudAuthDir,
  readCloudCredentials,
  readCloudCredentialsForUser,
  STORE_WRITE_LOCK_WAIT_ENV,
  writeCloudCredentials,
} from "./storage.js";
import { CloudAuthError } from "./errors.js";
import {
  type CloudLoginLost,
  clearCloudLoginLost,
  cloudLoginLostPath,
  readCloudLoginLost,
  recordCloudLoginLost,
} from "./login-lost.js";
import type { CloudCredentials } from "./types.js";

const lost: CloudLoginLost = {
  version: 1,
  id: "x",
  at: "2026-12-02T18:42:00.000Z",
  code: "AUTH_EXPIRED",
  reason: "ended",
  consoleUrl: "https://console.example.test",
  userId: "user-1",
  userEmail: "owner@example.test",
  organizationName: null,
};

function creds(userId: string, email: string): CloudCredentials {
  const at = new Date().toISOString();
  return {
    version: 1,
    consoleUrl: "https://console.example.test",
    installationId: "inst",
    accessToken: "a",
    refreshToken: "r",
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    scopes: [],
    user: { id: userId, email },
    organization: null,
    createdAt: at,
    updatedAt: at,
  };
}

/** A device login whose approval comes from `approver`; stores only what `acceptCredentials` lets through. */
function deviceLogin(approver: CloudCredentials | Error, stored: CloudCredentials[]): StartDeviceLogin {
  return async (input) => ({
    authUrl: "https://console.example.test/device?code=ABCD",
    userCode: "ABCD",
    expiresInSeconds: 900,
    complete: async () => {
      if (approver instanceof Error) throw approver;
      input.acceptCredentials(approver);
      stored.push(approver);
      return { credentials: approver };
    },
  });
}

let stateDir: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.RAVI_STATE_DIR;
  stateDir = mkdtempSync(join(tmpdir(), "ravi-chat-relogin-"));
  process.env.RAVI_STATE_DIR = stateDir;
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = previousStateDir;
  rmSync(stateDir, { recursive: true, force: true });
});

const resumeState = {
  consoleUrl: "https://console.example.test",
  installationId: "inst",
  deviceCode: "device-secret",
  config: {},
  intervalSeconds: 5,
};

describe("chat re-login of a lost Console login", () => {
  test("the same account approving restores the login", async () => {
    const stored: CloudCredentials[] = [];
    const relogin = await startChatRelogin(lost, {
      startDeviceLogin: deviceLogin(creds("user-1", "owner@example.test"), stored),
    });
    expect(relogin.validMinutes).toBe(15);
    expect(await relogin.outcome).toEqual({ status: "restored", userEmail: "owner@example.test" });
    expect(stored).toHaveLength(1);
  });

  test("an approval for a loss that another account's loss replaced stores nothing", async () => {
    // The link was sent for account 1's loss; account 2's loss was recorded since (the record is for the login that matters).
    clearCloudLoginLost();
    recordCloudLoginLost({
      code: "CONSOLE_REQUEST_TIMEOUT",
      reason: "r",
      consoleUrl: lost.consoleUrl,
      userId: "user-2",
      userEmail: "other@example.test",
      organizationName: null,
    });
    const stored: CloudCredentials[] = [];
    const relogin = await startChatRelogin(lost, {
      startDeviceLogin: deviceLogin(creds("user-1", "owner@example.test"), stored),
    });
    expect(await relogin.outcome).toEqual({ status: "expired" });
    expect(stored).toHaveLength(0);
  });

  test("another account approving stores nothing", async () => {
    const stored: CloudCredentials[] = [];
    const relogin = await startChatRelogin(lost, {
      startDeviceLogin: deviceLogin(creds("user-2", "intruder@example.test"), stored),
    });
    expect(await relogin.outcome).toEqual({ status: "wrong_account", userEmail: "intruder@example.test" });
    expect(stored).toHaveLength(0);
  });

  test("a link nobody approves expires", async () => {
    const relogin = await startChatRelogin(lost, {
      startDeviceLogin: deviceLogin(new CloudAuthError("AUTH_PENDING", "still pending"), []),
    });
    expect(await relogin.outcome).toEqual({ status: "expired" });
  });

  test("a lost login with no Console address gives no link", async () => {
    await expect(startChatRelogin({ ...lost, consoleUrl: null })).rejects.toThrow("no approval link");
  });

  test("a lost login that names no account gets no link (fail closed)", async () => {
    let started = false;
    await expect(
      startChatRelogin(
        { ...lost, userId: null, userEmail: null },
        {
          startDeviceLogin: async () => {
            started = true;
            throw new Error("must not start");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "CREDENTIALS_INVALID" });
    expect(started).toBe(false);
  });

  test("a Console refusal that is not the account check keeps its cause", async () => {
    const relogin = await startChatRelogin(lost, {
      startDeviceLogin: deviceLogin(new CloudAuthError("CREDENTIALS_INVALID", "Console rejected the exchange"), []),
    });
    expect(await relogin.outcome).toEqual({ status: "failed", cause: "Console rejected the exchange" });
  });

  test("a daemon that restarts keeps waiting on the link the owner already has", async () => {
    let approve!: () => void;
    const approved = new Promise<void>((resolve) => {
      approve = resolve;
    });
    const stored: CloudCredentials[] = [];
    await startChatRelogin(lost, {
      startDeviceLogin: async () => ({
        authUrl: "https://console.example.test/device?code=ABCD",
        userCode: "ABCD",
        expiresInSeconds: 900,
        // The first daemon dies before the approval: its wait never settles.
        complete: () => new Promise(() => {}),
        resume: resumeState,
      }),
    });
    expect(existsSync(chatReloginPendingPath())).toBe(true);

    let resumedWith: unknown = null;
    const resumed = await resumeChatRelogin(lost, {
      startDeviceLogin: async (input) => {
        resumedWith = input.resume;
        return {
          expiresInSeconds: null,
          complete: async () => {
            await approved;
            const credentials = creds("user-1", "owner@example.test");
            input.acceptCredentials(credentials);
            stored.push(credentials);
            return { credentials };
          },
        };
      },
    });
    expect(resumedWith).toEqual(resumeState);
    approve();
    expect(await resumed?.outcome).toEqual({ status: "restored", userEmail: "owner@example.test" });
    expect(stored).toHaveLength(1);
    expect(existsSync(chatReloginPendingPath())).toBe(false);
  });

  test("an expired or foreign pending approval is not resumed", async () => {
    await startChatRelogin(lost, {
      now: () => 0,
      startDeviceLogin: async () => ({
        authUrl: "https://console.example.test/device?code=ABCD",
        expiresInSeconds: 60,
        complete: () => new Promise(() => {}),
        resume: resumeState,
      }),
    });
    expect(await resumeChatRelogin({ ...lost, id: "another-loss" }, { now: () => 1_000 })).toBeNull();
    expect(await resumeChatRelogin(lost, { now: () => 61_000 })).toBeNull();
    expect(existsSync(chatReloginPendingPath())).toBe(false);
  });
});

describe("an approved login is written only for the loss that is still recorded, and never over the saved account", () => {
  let previousBackend: string | undefined;
  beforeEach(() => {
    previousBackend = process.env.RAVI_CLOUD_AUTH_BACKEND;
    process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
  });
  afterEach(() => {
    if (previousBackend === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
    else process.env.RAVI_CLOUD_AUTH_BACKEND = previousBackend;
  });

  const record = (userId: string, email: string) =>
    recordCloudLoginLost({
      code: "CONSOLE_REQUEST_TIMEOUT",
      reason: "r",
      consoleUrl: lost.consoleUrl,
      userId,
      userEmail: email,
      organizationName: null,
    });

  /** A device login that runs `between` after the approval was accepted and before it is written. */
  function loginWithSwitch(approver: CloudCredentials, between: () => void): StartDeviceLogin {
    return async (input) => ({
      authUrl: "https://console.example.test/device?code=ABCD",
      userCode: "ABCD",
      expiresInSeconds: 900,
      complete: async () => {
        input.acceptCredentials(approver);
        between();
        input.writeCredentials(approver);
        return { credentials: approver };
      },
    });
  }

  test("nothing else saved: the restored account becomes the active login", async () => {
    const episode = record("user-1", "a@example.test");
    const relogin = await startChatRelogin(episode, {
      startDeviceLogin: loginWithSwitch(creds("user-1", "a@example.test"), () => {}),
    });
    expect(await relogin.outcome).toMatchObject({ status: "restored" });
    expect(readCloudCredentials()?.user?.id).toBe("user-1");
  });

  test("another account became the saved login between the check and the write: the approval does not take its place", async () => {
    const episode = record("user-1", "a@example.test");
    const accountB = { ...creds("user-2", "b@example.test"), installationId: "inst-b", refreshToken: "refresh-b" };
    const relogin = await startChatRelogin(episode, {
      // B is saved (and so active) after A's approval was accepted and before A is written.
      startDeviceLogin: loginWithSwitch(creds("user-1", "a@example.test"), () => writeCloudCredentials(accountB)),
    });
    await relogin.outcome;
    // A is stored (it is restored for later) but B stays the active login.
    expect(readCloudCredentials()?.user?.id).toBe("user-2");
    expect(readCloudLoginLost()).toBeNull();
  });

  test("B saved while A's loss record still stands (a stale record): the approval is stored but B stays active", async () => {
    const episode = record("user-1", "a@example.test");
    const accountB = { ...creds("user-2", "b@example.test"), installationId: "inst-b", refreshToken: "refresh-b" };
    const relogin = await startChatRelogin(episode, {
      // Saving B ends A's loss; the stale record comes back (a late write of the same episode) before A is written.
      startDeviceLogin: loginWithSwitch(creds("user-1", "a@example.test"), () => {
        writeCloudCredentials(accountB);
        writeFileSync(cloudLoginLostPath(), `${JSON.stringify(episode)}\n`);
      }),
    });
    await relogin.outcome;
    // The record check passes (the same episode), so only the activation rule keeps B active over A.
    expect(readCloudCredentials()?.user?.id).toBe("user-2");
  });

  test("N8: a renewal written right after the approval (the project default is read) is not refused for the loss that just ended", async () => {
    const episode = record("user-1", "a@example.test");
    const first = creds("user-1", "a@example.test");
    const renewed = { ...first, accessToken: "access-renewed", refreshToken: "refresh-renewed" };
    const relogin = await startChatRelogin(episode, {
      startDeviceLogin: async (input) => ({
        authUrl: "https://console.example.test/device?code=ABCD",
        userCode: "ABCD",
        expiresInSeconds: 900,
        complete: async () => {
          input.acceptCredentials(first);
          input.writeCredentials(first);
          // The login stored, its loss ended; the next write is the renewed login of the same approval.
          input.writeCredentials(renewed);
          return { credentials: renewed };
        },
      }),
    });
    expect(await relogin.outcome).toMatchObject({ status: "restored" });
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-renewed");
  });

  test("B12: a renewal that comes after a logout of the restored login (or a new login of it) is not written over", async () => {
    for (const interleave of ["logout", "newer login of the same account"] as const) {
      writeCloudCredentials(creds("user-9", "z@example.test"));
      deleteCloudCredentials();
      const episode = record("user-1", "a@example.test");
      const first = creds("user-1", "a@example.test");
      const renewed = { ...first, accessToken: "access-renewed", refreshToken: "refresh-renewed" };
      const newer = { ...first, accessToken: "access-newer", refreshToken: "refresh-newer" };
      let late: unknown = null;
      const relogin = await startChatRelogin(episode, {
        startDeviceLogin: async (input) => ({
          authUrl: "https://console.example.test/device?code=ABCD",
          userCode: "ABCD",
          expiresInSeconds: 900,
          complete: async () => {
            input.acceptCredentials(first);
            input.writeCredentials(first);
            // The restored login is stored; then it leaves (or is replaced) while a renewal of it is in flight.
            if (interleave === "logout") deleteCloudCredentials();
            else writeCloudCredentials(newer);
            try {
              input.writeCredentials(renewed);
            } catch (error) {
              late = error;
            }
            return { credentials: renewed };
          },
        }),
      });
      await relogin.outcome;
      expect(late).toMatchObject({ code: "AUTH_EXPIRED" });
      if (interleave === "logout") expect(readCloudCredentials()).toBeNull();
      else expect(readCloudCredentials()?.refreshToken).toBe("refresh-newer");
      deleteCloudCredentials();
    }
  });

  test("B12: a login with no user id is matched by its token: a renewal right after is stored, one after a logout is not", async () => {
    for (const logout of [false, true]) {
      const anonymous = { ...creds("user-1", "a@example.test"), user: { email: "a@example.test" } } as CloudCredentials;
      const episode = recordCloudLoginLost({
        code: "CONSOLE_REQUEST_TIMEOUT",
        reason: "r",
        consoleUrl: lost.consoleUrl,
        userId: null,
        userEmail: "a@example.test",
        organizationName: null,
      });
      const renewed = { ...anonymous, accessToken: "access-renewed", refreshToken: "refresh-renewed" };
      let late: unknown = null;
      const relogin = await startChatRelogin(episode, {
        startDeviceLogin: async (input) => ({
          authUrl: "https://console.example.test/device?code=ABCD",
          userCode: "ABCD",
          expiresInSeconds: 900,
          complete: async () => {
            input.acceptCredentials(anonymous);
            input.writeCredentials(anonymous);
            if (logout) deleteCloudCredentials();
            try {
              input.writeCredentials(renewed);
            } catch (error) {
              late = error;
            }
            return { credentials: renewed };
          },
        }),
      });
      await relogin.outcome;
      if (logout) {
        expect(late).toMatchObject({ code: "AUTH_EXPIRED" });
        expect(readCloudCredentials()).toBeNull();
      } else {
        expect(late).toBeNull();
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-renewed");
      }
      deleteCloudCredentials();
    }
  });

  test("N21 (CodeRabbit 5011707163): a login first stored with no user id, whose renewal now carries one, is matched through the active login by its token: stored; after a logout, not", async () => {
    for (const logout of [false, true]) {
      const anonymous = { ...creds("user-1", "a@example.test"), user: { email: "a@example.test" } } as CloudCredentials;
      const episode = recordCloudLoginLost({
        code: "CONSOLE_REQUEST_TIMEOUT",
        reason: "r",
        consoleUrl: lost.consoleUrl,
        userId: null,
        userEmail: "a@example.test",
        organizationName: null,
      });
      // The renewal learned the account id meanwhile: the saved login sits in the legacy slot, not in the slot of that id.
      const renewed = {
        ...anonymous,
        user: { id: "user-1", email: "a@example.test" },
        accessToken: "access-renewed",
        refreshToken: "refresh-renewed",
      } as CloudCredentials;
      let late: unknown = null;
      const relogin = await startChatRelogin(episode, {
        startDeviceLogin: async (input) => ({
          authUrl: "https://console.example.test/device?code=ABCD",
          userCode: "ABCD",
          expiresInSeconds: 900,
          complete: async () => {
            input.acceptCredentials(anonymous);
            input.writeCredentials(anonymous);
            if (logout) deleteCloudCredentials();
            try {
              input.writeCredentials(renewed);
            } catch (error) {
              late = error;
            }
            return { credentials: renewed };
          },
        }),
      });
      await relogin.outcome;
      if (logout) {
        expect(late).toMatchObject({ code: "AUTH_EXPIRED" });
        expect(readCloudCredentials()).toBeNull();
      } else {
        expect(late).toBeNull();
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-renewed");
      }
      deleteCloudCredentials();
    }
  });

  test("5012292940: an older login of the account in its own slot does not stand in for the predecessor: the renewal of a login stored in the legacy slot is matched there", async () => {
    // An older saved login of user-1 (its own slot) exists; the approval comes by e-mail only (legacy slot) and its renewal gains the id.
    writeCloudCredentials({ ...creds("user-1", "a@example.test"), refreshToken: "refresh-older" });
    const anonymous = { ...creds("user-1", "a@example.test"), user: { email: "a@example.test" } } as CloudCredentials;
    const episode = recordCloudLoginLost({
      code: "CONSOLE_REQUEST_TIMEOUT",
      reason: "r",
      consoleUrl: lost.consoleUrl,
      userId: null,
      userEmail: "a@example.test",
      organizationName: null,
    });
    const renewed = {
      ...anonymous,
      user: { id: "user-1", email: "a@example.test" },
      accessToken: "access-renewed",
      refreshToken: "refresh-renewed",
    } as CloudCredentials;
    let late: unknown = null;
    const relogin = await startChatRelogin(episode, {
      startDeviceLogin: async (input) => ({
        authUrl: "https://console.example.test/device?code=ABCD",
        userCode: "ABCD",
        expiresInSeconds: 900,
        complete: async () => {
          input.acceptCredentials(anonymous);
          input.writeCredentials(anonymous);
          try {
            input.writeCredentials(renewed);
          } catch (error) {
            late = error;
          }
          return { credentials: renewed };
        },
      }),
    });
    await relogin.outcome;
    expect(late).toBeNull();
    expect(readCloudCredentialsForUser("user-1")?.refreshToken).toBe("refresh-renewed");
  });

  test("5012292950: a look at the saved login that fails (its file cannot be read) is a failed outcome, never a rejected outcome", async () => {
    const approver = creds("user-1", "a@example.test");
    const episode = record("user-1", "a@example.test");
    const relogin = await startChatRelogin(episode, {
      startDeviceLogin: async (input) => ({
        authUrl: "https://console.example.test/device?code=ABCD",
        userCode: "ABCD",
        expiresInSeconds: 900,
        complete: async () => {
          input.acceptCredentials(approver);
          input.writeCredentials(approver);
          // The saved login is damaged by another process right after the write.
          writeFileSync(join(getCloudAuthDir(), "users", "user-1", "credentials.json"), "{ not json");
          return { credentials: approver };
        },
      }),
    });
    expect(await relogin.outcome).toMatchObject({ status: "failed" });
  });

  test("B12 (Codex): an approval whose login is removed by a logout right after it was written (while the project default is read) is not confirmed as restored", async () => {
    const approver = creds("user-1", "a@example.test");
    const episode = record("user-1", "a@example.test");
    const relogin = await startChatRelogin(episode, {
      startDeviceLogin: async (input) => ({
        authUrl: "https://console.example.test/device?code=ABCD",
        userCode: "ABCD",
        expiresInSeconds: 900,
        complete: async () => {
          input.acceptCredentials(approver);
          input.writeCredentials(approver);
          // What the login does after the write (it reads the project default) ends with the login gone.
          deleteCloudCredentials();
          return { credentials: approver };
        },
      }),
    });
    expect(await relogin.outcome).toMatchObject({ status: "failed" });
    expect(readCloudCredentials()).toBeNull();
  });

  test("B12 (Codex): the same approval, with its login still saved, is confirmed as restored", async () => {
    const approver = creds("user-1", "a@example.test");
    const episode = record("user-1", "a@example.test");
    const relogin = await startChatRelogin(episode, {
      startDeviceLogin: async (input) => ({
        authUrl: "https://console.example.test/device?code=ABCD",
        userCode: "ABCD",
        expiresInSeconds: 900,
        complete: async () => {
          input.acceptCredentials(approver);
          input.writeCredentials(approver);
          return { credentials: approver };
        },
      }),
    });
    expect(await relogin.outcome).toMatchObject({ status: "restored" });
    expect(readCloudCredentials()?.user?.id).toBe("user-1");
  });

  test("B1: a single account whose login a refusal removed: an approval that cannot take the lock is not a success, keeps the loss, and works once the lock is free", async () => {
    const previousWait = process.env[STORE_WRITE_LOCK_WAIT_ENV];
    process.env[STORE_WRITE_LOCK_WAIT_ENV] = "150";
    try {
      // The refusal removed the only login (no active account) and recorded the loss the owner was told about.
      writeCloudCredentials(creds("user-1", "a@example.test"));
      deleteCloudCredentials();
      const episode = record("user-1", "a@example.test");
      expect(readCloudCredentials()).toBeNull();

      // Another holder has the store lock (alive, recent): the approval cannot get exclusive access.
      const held = acquireStoreWriteLock(process.env);
      expect(held).not.toBeNull();
      const first = await startChatRelogin(episode, {
        startDeviceLogin: loginWithSwitch(creds("user-1", "a@example.test"), () => {}),
      });
      const outcome = await first.outcome;
      // No false success: not restored, nothing stored, and the loss is still recorded for the next attempt.
      expect(outcome.status).toBe("failed");
      expect(readCloudCredentials()).toBeNull();
      expect(readCloudLoginLost()?.id).toBe(episode.id);

      // The lock is released: the owner tries again (the same loss, a new approval) and the right account is active.
      held?.release();
      const second = await startChatRelogin(episode, {
        startDeviceLogin: loginWithSwitch(creds("user-1", "a@example.test"), () => {}),
      });
      expect(await second.outcome).toMatchObject({ status: "restored" });
      expect(readCloudCredentials()?.user?.id).toBe("user-1");
      expect(readCloudLoginLost()).toBeNull();
    } finally {
      if (previousWait === undefined) delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
      else process.env[STORE_WRITE_LOCK_WAIT_ENV] = previousWait;
    }
  });

  test("the loss ended before the write (a logout, another episode): nothing is stored", async () => {
    const episode = record("user-1", "a@example.test");
    const relogin = await startChatRelogin(episode, {
      startDeviceLogin: loginWithSwitch(creds("user-1", "a@example.test"), () => clearCloudLoginLost()),
    });
    expect(await relogin.outcome).toEqual({ status: "expired" });
    expect(readCloudCredentials()).toBeNull();
  });
});
