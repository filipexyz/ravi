import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatRelogin, ChatReloginOutcome } from "../../cloud-auth/chat-relogin.js";
import type { CloudLoginLost } from "../../cloud-auth/login-lost.js";
import { closeRouterDb } from "../../router/router-db.js";
import { tickSignals } from "../tick.js";
import {
  CLOUD_LOGIN_RETRY_MS,
  cloudLoginOwnerAlertText,
  runCloudLoginOwnerAlert,
  resetCloudLoginOwnerAlertForTests,
} from "./cloud-login-owner-alert.js";

let stateDir: string;
let previousStateDir: string | undefined;

const lost: CloudLoginLost = {
  version: 1,
  id: "2026-12-02T18:42:00.000Z:AUTH_EXPIRED",
  at: "2026-12-02T18:42:00.000Z",
  code: "AUTH_EXPIRED",
  reason: "session ended",
  consoleUrl: "https://console.example.test",
  userId: "user-1",
  userEmail: "owner@example.test",
  organizationName: "Org",
};

function relogin(outcome: Promise<ChatReloginOutcome>): ChatRelogin {
  return { authUrl: "https://console.example.test/device?code=ABCD", userCode: "ABCD", validMinutes: 15, outcome };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  previousStateDir = process.env.RAVI_STATE_DIR;
  stateDir = mkdtempSync(join(tmpdir(), "ravi-cloud-login-alert-"));
  process.env.RAVI_STATE_DIR = join(stateDir, ".ravi");
  resetCloudLoginOwnerAlertForTests();
});

