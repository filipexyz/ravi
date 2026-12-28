/** The root is always RAVI_STATE_DIR. Only this module appends watch-local. */
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { getRaviStateDir } from "../utils/paths.js";
import type { LocalWatchSnapshot } from "./local-events.js";
import type { WatchRecord } from "./types.js";

type Generation = Pick<WatchRecord, "id" | "createdAt">;
const identity = z.strictObject({ id: z.string().regex(/^[a-zA-Z0-9_-]+$/), createdAt: z.int().nonnegative() });
const MAX_BYTES = 8 * 1024 * 1024;
const optionalText = z.string().optional();
const pr = z.strictObject({
  number: z.int().positive(),
  title: z.string(),
  url: z.string(),
  draft: z.boolean(),
  headSha: optionalText,
  headRefName: optionalText,
  baseRefName: optionalText,
  baseSha: optionalText,
  mergeable: z.enum(["MERGEABLE", "CONFLICTING"]).optional(),
});
const run = z.strictObject({
  id: z.int().positive(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  branch: optionalText,
  headSha: optionalText,
  url: optionalText,
});
const snapshotSchema = z.strictObject({
  version: z.literal(1),
  pullRequests: z
    .record(z.string(), pr)
    .refine((rows) => Object.entries(rows).every(([key, row]) => key === String(row.number))),
  workflowRuns: z
    .record(z.string(), run)
    .refine((rows) => Object.entries(rows).every(([key, row]) => key === String(row.id))),
  comments: z.record(z.string().regex(/^(issue|review):[0-9]+$/), z.strictObject({ updatedAt: z.string() })).optional(),
  mergeableTracked: z.literal(true).optional(),
});
const digest = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();
const sources = z.strictObject({ single: digest, nested: digest });
const record = z
  .strictObject({
    version: z.literal(2),
    generation: identity,
    sources,
    origin: z.enum(["single", "nested", "fresh"]),
    snapshot: snapshotSchema.nullable(),
  })
  .refine((value) => value.origin === "fresh" || (value.sources[value.origin] !== null && value.snapshot !== null));
type State = z.infer<typeof record>;

export function localWatchStateDir(root = getRaviStateDir()): string {
  const dir = join(root, "watch-local");
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("WATCH_STATE_UNSAFE_DIRECTORY");
  return dir;
}

function generation({ id, createdAt }: Generation) {
  return identity.parse({ id, createdAt });
}

export function localWatchSnapshotPath(watch: Generation, root?: string): string {
  const { id, createdAt } = generation(watch);
  return join(localWatchStateDir(root), `${id}.${createdAt}.json`);
}

function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("WATCH_STATE_UNSAFE_FILE");
  if (stat.size > MAX_BYTES) throw new Error("WATCH_STATE_OVERSIZE");
  const bytes = readFileSync(path);
  return { sha: createHash("sha256").update(bytes).digest("hex"), bytes };
}

function decode<T>(bytes: Buffer, schema: z.ZodType<T>): T {
  // Do not log parse errors with excerpts of a private repository's snapshot.
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    // no-cause: Invalid JSON diagnostics may contain private repository data.
    throw new Error("WATCH_STATE_INVALID");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("WATCH_STATE_INVALID");
  return parsed.data;
}

function legacy(id: string, root?: string) {
  const file = identity.shape.id.parse(id) + ".json";
  const dir = localWatchStateDir(root);
  const single = read(join(dir, file));
  const nested = read(join(localWatchStateDir(dir), file));
  return { single, nested, hashes: { single: single?.sha ?? null, nested: nested?.sha ?? null } };
}

function checkSources(a: State["sources"], b: State["sources"]) {
  if (a.single !== b.single || a.nested !== b.nested) throw new Error("WATCH_STATE_SOURCES_CHANGED");
}

