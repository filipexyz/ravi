import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  dropExpiredPendingGhFollows,
  PENDING_GH_FOLLOW_TTL_MS,
  type PendingGhFollow,
  readPendingGhFollows,
  removePendingGhFollow,
  writePendingGhFollows,
} from "./gh-follow-pending.js";
import {
  GH_FOLLOW_DIRECT_LOOKUP_LIMIT,
  parseGhFollowTriggerName,
  resolveFollowedPrStates,
  runGhFollowMaintenance as runMaintenanceRaw,
  selectGhFollowFilterRepairs,
  selectGhFollowMessageRepairs,
  selectStaleGhFollowTriggers,
} from "./gh-follow-sweep.js";
import { ghFollowFilter, ghFollowMessage, supersededGhFollowMessages } from "./gh-watch.js";
import { validateFilter } from "../triggers/filter.js";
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
  runMaintenanceRaw({ ensureWatches: async () => undefined, recordFollowedRepository: () => {}, ...deps });

function trigger(name: string, id = "t1"): Trigger {
  return { id, name, cooldownMs: 0, debounceMs: 0 } as Trigger;
}

function pending(overrides: Partial<PendingGhFollow> = {}): PendingGhFollow {
  return { repo: "o/r", cwd: "/repo", sessionName: "main", createdAt: 1000, ...overrides };
}

describe("gh follow pending queue", () => {
  it("keeps one pending per repo and cwd", () => {
    let store: PendingGhFollow[] = [];
    const write = (entries: PendingGhFollow[]) => {
      store = entries;
    };
    // Simula a leitura do store em memória.
    const read = () => store;

    const first = addPendingWith(read, write, pending({ createdAt: 1 }));
    expect(first).toHaveLength(1);
    const second = addPendingWith(read, write, pending({ createdAt: 2 }));
    expect(second).toHaveLength(1);
    expect(second[0]!.createdAt).toBe(2);

    // Repo diferente é outra pendência.
    const third = addPendingWith(read, write, pending({ repo: "o/other", createdAt: 3 }));
    expect(third).toHaveLength(2);
  });

  it("expires pendings that took too long to resolve", () => {
    const now = 1_000_000;
    const fresh = pending({ createdAt: now - 1_000 });
    const old = pending({ cwd: "/other", createdAt: now - PENDING_GH_FOLLOW_TTL_MS - 1 });

    expect(dropExpiredPendingGhFollows([fresh, old], now)).toEqual([fresh]);
  });

  it("writes and reads the queue from disk", () => {
    const dir = stateDir!;
    writePendingGhFollows([pending()], dir);
    expect(readPendingGhFollows(dir)).toEqual([pending()]);
    const left = removePendingGhFollow(readPendingGhFollows(dir), (entry) => entry.repo === "o/r", dir);
    expect(left).toEqual([]);
    expect(readPendingGhFollows(dir)).toEqual([]);
  });
});

function addPendingWith(
  read: () => PendingGhFollow[],
  write: (entries: PendingGhFollow[]) => void,
  entry: PendingGhFollow,
) {
  const current = read();
  const key = `${entry.repo}\0${entry.cwd ?? ""}`;
  const next = current.filter((item) => `${item.repo}\0${item.cwd ?? ""}` !== key);
  next.push(entry);
  write(next);
  return next;
}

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

  it("records the repository of a follow it removes before removing it (#1435 round 9, B1)", async () => {
    const steps: string[] = [];
    await runMaintenance({
      readPending: () => [],
      listTriggers: () => [trigger("gh-follow:o/r#1", "a"), trigger("gh-follow:o/r#2", "b")],
      recordFollowedRepository: (repo) => steps.push(`record ${repo}`),
      deleteTrigger: (id) => {
        steps.push(`delete ${id}`);
        return true;
      },
      listPrStates: () =>
        new Map([
          [1, "OPEN"],
          [2, "MERGED"],
        ]),
      emitTriggersRefresh: async () => {},
    });
    // Only the follow removed is recorded, and before its trigger goes.
    expect(steps).toEqual(["record o/r", "delete b"]);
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
            placement: "local",
            status: "active",
            resourceRef: "o/r",
            filters: { managedBy: "gh-follow" },
          },
          { id: "w_user", placement: "local", status: "active", resourceRef: "o/other", filters: {} },
        ] as never,
      removeWatch: async (id) => {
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
      { id: "w_a", placement: "local", status: "active", resourceRef: "o/r", filters: { managedBy: "gh-follow" } },
      {
        id: "w_b",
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
      removeWatch: async (id) => {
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
      removeWatch: async (id) => {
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
      removeWatch: async () => {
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
            placement: "local",
            status: "active",
            resourceRef: "o/live",
            filters: { managedBy: "gh-follow" },
          },
          {
            id: "w_dead",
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
      removeWatch: async (id) => {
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
