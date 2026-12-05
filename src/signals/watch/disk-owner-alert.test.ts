import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as routerDb from "../../router/router-db.js";
import { closeRouterDb, dbGetSetting, dbSetSetting } from "../../router/router-db.js";
import type { OwnerDirectTarget } from "../../knowledge/owner.js";
import { tickSignals } from "../tick.js";
import {
  DISK_OWNER_ALERT_SETTING,
  resetDiskOwnerAlertProcessState,
  runDiskOwnerAlert,
  shouldNotifyDiskBand,
} from "./disk-owner-alert.js";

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

    // 24 h after the first warn notice the critical one (11:00) still covers the warn band; 24 h after
    // that (next day 11:00) the owner hears one reminder.
    const day2 = now + day + 2 * 3_600_000;
    await tickSignals({ execute: true, now: day2, probe: diskProbe(9) as never, notifyOwner, measureDiskUsage });
    await tickSignals({
      execute: true,
      now: day2 + 60_000,
      probe: diskProbe(9) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(3);

    // Recovered above the edge, then short again minutes later: the same bounce, not a new notice.
    await tickSignals({
      execute: true,
      now: day2 + 120_000,
      probe: diskProbe(40) as never,
      notifyOwner,
      measureDiskUsage,
    });
    await tickSignals({
      execute: true,
      now: day2 + 180_000,
      probe: diskProbe(13) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(3);

    // Recovered again and short again 7 h later, still the same UTC day: still one notice for the day.
    await tickSignals({
      execute: true,
      now: day2 + 3_600_000,
      probe: diskProbe(40) as never,
      notifyOwner,
      measureDiskUsage,
    });
    await tickSignals({
      execute: true,
      now: day2 + 7 * 3_600_000,
      probe: diskProbe(13) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(3);

    // The next day: one notice that says how many times it fell in between.
    await tickSignals({
      execute: true,
      now: day2 + day,
      probe: diskProbe(13) as never,
      notifyOwner,
      measureDiskUsage,
    });
    expect(sent).toHaveLength(4);
    expect(sent[3]).toContain("caiu abaixo de 15 GiB 2 vezes");
    expect(sent[3]).toContain("o mínimo foi 9.0 GiB");
  });

  it("does not alert on every dip when the disk bounces around the warn line (05/12)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const hour = 3_600_000;
    const start = Date.UTC(2026, 11, 5, 0, 30, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });

    // 14.77 -> 20.57 -> 14.77 ...: cleanup frees, the daemon fills, all day long.
    await tick(start, 14.77);
    for (let i = 1; i <= 9; i++) {
      await tick(start + (2 * i - 1) * hour, 20.57);
      await tick(start + 2 * i * hour, 14.77);
    }
    expect(sent).toHaveLength(1);

    // The next UTC day: one consolidated notice, not one per dip.
    await tick(start + 24 * hour, 20.57);
    await tick(start + 25 * hour, 12.2);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("caiu abaixo de 15 GiB 10 vezes");
    expect(sent[1]).toContain("o mínimo foi 12 GiB");
    await tick(start + 26 * hour, 20.57);
    await tick(start + 27 * hour, 14.77);
    expect(sent).toHaveLength(2);
  });

  it("counts a rise inside the hysteresis zone as the same episode", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const day = 86_400_000;
    const start = Date.UTC(2026, 11, 5, 0, 30, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(start, 14);
    // 17 GiB is above the warn line but under the recovery edge (20 GiB): still the same episode.
    await tick(start + 7 * 3_600_000, 17);
    await tick(start + 8 * 3_600_000, 14);
    // A second rise and fall inside the zone: still no recovery, so no dip is counted.
    await tick(start + 9 * 3_600_000, 17);
    await tick(start + 10 * 3_600_000, 14);
    // 7 h on and the disk is short again, but the episode never ended: it waits for the new day.
    expect(sent).toHaveLength(1);
    await tick(start + day, 14);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toContain("vezes");
  });

  it("lets the critical band follow at once, but never twice", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const start = Date.UTC(2026, 11, 5, 8, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(start, 14);
    // 09:10 UTC, ten minutes after the warn notice: 3 GiB must be told now (S1 of the review).
    await tick(start + 10 * 60_000, 3);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("Disco CRÍTICO");
    await tick(start + 30 * 60_000, 2);
    await tick(start + 2 * 3_600_000, 1);
    expect(sent).toHaveLength(2);
  });

  it("does not write the marker on a dry run", async () => {
    const at = Date.UTC(2026, 11, 5, 8, 0, 0);
    const marker = JSON.stringify({
      band: "warn",
      day: "2026-12-05",
      at,
      below: false,
      dips: 0,
      minFreeBytes: 14 * GIB,
    });
    dbSetSetting(DISK_OWNER_ALERT_SETTING, marker);
    const result = await runDiskOwnerAlert({
      now: at + 3_600_000,
      probe: diskProbe(10) as never,
      measureUsage: noUsage,
      notifyOwner: async () => true,
    });
    expect(result.notified).toBe(false);
    expect(dbGetSetting(DISK_OWNER_ALERT_SETTING)).toBe(marker);
  });

  it("keeps the episode open inside the hysteresis zone when signals are on", async () => {
    const tick = (at: number, gib: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(gib) as never,
        notifyOwner: async () => true,
        measureDiskUsage: noUsage,
      });
    const marker = () => JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as { below?: boolean } | null;
    await tick(FIXED_NOON, 3);
    expect(marker()?.below).toBe(true);
    dbSetSetting("signals.enabled", "true");
    await tick(FIXED_NOON + 3_600_000, 17);
    expect(marker()?.below).toBe(true);
    await tick(FIXED_NOON + 2 * 3_600_000, 25);
    expect(marker()?.below).toBe(false);
  });

  it("tells a critical disk once a day even when it recovers and falls four times (review B1)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const h = 3_600_000;
    const start = Date.UTC(2026, 11, 5, 0, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    for (const hour of [0, 6, 12, 18]) {
      await tick(start + hour * h, 4);
      await tick(start + (hour + 1) * h, 21);
    }
    expect(sent).toHaveLength(1);
    // The next UTC day it speaks again, once, with the dips in between (the one at 00:00 included).
    await tick(start + 24 * h, 4);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("caiu abaixo de 15 GiB 4 vezes");
  });

  it("ends the episode only strictly above the recovery edge (review B2)", async () => {
    const at = Date.UTC(2026, 11, 5, 8, 0, 0);
    const edge = 20 * GIB;
    const probeBytes = (free: number) => () => ({
      fields: { path: "/state", free_pct: 5, free_bytes: free, total_bytes: 460 * GIB },
      checkedAt: FIXED_NOON,
    });
    const run = (free: number, offset: number) =>
      runDiskOwnerAlert({
        execute: true,
        now: at + offset,
        probe: probeBytes(free) as never,
        measureUsage: noUsage,
        notifyOwner: async () => true,
      });
    const below = () => (JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as { below: boolean }).below;
    await run(4 * GIB, 0);
    await run(edge - 1, 60_000);
    expect(below()).toBe(true);
    await run(edge, 120_000);
    expect(below()).toBe(true);
    await run(edge + 1, 180_000);
    expect(below()).toBe(false);
  });

  it("does not carry the minimum of the last notice into the next summary (review B3)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const h = 3_600_000;
    const start = Date.UTC(2026, 11, 5, 0, 30, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(start, 1);
    await tick(start + h, 21);
    await tick(start + 2 * h, 14);
    await tick(start + 3 * h, 21);
    await tick(start + 4 * h, 13);
    await tick(start + 5 * h, 12);
    await tick(start + 24 * h, 14);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("2 vezes");
    expect(sent[1]).toContain("o mínimo foi 12 GiB");
    expect(sent[1]).not.toContain("1.0 GiB");
  });

  it("reports a single dip as one time, with its minimum (review N1)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const h = 3_600_000;
    const start = Date.UTC(2026, 11, 5, 0, 30, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(start, 14);
    await tick(start + h, 21);
    await tick(start + 2 * h, 11);
    await tick(start + 24 * h, 13);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("caiu abaixo de 15 GiB uma vez");
    expect(sent[1]).toContain("o mínimo foi 11 GiB");
  });

  it("reports the real minimum and the dips since the last notice, then starts counting again", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const h = 3_600_000;
    const start = Date.UTC(2026, 11, 5, 0, 30, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(start, 14);
    await tick(start + h, 21);
    await tick(start + 2 * h, 14.5);
    await tick(start + 3 * h, 21);
    await tick(start + 4 * h, 13);
    // Still below: only the lowest sample moves the minimum.
    await tick(start + 5 * h, 12);
    await tick(start + 6 * h, 13.5);
    expect(sent).toHaveLength(1);
    await tick(start + 24 * h, 14);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("caiu abaixo de 15 GiB 2 vezes");
    expect(sent[1]).toContain("o mínimo foi 12 GiB");
    // Counting restarts: the next day's notice has nothing to consolidate.
    await tick(start + 48 * h, 14);
    expect(sent).toHaveLength(3);
    expect(sent[2]).not.toContain("vezes");
  });

  it("a clock that goes back never releases a second notice (review B1, decision: elapsed time, no calendar day)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    // Two minutes back over midnight UTC, in the same process.
    await tick(Date.UTC(2026, 11, 5, 23, 59, 0), 3);
    await tick(Date.UTC(2026, 11, 6, 0, 1, 0), 3);
    await tick(Date.UTC(2026, 11, 5, 23, 57, 0), 3);
    expect(sent).toHaveLength(1);
  });

  it("the review sequence, one new process per sample, notifies once in 24 h (review B1)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    for (const [at, gib] of [
      [Date.UTC(2026, 11, 5, 17, 0, 0), 3],
      [Date.UTC(2026, 11, 6, 0, 1, 0), 14],
      [Date.UTC(2026, 11, 5, 23, 59, 0), 3],
      [Date.UTC(2026, 11, 6, 6, 2, 0), 14],
      [Date.UTC(2026, 11, 6, 6, 3, 0), 3],
    ] as const) {
      resetDiskOwnerAlertProcessState();
      await tick(at, gib);
    }
    expect(sent).toHaveLength(1);
    // 24 h of trusted clock after the critical it speaks again.
    resetDiskOwnerAlertProcessState();
    await tick(Date.UTC(2026, 11, 6, 17, 1, 0), 3);
    expect(sent).toHaveLength(2);
  });

  it("records the clock a save trusted and reads an older sample as that one (review B1)", async () => {
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(gib) as never,
        notifyOwner: async () => true,
        measureDiskUsage: noUsage,
      });
    const marker = () =>
      JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as {
        seenAt: number;
        notified: { warn?: number; critical?: number };
      };
    await tick(start, 14);
    // A silent sweep that only moves the minimum saves the clock it saw.
    await tick(start + 3_600_000, 12);
    expect(marker().seenAt).toBe(start + 3_600_000);
    // Five minutes before the last save (inside the tolerance): the sample is read as that save, 10:00.
    resetDiskOwnerAlertProcessState();
    await tick(start + 3_600_000 - 5 * 60_000, 3);
    expect(marker().notified.critical).toBe(start + 3_600_000);
    expect(marker().notified.warn).toBe(start);
  });

  it("reads a bare timestamp as a warn notice at that time", async () => {
    const sent: string[] = [];
    const at = Date.UTC(2026, 11, 2, 9, 0, 0);
    dbSetSetting(DISK_OWNER_ALERT_SETTING, String(at));
    const run = (offset: number) =>
      runDiskOwnerAlert({
        execute: true,
        now: at + offset,
        probe: diskProbe(14) as never,
        measureUsage: noUsage,
        notifyOwner: async (text: string) => {
          sent.push(text);
          return true;
        },
      });
    await run(3_600_000);
    expect(sent).toHaveLength(0);
    await run(24 * 3_600_000);
    expect(sent).toHaveLength(1);
  });

  it("reads the marker before bands: one band, one time, no day", async () => {
    const sent: string[] = [];
    const at = Date.UTC(2026, 11, 2, 9, 0, 0);
    dbSetSetting(DISK_OWNER_ALERT_SETTING, JSON.stringify({ band: "critical", day: "2026-12-02", at }));
    const run = (offset: number, gib: number) =>
      runDiskOwnerAlert({
        execute: true,
        now: at + offset,
        probe: diskProbe(gib) as never,
        measureUsage: noUsage,
        notifyOwner: async (text: string) => {
          sent.push(text);
          return true;
        },
      });
    await run(3_600_000, 3);
    await run(3_600_000, 14);
    expect(sent).toHaveLength(0);
    await run(24 * 3_600_000, 3);
    expect(sent).toHaveLength(1);
  });

  it("a clock that goes back after a warn notice still sends the critical at once, once (review B1)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(start, 14);
    await tick(start - 2 * 60_000, 3);
    await tick(start - 60_000, 3);
    await tick(start, 3);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("Disco CRÍTICO");
    const told = JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as {
      notified: { warn?: number; critical?: number };
    };
    // The critical is recorded at the trusted clock (09:00), not at the sample's 08:58; the warn stays.
    expect(told.notified).toEqual({ warn: start, critical: start });
  });

  it("a failing save and a clock that goes back send one critical, then save it (review B4)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    const marker = () =>
      JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as {
        notified: { warn?: number; critical?: number };
      };
    await tick(start, 14);
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation(() => {
      throw new Error("SQLITE_CONSTRAINT_TRIGGER: refused");
    });
    try {
      await tick(start - 2 * 60_000, 3);
      await tick(start - 60_000, 3);
      await tick(start, 3);
      expect(sent).toHaveLength(2);
      expect(marker().notified.critical).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    await tick(start + 60_000, 3);
    expect(sent).toHaveLength(2);
    expect(marker().notified.critical).toBe(start);
  });

  it("keeps the notice state in memory while the marker cannot be written, and saves it when it can (review B4)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(start, 14);
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation(() => {
      throw new Error("SQLITE_FULL: database or disk is full");
    });
    try {
      // Critical goes out once; the next sweeps still know it was told although nothing could be saved.
      await tick(start + 10 * 60_000, 3);
      await tick(start + 20 * 60_000, 3);
      await tick(start + 30 * 60_000, 3);
      expect(sent).toHaveLength(2);
      expect(
        (JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as { notified: { critical?: number } }).notified
          .critical,
      ).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    // The write works again: the next sweep saves the pending state, still without a new notice.
    await tick(start + 40 * 60_000, 3);
    expect(sent).toHaveLength(2);
    expect(
      (JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as { notified: { critical?: number } }).notified
        .critical,
    ).toBe(start + 10 * 60_000);
    await tick(start + 50 * 60_000, 3);
    expect(sent).toHaveLength(2);
  });

  it("prefers a newer marker written by another process over a stale unsaved state (review B4)", async () => {
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(gib) as never,
        notifyOwner: async () => true,
        measureDiskUsage: noUsage,
      });
    await tick(start, 14);
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation(() => {
      throw new Error("SQLITE_FULL: database or disk is full");
    });
    try {
      await tick(start + 10 * 60_000, 3);
    } finally {
      spy.mockRestore();
    }
    // The CLI (another process) saved a newer, recovered marker meanwhile.
    dbSetSetting(
      DISK_OWNER_ALERT_SETTING,
      JSON.stringify({ notified: { critical: start + 20 * 60_000 }, rev: 7, below: false, dips: 0 }),
    );
    await tick(start + 25 * 60_000, 3);
    const marker = JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as {
      dips: number;
      notified: { critical?: number };
    };
    expect(marker.notified.critical).toBe(start + 20 * 60_000);
    expect(marker.dips).toBe(1);
  });

  it("one notice when the first write of a sweep works and the second fails (review B1, round 5)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(start, 14);
    const real = routerDb.dbSetSetting;
    let writes = 0;
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation((key: string, value: string) => {
      writes += 1;
      // The tracking write of the sweep goes through; the write after the delivery hits a full disk.
      if (writes > 1) throw new Error("SQLITE_FULL: database or disk is full");
      real(key, value);
    });
    try {
      await tick(start + 10 * 60_000, 3);
      expect(sent).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
    // The disk accepts writes again: no second critical, and the marker ends up with the notice.
    await tick(start + 20 * 60_000, 3);
    await tick(start + 30 * 60_000, 3);
    expect(sent).toHaveLength(2);
    const marker = JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as {
      notified: { critical?: number };
    };
    expect(marker.notified.critical).toBe(start + 10 * 60_000);
  });

  it("raises the rev on every save, and a state saved by another process wins over a stale one (review N2)", async () => {
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(gib) as never,
        notifyOwner: async () => true,
        measureDiskUsage: noUsage,
      });
    const rev = () => (JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as { rev: number }).rev;
    await tick(start, 14);
    expect(rev()).toBe(1);
    // A silent sweep that only moves the minimum is a save too.
    await tick(start + 60_000, 13);
    expect(rev()).toBe(2);
    await tick(start + 120_000, 12);
    expect(rev()).toBe(3);
  });

  it("a clock that jumped far ahead once does not silence the disk afterwards (review N1, round 5)", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const day = 86_400_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(start, 14);
    // One sample with a clock 30 days ahead: it speaks (its own warn is 30 days old for the state).
    await tick(start + 30 * day, 14);
    expect(sent).toHaveLength(2);
    // The clock is right again: the stamp from the future is a clock error, so a band nobody told speaks.
    await tick(start + 3_600_000, 3);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toContain("Disco CRÍTICO");
    // Full recovery, and a new episode days later still reaches the owner.
    await tick(start + 2 * 3_600_000, 60);
    await tick(start + 5 * day, 14);
    await tick(start + 5 * day + 3_600_000, 2);
    expect(sent).toHaveLength(5);
  });

  it("a clock 30 days ahead for one sample does not hold the reminders back after it is fixed (review B5)", async () => {
    const sent: number[] = [];
    const day = 86_400_000;
    const min = 60_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(3) as never,
        notifyOwner: async () => {
          sent.push(at);
          return true;
        },
        measureDiskUsage: noUsage,
      });
    const marker = () =>
      JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as { notified: { critical?: number } };
    await tick(start);
    // One sample with the clock 30 days ahead: by that clock the reminder is due.
    await tick(start + 30 * day);
    expect(sent).toHaveLength(2);
    // The clock is right again, one new process later: the stamp from the future says nothing about
    // when the owner was told, so the band speaks once more and is stamped with the real time.
    resetDiskOwnerAlertProcessState();
    await tick(start + 2 * min);
    expect(sent).toHaveLength(3);
    expect(marker().notified.critical).toBe(start + 2 * min);
    // 24 h after the correction the reminders resume (not on day 31), and then every 24 h.
    resetDiskOwnerAlertProcessState();
    await tick(start + day + 2 * min);
    expect(sent).toHaveLength(4);
    await tick(start + 2 * day + 2 * min);
    expect(sent).toHaveLength(5);
  });

  it("a restart at the due time with the correction never saved still delivers the reminder (review B6)", async () => {
    const sent: number[] = [];
    const day = 86_400_000;
    const min = 60_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(3) as never,
        notifyOwner: async () => {
          sent.push(at - start);
          return true;
        },
        measureDiskUsage: noUsage,
      });
    await tick(start);
    // Two sweeps with the clock 30 days ahead: the second one saves the stamp from the future.
    await tick(start + 30 * day);
    await tick(start + 30 * day + 10 * min);
    sent.length = 0;
    // The clock is right again but the database refuses the marker for a whole day, sweep after sweep.
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation(() => {
      throw new Error("SQLITE_CONSTRAINT_TRIGGER: refused");
    });
    try {
      for (let at = start + 20 * min; at < start + day + 20 * min; at += 10 * min) await tick(at);
      // One delivery for the stamp from the future (a band nobody really told), then silence for 24 h.
      expect(sent).toEqual([20 * min]);
    } finally {
      spy.mockRestore();
    }
    // The daemon restarts exactly when the reminder is due, and the database accepts writes again: the
    // memory of the failed saves is gone and the database still holds the stamp from the future.
    resetDiskOwnerAlertProcessState();
    await tick(start + day + 20 * min);
    expect(sent).toEqual([20 * min, day + 20 * min]);
    // And the next one is due 24 h after that, restart or not.
    resetDiskOwnerAlertProcessState();
    await tick(start + 2 * day + 10 * min);
    expect(sent).toHaveLength(2);
    await tick(start + 2 * day + 20 * min);
    expect(sent).toHaveLength(3);
  });

  it("the correction is saved, lost with the process and saved again: never later than 24 h from a delivery (review B6)", async () => {
    const sent: number[] = [];
    const day = 86_400_000;
    const min = 60_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(3) as never,
        notifyOwner: async () => {
          sent.push(at - start);
          return true;
        },
        measureDiskUsage: noUsage,
      });
    await tick(start);
    await tick(start + 30 * day);
    await tick(start + 30 * day + 10 * min);
    sent.length = 0;
    // Restart before the clock is fixed: the sample is still ahead, nothing is due.
    resetDiskOwnerAlertProcessState();
    await tick(start + 30 * day + 20 * min);
    expect(sent).toEqual([]);
    // Restart after the fix, writes working: delivered once, then every 24 h of the real clock.
    resetDiskOwnerAlertProcessState();
    await tick(start + 20 * min);
    resetDiskOwnerAlertProcessState();
    await tick(start + day + 10 * min);
    expect(sent).toEqual([20 * min]);
    await tick(start + day + 20 * min);
    expect(sent).toEqual([20 * min, day + 20 * min]);
  });

  it("a clock ahead for two sweeps with the disk standing still: the drop is saved and the reminders resume (review B1, round 6)", async () => {
    const sent: number[] = [];
    const day = 86_400_000;
    const min = 60_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(3) as never,
        notifyOwner: async () => {
          sent.push(at);
          return true;
        },
        measureDiskUsage: noUsage,
      });
    const marker = () =>
      JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as { notified: { critical?: number } };
    await tick(start);
    // Two sweeps with the clock 30 days ahead: the second one saves the minimum with the future stamp.
    await tick(start + 30 * day);
    await tick(start + 30 * day + 10 * min);
    expect(sent).toHaveLength(2);
    // The clock is right again and the disk does not move: no new minimum to save, only the drop.
    for (let at = start + 20 * min; at <= start + 3 * day; at += 10 * min) await tick(at);
    expect(sent.slice(2).map((at) => at - start)).toEqual([20 * min, day + 20 * min, 2 * day + 20 * min]);
    expect(marker().notified.critical).toBeLessThanOrEqual(start + 3 * day);
  });

  it("a pending state saved again in a sweep, then a final save that fails, gives one reminder (review N1, round 6)", async () => {
    const sent: number[] = [];
    const day = 86_400_000;
    const min = 60_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number, gib: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(gib) as never,
        notifyOwner: async () => {
          sent.push(at);
          return true;
        },
        measureDiskUsage: noUsage,
      });
    await tick(start, 14);
    const real = routerDb.dbSetSetting;
    let failAll = true;
    let writes = 0;
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation((key: string, value: string) => {
      writes += 1;
      if (failAll || writes > 1) throw new Error("SQLITE_FULL: database or disk is full");
      real(key, value);
    });
    try {
      // The tracking write fails: a pending state. A day later the retry works, the reminder goes out
      // and the final write fails: the pending state must be built on the rev the retry saved.
      await tick(start + 10 * min, 14);
      failAll = false;
      writes = 0;
      await tick(start + day + 10 * min, 14);
    } finally {
      spy.mockRestore();
    }
    await tick(start + day + 20 * min, 14);
    await tick(start + day + 30 * min, 14);
    expect(sent).toHaveLength(2);
  });

  it("the drop of a stamp from the future is saved even when the disk is back above the warn line (review B1/B7, round 7)", async () => {
    const sent: number[] = [];
    const hour = 3_600_000;
    const day = 86_400_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const ahead = 30 * day;
    const tick = (at: number, gib: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(gib) as never,
        notifyOwner: async () => {
          sent.push(at);
          return true;
        },
        measureDiskUsage: noUsage,
      });
    const marker = () =>
      JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as {
        notified: { critical?: number };
        below?: boolean;
      };
    // Critical told by a clock 30 days ahead, and the disk recovers with the clock still ahead.
    await tick(start + ahead, 3);
    await tick(start + ahead + hour, 60);
    expect(marker().below).toBe(false);
    // The clock is fixed and the disk stays fine: nothing else writes, but the stamp from the future goes.
    await tick(start + 2 * hour, 60);
    expect(marker().notified.critical).toBeUndefined();
    // Exactly at the recovery edge (20 GiB) the same holds: the episode stays open and the stamp still goes.
    await tick(start + ahead - hour, 3);
    await tick(start + ahead - hour + 10 * 60_000, 20);
    expect(marker().notified.critical).toBe(start + ahead - hour);
    // The real clock gets close to the old stamp: a critical fall is told at once, not 24 h after a date
    // nobody was told on.
    sent.length = 0;
    await tick(start + ahead - 30 * 60_000, 60);
    await tick(start + ahead - 20 * 60_000, 3);
    expect(sent).toEqual([]);
    await tick(start + ahead - hour + 24 * hour, 3);
    expect(sent).toEqual([start + ahead - hour + 24 * hour]);
  });

  it("a stamp 25 h ahead that is only 40 minutes ahead at the restart is dropped too (review B6, 25 h variant)", async () => {
    const sent: number[] = [];
    const hour = 3_600_000;
    const min = 60_000;
    const start = Date.UTC(2026, 11, 5, 23, 30, 0);
    const tick = (at: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(3) as never,
        notifyOwner: async () => {
          sent.push(at);
          return true;
        },
        measureDiskUsage: noUsage,
      });
    await tick(start);
    // The clock jumps 25 h ahead for two sweeps: the stamp of the second one reaches the database.
    await tick(start + 25 * hour);
    await tick(start + 25 * hour + 10 * min);
    sent.length = 0;
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation(() => {
      throw new Error("SQLITE_CONSTRAINT_TRIGGER: refused");
    });
    const fixed = start + 20 * min;
    try {
      for (let at = fixed; at < fixed + 24 * hour; at += 10 * min) await tick(at);
      expect(sent).toEqual([fixed]);
    } finally {
      spy.mockRestore();
    }
    // The restart lands at the due time, when the stamp from the jump is only 40 minutes ahead.
    resetDiskOwnerAlertProcessState();
    await tick(fixed + 24 * hour);
    expect(sent).toEqual([fixed, fixed + 24 * hour]);
  });

  // The ceiling of a stamp from a clock that was ahead, with a save refused until a restart at the due time:
  // the stamp is S = (the correction) + (the jump) - 20 min, and the restart (24 h after the correction) keeps
  // it only if it is at most 10 min ahead. So the next reminder is at S + 24 h: at most 24 h + 24 h + 10 min.
  // A bigger jump is dropped at the restart and delivered then. Returns the delivery times since the correction.
  async function ceilingDeliveries(aheadMin: number): Promise<number[]> {
    const sent: number[] = [];
    const hour = 3_600_000;
    const min = 60_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const tick = (at: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(3) as never,
        notifyOwner: async () => {
          sent.push(at);
          return true;
        },
        measureDiskUsage: noUsage,
      });
    const ahead = aheadMin * min;
    await tick(start);
    await tick(start + ahead);
    await tick(start + ahead + 10 * min);
    sent.length = 0;
    const fixed = start + 20 * min;
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation(() => {
      throw new Error("SQLITE_FULL: database or disk is full");
    });
    try {
      for (let at = fixed; at < fixed + 24 * hour; at += 10 * min) await tick(at);
    } finally {
      spy.mockRestore();
    }
    resetDiskOwnerAlertProcessState();
    for (let at = fixed + 24 * hour; at <= fixed + 50 * hour; at += 10 * min) await tick(at);
    return sent.map((at) => (at - fixed) / min);
  }

  it("known ceiling: a refused save until a restart and a clock that was 24 h 15 min ahead hold the reminder to 48 h (review B1, round 8)", async () => {
    expect(await ceilingDeliveries(24 * 60 + 15)).toEqual([0, 48 * 60]);
  });

  it("the ceiling is 48 h 10 min, at a jump of 24 h 30 min, and a bigger jump is dropped at the restart (review B8, round 10)", async () => {
    // 24 h 30 min: the stamp is exactly 10 min ahead at the restart, so it is kept: 2890 min between deliveries.
    expect(await ceilingDeliveries(24 * 60 + 30)).toEqual([0, 48 * 60 + 10]);
  });

  it("a jump of 24 h 35 min (above 24 h 30 min) is dropped at the restart and delivered then, never past the ceiling (review B8, round 10)", async () => {
    // Delivered at the restart (24 h after the correction), then every 24 h.
    expect(await ceilingDeliveries(24 * 60 + 35)).toEqual([0, 24 * 60, 48 * 60]);
  });

  it("known ceiling: a clock that steps back 20 min with one refused save and a restart hold the reminder to 24 h 20 min (review B6, round 9)", async () => {
    const sent: number[] = [];
    const hour = 3_600_000;
    const min = 60_000;
    const fixed = Date.UTC(2026, 11, 5, 23, 40, 0);
    const tick = (at: number) =>
      tickSignals({
        execute: true,
        now: at,
        probe: diskProbe(3) as never,
        notifyOwner: async () => {
          sent.push(at - fixed);
          return true;
        },
        measureDiskUsage: noUsage,
      });
    // The critical goes out with the clock 20 min ahead, and it is saved.
    await tick(fixed + 20 * min);
    // The clock steps back to the right time: the stamp is 20 min ahead, so it is dropped and the band
    // speaks again, but the database refuses that one save.
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation(() => {
      throw new Error("SQLITE_FULL: database or disk is full");
    });
    try {
      await tick(fixed);
    } finally {
      spy.mockRestore();
    }
    // A restart with the database working again: the stamp is exactly 10 min ahead, inside the tolerance,
    // so it reads as "told then" and the next reminder is 24 h after it. Documented ceiling: 24 h 20 min
    // from the delivery of the corrected clock.
    resetDiskOwnerAlertProcessState();
    for (let at = fixed + 10 * min; at <= fixed + 26 * hour; at += 10 * min) await tick(at);
    expect(sent).toEqual([20 * min, 0, 24 * hour + 20 * min]);
  });

  it("at exactly 20 GiB the drop of a stamp from the future is saved and the episode stays open (review B7, round 9)", async () => {
    const day = 86_400_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    dbSetSetting(
      DISK_OWNER_ALERT_SETTING,
      JSON.stringify({
        notified: { critical: start + 30 * day },
        seenAt: start + 30 * day,
        rev: 1,
        below: true,
        minFreeBytes: 3 * GIB,
      }),
    );
    await runDiskOwnerAlert({
      execute: true,
      now: start,
      probe: (() => ({
        fields: { path: "/s", free_pct: 4, free_bytes: 20 * GIB, total_bytes: 460 * GIB },
        checkedAt: start,
      })) as never,
      measureUsage: noUsage,
      notifyOwner: async () => true,
    });
    const saved = JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as {
      notified: { critical?: number };
      below?: boolean;
      rev: number;
    };
    expect(saved.notified.critical).toBeUndefined();
    expect(saved.below).toBe(true);
    expect(saved.rev).toBe(2);
  });

  it("a dry run never saves the drop of a stamp from the future (review N1, round 8)", async () => {
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    const marker = JSON.stringify({
      notified: { critical: start + 30 * 86_400_000 },
      seenAt: start + 30 * 86_400_000,
      rev: 1,
      below: true,
    });
    dbSetSetting(DISK_OWNER_ALERT_SETTING, marker);
    await runDiskOwnerAlert({
      now: start,
      probe: diskProbe(3) as never,
      measureUsage: noUsage,
      notifyOwner: async () => true,
    });
    expect(dbGetSetting(DISK_OWNER_ALERT_SETTING)).toBe(marker);
  });

  it("a seenAt from the future alone is dropped and saved (review N2, round 8)", async () => {
    const hour = 3_600_000;
    const start = Date.UTC(2026, 11, 5, 9, 0, 0);
    dbSetSetting(
      DISK_OWNER_ALERT_SETTING,
      JSON.stringify({
        notified: { critical: start },
        seenAt: start + 30 * 86_400_000,
        rev: 1,
        below: true,
        minFreeBytes: 3 * GIB,
      }),
    );
    await runDiskOwnerAlert({
      execute: true,
      now: start + hour,
      probe: diskProbe(3) as never,
      measureUsage: noUsage,
      notifyOwner: async () => true,
    });
    const saved = JSON.parse(dbGetSetting(DISK_OWNER_ALERT_SETTING) ?? "null") as { seenAt: number; rev: number };
    expect(saved.seenAt).toBe(start + hour);
    expect(saved.rev).toBe(2);
  });

  it("still warns the owner when the marker cannot be written", async () => {
    const sent: string[] = [];
    const at = Date.UTC(2026, 11, 5, 8, 0, 0);
    dbSetSetting(
      DISK_OWNER_ALERT_SETTING,
      JSON.stringify({ band: "warn", day: "2026-12-05", at, below: true, dips: 0, minFreeBytes: 14 * GIB }),
    );
    const spy = spyOn(routerDb, "dbSetSetting").mockImplementation(() => {
      throw new Error("SQLITE_FULL: database or disk is full");
    });
    try {
      const result = await runDiskOwnerAlert({
        execute: true,
        now: at + 60_000,
        probe: diskProbe(3) as never,
        measureUsage: noUsage,
        notifyOwner: async (text: string) => {
          sent.push(text);
          return true;
        },
      });
      expect(sent).toHaveLength(1);
      expect(result.band).toBe("critical");
    } finally {
      spy.mockRestore();
    }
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

  it("decides by band and elapsed time, never by calendar day", () => {
    const h = 3_600_000;
    const at = Date.UTC(2026, 11, 2, 9, 0, 0);
    const warn = { notified: { warn: at } };
    const critical = { notified: { warn: at, critical: at + h } };
    // A band that spoke is quiet for 24 h; a worse band nobody told speaks at once.
    expect(shouldNotifyDiskBand("warn", warn, at + 23 * h)).toBe(false);
    expect(shouldNotifyDiskBand("warn", warn, at + 24 * h)).toBe(true);
    expect(shouldNotifyDiskBand("critical", warn, at + 60_000)).toBe(true);
    // 23:50 -> 00:10 is not a daily reminder: no midnight in the rule.
    const late = { notified: { warn: Date.UTC(2026, 11, 2, 23, 50, 0) } };
    expect(shouldNotifyDiskBand("warn", late, Date.UTC(2026, 11, 3, 0, 10, 0))).toBe(false);
    expect(shouldNotifyDiskBand("warn", late, Date.UTC(2026, 11, 3, 23, 50, 0))).toBe(true);
    // A critical notice also covers the warn band; a recovery in between buys nothing.
    expect(shouldNotifyDiskBand("warn", critical, at + 24 * h)).toBe(false);
    expect(shouldNotifyDiskBand("warn", { ...critical, below: false }, at + 24 * h)).toBe(false);
    expect(shouldNotifyDiskBand("critical", { ...critical, below: false }, at + 24 * h)).toBe(false);
    expect(shouldNotifyDiskBand("critical", critical, at + 25 * h)).toBe(true);
    expect(shouldNotifyDiskBand("ok", null, at)).toBe(false);
    expect(shouldNotifyDiskBand("warn", null, at)).toBe(true);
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
    const h = 3_600_000;
    const tick = (at: number, gib: number) =>
      tickSignals({ execute: true, now: at, probe: diskProbe(gib) as never, notifyOwner, measureDiskUsage: noUsage });
    await tick(FIXED_NOON, 3);
    dbSetSetting("signals.enabled", "true");
    await tick(FIXED_NOON + h, 25);
    dbSetSetting("signals.enabled", "false");
    // 25 h after the critical: the recovery seen with signals on was recorded, so the fall is counted as a dip.
    await tick(FIXED_NOON + 25 * h, 3);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("caiu abaixo de 15 GiB uma vez");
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
