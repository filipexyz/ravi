import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type { SessionEntry } from "../../router/types.js";

afterAll(() => mock.restore());

const actualCliContextModule = await import("../context.js");
const actualRouterIndexModule = await import("../../router/index.js");
const actualRouterDbModule = await import("../../router/router-db.js");
const actualContactsModule = await import("../../contacts.js");
const actualRouterSessionsModule = await import("../../router/sessions.js");

type RouteRecord = {
  id: number;
  accountId: string;
  pattern: string;
  agent: string;
  priority?: number | null;
  policy?: string | null;
  session?: string | null;
  channel?: string | null;
  dmScope?: string | null;
};

let routes: RouteRecord[] = [];
let instanceNames = new Set<string>(["main"]);
let channelLines = new Map<string, { name: string; provider: string; deletedAt?: number }>();
let deleteInstanceCalls: string[] = [];
let deleteRouteCalls: Array<{ pattern: string; accountId: string }> = [];
let contactStatuses = new Map<string, { status: string }>();
let allowContactCalls: string[] = [];
let routerConfigOverride: Record<string, unknown> = {};
let liveWinner: { route?: { pattern?: string | null } | null; agentId: string } | null = null;
let matchRouteCalls: Array<{ phone?: string; isGroup?: boolean; groupId?: string }> = [];
let sessions: Array<Partial<SessionEntry> & Pick<SessionEntry, "sessionKey" | "agentId">> = [];
let deletedSessionKeys: string[] = [];
let detachCalls: Array<{ accountId: string; pattern: string; targetAgent: string; channel?: string }> = [];
let stickyDetachResult: { detached: number; preserved: Array<Record<string, unknown>> } = {
  detached: 0,
  preserved: [],
};
let stickyOverrides: Array<Record<string, unknown>> = [];
let explicitSessionKeys = new Set<string>();
let pendingEntries: Array<{
  accountId: string;
  phone: string;
  name: string | null;
  chatId: string | null;
  isGroup: boolean;
  createdAt: number;
  updatedAt: number;
}> = [];

mock.module("../decorators.js", () => ({
  Group: () => () => {},
  Command: () => () => {},
  CommandAccess: () => () => {},
  Scope: () => () => {},
  CliOnly: () => () => {},
  Entrypoint: () => () => {},
  Returns: Object.assign(() => () => {}, { binary: () => () => {} }),
  Arg: () => () => {},
  Option: () => () => {},
}));

