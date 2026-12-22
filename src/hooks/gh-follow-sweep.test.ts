import { sleepSync, spawn } from "bun";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createGhCreationObserver } from "../runtime/gh-creation-result.js";
import { getDb } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import { dbCreateTrigger, dbListTriggers } from "../triggers/triggers-db.js";
import { createWatch, listWatchRecords } from "../watch/operations.js";
import { deleteWatch, getWatch, setWatchStateError, upsertWatch } from "../watch/watch-db.js";
import { LocalWatchRunner } from "../watch/local-runner.js";
import type { LocalWatchSnapshot } from "../watch/local-events.js";
import { inspectLocalWatchState, reconcileLocalWatchState } from "../watch/local-state.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  addPendingGhFollow,
  dropExpiredPendingGhFollows,
  PENDING_GH_FOLLOW_TTL_MS,
  type PendingGhFollow,
  readPendingGhFollows,
  consumePendingGhFollows,
} from "./gh-follow-pending.js";
import {
  GH_FOLLOW_DIRECT_LOOKUP_LIMIT,
  parseGhFollowTriggerName,
  resolveFollowedPrStates,
  resolvePendingPrNumber,
  runGhFollowMaintenance as runMaintenanceRaw,
  selectGhFollowFilterRepairs,
  selectGhFollowMessageRepairs,
  selectStaleGhFollowTriggers,
} from "./gh-follow-sweep.js";
import {
  retireGhFollowWatch,
  ensureFollowWatchProducer,
  ensureGhWatchFollow,
  observeGhBashCommand,
  ghFollowFilter,
  ghFollowMessage,
  supersededGhFollowMessages,
} from "./gh-watch.js";
import { evaluateFilter, validateFilter } from "../triggers/filter.js";
import type { Trigger } from "../triggers/index.js";

// Maintenance defaults can read the watch store even when trigger I/O is injected.
let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-gh-follow-sweep-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const LEGACY_UNQUOTED_FILTER = (repo: string, prNumber: number) =>
  `data.payload.repository == ${JSON.stringify(repo)} && (data.payload.number == ${prNumber} || data.payload.pull_request.number == ${prNumber})`;

/** What the release before the noise exclusion wrote: valid, but it hears every duplicate and PR Description run. */
const SUPERSEDED_FILTER = (repo: string, prNumber: number) =>
  `data.payload.repository == ${JSON.stringify(repo)} && (data.payload.number == ${JSON.stringify(String(prNumber))} || data.payload.pull_request.number == ${JSON.stringify(String(prNumber))})`;

/**
 * Em produção a manutenção garante watch por repo acompanhado. Nos testes esse
 * default criaria watch de verdade (banco/Console), então o wrapper injeta no-op e
 * cada teste que se importa com isso passa o próprio `ensureWatches`.
 */
const runMaintenance = (deps: Parameters<typeof runMaintenanceRaw>[0] = {}) =>
  runMaintenanceRaw({ ensureWatches: async () => undefined, ...deps });

function trigger(name: string, id = "t1"): Trigger {
  return { id, name, cooldownMs: 0, debounceMs: 0 } as Trigger;
}

function pending(overrides: Partial<PendingGhFollow> = {}): PendingGhFollow {
  return { repo: "o/r", cwd: "/repo", sessionName: "main", createdAt: 1000, ...overrides };
}

describe("gh follow pending queue", () => {
  it("keeps one pending per repo and cwd", () => {
    const first = addPendingGhFollow(pending({ createdAt: 1 }));
    expect(first).toHaveLength(1);
    const second = addPendingGhFollow(pending({ createdAt: 2 }));
    expect(second).toHaveLength(1);
    expect(second[0]!.createdAt).toBe(2);

    // Repo diferente é outra pendência.
    const third = addPendingGhFollow(pending({ repo: "o/other", createdAt: 3 }));
    expect(third).toHaveLength(2);
  });

  it("expires pendings that took too long to resolve", () => {
    const now = 1_000_000;
    const fresh = pending({ createdAt: now - 1_000 });
    const old = pending({ cwd: "/other", createdAt: now - PENDING_GH_FOLLOW_TTL_MS - 1 });

    expect(dropExpiredPendingGhFollows([fresh, old], now)).toEqual([fresh]);
  });

  it("writes and reads the queue from disk", () => {
    const stored = addPendingGhFollow(pending());
    expect(readPendingGhFollows()).toEqual(stored);
    expect(consumePendingGhFollows(stored)).toEqual({ remaining: [], consumed: stored });
    expect(readPendingGhFollows()).toEqual([]);
  });
});

