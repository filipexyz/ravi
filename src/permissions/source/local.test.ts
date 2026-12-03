import { describe, expect, it } from "bun:test";
import type { ContextCapability } from "../../router/router-db.js";
import { canonicalCapabilityKeys, capabilitySetHash, capabilitySources } from "./canonical.js";
import { createLocalPermissionSource } from "./local.js";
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
