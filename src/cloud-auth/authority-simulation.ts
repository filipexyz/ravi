// The Console's answer for a person's turn, and the local log of the simulation (spec cloud/authority, slice 0).
//
// The answer is the same one the parity report gives (`authority-parity.ts`): a person linked in the document gets
// the capabilities of their Ravi actions cut by the agent's ceiling in that chat; anyone else gets nothing (mode
// `vinculado`). The log is a local JSON-lines file next to the stored document, readable only by the owner of the
// machine, capped in size: it is evidence for the cut, never an input to any decision.

import { existsSync, readFileSync } from "node:fs";
import { appendFile, chmod, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { ContextCapability } from "../router/router-db.js";
import { buildEffectiveCapabilities } from "../permissions/delegation.js";
import type { ConsoleSimulatedDecision, ShadowRecord } from "../permissions/source/console-shadow.js";
import type { AuthorityDocument } from "./authority-document.js";
import { capabilitiesForActions } from "./authority-capabilities.js";
import { getCloudAuthDir } from "./storage.js";

/** Past this size the log moves to `.1` (one old copy kept) and a new one starts. */
export const SHADOW_LOG_MAX_BYTES = 2 * 1024 * 1024;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/** What the document gives this person with this agent in this chat. */
export function consoleTurnCapabilities(
  document: AuthorityDocument,
  contactId: string,
  ceiling: readonly ContextCapability[],
): { capabilities: ContextCapability[]; linked: boolean } {
  const person = document.content.people.find((entry) => entry.contactId === contactId);
  if (!person) return { capabilities: [], linked: false };
  return {
    capabilities: buildEffectiveCapabilities({
      agentCapabilities: [...ceiling],
      actorCapabilities: capabilitiesForActions(person.actions),
    }),
    linked: true,
  };
}

/** The simulated decision, or `no_document` when the daemon holds no valid document. */
export function simulateConsoleTurn(
  document: AuthorityDocument | null,
  input: { contactId: string; ceiling: readonly ContextCapability[] },
): ConsoleSimulatedDecision {
  if (!document) return { kind: "no_document" };
  const { capabilities, linked } = consoleTurnCapabilities(document, input.contactId, input.ceiling);
  return { kind: "decided", capabilities, linked, documentVersion: document.version, documentEpoch: document.epoch };
}

export function shadowLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getCloudAuthDir(env), "authority", "shadow.jsonl");
}

/**
 * Append lines to the log, asynchronously; rotate once the file passes the cap. The mode is made 0600 BEFORE the
 * append, so a failure never leaves a written line counted as lost. Throws on any failure.
 */
export async function appendShadowLines(
  entries: ReadonlyArray<ShadowRecord | ShadowGap>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (entries.length === 0) return;
  const path = shadowLogPath(env);
  await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
  const current = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (current && current.size >= SHADOW_LOG_MAX_BYTES) await rename(path, `${path}.1`);
  else if (current && (current.mode & 0o777) !== FILE_MODE) await chmod(path, FILE_MODE);
  await appendFile(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), { mode: FILE_MODE });
}

/**
 * The writer the daemon uses. The record is telemetry: losing lines is acceptable, holding the daemon is not.
 * - Records are queued in memory (bounded); a record that does not fit is dropped and counted.
 * - At most one write is pending at a time, started by new traffic after a short wait (`SHADOW_FLUSH_DELAY_MS`), so a
 *   burst becomes one batch. A failed write is never retried: the whole batch (and any gap line in it) is dropped and
 *   counted, and nothing is scheduled because of the failure. The next write that works first appends a `gap` line
 *   with the counts, so the log says where evidence is missing.
 * - All file I/O is asynchronous.
 */
export const SHADOW_QUEUE_MAX = 1000;
export const SHADOW_FLUSH_DELAY_MS = 1000;

export type ShadowWriterStatus = {
  queued: number;
  written: number;
  dropped: number;
  failed: number;
  /** The code of the last failed write (an errno such as `ENOSPC`), never the message with a local path. */
  lastError: string | null;
};

export type ShadowGap = {
  readonly type: "gap";
  readonly at: number;
  readonly dropped: number;
  readonly failed: number;
};

export function createShadowWriter(
  deps: {
    append?: (entries: ReadonlyArray<ShadowRecord | ShadowGap>) => Promise<void>;
    /** Run once after the delay. Returns nothing; the writer keeps at most one pending. */
    schedule?: (run: () => void, delayMs: number) => void;
    now?: () => number;
  } = {},
) {
  const append = deps.append ?? ((entries: ReadonlyArray<ShadowRecord | ShadowGap>) => appendShadowLines(entries));
  const schedule =
    deps.schedule ??
    ((run: () => void, delayMs: number) => {
      const timer = setTimeout(run, delayMs);
      timer.unref?.();
    });
  const now = deps.now ?? Date.now;
  let queue: ShadowRecord[] = [];
  const status: ShadowWriterStatus = { queued: 0, written: 0, dropped: 0, failed: 0, lastError: null };
  let pendingGap = { dropped: 0, failed: 0 };
  let pending = false;
  let writing = false;

  function request(): void {
    if (pending || writing || queue.length === 0) return;
    pending = true;
    schedule(() => {
      pending = false;
      void flush();
    }, SHADOW_FLUSH_DELAY_MS);
  }

  async function flush(): Promise<void> {
    if (writing || queue.length === 0) return;
    writing = true;
    const batch = queue;
    queue = [];
    status.queued = 0;
    const gap =
      pendingGap.dropped > 0 || pendingGap.failed > 0 ? { type: "gap" as const, at: now(), ...pendingGap } : null;
    try {
      await append(gap ? [gap, ...batch] : batch);
      status.written += batch.length;
      if (gap) pendingGap = { dropped: pendingGap.dropped - gap.dropped, failed: pendingGap.failed - gap.failed };
    } catch (error) {
      // no-cause: the batch is telemetry; it is dropped and counted, shown by `ravi authority shadow`, never retried.
      status.failed += batch.length;
      pendingGap = { ...pendingGap, failed: pendingGap.failed + batch.length };
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      status.lastError = typeof code === "string" ? code : error instanceof Error ? error.name : "unknown";
    } finally {
      writing = false;
      // Only records that arrived while writing start a new wait: a failure alone never schedules anything.
      request();
    }
  }

  return {
    enqueue(record: ShadowRecord): void {
      if (queue.length >= SHADOW_QUEUE_MAX) {
        status.dropped += 1;
        pendingGap = { ...pendingGap, dropped: pendingGap.dropped + 1 };
        return;
      }
      queue.push(record);
      status.queued = queue.length;
      request();
    },
    flush,
    status: (): ShadowWriterStatus => ({ ...status }),
  };
}