describe("pending queue availability", () => {
  const now = 2_000_000;
  const expired = pending({ repo: "o/orphan", createdAt: now - PENDING_GH_FOLLOW_TTL_MS });
  const fresh = pending({
    repo: "o/new",
    createdAt: now,
    agentId: "main",
    sessionKey: "main",
    head: { owner: "o", branch: "topic" },
  });
  const missingDate = { repo: "o/orphan", cwd: "/bad" };
  const mixed = JSON.stringify([fresh, missingDate, expired], null, 3) + "\n\n";
  const tick = {
    now: () => now,
    listPrStates: () =>
      new Map([
        [1, "OPEN"],
        [2, "CLOSED"],
        [42, "OPEN"],
      ]),
    emitTriggersRefresh: async () => {},
  };
  function put(raw: string) {
    const file = join(stateDir!, "gh-follow/pending.json");
    mkdirSync(join(stateDir!, "gh-follow"), { recursive: true });
    writeFileSync(file, raw);
    return file;
  }
  const stale = async (resourceRef: string) =>
    (
      await createWatch({
        provider: "github",
        resourceRef,
        placement: "local",
        eventTypes: ["pull_request.opened"],
        filters: { managedBy: "gh-follow" },
      })
    ).watch;
  const active = (resourceRef: string) => listWatchRecords({ resourceRef, status: "active", limit: -1 }).items;
  function seedTriggers() {
    for (const n of [1, 2])
      dbCreateTrigger({
        name: "gh-follow:o/live#" + n,
        topic: "ravi.watch.github.*",
        message: "test",
        cooldownMs: 1000,
        filter: SUPERSEDED_FILTER("o/live", n),
      });
  }

  for (const [cause, raw] of Object.entries({
    truncated: "[",
    object: "{}",
    missingDate: JSON.stringify([missingDate]),
    mixed,
  })) {
    it("preserves the queue and both generations while repairing known follows, then recovers: " + cause, async () => {
      const orphan = await stale("o/orphan");
      const catalog = await stale("o/live");
      seedTriggers();
      const file = put(raw);
      let lookups = 0;
      const result = await runMaintenanceRaw({
        ...tick,
        resolvePrNumber: () => {
          lookups++;
          return null;
        },
      });
      expect(readFileSync(file, "utf8")).toBe(raw);
      expect(lookups).toBe(0);
      expect(result).toMatchObject({
        errors: 1,
        pendingResolved: 0,
        pendingDropped: 0,
        triggersRemoved: 1,
        triggersRepaired: 1,
        watchesEnsured: 1,
        watchesRemoved: 0,
      });
      expect(dbListTriggers()).toMatchObject([
        { name: "gh-follow:o/live#1", filter: ghFollowFilter("o/live", 1), cooldownMs: 0 },
      ]);
      expect(getWatch(orphan.id)).toEqual(orphan);
      expect(getWatch(catalog.id)).toEqual(catalog);
      const replacement = active("o/live").find((w) => w.id !== catalog.id)!;
      expect(replacement.status).toBe("active");
      expect(() => addPendingGhFollow(fresh)).toThrow();
      expect(() => consumePendingGhFollows([expired])).toThrow();
      expect(readFileSync(file, "utf8")).toBe(raw);
      put(JSON.stringify([expired, fresh]));
      const recovered = await runMaintenanceRaw({ ...tick, resolvePrNumber: () => null });
      expect(recovered).toMatchObject({
        errors: 0,
        pendingDropped: 1,
        triggersRepaired: 0,
        watchesEnsured: 2,
        watchesRemoved: 1,
      });
      expect(readPendingGhFollows()).toEqual([fresh]);
      expect(getWatch(orphan.id)).toBeNull();
      expect(getWatch(catalog.id)).toBeNull();
      expect(active("o/live")).toEqual([replacement]);
    });
  }

  it("rejects malformed rows anywhere before replacing a valid legacy or versioned entry", () => {
    const [versioned] = addPendingGhFollow(fresh);
    for (const invalid of [
      null,
      42,
      [],
      {},
      missingDate,
      { ...fresh, repo: "bad" },
      { ...fresh, cwd: undefined },
      { ...fresh, cwd: 5 },
      { ...fresh, createdAt: null },
      { ...fresh, createdAt: "1" },
      { ...fresh, createdAt: -1 },
      { ...fresh, revision: 42 },
      { ...fresh, head: { owner: "o" } },
      { ...fresh, target: { kind: "create", commandHash: "f".repeat(64), toolUseId: " " } },
      { ...fresh, target: { kind: "create", commandHash: "short" } },
      { ...fresh, target: { kind: "create", commandHash: "f".repeat(64), number: -1 } },
      { ...fresh, source: { chatId: "C" } },
      versioned,
    ]) {
      const raw = JSON.stringify([expired, invalid, versioned]);
      const file = put(raw);
      expect(() => readPendingGhFollows()).toThrow();
      expect(() => addPendingGhFollow(fresh)).toThrow();
      expect(() => consumePendingGhFollows([expired])).toThrow();
      expect(readFileSync(file, "utf8")).toBe(raw);
    }
    const legacy = { ...fresh, cwd: null, extra: "preserved" };
    put(JSON.stringify([legacy]));
    expect(addPendingGhFollow(expired)[0]).toEqual(legacy);
  });

  it("preserves invalid UTF-8 even inside an otherwise valid field", async () => {
    const file = put("[]");
    const bytes = Buffer.from(JSON.stringify([fresh]));
    bytes[bytes.indexOf("/repo") + 1] = 0xff;
    writeFileSync(file, bytes);
    const result = await runMaintenanceRaw({ ...tick, resolvePrNumber: () => null });
    expect(result.errors).toBe(1);
    expect(() => addPendingGhFollow(fresh)).toThrow();
    expect(readFileSync(file)).toEqual(bytes);
  });

  it("repairs a missing producer after a read error and waits a tick to retire even if the file returns", async () => {
    const orphan = await stale("o/orphan");
    seedTriggers();
    const result = await runMaintenanceRaw({
      ...tick,
      readPending: () => {
        throw Object.assign(new Error("fixture read denied"), { code: "EACCES" });
      },
      listPrStates: () => {
        put("[]");
        return tick.listPrStates();
      },
    });
    expect(result).toMatchObject({
      errors: 1,
      watchesEnsured: 1,
      triggersRemoved: 1,
      triggersRepaired: 1,
      watchesRemoved: 0,
    });
    expect(active("o/live")).toHaveLength(1);
    expect(getWatch(orphan.id)).toEqual(orphan);
    expect(await runMaintenanceRaw(tick)).toMatchObject({ errors: 0, watchesRemoved: 1 });
    expect(getWatch(orphan.id)).toBeNull();
  });

  it("rejects a malformed incoming replacement without changing the saved revision", () => {
    addPendingGhFollow(fresh);
    const file = join(stateDir!, "gh-follow/pending.json");
    const before = readFileSync(file);
    expect(() => addPendingGhFollow({ ...fresh, createdAt: Number.NaN })).toThrow();
    expect(readFileSync(file)).toEqual(before);
  });

  it("repairs a pending-only producer when consumption fails only on write", async () => {
    const orphan = await stale("o/orphan");
    const original = JSON.stringify([expired, fresh], null, 3) + "\n";
    const file = put(original);
    expect(active("o/new")).toHaveLength(0);
    const result = await runMaintenanceRaw({
      ...tick,
      resolvePrNumber: () => null,
      writePending: () => {
        throw new Error("fixture write failed");
      },
    });
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(result).toMatchObject({ errors: 1, pendingResolved: 0, pendingDropped: 0, watchesRemoved: 0 });
    expect(getWatch(orphan.id)).toEqual(orphan);
    expect(dbListTriggers()).toHaveLength(0);
    expect(active("o/new")).toHaveLength(1);
    expect(result.watchesEnsured).toBe(1);
    const recovered = await runMaintenanceRaw({ ...tick, resolvePrNumber: () => null });
    expect(recovered).toMatchObject({ errors: 0, pendingDropped: 1, watchesRemoved: 1 });
    expect(readPendingGhFollows()).toEqual([fresh]);
    expect(active("o/new")).toHaveLength(1);
    expect(getWatch(orphan.id)).toBeNull();
  });

  for (const fault of ["write", "reread"]) {
    it("uses only a verified locked snapshot for pending repairs on failed " + fault, async () => {
      const file = put(JSON.stringify([expired, fresh]));
      const updated = JSON.stringify([expired, { ...fresh, repo: "o/other" }]);
      const result = await runMaintenanceRaw({
        ...tick,
        resolvePrNumber: () => {
          put(updated);
          return null;
        },
        readPending: () => {
          if (fault === "reread" && getDb().inTransaction) throw new Error("fixture reread failed");
          return readPendingGhFollows();
        },
        writePending: () => {
          throw new Error("fixture write failed");
        },
      });
      expect(result).toMatchObject({ errors: 1, pendingDropped: 0, watchesRemoved: 0 });
      expect(readFileSync(file, "utf8")).toBe(updated);
      expect(active("o/orphan")).toHaveLength(0);
      expect(active("o/new")).toHaveLength(0);
      expect(active("o/other")).toHaveLength(fault === "write" ? 1 : 0);
    });
  }

  for (const fault of ["reread", "write"]) {
    it("keeps a completed registration and defers all retirement on failed consume " + fault, async () => {
      getOrCreateSession("main", "main", stateDir!, { name: "main" });
      const orphan = await stale("o/orphan");
      const catalog = await stale("o/live");
      const registering = await stale("o/new");
      seedTriggers();
      const original = JSON.stringify([expired, fresh]);
      const file = put(original);
      const attempt = {
        ...tick,
        resolvePrNumber: () => 42,
        ensureFollow: async (
          input: Parameters<typeof ensureGhWatchFollow>[0],
          deps?: Parameters<typeof ensureGhWatchFollow>[1],
        ) => {
          const registered = await ensureGhWatchFollow(input, {
            ...deps,
            emitTriggersRefresh: tick.emitTriggersRefresh,
          });
          if (fault === "reread") put(mixed);
          return registered;
        },
      };
      const result = await runMaintenanceRaw({
        ...attempt,
        writePending:
          fault === "write"
            ? () => {
                throw new Error("fixture write failed");
              }
            : undefined,
      });
      expect(result).toMatchObject({
        errors: 1,
        pendingResolved: 1,
        pendingDropped: 0,
        triggersRemoved: 1,
        triggersRepaired: 1,
        watchesEnsured: 2,
        watchesRemoved: 0,
      });
      expect(readFileSync(file, "utf8")).toBe(fault === "write" ? original : mixed);
      const saved = dbListTriggers().find((t) => t.name === "gh-follow:o/new#42")!;
      expect(saved.replySession).toBe("main");
      for (const selected of [orphan, catalog, registering]) expect(getWatch(selected.id)).toEqual(selected);
      expect(active("o/new")).toHaveLength(2);
      expect(active("o/live")).toHaveLength(2);
      put(original);
      const recovered = await runMaintenanceRaw({ ...tick, resolvePrNumber: () => 42 });
      expect(recovered).toMatchObject({ errors: 0, pendingResolved: 1, pendingDropped: 1, watchesRemoved: 1 });
      expect(readPendingGhFollows()).toEqual([]);
      expect(
        dbListTriggers()
          .filter((t) => t.name === saved.name)
          .map((t) => t.id),
      ).toEqual([saved.id]);
      for (const selected of [orphan, catalog, registering]) expect(getWatch(selected.id)).toBeNull();
    });
  }

  for (const path of ["catalog", "orphan"]) {
    it("latches the last locked " + path + " read failure through the tick", async () => {
      const first = await stale("o/first");
      const second = await stale("o/second");
      if (path === "catalog") seedTriggers();
      const old = path === "catalog" ? await stale("o/live") : undefined;
      const file = put("[]");
      const locked: boolean[] = [];
      let reads = 0;
      const result = await runMaintenanceRaw({
        ...tick,
        readPending: () => {
          locked.push(getDb().inTransaction);
          if (++reads === 2) put(mixed);
          try {
            return readPendingGhFollows();
          } finally {
            if (reads === 2) put("[]");
          }
        },
      });
      expect(result).toMatchObject({ errors: 1, watchesRemoved: 0 });
      expect(locked).toEqual([false, true]);
      expect(getWatch(first.id)).toEqual(first);
      expect(getWatch(second.id)).toEqual(second);
      if (old) expect(getWatch(old.id)).toEqual(old);
      expect(readFileSync(file, "utf8")).toBe("[]");
      expect((await runMaintenanceRaw(tick)).watchesRemoved).toBe(2);
      if (old) expect(getWatch(old.id)).toBeNull();
    });
  }

  it("blocks catalog retirement outside the sweep even if corruption starts during replacement", async () => {
    const old = await stale("o/live");
    const file = put("[]");
    const producer = await ensureFollowWatchProducer("o/live", {
      createWatch: async (input) => {
        const replacement = await createWatch(input);
        put(mixed);
        return replacement;
      },
    });
    expect(producer.ciWatchId).toBeTruthy();
    expect(getWatch(old.id)).toEqual(old);
    await observeGhBashCommand("gh pr create --repo o/live --head topic", { cwd: stateDir! }, { localOnly: true });
    expect(getWatch(old.id)).toEqual(old);
    expect(readFileSync(file, "utf8")).toBe(mixed);
    put("[]");
    expect((await ensureFollowWatchProducer("o/live")).ciWatchId).toBe(producer.ciWatchId);
    expect(getWatch(old.id)).toBeNull();
  });

  it("counts only expirations actually consumed under the lock", async () => {
    addPendingGhFollow(expired);
    let reads = 0;
    const result = await runMaintenance({
      ...tick,
      readPending: () => {
        if (++reads === 2) addPendingGhFollow({ ...expired, createdAt: now });
        return readPendingGhFollows();
      },
    });
    expect(result.pendingDropped).toBe(0);
    expect(readPendingGhFollows()).toMatchObject([{ ...expired, createdAt: now }]);
  });
});

describe("gh follow trigger names", () => {
  it("parses repo and PR number", () => {
    expect(parseGhFollowTriggerName("gh-follow:filipexyz/ravi#507")).toEqual({ repo: "filipexyz/ravi", prNumber: 507 });
    expect(parseGhFollowTriggerName("gh-follow:o/r#1")).toEqual({ repo: "o/r", prNumber: 1 });
  });

  it("ignores anything that is not ours", () => {
    expect(parseGhFollowTriggerName("bug-follow:x")).toBeNull();
    expect(parseGhFollowTriggerName("gh-follow:o/r")).toBeNull();
    expect(parseGhFollowTriggerName("gh-follow:or#abc")).toBeNull();
    expect(parseGhFollowTriggerName("")).toBeNull();
  });
});

