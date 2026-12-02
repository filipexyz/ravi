import "reflect-metadata";
import { serve, sleep } from "bun";
import { describe, expect, it } from "bun:test";
import { Command, CommandAccess, Group } from "../../cli/decorators.js";
import { buildRegistry } from "../../cli/registry-snapshot.js";
import {
  BUN_MAX_IDLE_TIMEOUT_SECONDS,
  gatewayRequestIdleTimeoutSeconds,
  idleSecondsForRemoteWait,
  raviHttpServeOptions,
} from "./http-serve.js";
import { buildRouteTable } from "./route-table.js";

// Review of #1221, N1: the daemon's TCP listener closed any request idle for 30 s, so a CLI over
// RAVI_GATEWAY_URL running `apps run` (declared wait 600 s) saw a reset while the command still ran.
// A command that declares a longer wait now gets it on its own request.

@Group({ name: "waitprobe", description: "Declared wait probe", scope: "open" })
class WaitProbeCommands {
  @Command({ name: "two-min", description: "Declares 120 s", remoteTimeoutMs: 120_000 })
  @CommandAccess({ kind: "read", resource: "waitprobe", action: "two-min", risk: "low" })
  twoMin() {}

  @Command({ name: "ten-min", description: "Declares 600 s", remoteTimeoutMs: 600_000 })
  @CommandAccess({ kind: "read", resource: "waitprobe", action: "ten-min", risk: "low" })
  tenMin() {}

  @Command({ name: "default", description: "Declares nothing" })
  @CommandAccess({ kind: "read", resource: "waitprobe", action: "default", risk: "low" })
  plain() {}
}

const table = buildRouteTable(buildRegistry([WaitProbeCommands]));
const post = (path: string) => new Request(`http://127.0.0.1/api/v1/${path}`, { method: "POST" });

describe("gateway request idle wait", () => {
  it("gives a command its declared wait plus margin", () => {
    expect(gatewayRequestIdleTimeoutSeconds(table, post("waitprobe/two-min"))).toBe(135);
  });

  it("turns the idle cut off when the declared wait is above what Bun can hold", () => {
    expect(idleSecondsForRemoteWait(600_000)).toBe(0);
    expect(gatewayRequestIdleTimeoutSeconds(table, post("waitprobe/ten-min"))).toBe(0);
    expect(idleSecondsForRemoteWait((BUN_MAX_IDLE_TIMEOUT_SECONDS - 15) * 1000)).toBe(BUN_MAX_IDLE_TIMEOUT_SECONDS);
  });

  it("keeps the listener default for commands without a longer wait, unknown paths and non-POST", () => {
    expect(gatewayRequestIdleTimeoutSeconds(table, post("waitprobe/default"))).toBeNull();
    expect(gatewayRequestIdleTimeoutSeconds(table, post("nope/nothing"))).toBeNull();
    expect(
      gatewayRequestIdleTimeoutSeconds(table, new Request("http://127.0.0.1/api/v1/waitprobe/two-min")),
    ).toBeNull();
  });

  it("a request with a longer wait survives the listener's idle cut; one without it is closed", async () => {
    const server = serve(
      raviHttpServeOptions({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 1,
        fetch: async () => {
          // Bun checks idle sockets on a coarse tick (a few seconds), so the handler outlasts several ticks.
          await sleep(6_000);
          return new Response("answered");
        },
        requestIdleTimeoutSeconds: (request) => (new URL(request.url).pathname === "/long" ? 15 : null),
      }),
    );
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const [short, long] = await Promise.all([
        fetch(`${base}/short`).then(
          (response) => response.text(),
          (error: unknown) => `reset: ${(error as Error).message}`,
        ),
        fetch(`${base}/long`).then((response) => response.text()),
      ]);
      expect(short).toStartWith("reset:");
      expect(long).toBe("answered");
    } finally {
      server.stop(true);
    }
  }, 20_000);
});
