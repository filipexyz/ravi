import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRouterDb, dbSetSetting } from "../../router/router-db.js";
import type { OwnerDirectTarget } from "../../knowledge/owner.js";
import { tickSignals } from "../tick.js";
import { runDiskOwnerAlert } from "./disk-owner-alert.js";

let root = "";
const originalStateDir = process.env.RAVI_STATE_DIR;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ravi-disk-owner-alert-"));
  process.env.RAVI_STATE_DIR = join(root, ".ravi");
});

afterEach(() => {
  closeRouterDb();
  if (originalStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = originalStateDir;
  rmSync(root, { recursive: true, force: true });
});

function diskProbe(freePct: number) {
  return () => ({
    fields: { path: "/state", free_pct: freePct, free_bytes: freePct * 1_000_000_000, total_bytes: 100_000_000_000 },
    checkedAt: Date.now(),
  });
}

describe("disk owner alert with signals off", () => {
  it("tells the owner once per crossing below the threshold", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const now = Date.now();
    const day = 86_400_000;

    const first = await tickSignals({ execute: true, now, probe: diskProbe(3) as never, notifyOwner });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("3% livre");
    expect(first.watchers).toEqual([{ id: "signals.watch.disk.owner", raised: true, resolved: false }]);

    // Still low a day later, and briefly between the thresholds: same episode, no repeat.
    await tickSignals({ execute: true, now: now + day, probe: diskProbe(2) as never, notifyOwner });
    await tickSignals({ execute: true, now: now + day + 1, probe: diskProbe(17) as never, notifyOwner });
    await tickSignals({ execute: true, now: now + day + 2, probe: diskProbe(4) as never, notifyOwner });
    expect(sent).toHaveLength(1);

    // Recovered, then crossed below again: a new episode, a new notice.
    await tickSignals({ execute: true, now: now + 2 * day, probe: diskProbe(25) as never, notifyOwner });
    await tickSignals({ execute: true, now: now + 2 * day + 1, probe: diskProbe(5) as never, notifyOwner });
    expect(sent).toHaveLength(2);
  });

  it("tries the owner's chats in order and only counts a delivered notice", async () => {
    const targets: OwnerDirectTarget[] = [
      { channel: "whatsapp", accountId: "luis", to: "551100", chatId: "551100", contactId: "c1" },
      { channel: "slack", accountId: "ravi-slack", to: "U1", chatId: "D1", contactId: "c1" },
    ];
    let slackUp = false;
    const delivered: string[] = [];
    const deliver = async (target: OwnerDirectTarget) => {
      if (target.channel === "whatsapp") throw new Error("instance luis is not connected");
      if (!slackUp) throw new Error("slack unavailable");
      delivered.push(target.channel);
    };
    const now = Date.now();
    const input = { execute: true, probe: diskProbe(3) as never, resolveTargets: () => targets, deliver };

    // Every chat fails: no notice, and no marker either, so the next sweep tries again.
    const failed = await runDiskOwnerAlert({ ...input, now });
    expect(failed.notified).toBe(false);
    expect(failed.error).toContain("instance luis is not connected");

    // The WhatsApp line is still down; Slack is back. The second chat gets it.
    slackUp = true;
    const sent = await runDiskOwnerAlert({ ...input, now: now + 300_000 });
    expect(sent.notified).toBe(true);
    expect(delivered).toEqual(["slack"]);

    // Delivered once: the same episode stays quiet.
    const again = await runDiskOwnerAlert({ ...input, now: now + 600_000 });
    expect(again.skipped).toBe("already_notified");
    expect(delivered).toEqual(["slack"]);
  });

  it("does not count a timed-out delivery as sent", async () => {
    const { RequestReplyTimeoutError } = await import("../../utils/request-reply.js");
    const targets: OwnerDirectTarget[] = [
      { channel: "slack", accountId: "ravi-slack", to: "U1", chatId: "D1", contactId: "c1" },
    ];
    let attempts = 0;
    const deliver = async () => {
      attempts++;
      if (attempts === 1) throw new RequestReplyTimeoutError("timed out waiting for the channel");
    };
    const input = { execute: true, probe: diskProbe(3) as never, resolveTargets: () => targets, deliver };
    const first = await runDiskOwnerAlert({ ...input, now: Date.now() });
    expect(first.notified).toBe(false);
    const second = await runDiskOwnerAlert({ ...input, now: Date.now() + 300_000 });
    expect(second.notified).toBe(true);
    expect(attempts).toBe(2);
  });

  it("ends the episode on recovery observed while signals are on", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    await tickSignals({ execute: true, probe: diskProbe(3) as never, notifyOwner });
    dbSetSetting("signals.enabled", "true");
    await tickSignals({ execute: true, probe: diskProbe(25) as never, notifyOwner });
    dbSetSetting("signals.enabled", "false");
    await tickSignals({ execute: true, probe: diskProbe(3) as never, notifyOwner });
    expect(sent).toHaveLength(2);
  });

  it("stays quiet above the threshold and on a dry run", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    await tickSignals({ execute: true, probe: diskProbe(40) as never, notifyOwner });
    await tickSignals({ execute: false, probe: diskProbe(3) as never, notifyOwner });
    expect(sent).toHaveLength(0);
  });

  it("leaves the full-disk warning to the signal watcher when signals are on", async () => {
    dbSetSetting("signals.enabled", "true");
    const sent: string[] = [];
    const result = await tickSignals({
      execute: true,
      probe: diskProbe(3) as never,
      notifyOwner: async (text: string) => {
        sent.push(text);
        return true;
      },
    });
    expect(sent).toHaveLength(0);
    expect(result.watchers.map((w) => w.id)).toEqual(["signals.watch.disk"]);
  });
});
