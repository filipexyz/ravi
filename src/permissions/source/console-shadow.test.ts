import { describe, expect, it } from "bun:test";
import type { ContextCapability } from "../../router/router-db.js";
import { capabilitySetHash } from "./canonical.js";
import { type ConsoleShadowDeps, type ShadowRecord, shadowRecordFor, withConsoleShadow } from "./console-shadow.js";
import type { AccessDecision, PermissionSource, PersonTurnQuery, SnapshotAnyQuery } from "./types.js";

const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  source: "test",
});

const TODAY = [cap("use", "tool", "Bash"), cap("execute", "group", "sessions")];
const CEILING = [...TODAY, cap("execute", "group", "apps")];

function localSource(capabilities: ContextCapability[] = TODAY): PermissionSource & { calls: number } {
  const source = {
    kind: "local" as const,
    calls: 0,
    ownerPresence: () => ({ kind: "no_owner" as const, blockedOwnerCount: 0 }),
    decide(query: PersonTurnQuery | SnapshotAnyQuery): unknown {
      source.calls += 1;
      if (query.kind === "snapshot-any") {
        return { kind: "local", query, allowed: true, matched: null, hash: "snap", decidedAt: 1 };
      }
      const decision: AccessDecision = {
        kind: "local",
        query,
        capabilities,
        ceiling: CEILING,
        sources: ["test"],
        hash: capabilitySetHash(capabilities),
        ceilingHash: capabilitySetHash(CEILING),
        issuance: { metadata: { actorType: "contact" } },
        decidedAt: 1,
      };
      return decision;
    },
    status: () => ({ kind: "local" as const, reads: 0, failures: 0, lastReadAt: null, lastFailure: null }),
  };
  return source as unknown as PermissionSource & { calls: number };
}

const keyOf = (entry: ContextCapability) => `${entry.permission}:${entry.objectType}:${entry.objectId}`;
const covers = (set: readonly ContextCapability[], entry: ContextCapability) =>
  set.some((held) => keyOf(held) === keyOf(entry));

function deps(overrides: Partial<ConsoleShadowDeps> = {}): ConsoleShadowDeps & { records: ShadowRecord[] } {
  const records: ShadowRecord[] = [];
  return {
    records,
    simulate: () => ({ kind: "decided", capabilities: TODAY, linked: true, documentVersion: 7, documentEpoch: 2 }),
    record: (entry) => records.push(entry),
    covers,
    now: () => 1_000,
    ...overrides,
  };
}

const liveTurn: PersonTurnQuery = {
  kind: "person-turn",
  agentId: "main",
  contactId: "c1",
  chatId: "chat-1",
  turn: { prompt: "oi" },
};