describe("gh follow maintenance", () => {
  it("removes triggers whose PR is no longer open", () => {
    const states = new Map([
      [
        "o/r",
        new Map([
          [1, "OPEN"],
          [2, "MERGED"],
          [3, "CLOSED"],
        ]),
      ],
    ]);
    const stale = selectStaleGhFollowTriggers(
      [trigger("gh-follow:o/r#1", "a"), trigger("gh-follow:o/r#2", "b"), trigger("gh-follow:o/r#3", "c")],
      states,
    );

    expect(stale.map((item) => item.id)).toEqual(["b", "c"]);
  });

  it("keeps triggers it cannot verify", () => {
    // Repo não consultado e PR fora da janela: não removemos o que não verificamos.
    const states = new Map([["o/r", new Map([[1, "OPEN"]])]]);
    const stale = selectStaleGhFollowTriggers(
      [trigger("gh-follow:other/repo#9", "a"), trigger("gh-follow:o/r#7", "b"), trigger("gh-follow:o/r#1", "c")],
      states,
    );

    expect(stale).toEqual([]);
  });

  it("resolves a pending gh pr create and creates the follow", async () => {
    const created: string[] = [];
    const writes: PendingGhFollow[][] = [];

    const result = await runMaintenance({
      readPending: () => [pending()],
      writePending: (entries) => {
        writes.push(entries);
      },
      listTriggers: () => [],
      resolvePrNumber: () => 42,
      ensureFollow: async (input) => {
        created.push(`${input.repo}#${input.prNumber}`);
        return { repo: input.repo, watchId: "w1", watchReused: true, triggerId: "t9", triggerReused: false };
      },
      now: () => 1000,
    });

    expect(created).toEqual(["o/r#42"]);
    expect(result.pendingResolved).toBe(1);
    expect(writes).toEqual([[]]);
  });

  it("retains a resolved PR when follow ownership cannot be registered yet", async () => {
    const writes: PendingGhFollow[][] = [];
    const result = await runMaintenance({
      readPending: () => [pending()],
      writePending: (entries) => {
        writes.push(entries);
      },
      listTriggers: () => [],
      listWatches: () => [],
      resolvePrNumber: () => 7,
      ensureFollow: async () => {
        throw new Error("durable parent missing");
      },
      now: () => 1000,
    });
    expect(result.pendingResolved).toBe(0);
    expect(result.errors).toBe(1);
    expect(writes).toEqual([]);
  });

  it("keeps a pending that cannot be resolved yet", async () => {
    const writes: PendingGhFollow[][] = [];
    const result = await runMaintenance({
      readPending: () => [pending()],
      writePending: (entries) => {
        writes.push(entries);
      },
      listTriggers: () => [],
      resolvePrNumber: () => null,
      now: () => 1000,
    });

    // A PR pode não estar visível ainda: tentamos de novo no próximo tick, e
    // como nada mudou a fila nem é reescrita.
    expect(result.pendingResolved).toBe(0);
    expect(writes).toEqual([]);
  });

  it("drops expired pendings instead of retrying forever", async () => {
    const writes: PendingGhFollow[][] = [];
    const result = await runMaintenance({
      readPending: () => [pending({ createdAt: 0 })],
      writePending: (entries) => {
        writes.push(entries);
      },
      listTriggers: () => [],
      resolvePrNumber: () => 1,
      ensureFollow: async () => ({
        repo: "o/r",
        watchId: "w",
        watchReused: true,
        triggerId: "t",
        triggerReused: false,
      }),
      now: () => PENDING_GH_FOLLOW_TTL_MS + 1,
    });

    expect(result.pendingDropped).toBe(1);
    expect(writes).toEqual([[]]);
  });

  it("deletes the stale triggers it found and refreshes once", async () => {
    const deleted: string[] = [];
    let refreshes = 0;

    const result = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [trigger("gh-follow:o/r#1", "a"), trigger("gh-follow:o/r#2", "b")],
      deleteTrigger: (id) => {
        deleted.push(id);
        return true;
      },
      listPrStates: () =>
        new Map([
          [1, "OPEN"],
          [2, "MERGED"],
        ]),
      emitTriggersRefresh: async () => {
        refreshes += 1;
      },
    });

    expect(deleted).toEqual(["b"]);
    expect(result.triggersRemoved).toBe(1);
    expect(result.triggersKept).toBe(1);
    expect(refreshes).toBe(1);
  });

  it("selects follows whose filter does not compile or is a superseded canonical form", () => {
    expect(validateFilter(LEGACY_UNQUOTED_FILTER("o/r", 1)).ok).toBe(false);
    expect(validateFilter(SUPERSEDED_FILTER("o/r", 4)).ok).toBe(true);

    const repairs = selectGhFollowFilterRepairs([
      { ...trigger("gh-follow:o/r#1", "legacy"), filter: LEGACY_UNQUOTED_FILTER("o/r", 1) },
      { ...trigger("gh-follow:o/r#2", "canonical"), filter: ghFollowFilter("o/r", 2) },
      { ...trigger("gh-follow:o/r#3", "custom"), filter: `data.payload.repository == "o/r"` },
      { ...trigger("gh-follow:o/r#4", "superseded"), filter: SUPERSEDED_FILTER("o/r", 4) },
      // The previous canonical filter of another PR is somebody's own filter on this one.
      { ...trigger("gh-follow:o/r#5", "other-pr"), filter: SUPERSEDED_FILTER("o/r", 6) },
      { ...trigger("bug-follow:x", "not-ours"), filter: "data.bugId == broken" },
    ]);

    expect(repairs.map(({ trigger: item, filter }) => [item.id, filter])).toEqual([
      ["legacy", ghFollowFilter("o/r", 1)],
      ["superseded", ghFollowFilter("o/r", 4)],
    ]);
  });

  it("repairs invalid and superseded follow filters on live PRs and refreshes once", async () => {
    const updates: Array<[string, string]> = [];
    const deleted: string[] = [];
    let refreshes = 0;

    const result = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [
        { ...trigger("gh-follow:o/r#1", "open_legacy"), filter: LEGACY_UNQUOTED_FILTER("o/r", 1) },
        { ...trigger("gh-follow:o/r#2", "merged_legacy"), filter: LEGACY_UNQUOTED_FILTER("o/r", 2) },
        { ...trigger("gh-follow:o/r#3", "open_canonical"), filter: ghFollowFilter("o/r", 3) },
        { ...trigger("gh-follow:o/r#4", "open_superseded"), filter: SUPERSEDED_FILTER("o/r", 4) },
        { ...trigger("gh-follow:o/r#5", "merged_superseded"), filter: SUPERSEDED_FILTER("o/r", 5) },
        { ...trigger("gh-follow:o/r#6", "open_custom"), filter: `data.payload.repository == "o/r"` },
      ],
      deleteTrigger: (id) => {
        deleted.push(id);
        return true;
      },
      updateTrigger: (id, patch) => {
        updates.push([id, patch.filter!]);
      },
      listPrStates: () =>
        new Map([
          [1, "OPEN"],
          [2, "MERGED"],
          [3, "OPEN"],
          [4, "OPEN"],
          [5, "CLOSED"],
          [6, "OPEN"],
        ]),
      listWatches: () => [],
      emitTriggersRefresh: async () => {
        refreshes += 1;
      },
    });

    // PR morta é removida, não reparada; filtro canônico e filtro customizado não são reescritos.
    expect(deleted).toEqual(["merged_legacy", "merged_superseded"]);
    expect(updates).toEqual([
      ["open_legacy", ghFollowFilter("o/r", 1)],
      ["open_superseded", ghFollowFilter("o/r", 4)],
    ]);
    expect(result.triggersRepaired).toBe(2);
    expect(result.triggersRemoved).toBe(2);
    expect(refreshes).toBe(1);
  });

  it("moves a follow created before the noise exclusion onto the current filter once, then leaves it alone", async () => {
    // A stateful store: the second pass must see what the first one wrote.
    const store: Trigger[] = [
      { ...trigger("gh-follow:o/r#4", "old"), filter: SUPERSEDED_FILTER("o/r", 4) },
      {
        ...trigger("gh-follow:o/r#6", "hand_made"),
        filter: `data.payload.repository == "o/r" && data.eventType == "x"`,
      },
    ];
    let refreshes = 0;
    const deps = {
      readPending: () => [],
      listTriggers: () => store,
      updateTrigger: (id: string, patch: { filter?: string }) => {
        const row = store.find((item) => item.id === id)!;
        if (patch.filter) row.filter = patch.filter;
      },
      listPrStates: () =>
        new Map([
          [4, "OPEN"],
          [6, "OPEN"],
        ]),
      listWatches: () => [],
      emitTriggersRefresh: async () => {
        refreshes += 1;
      },
    };

    const first = await runMaintenance(deps);
    expect(first.triggersRepaired).toBe(1);
    expect(store.find((item) => item.id === "old")!.filter).toBe(ghFollowFilter("o/r", 4));
    expect(store.find((item) => item.id === "hand_made")!.filter).toBe(
      `data.payload.repository == "o/r" && data.eventType == "x"`,
    );
    expect(refreshes).toBe(1);

    const second = await runMaintenance(deps);
    expect(second.triggersRepaired).toBe(0);
    expect(refreshes).toBe(1);
  });

  it("moves a follow still carrying the message before conflict events onto the current one, and leaves a custom message alone", async () => {
    const previous = supersededGhFollowMessages("o/r", 4)[0]!;
    expect(previous).not.toContain("conflict");
    const store: Trigger[] = [
      { ...trigger("gh-follow:o/r#4", "old"), filter: ghFollowFilter("o/r", 4), message: previous },
      { ...trigger("gh-follow:o/r#6", "custom"), filter: ghFollowFilter("o/r", 6), message: "só me avisa" },
    ];
    let refreshes = 0;
    const deps = {
      readPending: () => [],
      listTriggers: () => store,
      updateTrigger: (id: string, patch: { message?: string }) => {
        const row = store.find((item) => item.id === id)!;
        if (patch.message) row.message = patch.message;
      },
      listPrStates: () =>
        new Map([
          [4, "OPEN"],
          [6, "OPEN"],
        ]),
      listWatches: () => [],
      emitTriggersRefresh: async () => {
        refreshes += 1;
      },
    };

    const first = await runMaintenance(deps);
    expect(first.triggersRepaired).toBe(1);
    expect(store.find((item) => item.id === "old")!.message).toBe(ghFollowMessage("o/r", 4));
    expect(store.find((item) => item.id === "old")!.message).toContain("pull_request.conflict");
    expect(store.find((item) => item.id === "custom")!.message).toBe("só me avisa");
    expect(refreshes).toBe(1);

    const second = await runMaintenance(deps);
    expect(second.triggersRepaired).toBe(0);
    expect(refreshes).toBe(1);
  });

  it("moves every known earlier canonical message, oldest included, onto the current one", () => {
    const generations = supersededGhFollowMessages("o/r", 4);
    expect(generations).toHaveLength(3);
    expect(new Set(generations).size).toBe(3);
    const repairs = selectGhFollowMessageRepairs(
      generations.map((message, index) => ({ ...trigger("gh-follow:o/r#4", `gen${index}`), message })),
    );
    expect(repairs.map((repair) => repair.trigger.id)).toEqual(["gen0", "gen1", "gen2"]);
    for (const repair of repairs) expect(repair.message).toBe(ghFollowMessage("o/r", 4));
    expect(generations).not.toContain(ghFollowMessage("o/r", 4));
  });

  it("does nothing when there is no follow to maintain", async () => {
    let stateCalls = 0;
    const result = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [trigger("bug-follow:x", "a")],
      listWatches: () => [],
      listPrStates: () => {
        stateCalls += 1;
        return new Map();
      },
    });

    expect(stateCalls).toBe(0);
    expect(result).toMatchObject({ pendingResolved: 0, triggersRemoved: 0, triggersKept: 0, watchesRemoved: 0 });
  });

  it("removes the managed local watch once no subscription needs it", async () => {
    const removed: string[] = [];
    const result = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [],
      listWatches: () =>
        [
          {
            id: "w_managed",
            createdAt: 1,
            placement: "local",
            status: "active",
            resourceRef: "o/r",
            filters: { managedBy: "gh-follow" },
          },
          {
            id: "paused",
            createdAt: 1,
            placement: "local",
            status: "active",
            lastErrorCode: "WATCH_STATE_UNBOUND",
            resourceRef: "o/r",
            filters: { managedBy: "gh-follow" },
          },
          { id: "w_user", placement: "local", status: "active", resourceRef: "o/other", filters: {} },
        ] as never,
      retireWatch: ({ id }) => {
        removed.push(id);
        return true;
      },
    });

    // Sem isto o poller rodaria duas chamadas `gh` por minuto para sempre.
    expect(removed).toEqual(["w_managed"]);
    expect(result.watchesRemoved).toBe(1);
  });

  it("keeps the managed watch while a subscription or a pending still needs it", async () => {
    const removed: string[] = [];
    const watches = [
      {
        id: "w_a",
        createdAt: 1,
        placement: "local",
        status: "active",
        resourceRef: "o/r",
        filters: { managedBy: "gh-follow" },
      },
      {
        id: "w_b",
        createdAt: 1,
        placement: "local",
        status: "active",
        resourceRef: "o/pending",
        filters: { managedBy: "gh-follow" },
      },
    ] as never;

    const withTrigger = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [trigger("gh-follow:o/r#1", "t1")],
      listWatches: () => watches,
      listPrStates: () => new Map([[1, "OPEN"]]),
      retireWatch: ({ id }) => {
        removed.push(id);
        return true;
      },
    });
    expect(withTrigger.watchesRemoved).toBe(1);
    expect(removed).toEqual(["w_b"]);

    removed.length = 0;
    // PR recém-criada: acompanhamento em formação, o watch ainda é necessário.
    const withPending = await runMaintenance({
      readPending: () => [pending({ repo: "o/pending" })],
      writePending: () => {},
      listTriggers: () => [],
      listWatches: () => watches,
      resolvePrNumber: () => null,
      // A pendência precisa estar fresca: vencida, ela é descartada e deixa de
      // justificar o watch.
      now: () => 2_000,
      retireWatch: ({ id }) => {
        removed.push(id);
        return true;
      },
    });
    expect(withPending.watchesRemoved).toBe(1);
    expect(removed).toEqual(["w_a"]);
  });

  it("never removes a watch it did not create", async () => {
    let removed = 0;
    const result = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [],
      listWatches: () =>
        [
          {
            id: "w_console",
            placement: "console",
            status: "active",
            resourceRef: "o/r",
            filters: { managedBy: "gh-follow" },
          },
          { id: "w_user_local", placement: "local", status: "active", resourceRef: "o/r", filters: {} },
          {
            id: "w_disabled",
            placement: "local",
            status: "disabled",
            resourceRef: "o/r",
            filters: { managedBy: "gh-follow" },
          },
        ] as never,
      retireWatch: () => {
        removed += 1;
        return true;
      },
    });

    expect(removed).toBe(0);
    expect(result.watchesRemoved).toBe(0);
  });

  it("ensures a watch for every repo that still has a live follow", async () => {
    const ensured: string[] = [];
    const removed: string[] = [];
    const result = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [trigger("gh-follow:o/live#1", "live"), trigger("gh-follow:o/dead#2", "dead")],
      // `dead` fecha: sai do follow e não deve receber watch.
      listPrStates: (repo) => (repo === "o/dead" ? new Map([[2, "CLOSED"]]) : new Map()),
      listWatches: () =>
        [
          {
            id: "w_live",
            createdAt: 1,
            placement: "local",
            status: "active",
            resourceRef: "o/live",
            filters: { managedBy: "gh-follow" },
          },
          {
            id: "w_dead",
            createdAt: 1,
            placement: "local",
            status: "active",
            resourceRef: "o/dead",
            filters: { managedBy: "gh-follow" },
          },
        ] as never,
      ensureWatches: async (repo) => {
        ensured.push(repo);
      },
      deleteTrigger: () => true,
      emitTriggersRefresh: async () => undefined,
      retireWatch: ({ id }) => {
        removed.push(id);
        return true;
      },
    });

    // Só o repo que continua acompanhado: o sweep já removeu o trigger de `o/dead`.
    expect(ensured).toEqual(["o/live"]);
    expect(result.watchesEnsured).toBe(1);
    // O watch do repo morto continua sendo limpo como órfão.
    expect(removed).toEqual(["w_dead"]);
  });

  it("keeps the follow alive when ensuring its watch fails", async () => {
    const result = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [trigger("gh-follow:o/r#1", "t1")],
      listPrStates: () => new Map(),
      listWatches: () => [],
      ensureWatches: async () => {
        throw new Error("AUTH_REQUIRED");
      },
    });

    // Falha de watch não justifica derrubar trigger nem virar erro de manutenção.
    expect(result.triggersRemoved).toBe(0);
    expect(result.errors).toBe(1);
  });

  it("does not count a repair that produced no watch as ensured", async () => {
    const result = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [trigger("gh-follow:o/r#1", "t1")],
      listPrStates: () => new Map(),
      listWatches: () => [],
      // O reconciliador engole a falha de criação e devolve ciWatchId nulo; sem
      // isso o sweep diria que garantiu o watch e o repo seguiria mudo.
      ensureWatches: async () => ({ ciWatchId: null, ciWatchReused: false }),
    });

    expect(result.watchesEnsured).toBe(0);
    expect(result.errors).toBe(1);
  });
});

