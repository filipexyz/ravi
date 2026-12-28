import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { serve } from "bun";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsoleApiClient } from "../cloud-auth/client.js";
import {
  ConsoleRequestInterruptedError,
  classifyConsoleNetworkError,
  normalizeCloudAuthErrorCode,
} from "../cloud-auth/errors.js";
import { FetchCallerAbortError, FetchTimeoutError } from "../utils/paths.js";
import { renderAgentErrorText } from "../cli/agent-text.js";
import { remoteGatewayErrorToContractError } from "../cli/remote-gateway.js";
import { isConsoleUnavailable } from "../knowledge/client.js";
import { isLibraryOfflineError } from "../library/client.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { cloudErrorToContractError } from "../cli/cloud-error-contract.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { CONSOLE_PUBLISH_BUDGET_MARGIN_MS, publishArtifactToConsole } from "./publish-client.js";

/**
 * End to end through the real `ConsoleApiClient` and a real HTTP server that plays the Console: it accepts the publish
 * mutation, applies it, and answers later than the caller waits. This is the 21/12/2026 `pages ship` failure: the
 * publish went live and the caller was told the Console was unavailable.
 */

interface SimulatedConsole {
  url: string;
  hits: { me: number; uploadSession: number; publish: number };
  /** The publish mutation reached the Console and was applied (set before the delayed answer). */
  applied: boolean;
  /** Delay before each route answers. */
  delayMs: { me: number; uploadSession: number; publish: number };
  /** Answer the publish with this status instead of a success. */
  publishStatus: number;
  /** Answer the publish with its headers and a first chunk at once, and the rest of the body this long after. */
  publishBodyStallMs: number;
  stop: () => Promise<void>;
}

