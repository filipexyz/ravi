import "reflect-metadata";
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { request as httpRequest } from "node:http";
import { z } from "zod";

import { Arg, Command, CommandAccess, Group, Option, Returns } from "../../cli/decorators.js";
import { buildRegistry } from "../../cli/registry-snapshot.js";
import { CALLER_CWD_HEADER } from "../../cli/caller-cwd.js";
import { CALLER_PROCESS_COST_HEADERS } from "../../cli/audit.js";
import { nats } from "../../nats.js";
import { startGateway, type GatewayHandle } from "./server.js";
import { ADMIN_BOOTSTRAP_KIND, createRuntimeContext } from "../../runtime/context-registry.js";
import { getDb, type ContextRecord } from "../../router/router-db.js";
import type { StreamAuditEvent, StreamChannel } from "./streaming/types.js";

@Group({ name: "demo", description: "Server demo", scope: "open" })
class ServerDemoCommands {
  @Command({ name: "echo", description: "Echo" })
  @CommandAccess({ kind: "read", resource: "demo", action: "echo", risk: "low", input: ["name"] })
  @Returns(z.object({ ok: z.literal(true), name: z.string() }))
  echo(@Arg("name") name: string, @Option({ flags: "--shout" }) shout?: boolean) {
    void shout;
    return { ok: true as const, name };
  }
}

@Group({ name: "tasks", description: "Server task reads", scope: "open" })
class ServerTasksCommands {
  @Command({ name: "list", description: "List tasks" })
  @CommandAccess({ kind: "read", resource: "tasks", action: "list", risk: "low" })
  list() {
    return { ok: true };
  }
}

const registry = buildRegistry([ServerDemoCommands, ServerTasksCommands]);

let handle: GatewayHandle;
let adminContextId: string;
const streamAudits: StreamAuditEvent[] = [];

const allowedContext: ContextRecord = {
  contextId: "ctx_stream_allowed",
  contextKey: "rctx_stream_allowed",
  kind: "turn-runtime",
  agentId: "stream-agent",
  capabilities: [
    { permission: "view", objectType: "system", objectId: "events" },
    { permission: "execute", objectType: "group", objectId: "demo" },
    { permission: "execute", objectType: "group", objectId: "tasks" },
  ],
  metadata: { authorityMode: "delegated" },
  createdAt: Date.now(),
};

const deniedContext: ContextRecord = {
  ...allowedContext,
  contextId: "ctx_stream_denied",
  contextKey: "rctx_stream_denied",
  capabilities: [],
};

const testStreamChannels: StreamChannel[] = [
  {
    name: "events",
    meta: {
      methodName: "events",
      pathPattern: "events",
      optionsTypeName: "EventsStreamOptions",
      payloadTypeName: "GatewayTopicEvent",
      optionsSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      payloadSchema: {
        type: "object",
        required: ["type"],
        properties: { type: { type: "string" } },
      },
    },
    match(segments) {
      return segments.length === 1 && segments[0] === "events"
        ? {
            channelPath: "events",
            scope: {
              permission: "view",
              objectType: "system",
              objectId: "events",
            },
          }
        : null;
    },
    async *subscribe() {
      yield {
        event: "message",
        data: { type: "event", topic: "ravi.test", data: { ok: true } },
      };
      yield { event: "end", data: { type: "stream.end", reason: "test" } };
    },
  },
];

beforeAll(() => {
  const admin = createRuntimeContext({
    kind: ADMIN_BOOTSTRAP_KIND,
    capabilities: [{ permission: "admin", objectType: "system", objectId: "*" }],
  });
  adminContextId = admin.contextId;
  handle = startGateway({
    host: "127.0.0.1",
    port: 0,
    registry,
    auth: {
      resolveContext(token) {
        if (token === allowedContext.contextKey) return { ...allowedContext };
        if (token === deniedContext.contextKey) return { ...deniedContext };
        return null;
      },
    },
    streaming: {
      channels: testStreamChannels,
      keepaliveMs: 10_000,
      emitAudit(event) {
        streamAudits.push(event);
      },
    },
  });
});

