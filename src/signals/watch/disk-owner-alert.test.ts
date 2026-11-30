import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRouterDb, dbSetSetting } from "../../router/router-db.js";
import { tickSignals } from "../tick.js";
import { DISK_COOLDOWN_MS } from "./disk.js";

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
  it("tells the owner once per cooldown when the disk is almost full", async () => {
    const sent: string[] = [];
    const notifyOwner = async (text: string) => {
      sent.push(text);
      return true;
    };
    const now = Date.now();

    const first = await tickSignals({ execute: true, now, probe: diskProbe(3) as never, notifyOwner });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("3% livre");
    expect(first.watchers).toEqual([{ id: "signals.watch.disk.owner", raised: true, resolved: false }]);

    await tickSignals({ execute: true, now: now + 60_000, probe: diskProbe(2) as never, notifyOwner });
    expect(sent).toHaveLength(1);

    await tickSignals({ execute: true, now: now + DISK_COOLDOWN_MS + 1, probe: diskProbe(2) as never, notifyOwner });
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