function startSimulatedConsole(): SimulatedConsole {
  const state = {
    hits: { me: 0, uploadSession: 0, publish: 0 },
    applied: false,
    delayMs: { me: 0, uploadSession: 0, publish: 0 },
    publishStatus: 200,
    publishBodyStallMs: 0,
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const server = serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/cli/me") {
        state.hits.me += 1;
        await sleep(state.delayMs.me);
        return Response.json({ user: { email: "dev@example.test" } });
      }
      if (path === "/api/cli/artifacts/upload-sessions") {
        state.hits.uploadSession += 1;
        await sleep(state.delayMs.uploadSession);
        return Response.json({ uploadSession: { id: "upl_1" }, uploadPolicy: { directUpload: false } });
      }
      if (path === "/api/cli/artifacts/publish") {
        state.hits.publish += 1;
        if (state.publishStatus === 200) simulated.applied = true;
        await sleep(state.delayMs.publish);
        if (state.publishBodyStallMs > 0) {
          const encoder = new TextEncoder();
          const stall = state.publishBodyStallMs;
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(encoder.encode('{"artifact":'));
                await sleep(stall);
                try {
                  controller.enqueue(encoder.encode('{"id":"art_1"},"routes":[]}'));
                  controller.close();
                } catch {
                  // The reader left: nothing to deliver.
                }
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        if (state.publishStatus !== 200) {
          return Response.json(
            { error: { code: "SERVER_UNAVAILABLE", message: "provider says: db host 10.0.0.7 is down" } },
            { status: state.publishStatus },
          );
        }
        return Response.json({
          artifact: { id: "art_1" },
          artifactVersion: { id: "ver_1" },
          release: { id: "rel_1", url: "https://example.test/p" },
          routes: [{ id: "route_1" }],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const simulated: SimulatedConsole = {
    url: `http://127.0.0.1:${server.port}`,
    hits: state.hits,
    applied: false,
    delayMs: state.delayMs,
    get publishBodyStallMs() {
      return state.publishBodyStallMs;
    },
    set publishBodyStallMs(value: number) {
      state.publishBodyStallMs = value;
    },
    get publishStatus() {
      return state.publishStatus;
    },
    set publishStatus(value: number) {
      state.publishStatus = value;
    },
    stop: async () => {
      await server.stop(true);
    },
  };
  return simulated;
}

const tempDirs: string[] = [];
let stateDir: string | null = null;
let console_: SimulatedConsole;
let source: string;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-publish-timeout-test-");
  console_ = startSimulatedConsole();
  const dir = await mkdtemp(join(tmpdir(), "ravi-publish-timeout-"));
  tempDirs.push(dir);
  await writeFile(join(dir, "index.html"), "<h1>Hello</h1>");
  source = dir;
});

afterEach(async () => {
  await console_.stop();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  if (stateDir) {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  }
});

function credentials(): CloudCredentials {
  return {
    version: 1,
    consoleUrl: console_.url,
    installationId: "ins_123",
    accessToken: "access-secret",
    refreshToken: "refresh-secret",
    accessTokenExpiresAt: "2099-05-10T00:00:00.000Z",
    refreshTokenExpiresAt: "2099-06-10T00:00:00.000Z",
    scopes: ["artifacts.publish"],
    user: { email: "dev@example.test" },
    organization: { id: "org_123", name: "Acme" },
    createdAt: "2026-05-09T00:00:00.000Z",
    updatedAt: "2026-05-09T00:00:00.000Z",
  };
}

function deps(extra: Record<string, unknown> = {}, clientTimeoutMs = 150) {
  const calls: Array<{ path: string; timeoutMs: number | undefined }> = [];
  const client = new ConsoleApiClient({
    consoleUrl: console_.url,
    timeoutMs: clientTimeoutMs,
    actorContact: () => null,
    fetch: (url, init, timeoutMs) => {
      calls.push({ path: new URL(url).pathname, timeoutMs });
      return import("../utils/paths.js").then(({ fetchWithTimeout }) =>
        fetchWithTimeout(url, init, timeoutMs ?? clientTimeoutMs),
      );
    },
  });
  return {
    calls,
    deps: {
      client,
      readCredentials: () => credentials(),
      writeCredentials: () => {},
      deleteCredentials: () => {},
      ...extra,
    },
  };
}

const shipOptions = { project: "proj", site: "docs", route: "/p", visibility: "private", publishToPages: true };

describe("pages ship: a slow publish the Console accepted", () => {
  it("reports an uncertain result, not an unavailable Console, and sends the mutation once", async () => {
    console_.delayMs.publish = 500;
    const { deps: d } = deps();

    const error = await publishArtifactToConsole(source, shipOptions, d).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(ConsoleRequestInterruptedError);
    const interrupted = error as ConsoleRequestInterruptedError;
    expect(interrupted.code).toBe("CONSOLE_REQUEST_TIMEOUT");
    expect(interrupted.mayHaveRun).toBe(true);
    expect(interrupted.retryable).toBe(false);
    // The Console received it and applied it: that is why the failure must not read as "unavailable, retry".
    expect(console_.applied).toBe(true);
    expect(console_.hits.publish).toBe(1);
    expect(console_.hits.uploadSession).toBe(1);
  });

  it("projects a contract with mayHaveRun, no retry, a read-state instruction and a sanitized cause", async () => {
    console_.delayMs.publish = 500;
    const { deps: d } = deps();
    const error = (await publishArtifactToConsole(source, shipOptions, d).then(
      () => null,
      (e: unknown) => e,
    )) as ConsoleRequestInterruptedError;

    const envelope = cloudErrorToContractError("pages ship", error).envelope();

    expect(envelope.error).toMatchObject({
      code: "CONSOLE_REQUEST_TIMEOUT",
      retryable: false,
      transient: true,
      mayHaveRun: true,
    });
    expect(envelope.error.message).toContain("did not answer the POST request within 150 ms");
    expect(String(envelope.error.suggestedAction)).toContain("ravi pages published");
    expect(String(envelope.error.suggestedAction)).toContain("do not repeat it blindly");
    expect(String(envelope.error.cause)).toContain("local deadline of 150 ms elapsed");
    expect(JSON.stringify(envelope)).not.toContain("access-secret");
    expect(JSON.stringify(envelope)).not.toContain("SERVER_UNAVAILABLE");
    expect(JSON.stringify(envelope)).not.toContain("[redacted:provider.body]");
  });

  it("waits the longer mutation deadline only for the publish and still succeeds", async () => {
    console_.delayMs.publish = 400;
    const { deps: d, calls } = deps({ mutationTimeoutMs: 3_000 });

    const result = await publishArtifactToConsole(source, { ...shipOptions, externalBudgetMs: 180_000 }, d);

    expect(result.success).toBe(true);
    expect(console_.hits.publish).toBe(1);
    const byPath = new Map(calls.map((call) => [call.path, call.timeoutMs]));
    // Every other Console call keeps the client default (no per-call deadline); only the mutation got 3 s.
    expect(byPath.get("/api/cli/me")).toBeUndefined();
    expect(byPath.get("/api/cli/artifacts/upload-sessions")).toBeUndefined();
    expect(byPath.get("/api/cli/artifacts/publish")).toBe(3_000);
  });

  it("does not widen the other calls: a slow upload-session still times out at the default deadline", async () => {
    console_.delayMs.uploadSession = 500;
    const { deps: d } = deps({ mutationTimeoutMs: 3_000 });

    const error = await publishArtifactToConsole(source, { ...shipOptions, externalBudgetMs: 180_000 }, d).then(
      () => null,
      (e: unknown) => e,
    );

    expect((error as ConsoleRequestInterruptedError).code).toBe("CONSOLE_REQUEST_TIMEOUT");
    expect(console_.hits.publish).toBe(0);
  });

  it("caps the mutation deadline by what is left of the caller's budget", async () => {
    let clock = 1_000_000;
    const { deps: d, calls } = deps({ mutationTimeoutMs: 120_000, nowMs: () => clock });
    // The upload steps spent 60 s of a 180 s budget before the mutation: 180 - 60 - margin is what is left.
    const original = d.client.createPageUploadSession.bind(d.client);
    d.client.createPageUploadSession = async (...args) => {
      clock += 60_000;
      return original(...args);
    };

    await publishArtifactToConsole(source, { ...shipOptions, externalBudgetMs: 180_000 }, d);

    const publishCall = calls.find((call) => call.path === "/api/cli/artifacts/publish");
    expect(publishCall?.timeoutMs).toBe(180_000 - 60_000 - CONSOLE_PUBLISH_BUDGET_MARGIN_MS);
  });

  it("counts the budget from the start of the command, not from the start of the publish", async () => {
    const clock = 1_000_000;
    const { deps: d, calls } = deps({ mutationTimeoutMs: 120_000, nowMs: () => clock });

    // The command spent 100 s on Console calls before it reached the publish.
    await publishArtifactToConsole(
      source,
      { ...shipOptions, externalBudgetMs: 180_000, externalBudgetStartedAt: clock - 100_000 },
      d,
    );

    const publishCall = calls.find((call) => call.path === "/api/cli/artifacts/publish");
    expect(publishCall?.timeoutMs).toBe(180_000 - 100_000 - CONSOLE_PUBLISH_BUDGET_MARGIN_MS);
  });

  it("does not send the mutation when the command already spent the budget before the publish", async () => {
    const clock = 1_000_000;
    const { deps: d } = deps({ nowMs: () => clock });

    const error = (await publishArtifactToConsole(
      source,
      { ...shipOptions, externalBudgetMs: 180_000, externalBudgetStartedAt: clock - 170_000 },
      d,
    ).then(
      () => null,
      (e: unknown) => e,
    )) as ConsoleRequestInterruptedError;

    expect(error.beforeSend).toBe(true);
    expect(console_.hits.publish).toBe(0);
  });

  it("does not send the final publish when the budget is already spent", async () => {
    let clock = 1_000_000;
    const { deps: d } = deps({ nowMs: () => clock });
    const original = d.client.createPageUploadSession.bind(d.client);
    d.client.createPageUploadSession = async (...args) => {
      clock += 170_000;
      return original(...args);
    };

    const error = (await publishArtifactToConsole(source, { ...shipOptions, externalBudgetMs: 180_000 }, d).then(
      () => null,
      (e: unknown) => e,
    )) as ConsoleRequestInterruptedError;

    expect(error.code).toBe("CONSOLE_REQUEST_TIMEOUT");
    expect(error.beforeSend).toBe(true);
    expect(error.mayHaveRun).toBe(false);
    expect(console_.hits.publish).toBe(0);
    const envelope = cloudErrorToContractError("pages ship", error).envelope();
    expect(envelope.error).toMatchObject({ transient: true, mayHaveRun: false, retryable: true });
    expect(String(envelope.error.suggestedAction)).toContain("final publish request was not sent");
  });
});

describe("pages ship: the wait and the cancel cover the response body", () => {
  it("headers and a first chunk at once, body stalled: the deadline ends the read as an uncertain result", async () => {
    console_.publishBodyStallMs = 3_000;
    const { deps: d } = deps({ mutationTimeoutMs: 200 });
    const started = Date.now();

    const error = (await publishArtifactToConsole(source, { ...shipOptions, externalBudgetMs: 180_000 }, d).then(
      () => null,
      (e: unknown) => e,
    )) as ConsoleRequestInterruptedError;

    expect(error).toBeInstanceOf(ConsoleRequestInterruptedError);
    expect(error.code).toBe("CONSOLE_REQUEST_TIMEOUT");
    expect(error.mayHaveRun).toBe(true);
    expect(error.retryable).toBe(false);
    // It ended at the deadline, not when the Console finished the body.
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(console_.hits.publish).toBe(1);
  });

  it("a cancel after the headers ends the body read as CONSOLE_REQUEST_CANCELLED", async () => {
    console_.publishBodyStallMs = 3_000;
    const controller = new AbortController();
    const { deps: d } = deps({ signal: controller.signal, mutationTimeoutMs: 10_000 });
    const watcher = setInterval(() => {
      if (console_.hits.publish > 0) {
        // The headers are already here (the server answers them at once): cancel during the body.
        setTimeout(() => controller.abort(new Error("owner gave up")), 100);
        clearInterval(watcher);
      }
    }, 5);

    const error = (await publishArtifactToConsole(source, { ...shipOptions, externalBudgetMs: 180_000 }, d).then(
      () => null,
      (e: unknown) => e,
    )) as ConsoleRequestInterruptedError;

    expect(error.code).toBe("CONSOLE_REQUEST_CANCELLED");
    expect(error.mayHaveRun).toBe(true);
    expect(console_.hits.publish).toBe(1);
  });

  it("a cancel with a reason of its own, or a signal that is already aborted, is a cancel and sends nothing", async () => {
    const controller = new AbortController();
    controller.abort(new Error("owner gave up"));
    const { deps: d } = deps({ signal: controller.signal, mutationTimeoutMs: 10_000 });

    const error = (await publishArtifactToConsole(source, { ...shipOptions, externalBudgetMs: 180_000 }, d).then(
      () => null,
      (e: unknown) => e,
    )) as ConsoleRequestInterruptedError;

    expect(error.code).toBe("CONSOLE_REQUEST_CANCELLED");
    expect(console_.hits.publish).toBe(0);
  });

  it("a signal already aborted wins over an exhausted budget: a cancel, not a timeout that offers a repeat", async () => {
    const clock = 1_000_000;
    const controller = new AbortController();
    controller.abort(new Error("owner gave up"));
    const { deps: d } = deps({ signal: controller.signal, nowMs: () => clock });

    const error = (await publishArtifactToConsole(
      source,
      { ...shipOptions, externalBudgetMs: 180_000, externalBudgetStartedAt: clock - 170_000 },
      d,
    ).then(
      () => null,
      (e: unknown) => e,
    )) as ConsoleRequestInterruptedError;

    expect(error.code).toBe("CONSOLE_REQUEST_CANCELLED");
    expect(error.retryable).toBe(false);
    expect(console_.hits.publish).toBe(0);
  });

  it("a body that finishes inside the deadline still succeeds", async () => {
    console_.publishBodyStallMs = 50;
    const { deps: d } = deps({ mutationTimeoutMs: 3_000 });

    const result = await publishArtifactToConsole(source, { ...shipOptions, externalBudgetMs: 180_000 }, d);

    expect(result.success).toBe(true);
    expect(console_.hits.publish).toBe(1);
  });
});

describe("pages ship: cancel and real outage stay distinct from the local deadline", () => {
  it("a cancel by the caller is CONSOLE_REQUEST_CANCELLED, not a timeout and not an outage", async () => {
    console_.delayMs.publish = 800;
    const controller = new AbortController();
    const { deps: d } = deps({ signal: controller.signal, mutationTimeoutMs: 5_000 });
    // Cancel only once the Console has the mutation, so the cancel lands while the answer is pending.
    const watcher = setInterval(() => {
      if (console_.hits.publish > 0) {
        clearInterval(watcher);
        controller.abort();
      }
    }, 5);

    const error = (await publishArtifactToConsole(source, { ...shipOptions, externalBudgetMs: 180_000 }, d).then(
      () => null,
      (e: unknown) => e,
    )) as ConsoleRequestInterruptedError;

    expect(error.code).toBe("CONSOLE_REQUEST_CANCELLED");
    expect(error.mayHaveRun).toBe(true);
    expect(error.retryable).toBe(false);
    expect(console_.hits.publish).toBe(1);
    const envelope = cloudErrorToContractError("pages ship", error).envelope();
    expect(envelope.error.cause).toContain("the caller cancelled");
  });

  it("an HTTP 503 from the Console stays SERVER_UNAVAILABLE and retryable", async () => {
    console_.publishStatus = 503;
    const { deps: d } = deps({}, 5_000);

    const error = await publishArtifactToConsole(source, shipOptions, d).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).not.toBeInstanceOf(ConsoleRequestInterruptedError);
    expect(error).toMatchObject({ code: "SERVER_UNAVAILABLE", status: 503 });
    const envelope = cloudErrorToContractError("pages ship", error as never).envelope();
    expect(envelope.error.retryable).toBe(true);
    expect(envelope.error).not.toHaveProperty("mayHaveRun");
    expect(JSON.stringify(envelope)).not.toContain("10.0.0.7");
  });

  it("a Console that is not listening stays SERVER_UNAVAILABLE (connection refused is not a deadline)", async () => {
    const dead = startSimulatedConsole();
    const deadUrl = dead.url;
    await dead.stop();
    const client = new ConsoleApiClient({ consoleUrl: deadUrl, timeoutMs: 2_000, actorContact: () => null });

    const error = await client.me("access-secret").then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).not.toBeInstanceOf(ConsoleRequestInterruptedError);
    expect(error).toMatchObject({ code: "SERVER_UNAVAILABLE" });
  });

  it("a login exchange that times out stays retryable: repeating it is part of its contract", async () => {
    // A Console that answers after the 50 ms wait: the wait ends first, whatever the answer would have been.
    const slow = serve({
      port: 0,
      fetch: () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("{}")), 400)),
    });
    try {
      const slowClient = new ConsoleApiClient({
        consoleUrl: `http://127.0.0.1:${slow.port}`,
        timeoutMs: 50,
        actorContact: () => null,
      });

      const exchange = await slowClient.exchange({} as never).then(
        () => null,
        (e: unknown) => e,
      );
      const refresh = await slowClient.refresh({} as never).then(
        () => null,
        (e: unknown) => e,
      );
      const logout = await slowClient.logout({} as never, "access-secret").then(
        () => null,
        (e: unknown) => e,
      );

      expect(exchange).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", mayHaveRun: true, retryable: true });
      // The refresh is never marked repeatable (the Console rotates the token on use). A timeout of it says the command
      // that needed the login did not run; the code never repeats the refresh itself, and neither does it advise to.
      expect(refresh).toMatchObject({
        code: "CONSOLE_REQUEST_TIMEOUT",
        purpose: "login_refresh",
        repeatable: false,
        mayHaveRun: false,
        // Not offered for a blind repeat: the renewal may have rotated the saved login, so the way out is `ravi login`.
        retryable: false,
      });
      const refreshEnvelope = cloudErrorToContractError(
        "pages ship",
        refresh as ConsoleRequestInterruptedError,
      ).envelope();
      expect(String(refreshEnvelope.error.message)).toContain("login renewal");
      // Not a temporary failure: a renewal that did not finish waits for a new login.
      expect(refreshEnvelope.error.transient).toBe(false);
      expect(String(refreshEnvelope.error.suggestedAction)).toContain("ravi login");
      expect(String(refreshEnvelope.error.suggestedAction)).not.toContain("pages published");
      expect(exchange).toMatchObject({ repeatable: true });
      const exchangeEnvelope = cloudErrorToContractError(
        "login",
        exchange as ConsoleRequestInterruptedError,
      ).envelope();
      expect(exchangeEnvelope.error.retryable).toBe(true);
      expect(String(exchangeEnvelope.error.suggestedAction)).toContain("safe to repeat");
      expect(String(exchangeEnvelope.error.suggestedAction)).not.toContain("do not repeat");
      // No retry contract: a change that stopped waiting is not repeated blindly.
      expect(logout).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", mayHaveRun: true, retryable: false });
    } finally {
      await slow.stop(true);
    }
  });

  it("a read that times out says nothing ran and may be repeated", async () => {
    console_.delayMs.me = 500;
    const { deps: d } = deps();

    const error = (await publishArtifactToConsole(source, shipOptions, d).then(
      () => null,
      (e: unknown) => e,
    )) as ConsoleRequestInterruptedError;

    expect(error.code).toBe("CONSOLE_REQUEST_TIMEOUT");
    expect(error.method).toBe("GET");
    expect(error.mayHaveRun).toBe(false);
    expect(error.retryable).toBe(true);
    expect(console_.hits.uploadSession).toBe(0);
    expect(cloudErrorToContractError("pages ship", error).envelope().error).toMatchObject({
      retryable: true,
      transient: true,
      mayHaveRun: false,
    });
  });
});

