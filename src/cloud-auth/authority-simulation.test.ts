import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ContextCapability } from "../router/router-db.js";
import type { ShadowRecord } from "../permissions/source/console-shadow.js";
import type { AuthorityDocument } from "./authority-document.js";
import {
  SHADOW_LOG_MAX_BYTES,
  SHADOW_QUEUE_MAX,
  createShadowWriter,
  appendShadowLines,
  consoleTurnCapabilities,
  readShadowRecords,
  shadowLogPath,
  simulateConsoleTurn,
  summarizeShadow,
} from "./authority-simulation.js";

function cap(spec: string): ContextCapability {
  const [permission, objectType, objectId] = spec.split(":");
  return { permission: permission!, objectType: objectType!, objectId: objectId!, source: "test" };
}

function document(people: Array<{ contactId: string; actions: string[] }>): AuthorityDocument {
  return {
    jws: "x",
    kid: "k",
    installationId: "inst",
    organizationId: "org",
    version: 9,
    epoch: 3,
    issuedAt: 0,
    expiresAt: 0,
    contentHash: "h",
    content: {
      typ: "ravi.authority",
      v: 1,
      installationId: "inst",
      organizationId: "org",
      people: people.map((person) => ({
        contactId: person.contactId,
        consoleUserId: `user-${person.contactId}`,
        platformIdentities: {},
        actions: person.actions,
      })),
      agents: [],
      surfaces: [],
    },
  };
}

function record(overrides: Partial<ShadowRecord> = {}): ShadowRecord {
  return {
    at: 1,
    point: "person-turn",
    agentId: "main",
    contactId: "c1",
    chatId: "chat",
    localHash: "l",
    consoleHash: "c",
    outcome: "equal",
    linked: true,
    gains: [],
    losses: [],
    documentVersion: 9,
    ...overrides,
  };
}

describe("consoleTurnCapabilities", () => {
  const ceiling = [cap("execute:group:sessions"), cap("use:tool:Bash")];

  test("an unlinked person gets nothing", () => {
    expect(consoleTurnCapabilities(document([]), "c1", ceiling)).toEqual({ capabilities: [], linked: false });
  });

  test("a linked person gets their actions cut by the agent's ceiling", () => {
    const result = consoleTurnCapabilities(
      document([{ contactId: "c1", actions: ["ravi.sessions.manage"] }]),
      "c1",
      ceiling,
    );
    expect(result.linked).toBe(true);
    // Nothing beyond the ceiling: every capability the Console gives is covered by what the agent carries.
    for (const entry of result.capabilities) {
      expect(ceiling.some((c) => c.permission === entry.permission && c.objectType === entry.objectType)).toBe(true);
    }
  });

  test("no document is no_document, never an empty grant", () => {
    expect(simulateConsoleTurn(null, { contactId: "c1", ceiling })).toEqual({ kind: "no_document" });
    const decided = simulateConsoleTurn(document([]), { contactId: "c1", ceiling });
    expect(decided).toMatchObject({ kind: "decided", linked: false, documentVersion: 9, documentEpoch: 3 });
  });
});

describe("shadow log", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ravi-shadow-"));
    env = { ...process.env, RAVI_STATE_DIR: dir };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("appends records readable only by the owner and reads them back", async () => {
    await appendShadowLines([record({ at: 1 })], env);
    await appendShadowLines([record({ at: 2, outcome: "diverges", gains: ["a"] })], env);
    expect(statSync(shadowLogPath(env)).mode & 0o777).toBe(0o600);
    const read = readShadowRecords(env);
    expect(read.unreadable).toBe(0);
    expect(read.records.map((r) => r.at)).toEqual([1, 2]);
  });

  test("rotates past the cap and keeps one old copy", async () => {
    await appendShadowLines([record({ at: 1 })], env);
    writeFileSync(shadowLogPath(env), "x".repeat(SHADOW_LOG_MAX_BYTES));
    await appendShadowLines([record({ at: 2 })], env);
    const read = readShadowRecords(env);
    // The rotated copy is the oversized line (unreadable) and the new file has the fresh record.
    expect(read.records.map((r) => r.at)).toEqual([2]);
    expect(read.unreadable).toBe(1);
  });

  test("a line that does not parse is counted, not read", async () => {
    await appendShadowLines([record({ at: 1 })], env);
    appendFileSync(shadowLogPath(env), "{not json}\n");
    appendFileSync(shadowLogPath(env), `${JSON.stringify({ at: 2 })}\n`);
    const read = readShadowRecords(env);
    expect(read.records).toHaveLength(1);
    expect(read.unreadable).toBe(2);
  });
});

