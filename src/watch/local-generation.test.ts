import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRouterDb, getDb } from "../router/router-db.js";
import type { LocalWatchSnapshot } from "./local-events.js";
import { LocalWatchRunner } from "./local-runner.js";
import { inspectLocalWatchState, openLocalWatchState, reconcileLocalWatchState } from "./local-state.js";
import { removeWatch } from "./operations.js";
import { deleteWatch, getWatch, upsertWatch } from "./watch-db.js";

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
      readSnapshot: () => {
        onRead?.();
        return current;
      },
      readDeparted: () => ({}),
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
    const plan = inspectLocalWatchState(watch, root);
    expect(plan.status).toBe(layout === "both" ? "conflict" : "unbound");
    const bind = () => reconcileLocalWatchState(watch, root, plan.sources, layout === "single" ? "single" : "nested");
    bind();
    await runner.stop();
    await runner.start();
    expect((await runner.tick()).errors).toBe(0);
    expect(sent).toEqual([2]);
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
