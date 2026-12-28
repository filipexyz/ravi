import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { closeRouterDb, getDb, getRaviDbPath } from "../router/router-db.js";
import { perlWatchMarker, readReadyPid } from "../test/watch-child.js";
import type { LocalWatchSnapshot } from "./local-events.js";
import { LocalWatchRunner } from "./local-runner.js";
import { inspectLocalWatchState, openLocalWatchState, reconcileLocalWatchState } from "./local-state.js";
import { removeWatch } from "./operations.js";
import {
  advanceLocalWatch,
  deleteWatch,
  getWatch,
  setWatchStateError,
  updateWatchStatus,
  isActiveGeneration,
  upsertWatch,
} from "./watch-db.js";

const input = {
  id: "watch_123",
  placement: "local" as const,
  provider: "github",
  resourceRef: "o/r",
  eventTypes: ["pull_request.opened"],
  eventSubjects: ["ravi.watch.github.pull_request.opened"],
};
function reading(...numbers: number[]): LocalWatchSnapshot {
  return {
    version: 1,
    pullRequests: Object.fromEntries(
      numbers.map((number) => [String(number), { number, title: "fixture", url: "", draft: false }]),
    ),
    workflowRuns: {},
  };
}

let root: string;
let original: string | undefined;
let runner: LocalWatchRunner;
let current: LocalWatchSnapshot;
let sent: number[];
let onRead: (() => void) | undefined;
let onPublish: (() => void) | undefined;
beforeEach(async () => {
  original = process.env.RAVI_STATE_DIR;
  root = mkdtempSync(join(tmpdir(), "watch-generation-"));
  process.env.RAVI_STATE_DIR = root;
  closeRouterDb();
  current = reading();
  sent = [];
  onRead = undefined;
  onPublish = undefined;
  runner = new LocalWatchRunner({
    stateDir: root,
    source: {
      readSnapshot: async () => {
        await Promise.resolve();
        onRead?.();
        return current;
      },
      readDeparted: async () => ({}),
    },
    publish: async (_, payload) => {
      sent.push(Number(payload.payload.number));
      onPublish?.();
    },
  });
  await runner.start();
});
afterEach(async () => {
  await runner.stop();
  closeRouterDb();
  if (original === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = original;
  rmSync(root, { recursive: true, force: true });
});

it("visits the oldest unbound producer beyond 50 mixed active watches on every tick", async () => {
  const watch = upsertWatch(input);
  getDb().prepare("UPDATE watches SET created_at = 1 WHERE id = ?").run(watch.id);
  mkdirSync(join(root, "watch-local"), { recursive: true });
  writeFileSync(join(root, "watch-local", watch.id + ".json"), JSON.stringify(reading()));
  for (let n = 0; n < 50; n++)
    upsertWatch({ ...input, id: "other_" + n, resourceRef: "o/repo" + n, placement: n % 2 ? "console" : "local" });
  for (let n = 0; n < 2; n++) {
    expect(await runner.tick()).toEqual({ watchesScanned: 26, eventsPublished: 0, errors: 1 });
    expect(getWatch(watch.id)?.lastErrorCode).toBe("WATCH_STATE_UNBOUND");
  }
});

for (const edit of ["rename", "toggle"]) {
  it("discards an in-flight poll on same-millisecond " + edit, async () => {
    const clock = Date.now;
    const now = clock();
    Date.now = () => now;
    try {
      const watch = upsertWatch({ ...input, name: "before" });
      await runner.tick();
      current = reading(1);
      onRead = () => {
        if (edit === "rename") upsertWatch({ ...input, name: "after" });
        else {
          updateWatchStatus(input.id, "disabled");
          updateWatchStatus(input.id, "active");
        }
      };
      expect((await runner.tick()).eventsPublished).toBe(0);
      const edited = getWatch(input.id)!;
      expect(edited.createdAt).toBe(watch.createdAt);
      expect(edited.updatedAt).toBeGreaterThan(watch.updatedAt);
      expect(openLocalWatchState(watch, root).previous).toEqual(reading());
      onRead = undefined;
      expect((await runner.tick()).eventsPublished).toBe(1);
      expect(getWatch(input.id)!.updatedAt).toBeGreaterThanOrEqual(edited.updatedAt);
      expect(sent).toEqual([1]);
      expect(getWatch(input.id)?.lastEventAt).not.toBeNull();
    } finally {
      Date.now = clock;
    }
  });
}

it("holds the writer lock before advancing and rejects mismatched owners and stale diagnostics", () => {
  const watch = upsertWatch(input);
  const writer = new Database(getRaviDbPath());
  try {
    writer.exec("PRAGMA busy_timeout=0");
    expect(
      advanceLocalWatch(watch, () => {
        expect(() => writer.exec("UPDATE watches SET status='disabled'")).toThrow(/locked|busy/i);
      }),
    ).toBe(true);
  } finally {
    writer.close();
  }
  for (const field of ["id", "status", "placement", "provider", "resourceRef"]) {
    expect(isActiveGeneration(watch, { ...watch, [field]: "other" })).toBe(false);
  }
  setWatchStateError(watch, "WATCH_STATE_UNBOUND");
  setWatchStateError(watch, "WATCH_STATE_IO");
  expect(getWatch(watch.id)?.lastErrorCode).toBe("WATCH_STATE_UNBOUND");
  const disabled = updateWatchStatus(input.id, "disabled");
  setWatchStateError(disabled, null);
  expect(getWatch(watch.id)?.lastErrorCode).toBe("WATCH_STATE_UNBOUND");
});

it("never emits the previous lifecycle's delta after remove and recreate", async () => {
  const first = upsertWatch(input);
  expect((await runner.tick()).errors).toBe(0);
  expect(await removeWatch(first.id)).toBe(true);
  const next = upsertWatch(input);
  current = reading(1);
  expect((await runner.tick()).errors).toBe(0);
  expect(sent).toEqual([]);
  expect(next.createdAt).toBeGreaterThan(first.createdAt);
  current = reading(1, 2);
  await runner.tick();
  await runner.tick();
  expect(sent).toEqual([2]);
});

for (const layout of ["single", "nested", "both"] as const) {
  it(`preserves proven history without replay across interruption, retry and revival (${layout})`, async () => {
    const watch = upsertWatch(input);
    const dir = join(root, "watch-local");
    mkdirSync(join(dir, "watch-local"), { recursive: true });
    const single = join(dir, watch.id + ".json");
    const nested = join(dir, "watch-local", watch.id + ".json");
    const original = JSON.stringify(reading(1));
    if (layout !== "nested") writeFileSync(single, layout === "both" ? JSON.stringify(reading(2)) : original);
    if (layout !== "single") writeFileSync(nested, original);
    current = reading(1, 2);
    expect((await runner.tick()).errors).toBe(1);
    expect(sent).toEqual([]);
    expect(getWatch(watch.id)?.lastErrorCode).toBe("WATCH_STATE_UNBOUND");
    const plan = inspectLocalWatchState(watch, root);
    expect(plan.status).toBe(layout === "both" ? "conflict" : "unbound");
    const bind = () => reconcileLocalWatchState(watch, root, plan.sources, layout === "single" ? "single" : "nested");
    bind();
    await runner.stop();
    await runner.start();
    expect((await runner.tick()).errors).toBe(0);
    expect(sent).toEqual([2]);
    expect(getWatch(watch.id)?.lastErrorCode).toBeNull();
    bind();
    const edited = upsertWatch({ ...input, name: "new name" });
    expect(edited.createdAt).toBe(watch.createdAt);
    expect((await runner.tick()).eventsPublished).toBe(0);
    expect(readFileSync(layout === "single" ? single : nested, "utf8")).toBe(original);
    if (layout === "both") expect(readFileSync(single, "utf8")).toBe(JSON.stringify(reading(2)));
    expect(await removeWatch(watch.id)).toBe(true);
    const revived = upsertWatch(input);
    expect(openLocalWatchState(revived, root).previous).toBeNull();
    expect(openLocalWatchState(watch, root).previous).toEqual(reading(1, 2));
    current = reading(1, 2, 3);
    expect((await runner.tick()).eventsPublished).toBe(0);
    current = reading(1, 2, 3, 4);
    expect((await runner.tick()).eventsPublished).toBe(1);
    expect(sent).toEqual([2, 4]);
  });
}

it("stops an old publication batch and delivery mark on recreation", async () => {
  const first = upsertWatch(input);
  await runner.tick();
  current = reading(1, 2);
  onPublish = () => {
    deleteWatch(input.id);
    upsertWatch(input);
  };
  expect((await runner.tick()).errors).toBe(0);
  expect(sent).toEqual([1]);
  expect(getWatch(input.id)?.createdAt).toBeGreaterThan(first.createdAt);
  expect(getWatch(input.id)?.lastEventAt).toBeNull();
  expect((await runner.tick()).eventsPublished).toBe(0);
});

it("does not commit an old reading over a revived ID, even when the clock went backwards", async () => {
  upsertWatch(input);
  const future = Date.now() + 60_000;
  getDb().prepare("UPDATE watches SET created_at = ? WHERE id = ?").run(future, input.id);
  const old = getWatch(input.id)!;
  expect((await runner.tick()).errors).toBe(0);
  current = reading(1);
  onRead = () => {
    deleteWatch(input.id);
    upsertWatch(input);
  };
  expect((await runner.tick()).errors).toBe(0);
  onRead = undefined;
  const revived = getWatch(input.id)!;
  expect(revived.createdAt).toBe(future + 1);
  expect(openLocalWatchState(old, root).previous).toEqual(reading());
  expect(openLocalWatchState(revived, root).previous).toBeNull();
  expect((await runner.tick()).errors).toBe(0);
  expect(sent).toEqual([]);
});

it("rejects a stale generation or edit inside the SQLite lock and fences poll health", () => {
  const watch = upsertWatch(input);
  const stale = { ...watch, createdAt: watch.createdAt - 1 };
  const edited = { ...watch, updatedAt: watch.updatedAt - 1 };
  for (const candidate of [stale, edited]) {
    expect(
      advanceLocalWatch(candidate, () => {
        throw new Error("unexpected commit");
      }),
    ).toBe(false);
    setWatchStateError(candidate, "WATCH_STATE_UNBOUND");
    expect(getWatch(watch.id)?.lastErrorCode).toBeNull();
  }
  setWatchStateError(watch, "WATCH_STATE_UNBOUND");
  expect(getWatch(watch.id)?.lastErrorCode).toBe("WATCH_STATE_UNBOUND");
});

for (const action of ["remove", "stop", "timeout"] as const) {
  it(`rejects success after ${action} during the last built-in GitHub call with real DB history`, async () => {
    await runner.stop();
    const watch = upsertWatch({ ...input, eventTypes: [...input.eventTypes, "pull_request_comment.created"] });
    const initial = { ...reading(), comments: {} };
    openLocalWatchState(watch, root).advance(initial);
    const ghExecutable = join(root, "gh");
    // Only the last API call waits. It returns a valid response, even on TERM.
    writeFileSync(
      ghExecutable,
      `#!/usr/bin/perl
use strict;
use FindBin;
chdir $FindBin::Bin or die;
${perlWatchMarker}
sub finish { mark("late"); print "[]"; exit 0; }
if ($ARGV[0] eq "pr") { print '[{"number":1}]'; exit 0; }
if ($ARGV[0] eq "api" && $ARGV[1] =~ m{/pulls/comments}) {
  alarm 8;
  $SIG{TERM} = sub { finish(); };
  mark("ready");
  while (!-e "release") { select(undef,undef,undef,0.01); }
  finish();
}
print "[]";
`,
      { mode: 0o700 },
    );
    runner = new LocalWatchRunner({
      stateDir: root,
      ghExecutable,
      ghTimeoutMs: action === "timeout" ? 800 : 6000,
      publish: async (_, payload) => {
        sent.push(Number(payload.payload.number));
      },
    });
    await runner.start();
    const poll = runner.tick();
    try {
      for (let n = 0; n < 300 && !existsSync(join(root, "ready")); n++) await delay(5);
      const pid = readReadyPid(root);
      if (action === "remove") {
        expect(await removeWatch(watch.id)).toBe(true);
        const revived = upsertWatch(input);
        expect(revived.createdAt).toBeGreaterThan(watch.createdAt);
        writeFileSync(join(root, "release"), "");
      } else if (action === "stop") {
        const stopping = runner.stop();
        await runner.start();
        expect((await runner.tick()).watchesScanned).toBe(0);
        await stopping;
      }
      expect(await poll).toEqual({ watchesScanned: 1, eventsPublished: 0, errors: action === "timeout" ? 1 : 0 });
      expect(existsSync(join(root, "late"))).toBe(true);
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(sent).toEqual([]);
      expect(openLocalWatchState(watch, root).previous).toEqual(initial);
      const live = getWatch(input.id)!;
      expect(live.lastEventAt).toBeNull();
      expect(live.lastErrorCode).toBeNull();
      if (action === "remove") {
        expect(openLocalWatchState(live, root).previous).toBeNull();
        expect(await runner.tick()).toEqual({ watchesScanned: 1, eventsPublished: 0, errors: 0 });
        expect(openLocalWatchState(live, root).previous?.pullRequests["1"]).toBeDefined();
      }
    } finally {
      writeFileSync(join(root, "release"), "");
      await runner.stop();
      await poll;
    }
  }, 12000);
}