describe("summarizeShadow", () => {
  test("counts outcomes and keeps the latest record per person, agent and chat, diverging first", () => {
    const summary = summarizeShadow({
      records: [
        record({ at: 1, contactId: "a", outcome: "diverges", gains: ["g1"] }),
        record({ at: 5, contactId: "a", outcome: "equal" }),
        record({ at: 3, contactId: "b", outcome: "diverges", losses: ["l1"] }),
        record({ at: 4, contactId: "c", outcome: "no_document", linked: null, consoleHash: null }),
      ],
      unreadable: 0,
    });
    expect(summary).toMatchObject({ decisions: 4, equal: 1, diverges: 2, noDocument: 1, since: 1, until: 5 });
    expect(summary.rows.map((row) => [row.contactId, row.lastOutcome, row.decisions])).toEqual([
      ["b", "diverges", 1],
      ["c", "no_document", 1],
      ["a", "equal", 2],
    ]);
    expect(summary.rows[0]?.losses).toEqual(["l1"]);
  });

  test("empty log", () => {
    expect(summarizeShadow({ records: [], unreadable: 0 })).toMatchObject({
      decisions: 0,
      since: null,
      until: null,
      rows: [],
    });
  });
});

describe("shadow writer (off the turn's path)", () => {
  /** A fake scheduler: keeps the callbacks, runs them only when the test says. */
  const fakeScheduler = () => {
    const pending: Array<() => void> = [];
    return {
      pending,
      schedule: (run: () => void) => void pending.push(run),
      async runAll() {
        while (pending.length > 0) {
          pending.shift()!();
          await new Promise((resolve) => setImmediate(resolve));
        }
      },
    };
  };

  test("enqueue never writes inline; one pending write turns a burst into one batch", async () => {
    const batches: unknown[][] = [];
    const s = fakeScheduler();
    const writer = createShadowWriter({
      append: async (e) => void batches.push([...e]),
      schedule: s.schedule,
      now: () => 9,
    });
    writer.enqueue(record({ at: 1 }));
    writer.enqueue(record({ at: 2 }));
    expect(batches).toHaveLength(0);
    expect(s.pending).toHaveLength(1);
    await s.runAll();
    expect(batches).toEqual([[record({ at: 1 }), record({ at: 2 })]]);
    expect(writer.status()).toMatchObject({ queued: 0, written: 2, failed: 0, dropped: 0 });
  });

  test("a persistent write failure (ENOSPC) drops and counts the batch and never schedules a retry", async () => {
    const s = fakeScheduler();
    let attempts = 0;
    const writer = createShadowWriter({
      append: async () => {
        attempts += 1;
        throw Object.assign(new Error("no space left on /some/local/path"), { code: "ENOSPC" });
      },
      schedule: s.schedule,
      now: () => 9,
    });
    writer.enqueue(record({ at: 1 }));
    await s.runAll();
    // The failure alone schedules nothing: no loop while the disk stays full.
    expect(s.pending).toHaveLength(0);
    expect(attempts).toBe(1);
    expect(writer.status()).toMatchObject({ failed: 1, written: 0, lastError: "ENOSPC" });
    // New traffic tries again, once per batch, still without a loop.
    writer.enqueue(record({ at: 2 }));
    writer.enqueue(record({ at: 3 }));
    expect(s.pending).toHaveLength(1);
    await s.runAll();
    expect(attempts).toBe(2);
    expect(s.pending).toHaveLength(0);
    expect(writer.status()).toMatchObject({ failed: 3, written: 0 });
  });

  test("after the disk recovers, the next write carries one gap line with the counts, then the records", async () => {
    const s = fakeScheduler();
    const batches: unknown[][] = [];
    let full = true;
    const writer = createShadowWriter({
      append: async (e) => {
        if (full) throw Object.assign(new Error("full"), { code: "ENOSPC" });
        batches.push([...e]);
      },
      schedule: s.schedule,
      now: () => 9,
    });
    writer.enqueue(record({ at: 1 }));
    await s.runAll();
    full = false;
    writer.enqueue(record({ at: 2 }));
    await s.runAll();
    expect(batches).toEqual([[{ type: "gap", at: 9, dropped: 0, failed: 1 }, record({ at: 2 })]]);
    // The gap is written once: a later batch does not repeat it.
    writer.enqueue(record({ at: 3 }));
    await s.runAll();
    expect(batches[1]).toEqual([record({ at: 3 })]);
  });

  test("past the bound, records are dropped and counted, and still only one write is pending", () => {
    const s = fakeScheduler();
    const writer = createShadowWriter({ append: async () => {}, schedule: s.schedule });
    for (let i = 0; i < SHADOW_QUEUE_MAX + 3; i += 1) writer.enqueue(record({ at: i }));
    expect(writer.status()).toMatchObject({ queued: SHADOW_QUEUE_MAX, dropped: 3 });
    expect(s.pending).toHaveLength(1);
  });

  test("gap lines on disk are counted as missing, not read as records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-shadow-gap-"));
    try {
      const env = { ...process.env, RAVI_STATE_DIR: dir };
      await appendShadowLines([{ type: "gap", at: 3, dropped: 2, failed: 1 }, record({ at: 4 })], env);
      const read = readShadowRecords(env);
      expect(read.records).toHaveLength(1);
      expect(read.gaps).toEqual({ dropped: 2, failed: 1 });
      expect(summarizeShadow(read).missing).toEqual({ dropped: 2, failed: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
