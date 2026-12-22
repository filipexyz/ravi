import { describe, expect, it } from "bun:test";
import { capabilitySetHash } from "./canonical.js";
import { describePermissionDecision } from "./show.js";
import type { AccessDecision } from "./types.js";

const cap = (permission: string, objectType: string, objectId: string, source?: string) => ({
  permission,
  objectType,
  objectId,
  ...(source ? { source } : {}),
});

function decisionOf(capabilities: ReturnType<typeof cap>[], ceiling: ReturnType<typeof cap>[] = []): AccessDecision {
  return {
    kind: "local",
    query: { kind: "person-turn", agentId: "a", contactId: "c", chatId: "chat_1" },
    capabilities,
    ceiling,
    sources: [...new Set(capabilities.map((c) => c.source ?? "unlabeled"))].sort(),
    hash: capabilitySetHash(capabilities),
    ceilingHash: capabilitySetHash(ceiling),
    issuance: null,
    decidedAt: 1,
  };
}

const base = { contactId: "c1", contactName: "Ana", chatId: "chat_1", chatLabel: "Finance (chat_1)", agentId: "bot" };

describe("describePermissionDecision", () => {
  it("says what the person gets, from where, and that break-glass is not in play", () => {
    const result = describePermissionDecision({
      ...base,
      decision: decisionOf(
        [cap("use", "tool", "Bash", "contact-chat-grant"), cap("read", "skills", "show", "agent")],
        [cap("use", "tool", "*", "agent")],
      ),
    });
    expect(result.breakGlass).toBe("none");
    expect(result.capabilityCount).toBe(2);
    expect(result.ceilingCount).toBe(1);
    expect(result.sentence).toBe(
      "Ana in Finance (chat_1) with agent bot: 2 capabilities from agent, contact-chat-grant; break-glass: none; agent ceiling 1.",
    );
  });

  it("names break-glass when the turn holds it, and uses the singular for one capability", () => {
    const result = describePermissionDecision({
      ...base,
      decision: decisionOf([cap("admin", "system", "*", "owner")]),
    });
    expect(result.breakGlass).toBe("held");
    expect(result.sentence).toContain("1 capability from owner");
    expect(result.sentence).toContain("break-glass: HELD");
  });

  it("reports withheld break-glass through the deny entries and lists them", () => {
    const result = describePermissionDecision({
      ...base,
      contactName: null,
      decision: decisionOf([
        cap("use", "tool", "Bash", "agent"),
        cap("deny_admin", "system", "*", "agent"),
        cap("deny_execute", "executable", "*", "agent"),
      ]),
    });
    expect(result.breakGlass).toBe("withheld");
    expect(result.denied).toEqual(["deny_admin:system:*", "deny_execute:executable:*"]);
    expect(result.capabilityCount).toBe(1);
    expect(result.sentence.startsWith("c1 in")).toBe(true);
    expect(result.sentence).toContain("withheld (2 deny entries)");
  });

  it("an empty decision is a chat-only person, not an error", () => {
    const result = describePermissionDecision({ ...base, decision: decisionOf([]) });
    expect(result.capabilityCount).toBe(0);
    expect(result.sentence).toContain("0 capabilities from no source");
  });
});