afterAll(async () => {
  if (handle) await handle.stop();
  if (adminContextId) getDb().prepare("DELETE FROM contexts WHERE context_id = ?").run(adminContextId);
});

describe("gateway server — meta + health", () => {
  it("/health returns 200", async () => {
    const res = await fetch(`${handle.url}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it("/api/v1/_meta/version returns gateway+registryHash", async () => {
    const res = await fetch(`${handle.url}/api/v1/_meta/version`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      gateway: string;
      registryHash: string;
    };
    expect(typeof body.gateway).toBe("string");
    expect(body.registryHash).toBe(handle.registryHash);
  });

  it("/api/v1/_meta/registry mirrors the registry command count", async () => {
    const res = await fetch(`${handle.url}/api/v1/_meta/registry`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      commandCount: number;
      commands: { fullName: string }[];
    };
    expect(body.commandCount).toBe(registry.commands.length);
    expect(body.commands.find((c) => c.fullName === "demo.echo")).toBeDefined();
  });

  it("/api/v1/_meta/registry rejects POST", async () => {
    const res = await fetch(`${handle.url}/api/v1/_meta/registry`, {
      method: "POST",
    });
    expect(res.status).toBe(405);
  });
});

describe("gateway server — dispatch over HTTP", () => {
  it("POST to a real command returns 200 with the handler payload (flat body)", async () => {
    const res = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${allowedContext.contextKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "luis" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; name: string };
    expect(body).toEqual({ ok: true, name: "luis" });
  });

  it("accepts an absolute caller cwd header and rejects a relative one", async () => {
    const ok = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${allowedContext.contextKey}`,
        "content-type": "application/json",
        [CALLER_CWD_HEADER]: "/tmp/agent-workspace",
      },
      body: JSON.stringify({ name: "luis" }),
    });
    expect(ok.status).toBe(200);

    const bad = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${allowedContext.contextKey}`,
        "content-type": "application/json",
        [CALLER_CWD_HEADER]: "./relative",
      },
      body: JSON.stringify({ name: "luis" }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({
      error: { code: "BAD_REQUEST", message: "Caller cwd must be an absolute path." },
    });
  });

  it("POST to a command without runtime context fails closed", async () => {
    const res = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "luis" }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string; suggestedAction: string } };
    expect(body.error.code).toBe("PERMISSION_DENIED");
    expect(body.error.message).toContain("runtime principal");
  });

  it("does not enforce runtime skill gates for API routes", async () => {
    const res = await fetch(`${handle.url}/api/v1/tasks/list`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${allowedContext.contextKey}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("POST with empty body preserves the usage-error contract over HTTP", async () => {
    const res = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      success: boolean;
      op: string;
      exitCode: number;
      outcome: string;
      error: { code: string; issues: { path: string[] }[] };
    };
    expect(body).toMatchObject({
      success: false,
      op: "demo echo",
      exitCode: 2,
      outcome: "usage_error",
      error: { code: "USAGE_ERROR" },
    });
    expect(Array.isArray(body.error.issues)).toBe(true);
    expect(body.error.issues.some((i) => i.path[0] === "name")).toBe(true);
  });

  it("POST with malformed JSON returns 400 BadRequest", async () => {
    const res = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("BAD_REQUEST");
  });

  it("POST to a missing command returns 404", async () => {
    const res = await fetch(`${handle.url}/api/v1/demo/does_not_exist`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ROUTE_NOT_FOUND");
  });

  it("GET on a command path returns 405", async () => {
    const res = await fetch(`${handle.url}/api/v1/demo/echo`);
    expect(res.status).toBe(405);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("METHOD_NOT_ALLOWED");
  });

  it("unknown root path returns 404", async () => {
    const res = await fetch(`${handle.url}/no-such-thing`);
    expect(res.status).toBe(404);
  });
});

describe("gateway server — SSE streaming namespace", () => {
  it("streams registered channels under /api/v1/_stream", async () => {
    streamAudits.length = 0;
    const res = await fetch(`${handle.url}/api/v1/_stream/events`, {
      headers: {
        authorization: `Bearer ${allowedContext.contextKey}`,
        accept: "text/event-stream",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    expect(body).toContain("event: message");
    expect(body).toContain('data: {"type":"event","topic":"ravi.test","data":{"ok":true}}');
    expect(body).toContain("event: end");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(streamAudits.some((event) => event.type === "sdk.gateway.stream.opened")).toBe(true);
    expect(streamAudits.some((event) => event.type === "sdk.gateway.stream.closed")).toBe(true);
  });

  it("requires bearer auth for streams", async () => {
    const res = await fetch(`${handle.url}/api/v1/_stream/events`, {
      headers: { accept: "text/event-stream" },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; message: string; suggestedAction: string } };
    expect(body.error.code).toBe("AUTH_REQUIRED");
    expect(body.error.suggestedAction).toContain("credential");
  });

  it("denies streams when context lacks the channel scope", async () => {
    streamAudits.length = 0;
    const res = await fetch(`${handle.url}/api/v1/_stream/events`, {
      headers: {
        authorization: `Bearer ${deniedContext.contextKey}`,
        accept: "text/event-stream",
      },
    });
    expect(res.status).toBe(403);
    expect(streamAudits.some((event) => event.type === "sdk.gateway.stream.denied")).toBe(true);
  });
});

describe("gateway server — CORS", () => {
  const previousOrigins = process.env.RAVI_CORS_ORIGINS;
  const previousLocalhost = process.env.RAVI_CORS_LOCALHOST;
  const listedOrigin = "http://127.0.0.1:8088";
  const chromeOrigin = "chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef";

  afterEach(() => {
    if (previousOrigins === undefined) delete process.env.RAVI_CORS_ORIGINS;
    else process.env.RAVI_CORS_ORIGINS = previousOrigins;
    if (previousLocalhost === undefined) delete process.env.RAVI_CORS_LOCALHOST;
    else process.env.RAVI_CORS_LOCALHOST = previousLocalhost;
  });

  it("answers OPTIONS preflight for chrome-extension with the four SDK headers", async () => {
    const res = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "OPTIONS",
      headers: {
        Origin: chromeOrigin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,x-ravi-sdk-version,x-ravi-registry-hash",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(chromeOrigin);
    expect(res.headers.get("Access-Control-Allow-Origin")).not.toBe("*");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("GET");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("POST");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("OPTIONS");
    const allowed = (res.headers.get("Access-Control-Allow-Headers") ?? "").toLowerCase();
    expect(allowed).toContain("authorization");
    expect(allowed).toContain("content-type");
    expect(allowed).toContain("x-ravi-sdk-version");
    expect(allowed).toContain("x-ravi-registry-hash");
  });

  it("echoes a listed origin on OPTIONS and SSE GET, and omits ACAO for unknown origins", async () => {
    process.env.RAVI_CORS_ORIGINS = listedOrigin;
    delete process.env.RAVI_CORS_LOCALHOST;

    const preflight = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "OPTIONS",
      headers: {
        Origin: listedOrigin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(listedOrigin);

    const unknown = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.com", "Access-Control-Request-Method": "POST" },
    });
    expect(unknown.status).toBe(204);
    expect(unknown.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const stream = await fetch(`${handle.url}/api/v1/_stream/events`, {
      headers: {
        authorization: `Bearer ${allowedContext.contextKey}`,
        accept: "text/event-stream",
        Origin: listedOrigin,
      },
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("Access-Control-Allow-Origin")).toBe(listedOrigin);
    expect(stream.headers.get("Access-Control-Allow-Origin")).not.toBe("*");
    await stream.text();
  });

  it("answers the Private Network Access preflight only for an allowed origin", async () => {
    process.env.RAVI_CORS_ORIGINS = listedOrigin;
    delete process.env.RAVI_CORS_LOCALHOST;

    const allowed = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "OPTIONS",
      headers: {
        Origin: listedOrigin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
        "Access-Control-Request-Private-Network": "true",
      },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(listedOrigin);
    expect(allowed.headers.get("Access-Control-Allow-Private-Network")).toBe("true");

    const unknown = await fetch(`${handle.url}/api/v1/demo/echo`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Private-Network": "true",
      },
    });
    expect(unknown.status).toBe(204);
    expect(unknown.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(unknown.headers.get("Access-Control-Allow-Private-Network")).toBeNull();
  });

  it("does not allow 127.0.0.1:8088 unless the localhost flag or allowlist is set", async () => {
    delete process.env.RAVI_CORS_ORIGINS;
    delete process.env.RAVI_CORS_LOCALHOST;
    const closed = await fetch(`${handle.url}/api/v1/_meta/version`, {
      headers: { Origin: listedOrigin },
    });
    expect(closed.status).toBe(200);
    expect(closed.headers.get("Access-Control-Allow-Origin")).toBeNull();

    process.env.RAVI_CORS_LOCALHOST = "1";
    const opened = await fetch(`${handle.url}/api/v1/_meta/version`, {
      headers: { Origin: listedOrigin },
    });
    expect(opened.headers.get("Access-Control-Allow-Origin")).toBe(listedOrigin);
  });
});

describe("gateway server — process cost the caller declares", () => {
  const names = Object.values(CALLER_PROCESS_COST_HEADERS);
  const declared = { startupMs: 3_000_000, cpuUserMs: 2_000_000, cpuSystemMs: 1_000_000 };
  const declaredHeaders: Record<string, string> = {
    [CALLER_PROCESS_COST_HEADERS.startupMs]: "3000000",
    [CALLER_PROCESS_COST_HEADERS.cpuUserMs]: "2000000",
    [CALLER_PROCESS_COST_HEADERS.cpuSystemMs]: "1000000",
  };
  // What differs between any two events of the same request: two clocks and a random id.
  const perEvent = new Set(["timestamp", "cliInvocation", "durationMs"]);

  /**
   * One `demo echo` request over a real socket, with the audit event on and `nats` spied. `node:http` writes an
   * array value as one header line per item, so a header can really be sent twice.
   */
  async function post(
    extraHeaders: Record<string, string | string[]>,
    contextKey: string | null = allowedContext.contextKey,
  ): Promise<{ status: number; body: unknown; events: Array<Record<string, unknown>>; written: string }> {
    const previous = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const emit = spyOn(nats, "emit").mockResolvedValue(undefined);
    // Everything this process writes to its terminal while the request runs, the gateway's log lines included.
    const written: string[] = [];
    const keep = (chunk: unknown) => {
      written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return true;
    };
    const stdout = spyOn(process.stdout, "write").mockImplementation(keep as typeof process.stdout.write);
    const stderr = spyOn(process.stderr, "write").mockImplementation(keep as typeof process.stderr.write);
    try {
      const url = new URL(`${handle.url}/api/v1/demo/echo`);
      const answer = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: url.hostname,
            port: url.port,
            path: url.pathname,
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(contextKey ? { authorization: `Bearer ${contextKey}` } : {}),
              ...extraHeaders,
            },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              text += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ name: "luis" }));
      });
      const events = emit.mock.calls
        .filter((call) => call[0] === "ravi._cli.cli.demo.echo")
        .map((call) => call[1] as Record<string, unknown>);
      // A refusal carries a random `requestId`, new in every answer: it is left out of the comparison.
      const body = JSON.parse(answer.text, (key, value) => (key === "requestId" ? undefined : value)) as unknown;
      return { status: answer.status, body, events, written: written.join("") };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      emit.mockRestore();
      if (previous === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previous;
    }
  }

  function expectSameBut(event: Record<string, unknown>, baseline: Record<string, unknown>, added: string[]) {
    expect(Object.keys(event).sort()).toEqual([...Object.keys(baseline), ...added].sort());
    for (const key of Object.keys(baseline).filter((name) => !perEvent.has(name))) {
      expect(event[key]).toEqual(baseline[key]);
    }
    expect(Number.isSafeInteger(event.durationMs) && (event.durationMs as number) >= 0).toBe(true);
    // The request is answered in this process in far less than a minute; every declared number is over a quarter of
    // an hour. A duration that had a declared number added to it would be over this.
    expect(event.durationMs as number).toBeLessThan(60_000);
  }

  it("copies what an authenticated caller declared to the event of an answered command, and to nothing else", async () => {
    const baseline = await post({});
    const withDeclaration = await post(declaredHeaders);

    expect(baseline.status).toBe(200);
    expect(baseline.events).toHaveLength(1);
    expect(withDeclaration.status).toBe(200);
    expect(withDeclaration.body).toEqual(baseline.body);
    expect(withDeclaration.events).toHaveLength(1);
    const event = withDeclaration.events[0] ?? {};
    expect(event.callerDeclaredProcessCost).toEqual(declared);
    expect(event).toMatchObject({ outcome: "succeeded", status: "completed" });
    expectSameBut(event, baseline.events[0] ?? {}, ["callerDeclaredProcessCost"]);
    for (const key of ["startupMs", "cpuUserMs", "cpuSystemMs"]) expect(key in event).toBe(false);
  });

  it("answers the same, publishes the same event and writes no forged value when a declared header is forged", async () => {
    const forged: Array<string | string[]> = [
      "-1",
      "NaN",
      "99999999999999999999999",
      "3600001",
      "a lot",
      ["3000000", "3000000"],
    ];
    // The values no other part of the request, the answer or the event could contain by chance.
    const traceable = ["99999999999999999999999", "3600001", "a lot", "3000000, 3000000"];
    // Both a caller the gateway answers and one it refuses: the refusal is the request the gateway logs.
    for (const contextKey of [allowedContext.contextKey, deniedContext.contextKey]) {
      const baseline = await post({}, contextKey);
      expect(baseline.events).toHaveLength(1);
      for (const name of names) {
        for (const value of forged) {
          const answer = await post({ ...declaredHeaders, [name]: value }, contextKey);
          expect(answer.status).toBe(baseline.status);
          expect(answer.body).toEqual(baseline.body);
          expect(answer.events).toHaveLength(1);
          expectSameBut(answer.events[0] ?? {}, baseline.events[0] ?? {}, []);
          const everything = `${answer.written}\n${JSON.stringify(answer.events)}\n${JSON.stringify(answer.body)}`;
          for (const value of traceable) expect(everything.includes(value)).toBe(false);
        }
      }
    }
  });

  it("refuses a command the same with a declaration, and the denied event carries it", async () => {
    const baseline = await post({}, deniedContext.contextKey);
    const withDeclaration = await post(declaredHeaders, deniedContext.contextKey);

    expect(baseline.status).toBe(403);
    expect(baseline.events).toHaveLength(1);
    expect(withDeclaration.status).toBe(403);
    expect(withDeclaration.body).toEqual(baseline.body);
    expect(withDeclaration.events).toHaveLength(1);
    const event = withDeclaration.events[0] ?? {};
    expect(event).toMatchObject({ outcome: "denied", errorCode: "PERMISSION_DENIED" });
    expect(event.callerDeclaredProcessCost).toEqual(declared);
    expectSameBut(event, baseline.events[0] ?? {}, ["callerDeclaredProcessCost"]);
  });

  it("ignores the declaration of a caller that sent no context key", async () => {
    const baseline = await post({}, null);
    const withDeclaration = await post(declaredHeaders, null);

    expect(baseline.status).toBe(403);
    expect(baseline.events).toHaveLength(1);
    expect(withDeclaration.status).toBe(403);
    expect(withDeclaration.body).toEqual(baseline.body);
    expect(withDeclaration.events).toHaveLength(1);
    expectSameBut(withDeclaration.events[0] ?? {}, baseline.events[0] ?? {}, []);
  });
});