describe("withConsoleShadow", () => {
  it("records an equal decision when the Console would give the same", () => {
    const d = deps();
    const source = withConsoleShadow(localSource(), d);
    const decision = source.decide(liveTurn);
    expect(decision.capabilities).toEqual(TODAY);
    expect(d.records).toHaveLength(1);
    expect(d.records[0]).toMatchObject({
      point: "person-turn",
      agentId: "main",
      contactId: "c1",
      chatId: "chat-1",
      outcome: "equal",
      linked: true,
      gains: [],
      losses: [],
      documentVersion: 7,
      at: 1_000,
    });
  });

  it("records gains and losses when the Console would differ, and still applies the local decision", () => {
    const d = deps({
      simulate: () => ({
        kind: "decided",
        capabilities: [cap("use", "tool", "Bash"), cap("execute", "group", "apps")],
        linked: true,
        documentVersion: 7,
        documentEpoch: 2,
      }),
    });
    const inner = localSource();
    const source = withConsoleShadow(inner, d);
    const decision = source.decide(liveTurn);
    // The applied decision is the local one, untouched: the simulated set never reaches the caller.
    expect(decision.capabilities).toEqual(TODAY);
    expect(decision.hash).toBe(capabilitySetHash(TODAY));
    expect(inner.calls).toBe(1);
    expect(d.records[0]?.outcome).toBe("diverges");
    expect(d.records[0]?.gains).toEqual(["execute:group:apps"]);
    expect(d.records[0]?.losses).toEqual(["execute:group:sessions"]);
    expect(d.records[0]?.consoleHash).not.toBe(d.records[0]?.localHash);
  });

  it("records no_document when the daemon holds no valid document", () => {
    const d = deps({ simulate: () => ({ kind: "no_document" }) });
    withConsoleShadow(localSource(), d).decide(liveTurn);
    expect(d.records[0]).toMatchObject({
      outcome: "no_document",
      consoleHash: null,
      linked: null,
      documentVersion: null,
    });
  });

  it("an unlinked person gets nothing from the Console: every grant of today is a loss", () => {
    const d = deps({
      simulate: () => ({ kind: "decided", capabilities: [], linked: false, documentVersion: 3, documentEpoch: 1 }),
    });
    withConsoleShadow(localSource(), d).decide(liveTurn);
    expect(d.records[0]?.linked).toBe(false);
    expect(d.records[0]?.losses).toEqual(["execute:group:sessions", "use:tool:Bash"]);
    expect(d.records[0]?.gains).toEqual([]);
  });

  it("a failing simulation changes nothing and records nothing", () => {
    const d = deps({
      simulate: () => {
        throw new Error("no reader");
      },
    });
    const decision = withConsoleShadow(localSource(), d).decide(liveTurn);
    expect(decision.capabilities).toEqual(TODAY);
    expect(d.records).toHaveLength(0);
  });

  it("a failing write of the record changes nothing", () => {
    const d = deps({
      record: () => {
        throw new Error("disk full");
      },
    });
    const decision = withConsoleShadow(localSource(), d).decide(liveTurn);
    expect(decision.capabilities).toEqual(TODAY);
  });

  it("a local failure propagates exactly as without the shadow, and nothing is simulated", () => {
    let simulated = 0;
    const failing = localSource();
    failing.decide = (() => {
      throw new Error("AUTHORITY_UNAVAILABLE");
    }) as PermissionSource["decide"];
    const source = withConsoleShadow(
      failing,
      deps({
        simulate: () => {
          simulated += 1;
          return { kind: "no_document" };
        },
      }),
    );
    expect(() => source.decide(liveTurn)).toThrow("AUTHORITY_UNAVAILABLE");
    expect(simulated).toBe(0);
  });

  it("a question without a turn (report, replay) is not recorded", () => {
    const d = deps();
    const { turn: _turn, ...withoutTurn } = liveTurn;
    withConsoleShadow(localSource(), d).decide(withoutTurn);
    expect(d.records).toHaveLength(0);
  });

  it("snapshot questions pass through untouched and are not recorded", () => {
    const d = deps();
    const query: SnapshotAnyQuery = { kind: "snapshot-any", capabilities: TODAY, candidates: [] };
    const decision = withConsoleShadow(localSource(), d).decide(query);
    expect(decision.hash).toBe("snap");
    expect(d.records).toHaveLength(0);
  });

  it("a capability withheld by a deny of this turn is not counted as a loss", () => {
    const withDeny = [...TODAY, cap("deny_use", "tool", "Bash")];
    const record = shadowRecordFor(
      liveTurn,
      { ...(localSource(withDeny).decide(liveTurn) as AccessDecision) },
      { kind: "decided", capabilities: [], linked: true, documentVersion: 1, documentEpoch: 1 },
      { covers: (set, entry) => covers(set, entry) && !set.some((e) => e.permission === `deny_${entry.permission}`) },
      5,
    );
    expect(record.losses).toEqual(["execute:group:sessions"]);
  });
});

describe("comparison by probes (the wildcard that hides an exception)", () => {
  it("a Bash exception on one side under the same wildcard is a gain, never equal", async () => {
    const { capabilitySetCovers } = await import("../delegation.js");
    const realCovers = (set: readonly ContextCapability[], entry: ContextCapability) =>
      capabilitySetCovers([...set], [entry]);
    const today = [cap("use", "tool", "*"), cap("deny_use", "tool", "Bash")];
    const local = localSource(today).decide(liveTurn) as AccessDecision;
    const record = shadowRecordFor(
      liveTurn,
      local,
      { kind: "decided", capabilities: [cap("use", "tool", "*")], linked: true, documentVersion: 1, documentEpoch: 1 },
      { covers: realCovers },
      5,
    );
    expect(record.outcome).toBe("diverges");
    expect(record.gains).toEqual(["use:tool:Bash"]);
    expect(record.losses).toEqual([]);
  });

  it("the same exception on both sides is equal", async () => {
    const { capabilitySetCovers } = await import("../delegation.js");
    const realCovers = (set: readonly ContextCapability[], entry: ContextCapability) =>
      capabilitySetCovers([...set], [entry]);
    const both = [cap("use", "tool", "*"), cap("deny_use", "tool", "Bash")];
    const record = shadowRecordFor(
      liveTurn,
      localSource(both).decide(liveTurn) as AccessDecision,
      { kind: "decided", capabilities: both, linked: true, documentVersion: 1, documentEpoch: 1 },
      { covers: realCovers },
      5,
    );
    expect(record.outcome).toBe("equal");
  });
});
