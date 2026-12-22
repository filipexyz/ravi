import { describe, expect, it } from "bun:test";
import type { ContextCapability } from "../../router/router-db.js";
import { canonicalCapabilityKeys, capabilitySetHash, capabilitySources } from "./canonical.js";
import { createLocalPermissionSource } from "./local.js";
import { canWithCapabilities } from "../capability-snapshot.js";
import { PermissionSourceError, type PersonTurnQuery } from "./types.js";

const query: PersonTurnQuery = { kind: "person-turn", agentId: "agent-a", contactId: "contact-1", chatId: "chat_1" };

const cap = (permission: string, objectType: string, objectId: string, source?: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  ...(source ? { source } : {}),
});

function sourceWith(today: ContextCapability[], ceiling: ContextCapability[] = [], calls: unknown[] = []) {
  return createLocalPermissionSource({
    turnAuthority(input) {
      calls.push(input);
      return { today, ceiling };
    },
    now: () => 1_000,
  });
}

describe("LocalPermissionSource", () => {
  it("returns exactly the capabilities the calculation of today returns, and the ceiling", () => {
    const today = [cap("use", "tool", "Bash", "agent-default"), cap("execute", "group", "pages", "contact-tag")];
    const ceiling = [cap("use", "tool", "*", "agent-identity")];
    const decision = sourceWith(today, ceiling).decide(query);
    expect(decision.kind).toBe("local");
    expect(decision.capabilities).toEqual(today);
    expect(decision.ceiling).toEqual(ceiling);
    expect(decision.query).toEqual(query);
    expect(decision.decidedAt).toBe(1_000);
  });

  it("passes the question to the calculation of today unchanged, with the optional fields only when set", () => {
    const calls: unknown[] = [];
    const source = sourceWith([], [], calls);
    source.decide(query);
    source.decide({ ...query, channel: "whatsapp", accountId: "main" });
    expect(calls).toEqual([
      { agentId: "agent-a", contactId: "contact-1", chatId: "chat_1" },
      { agentId: "agent-a", contactId: "contact-1", chatId: "chat_1", channel: "whatsapp", accountId: "main" },
    ]);
  });

  it("hashes the capability set, not the order, the repeats or the source label", () => {
    const a = [cap("use", "tool", "Bash", "x"), cap("read", "skills", "show", "y")];
    const b = [cap("read", "skills", "show"), cap("use", "tool", "Bash"), cap("use", "tool", "Bash", "z")];
    expect(capabilitySetHash(a)).toBe(capabilitySetHash(b));
    expect(capabilitySetHash(a)).not.toBe(capabilitySetHash([cap("use", "tool", "Bash")]));
    expect(canonicalCapabilityKeys(b)).toEqual(["read:skills:show", "use:tool:Bash"]);
    expect(sourceWith(a).decide(query).hash).toBe(capabilitySetHash(b));
  });

  it("says where the capabilities came from, sorted, with unlabeled ones named", () => {
    expect(capabilitySources([cap("a", "b", "c", "z"), cap("a", "b", "d", "m"), cap("a", "b", "e")])).toEqual([
      "m",
      "unlabeled",
      "z",
    ]);
    expect(sourceWith([cap("a", "b", "c", "z")]).decide(query).sources).toEqual(["z"]);
  });

  it("an empty answer is a real answer: chat-only person, hash of the empty set", () => {
    const decision = sourceWith([]).decide(query);
    expect(decision.capabilities).toEqual([]);
    expect(decision.hash).toBe(capabilitySetHash([]));
  });

  it("fails closed: a read that throws is AUTHORITY_UNAVAILABLE with the real cause, never an empty answer", () => {
    const boom = new Error("database is locked");
    const source = createLocalPermissionSource({
      turnAuthority() {
        throw boom;
      },
      now: () => 5,
    });
    let caught: unknown;
    try {
      source.decide(query);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PermissionSourceError);
    const failure = caught as PermissionSourceError;
    expect(failure.code).toBe("AUTHORITY_UNAVAILABLE");
    expect(failure.retryable).toBe(true);
    expect(failure.cause).toBe(boom);
    expect(failure.message).toContain("database is locked");
    expect(failure.message).toContain("ravi doctor");
    expect(source.status()).toEqual({
      kind: "local",
      reads: 0,
      failures: 1,
      lastReadAt: null,
      lastFailure: { code: "AUTHORITY_UNAVAILABLE", message: failure.message, at: 5 },
    });
  });

  it("fails closed on an answer that has no capability lists", () => {
    const source = createLocalPermissionSource({ turnAuthority: () => ({}) as never });
    expect(() => source.decide(query)).toThrow(PermissionSourceError);
    expect(source.status().failures).toBe(1);
  });

  it("refuses a malformed question without asking the calculation, and says it will never work", () => {
    const calls: unknown[] = [];
    const source = sourceWith([cap("use", "tool", "Bash")], [], calls);
    for (const bad of [
      { ...query, agentId: "" },
      { ...query, contactId: "  " },
      { ...query, chatId: "" },
      { ...query, kind: "batch" },
      null,
    ]) {
      let caught: unknown;
      try {
        source.decide(bad as never);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PermissionSourceError);
      expect((caught as PermissionSourceError).code).toBe("ACCESS_QUERY_INVALID");
      expect((caught as PermissionSourceError).retryable).toBe(false);
    }
    expect(calls).toEqual([]);
    expect(source.status().failures).toBe(5);
  });

  it("counts the reads that worked and remembers the last one", () => {
    let clock = 10;
    const source = createLocalPermissionSource({ turnAuthority: () => ({ today: [], ceiling: [] }), now: () => clock });
    expect(source.status()).toEqual({ kind: "local", reads: 0, failures: 0, lastReadAt: null, lastFailure: null });
    source.decide(query);
    clock = 20;
    source.decide(query);
    expect(source.status()).toMatchObject({ reads: 2, failures: 0, lastReadAt: 20 });
  });
});