mock.module("../context.js", () => ({
  ...actualCliContextModule,
  getContext: () => undefined,
  // Real hasContext checks RAVI_* envs; the contract helpers use it to throw
  // ContractError instead of process.exit, which is what tests need.
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

mock.module("../../nats.js", () => ({
  connectNats: mock(async () => {}),
  closeNats: mock(async () => {}),
  ensureConnected: mock(async () => ({})),
  getNats: mock(() => ({})),
  isExplicitConnect: () => false,
  publish: mock(async () => {}),
  subscribe: mock(() => (async function* () {})()),
  nats: {
    emit: mock(async () => {}),
    subscribe: mock(() => (async function* () {})()),
    close: mock(async () => {}),
  },
}));

mock.module("../../omni/client.js", () => ({
  createOmniClient: () => ({
    instances: {
      list: async () => ({ items: [] }),
      status: async () => ({}),
      disconnect: async () => {},
      connect: async () => ({}),
    },
  }),
}));

mock.module("qrcode-terminal", () => ({
  default: {
    generate: () => {},
  },
}));

mock.module("../../router/router-db.js", () => ({
  ...actualRouterDbModule,
  dbGetInstance: (name: string) =>
    instanceNames.has(name)
      ? {
          name,
          channel: "whatsapp",
          agent: "main",
          dmPolicy: "open",
          groupPolicy: "open",
          enabled: true,
          instanceId: `omni-${name}`,
        }
      : null,
  dbGetChannel: (name: string) => channelLines.get(name) ?? null,
  dbGetInstanceByInstanceId: () => null,
  dbListInstances: () =>
    [...instanceNames].map((name) => ({
      name,
      channel: "whatsapp",
      agent: "main",
      dmPolicy: "open",
      groupPolicy: "open",
      contactIntakeMode: "off",
      enabled: true,
      instanceId: `omni-${name}`,
    })),
  dbUpsertInstance: () => {},
  dbUpdateInstance: () => {},
  dbDeleteInstance: (name: string) => {
    deleteInstanceCalls.push(name);
    return instanceNames.delete(name);
  },
  dbRestoreInstance: () => false,
  dbListDeletedInstances: () => [],
  dbGetAgent: (id: string) => ({ id }),
  dbCreateAgent: () => {},
  dbListAgents: () => [{ id: "main" }, { id: "sales" }],
  dbGetRoute: (pattern: string, accountId: string) =>
    routes.find((route) => route.accountId === accountId && route.pattern === pattern) ?? null,
  dbListRoutes: (accountId?: string) => routes.filter((route) => (accountId ? route.accountId === accountId : true)),
  dbCreateRoute: (input: Record<string, unknown>) => {
    const route = {
      id: routes.length + 1,
      accountId: input.accountId as string,
      pattern: input.pattern as string,
      agent: input.agent as string,
      priority: (input.priority as number | undefined) ?? 0,
      policy: (input.policy as string | undefined) ?? null,
      session: (input.session as string | undefined) ?? null,
      channel: (input.channel as string | undefined) ?? null,
      dmScope: (input.dmScope as string | undefined) ?? null,
    };
    routes.push(route);
    return route;
  },
  dbUpdateRoute: (pattern: string, updates: Record<string, unknown>, accountId: string) => {
    const route = routes.find((item) => item.accountId === accountId && item.pattern === pattern);
    if (!route) throw new Error("Route not found");
    Object.assign(route, updates);
    return route;
  },
  dbDeleteRoute: (pattern: string, accountId: string) => {
    deleteRouteCalls.push({ pattern, accountId });
    const before = routes.length;
    routes = routes.filter((route) => !(route.accountId === accountId && route.pattern === pattern));
    return routes.length !== before;
  },
  dbRestoreRoute: () => true,
  dbListDeletedRoutes: () => [],
  DmScopeSchema: {
    options: ["main", "per-peer", "per-channel-peer", "per-account-channel-peer"],
    safeParse: (value: string) => ({
      success: ["main", "per-peer", "per-channel-peer", "per-account-channel-peer"].includes(value),
    }),
    parse: (value: string) => value,
  },
  DmPolicySchema: {
    options: ["open", "pairing", "closed"],
    safeParse: (value: string) => ({ success: ["open", "pairing", "closed"].includes(value) }),
  },
  GroupPolicySchema: {
    options: ["open", "allowlist", "closed"],
    safeParse: (value: string) => ({ success: ["open", "allowlist", "closed"].includes(value) }),
  },
  dbGetSetting: () => null,
  dbSetSetting: () => {},
}));

mock.module("../../router/index.js", () => ({
  ...actualRouterIndexModule,
  loadRouterConfig: () => routerConfigOverride,
  matchRoute: (_config: unknown, params: { phone?: string; isGroup?: boolean; groupId?: string }) => {
    matchRouteCalls.push({ phone: params.phone, isGroup: params.isGroup, groupId: params.groupId });
    return liveWinner;
  },
}));

mock.module("../../router/omni-ignore.js", () => ({
  IGNORED_OMNI_INSTANCE_IDS_SETTING: "ignoredOmniInstanceIds",
  parseIgnoredOmniInstanceIds: () => [],
  serializeIgnoredOmniInstanceIds: () => "",
}));

mock.module("../../omni-config.js", () => ({
  resolveOmniConnection: () => ({
    apiUrl: "http://127.0.0.1:8882",
    apiKey: "test-key",
  }),
}));

mock.module("../../contacts.js", () => ({
  ...actualContactsModule,
  getContact: (pattern: string) => contactStatuses.get(pattern) ?? null,
  listAccountPending: (accountId?: string) =>
    pendingEntries
      .filter((entry) => !accountId || entry.accountId === accountId)
      .map((entry) => ({
        ...entry,
        pendingKind: entry.isGroup ? "chat" : "contact",
        chatType: entry.isGroup ? "group" : "dm",
      })),
  removeAccountPending: (accountId: string, phone: string) => {
    const before = pendingEntries.length;
    pendingEntries = pendingEntries.filter((entry) => !(entry.accountId === accountId && entry.phone === phone));
    return pendingEntries.length !== before;
  },
  allowContact: (contact: string) => {
    allowContactCalls.push(contact);
  },
}));

mock.module("../../router/sessions.js", () => ({
  ...actualRouterSessionsModule,
  listSessions: () => sessions as SessionEntry[],
  deleteSession: (sessionKey: string) => {
    deletedSessionKeys.push(sessionKey);
    sessions = sessions.filter((session) => session.sessionKey !== sessionKey);
  },
}));

mock.module("../../router/route-sticky-attach.js", () => ({
  detachRouteBookkeepingSubscriptions: (input: {
    accountId: string;
    pattern: string;
    targetAgent: string;
    channel?: string;
  }) => {
    detachCalls.push(input);
    return stickyDetachResult;
  },
  listRouteStickyOverrides: () => stickyOverrides,
  sessionHasExplicitAttach: (sessionKey: string) => explicitSessionKeys.has(sessionKey),
  isExplicitSessionAttach: (attachedByType: string) => attachedByType === "user" || attachedByType === "agent",
}));

mock.module("../runtime-target.js", () => ({
  inspectCliRuntimeTarget: (name: string) => ({
    name,
    instance: { exists: instanceNames.has(name) },
  }),
  formatCliRuntimeTarget: (summary: { name: string }) => [`Target instance: ${summary.name}`],
  getCliRuntimeMismatchMessage: () => null,
}));

const { InstancesCommands, RoutesCommands, InstancesRoutesCommands, InstancesPendingCommands } = await import(
  "./instances.js"
);
const { ContractError } = await import("../agent-contract.js");

function captureLogs(run: () => void): string {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };

  try {
    run();
  } finally {
    console.log = originalLog;
  }

  return lines.join("\n");
}

function captureJson(run: () => void): Record<string, unknown> {
  return JSON.parse(captureLogs(run)) as Record<string, unknown>;
}

describe("RoutesCommands", () => {
  beforeEach(() => {
    routes = [];
    instanceNames = new Set(["main"]);
    channelLines = new Map();
    contactStatuses = new Map();
    allowContactCalls = [];
    routerConfigOverride = {};
    liveWinner = null;
    matchRouteCalls = [];
    sessions = [];
    deletedSessionKeys = [];
    detachCalls = [];
    stickyDetachResult = { detached: 0, preserved: [] };
    stickyOverrides = [];
    explicitSessionKeys = new Set();
    pendingEntries = [];
    deleteRouteCalls = [];
  });

  it("lists routes across all instances with discovery and mutation follow-ups", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "5511999999999",
        agent: "sales",
        priority: 10,
        policy: "open",
        session: "vip",
      },
      {
        id: 2,
        accountId: "ops",
        pattern: "group:board",
        agent: "main",
        priority: 5,
        channel: "whatsapp",
      },
    ];
    contactStatuses.set("5511999999999", { status: "allowed" });

    const output = captureLogs(() => {
      new RoutesCommands().list();
    });

    expect(output).toContain("Routes across all instances:");
    expect(output).toContain("INSTANCE");
    expect(output).toContain("main");
    expect(output).toContain("ops");
    expect(output).toContain('Show one: ravi routes show <instance> "<pattern>"');
    expect(output).toContain('Explain:  ravi routes explain <instance> "<pattern>"');
    expect(output).toContain("Mutate:   ravi instances routes add <instance> <pattern> <agent>");
  });

  it("lists route entities in --json mode", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "5511999999999",
        agent: "sales",
        priority: 10,
        policy: "open",
        session: "vip",
      },
    ];

    const payload = captureJson(() => {
      new RoutesCommands().list(undefined, true);
    });

    expect(payload.total).toBe(1);
    const payloadRoutes = payload.routes as Array<Record<string, unknown>>;
    expect(payloadRoutes[0].pattern).toBe("5511999999999");
    expect(payloadRoutes[0].agent).toBe("sales");
  });

  it("shows route details with next steps", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "5511999999999",
        agent: "sales",
        priority: 3,
        policy: "pairing",
        dmScope: "per-peer",
        session: "vip",
        channel: "whatsapp",
      },
    ];

    const output = captureLogs(() => {
      new RoutesCommands().show("main", "5511999999999");
    });

    expect(output).toContain("Route: 5511999999999 (instance: main)");
    expect(output).toContain("Agent:     sales");
    expect(output).toContain("Priority:  3");
    expect(output).toContain("Policy:    pairing");
    expect(output).toContain("DM Scope:  per-peer");
    expect(output).toContain("Session:   vip");
    expect(output).toContain("Channel:   whatsapp");
    expect(output).toContain('Explain live routing: ravi routes explain main "5511999999999"');
    expect(output).toContain('Mutate config:        ravi instances routes set main "5511999999999" <key> <value>');
  });

  it("explains configured routes against the live winner", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "5511999999999",
        agent: "sales",
        channel: "whatsapp",
      },
    ];
    liveWinner = {
      route: { pattern: "5511999999999" },
      agentId: "sales",
    };

    const output = captureLogs(() => {
      new RoutesCommands().explain("main", "5511999999999", "whatsapp");
    });

    expect(output).toContain("Target instance: main");
    expect(output).toContain("Config route:  5511999999999 → sales");
    expect(output).toContain("Live effect:   verified");
    expect(output).toContain("Winning route: 5511999999999");
    expect(output).toContain("Winning agent: sales");
    expect(output).toContain('Route details: ravi routes show main "5511999999999"');
    expect(output).toContain('Mutate config: ravi instances routes set main "5511999999999" <key> <value>');
  });

  it("explains configured routes as typed JSON", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "5511999999999",
        agent: "sales",
        channel: "whatsapp",
      },
    ];
    liveWinner = {
      route: { pattern: "5511999999999" },
      agentId: "sales",
    };

    const payload = captureJson(() => {
      new RoutesCommands().explain("main", "5511999999999", "whatsapp", true);
    });

    expect((payload.configuredRoute as Record<string, unknown>).agent).toBe("sales");
    expect((payload.liveEffect as Record<string, unknown>).status).toBe("verified");
  });

  it("refuses a forced session on a DM route whose scope resolves to the shared main session", () => {
    routerConfigOverride = { defaultDmScope: "main", agents: { main: { id: "main" } } };
    const add = (dmScope?: string) =>
      new InstancesRoutesCommands().add(
        "main",
        "5511947879044",
        "main",
        undefined,
        undefined,
        "luis-dm",
        dmScope,
        undefined,
        undefined,
        true,
      );

    expect(() => add()).toThrow("would rename main's shared main session");
    // explicit scope is a decision, not an accident
    expect(() => captureJson(() => add("per-peer"))).not.toThrow();
    expect(() => captureJson(() => add("main"))).not.toThrow();
    // groups and threads are not DM scope
    expect(() =>
      captureJson(() =>
        new InstancesRoutesCommands().add(
          "main",
          "group:120363000000000001",
          "main",
          undefined,
          undefined,
          "board",
          undefined,
          undefined,
          undefined,
          true,
        ),
      ),
    ).not.toThrow();
  });

  it("guards routes set agent and dmScope clear when a forced session would rename the shared main session", () => {
    routerConfigOverride = {
      defaultDmScope: "main",
      agents: { main: { id: "main" }, sales: { id: "sales", dmScope: "per-peer" } },
    };
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "5511947879044",
        agent: "sales",
        priority: 0,
        dmScope: "per-peer",
        session: "luis-dm",
      },
    ];
    const set = (key: string, value: string) =>
      new InstancesRoutesCommands().set("main", "5511947879044", key, value, undefined, true);

    // N1: clearing the explicit scope falls back to a main-scoped agent default
    routes[0] = { ...routes[0], agent: "main" };
    expect(() => set("dmScope", "-")).toThrow("would rename main's shared main session");
    // N1: moving the route to a main-scoped agent while keeping the forced session
    routes[0] = { ...routes[0], agent: "sales", dmScope: undefined };
    expect(() => set("agent", "main")).toThrow("would rename main's shared main session");
    // explicit per-peer scope keeps it fine
    routes[0] = { ...routes[0], agent: "sales", dmScope: "per-peer" };
    expect(() => captureJson(() => set("agent", "main"))).not.toThrow();
  });

  it("prints route mutation results in --json mode", () => {
    pendingEntries = [
      {
        accountId: "main",
        phone: "5511999999999",
        name: "Alice",
        chatId: "5511999999999",
        isGroup: false,
        createdAt: 1,
        updatedAt: 2,
      },
    ];
    liveWinner = {
      route: { pattern: "5511999999999" },
      agentId: "sales",
    };

    const payload = captureJson(() => {
      new InstancesRoutesCommands().add(
        "main",
        "5511999999999",
        "sales",
        "7",
        "open",
        undefined,
        undefined,
        "whatsapp",
        undefined,
        true,
      );
    });

    expect(payload.status).toBe("added");
    expect(payload.removedPending).toBe(true);
    expect((payload.route as Record<string, unknown>).priority).toBe(7);
    expect((payload.liveEffect as Record<string, unknown>).status).toBe("verified");
    expect(detachCalls).toEqual([
      expect.objectContaining({
        accountId: "main",
        pattern: "5511999999999",
        targetAgent: "sales",
        channel: "whatsapp",
      }),
    ]);
  });

  it("cleans conflicting sessions only inside the mutated instance", () => {
    instanceNames = new Set(["main", "hana-zap"]);
    routes = [
      {
        id: 1,
        accountId: "hana-zap",
        pattern: "group:120363424772797713",
        agent: "dev",
        priority: 0,
      },
    ];
    sessions = [
      {
        sessionKey: "agent:dev:whatsapp:main:group:120363424772797713",
        agentId: "dev",
        accountId: "main",
        lastAccountId: "main",
      },
      {
        sessionKey: "agent:dev:whatsapp:hana-zap:group:120363424772797713",
        agentId: "dev",
        accountId: "hana-zap",
        lastAccountId: "hana-zap",
      },
    ];

    const payload = captureJson(() => {
      new InstancesRoutesCommands().set("hana-zap", "group:120363424772797713", "agent", "hana-zap", undefined, true);
    });

    expect(payload.cleanedSessions).toBe(1);
    expect(deletedSessionKeys).toEqual(["agent:dev:whatsapp:hana-zap:group:120363424772797713"]);
    expect(sessions.map((session) => session.sessionKey)).toEqual(["agent:dev:whatsapp:main:group:120363424772797713"]);
  });

  it("cleans Slack channel sessions case-insensitively", () => {
    instanceNames = new Set(["ravi-rbbt-slack"]);
    routes = [
      {
        id: 1,
        accountId: "ravi-rbbt-slack",
        pattern: "group:c0bg33zuwjc",
        agent: "ravi-rbbt-slack",
        priority: 0,
        channel: "slack",
      },
    ];
    sessions = [
      {
        sessionKey: "agent:ravi-rbbt-slack:slack:ravi-rbbt-slack:group:C0BG33ZUWJC",
        agentId: "ravi-rbbt-slack",
        accountId: "ravi-rbbt-slack",
        lastAccountId: "ravi-rbbt-slack",
      },
    ];

    const payload = captureJson(() => {
      new InstancesRoutesCommands().set(
        "ravi-rbbt-slack",
        "group:c0bg33zuwjc",
        "agent",
        "ravi-channels-migration",
        undefined,
        true,
      );
    });

    expect(payload.cleanedSessions).toBe(1);
    expect(deletedSessionKeys).toEqual(["agent:ravi-rbbt-slack:slack:ravi-rbbt-slack:group:C0BG33ZUWJC"]);
    expect(sessions).toEqual([]);
  });

  it("prints pending entries in --json mode", () => {
    pendingEntries = [
      {
        accountId: "main",
        phone: "group:123",
        name: "Launch",
        chatId: "group:123",
        isGroup: true,
        createdAt: 1,
        updatedAt: 2,
      },
    ];

    const payload = captureJson(() => {
      new InstancesPendingCommands().list("main", true);
    });

    expect(payload.total).toBe(1);
    expect((payload.counts as Record<string, unknown>).chats).toBe(1);
    expect((payload.counts as Record<string, unknown>).contacts).toBe(0);
    const pending = payload.pending as Array<Record<string, unknown>>;
    const chats = payload.chats as Array<Record<string, unknown>>;
    expect(pending[0].type).toBe("group");
    expect(chats[0].routePattern).toBe("group:123");
  });

  it("approves pending chats by creating a route without approving a contact", () => {
    pendingEntries = [
      {
        accountId: "main",
        phone: "123@g.us",
        name: "Launch",
        chatId: "123@g.us",
        isGroup: true,
        createdAt: 1,
        updatedAt: 2,
      },
    ];

    const payload = captureJson(() => {
      new InstancesPendingCommands().approve("main", "123@g.us", "sales", true);
    });

    expect(payload.reviewKind).toBe("chat");
    expect(payload.routePattern).toBe("group:123");
    expect(payload.removedPending).toBe(true);
    expect(allowContactCalls).toEqual([]);
    expect(routes).toContainEqual(expect.objectContaining({ pattern: "group:123", agent: "sales" }));
  });

  it("releases automatic chat pins when a pending chat is approved", () => {
    pendingEntries = [
      {
        accountId: "main",
        phone: "123@g.us",
        name: "Launch",
        chatId: "123@g.us",
        isGroup: true,
        createdAt: 1,
        updatedAt: 2,
      },
    ];

    const payload = captureJson(() => {
      new InstancesPendingCommands().approve("main", "123@g.us", "sales", true);
    });

    expect(detachCalls).toEqual([
      expect.objectContaining({ accountId: "main", pattern: "group:123", targetAgent: "sales" }),
    ]);
    expect(payload.detachedSubscriptions).toBe(stickyDetachResult.detached);
  });

  it("only cleans sessions of the exact group id", () => {
    instanceNames = new Set(["ravi-rbbt-slack"]);
    routes = [
      {
        id: 1,
        accountId: "ravi-rbbt-slack",
        pattern: "group:c123",
        agent: "specialist",
        priority: 0,
        channel: "slack",
      },
    ];
    sessions = [
      {
        sessionKey: "agent:other:slack:ravi-rbbt-slack:group:C123",
        agentId: "other",
        accountId: "ravi-rbbt-slack",
        lastAccountId: "ravi-rbbt-slack",
      },
      {
        sessionKey: "agent:other:slack:ravi-rbbt-slack:group:C1234",
        agentId: "other",
        accountId: "ravi-rbbt-slack",
        lastAccountId: "ravi-rbbt-slack",
      },
    ];

    captureJson(() => {
      new InstancesRoutesCommands().set(
        "ravi-rbbt-slack",
        "group:c123",
        "session",
        "specialist-fixed",
        undefined,
        true,
      );
    });

    expect(deletedSessionKeys).toEqual(["agent:other:slack:ravi-rbbt-slack:group:C123"]);
  });

  it("releases automatic chat pins when a route gets a fixed session (bug a2d9fc1c)", () => {
    instanceNames = new Set(["ravi-rbbt-slack"]);
    routes = [
      {
        id: 1,
        accountId: "ravi-rbbt-slack",
        pattern: "group:c0abc123",
        agent: "specialist",
        priority: 0,
        channel: "slack",
      },
    ];

    const payload = captureJson(() => {
      new InstancesRoutesCommands().set(
        "ravi-rbbt-slack",
        "group:c0abc123",
        "session",
        "specialist-fixed",
        undefined,
        true,
      );
    });

    expect(detachCalls).toEqual([
      expect.objectContaining({
        accountId: "ravi-rbbt-slack",
        pattern: "group:c0abc123",
        targetAgent: "specialist",
        channel: "slack",
      }),
    ]);
    expect(payload.stickyAttach).toEqual({ overrides: stickyOverrides });
  });

  it("stores X@lid as lid:X and verifies live effect instead of skipping it as broad", () => {
    liveWinner = {
      route: { pattern: "lid:224420715061374" },
      agentId: "john",
    };

    const payload = captureJson(() => {
      new InstancesRoutesCommands().add(
        "main",
        "224420715061374@lid",
        "john",
        undefined,
        undefined,
        undefined,
        undefined,
        "whatsapp",
        undefined,
        true,
      );
    });

    expect(routes).toContainEqual(expect.objectContaining({ pattern: "lid:224420715061374", agent: "john" }));
    expect((payload.route as Record<string, unknown>).pattern).toBe("lid:224420715061374");
    expect((payload.liveEffect as Record<string, unknown>).status).toBe("verified");
    expect((payload.liveEffect as Record<string, unknown>).verified).toBe(true);
    expect(matchRouteCalls).toContainEqual(expect.objectContaining({ phone: "lid:224420715061374" }));
  });

  it("sets dmScope on an allowlist+whatsapp @lid route without soft-deleting", () => {
    const addPayload = captureJson(() => {
      new InstancesRoutesCommands().add(
        "main",
        "224420715061374@lid",
        "john",
        undefined,
        "allowlist",
        undefined,
        undefined,
        "whatsapp",
        undefined,
        true,
      );
    });

    expect((addPayload.route as Record<string, unknown>).pattern).toBe("lid:224420715061374");
    expect((addPayload.route as Record<string, unknown>).policy).toBe("allowlist");
    expect((addPayload.route as Record<string, unknown>).channel).toBe("whatsapp");

    const payload = captureJson(() => {
      new InstancesRoutesCommands().set(
        "main",
        "224420715061374@lid",
        "dmScope",
        "per-account-channel-peer",
        undefined,
        true,
      );
    });

    expect(payload.status).toBe("updated");
    expect(payload.key).toBe("dmScope");
    expect(payload.value).toBe("per-account-channel-peer");
    expect((payload.route as Record<string, unknown>).dmScope).toBe("per-account-channel-peer");
    expect((payload.route as Record<string, unknown>).pattern).toBe("lid:224420715061374");
    expect(deleteRouteCalls).toEqual([]);
    expect(routes).toContainEqual(
      expect.objectContaining({
        pattern: "lid:224420715061374",
        dmScope: "per-account-channel-peer",
        policy: "allowlist",
        channel: "whatsapp",
      }),
    );
  });

  it("sets dmScope when the operator passes lid:X for a stored lid route", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "lid:224420715061374",
        agent: "john",
        policy: "allowlist",
        channel: "whatsapp",
      },
    ];

    const payload = captureJson(() => {
      new InstancesRoutesCommands().set(
        "main",
        "lid:224420715061374",
        "dmScope",
        "per-account-channel-peer",
        undefined,
        true,
      );
    });

    expect(payload.status).toBe("updated");
    expect((payload.route as Record<string, unknown>).dmScope).toBe("per-account-channel-peer");
    expect(deleteRouteCalls).toEqual([]);
  });

  it("looks up stored lid:X routes when the operator passes X@lid", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "lid:224420715061374",
        agent: "john",
      },
    ];
    liveWinner = {
      route: { pattern: "lid:224420715061374" },
      agentId: "john",
    };

    const payload = captureJson(() => {
      new RoutesCommands().show("main", "224420715061374@lid", true);
    });

    expect((payload.route as Record<string, unknown>).pattern).toBe("lid:224420715061374");
    expect(payload.pattern).toBe("lid:224420715061374");
  });

  it("deletes leftover bare-digit LID sessions and *-dm-<last6> names without touching agent:main:main", () => {
    liveWinner = {
      route: { pattern: "lid:224420715061374" },
      agentId: "john",
    };
    sessions = [
      {
        sessionKey: "agent:main:dm:224420715061374",
        agentId: "main",
        accountId: "main",
        lastAccountId: "main",
        name: "main-dm-061374",
      },
      {
        sessionKey: "agent:alex:whatsapp:main:dm:999",
        agentId: "alex",
        accountId: "main",
        lastAccountId: "main",
        name: "alex-dm-061374",
      },
      {
        sessionKey: "agent:main:main",
        agentId: "main",
        accountId: "main",
        lastAccountId: "main",
        name: "main",
      },
    ];

    const payload = captureJson(() => {
      new InstancesRoutesCommands().add(
        "main",
        "lid:224420715061374",
        "john",
        undefined,
        undefined,
        undefined,
        undefined,
        "whatsapp",
        undefined,
        true,
      );
    });

    expect(payload.cleanedSessions).toBe(2);
    expect(deletedSessionKeys.sort()).toEqual(["agent:alex:whatsapp:main:dm:999", "agent:main:dm:224420715061374"]);
    expect(sessions.map((session) => session.sessionKey)).toEqual(["agent:main:main"]);
  });

  it("deletes an exact phone DM session and asks route subscriptions to detach", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "5511999999999",
        agent: "michael-test",
        channel: "whatsapp",
      },
    ];
    sessions = [
      {
        sessionKey: "agent:michael-test:whatsapp:main:dm:5511999999999",
        agentId: "michael-test",
        accountId: "main",
        lastAccountId: "main",
      },
      {
        sessionKey: "agent:michael-test:whatsapp:main:dm:55119999999999",
        agentId: "michael-test",
        accountId: "main",
        lastAccountId: "main",
      },
      {
        sessionKey: "agent:nba-front-user:whatsapp:main:dm:5511999999999",
        agentId: "nba-front-user",
        accountId: "main",
        lastAccountId: "main",
      },
    ];

    const payload = captureJson(() => {
      new InstancesRoutesCommands().set("main", "5511999999999", "agent", "nba-front-user", undefined, true);
    });

    expect(payload.cleanedSessions).toBe(1);
    expect(payload.detachedSubscriptions).toBe(0);
    expect(deletedSessionKeys).toEqual(["agent:michael-test:whatsapp:main:dm:5511999999999"]);
    expect(detachCalls).toEqual([
      expect.objectContaining({
        accountId: "main",
        pattern: "5511999999999",
        targetAgent: "nba-front-user",
        channel: "whatsapp",
      }),
    ]);
    expect(sessions.map((session) => session.sessionKey).sort()).toEqual([
      "agent:michael-test:whatsapp:main:dm:55119999999999",
      "agent:nba-front-user:whatsapp:main:dm:5511999999999",
    ]);
  });

  it("keeps a session that still has an explicit attach when the route agent changes", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "5511999999999",
        agent: "michael-test",
      },
    ];
    const sessionKey = "agent:michael-test:whatsapp:main:dm:5511999999999";
    explicitSessionKeys.add(sessionKey);
    sessions = [
      {
        sessionKey,
        agentId: "michael-test",
        accountId: "main",
        lastAccountId: "main",
      },
    ];
    stickyDetachResult = { detached: 0, preserved: [{ chatId: "chat_dm", explicit: true }] };
    stickyOverrides = [
      {
        chatId: "chat_dm",
        sessionKey,
        agentId: "michael-test",
        attachedByType: "user",
        attachedReason: "cli-attach",
        explicit: true,
        detachCommand: `ravi sessions detach ${sessionKey} --chat chat_dm`,
      },
    ];

    const payload = captureJson(() => {
      new InstancesRoutesCommands().set("main", "5511999999999", "agent", "nba-front-user", undefined, true);
    });

    expect(deletedSessionKeys).toEqual([]);
    expect(payload.cleanedSessions).toBe(0);
    expect(payload.detachedSubscriptions).toBe(0);
    const sticky = payload.stickyAttach as { overrides: Array<Record<string, unknown>> };
    expect(sticky.overrides[0]?.explicit).toBe(true);
    expect(sticky.overrides[0]?.agentId).toBe("michael-test");
  });

  it("warns in routes explain when a subscription still overrides the live winner", () => {
    routes = [
      {
        id: 1,
        accountId: "main",
        pattern: "5511999999999",
        agent: "nba-front-user",
        channel: "whatsapp",
      },
    ];
    liveWinner = {
      route: { pattern: "5511999999999" },
      agentId: "nba-front-user",
    };
    stickyOverrides = [
      {
        chatId: "chat_dm",
        sessionKey: "agent:michael-test:whatsapp:main:dm:5511999999999",
        agentId: "michael-test",
        attachedByType: "user",
        attachedReason: "cli-attach",
        explicit: true,
        detachCommand: "ravi sessions detach agent:michael-test:whatsapp:main:dm:5511999999999 --chat chat_dm",
      },
    ];

    const output = captureLogs(() => {
      new RoutesCommands().explain("main", "5511999999999", "whatsapp");
    });

    expect(output).toContain("Live effect:   verified");
    expect(output).toContain("Winning agent: nba-front-user");
    expect(output).toContain("Sticky attach: an active subscription still overrides the live route agent");
    expect(output).toContain("agent michael-test, explicit attach");
    expect(output).toContain("ravi sessions detach agent:michael-test:whatsapp:main:dm:5511999999999 --chat chat_dm");
  });
});

