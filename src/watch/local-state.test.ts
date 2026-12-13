import { afterEach, beforeEach, expect, it } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalWatchSnapshot } from "./local-events.js";
import {
  beginLocalWatchGeneration,
  inspectLocalWatchState,
  inventoryLocalWatchState,
  localWatchSnapshotPath,
  openLocalWatchState,
  reconcileLocalWatchState,
} from "./local-state.js";

const watch = { id: "watch_1", createdAt: 100 };
const snapshot: LocalWatchSnapshot = {
  version: 1,
  pullRequests: { "1": { number: 1, title: "private", url: "", draft: false, mergeable: "CONFLICTING" } },
  workflowRuns: { "7": { id: 7, name: "ci", status: "queued", conclusion: null } },
  comments: { "issue:3": { updatedAt: "yesterday" } },
  mergeableTracked: true,
};
let root: string;
let dir: string;
let single: string;
let nested: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "watch-state-"));
  dir = join(root, "watch-local");
  single = join(dir, "watch_1.json");
  nested = join(dir, "watch-local", "watch_1.json");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("uses exactly one segment and rejects stale writers, truncated data and a copied generation", () => {
  expect(openLocalWatchState(watch, root).previous).toBeNull();
  expect(existsSync(dir)).toBe(false);
  openLocalWatchState(watch, root).advance(snapshot);
  const cursor = openLocalWatchState(watch, root);
  expect(cursor.previous).toEqual(snapshot);
  expect(readdirSync(dir)).toEqual(["watch_1.100.json"]);
  cursor.advance({ ...snapshot, comments: {} });
  expect(() => cursor.advance(snapshot)).toThrow("WATCH_STATE_ADVANCED");
  const other = { ...watch, createdAt: 101 };
  const target = localWatchSnapshotPath(other, root);
  copyFileSync(localWatchSnapshotPath(watch, root), target);
  expect(() => openLocalWatchState(other, root)).toThrow("GENERATION_MISMATCH");
  writeFileSync(target, "{");
  expect(() => openLocalWatchState(other, root)).toThrow("INVALID");
  expect(readFileSync(target, "utf8")).toBe("{");
});

it("inventory omits contents and preserves unidentified files and links", () => {
  expect(inventoryLocalWatchState(root).map((row) => row.files)).toEqual([[], []]);
  expect(existsSync(dir)).toBe(false);
  mkdirSync(join(dir, "watch-local"), { recursive: true });
  writeFileSync(nested, JSON.stringify(snapshot));
  writeFileSync(join(dir, "private.tmp"), "interrupted");
  symlinkSync(nested, single);
  const inventory = inventoryLocalWatchState(root);
  expect(JSON.stringify(inventory)).not.toContain("private");
  expect(inventory.map((row) => [row.files.length, row.other])).toEqual([
    [0, 2],
    [1, 0],
  ]);
  expect(() => openLocalWatchState(watch, root)).toThrow("UNSAFE_FILE");
  expect(() => openLocalWatchState({ ...watch, id: "../x" }, root)).toThrow();
});

it("does not treat invalid or incomplete v1 data as an empty baseline", () => {
  mkdirSync(dir);
  for (const invalid of [
    "{",
    "null",
    JSON.stringify({ ...snapshot, workflowRuns: [] }),
    JSON.stringify({ ...snapshot, pullRequests: { "2": snapshot.pullRequests["1"] } }),
  ]) {
    writeFileSync(single, invalid);
    const plan = inspectLocalWatchState(watch, root);
    expect(() => reconcileLocalWatchState(watch, root, plan.sources, "single")).toThrow("INVALID");
    expect(readFileSync(single, "utf8")).toEqual(invalid);
    expect(existsSync(localWatchSnapshotPath(watch, root))).toBe(false);
  }
});

it("pins both candidates, detects drift and never rolls an advanced generation back", () => {
  mkdirSync(join(dir, "watch-local"), { recursive: true });
  writeFileSync(single, JSON.stringify(snapshot));
  writeFileSync(nested, JSON.stringify({ ...snapshot, comments: {} }));
  const first = inspectLocalWatchState(watch, root);
  expect(first.status).toBe("conflict");
  expect(() => openLocalWatchState(watch, root)).toThrow("UNBOUND");
  writeFileSync(nested, JSON.stringify(snapshot));
  expect(() => reconcileLocalWatchState(watch, root, first.sources, "single")).toThrow("SOURCES_CHANGED");
  const plan = inspectLocalWatchState(watch, root);
  expect(plan.status).toBe("unbound");
  const retry = () => reconcileLocalWatchState(watch, root, plan.sources, "single");
  writeFileSync(localWatchSnapshotPath(watch, root) + ".interrupted.tmp", "{");
  retry();
  retry();
  expect(openLocalWatchState(watch, root).previous).toEqual(snapshot);
  openLocalWatchState(watch, root).advance({ ...snapshot, comments: {} });
  retry();
  expect(openLocalWatchState(watch, root).previous?.comments).toEqual({});
  expect(() => reconcileLocalWatchState(watch, root, plan.sources, "nested")).toThrow("ALREADY_BOUND");
  writeFileSync(nested, "{}");
  expect(() => openLocalWatchState(watch, root)).toThrow("SOURCES_CHANGED");
});

it("resumes after a fresh marker before row commit, but refuses a populated collision", () => {
  mkdirSync(dir);
  writeFileSync(single, JSON.stringify(snapshot));
  beginLocalWatchGeneration(watch, root);
  beginLocalWatchGeneration(watch, root);
  expect(openLocalWatchState(watch, root).previous).toBeNull();
  openLocalWatchState(watch, root).advance(snapshot);
  expect(() => beginLocalWatchGeneration(watch, root)).toThrow("COLLISION");
});

it("refuses source drift during a poll without overwriting the last good cursor", () => {
  mkdirSync(dir);
  writeFileSync(single, JSON.stringify(snapshot));
  const plan = inspectLocalWatchState(watch, root);
  reconcileLocalWatchState(watch, root, plan.sources, "single");
  const opened = openLocalWatchState(watch, root);
  const target = localWatchSnapshotPath(watch, root);
  const before = readFileSync(target);
  writeFileSync(single, "{}");
  expect(() => opened.advance({ ...snapshot, comments: {} })).toThrow("SOURCES_CHANGED");
  expect(readFileSync(target)).toEqual(before);
});

it("installs an initial cursor without clobbering a winner after the last existence check", () => {
  const slow = openLocalWatchState(watch, root);
  const winner = openLocalWatchState(watch, root);
  let won = false;
  // Interleave exactly at serialization, after the slow writer checked for an existing cursor.
  const delayed: LocalWatchSnapshot = {
    ...snapshot,
    get comments() {
      if (!won) {
        won = true;
        winner.advance({ ...snapshot, comments: {} });
      }
      return snapshot.comments;
    },
  };
  expect(() => slow.advance(delayed)).toThrow("EEXIST");
  expect(won).toBe(true);
  expect(openLocalWatchState(watch, root).previous?.comments).toEqual({});
  expect(readdirSync(dir)).toEqual(["watch_1.100.json"]);
});