describe("pages ship: success and the codes only this machine can make", () => {
  it("a normal publish succeeds with one mutation", async () => {
    const { deps: d } = deps({}, 5_000);

    const result = await publishArtifactToConsole(source, shipOptions, d);

    expect(result.success).toBe(true);
    expect(console_.hits.publish).toBe(1);
  });

  it("a Console body can never name the local interruption codes", () => {
    expect(normalizeCloudAuthErrorCode("CONSOLE_REQUEST_TIMEOUT", "SERVER_UNAVAILABLE")).toBe("SERVER_UNAVAILABLE");
    expect(normalizeCloudAuthErrorCode("CONSOLE_REQUEST_CANCELLED", "SERVER_UNAVAILABLE")).toBe("SERVER_UNAVAILABLE");
  });
});

describe("the operation decides what a timeout may have run, not the verb", () => {
  it("a query sent as POST is repeatable only when the call says it only reads; a plain POST is uncertain", async () => {
    console_.delayMs.me = 500;
    const client = new ConsoleApiClient({ consoleUrl: console_.url, timeoutMs: 100, actorContact: () => null });

    const read = await client.requestJson("POST", "/api/cli/me", {}, "tok", {}, { readOnly: true }).then(
      () => null,
      (e: unknown) => e,
    );
    const change = await client.requestJson("POST", "/api/cli/me", {}, "tok").then(
      () => null,
      (e: unknown) => e,
    );

    expect(read).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", method: "POST", mayHaveRun: false, retryable: true });
    expect(change).toMatchObject({
      code: "CONSOLE_REQUEST_TIMEOUT",
      method: "POST",
      mayHaveRun: true,
      retryable: false,
    });
  });
});

