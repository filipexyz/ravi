import "reflect-metadata";
import { serve, sleep } from "bun";
import { describe, expect, it } from "bun:test";
import { Command, CommandAccess, Group } from "../../cli/decorators.js";
import { buildRegistry } from "../../cli/registry-snapshot.js";
import type { ContextRecord } from "../../router/router-db.js";
import {
  BUN_MAX_IDLE_TIMEOUT_SECONDS,
  extendRequestIdle,
  gatewayRequestIdleTimeoutSeconds,
  idleSecondsForRemoteWait,
  raviHttpServeOptions,
  type RequestTimeoutServer,
} from "./http-serve.js";
import { buildRouteTable } from "./route-table.js";
import { createGatewayHandlerContext, handleGatewayRequest } from "./server.js";

// Review of #1221, N1: the daemon's TCP listener closed any request idle for 30 s, so a CLI over
// RAVI_GATEWAY_URL running `apps run` (declared wait 600 s) saw a reset while the command still ran.
// Review of #1237, B1: the longer wait is given only after the caller's credential is accepted.

@Group({ name: "waitprobe", description: "Declared wait probe", scope: "open" })
class WaitProbeCommands {
  @Command({ name: "two-min", description: "Declares 120 s", remoteTimeoutMs: 120_000 })
  @CommandAccess({ kind: "read", resource: "waitprobe", action: "two-min", risk: "low" })
  twoMin() {
    return { ok: true };
  }

  @Command({ name: "ten-min", description: "Declares 600 s", remoteTimeoutMs: 600_000 })
  @CommandAccess({ kind: "read", resource: "waitprobe", action: "ten-min", risk: "low" })
  tenMin() {
    return { ok: true };
  }

  @Command({ name: "default", description: "Declares nothing" })
  @CommandAccess({ kind: "read", resource: "waitprobe", action: "default", risk: "low" })
  plain() {
    return { ok: true };
  }
}

@Group({ name: "waitguard", description: "Declared wait behind command access", scope: "resource" })
class WaitGuardCommands {
  @Command({ name: "two-min", description: "Declares 120 s", remoteTimeoutMs: 120_000 })
  @CommandAccess({ kind: "read", resource: "waitguard", action: "two-min", risk: "low" })
  twoMin() {
    return { ok: true };
  }
}

const registry = buildRegistry([WaitProbeCommands, WaitGuardCommands]);
const table = buildRouteTable(registry);
const post = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://127.0.0.1/api/v1/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: "{}",
  });

const validContext: ContextRecord = {
  contextId: "ctx_wait_probe",
  contextKey: "rctx_wait_probe_valid",
  kind: "turn-runtime",
  agentId: "wait-agent",
  capabilities: [{ permission: "execute", objectType: "group", objectId: "waitprobe" }],
  metadata: { authorityMode: "delegated" },
  createdAt: Date.now(),
};

describe("gateway request idle wait", () => {
  it("gives a command its declared wait plus margin", () => {
    expect(gatewayRequestIdleTimeoutSeconds(table, post("waitprobe/two-min"))).toBe(135);
  });

  it("caps a declared wait above Bun's limit at that limit instead of removing the cut", () => {
    expect(idleSecondsForRemoteWait(600_000)).toBe(BUN_MAX_IDLE_TIMEOUT_SECONDS);
    expect(gatewayRequestIdleTimeoutSeconds(table, post("waitprobe/ten-min"))).toBe(BUN_MAX_IDLE_TIMEOUT_SECONDS);
    expect(idleSecondsForRemoteWait(1)).toBeGreaterThan(0);
  });

  it("keeps the listener default for commands without a longer wait, unknown paths and non-POST", () => {
    expect(gatewayRequestIdleTimeoutSeconds(table, post("waitprobe/default"))).toBeNull();
    expect(gatewayRequestIdleTimeoutSeconds(table, post("nope/nothing"))).toBeNull();
    expect(
      gatewayRequestIdleTimeoutSeconds(table, new Request("http://127.0.0.1/api/v1/waitprobe/two-min")),
    ).toBeNull();
  });
});

const noAccessContext: ContextRecord = {
  ...validContext,
  contextId: "ctx_wait_probe_no_access",
  contextKey: "rctx_wait_probe_no_access",
  capabilities: [],
};

