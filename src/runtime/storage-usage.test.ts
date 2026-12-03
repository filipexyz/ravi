import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
  countRetentionCandidates,
  discoverStateBackups,
  measureStorageAreas,
  parseDuOutput,
  storageAreas,
} from "./storage-usage.js";

describe("storage areas", () => {
  it("names live state as state, never as a cache", () => {
    const areas = storageAreas("/s", "/h", () => []);
    const kinds = Object.fromEntries(areas.map((area) => [area.id, area.kind]));
    expect(kinds.jetstream).toBe("state");
    expect(kinds["ravi.db"]).toBe("state");
    expect(kinds.backups).toBe("state");
    expect(kinds.updates).toBe("retention");
    expect(kinds.tasks).toBe("retention");
    expect(kinds["bun-cache"]).toBe("cache");
    expect(areas.filter((area) => area.kind === "cache").every((area) => !area.path.startsWith("/s/"))).toBe(true);
  });

  it("lists loose database backups as state kept until the owner sets a discard date", () => {
    const backups = discoverStateBackups("/s", () => [
      "ravi.db",
      "backup-pre-fence-adopt-20261117-155730.db",
      "backup-pre-fence-adopt-20261117-155730.db-wal",
      "chat.db",
    ]);
    expect(backups).toEqual([
      {
        id: "backup-pre-fence-adopt-20261117-155730.db",
        path: join("/s", "backup-pre-fence-adopt-20261117-155730.db"),
        kind: "state",
        note: "database backup; kept until the owner sets a discard date",
      },
    ]);
  });

  it("measures only existing areas, largest first, and keeps what a timed-out walk measured", async () => {
    const areas = storageAreas("/s", "/h", () => []);
    const measured = await measureStorageAreas(areas, {
      exists: (path) => path === "/s/updates" || path === "/s/jetstream" || path === "/s/tasks",
      du: async (paths) => {
        expect(paths).toEqual(["/s/jetstream", "/s/updates", "/s/tasks"]);
        // `/s/tasks` did not finish before the budget.
        return "553024\t/s/jetstream\n4820320\t/s/updates\n";
      },
    });
    expect(measured.map((area) => [area.id, area.bytes])).toEqual([
      ["updates", 4820320 * 1024],
      ["jetstream", 553024 * 1024],
    ]);
  });

  it("parses du output", () => {
    expect([...parseDuOutput("12\t/a b\n\n3\t/c\n").entries()]).toEqual([
      ["/a b", 12 * 1024],
      ["/c", 3 * 1024],
    ]);
  });
});

describe("retention candidates (dry run)", () => {
  it("stops at the entry budget and marks the count as a lower bound", () => {
    const now = Date.UTC(2026, 11, 2);
    const entries = Array.from({ length: 50 }, (_, index) => `t${index}`);
    const candidates = countRetentionCandidates("/s", now, {
      exists: (path) => path === "/s/tasks",
      list: () => entries,
      mtimeMs: () => now - 100 * 86_400_000,
      maxEntries: 10,
    });
    expect(candidates).toEqual([
      { area: "tasks", path: "/s/tasks", count: 10, olderThanDays: 30, oldest: "2026-08-24", partial: true },
    ]);
  });

  it("stops at the time budget and marks the count as a lower bound", () => {
    const now = Date.UTC(2026, 11, 2);
    let tick = 0;
    const candidates = countRetentionCandidates("/s", now, {
      exists: (path) => path === "/s/tasks",
      list: () => ["a", "b", "c", "d"],
      mtimeMs: () => now - 100 * 86_400_000,
      // Each read of the clock is 1 s later; the budget is 2.5 s.
      clock: () => (tick += 1000),
      budgetMs: 2500,
    });
    expect(candidates[0]?.partial).toBe(true);
    expect(candidates[0]?.count).toBeLessThan(4);
  });

  it("counts entries older than each rule without deleting anything", () => {
    const day = 86_400_000;
    const now = Date.UTC(2026, 11, 2);
    const ages: Record<string, number> = {
      "/s/tasks/old-1": 40,
      "/s/tasks/old-2": 31,
      "/s/tasks/new": 2,
      "/s/jobs/runs/run_a": 20,
      "/s/jobs/runs/run_b": 1,
    };
    const candidates = countRetentionCandidates("/s", now, {
      exists: (path) => path === "/s/tasks" || path === "/s/jobs/runs",
      list: (path) =>
        Object.keys(ages)
          .filter((entry) => entry.startsWith(`${path}/`))
          .map((entry) => entry.slice(path.length + 1)),
      mtimeMs: (path) => now - (ages[path] ?? 0) * day,
    });
    expect(candidates).toEqual([
      { area: "tasks", path: "/s/tasks", count: 2, olderThanDays: 30, oldest: "2026-10-23" },
      { area: "jobs", path: "/s/jobs/runs", count: 1, olderThanDays: 14, oldest: "2026-11-12" },
    ]);
  });
});
