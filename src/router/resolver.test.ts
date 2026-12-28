/**
 * Tests for router/resolver.ts
 *
 * Tests pure routing functions (matchRoute, findRoute, matchPattern) and
 * the thread: pattern priority introduced in the instances architecture.
 *
 * The routing functions use an in-memory RouterConfig. Only
 * previewCommittedSessionKey reads the session table (it never writes), so its
 * block runs on an isolated state dir.
 */

import { afterEach, beforeEach, describe, it, expect } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  commitMatchedRoute,
  matchPattern,
  findRoute,
  matchRoute,
  previewCommittedSessionKey,
  resolveCommittedSessionKey,
  RouteAgentExpectationError,
} from "./resolver.js";
import { parseSessionKey } from "./session-key.js";
import { getOrCreateSession, listSessions } from "./sessions.js";
import type { RouterConfig, RouteConfig, AgentConfig } from "./types.js";

// ============================================================================
// Test fixtures
// ============================================================================

const agentMain: AgentConfig = {
  id: "main",
  cwd: "/tmp/main",
  dmScope: "per-peer",
};

const agentVendas: AgentConfig = {
  id: "vendas",
  cwd: "/tmp/vendas",
  dmScope: "per-peer",
};

const agentSupport: AgentConfig = {
  id: "support",
  cwd: "/tmp/support",
  dmScope: "per-peer",
};

const agentJohn: AgentConfig = {
  id: "john",
  cwd: "/tmp/john",
  dmScope: "per-peer",
};

function makeConfig(routes: RouteConfig[], overrides: Partial<RouterConfig> = {}): RouterConfig {
  return {
    agents: {
      main: agentMain,
      vendas: agentVendas,
      support: agentSupport,
      john: agentJohn,
    },
    routes,
    defaultAgent: "main",
    defaultDmScope: "per-peer",
    accountAgents: {},
    instanceToAccount: {},
    instances: {},
    ...overrides,
  };
}

// ============================================================================
// matchPattern
// ============================================================================

describe("matchPattern", () => {
  it("exact match returns true", () => {
    expect(matchPattern("5511999999999", "5511999999999")).toBe(true);
  });

  it("exact match is case-insensitive", () => {
    expect(matchPattern("AbcDef", "abcdef")).toBe(true);
  });

  it("exact mismatch returns false", () => {
    expect(matchPattern("5511999999999", "5511888888888")).toBe(false);
  });

  it("wildcard * matches everything", () => {
    expect(matchPattern("5511999999999", "*")).toBe(true);
    expect(matchPattern("anything", "*")).toBe(true);
  });

  it("prefix wildcard: '5511*' matches 55119...", () => {
    expect(matchPattern("5511999", "5511*")).toBe(true);
    expect(matchPattern("5511000", "5511*")).toBe(true);
  });

  it("prefix wildcard: '5511*' does not match 5512...", () => {
    expect(matchPattern("5512999", "5511*")).toBe(false);
  });

  it("suffix wildcard: '*999' matches xxx999", () => {
    expect(matchPattern("123999", "*999")).toBe(true);
    expect(matchPattern("abc999", "*999")).toBe(true);
  });

  it("contains wildcard: '*abc*' matches strings containing abc", () => {
    expect(matchPattern("prefixabcsuffix", "*abc*")).toBe(true);
    expect(matchPattern("abc", "*abc*")).toBe(true);
  });

  it("thread: exact pattern match", () => {
    expect(matchPattern("thread:12345", "thread:12345")).toBe(true);
    expect(matchPattern("thread:12345", "thread:99999")).toBe(false);
  });

  it("group: exact pattern match", () => {
    expect(matchPattern("group:123456789", "group:123456789")).toBe(true);
    expect(matchPattern("group:123456789", "group:000000000")).toBe(false);
  });

  it("bare digits and lid: do not match each other", () => {
    expect(matchPattern("224420715061374", "lid:224420715061374")).toBe(false);
    expect(matchPattern("lid:224420715061374", "224420715061374")).toBe(false);
    expect(matchPattern("lid:224420715061374", "lid:224420715061374")).toBe(true);
  });
});

// ============================================================================
// findRoute
// ============================================================================