describe("the gateway extends the wait only after authentication", () => {
  function gatewayWithRecorder() {
    const ctx = createGatewayHandlerContext({
      registry,
      auth: {
        resolveContext: (token) =>
          token === validContext.contextKey
            ? validContext
            : token === noAccessContext.contextKey
              ? noAccessContext
              : null,
      },
    });
    const calls: number[] = [];
    const server: RequestTimeoutServer = { timeout: (_request, seconds) => calls.push(seconds) };
    const options = raviHttpServeOptions({
      hostname: "127.0.0.1",
      port: 0,
      allowRequestIdleExtension: true,
      fetch: async (request) =>
        (await handleGatewayRequest(request, ctx)) ?? new Response("not gateway", { status: 404 }),
    });
    const send = (request: Request) =>
      (options.fetch as (request: Request, server?: RequestTimeoutServer) => Promise<Response>)(request, server);
    return { calls, send };
  }

  it("keeps the default cut for a request without a credential", async () => {
    const { calls, send } = gatewayWithRecorder();
    await send(post("waitprobe/two-min"));
    expect(calls).toEqual([]);
  });

  it("keeps the default cut for a request with an invalid credential", async () => {
    const { calls, send } = gatewayWithRecorder();
    const response = await send(post("waitprobe/two-min", { authorization: "Bearer rctx_not_a_real_context" }));
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("keeps the default cut for an authenticated caller the command refuses (review of #1237, N1)", async () => {
    const { calls, send } = gatewayWithRecorder();
    const response = await send(post("waitguard/two-min", { authorization: `Bearer ${noAccessContext.contextKey}` }));
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("gives an authenticated caller the command's declared wait", async () => {
    const { calls, send } = gatewayWithRecorder();
    await send(post("waitprobe/two-min", { authorization: `Bearer ${validContext.contextKey}` }));
    expect(calls).toEqual([135]);
  });
});

describe("a request whose wait was extended survives the listener's idle cut", () => {
  it("one without the extension is closed", async () => {
    const server = serve(
      raviHttpServeOptions({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 1,
        allowRequestIdleExtension: true,
        fetch: async (request) => {
          if (request.headers.get("authorization") === "Bearer ok") extendRequestIdle(request, 15);
          // Bun checks idle sockets on a coarse tick (a few seconds), so the handler outlasts several ticks.
          await sleep(6_000);
          return new Response("answered");
        },
      }),
    );
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const [anonymous, authenticated] = await Promise.all([
        fetch(`${base}/x`).then(
          (response) => response.text(),
          (error: unknown) => `reset: ${(error as Error).message}`,
        ),
        fetch(`${base}/x`, { headers: { authorization: "Bearer ok" } }).then((response) => response.text()),
      ]);
      expect(anonymous).toStartWith("reset:");
      expect(authenticated).toBe("answered");
    } finally {
      server.stop(true);
    }
  }, 20_000);
});

describe("the extension stays with its request on a keep-alive socket (review of #1237, N2)", () => {
  // Measured on Bun 1.3.3: a request that reuses the socket of an extended request is cut on the same
  // schedule as one that reuses a plain socket. The extension does not carry to the next request.
  async function secondRequestOnReusedSocket(extendFirst: boolean): Promise<{ reset: boolean; ms: number }> {
    const server = serve(
      raviHttpServeOptions({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 1,
        allowRequestIdleExtension: true,
        fetch: async (request) => {
          if (new URL(request.url).pathname === "/first") {
            if (extendFirst) extendRequestIdle(request, 30);
            return new Response("first");
          }
          await sleep(20_000);
          return new Response("second");
        },
      }),
    );
    try {
      const base = `http://127.0.0.1:${server.port}`;
      await (await fetch(`${base}/first`)).text();
      const started = Date.now();
      const reset = await fetch(`${base}/second`).then(
        async (response) => {
          await response.text();
          return false;
        },
        () => true,
      );
      return { reset, ms: Date.now() - started };
    } finally {
      server.stop(true);
    }
  }

  it("cuts the next request on the same socket well before the extended wait", async () => {
    const extended = await secondRequestOnReusedSocket(true);
    expect(extended.reset).toBe(true);
    expect(extended.ms).toBeLessThan(15_000);
  }, 30_000);
});
