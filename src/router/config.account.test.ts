import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { patchChannelAccountDefaults, readChannelAccountConfig } from "../channels/account-config.js";
import { loadRouterConfig } from "./config.js";
import { matchRoute } from "./resolver.js";
import { dbCreateRoute, dbUpsertInstance, dbUpsertChannel, dbUpdateChannel } from "./router-db.js";

let stateDir: string | null = null;

function line(name: string, defaults: Record<string, unknown> | undefined, mode?: "active" | "shadow") {
  dbUpsertChannel({ name, provider: "whatsapp", ...(mode ? { mode } : {}), ...(defaults ? { defaults } : {}) });
}

describe("account config kept on a channel line", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-config-account-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("gives an account with no instance its default agent and policies from the line", () => {
    line("acct-a", { account: { agent: "main", dmPolicy: "closed", groupPolicy: "allowlist" } });

    const config = loadRouterConfig();
    expect(config.accountAgents["acct-a"]).toBe("main");
    expect(config.instances["acct-a"]).toMatchObject({
      name: "acct-a",
      channel: "whatsapp",
      agent: "main",
      dmPolicy: "closed",
      groupPolicy: "allowlist",
    });
  });

  it("routes an account with no instance through the routes table and the line's default agent", () => {
    line("acct-b", { account: { agent: "main" } });
    dbCreateRoute({ pattern: "5511900000001", accountId: "acct-b", agent: "main", priority: 5 });

    const config = loadRouterConfig();
    const hit = matchRoute(config, { phone: "5511900000001", accountId: "acct-b", channel: "whatsapp" });
    expect(hit?.route?.pattern).toBe("5511900000001");
    expect(hit?.agentId).toBe("main");
  });

  it("falls back to the line's default agent when no route matches", () => {
    line("acct-e", { account: { agent: "main" } });
    const hit = matchRoute(loadRouterConfig(), { phone: "5511900000002", accountId: "acct-e", channel: "whatsapp" });
    expect(hit?.agentId).toBe("main");
  });

  it("leaves a line with no account config, and every existing account, exactly as before", () => {
    line("acct-c", { neutralDispatch: true });
    dbUpsertInstance({ name: "old", channel: "whatsapp", agent: "main", dmPolicy: "pairing", groupPolicy: "closed" });

    const config = loadRouterConfig();
    expect(config.instances["acct-c"]).toBeUndefined();
    expect(config.accountAgents["acct-c"]).toBeUndefined();
    expect(config.instances.old?.dmPolicy).toBe("pairing");
    expect(config.accountAgents.old).toBe("main");
  });

  it("keeps the instance as the base and lets only an ACTIVE line override it, key by key", () => {
    dbUpsertInstance({ name: "mig", channel: "whatsapp", agent: "main", dmPolicy: "pairing", groupPolicy: "closed" });
    line("mig", { account: { dmPolicy: "open" } }, "shadow");
    expect(loadRouterConfig().instances.mig?.dmPolicy).toBe("pairing");

    dbUpdateChannel("mig", { mode: "active" });
    const active = loadRouterConfig().instances.mig;
    expect(active?.dmPolicy).toBe("open");
    expect(active?.groupPolicy).toBe("closed");
    expect(active?.agent).toBe("main");
  });

  it("drops invalid stored values instead of failing the router load", () => {
    line("acct-d", { account: { agent: "main", dmPolicy: "nonsense", dmScope: 7 } });
    const config = loadRouterConfig();
    expect(config.instances["acct-d"]?.agent).toBe("main");
    expect(config.instances["acct-d"]?.dmPolicy).toBe("open");
  });
});

describe("patchChannelAccountDefaults", () => {
  it("sets and clears one key without touching the dispatcher flags or the other account keys", () => {
    const start = { neutralDispatch: true, account: { agent: "main", dmPolicy: "closed" } };
    const set = patchChannelAccountDefaults(start, "groupPolicy", "open");
    expect(set).toEqual({ neutralDispatch: true, account: { agent: "main", dmPolicy: "closed", groupPolicy: "open" } });

    const cleared = patchChannelAccountDefaults(set, "dmPolicy", null);
    expect(cleared).toEqual({ neutralDispatch: true, account: { agent: "main", groupPolicy: "open" } });
  });

  it("removes the account object when its last key is cleared, and the defaults when nothing is left", () => {
    expect(patchChannelAccountDefaults({ neutralDispatch: true, account: { agent: "main" } }, "agent", null)).toEqual({
      neutralDispatch: true,
    });
    expect(patchChannelAccountDefaults({ account: { agent: "main" } }, "agent", null)).toBeNull();
  });

  it("rejects a value outside the policy's set with the valid values in the message", () => {
    expect(() => patchChannelAccountDefaults(null, "dmPolicy", "everyone")).toThrow(/open, pairing, closed/);
    expect(() => patchChannelAccountDefaults(null, "agent", "  ")).toThrow(/cannot be empty/);
  });

  it("reads back what it wrote", () => {
    const written = patchChannelAccountDefaults(null, "dmScope", "per-peer");
    expect(readChannelAccountConfig(written)).toEqual({ dmScope: "per-peer" });
  });
});