describe("findRoute", () => {
  const routes: RouteConfig[] = [
    { pattern: "*", accountId: "main", agent: "main", priority: 0 },
    { pattern: "5511*", accountId: "main", agent: "vendas", priority: 10 },
    { pattern: "5511999999999", accountId: "main", agent: "support", priority: 20 },
  ];

  it("returns highest priority matching route", () => {
    const route = findRoute("5511999999999", routes);
    expect(route?.agent).toBe("support"); // priority 20
  });

  it("falls back to lower priority when exact match absent", () => {
    const route = findRoute("5511888888888", routes);
    expect(route?.agent).toBe("vendas"); // priority 10
  });

  it("falls back to wildcard * when no other match", () => {
    const route = findRoute("5521999999999", routes);
    expect(route?.agent).toBe("main"); // priority 0
  });

  it("returns null when no route matches at all", () => {
    const route = findRoute("5521999", [], "main");
    expect(route).toBeNull();
  });

  it("filters by accountId when provided", () => {
    const mixedRoutes: RouteConfig[] = [
      { pattern: "*", accountId: "main", agent: "main", priority: 0 },
      { pattern: "*", accountId: "vendas-acc", agent: "vendas", priority: 0 },
    ];
    const route = findRoute("5511999", mixedRoutes, "vendas-acc");
    expect(route?.agent).toBe("vendas");
    expect(route?.accountId).toBe("vendas-acc");
  });

  it("does not return routes from other accounts", () => {
    const mixedRoutes: RouteConfig[] = [{ pattern: "*", accountId: "acc-A", agent: "main", priority: 0 }];
    const route = findRoute("5511999", mixedRoutes, "acc-B");
    expect(route).toBeNull();
  });
});

// ============================================================================
// matchRoute — thread: pattern priority
// ============================================================================

describe("matchRoute — thread: pattern priority", () => {
  it("thread route is matched before group route when threadId present", () => {
    const config = makeConfig([
      { pattern: "group:123456789", accountId: "main", agent: "vendas", priority: 0 },
      { pattern: "thread:abc123", accountId: "main", agent: "support", priority: 0 },
    ]);

    const result = matchRoute(config, {
      phone: "5511999999999",
      accountId: "main",
      isGroup: true,
      groupId: "123456789",
      threadId: "abc123",
    });

    // thread: pattern has highest priority
    expect(result?.agentId).toBe("support");
    expect(result?.route?.pattern).toBe("thread:abc123");
  });

  it("group route is used when threadId is absent", () => {
    const config = makeConfig([
      { pattern: "group:123456789", accountId: "main", agent: "vendas", priority: 0 },
      { pattern: "thread:abc123", accountId: "main", agent: "support", priority: 0 },
    ]);

    const result = matchRoute(config, {
      phone: "5511999999999",
      accountId: "main",
      isGroup: true,
      groupId: "123456789",
      // no threadId
    });

    expect(result?.agentId).toBe("vendas");
    expect(result?.route?.pattern).toBe("group:123456789");
  });

  it("falls back to phone route when neither thread nor group match", () => {
    const config = makeConfig([{ pattern: "5511*", accountId: "main", agent: "vendas", priority: 0 }]);

    const result = matchRoute(config, {
      phone: "5511999999999",
      accountId: "main",
      isGroup: false,
    });

    expect(result?.agentId).toBe("vendas");
  });

  it("falls back to default agent when no route matches", () => {
    const config = makeConfig([], {
      accountAgents: {},
    });

    const result = matchRoute(config, {
      phone: "5511999999999",
      // no accountId → uses defaultAgent
    });

    expect(result?.agentId).toBe("main");
  });

  it("returns null when account has no matching route and no agent mapping", () => {
    // Account "orphan" exists in accountAgents map (set to undefined-equivalent)
    // To trigger the "skip" branch, accountId must be in accountAgents with a defined value
    // OR we need accountId with no entry at all in accountAgents
    const _config = makeConfig([{ pattern: "5511*", accountId: "other", agent: "vendas", priority: 0 }], {
      accountAgents: { orphan: "nonexistent" }, // orphan has a mapping
    });

    // Remove the agent from agents to make it throw — not the right approach.
    // The null path: effectiveAccount AND config.accountAgents[effectiveAccount] === undefined
    // That means accountId is provided but NOT in accountAgents at all
    const config2 = makeConfig([{ pattern: "5521*", accountId: "other", agent: "vendas", priority: 0 }], {
      // accountAgents has NO entry for "unknown-acc"
      accountAgents: {},
    });
    // accounts with no match and no entry in accountAgents return null only if
    // there IS an entry but it's undefined. Let's test the exact condition:
    const config3: RouterConfig = {
      ...config2,
      accountAgents: { "unknown-acc": undefined as unknown as string },
    };

    const result = matchRoute(config3, {
      phone: "5511999",
      accountId: "unknown-acc",
    });
    expect(result).toBeNull();
  });
});

