import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRouterDb, dbSetSetting } from "../../router/router-db.js";
import type { OwnerDirectTarget } from "../../knowledge/owner.js";
import { tickSignals } from "../tick.js";
import { DISK_OWNER_ALERT_SETTING, runDiskOwnerAlert, shouldNotifyDiskBand } from "./disk-owner-alert.js";

const GIB = 1024 ** 3;
const noUsage = async () => [];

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

/** A 460 GiB state disk with `freeGib` free (bands: warn < 15 GiB, critical < 5 GiB). */
function diskProbe(freeGib: number) {
  const total = 460 * GIB;
  return () => ({
    fields: {
      path: "/state",
      free_pct: Math.round(((freeGib * GIB) / total) * 1000) / 10,
      free_bytes: freeGib * GIB,
      total_bytes: total,
    },
    checkedAt: FIXED_NOON,
  });
}

// The owner hears once per UTC day, so a test that steps a few minutes from the real clock
// flips to a new day when it runs shortly before 00:00 UTC. Every test uses this fixed noon.
const FIXED_NOON = Date.UTC(2026, 11, 2, 12, 0, 0);

describe("disk owner alert with signals off", () => {
  it("tells the owner once per band per day, and again when the band gets worse", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const measureDiskUsage = noUsage;
    const day = 86_400_000;
    const now = Date.UTC(2026, 11, 2, 9, 0, 0);

    // 14 GiB free on a 460 GiB disk is 3%: the 01/12 episode. Warn band, first notice.
    const first = await tickSignals({
      execute: true,
      now,
      probe: diskProbe(14) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Disco baixo");
    expect(sent[0]).toContain("14 GiB livres");
    expect(first.watchers).toEqual([{ id: "signals.watch.disk.owner", raised: true, resolved: false }]);

    // Same band the same day: quiet.
    await tickSignals({
      execute: true,
      now: now + 3_600_000,
      probe: diskProbe(12) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(1);

    // 226 MiB free the same day (02/12): critical band, a new notice even though the warn episode never closed.
    await tickSignals({
      execute: true,
      now: now + 2 * 3_600_000,
      probe: diskProbe(0.22) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("Disco CRÍTICO");
    expect(sent[1]).toContain("recusados");

    // Better but still short, same day: no repeat.
    await tickSignals({
      execute: true,
      now: now + 3 * 3_600_000,
      probe: diskProbe(9) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(2);

    // Still short the next day: one reminder for the day.
    await tickSignals({ execute: true, now: now + day, probe: diskProbe(9) as never, notifyOwner, measureDiskUsage });
    await tickSignals({
      execute: true,
      now: now + day + 60_000,
      probe: diskProbe(9) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(3);

    // Recovered, then short again: a new episode, a new notice.
    await tickSignals({
      execute: true,
      now: now + day + 120_000,
      probe: diskProbe(40) as never,
      notifyOwner,
      measureDiskUsage,
    });
    await tickSignals({
      execute: true,
      now: now + day + 180_000,
      probe: diskProbe(13) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(4);
  });

  it("names what uses the disk and marks what must never be deleted", async () => {
    const sent: string[] = [];
    await runDiskOwnerAlert({
      execute: true,
      now: FIXED_NOON,
      probe: diskProbe(2) as never,
      notifyOwner: async (text: string) => {
        sent.push(text);
        return true;
      },
      measureUsage: async () => [
        { id: "updates", path: "/s/updates", kind: "retention", bytes: 4.6 * GIB },
        { id: "jetstream", path: "/s/jetstream", kind: "state", bytes: 0.5 * GIB },
        { id: "bun-cache", path: "/h/.bun/install/cache", kind: "cache", bytes: 3 * GIB },
      ],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("updates: 4.6 GiB (tem retenção própria)");
    expect(sent[0]).toContain("jetstream: 0.5 GiB (estado, não apagar)");
    expect(sent[0]).toContain("bun-cache: 3.0 GiB (cache, pode limpar)");
    expect(sent[0]).toContain("Nunca apague `~/.ravi/jetstream`");
  });

  it("reads the marker from before the bands as a warn notice", () => {
    expect(shouldNotifyDiskBand("warn", { band: "warn", day: "2026-12-02", at: 1 }, "2026-12-02")).toBe(false);
    expect(shouldNotifyDiskBand("critical", { band: "warn", day: "2026-12-02", at: 1 }, "2026-12-02")).toBe(true);
    expect(shouldNotifyDiskBand("warn", { band: "critical", day: "2026-12-02", at: 1 }, "2026-12-02")).toBe(false);
    expect(shouldNotifyDiskBand("warn", { band: "warn", day: "2026-12-01", at: 1 }, "2026-12-02")).toBe(true);
    expect(shouldNotifyDiskBand("ok", null, "2026-12-02")).toBe(false);
  });

  it("upgrades the old timestamp marker: a critical drop still warns", async () => {
    const sent: string[] = [];
    const now = Date.UTC(2026, 11, 2, 15, 0, 0);
    // The production marker was a bare timestamp (the warn notice of 01/12 13:36Z). Read
    // as a warn notice, a critical drop the same day still warns.
    dbSetSetting(DISK_OWNER_ALERT_SETTING, String(Date.UTC(2026, 11, 2, 13, 36, 0)));
    const result = await runDiskOwnerAlert({
      execute: true,
      now,
      probe: diskProbe(0.22) as never,
      measureUsage: noUsage,
      notifyOwner: async (text: string) => {
        sent.push(text);
        return true;
      },
    });
    expect(result.notified).toBe(true);
    expect(result.band).toBe("critical");
    expect(sent).toHaveLength(1);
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
    const now = FIXED_NOON;
    const input = {
      execute: true,
      probe: diskProbe(3) as never,
      resolveTargets: () => targets,
      deliver,
      measureUsage: noUsage,
    };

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
    const input = {
      execute: true,
      probe: diskProbe(3) as never,
      resolveTargets: () => targets,
      deliver,
      measureUsage: noUsage,
    };
    const first = await runDiskOwnerAlert({ ...input, now: FIXED_NOON });
    expect(first.notified).toBe(false);
    const second = await runDiskOwnerAlert({ ...input, now: FIXED_NOON + 300_000 });
    expect(second.notified).toBe(true);
    expect(attempts).toBe(2);
  });

  it("ends the episode on recovery observed while signals are on", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    await tickSignals({ execute: true, probe: diskProbe(3) as never, notifyOwner, measureDiskUsage: noUsage });
    dbSetSetting("signals.enabled", "true");
    await tickSignals({ execute: true, probe: diskProbe(25) as never, notifyOwner, measureDiskUsage: noUsage });
    dbSetSetting("signals.enabled", "false");
    await tickSignals({ execute: true, probe: diskProbe(3) as never, notifyOwner, measureDiskUsage: noUsage });
    expect(sent).toHaveLength(2);
  });

  it("stays quiet above the threshold and on a dry run", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    await tickSignals({ execute: true, probe: diskProbe(40) as never, notifyOwner, measureDiskUsage: noUsage });
    await tickSignals({ execute: false, probe: diskProbe(3) as never, notifyOwner, measureDiskUsage: noUsage });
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