function persist(state: State, root: string | undefined, initial: boolean) {
  const target = localWatchSnapshotPath(state.generation, root);
  mkdirSync(localWatchStateDir(root), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  const data = JSON.stringify(record.parse(state)) + "\n";
  if (Buffer.byteLength(data) > MAX_BYTES) throw new Error("WATCH_STATE_OVERSIZE");
  writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
  try {
    // Import is create-only. A retry must never replace a cursor advanced by a tick.
    if (initial) linkSync(temp, target);
    else renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

function load(watch: Generation, root?: string) {
  const file = read(localWatchSnapshotPath(watch, root));
  if (!file) return null;
  const state = decode(file.bytes, record);
  if (state.generation.id !== watch.id || state.generation.createdAt !== watch.createdAt)
    throw new Error("WATCH_STATE_GENERATION_MISMATCH");
  return { state, sha: file.sha };
}

/** Metadata only. Do not traverse unknown directories or expose arbitrary filenames. */
export function inventoryLocalWatchState(root: string) {
  const single = localWatchStateDir(root);
  return [single, localWatchStateDir(single)].map((dir, index) => {
    const files = [];
    let other = 0;
    if (lstatSync(dir, { throwIfNoEntry: false })) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!index && entry.isDirectory() && entry.name === "watch-local") continue;
        const match = /^([a-zA-Z0-9_-]+)(?:\.(\d+))?\.json$/.exec(entry.name);
        if (!match || !entry.isFile()) {
          other++;
          continue;
        }
        const { size, mtimeMs } = lstatSync(join(dir, entry.name));
        files.push({ id: match[1], createdAt: match[2] ?? null, size, mtimeMs });
      }
    }
    return { location: index ? "nested" : "single", files, other };
  });
}

/** Raw v1 files have no birth identity. Neither filename nor mtime proves ownership. */
export function inspectLocalWatchState(watch: Generation, root: string) {
  const current = load(watch, root);
  const { hashes } = legacy(watch.id, root);
  if (current) checkSources(current.state.sources, hashes);
  return {
    generation: generation(watch),
    sources: hashes,
    status: current
      ? "bound"
      : hashes.single && hashes.nested && hashes.single !== hashes.nested
        ? "conflict"
        : hashes.single || hashes.nested
          ? "unbound"
          : "empty",
  };
}

export function reconcileLocalWatchState(
  watch: Generation,
  root: string,
  expected: State["sources"],
  origin: State["origin"],
) {
  const owner = generation(watch);
  const files = legacy(owner.id, root);
  checkSources(sources.parse(expected), files.hashes);
  const current = load(watch, root);
  if (current) {
    checkSources(current.state.sources, files.hashes);
    if (current.state.origin !== origin) throw new Error("WATCH_STATE_ALREADY_BOUND");
    return;
  }
  const selected = origin === "fresh" ? null : files[origin];
  if (!selected && origin !== "fresh") throw new Error("WATCH_STATE_SOURCE_MISSING");
  const snapshot = selected ? decode(selected.bytes, snapshotSchema) : null;
  persist({ version: 2, generation: owner, sources: files.hashes, origin, snapshot }, root, true);
}

/** Called before a new row becomes visible. Every existing v1 file predates it. */
export function beginLocalWatchGeneration(watch: Generation, root = getRaviStateDir()) {
  const info = inspectLocalWatchState(watch, root);
  if (info.status === "bound") {
    // Interrupted between creation of the marker and SQLite commit.
    const existing = load(watch, root)?.state;
    if (existing?.origin === "fresh" && existing.snapshot === null) return;
    throw new Error("WATCH_STATE_GENERATION_COLLISION");
  }
  if (info.status !== "empty") reconcileLocalWatchState(watch, root, info.sources, "fresh");
}

export function watchStateErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const code = /^WATCH_STATE_[A-Z_]+(?=:|$)/.exec(message)?.[0];
  return code ?? "WATCH_STATE_IO";
}

/** Probe the exact poll cursor, including before the first tick. Never bind or advance it.
 * A persisted pause requires a successful poll, even if the files are now readable. */
export function localWatchPauseCode(watch: Generation & Pick<WatchRecord, "lastErrorCode">): string | null {
  if (watch.lastErrorCode?.startsWith("WATCH_STATE_")) return watchStateErrorCode(watch.lastErrorCode);
  try {
    openLocalWatchState(watch);
    return null;
  } catch (error) {
    return watchStateErrorCode(error);
  }
}

export function openLocalWatchState(watch: Generation, root = getRaviStateDir()) {
  const owner = generation(watch);
  const current = load(owner, root);
  const { hashes } = legacy(owner.id, root);
  if (current) checkSources(current.state.sources, hashes);
  else if (hashes.single || hashes.nested) throw new Error("WATCH_STATE_UNBOUND: see watch RUNBOOK before polling");
  return {
    previous: current?.state.snapshot ?? null,
    advance(snapshot: LocalWatchSnapshot) {
      checkSources(hashes, legacy(owner.id, root).hashes);
      if (read(localWatchSnapshotPath(owner, root))?.sha !== current?.sha) throw new Error("WATCH_STATE_ADVANCED");
      persist(
        {
          version: 2,
          generation: owner,
          sources: hashes,
          origin: current?.state.origin ?? "fresh",
          snapshot,
        },
        root,
        !current,
      );
    },
  };
}