// ============================================================================
// matchRoute — route.policy passthrough
// ============================================================================

describe("matchRoute — route.policy passthrough", () => {
  it("route.policy is included in matched result", () => {
    const config = makeConfig([
      {
        pattern: "group:111",
        accountId: "main",
        agent: "main",
        priority: 0,
        policy: "closed",
      },
    ]);

    const result = matchRoute(config, {
      phone: "5511999",
      accountId: "main",
      isGroup: true,
      groupId: "111",
    });

    expect(result).not.toBeNull();
    expect(result!.route?.policy).toBe("closed");
  });

  it("route without policy has policy undefined", () => {
    const config = makeConfig([{ pattern: "*", accountId: "main", agent: "main", priority: 0 }]);

    const result = matchRoute(config, { phone: "5511999", accountId: "main" });
    expect(result?.route?.policy).toBeUndefined();
  });
});

// ============================================================================
// matchRoute — accountId scoping
// ============================================================================

describe("matchRoute — WhatsApp LID identity", () => {
  it("matches lid: inbound to an exact lid: route instead of * / default", () => {
    const config = makeConfig(
      [
        { pattern: "lid:224420715061374", accountId: "main", agent: "john", priority: 10 },
        { pattern: "*", accountId: "main", agent: "main", priority: 0 },
      ],
      { accountAgents: { main: "main" } },
    );

    const result = matchRoute(config, {
      phone: "lid:224420715061374",
      accountId: "main",
      channel: "whatsapp",
    });

    expect(result?.agentId).toBe("john");
    expect(result?.route?.pattern).toBe("lid:224420715061374");
  });

  it("matches a lid: route through phoneAliases when the LID resolved to a phone", () => {
    const config = makeConfig(
      [
        { pattern: "lid:178035101794451", accountId: "main", agent: "john", priority: 0 },
        { pattern: "*", accountId: "main", agent: "main", priority: -1 },
      ],
      { accountAgents: { main: "main" } },
    );

    const withAlias = matchRoute(config, {
      phone: "5511947879044",
      phoneAliases: ["lid:178035101794451"],
      accountId: "main",
      channel: "whatsapp",
    });
    expect(withAlias?.route?.pattern).toBe("lid:178035101794451");
    expect(withAlias?.agentId).toBe("john");
    // session key still keys on the resolved phone, not on the alias
    expect(withAlias?.sessionKey).toContain("5511947879044");

    // without the alias the resolved phone only reaches the catch-all (the 29/11 bug)
    const withoutAlias = matchRoute(config, { phone: "5511947879044", accountId: "main", channel: "whatsapp" });
    expect(withoutAlias?.route?.pattern).toBe("*");
  });

  it("an alias never outranks a higher-priority route on the primary identity", () => {
    const config = makeConfig(
      [
        { pattern: "5511947879044", accountId: "main", agent: "john", priority: 10 },
        { pattern: "lid:178035101794451", accountId: "main", agent: "main", priority: 0 },
      ],
      { accountAgents: { main: "main" } },
    );
    const result = matchRoute(config, {
      phone: "5511947879044",
      phoneAliases: ["lid:178035101794451"],
      accountId: "main",
      channel: "whatsapp",
    });
    expect(result?.agentId).toBe("john");
  });

  it("ignores phoneAliases for groups", () => {
    const config = makeConfig([{ pattern: "lid:178035101794451", accountId: "main", agent: "john", priority: 10 }], {
      accountAgents: { main: "main" },
    });
    const result = matchRoute(config, {
      phone: "120363000000000001@g.us",
      phoneAliases: ["lid:178035101794451"],
      groupId: "120363000000000001@g.us",
      isGroup: true,
      accountId: "main",
      channel: "whatsapp",
    });
    expect(result?.agentId).toBe("main");
  });

  it("does not match bare digits against a lid: route", () => {
    const config = makeConfig(
      [
        { pattern: "lid:224420715061374", accountId: "main", agent: "john", priority: 10 },
        { pattern: "*", accountId: "main", agent: "main", priority: 0 },
      ],
      { accountAgents: { main: "main" } },
    );

    const result = matchRoute(config, {
      phone: "224420715061374",
      accountId: "main",
      channel: "whatsapp",
    });

    expect(result?.agentId).toBe("main");
    expect(result?.route?.pattern).toBe("*");
  });

  it("still matches group: and glob routes", () => {
    const config = makeConfig([
      { pattern: "group:120363424772797713", accountId: "main", agent: "vendas", priority: 10 },
      { pattern: "5511*", accountId: "main", agent: "support", priority: 5 },
    ]);

    expect(
      matchRoute(config, {
        phone: "120363424772797713@g.us",
        accountId: "main",
        isGroup: true,
        groupId: "120363424772797713",
      })?.agentId,
    ).toBe("vendas");

    expect(
      matchRoute(config, {
        phone: "5511999999999",
        accountId: "main",
      })?.agentId,
    ).toBe("support");
  });
});