afterEach(() => {
  closeRouterDb();
  if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = previousStateDir;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("owner notice of a lost Console login", () => {
  test("tells the owner once per loss with a link that restores the login, no terminal", async () => {
    const sent: string[] = [];
    const pending = deferred<ChatReloginOutcome>();
    let started = 0;
    const input = {
      execute: true,
      readLost: () => lost,
      startRelogin: async () => {
        started += 1;
        return relogin(pending.promise);
      },
      notifyOwner: async (text: string) => {
        sent.push(text);
        return true;
      },
    };
    const first = await runCloudLoginOwnerAlert(input);
    const second = await runCloudLoginOwnerAlert(input);
    expect(first).toMatchObject({ notified: true, withLink: true });
    expect(second.skipped).toBe("already_notified");
    expect(started).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("https://console.example.test/device?code=ABCD");
    expect(sent[0]).not.toContain("terminal");
    expect(sent[0]).not.toContain("ravi login");

    pending.resolve({ status: "restored", userEmail: "owner@example.test" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent[1]).toContain("de volta");
  });

  test("a record of an unfinished renewal for an account that is no longer the saved one ends without a notice", async () => {
    const unfinished = {
      ...lost,
      id: "2026-12-02T19:00:00.000Z:CONSOLE_REQUEST_TIMEOUT",
      code: "CONSOLE_REQUEST_TIMEOUT",
    };
    const sent: string[] = [];
    let cleared = 0;
    let started = 0;
    const input = {
      execute: true,
      readLost: () => unfinished,
      // Another account (user-2) is the saved login now: nobody is sent to approve user-1.
      readSaved: () => ({ user: { id: "user-2" } }),
      clearLost: (stale: CloudLoginLost) => {
        // Only the episode the sweep read is ended (the real default is `clearCloudLoginLostIf` on this id).
        expect(stale.id).toBe(unfinished.id);
        cleared += 1;
      },
      startRelogin: async () => {
        started += 1;
        return relogin(new Promise<ChatReloginOutcome>(() => {}));
      },
      notifyOwner: async (text: string) => {
        sent.push(text);
        return true;
      },
    };
    expect(await runCloudLoginOwnerAlert(input)).toMatchObject({ notified: false, skipped: "stale" });
    expect(cleared).toBe(1);
    expect(started).toBe(0);
    expect(sent).toHaveLength(0);

    // The same account saved: the notice goes out, with the text of an unfinished renewal.
    expect(await runCloudLoginOwnerAlert({ ...input, readSaved: () => ({ user: { id: "user-1" } }) })).toMatchObject({
      notified: true,
      withLink: true,
    });
    expect(sent[0]).toContain("não terminou");

    // A refusal that deleted its login keeps its notice even when another account is the saved one now.
    resetCloudLoginOwnerAlertForTests();
    const refused = { ...lost, id: "2026-12-02T19:30:00.000Z:AUTH_EXPIRED" };
    const refusedSent: string[] = [];
    expect(
      await runCloudLoginOwnerAlert({
        ...input,
        readLost: () => refused,
        readSaved: () => ({ user: { id: "user-2" } }),
        notifyOwner: async (text: string) => {
          refusedSent.push(text);
          return true;
        },
      }),
    ).toMatchObject({ notified: true });
    expect(refusedSent).toHaveLength(1);
  });

  test("a link approved by another account changes nothing and a new link goes out an hour later", async () => {
    const sent: string[] = [];
    const now = Date.now();
    const outcomes = [Promise.resolve<ChatReloginOutcome>({ status: "wrong_account", userEmail: "x@example.test" })];
    const input = {
      execute: true,
      readLost: () => lost,
      startRelogin: async () => relogin(outcomes.shift() ?? new Promise<ChatReloginOutcome>(() => {})),
      notifyOwner: async (text: string) => {
        sent.push(text);
        return true;
      },
    };
    await runCloudLoginOwnerAlert({ ...input, now });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent[1]).toContain("outra conta");
    const soon = await runCloudLoginOwnerAlert({ ...input, now: Date.now() + 60_000 });
    expect(soon.skipped).toBe("already_notified");
    const later = await runCloudLoginOwnerAlert({ ...input, now: Date.now() + CLOUD_LOGIN_RETRY_MS + 60_000 });
    expect(later.notified).toBe(true);
  });

  test("without a link it says why and names the one other way, then tries again in an hour", async () => {
    const sent: string[] = [];
    const result = await runCloudLoginOwnerAlert({
      execute: true,
      readLost: () => lost,
      startRelogin: async () => {
        throw new Error("Console unreachable");
      },
      notifyOwner: async (text: string) => {
        sent.push(text);
        return true;
      },
    });
    expect(result).toMatchObject({ notified: true, withLink: false });
    expect(sent[0]).toContain("Console unreachable");
    expect(sent[0]).toContain("1 h");
  });

  test("an unconfirmed delivery is not marked, so the next sweep tries again", async () => {
    let attempts = 0;
    const input = {
      execute: true,
      readLost: () => lost,
      startRelogin: async () => relogin(new Promise<ChatReloginOutcome>(() => {})),
      notifyOwner: async () => {
        attempts += 1;
        return attempts > 1;
      },
    };
    const first = await runCloudLoginOwnerAlert(input);
    const second = await runCloudLoginOwnerAlert(input);
    expect(first.notified).toBe(false);
    expect(second.notified).toBe(true);
  });

  test("tries the owner's next chat when the first one fails", async () => {
    const delivered: string[] = [];
    const result = await runCloudLoginOwnerAlert({
      execute: true,
      readLost: () => lost,
      startRelogin: async () => relogin(new Promise<ChatReloginOutcome>(() => {})),
      resolveTargets: () =>
        [
          { channel: "whatsapp", accountId: "offline" },
          { channel: "slack", accountId: "ravi-slack" },
        ] as never,
      deliver: async (target) => {
        if ((target as { accountId: string }).accountId === "offline") throw new Error("instance offline");
        delivered.push((target as { accountId: string }).accountId);
      },
    });
    expect(result.notified).toBe(true);
    expect(delivered).toEqual(["ravi-slack"]);
  });

  test("a dry run sends nothing and starts no login", async () => {
    const result = await runCloudLoginOwnerAlert({
      execute: false,
      readLost: () => lost,
      startRelogin: async () => {
        throw new Error("must not start");
      },
      notifyOwner: async () => {
        throw new Error("must not send");
      },
    });
    expect(result.skipped).toBe("dry_run");
  });

  test("the text has no token and names who lost the login", () => {
    const text = cloudLoginOwnerAlertText(lost, null);
    expect(text).toContain("owner@example.test");
    expect(text).not.toMatch(/refresh-|access-/);
  });

  test("the daemon sweep tells the owner with signals off, and says nothing while logged in", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const probe = () => ({
      fields: { path: "/state", free_pct: 80, free_bytes: 80_000_000_000, total_bytes: 100_000_000_000 },
      checkedAt: Date.now(),
    });
    const loggedIn = await tickSignals({ execute: true, notifyOwner, probe, readCloudLoginLost: () => null });
    expect(loggedIn.watchers.map((w) => w.id)).not.toContain("signals.watch.cloud_login.owner");
    // No Console address: no link can be made, so the sweep never reaches the network here.
    const lostTick = await tickSignals({
      execute: true,
      notifyOwner,
      probe,
      readCloudLoginLost: () => ({ ...lost, consoleUrl: null }),
    });
    expect(lostTick.watchers).toContainEqual({ id: "signals.watch.cloud_login.owner", raised: true, resolved: false });
    expect(sent.filter((text) => text.includes("login do Console"))).toHaveLength(1);
  });

  test("a restart that drops the pending approval holds the next link only for the link's validity", async () => {
    const sent: string[] = [];
    const now = Date.now();
    const input = {
      execute: true,
      readLost: () => lost,
      // Never settles: the daemon that waited on it is gone.
      startRelogin: async () => relogin(new Promise<ChatReloginOutcome>(() => {})),
      notifyOwner: async (text: string) => {
        sent.push(text);
        return true;
      },
    };
    await runCloudLoginOwnerAlert({ ...input, now });
    const whileValid = await runCloudLoginOwnerAlert({ ...input, now: now + 10 * 60_000 });
    expect(whileValid.skipped).toBe("already_notified");
    const afterExpiry = await runCloudLoginOwnerAlert({ ...input, now: now + 21 * 60_000 });
    expect(afterExpiry.notified).toBe(true);
    expect(sent.filter((text) => text.includes("device?code=ABCD"))).toHaveLength(2);
  });

  test("after a restart the daemon waits on the sent link instead of sending another", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const now = Date.now();
    await runCloudLoginOwnerAlert({
      execute: true,
      now,
      readLost: () => lost,
      resumeRelogin: async () => null,
      startRelogin: async () => relogin(new Promise<ChatReloginOutcome>(() => {})),
      notifyOwner,
    });
    // The daemon restarts: the wait in memory is gone.
    resetCloudLoginOwnerAlertForTests();
    let resumed = 0;
    const result = await runCloudLoginOwnerAlert({
      execute: true,
      now: now + 5 * 60_000,
      readLost: () => lost,
      resumeRelogin: async () => {
        resumed += 1;
        return {
          outcome: Promise.resolve<ChatReloginOutcome>({ status: "restored", userEmail: "owner@example.test" }),
        };
      },
      startRelogin: async () => {
        throw new Error("must not send a second link");
      },
      notifyOwner,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(result.skipped).toBe("already_notified");
    expect(resumed).toBe(1);
    expect(sent.filter((text) => text.includes("device?code=ABCD"))).toHaveLength(1);
    expect(sent.at(-1)).toContain("de volta");
  });
});
