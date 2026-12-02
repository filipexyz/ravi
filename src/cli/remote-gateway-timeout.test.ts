import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCommandsMetadata } from "./decorators.js";
import { AppsCommands } from "./commands/apps.js";
import { APPS_RUN_REMOTE_TIMEOUT_MS } from "../apps/index.js";
import { startHostCliGateway, type HostCliGatewayHandle } from "./host-cli-gateway.js";
import {
  dispatchRemote,
  gatewayTransportFailureError,
  GatewayResponseTimeoutError,
  REMOTE_GATEWAY_DEFAULT_TIMEOUT_MS,
} from "./remote-gateway.js";

// 02/12: `ravi apps run blog publish` from a turn ran ~80 s. The gateway client waited 30 s, Bun emitted `timeout`
// but never `error` after `req.destroy(error)`, the promise never settled, and the CLI exited 0 with no output while
// the daemon kept running the app (which failed with exit 1). These tests run the real Bun HTTP client against the
// real host CLI gateway socket: a client that never settles hangs the test instead of passing.

const tempDirs: string[] = [];
const handles: HostCliGatewayHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.stop();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function gatewayAnsweringAfter(delayMs: number | null) {
  const dir = mkdtempSync(join(tmpdir(), "ravi-gw-timeout-"));
  tempDirs.push(dir);
  const socketPath = join(dir, "cli-gateway.sock");
  const handle = await startHostCliGateway({
    socketPath,
    handleRequest: async () => {
      if (delayMs === null) return new Promise<Response>(() => {});
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return Response.json({ ok: true, payload: "x".repeat(100_000) });
    },
  });
  expect(handle).not.toBeNull();
  handles.push(handle!);
  return { url: `unix://${socketPath}`, source: "host-socket" as const, socketPath };
}

function send(config: Awaited<ReturnType<typeof gatewayAnsweringAfter>>, timeoutMs: number) {
  return dispatchRemote({
    groupSegments: ["apps"],
    command: "run",
    body: { id: "blog", json: true },
    config,
    contextKey: "rctx_test",
    cwd: "/tmp",
    timeoutMs,
  });
}

describe("gateway client response deadline", () => {
  it("rejects with GatewayResponseTimeoutError when the gateway does not answer in time", async () => {
    const config = await gatewayAnsweringAfter(null);
    const started = Date.now();
    const error = await send(config, 300).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(GatewayResponseTimeoutError);
    expect((error as GatewayResponseTimeoutError).timeoutMs).toBe(300);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("still resolves a full response that arrives before the deadline", async () => {
    const config = await gatewayAnsweringAfter(150);
    const result = await send(config, 2_000);
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body).payload).toHaveLength(100_000);
  });

  it("turns the timeout into GATEWAY_TIMEOUT: not retryable, may have run, names the wait", () => {
    const error = gatewayTransportFailureError("apps run", new GatewayResponseTimeoutError(30_000));
    expect(error.code).toBe("GATEWAY_TIMEOUT");
    expect(error.exitCode).not.toBe(0);
    const details = error.details as Record<string, unknown>;
    expect(details.retryable).toBe(false);
    expect(details.mayHaveRun).toBe(true);
    expect(error.message).toContain("30 s");
    expect(String(details.suggestedAction)).toContain("check the state");
  });

  it("keeps a refused or reset connection as the transient transport failure", () => {
    const error = gatewayTransportFailureError("apps run", Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    expect(error.code).toBe("SERVER_UNAVAILABLE");
  });
});

describe("apps run waits for long app operations", () => {
  it("declares a remote wait well above the 30 s default", () => {
    const run = getCommandsMetadata(AppsCommands).find((command) => command.name === "run");
    expect(run?.remoteTimeoutMs).toBe(APPS_RUN_REMOTE_TIMEOUT_MS);
    expect(APPS_RUN_REMOTE_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * REMOTE_GATEWAY_DEFAULT_TIMEOUT_MS);
  });
});