describe("the remote CLI keeps an explicit mayHaveRun false, true and an absent field apart", () => {
  const remoteBody = (error: Record<string, unknown>) => ({
    success: false as const,
    op: "pages ship",
    error: { code: "CONSOLE_REQUEST_TIMEOUT", message: "m", retryable: false, ...error },
    exitCode: 1,
    outcome: "failed" as const,
  });
  const project = (error: Record<string, unknown>) =>
    remoteGatewayErrorToContractError("pages ship", {
      status: 422,
      ok: false,
      body: JSON.stringify(remoteBody(error)),
      contentType: "application/json",
    } as never)?.envelope().error;

  it("projects false, true and absent without turning one into another", () => {
    expect(project({ transient: true, mayHaveRun: false })).toMatchObject({ transient: true, mayHaveRun: false });
    expect(project({ transient: true, mayHaveRun: true })).toMatchObject({ transient: true, mayHaveRun: true });
    expect(project({ transient: true })).not.toHaveProperty("mayHaveRun");
    // Only booleans, and only on a transient failure.
    expect(project({ transient: true, mayHaveRun: "false" })).not.toHaveProperty("mayHaveRun");
    expect(project({ mayHaveRun: false })).not.toHaveProperty("mayHaveRun");
  });

  it("the daemon side serializes the local contract with the booleans intact (round trip)", () => {
    const beforeSend = cloudErrorToContractError(
      "pages ship",
      new ConsoleRequestInterruptedError("timeout", { method: "POST", mayHaveRun: false, beforeSend: true }),
    );
    const uncertain = cloudErrorToContractError(
      "pages ship",
      new ConsoleRequestInterruptedError("timeout", { method: "POST", timeoutMs: 1000 }),
    );

    for (const [contract, expected] of [
      [beforeSend, false],
      [uncertain, true],
    ] as const) {
      const wire = JSON.parse(JSON.stringify(contract.envelope()));
      expect(wire.error.mayHaveRun).toBe(expected);
      const back = project({ ...wire.error });
      expect(back).toMatchObject({ transient: true, mayHaveRun: expected });
    }
  });
});