describe("instances/routes agent-first contract", () => {
  beforeEach(() => {
    routes = [];
    instanceNames = new Set(["main"]);
    deleteInstanceCalls = [];
    contactStatuses = new Map();
    allowContactCalls = [];
    liveWinner = null;
    matchRouteCalls = [];
    sessions = [];
    deletedSessionKeys = [];
    detachCalls = [];
    stickyDetachResult = { detached: 0, preserved: [] };
    stickyOverrides = [];
    explicitSessionKeys = new Set();
    pendingEntries = [];
    deleteRouteCalls = [];
  });

  function captureThrown(run: () => unknown): unknown {
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      run();
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    return thrown;
  }

  it("soft-deletes the instance immediately without --execute", () => {
    const payload = captureJson(() => {
      new InstancesCommands().delete("main", true);
    });

    expect(payload.status).toBe("deleted");
    expect(deleteInstanceCalls).toEqual(["main"]);
    expect(instanceNames.has("main")).toBe(false);
  });

  it("emits INSTANCE_CONNECT_TIMEOUT when an instance connection times out", async () => {
    const lines: string[] = [];
    const originalLog = console.log;
    const originalSetTimeout = globalThis.setTimeout;
    const timeoutDelays: number[] = [];
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      timeoutDelays.push(delay ?? 0);
      queueMicrotask(() => callback(...args));
      return 1;
    }) as unknown as typeof setTimeout;
    try {
      const result = new InstancesCommands().connect("main", undefined, undefined, true).then(
        () => undefined,
        (error: unknown) => error,
      );
      const caught = await result;

      expect(timeoutDelays).toEqual([120_000]);
      expect(caught).toBeInstanceOf(ContractError);
      const contractError = caught as InstanceType<typeof ContractError>;
      expect(contractError.code).toBe("INSTANCE_CONNECT_TIMEOUT");
      expect(contractError.exitCode).toBe(1);
      expect(contractError.details.retryable).toBe(true);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({
        success: false,
        op: "instances connect",
        error: { code: "INSTANCE_CONNECT_TIMEOUT", retryable: true },
      });
    } finally {
      console.log = originalLog;
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  it("emits INSTANCE_NOT_FOUND envelope with suggestions on --json (exit 1)", () => {
    instanceNames = new Set(["main", "vendas"]);

    const thrown = captureThrown(() => new InstancesCommands().delete("mainn", true));

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    const envelope = contractError.envelope();
    expect(envelope.success).toBe(false);
    expect(envelope.op).toBe("instances delete");
    expect(envelope.error.code).toBe("INSTANCE_NOT_FOUND");
    expect(envelope.error.suggestions).toContain("main");
    expect((envelope.error.suggestions as string[]).length).toBeLessThanOrEqual(3);
    expect(deleteInstanceCalls).toHaveLength(0);
  });

  it("takes routes for a native account that has a channel line and no instance, and still refuses an unknown name", () => {
    channelLines.set("hana", { name: "hana", provider: "whatsapp" });
    routerConfigOverride = { agents: { main: { id: "main" } } };

    const added = captureJson(() =>
      new InstancesRoutesCommands().add(
        "hana",
        "5511900000003",
        "main",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
    );
    expect((added.route as Record<string, unknown>).accountId).toBe("hana");

    const listed = captureJson(() => new RoutesCommands().list("hana", true));
    expect(listed.total).toBe(1);

    captureLogs(() => new InstancesRoutesCommands().remove("hana", "5511900000003", undefined, true));
    expect(deleteRouteCalls).toEqual([{ pattern: "5511900000003", accountId: "hana" }]);

    const thrown = captureThrown(() => new RoutesCommands().list("nobody", true));
    expect((thrown as InstanceType<typeof ContractError>).envelope().error.code).toBe("INSTANCE_NOT_FOUND");
  });

  it("does not treat a soft-deleted channel line as an account", () => {
    channelLines.set("gone", { name: "gone", provider: "whatsapp", deletedAt: 1 });
    const thrown = captureThrown(() => new RoutesCommands().list("gone", true));
    expect((thrown as InstanceType<typeof ContractError>).envelope().error.code).toBe("INSTANCE_NOT_FOUND");
  });

  it("emits ROUTE_NOT_FOUND envelope with pattern suggestions on --json (exit 1)", () => {
    routes = [{ id: 1, accountId: "main", pattern: "5511999*", agent: "sales" }];

    const thrown = captureThrown(() => new InstancesRoutesCommands().remove("main", "5511*", undefined, true));

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("instances routes remove");
    expect(envelope.error.code).toBe("ROUTE_NOT_FOUND");
    expect(envelope.error.suggestions).toContain("5511999*");
    expect(routes).toHaveLength(1);
  });

  it("soft-deletes an instance route immediately without --execute", () => {
    routes = [{ id: 1, accountId: "main", pattern: "5511*", agent: "sales", priority: 7, channel: "whatsapp" }];

    const payload = captureJson(() => {
      new InstancesRoutesCommands().remove("main", "5511*", undefined, true);
    });

    expect(payload.status).toBe("removed");
    expect(routes).toHaveLength(0);
  });

  it("minimizes pending reject to instance, kind, and presence flags", () => {
    pendingEntries = [
      {
        accountId: "main",
        phone: "+5511999997777",
        name: "PRIVATE_MESSAGE_8K2R",
        chatId: "PRIVATE_MESSAGE_8K2R",
        isGroup: false,
        createdAt: 1,
        updatedAt: 2,
      },
    ];

    const thrown = captureThrown(() => new InstancesPendingCommands().reject("main", "+5511999997777", true));

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("instances pending reject");
    expect(envelope.error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(envelope.error.plan).toEqual({
      instance: "main",
      contactPresent: true,
      pendingFound: true,
      kind: "contact",
      phonePresent: true,
      chatIdPresent: true,
      namePresent: true,
    });
    const serialized = JSON.stringify(envelope.error.plan);
    expect(serialized).not.toContain("+5511999997777");
    expect(serialized).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(pendingEntries).toHaveLength(1);
  });

  it("rejects the pending entry with --execute", () => {
    pendingEntries = [
      {
        accountId: "main",
        phone: "5511999999999",
        name: "Alice",
        chatId: "5511999999999",
        isGroup: false,
        createdAt: 1,
        updatedAt: 2,
      },
    ];

    const payload = captureJson(() => {
      new InstancesPendingCommands().reject("main", "5511999999999", true, true);
    });

    expect(payload.status).toBe("rejected");
    expect(pendingEntries).toHaveLength(0);
  });

  it("supports --fields compact mode on routes list", () => {
    routes = [{ id: 1, accountId: "main", pattern: "5511*", agent: "sales", priority: 7, channel: "whatsapp" }];

    const payload = captureJson(() => {
      new RoutesCommands().list(undefined, true, undefined, undefined, undefined, "pattern,agent");
    });

    const items = payload.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]).sort()).toEqual(["agent", "pattern"]);
  });

  it("supports --fields compact mode on instances list", async () => {
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      await new InstancesCommands().list(true, undefined, undefined, undefined, "name,channel");
    } finally {
      console.log = originalLog;
    }

    const payload = JSON.parse(lines.join("\n")) as Record<string, unknown>;
    const items = payload.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]).sort()).toEqual(["channel", "name"]);
  });
});
