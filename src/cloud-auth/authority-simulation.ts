// The Console's answer for a person's turn, and the local log of the simulation (spec cloud/authority, slice 0).
//
// The answer is the same one the parity report gives (`authority-parity.ts`): a person linked in the document gets
// the capabilities of their Ravi actions cut by the agent's ceiling in that chat; anyone else gets nothing (mode
// `vinculado`). The log is a local JSON-lines file next to the stored document, readable only by the owner of the
// machine, capped in size: it is evidence for the cut, never an input to any decision.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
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

/** Append one record; rotate once the file passes the cap. Throws on a failed write (the shadow swallows it). */
export function appendShadowRecord(record: ShadowRecord, env: NodeJS.ProcessEnv = process.env): void {
  const path = shadowLogPath(env);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (existsSync(path) && statSync(path).size >= SHADOW_LOG_MAX_BYTES) renameSync(path, `${path}.1`);
  appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: FILE_MODE });
  chmodSync(path, FILE_MODE);
}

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
} {
  const path = shadowLogPath(env);
  const records: ShadowRecord[] = [];
  let unreadable = 0;
  for (const file of [`${path}.1`, path]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = recordSchema.safeParse(JSON.parse(line));
        if (parsed.success) records.push(parsed.data);
        else unreadable += 1;
      } catch (_error) {
        // no-cause: an unreadable line of the evidence log is counted as unreadable, not read.
        unreadable += 1;
      }
    }
  }
  return { records, unreadable };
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
  since: number | null;
  until: number | null;
  /** One row per person, agent and chat, with the latest record's gains and losses; diverging rows first. */
  rows: ShadowSummaryRow[];
};

export function summarizeShadow(input: { records: readonly ShadowRecord[]; unreadable: number }): ShadowSummary {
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
    since,
    until,
    rows: sorted,
  };
}