describe("followed PRs outside the recent listing", () => {
  // `gh pr list --limit 100` on 01/12 covered #1071..#1170 of filipexyz/ravi: the follow of #995 (merged at
  // 12:52Z) was never in it, so its state stayed unknown and the follow (and the thread's CI wait) lived on.
  const recent = () => new Map(Array.from({ length: 100 }, (_, i) => [1071 + i, "OPEN"] as [number, string]));

  it("reads each followed PR the listing missed, so a merged old PR is known", async () => {
    const read: number[] = [];
    const states = await resolveFollowedPrStates([995, 1136], recent, async (prNumber) => {
      read.push(prNumber);
      return prNumber === 995 ? "MERGED" : null;
    });
    expect(read).toEqual([995]);
    expect(states?.get(995)).toBe("MERGED");
    expect(states?.get(1136)).toBe("OPEN");
  });

  it("a PR that cannot be read stays unknown, and the lookups per tick are bounded", async () => {
    const read: number[] = [];
    const followed = Array.from({ length: GH_FOLLOW_DIRECT_LOOKUP_LIMIT + 5 }, (_, i) => i + 1);
    const states = await resolveFollowedPrStates(
      followed,
      () => new Map(),
      (prNumber) => {
        read.push(prNumber);
        return null;
      },
    );
    expect(read).toHaveLength(GH_FOLLOW_DIRECT_LOOKUP_LIMIT);
    expect(states?.size).toBe(0);
    expect(
      await resolveFollowedPrStates(
        [],
        () => null,
        () => null,
      ),
    ).toBeNull();
  });

  it("the offset rotates the lookups, so PRs behind the limit are read on a later tick", async () => {
    const followed = Array.from({ length: 10 }, (_, i) => 10 - i); // unsorted on purpose
    const ticks: number[][] = [];
    for (const offset of [0, 4, 8]) {
      const read: number[] = [];
      await resolveFollowedPrStates(
        followed,
        () => new Map(),
        (prNumber) => {
          read.push(prNumber);
          return null;
        },
        { limit: 4, offset },
      );
      ticks.push(read);
    }
    expect(ticks).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10, 1, 2],
    ]);
  });

  it("the sweep removes the follow of a merged PR outside the listing window", async () => {
    const deleted: string[] = [];
    const asked: Array<[string, number[]]> = [];
    const result = await runMaintenance({
      readPending: () => [],
      listTriggers: () => [
        trigger("gh-follow:filipexyz/ravi#995", "old"),
        trigger("gh-follow:filipexyz/ravi#1136", "new"),
      ],
      listPrStates: (repo, followed) => {
        asked.push([repo, followed]);
        return resolveFollowedPrStates(followed, recent, async (prNumber) => (prNumber === 995 ? "MERGED" : null));
      },
      listWatches: () => [],
      ensureWatches: async () => undefined,
      deleteTrigger: (id) => {
        deleted.push(id);
        return true;
      },
      emitTriggersRefresh: async () => undefined,
    });
    expect(asked).toEqual([["filipexyz/ravi", [995, 1136]]]);
    expect(deleted).toEqual(["old"]);
    expect(result.triggersRemoved).toBe(1);
  });
});