describe("consumers that decide by error code keep their fallbacks on a timeout", () => {
  it("a read that timed out still answers from the Library cache and from local Knowledge", () => {
    const timedOutRead = classifyConsoleNetworkError(
      new FetchTimeoutError(30_000),
      { plane: "host" },
      { method: "GET" },
    );

    expect(timedOutRead.code).toBe("CONSOLE_REQUEST_TIMEOUT");
    expect(isLibraryOfflineError(timedOutRead)).toBe(true);
    expect(isConsoleUnavailable(timedOutRead)).toBe(true);
  });

  it("a caller cancel is not an offline Console", () => {
    const cancelled = classifyConsoleNetworkError(
      Object.assign(new Error("aborted"), { name: "AbortError" }),
      { plane: "host" },
      { method: "GET" },
    );

    expect(cancelled.code).toBe("CONSOLE_REQUEST_CANCELLED");
    expect(isLibraryOfflineError(cancelled)).toBe(false);
    expect(isConsoleUnavailable(cancelled)).toBe(false);
  });

  it("in a provider sandbox a wait that times out is still HOST_UNREACHABLE, as before", () => {
    const fromSandbox = classifyConsoleNetworkError(
      new FetchTimeoutError(30_000),
      { plane: "provider-sandbox" },
      { method: "POST" },
    );
    const abortedFromSandbox = classifyConsoleNetworkError(
      Object.assign(new Error("aborted"), { name: "AbortError" }),
      { plane: "provider-sandbox" },
      { method: "GET" },
    );

    expect(fromSandbox.code).toBe("HOST_UNREACHABLE");
    expect(abortedFromSandbox.code).toBe("HOST_UNREACHABLE");
    expect(isLibraryOfflineError(fromSandbox)).toBe(true);
  });
});