let sharedWriter: ReturnType<typeof createShadowWriter> | null = null;

/** The daemon's writer, created on first use. */
export function shadowWriter(): ReturnType<typeof createShadowWriter> {
  sharedWriter ??= createShadowWriter();
  return sharedWriter;
}

/** What this process's writer has done, or null when this process never wrote (a terminal CLI process). */
export function shadowWriterStatus(): ShadowWriterStatus | null {
  return sharedWriter?.status() ?? null;
}

const gapSchema = z.object({
  type: z.literal("gap"),
  at: z.number(),
  dropped: z.number(),
  failed: z.number(),
});

const recordSchema = z.object({
  at: z.number(),
  point: z.literal("person-turn"),
  agentId: z.string(),
  contactId: z.string(),
  chatId: z.string(),
  localHash: z.string(),
  consoleHash: z.string().nullable(),
  outcome: z.enum(["equal", "diverges", "no_document"]),
  linked: z.boolean().nullable(),
  gains: z.array(z.string()),
  losses: z.array(z.string()),
  documentVersion: z.number().nullable(),
});

/** The records of the current log (and the rotated copy), oldest first. Lines that do not parse are counted, not read. */
export function readShadowRecords(env: NodeJS.ProcessEnv = process.env): {
  records: ShadowRecord[];
  unreadable: number;
  /** Records the log says are missing: dropped by a full queue, or lost to a failed write. */
  gaps: { dropped: number; failed: number };
} {
  const path = shadowLogPath(env);
  const records: ShadowRecord[] = [];
  let unreadable = 0;
  const gaps = { dropped: 0, failed: 0 };
  for (const file of [`${path}.1`, path]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const value: unknown = JSON.parse(line);
        const gap = gapSchema.safeParse(value);
        if (gap.success) {
          gaps.dropped += gap.data.dropped;
          gaps.failed += gap.data.failed;
          continue;
        }
        const parsed = recordSchema.safeParse(value);
        if (parsed.success) records.push(parsed.data);
        else unreadable += 1;
      } catch (_error) {
        // no-cause: an unreadable line of the evidence log is counted as unreadable, not read.
        unreadable += 1;
      }
    }
  }
  return { records, unreadable, gaps };
}

export type ShadowSummaryRow = {
  agentId: string;
  contactId: string;
  chatId: string;
  decisions: number;
  lastAt: number;
  lastOutcome: ShadowRecord["outcome"];
  linked: boolean | null;
  gains: string[];
  losses: string[];
};

export type ShadowSummary = {
  decisions: number;
  equal: number;
  diverges: number;
  noDocument: number;
  unreadable: number;
  /** Records the log says are missing (see `ShadowGap`). */
  missing: { dropped: number; failed: number };
  since: number | null;
  until: number | null;
  /** One row per person, agent and chat, with the latest record's gains and losses; diverging rows first. */
  rows: ShadowSummaryRow[];
};

export function summarizeShadow(input: {
  records: readonly ShadowRecord[];
  unreadable: number;
  gaps?: { dropped: number; failed: number };
}): ShadowSummary {
  const rows = new Map<string, ShadowSummaryRow>();
  let equal = 0;
  let diverges = 0;
  let noDocument = 0;
  for (const record of input.records) {
    if (record.outcome === "equal") equal += 1;
    else if (record.outcome === "diverges") diverges += 1;
    else noDocument += 1;
    const id = `${record.contactId}\u0000${record.agentId}\u0000${record.chatId}`;
    const previous = rows.get(id);
    const latest = !previous || previous.lastAt <= record.at;
    rows.set(id, {
      agentId: record.agentId,
      contactId: record.contactId,
      chatId: record.chatId,
      decisions: (previous?.decisions ?? 0) + 1,
      lastAt: latest ? record.at : (previous?.lastAt ?? record.at),
      lastOutcome: latest ? record.outcome : (previous?.lastOutcome ?? record.outcome),
      linked: latest ? record.linked : (previous?.linked ?? record.linked),
      gains: latest ? [...record.gains] : (previous?.gains ?? []),
      losses: latest ? [...record.losses] : (previous?.losses ?? []),
    });
  }
  const order = { diverges: 0, no_document: 1, equal: 2 } as const;
  const sorted = [...rows.values()].sort((a, b) => order[a.lastOutcome] - order[b.lastOutcome] || b.lastAt - a.lastAt);
  let since: number | null = null;
  let until: number | null = null;
  for (const record of input.records) {
    if (since === null || record.at < since) since = record.at;
    if (until === null || record.at > until) until = record.at;
  }
  return {
    decisions: input.records.length,
    equal,
    diverges,
    noDocument,
    unreadable: input.unreadable,
    missing: input.gaps ?? { dropped: 0, failed: 0 },
    since,
    until,
    rows: sorted,
  };
}