describe("matchRoute — accountId scoping", () => {
  it("uses accountAgent mapping when no route matches", () => {
    const config = makeConfig([], {
      accountAgents: { "acc-vendas": "vendas" },
    });

    const result = matchRoute(config, {
      phone: "5511999",
      accountId: "acc-vendas",
    });

    expect(result?.agentId).toBe("vendas");
  });

  it("route agent takes priority over accountAgent mapping", () => {
    const config = makeConfig([{ pattern: "*", accountId: "acc-main", agent: "support", priority: 0 }], {
      accountAgents: { "acc-main": "vendas" },
    });

    const result = matchRoute(config, {
      phone: "5511999",
      accountId: "acc-main",
    });

    expect(result?.agentId).toBe("support");
  });
});

// ============================================================================
// matchRoute — thread: normalization
// ============================================================================

describe("matchRoute — thread: normalization", () => {
  it("normalizes threadId to 'thread:ID' for route matching", () => {
    const config = makeConfig([{ pattern: "thread:msg-99", accountId: "main", agent: "support", priority: 0 }]);

    const result = matchRoute(config, {
      phone: "5511999",
      accountId: "main",
      threadId: "msg-99",
    });

    expect(result?.agentId).toBe("support");
  });

  it("does not match thread route when threadId differs", () => {
    const config = makeConfig([
      { pattern: "thread:msg-99", accountId: "main", agent: "support", priority: 0 },
      { pattern: "*", accountId: "main", agent: "main", priority: 0 },
    ]);

    const result = matchRoute(config, {
      phone: "5511999",
      accountId: "main",
      threadId: "msg-different",
    });

    // Fallback to * → main
    expect(result?.agentId).toBe("main");
  });
});

// ============================================================================
// resolveCommittedSessionKey — forced session thread forks
// ============================================================================

describe("resolveCommittedSessionKey", () => {
  const matchedThreadSessionKey = "agent:main:channel:slack:account:T1:channel:C1:thread:1783200000.000001";

  it("uses forced route session name for a first thread message when the parent session row is absent", () => {
    expect(
      resolveCommittedSessionKey({
        matchedSessionKey: matchedThreadSessionKey,
        threadId: "1783200000.000001",
        forcedRouteSessionName: "ravi-hil",
        forcedRouteParentSessionKey: null,
      }),
    ).toBe("ravi-hil:thread:1783200000.000001");
  });

  it("uses the existing forced parent session key when present", () => {
    expect(
      resolveCommittedSessionKey({
        matchedSessionKey: matchedThreadSessionKey,
        threadId: "1783200000.000001",
        forcedRouteSessionName: "ravi-hil",
        forcedRouteParentSessionKey: "agent:ravi-hil:shared",
      }),
    ).toBe("agent:ravi-hil:shared:thread:1783200000.000001");
  });

  it("keeps the matched key when no thread or forced session exists", () => {
    expect(
      resolveCommittedSessionKey({
        matchedSessionKey: "agent:main:dm:5511999999999",
        forcedRouteSessionName: "ravi-hil",
      }),
    ).toBe("agent:main:dm:5511999999999");
  });
});

// ============================================================================
// previewCommittedSessionKey — the key commitMatchedRoute will land in
// ============================================================================
// The commit side is checked in src/channels/owner-dm-guard.routing.test.ts:
// in this process `src/omni/consumer-context.test.ts` mocks commitMatchedRoute.