describe("automatic follow retirement", () => {
  const local = {
    provider: "github",
    resourceRef: "o/r",
    placement: "local" as const,
    eventTypes: ["pull_request.opened"],
    filters: { managedBy: "gh-follow" },
  };
  for (const path of ["orphan", "catalog"]) {
    for (const change of ["pause", "unbound", "revive", "edit", "unchanged"]) {
      it(`revalidates ${path} after selection and before removal (${change})`, async () => {
        const { watch } = await createWatch(local);
        const file = join(stateDir!, "watch-local", watch.id + ".json");
        const legacy = JSON.stringify({ version: 1, pullRequests: {}, workflowRuns: {} });
        const changeSelected = () => {
          if (change === "unbound") {
            mkdirSync(join(stateDir!, "watch-local"), { recursive: true });
            writeFileSync(file, legacy);
          }
          if (change === "pause") setWatchStateError(watch, "WATCH_STATE_UNBOUND");
          if (change === "revive") {
            deleteWatch(watch.id);
            upsertWatch({ ...local, id: watch.id, eventSubjects: watch.eventSubjects });
          }
          if (change === "edit")
            upsertWatch({ ...local, id: watch.id, eventSubjects: watch.eventSubjects, name: "new revision" });
        };
        if (path === "orphan") {
          const result = await runMaintenance({
            listWatches: () => [watch],
            retireWatch: (selected, eligible) => {
              changeSelected();
              return retireGhFollowWatch(selected, eligible);
            },
            listTriggers: () => [],
            readPending: () => [],
          });
          expect(result.errors).toBe(0);
          expect(result.watchesRemoved).toBe(change === "unchanged" ? 1 : 0);
        } else {
          const result = await ensureFollowWatchProducer(local.resourceRef, {
            createWatch: async (input) => {
              const created = await createWatch(input);
              changeSelected();
              return created;
            },
          });
          expect(result.ciWatchId).toBeTruthy();
          expect(result.ciWatchId).not.toBe(watch.id);
        }
        const live = getWatch(watch.id);
        if (change === "unchanged") expect(live).toBeNull();
        else {
          expect(live?.status).toBe("active");
          if (change === "unbound") {
            expect(live?.lastErrorCode).toBeNull();
            expect(readFileSync(file, "utf8")).toBe(legacy);
            expect(inspectLocalWatchState(watch, stateDir!).status).toBe("unbound");
          }
          if (change === "pause") expect(live?.lastErrorCode).toBe("WATCH_STATE_UNBOUND");
          if (change === "revive") expect(live!.createdAt).toBeGreaterThan(watch.createdAt);
          if (change === "edit") expect(live?.name).toBe("new revision");
        }
      });
    }
  }

  it("requires live ownership even when the selection claimed a management marker", async () => {
    const { watch } = await createWatch({ ...local, filters: {} });
    const result = await runMaintenance({ listWatches: () => [{ ...watch, filters: local.filters }] });
    expect(result.watchesRemoved).toBe(0);
    expect(getWatch(watch.id)).toEqual(watch);
  });

  it("keeps a producer claimed by a new follow or pending create after the orphan scan", async () => {
    for (const claim of ["trigger", "pending"]) {
      const { watch } = await createWatch(local);
      let claimed = false;
      const result = await runMaintenance({
        listWatches: () => {
          claimed = true;
          return [watch];
        },
        listTriggers: () => (claimed && claim === "trigger" ? [trigger("gh-follow:o/r#42")] : []),
        readPending: () => (claimed && claim === "pending" ? [pending({ createdAt: Date.now() })] : []),
      });
      expect(result.watchesRemoved).toBe(0);
      expect(getWatch(watch.id)).toEqual(watch);
    }
  });

  it("keeps the older producer if the replacement loses its cursor during creation", async () => {
    const { watch } = await createWatch(local);
    const result = await ensureFollowWatchProducer(local.resourceRef, {
      createWatch: async (input) => {
        const created = await createWatch(input);
        setWatchStateError(created.watch, "WATCH_STATE_IO");
        return created;
      },
    });
    expect(result).toMatchObject({ ciWatchId: null, ciWatchError: "WATCH_STATE_IO" });
    expect(getWatch(watch.id)).toEqual(watch);
  });
});

describe("pending PR creation during a local history pause", () => {
  it("keeps a newly queued intent when an earlier resolution finishes in the same checkout", async () => {
    const repo = "o/r";
    const cwd = stateDir!;
    const { ciWatchId } = await ensureFollowWatchProducer(repo);
    setWatchStateError(getWatch(ciWatchId!)!, "WATCH_STATE_UNBOUND");
    addPendingGhFollow(pending({ repo, cwd, sessionName: "earlier", createdAt: Date.now() }));
    const result = await runMaintenance({
      resolvePrNumber: async () => {
        await observeGhBashCommand("gh pr create --repo o/r --title test --body test", { cwd, sessionName: "later" });
        return 41;
      },
      ensureFollow: async () => ({ repo, watchId: null, watchReused: false, triggerId: "old" }),
    });
    expect(result.pendingResolved).toBe(1);
    expect(readPendingGhFollows()).toMatchObject([{ repo, cwd, sessionName: "later" }]);
  });

  for (const resolveEarly of [false, true]) {
    it(`recovers exactly one follow for the original session (resolve while paused=${resolveEarly})`, async () => {
      const root = stateDir!;
      const repo = "o/r";
      const context = {
        agentId: "main",
        sessionName: "publisher",
        sessionKey: "publisher-key",
        cwd: root,
        source: { channel: "slack", accountId: "test", chatId: "C1" },
      };
      getOrCreateSession(context.sessionKey, context.agentId, root, { name: context.sessionName });
      const { ciWatchId } = await ensureFollowWatchProducer(repo);
      const watch = getWatch(ciWatchId!)!;
      const dir = join(root, "watch-local", "watch-local");
      mkdirSync(dir, { recursive: true });
      const snapshot: LocalWatchSnapshot = { version: 1, pullRequests: {}, workflowRuns: {} };
      writeFileSync(join(dir, watch.id + ".json"), JSON.stringify(snapshot));
      const delivered: string[] = [];
      const runner = new LocalWatchRunner({
        source: { readSnapshot: async () => snapshot, readDeparted: async () => ({}) },
        publish: async (_, payload) => {
          for (const sub of dbListTriggers())
            if (sub.enabled && evaluateFilter(sub.filter!, payload)) delivered.push(sub.replySession!);
        },
      });
      let refreshes = 0;
      const refresh = async () => {
        refreshes++;
      };
      const sweep = () =>
        runMaintenanceRaw({
          resolvePrNumber: (entry) => resolvePendingPrNumber(entry, async () => JSON.stringify(listing(42, "topic"))),
          ensureFollow: (input) => ensureGhWatchFollow(input, { localOnly: true, emitTriggersRefresh: refresh }),
          listPrStates: () => new Map([[42, "OPEN"]]),
          emitTriggersRefresh: refresh,
        });
      await runner.start();
      try {
        if (resolveEarly) expect((await runner.tick()).errors).toBe(1);
        const command = "gh pr create --repo o/r --head topic --title test --body test";
        await observeGhBashCommand(command, { ...context, toolUseId: "create" });
        completeCreate(command, repo, 42);
        expect(readPendingGhFollows()).toMatchObject([
          { repo, ...context, target: { kind: "create", toolUseId: "create", number: 42 } },
        ]);
        expect((await ensureFollowWatchProducer(repo)).ciWatchId).toBeNull();
        if (resolveEarly) expect((await sweep()).watchesEnsured).toBe(0);
        await runner.stop();
        const plan = inspectLocalWatchState(watch, root);
        expect(plan.status).toBe("unbound");
        reconcileLocalWatchState(watch, root, plan.sources, "nested");
        await runner.start();
        expect((await runner.tick()).errors).toBe(0);
        expect((await sweep()).watchesEnsured).toBe(1);
        expect((await sweep()).pendingResolved).toBe(0);
        expect(readPendingGhFollows()).toEqual([]);
        expect(getWatch(watch.id)?.createdAt).toBe(watch.createdAt);
        expect(dbListTriggers()).toMatchObject([
          { name: "gh-follow:o/r#42", replySession: context.sessionName, replySource: context.source, enabled: true },
        ]);
        expect(refreshes).toBe(1);
        snapshot.pullRequests["42"] = { number: 42, title: "new", url: "", draft: false };
        expect((await runner.tick()).eventsPublished).toBe(1);
        expect((await runner.tick()).eventsPublished).toBe(0);
        expect(delivered).toEqual([context.sessionName]);
      } finally {
        await runner.stop();
      }
    });
  }
});