describe("LocalPermissionSource, snapshot-any questions", () => {
  const source = createLocalPermissionSource({});
  const media = [
    { permission: "mutate", objectType: "media", objectId: "send" },
    { permission: "execute", objectType: "group", objectId: "media" },
  ];

  it("says yes with the first candidate the snapshot allows, and no when none is allowed", () => {
    const yes = source.decide({
      kind: "snapshot-any",
      capabilities: [cap("execute", "group", "media")],
      candidates: media,
    });
    expect(yes.allowed).toBe(true);
    expect(yes.matched).toEqual(media[1]);
    expect(yes.kind).toBe("local");
    expect(yes.hash).toBe(capabilitySetHash([cap("execute", "group", "media")]));

    const no = source.decide({
      kind: "snapshot-any",
      capabilities: [cap("read", "skills", "show")],
      candidates: media,
    });
    expect(no.allowed).toBe(false);
    expect(no.matched).toBeNull();
    expect(source.decide({ kind: "snapshot-any", capabilities: [], candidates: media }).allowed).toBe(false);
  });

  it("answers exactly what canWithCapabilities answers, across wildcards, the admin shortcut and deny entries", () => {
    const snapshots = [
      [],
      [cap("mutate", "media", "send")],
      [cap("mutate", "media", "*")],
      [cap("admin", "system", "*")],
      [cap("admin", "system", "*"), cap("deny_mutate", "media", "send")],
      [cap("admin", "system", "*"), cap("deny_mutate", "media", "*"), cap("mutate", "media", "send")],
      [cap("execute", "group", "*")],
      [cap("execute", "group", "media_send"), cap("deny_execute", "group", "media_send")],
      [cap("use", "toolgroup", "*")],
      [cap("mutate", "media", "sen*")],
    ];
    const candidates = [
      ...media,
      { permission: "mutate", objectType: "media", objectId: "*" },
      { permission: "execute", objectType: "group", objectId: "media_send" },
      { permission: "use", objectType: "tool", objectId: "Bash" },
    ];
    for (const snapshot of snapshots) {
      for (let size = 1; size <= candidates.length; size++) {
        const wanted = candidates.slice(0, size);
        const expected = wanted.some((c) => canWithCapabilities([...snapshot], c.permission, c.objectType, c.objectId));
        expect(source.decide({ kind: "snapshot-any", capabilities: snapshot, candidates: wanted }).allowed).toBe(
          expected,
        );
      }
    }
  });

  it("refuses a question with no candidates or an incomplete one, without answering", () => {
    for (const candidates of [[], [{ permission: "", objectType: "media", objectId: "send" }]]) {
      let caught: unknown;
      try {
        source.decide({ kind: "snapshot-any", capabilities: [], candidates });
      } catch (error) {
        caught = error;
      }
      expect((caught as PermissionSourceError).code).toBe("ACCESS_QUERY_INVALID");
    }
    expect(() => source.decide({ kind: "snapshot-any", capabilities: "x" as never, candidates: media })).toThrow(
      PermissionSourceError,
    );
  });

  it("a source with no person-turn calculation fails a person-turn question instead of answering empty", () => {
    let caught: unknown;
    try {
      source.decide(query);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PermissionSourceError);
    expect((caught as PermissionSourceError).code).toBe("AUTHORITY_UNAVAILABLE");
  });

  it("hands a snapshot of capabilities to the calculation untouched, so the configured chain judges it", () => {
    const seen: unknown[] = [];
    const wired = createLocalPermissionSource({
      resourceAccess(subject) {
        seen.push(subject);
        return false;
      },
    });
    const capabilities = [{ permission: "use", objectType: "tool", objectId: "ToolSearch" }];
    expect(
      wired.decide({
        kind: "resource-access",
        subject: { kind: "capabilities", capabilities },
        permission: "use",
        objectType: "tool",
        objectIds: ["ToolSearch"],
      }),
    ).toMatchObject({ allowed: false, matched: null });
    expect(seen).toEqual([{ kind: "capabilities", capabilities }]);
  });

  it("answers a resource question with the injected calculation, in order, and fails closed when it is missing or throws", () => {
    const asked: string[] = [];
    const wired = createLocalPermissionSource({
      resourceAccess(_subject, _permission, _objectType, objectId) {
        asked.push(objectId);
        return objectId.startsWith("yes");
      },
    });
    const ask = (...objectIds: string[]) =>
      wired.decide({
        kind: "resource-access",
        subject: { kind: "local-operator" },
        permission: "read",
        objectType: "mailbox",
        objectIds,
      });
    // One question, several names: the first yes decides and the rest are not asked (the old `||` chain).
    expect(ask("no-1", "yes-2", "yes-3")).toMatchObject({ allowed: true, matched: "yes-2" });
    expect(asked).toEqual(["no-1", "yes-2"]);
    expect(ask("no-1", "no-2")).toMatchObject({ allowed: false, matched: null });

    const resourceQuery = {
      kind: "resource-access" as const,
      subject: { kind: "local-operator" as const },
      permission: "read",
      objectType: "mailbox",
      objectIds: ["m1"],
    };
    const codeOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as PermissionSourceError).code;
      }
      return null;
    };
    // Not wired: a source that cannot answer never answers yes.
    expect(codeOf(() => source.decide(resourceQuery))).toBe("AUTHORITY_UNAVAILABLE");
    // The calculation throws: neither allowed nor denied.
    const broken = createLocalPermissionSource({
      resourceAccess() {
        throw new Error("database is locked");
      },
    });
    expect(codeOf(() => broken.decide(resourceQuery))).toBe("AUTHORITY_UNAVAILABLE");
    expect(broken.status().failures).toBe(1);
    // Malformed questions are refused, not answered.
    for (const bad of [
      { ...resourceQuery, objectIds: [] },
      { ...resourceQuery, objectIds: [""] },
      { ...resourceQuery, subject: { kind: "agent" as const, agentId: "" } },
      { ...resourceQuery, subject: { kind: "nobody" } as never },
      { ...resourceQuery, subject: { kind: "capabilities", capabilities: "all of them" } as never },
    ]) {
      expect(codeOf(() => wired.decide(bad))).toBe("ACCESS_QUERY_INVALID");
    }
  });
});