describe("cancel: before the send, with a reason of its own, and against the deadline", () => {
  it("an already aborted signal sends nothing and says so (mayHaveRun false), without offering a repeat", () => {
    const aborted = classifyConsoleNetworkError(
      new FetchCallerAbortError({ cause: new Error("owner gave up"), beforeSend: true }),
      { plane: "host" },
      { method: "POST" },
    ) as ConsoleRequestInterruptedError;

    expect(aborted.code).toBe("CONSOLE_REQUEST_CANCELLED");
    expect(aborted.mayHaveRun).toBe(false);
    expect(aborted.beforeSend).toBe(true);
    expect(aborted.retryable).toBe(false);
    const envelope = cloudErrorToContractError("pages ship", aborted).envelope();
    expect(envelope.error).toMatchObject({ transient: true, mayHaveRun: false, retryable: false });
    expect(String(envelope.error.suggestedAction)).toContain("cancelled before it was sent");
    expect(String(envelope.error.suggestedAction)).not.toContain("repeat the command, with more time");
  });

  it("a cancel after the send keeps mayHaveRun true and is not retryable", () => {
    const cancelled = classifyConsoleNetworkError(
      new FetchCallerAbortError({ cause: new Error("owner gave up") }),
      { plane: "host" },
      { method: "POST" },
    ) as ConsoleRequestInterruptedError;

    expect(cancelled).toMatchObject({ code: "CONSOLE_REQUEST_CANCELLED", mayHaveRun: true, retryable: false });
  });

  it("a caller's AbortSignal.timeout shorter than the deadline is the caller's cancel; a shorter deadline is the timeout", async () => {
    console_.delayMs.me = 800;
    const callerFirst = new ConsoleApiClient({ consoleUrl: console_.url, timeoutMs: 5_000, actorContact: () => null });
    const deadlineFirst = new ConsoleApiClient({ consoleUrl: console_.url, timeoutMs: 100, actorContact: () => null });

    const byCaller = await callerFirst
      .requestJson("GET", "/api/cli/me", undefined, "tok", {}, { signal: AbortSignal.timeout(100) })
      .then(
        () => null,
        (e: unknown) => e,
      );
    const byDeadline = await deadlineFirst
      .requestJson("GET", "/api/cli/me", undefined, "tok", {}, { signal: AbortSignal.timeout(5_000) })
      .then(
        () => null,
        (e: unknown) => e,
      );

    expect(byCaller).toMatchObject({ code: "CONSOLE_REQUEST_CANCELLED" });
    expect(byDeadline).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT" });
  });
});

describe("the agent text says only what is known", () => {
  const render = (error: Record<string, unknown>) =>
    renderAgentErrorText({
      success: false,
      op: "x",
      error: { code: "C", message: "m", retryable: false, ...error },
    } as never);

  it("an explicit false names the failed request, not the whole command", () => {
    expect(render({ transient: true, mayHaveRun: false, retryable: true })).toContain(
      "o pedido que falhou não rodou; pode repetir",
    );
  });

  it("an absent field is not read as 'did not run'", () => {
    const text = render({ transient: true });
    expect(text).not.toContain("não rodou");
    expect(text).toContain("não se sabe se rodou");
  });

  it("true keeps the warning to check the state", () => {
    expect(render({ transient: true, mayHaveRun: true })).toContain("pode ter rodado");
  });
});
