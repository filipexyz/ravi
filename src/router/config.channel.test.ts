import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { loadRouterConfig } from "./config.js";
import { matchRoute } from "./resolver.js";
import { dbCreateRoute } from "./router-db.js";

let stateDir: string | null = null;

describe("router config route projection", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-config-channel-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("carries a route's channel so a channel-restricted lid: route stays on its channel", () => {
    dbCreateRoute({ pattern: "lid:178035101794451", accountId: "main", agent: "main", priority: 10, channel: "slack" });
    dbCreateRoute({ pattern: "*", accountId: "main", agent: "main", priority: 0 });

    const config = loadRouterConfig();
    expect(config.routes.find((r) => r.pattern === "lid:178035101794451")?.channel).toBe("slack");

    const result = matchRoute(config, {
      phone: "5511947879044",
      phoneAliases: ["lid:178035101794451"],
      accountId: "main",
      channel: "whatsapp",
    });
    expect(result?.route?.pattern).toBe("*");
  });
});
