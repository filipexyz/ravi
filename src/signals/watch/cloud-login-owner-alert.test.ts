import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRouterDb, dbGetSetting } from "../../router/router-db.js";
import { tickSignals } from "../tick.js";
import type { CloudLoginLost } from "../../cloud-auth/login-lost.js";
import {
  CLOUD_LOGIN_OWNER_ALERT_SETTING,
  cloudLoginOwnerAlertText,
  runCloudLoginOwnerAlert,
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
  userEmail: "owner@example.test",
  organizationName: "Org",
};

beforeEach(() => {
  previousStateDir = process.env.RAVI_STATE_DIR;
  stateDir = mkdtempSync(join(tmpdir(), "ravi-cloud-login-alert-"));
  process.env.RAVI_STATE_DIR = join(stateDir, ".ravi");
});

afterEach(() => {
  closeRouterDb();
  if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = previousStateDir;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("owner notice of a lost Console login", () => {
  test("tells the owner once per loss, with the step that fixes it", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const first = await runCloudLoginOwnerAlert({ execute: true, readLost: () => lost, notifyOwner });
    const second = await runCloudLoginOwnerAlert({ execute: true, readLost: () => lost, notifyOwner });
    expect(first.notified).toBe(true);
    expect(second.skipped).toBe("already_notified");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("ravi login");
    expect(sent[0]).toContain("AUTH_EXPIRED");
  });

  test("a new loss after a new login is told again", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    await runCloudLoginOwnerAlert({ execute: true, readLost: () => lost, notifyOwner });
    const back = await runCloudLoginOwnerAlert({ execute: true, readLost: () => null, notifyOwner });
    expect(back.skipped).toBe("logged_in");
    expect(dbGetSetting(CLOUD_LOGIN_OWNER_ALERT_SETTING) || "").toBe("");
    await runCloudLoginOwnerAlert({
      execute: true,
      readLost: () => ({ ...lost, id: "2026-12-02T20:00:00.000Z:AUTH_EXPIRED" }),
      notifyOwner,
    });
    expect(sent).toHaveLength(2);
  });

  test("an unconfirmed delivery is not marked, so the next sweep tries again", async () => {
    let attempts = 0;
    const notifyOwner = async () => {
      attempts += 1;
      return attempts > 1;
    };
    const first = await runCloudLoginOwnerAlert({ execute: true, readLost: () => lost, notifyOwner });
    const second = await runCloudLoginOwnerAlert({ execute: true, readLost: () => lost, notifyOwner });
    expect(first.notified).toBe(false);
    expect(second.notified).toBe(true);
  });

  test("tries the owner's next chat when the first one fails", async () => {
    const delivered: string[] = [];
    const result = await runCloudLoginOwnerAlert({
      execute: true,
      readLost: () => lost,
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

  test("a dry run sends nothing", async () => {
    const result = await runCloudLoginOwnerAlert({
      execute: false,
      readLost: () => lost,
      notifyOwner: async () => {
        throw new Error("must not send");
      },
    });
    expect(result.skipped).toBe("dry_run");
  });

  test("the text has no token and names who lost the login", () => {
    const text = cloudLoginOwnerAlertText(lost);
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
    const lostTick = await tickSignals({ execute: true, notifyOwner, probe, readCloudLoginLost: () => lost });
    expect(lostTick.watchers).toContainEqual({ id: "signals.watch.cloud_login.owner", raised: true, resolved: false });
    expect(sent.filter((text) => text.includes("ravi login"))).toHaveLength(1);
  });
});