// The child opens the same isolated DB before the parent enters its critical
// section. A zero busy timeout gives a deterministic answer at the barrier.
// Only the test retries explicitly, after the parent has completed its write.
function pendingWriter(root: string, entry: PendingGhFollow) {
  const child = spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
    import { getDb } from "./src/router/router-db.ts";
    import { addPendingGhFollow } from "./src/hooks/gh-follow-pending.ts";
    import { existsSync, writeFileSync, renameSync } from "node:fs";
    const root = process.env.RAVI_STATE_DIR;
    const entry = JSON.parse(process.env.TEST_ENTRY);
    getDb().exec("PRAGMA busy_timeout=0");
    writeFileSync(root + "/ready", "");
    for (const stage of ["attempt", "retry"]) {
      const until = Date.now() + 10000;
      while (!existsSync(root + "/" + stage)) {
        if (Date.now() > until) throw Error("missing " + stage);
        Bun.sleepSync(2);
      }
      try {
        addPendingGhFollow(entry);
        writeFileSync(root + "/status", "added");
        renameSync(root + "/status", root + "/" + stage + ".result");
        break;
      } catch (error) {
        if (error.code !== "SQLITE_BUSY" || stage === "retry") throw error;
        writeFileSync(root + "/status", "busy");
        renameSync(root + "/status", root + "/" + stage + ".result");
      }
    }
  `,
    ],
    {
      cwd: join(import.meta.dir, "../.."),
      env: { HOME: root, TMPDIR: root, RAVI_STATE_DIR: root, TEST_ENTRY: JSON.stringify(entry) },
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  const wait = (name: string) => {
    const file = join(root, name);
    const until = Date.now() + 10000;
    while (!existsSync(file)) {
      if (Date.now() > until) throw new Error("missing child barrier " + name);
      sleepSync(2);
    }
    return readFileSync(file, "utf8");
  };
  try {
    wait("ready");
  } catch (error) {
    child.kill();
    throw error;
  }
  let done = false;
  return {
    signal(stage: "attempt" | "retry") {
      writeFileSync(join(root, stage), "");
      const status = wait(stage + ".result");
      done = status === "added";
      return status;
    },
    close: async () => {
      if (!done) child.kill();
      return await child.exited;
    },
  };
}

describe("pending claims across processes", () => {
  for (const first of ["observer", "sweep"]) {
    for (const action of ["retire", "consume same checkout", "consume other checkout"]) {
      it(`${first} first during ${action}`, async () => {
        const root = stateDir!;
        const { ciWatchId } = await ensureFollowWatchProducer("o/r");
        const watch = getWatch(ciWatchId!)!;
        getOrCreateSession("main", "main", root, { name: "main" });
        const a = pending({ agentId: "main", sessionKey: "main", createdAt: Date.now() });
        const other = pending({ repo: "other/stored", cwd: "/old", createdAt: a.createdAt });
        const b = pending({
          ...a,
          cwd: action === "consume other checkout" ? "/different" : a.cwd,
          sessionName: "new",
        });
        const retiring = action === "retire";
        mkdirSync(join(root, "gh-follow"), { recursive: true });
        // Existing installations have no entry revision. Leave one untouched.
        writeFileSync(join(root, "gh-follow/pending.json"), JSON.stringify(retiring ? [other] : [other, a]));
        const writer = pendingWriter(root, b);
        let reads = 0;
        let attempt = "";
        try {
          const result = await runMaintenance({
            listPrStates: () => new Map([[41, "OPEN"]]),
            emitTriggersRefresh: async () => {},
            listWatches: () => {
              if (retiring && first === "observer") attempt = writer.signal("attempt");
              return [watch];
            },
            readPending: () => {
              const snapshot = readPendingGhFollows();
              if (++reads === 2 && first === "sweep") attempt = writer.signal("attempt");
              return snapshot;
            },
            resolvePrNumber: (entry) => {
              if (entry.repo !== a.repo) return null;
              if (first === "observer") attempt = writer.signal("attempt");
              return 41;
            },
            ensureFollow: (input) =>
              ensureGhWatchFollow(input, { localOnly: true, emitTriggersRefresh: async () => {} }),
          });
          expect(attempt).toBe(first === "observer" ? "added" : "busy");
          if (attempt === "busy") expect(writer.signal("retry")).toBe("added");
          expect(result.errors).toBe(0);
          expect(result.pendingResolved).toBe(retiring ? 0 : 1);
          expect(dbListTriggers().map((t) => t.name)).toEqual(retiring ? [] : ["gh-follow:o/r#41"]);
          expect(readPendingGhFollows()).toMatchObject([other, b]);
          expect(readPendingGhFollows()[0]).toEqual(other);
          const retired = retiring && first === "sweep";
          expect(result.watchesRemoved).toBe(retired ? 1 : 0);
          if (retired) expect(getWatch(watch.id)).toBeNull();
          else expect(getWatch(watch.id)?.createdAt).toBe(watch.createdAt);
          const ensured = await ensureFollowWatchProducer(a.repo);
          expect(ensured.ciWatchId).toBe(watch.id);
          const birth = getWatch(watch.id)!.createdAt;
          if (retired) expect(birth).toBeGreaterThan(watch.createdAt);
          else expect(birth).toBe(watch.createdAt);
        } finally {
          expect(await writer.close()).toBe(0);
        }
      }, 20000);
    }
  }

  it("keeps an identical same-millisecond replacement", async () => {
    const a = pending({ createdAt: Date.now() });
    addPendingGhFollow(a);
    const result = await runMaintenance({
      resolvePrNumber: () => {
        addPendingGhFollow(a);
        return 41;
      },
      ensureFollow: async () => ({ repo: a.repo, watchId: null, watchReused: false, triggerId: "old" }),
    });
    expect(result.pendingResolved).toBe(1);
    expect(readPendingGhFollows()).toMatchObject([a]);
  });
});

function checkout(cwd: string, branch: string, remoteRepo: string, tracked = branch) {
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  mkdirSync(cwd, { recursive: true });
  git("init", "-q", "-b", branch);
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-q",
    "-m",
    "fixture",
  );
  git("remote", "add", "origin", "https://github.com/" + remoteRepo + ".git");
  git("update-ref", "refs/remotes/origin/" + tracked, "HEAD");
  git("branch", "--set-upstream-to", "origin/" + tracked, branch);
  return git;
}

function completeCreate(command: string, repo: string, number: number, prefix = "", id = "create") {
  const observe = createGhCreationObserver("publisher-key");
  observe({ type: "tool.started", toolUse: { id, name: "shell", input: { command } } });
  observe({
    type: "tool.completed",
    toolUseId: id,
    isError: false,
    content: prefix + "https://github.com/" + repo + "/pull/" + number + "\n",
  });
}

function listing(number: number, branch: string, owner = "o", repository = "r", base = "dev") {
  return {
    number,
    url: "https://github.com/o/r/pull/" + number,
    state: "OPEN",
    headRefName: branch,
    headRepositoryOwner: { login: owner },
    headRepository: { name: repository },
    baseRefName: base,
  };
}

describe("pending destination after cd", () => {
  for (const explicit of [false, true]) {
    it(`binds the persisted trigger to the effective checkout and saved repo (explicit=${explicit})`, async () => {
      const root = stateDir!;
      checkout(join(root, "origin"), "origin-topic", "o/origin");
      checkout(join(root, "target"), "topic", "o/target");
      const repo = explicit ? "o/override" : "o/target";
      const number = explicit ? 73 : 42;
      const ctx = {
        cwd: join(root, "origin"),
        sessionName: "publisher",
        toolUseId: "create",
        sessionKey: "publisher-key",
        agentId: "main",
      };
      getOrCreateSession(ctx.sessionKey, ctx.agentId, root, { name: ctx.sessionName });
      const resolveRepoFromCwd = (cwd: string) =>
        execFileSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8" })
          .trim()
          .slice("https://github.com/".length, -4);
      expect(resolveRepoFromCwd(ctx.cwd)).toBe("o/origin");
      expect(resolveRepoFromCwd(join(root, "target"))).toBe("o/target");
      const command = "cd ../target && gh pr create --title test --body test" + (explicit ? " --repo o/override" : "");
      await observeGhBashCommand(command, ctx, { resolveRepoFromCwd, localOnly: true });
      completeCreate(command, repo, number);
      expect(readPendingGhFollows()).toMatchObject([
        {
          repo,
          cwd: join(root, "target"),
          sessionName: ctx.sessionName,
          head: { owner: "o", repository: "target", branch: "topic" },
        },
      ]);
      const lookups: string[][] = [];
      const result = await runMaintenance({
        resolvePrNumber: (entry) =>
          resolvePendingPrNumber(entry, async (args) => {
            lookups.push(args);
            return JSON.stringify({
              ...listing(number, "topic", "o", "target"),
              url: "https://github.com/" + repo + "/pull/" + number,
            });
          }),
        ensureFollow: (input) => ensureGhWatchFollow(input, { localOnly: true, emitTriggersRefresh: async () => {} }),
        listPrStates: () => new Map([[number, "OPEN"]]),
        emitTriggersRefresh: async () => {},
      });
      expect(lookups).toEqual([
        [
          "pr",
          "view",
          String(number),
          "--repo",
          repo,
          "--json",
          "number,url,state,headRefName,headRepositoryOwner,headRepository,baseRefName",
        ],
      ]);
      expect(result.pendingResolved).toBe(1);
      expect(dbListTriggers()).toMatchObject([
        { name: "gh-follow:" + repo + "#" + number, replySession: ctx.sessionName, enabled: true },
      ]);
      expect(readPendingGhFollows()).toEqual([]);
    });
  }
});

describe("creation head identity", () => {
  for (const scenario of [
    { name: "explicit head differs from checkout", flags: "--head release", branch: "release" },
    { name: "numeric head is not a PR number", flags: "-H 123", branch: "123" },
    { name: "qualified fork with same-name heads", flags: "--head=Alice:topic", branch: "topic", owner: "alice" },
    { name: "explicit base disambiguates two open PRs", flags: "-Htopic -Bstable", branch: "topic", base: "stable" },
    { name: "checkout changes before the tick", flags: "", branch: "integracao", change: true },
    { name: "tracking branch has another name", flags: "", branch: "remote/topic", tracking: "remote/topic" },
    { name: "implicit tracked fork", flags: "", branch: "integracao", owner: "alice" },
  ]) {
    it(scenario.name, async () => {
      const root = stateDir!;
      const ctx = {
        cwd: root,
        sessionName: "publisher",
        toolUseId: "create",
        sessionKey: "publisher-key",
        agentId: "main",
      };
      getOrCreateSession(ctx.sessionKey, ctx.agentId, root, { name: ctx.sessionName });
      const owner = scenario.owner ?? "o";
      const git = checkout(root, "integracao", scenario.flags ? "o/r" : owner + "/r", scenario.tracking);
      await ensureFollowWatchProducer("o/r");
      const command = "gh pr create --repo o/r --title test --body test " + scenario.flags;
      await observeGhBashCommand(command, ctx);
      completeCreate(command, "o/r", 73);
      expect(readPendingGhFollows()[0]?.head).toMatchObject({
        branch: scenario.branch,
        owner: scenario.flags.startsWith("--head=Alice") ? "Alice" : owner,
      });
      if (scenario.change) git("switch", "-q", "-c", "other");
      const seen: string[][] = [];
      const result = await runMaintenance({
        resolvePrNumber: (entry) =>
          resolvePendingPrNumber(entry, async (args) => {
            seen.push(args);

            const rows = [
              listing(41, scenario.change ? "other" : "integracao"),
              listing(50, scenario.branch, "bob"),
              listing(73, scenario.branch, owner, "r", scenario.base),
            ];
            if (scenario.base) rows.push(listing(55, scenario.branch));
            return JSON.stringify(rows.find((row) => row.number === Number(args[2])));
          }),
        ensureFollow: (input) => ensureGhWatchFollow(input, { emitTriggersRefresh: async () => {} }),
        listPrStates: () =>
          new Map([
            [41, "OPEN"],
            [50, "OPEN"],
            [73, "OPEN"],
          ]),
        emitTriggersRefresh: async () => {},
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.slice(0, 5)).toEqual(["pr", "view", "73", "--repo", "o/r"]);

      expect(result).toMatchObject({ pendingResolved: 1, errors: 0 });
      expect(dbListTriggers()).toMatchObject([{ name: "gh-follow:o/r#73", replySession: "publisher", enabled: true }]);
      expect(readPendingGhFollows()).toEqual([]);
    });
  }

  for (const cause of ["detached HEAD", "stale upstream", "ambiguous remotes"]) {
    it("keeps the observation unbound after checkout recovery for " + cause, async () => {
      const cwd = stateDir!;
      const git = checkout(cwd, "topic", "o/r");
      if (cause === "detached HEAD") git("switch", "-q", "--detach");
      if (cause === "stale upstream")
        git(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "commit",
          "--allow-empty",
          "-q",
          "-m",
          "ahead",
        );
      if (cause === "ambiguous remotes") {
        git("branch", "--unset-upstream");
        git("remote", "add", "fork", "git@github.com:alice/r.git");
        git("update-ref", "refs/remotes/fork/topic", "HEAD");
      }
      await observeGhBashCommand(
        "gh pr create -R o/r --title test",
        { cwd, sessionName: "publisher" },
        { localOnly: true },
      );
      if (cause === "detached HEAD") git("switch", "-q", "topic");
      git("update-ref", "refs/remotes/origin/topic", "HEAD");
      git("branch", "--set-upstream-to", "origin/topic", "topic");
      const stored = readPendingGhFollows();
      expect(stored).toHaveLength(1);
      expect(stored[0]!.head).toBeUndefined();
      let calls = 0;
      const result = await runMaintenance({
        resolvePrNumber: (e) =>
          resolvePendingPrNumber(e, async () => {
            calls++;
            return JSON.stringify([listing(42, "topic")]);
          }),
      });
      expect(calls).toBe(0);
      expect(result.pendingResolved).toBe(0);
      expect(readPendingGhFollows()).toEqual(stored);
      expect(dbListTriggers()).toEqual([]);
    });
  }

  for (const [reason, rows] of Object.entries({
    "different branch": [listing(42, "wrong")],
    "different owner": [listing(42, "topic", "bob")],
    "different repository": [listing(42, "topic", "o", "another")],
    "ambiguous head": [listing(42, "topic"), listing(43, "topic")],
    "truncated result": [listing(42, "topic"), ...Array(99).fill(listing(43, "topic", "bob"))],
    "zero number": [listing(0, "topic")],
    "negative number": [listing(-1, "topic")],
    "fractional number": [listing(1.5, "topic")],
    "unsafe number": [listing(Number.MAX_SAFE_INTEGER + 1, "topic")],
  })) {
    it("retains the intent without a trigger for " + reason, async () => {
      const stored = addPendingGhFollow(
        pending({
          createdAt: Date.now(),
          target: { kind: "existing" },
          head: { branch: "topic", owner: "o", repository: "r" },
        }),
      );
      const result = await runMaintenance({
        resolvePrNumber: (entry) => resolvePendingPrNumber(entry, async () => JSON.stringify(rows)),
      });
      expect(result.pendingResolved).toBe(0);
      expect(dbListTriggers()).toEqual([]);
      expect(readPendingGhFollows()).toEqual(stored);
    });
  }
});

describe("creation receipt", () => {
  for (const [name, prefix, flags, branch, oldBranch] of [
    ["body resembling a head", "", "--head release --title Teste --body '--head=stable'", "release", "stable"],
    ["title resembling a repo", "", "--head release --title -Rc/d --body test", "release", "release"],
    ["body containing a short head", "", "--head release --title Teste --body -Hfoo", "release", "foo"],
    ["attached grouped base", "", "-dBdev --fill", "topic", "topic"],
    ["separated grouped base", "", "-dB dev --fill", "topic", "topic"],
    ["attached grouped flag", "", "-dHrelease --fill", "release", "topic"],
    ["separated grouped flag", "", "-dH release --fill", "release", "topic"],
    ["only another base visible", "", "--fill", "topic", "topic"],
    ["switch before creation", "git switch release && ", "--title Teste --body x", "release", "topic"],
    ["push before creation", "git push -u origin topic && ", "--fill", "topic", "topic"],
  ] as const) {
    it(name, async () => {
      const cwd = stateDir!;
      const ctx = { cwd, sessionName: "publisher", toolUseId: "create", sessionKey: "publisher-key", agentId: "main" };
      getOrCreateSession(ctx.sessionKey, ctx.agentId, cwd, { name: ctx.sessionName });
      const git = checkout(cwd, "topic", "o/r");
      git("branch", "release");
      const command = prefix + "gh pr create --repo o/r " + flags;
      await ensureFollowWatchProducer("o/r");
      await observeGhBashCommand(command, ctx);
      if (prefix.startsWith("git switch")) git("switch", "-q", "release");
      const before = readPendingGhFollows();
      expect(before).toMatchObject([{ repo: "o/r", sessionKey: ctx.sessionKey }]);
      if (flags.includes("-dB")) expect(before[0]?.head?.base).toBe("dev");
      if (flags.includes("-Hfoo")) expect(before[0]?.head?.branch).toBe("release");
      let created = false;
      const sweep = () =>
        runMaintenance({
          resolvePrNumber: (entry) =>
            resolvePendingPrNumber(entry, async (args) => {
              const old = listing(41, oldBranch, "o", "r", "stable");
              const fresh = listing(73, branch);
              return JSON.stringify(args[1] === "list" ? [old] : created ? fresh : old);
            }),
          ensureFollow: (input) => ensureGhWatchFollow(input, { emitTriggersRefresh: async () => {} }),
          listPrStates: () =>
            new Map([
              [41, "OPEN"],
              [73, "OPEN"],
            ]),
          emitTriggersRefresh: async () => {},
        });
      expect((await sweep()).pendingResolved).toBe(0);
      expect(dbListTriggers()).toEqual([]);
      expect(readPendingGhFollows()).toEqual(before);
      // Complete only this shell call, then retry while the API still reports the old PR.
      completeCreate(
        command,
        "o/r",
        73,
        prefix.startsWith("git push") ? "remote: https://github.com/o/r/pull/new/topic\n" : "",
      );
      expect((await sweep()).pendingResolved).toBe(0);
      expect(dbListTriggers()).toEqual([]);
      created = true;
      expect((await sweep()).pendingResolved).toBe(1);
      expect(dbListTriggers()).toMatchObject([{ name: "gh-follow:o/r#73", replySession: "publisher", enabled: true }]);
      expect(readPendingGhFollows()).toEqual([]);
    });
  }
});

describe("creation result correlation", () => {
  const command = "gh pr create --repo o/r --head Alice:release -Bdev --fill";
  const url = "https://github.com/o/r/pull/73";
  const start = { type: "tool.started", toolUse: { name: "Bash", id: "call", input: { command } } } as const;
  const finish = { type: "tool.completed", toolUseId: "call", isError: false, content: url } as const;
  const enqueue = (cmd = command) =>
    observeGhBashCommand(
      cmd,
      { toolUseId: "call", sessionKey: "publisher-key", sessionName: "publisher", cwd: stateDir! },
      { localOnly: true },
    );

  it("rejects failed, unrelated, incomplete, multiple or uncertain results", async () => {
    await enqueue();
    const original = readPendingGhFollows();
    expect(original).toHaveLength(1);
    for (const result of [
      { ...finish, isError: true },
      { ...finish, isError: undefined },
      { ...finish, rawEvent: { item: { exit_code: 1 } } },
      { ...finish, toolUseId: "other" },
      { ...finish, content: url + "\n" + url },
      { ...finish, content: "text " + url },
      { ...finish, content: url.replace("o/r", "o/other") },
      { ...finish, content: url + "\nmore" },
      { ...finish, content: url.replace("73", "0") },
      { ...finish, content: url.replace("73", "9007199254740992") },
    ]) {
      const observe = createGhCreationObserver("publisher-key");
      observe(start);
      observe(result);
      expect(readPendingGhFollows()).toEqual(original);
    }
    const other = createGhCreationObserver("other");
    other(start);
    other(finish);
    const observe = createGhCreationObserver("publisher-key");
    observe(finish);
    observe(start);
    observe({ type: "turn.interrupted" });
    observe(finish);
    observe(start);
    observe({ ...start, toolUse: { ...start.toolUse, id: "parallel" } });
    observe(finish);
    observe({ ...finish, toolUseId: "parallel" });
    completeCreate(command + " -d", "o/r", 73, "", "call");
    expect(readPendingGhFollows()).toEqual(original);
    for (const suffix of [" | tail -1", " && echo " + url, "\necho " + url]) {
      await enqueue(command + suffix);
      const queued = readPendingGhFollows();
      completeCreate(command + suffix, "o/r", 73, "", "call");
      expect(readPendingGhFollows()).toEqual(queued);
    }
  });

  it("pins only a matching approved edit and never recovers a missing or replaced revision", async () => {
    const originalCommand = "gh pr create --fill";
    const original = { ...start, toolUse: { ...start.toolUse, input: { command: originalCommand } } };
    const edit = { type: "tool.command_rewritten", toolUseId: "call", originalCommand, command } as const;
    const observe = createGhCreationObserver("publisher-key");
    observe(original);
    observe(edit); // Both permission observations failed to write. A later row is not proof.
    await enqueue();
    const queued = readPendingGhFollows();
    observe(finish);
    expect(readPendingGhFollows()).toEqual(queued);
    for (const change of [
      { toolUseId: "dialog" },
      { originalCommand: "gh pr create --draft" },
      { command: command + " --draft" },
      { command: command + " | tail -1" },
      { command: "gh pr view 73" },
    ]) {
      observe(original);
      observe({ ...edit, ...change });
      observe(finish);
      expect(readPendingGhFollows()).toEqual(queued);
    }
    observe(original);
    observe({ type: "turn.interrupted" });
    observe(edit);
    observe(finish);
    expect(readPendingGhFollows()).toEqual(queued);
    observe(original);
    observe(edit);
    consumePendingGhFollows(queued);
    await enqueue();
    const replacement = readPendingGhFollows();
    expect(replacement[0]?.revision).not.toBe(queued[0]?.revision);
    observe(finish);
    expect(readPendingGhFollows()).toEqual(replacement);
    observe(original);
    observe(edit);
    observe(finish);
    expect(readPendingGhFollows()).toMatchObject([{ target: { number: 73 } }]);
  });

  it("cannot replace a revision already pinned at start with an edit", async () => {
    await enqueue();
    const observe = createGhCreationObserver("publisher-key");
    observe(start);
    const changed = command + " --draft";
    await enqueue(changed);
    const replacement = readPendingGhFollows();
    observe({ type: "tool.command_rewritten", toolUseId: "call", originalCommand: command, command: changed });
    observe(finish);
    expect(readPendingGhFollows()).toEqual(replacement);
  });

  it("does not revive an ambiguous creation by editing it or colliding with another call", async () => {
    await enqueue();
    const queued = readPendingGhFollows();
    for (const collision of ["before", "after"]) {
      const observe = createGhCreationObserver("publisher-key");
      const originalCommand = "gh pr create --fill";
      const original = { ...start, toolUse: { ...start.toolUse, input: { command: originalCommand } } };
      observe(original);
      const parallel = collision === "before" ? original : start;
      observe({ ...parallel, toolUse: { ...parallel.toolUse, id: "parallel" } });
      observe({ type: "tool.command_rewritten", toolUseId: "call", originalCommand, command });
      observe(finish);
      expect(readPendingGhFollows()).toEqual(queued);
    }
  });

  it("protects the replacement revision and a confirmed number from late results and consumption", async () => {
    await enqueue();
    const observe = createGhCreationObserver("publisher-key");
    observe(start);
    // A consumed and recreated row is distinct, even for the same invocation.
    consumePendingGhFollows(readPendingGhFollows());
    await enqueue();
    const replacement = readPendingGhFollows();
    observe(finish);
    expect(readPendingGhFollows()).toEqual(replacement);
    observe(start);
    observe({ ...finish, content: { content: [{ type: "text", text: url }] } });
    const confirmed = readPendingGhFollows();
    expect(confirmed).toMatchObject([{ target: { kind: "create", number: 73 } }]);
    expect(confirmed[0]?.revision).not.toBe(replacement[0]?.revision);
    consumePendingGhFollows(replacement);
    completeCreate(command, "o/r", 41, "", "call");
    expect(readPendingGhFollows()).toEqual(confirmed);
  });

  it("requires the confirmed open PR, matching URL, owner, branch and explicit base", async () => {
    const observe = createGhCreationObserver("publisher-key");
    observe(start);
    await enqueue();
    observe({ ...finish, content: [{ type: "text", text: url }] });
    const entry = readPendingGhFollows()[0]!;
    const ok = listing(73, "release", "ALICE", "renamed");
    for (const mismatch of [
      { number: 41 },
      { url: url.replace("o/r", "o/other") },
      { state: "CLOSED" },
      { baseRefName: "stable" },
      { headRefName: "stable" },
      { headRepositoryOwner: { login: "bob" } },
    ]) {
      expect(await resolvePendingPrNumber(entry, async () => JSON.stringify({ ...ok, ...mismatch }))).toBeNull();
    }
    expect(await resolvePendingPrNumber(entry, async () => JSON.stringify(ok))).toBe(73);
    expect(await resolvePendingPrNumber({ ...entry, target: undefined }, async () => JSON.stringify([ok]))).toBeNull();
  });
});

it("a later Git command does not invalidate the checkout of an earlier ready", async () => {
  const cwd = stateDir!;
  checkout(cwd, "topic", "o/r");
  await observeGhBashCommand(
    "gh pr ready -R o/r && git status",
    { cwd, sessionName: "publisher", sessionKey: "publisher-key" },
    { localOnly: true },
  );
  expect(readPendingGhFollows()).toMatchObject([
    { target: { kind: "existing" }, head: { owner: "o", branch: "topic" } },
  ]);
});

for (const mutation of ["ready", "edit --title Updated"]) {
  it("does not follow the previous checkout after git switch and gh pr " + mutation, async () => {
    const cwd = stateDir!;
    const git = checkout(cwd, "topic", "o/r");
    git("branch", "release");
    await observeGhBashCommand(
      "git switch release && gh pr " + mutation + " -R o/r",
      { cwd, sessionName: "publisher", sessionKey: "publisher-key" },
      { localOnly: true },
    );
    git("switch", "-q", "release");
    const queue = readPendingGhFollows();
    expect(queue).toHaveLength(1);
    expect(queue[0]?.head).toBeUndefined();
    const result = await runMaintenance({
      resolvePrNumber: (entry) => resolvePendingPrNumber(entry, async () => JSON.stringify([listing(41, "topic")])),
      ensureFollow: (input) => ensureGhWatchFollow(input, { localOnly: true, emitTriggersRefresh: async () => {} }),
      listPrStates: () => new Map([[41, "OPEN"]]),
    });
    expect(dbListTriggers()).toEqual([]);
    expect(result.pendingResolved).toBe(0);
    expect(readPendingGhFollows()).toEqual(queue);
  });
}

describe("identical creation attempts from different reply sources", () => {
  const command = "gh pr create -R o/r --head topic --fill";
  const start = (id: string) => ({ type: "tool.started", toolUse: { id, name: "shell", input: { command } } }) as const;
  const finish = (id: string, n: number, isError = false) =>
    ({ type: "tool.completed", toolUseId: id, isError, content: "https://github.com/o/r/pull/" + n }) as const;
  const authorize = (toolUseId: string | undefined, chatId: string, writeFails = false) => {
    const ctx = {
      agentId: "main",
      sessionName: "publisher",
      sessionKey: "publisher-key",
      cwd: stateDir!,
      source: { channel: "slack", accountId: "test", chatId },
      toolUseId,
    };
    getOrCreateSession(ctx.sessionKey, ctx.agentId, ctx.cwd, { name: ctx.sessionName });
    return observeGhBashCommand(command, ctx, {
      localOnly: true,
      addPending: writeFails
        ? () => {
            throw new Error("fixture failed queue write");
          }
        : undefined,
    });
  };
  const sweep = () =>
    runMaintenance({
      resolvePrNumber: (entry) => resolvePendingPrNumber(entry, async () => JSON.stringify(listing(73, "topic"))),
      ensureFollow: (input) => ensureGhWatchFollow(input, { localOnly: true, emitTriggersRefresh: async () => {} }),
      listPrStates: () => new Map([[73, "OPEN"]]),
      emitTriggersRefresh: async () => {},
    });
  for (const startFirst of [false, true])
    for (const writeFails of [false, true]) {
      it(
        "matches the retry to its own source (start first=" + startFirst + ", write fails=" + writeFails + ")",
        async () => {
          const observe = createGhCreationObserver("publisher-key");
          await authorize("A", "first");
          const first = readPendingGhFollows();
          observe(start("A"));
          observe(finish("A", 41, true));
          expect(readPendingGhFollows()).toEqual(first);
          if (startFirst) observe(start("B"));
          await authorize("B", "second", writeFails);
          if (!startFirst) observe(start("B"));
          const queued = readPendingGhFollows();
          observe(finish("A", 41));
          expect(readPendingGhFollows()).toEqual(queued);
          observe(finish("B", 73));
          if (writeFails) {
            expect(readPendingGhFollows()).toEqual(first);
            expect((await sweep()).pendingResolved).toBe(0);
            expect(dbListTriggers()).toEqual([]);
            return;
          }
          const confirmed = readPendingGhFollows();
          expect(confirmed).toMatchObject([{ target: { number: 73 }, source: { chatId: "second" } }]);
          expect(queued[0]?.revision).not.toBe(first[0]?.revision);
          expect(confirmed[0]?.revision).not.toBe(queued[0]?.revision);
          consumePendingGhFollows(queued);
          expect(readPendingGhFollows()).toEqual(confirmed);
          expect((await sweep()).pendingResolved).toBe(1);
          expect(dbListTriggers()).toMatchObject([
            { name: "gh-follow:o/r#73", replySession: "publisher", replySource: { chatId: "second" } },
          ]);
          expect(readPendingGhFollows()).toEqual([]);
        },
      );
    }
  it("ignores a late receipt when its observation has been superseded before start", async () => {
    await authorize("A", "first");
    await authorize("B", "second");
    const second = readPendingGhFollows();
    const observe = createGhCreationObserver("publisher-key");
    observe(start("A"));
    observe(finish("A", 41));
    expect(readPendingGhFollows()).toEqual(second);
    expect((await sweep()).pendingResolved).toBe(0);
    expect(dbListTriggers()).toEqual([]);
  });
  it("normalizes a whitespace-only invocation ID at observation", async () => {
    await authorize("  \t ", "first");
    const queue = readPendingGhFollows();
    expect(queue).toHaveLength(1);
    expect(queue[0]?.target).not.toHaveProperty("toolUseId");
  });
  it("keeps an observation without a call ID unconfirmed", async () => {
    await authorize(undefined, "first");
    const first = readPendingGhFollows();
    const observe = createGhCreationObserver("publisher-key");
    observe(start("B"));
    observe(finish("B", 73));
    expect(readPendingGhFollows()).toEqual(first);
  });
});
