import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatReloginPendingPath, resumeChatRelogin, startChatRelogin, type StartDeviceLogin } from "./chat-relogin.js";
import { CloudAuthError } from "./errors.js";
import type { CloudLoginLost } from "./login-lost.js";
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