describe("previewCommittedSessionKey", () => {
  let previewState: string | null = null;
  const thread = "1783200000.000001";
  const peer = { phone: "U0PEER", accountId: "acc", channel: "slack", isGroup: false, peerKind: "dm" };

  function configForcing(session?: string): RouterConfig {
    return {
      agents: { main: { id: "main", cwd: "/tmp/main", dmScope: "per-peer" } },
      routes: [{ pattern: "*", accountId: "acc", agent: "main", ...(session ? { session } : {}) }],
      defaultAgent: "main",
      defaultDmScope: "per-peer",
      accountAgents: { acc: "main" },
      instanceToAccount: {},
      instances: {},
    };
  }

  beforeEach(async () => {
    previewState = await createIsolatedRaviState("ravi-preview-session-key-");
    getOrCreateSession("agent:main:main", "main", "/tmp/main", { name: "main" });
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(previewState);
    previewState = null;
  });

  it("keeps the matched key when the route forces no session", () => {
    const matched = matchRoute(configForcing(), peer)!;
    expect(previewCommittedSessionKey(matched, {})).toBe(matched.sessionKey);
    expect(previewCommittedSessionKey(matched, { threadId: thread })).toBe(matched.sessionKey);
  });

  it("names the existing session a route forces, and its thread fork", () => {
    const matched = matchRoute(configForcing("main"), peer)!;
    expect(matched.sessionKey).not.toBe("agent:main:main");
    expect(previewCommittedSessionKey(matched, {})).toBe("agent:main:main");
    expect(previewCommittedSessionKey(matched, { threadId: thread })).toBe(`agent:main:main:thread:${thread}`);
  });

  it("follows the commit for a forced session that does not exist yet", () => {
    const matched = matchRoute(configForcing("not-created-yet"), peer)!;
    expect(previewCommittedSessionKey(matched, {})).toBe(matched.sessionKey);
    expect(previewCommittedSessionKey(matched, { threadId: ` ${thread} ` })).toBe(`not-created-yet:thread:${thread}`);
  });

  it("writes nothing", () => {
    const before = listSessions().length;
    previewCommittedSessionKey(matchRoute(configForcing("main"), peer)!, { threadId: thread });
    previewCommittedSessionKey(matchRoute(configForcing("not-created-yet"), peer)!, {});
    expect(listSessions()).toHaveLength(before);
  });
});

describe("commitMatchedRoute — expectedAgentId", () => {
  let commitState: string | null = null;
  const peer = { phone: "U0PEER", accountId: "acc", channel: "slack", isGroup: false, peerKind: "dm" };
  const params = { phone: "U0PEER", isGroup: false, peerKind: "dm" };

  function config(session?: string): RouterConfig {
    return {
      agents: { main: { id: "main", cwd: "/tmp/main", dmScope: "per-peer" } },
      routes: [{ pattern: "*", accountId: "acc", agent: "main", ...(session ? { session } : {}) }],
      defaultAgent: "main",
      defaultDmScope: "per-peer",
      accountAgents: { acc: "main" },
      instanceToAccount: {},
      instances: {},
    };
  }

  beforeEach(async () => {
    commitState = await createIsolatedRaviState("ravi-commit-expected-agent-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(commitState);
    commitState = null;
  });

  it("commits as before when the agent is the one expected, and when nothing is expected", () => {
    const withExpectation = commitMatchedRoute(matchRoute(config(), peer)!, params, { expectedAgentId: "main" });
    expect(withExpectation.agent.id).toBe("main");
    const withoutExpectation = commitMatchedRoute(matchRoute(config(), peer)!, params);
    expect(withoutExpectation.sessionKey).toBe(withExpectation.sessionKey);
  });

  it("refuses before it creates any session when the agent it would choose is not the expected one", () => {
    const matched = matchRoute(config(), peer)!;
    const before = listSessions().length;
    expect(() => commitMatchedRoute(matched, params, { expectedAgentId: "vendas" })).toThrow(
      RouteAgentExpectationError,
    );
    expect(listSessions()).toHaveLength(before);
  });

  it("refuses the redirect to an existing session a route forces, with nothing written", () => {
    getOrCreateSession("agent:main:forced", "main", "/tmp/main", { name: "forced" });
    const matched = matchRoute(config("forced"), peer)!;
    const before = listSessions().length;
    let error: unknown;
    try {
      commitMatchedRoute(matched, params, { expectedAgentId: "vendas" });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RouteAgentExpectationError);
    expect((error as RouteAgentExpectationError).details).toMatchObject({ expectedAgentId: "vendas", agentId: "main" });
    expect(listSessions()).toHaveLength(before);
  });
});

describe("parseSessionKey — LID peer ids", () => {
  it("keeps lid:X intact on per-peer DM keys", () => {
    const parsed = parseSessionKey("agent:john:dm:lid:224420715061374");
    expect(parsed).toMatchObject({
      agentId: "john",
      peerKind: "dm",
      peerId: "lid:224420715061374",
      dmScope: "per-peer",
    });
  });
});
