import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import "reflect-metadata";
import { describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { RaviAppError } from "../../apps/types.js";
import { CloudAuthError } from "../../cloud-auth/errors.js";
import { pickFields } from "../../cli/agent-contract.js";
import { remoteGatewayErrorToContractError } from "../../cli/remote-gateway.js";
import { AppsCommands } from "../../cli/commands/apps.js";
import { SessionCommands } from "../../cli/commands/sessions.js";
import { TaskCommands } from "../../cli/commands/tasks.js";
import { TaskProfileCommands } from "../../cli/commands/tasks-profiles.js";
import { Arg, Command, CommandAccess, Group, Option, Returns } from "../../cli/decorators.js";
import { contractFail } from "../../cli/agent-contract.js";
import { fail, getContext } from "../../cli/context.js";
import { buildRegistry, getRegistry } from "../../cli/registry-snapshot.js";
import { buildRouteTable } from "./route-table.js";
import type { ContextCapability, ContextRecord } from "../../router/router-db.js";
import { getDb } from "../../router/router-db.js";
import { nats } from "../../nats.js";
import { getOrCreateSession } from "../../router/sessions.js";
import { dbCreateTask } from "../../tasks/task-db.js";
import { dbListTasks } from "../../tasks/task-db.js";
import { invalidateTaskProfileCatalogCache } from "../../tasks/profiles.js";
import systemProfiles from "../../tasks/profile-catalog/system-profiles.json" with { type: "json" };
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { dispatch, type AuditEvent } from "./dispatcher.js";
import { returnContractViolationCount } from "./return-contract.js";
import { createHash } from "node:crypto";
import { recordTurnRead } from "../../knowledge/store/turn-reads.js";
import { setWriteAfterReadDefaultsForTests } from "../../knowledge/safety/write-after-read.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { buildSessionRelayTurnOrigin } from "../../runtime/turn-origin.js";

const rejectedSensitiveInput = z.string().superRefine((value, ctx) => {
  ctx.addIssue({ code: "custom", message: `Rejected sensitive input: ${value}` });
});

@Group({ name: "demo", description: "Gateway demo commands", scope: "open" })
class GatewayDemoCommands {
  @Command({ name: "negated", description: "Expose negated flag presence" })
  @CommandAccess({ kind: "read", resource: "demo", action: "negated", risk: "low", input: ["noCache"] })
  @Returns(z.object({ noCache: z.boolean() }))
  negated(@Option({ flags: "--no-cache", description: "Disable cache" }) noCache = false) {
    return { noCache };
  }

  @Command({ name: "echo", description: "Echo a name" })
  @CommandAccess({ kind: "read", resource: "demo", action: "echo", risk: "low", input: ["name", "limit"] })
  @Returns(
    z.object({
      ok: z.literal(true),
      name: z.string(),
      shout: z.boolean(),
      limit: z.string(),
    }),
  )
  echo(
    @Arg("name", { description: "Recipient" }) name: string,
    @Option({ flags: "--shout", description: "Yell" }) shout?: boolean,
    @Option({ flags: "--limit <n>", description: "Limit", defaultValue: "10" })
    limit?: string,
  ) {
    return {
      ok: true as const,
      name,
      shout: shout === true,
      limit: String(limit ?? "10"),
    };
  }

  @Command({ name: "collide", description: "Arg and option share one name" })
  @CommandAccess({ kind: "read", resource: "demo", action: "collide", risk: "low", input: ["channel"] })
  @Returns(z.object({ channel: z.string(), configName: z.string().nullable() }))
  collide(
    @Arg("channel", { description: "Provider conversation id" }) channel: string,
    @Option({ flags: "--channel <name>", description: "Config name" }) configName?: string,
  ) {
    return { channel, configName: configName ?? null };
  }

  @Command({ name: "collide-optional", description: "Optional arg and a same-meaning option share one name" })
  @CommandAccess({ kind: "read", resource: "demo", action: "collide-optional", risk: "low", input: ["project"] })
  @Returns(z.object({ project: z.string().nullable(), projectOption: z.string().nullable() }))
  collideOptional(
    @Arg("project", { required: false, description: "Project ref" }) project?: string,
    @Option({ flags: "--project <ref>", description: "Project ref" }) projectOption?: string,
  ) {
    return { project: project ?? null, projectOption: projectOption ?? null };
  }

  @Command({ name: "redacted", description: "Redact sensitive command input from audits" })
  @CommandAccess({
    kind: "read",
    resource: "demo",
    action: "redacted",
    risk: "low",
    input: ["content"],
    redactions: ["content"],
  })
  @Returns(z.object({ ok: z.literal(true) }))
  redacted(@Arg("content") content: string) {
    void content;
    return { ok: true as const };
  }

  @Command({ name: "setting-audit", description: "Redact dynamic setting values from audits" })
  @CommandAccess({
    kind: "mutate",
    resource: "settings",
    action: "set",
    risk: "medium",
    input: ["key", "value"],
  })
  @Returns(z.object({ ok: z.literal(true) }))
  settingAudit(@Arg("key") key: string, @Arg("value") value: string) {
    void key;
    void value;
    return { ok: true as const };
  }

  @Command({ name: "redacted-invalid", description: "Reject sensitive command input" })
  @CommandAccess({
    kind: "read",
    resource: "demo",
    action: "redacted-invalid",
    risk: "low",
    input: ["content"],
    redactions: ["content"],
  })
  redactedInvalid(@Arg("content", { schema: rejectedSensitiveInput }) content: string) {
    void content;
  }

  @Command({ name: "strict-input", description: "Validate a strict nested object" })
  @CommandAccess({ kind: "read", resource: "demo", action: "strict-input", risk: "low" })
  strictInput(@Arg("input", { schema: z.object({ name: z.string() }).strict() }) input: { name: string }) {
    void input;
  }

  @Command({ name: "void", description: "Returns nothing" })
  @CommandAccess({ kind: "read", resource: "demo", action: "void", risk: "low" })
  voidNoop(): void {
    return;
  }

  @Command({ name: "context", description: "Inspect gateway tool context" })
  @CommandAccess({ kind: "read", resource: "demo", action: "context", risk: "low" })
  context() {
    console.log("human CLI output should not leak through the SDK gateway");
    const ctx = getContext();
    return {
      suppressCliOutput: ctx?.suppressCliOutput === true,
      ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
      ...(ctx?.source ? { source: ctx.source } : {}),
    };
  }

  /** Counts applied effects, so a test can tell a retried mutation from a single one. */
  static applied = 0;

  @Command({ name: "mutate-extra", description: "Mutation whose handler returns an undeclared field" })
  @CommandAccess({ kind: "mutate", resource: "demo", action: "mutate-extra", risk: "low" })
  @Returns(z.object({ ok: z.literal(true), nested: z.object({ id: z.string() }).strict() }).strict())
  mutateExtra() {
    GatewayDemoCommands.applied++;
    return { ok: true as const, extra: 1, nested: { id: "n1", leaked: true } };
  }

  /** The pre-#901 `create-thread` contract: strict, without `origin`, while the handler returns it. */
  @Command({ name: "mutate-thread-origin", description: "create-thread before #901" })
  @CommandAccess({ kind: "mutate", resource: "demo", action: "mutate-thread-origin", risk: "low" })
  @Returns(
    z
      .object({
        status: z.literal("queued"),
        requestId: z.string(),
        slack: z.object({ channelId: z.string() }),
      })
      .strict(),
  )
  mutateThreadOrigin() {
    GatewayDemoCommands.applied++;
    return {
      status: "queued" as const,
      requestId: "req-1",
      slack: { channelId: "C1" },
      origin: { channel: "whatsapp", canonicalChatId: null },
    };
  }

  @Command({ name: "mutate-missing", description: "Mutation whose handler omits and mistypes declared fields" })
  @CommandAccess({ kind: "mutate", resource: "demo", action: "mutate-missing", risk: "low" })
  @Returns(z.object({ ok: z.literal(true), id: z.string(), count: z.number(), items: z.array(z.string()) }))
  mutateMissing() {
    GatewayDemoCommands.applied++;
    return { ok: true as const, count: "three", items: ["a", 7, "b"] } as unknown as {
      ok: true;
      id: string;
      count: number;
      items: string[];
    };
  }

  @Command({ name: "mutate-array", description: "Invalid element before an object with an invalid field" })
  @CommandAccess({ kind: "mutate", resource: "demo", action: "mutate-array", risk: "low" })
  @Returns(z.object({ items: z.array(z.object({ id: z.string(), label: z.string() }).strict()) }).strict())
  mutateArray() {
    GatewayDemoCommands.applied++;
    return {
      items: [null, { id: "b", label: "x", keep: "x" }, { id: "c", label: "ok" }],
    } as unknown as { items: Array<{ id: string; label: string }> };
  }

  @Command({ name: "mutate-strip", description: "Strip-mode schema, handler returns an undeclared field" })
  @CommandAccess({ kind: "mutate", resource: "demo", action: "mutate-strip", risk: "low" })
  @Returns(z.object({ ok: z.literal(true), nested: z.object({ id: z.string() }) }))
  mutateStrip() {
    GatewayDemoCommands.applied++;
    return { ok: true as const, secret: "x", nested: { id: "n", leaked: 1 } };
  }

  @Command({ name: "mutate-union", description: "Root union, handler returns an invalid field in a branch" })
  @CommandAccess({ kind: "mutate", resource: "demo", action: "mutate-union", risk: "low" })
  @Returns(
    z.union([
      z.object({ kind: z.literal("a"), id: z.string() }).strict(),
      z.object({ kind: z.literal("b"), count: z.number() }).strict(),
    ]),
  )
  mutateUnion() {
    GatewayDemoCommands.applied++;
    return { kind: "b" as const, count: 2, extra: true } as unknown as { kind: "b"; count: number };
  }

  @Command({ name: "broken", description: "Returns wrong shape" })
  @CommandAccess({ kind: "read", resource: "demo", action: "broken", risk: "low" })
  @Returns(z.object({ ok: z.literal(true) }))
  broken() {
    return { ok: false } as unknown as { ok: true };
  }

  @Command({ name: "fields", description: "Return a projected typed list" })
  @CommandAccess({ kind: "read", resource: "demo", action: "fields", risk: "low" })
  @Returns(
    z
      .object({
        items: z.array(z.object({ id: z.string(), label: z.string() }).strict()),
      })
      .strict(),
  )
  fields(@Option({ flags: "--fields <a,b,c>", description: "Fields to expose" }) fields?: string) {
    return { items: pickFields([{ id: "demo-1", label: "Private label" }], fields) };
  }

  @Command({ name: "cloud-auth-error", description: "Throws an authentication error" })
  @CommandAccess({ kind: "read", resource: "demo", action: "cloud-auth-error", risk: "low" })
  cloudAuthError() {
    throw new CloudAuthError(
      "AUTH_REQUIRED",
      "Provider rejected expired authentication; token=PRIVATE_PROVIDER_TOKEN_798",
      {
        status: 401,
        details: { body: "PRIVATE_PROVIDER_BODY_798" },
      },
    );
  }

  @Command({ name: "cloud-access-error", description: "Throws an access error" })
  @CommandAccess({ kind: "read", resource: "demo", action: "cloud-access-error", risk: "low" })
  cloudAccessError() {
    throw new CloudAuthError(
      "PROJECT_ACCESS_DENIED",
      "Provider denied the project scope; token=PRIVATE_PROVIDER_TOKEN_798",
      {
        status: 403,
        details: { body: "PRIVATE_PROVIDER_BODY_798" },
      },
    );
  }

  @Command({ name: "cloud-rate-error", description: "Throws a rate limit error" })
  @CommandAccess({ kind: "read", resource: "demo", action: "cloud-rate-error", risk: "low" })
  cloudRateError() {
    throw new CloudAuthError("RATE_LIMITED", "Provider quota exhausted; token=PRIVATE_PROVIDER_TOKEN_798", {
      status: 429,
      details: { body: "PRIVATE_PROVIDER_BODY_798" },
    });
  }

  @Command({ name: "cloud-invalid-status", description: "Throws an auth error with an invalid HTTP status" })
  @CommandAccess({ kind: "read", resource: "demo", action: "cloud-invalid-status", risk: "low" })
  cloudInvalidStatus() {
    throw new CloudAuthError("AUTH_REQUIRED", "private provider response", { status: 999 });
  }

  @Command({ name: "boom", description: "Throws" })
  @CommandAccess({ kind: "read", resource: "demo", action: "boom", risk: "low" })
  boom() {
    throw new Error("kaboom");
  }

  @Command({ name: "app-error", description: "Throws an app-domain expected error" })
  @CommandAccess({ kind: "read", resource: "demo", action: "app-error", risk: "low" })
  appError() {
    throw new RaviAppError("not_found", "App manifest missing from local configuration; token=APP_SECRET_798", [
      { kind: "manifest", detail: "private-path/app-secret" },
    ]);
  }

  @Command({ name: "legacy", description: "Throws a legacy expected failure" })
  @CommandAccess({ kind: "read", resource: "demo", action: "legacy", risk: "low" })
  legacy() {
    fail("legacy validation failed");
  }

  @Command({ name: "contract", description: "Throws a structured contract error" })
  @CommandAccess({ kind: "read", resource: "demo", action: "contract", risk: "low", input: ["exitCode"] })
  contract(@Arg("exitCode", { description: "Contract exit taxonomy code" }) exitCode: string) {
    const numericExitCode = Number(exitCode);
    const code =
      numericExitCode === 2 ? "USAGE_ERROR" : numericExitCode === 3 ? "WRITE_REQUIRES_EXECUTE" : "DEMO_NOT_FOUND";
    contractFail("demo contract", code, "contract stopped execution", {
      ...{
        exitCode: numericExitCode,
        details: {
          retryable: false,
          suggestedAction: "inspect the structured response",
        },
      },
      diagnostic: errorDiagnostic("contract stopped execution", { operation: "demo contract" }),
    });
  }

  @Command({ name: "blob", description: "Returns raw binary Response" })
  @CommandAccess({ kind: "read", resource: "demo", action: "blob", risk: "low" })
  @Returns.binary()
  blob() {
    return new Response(new Uint8Array([0xff, 0x00, 0x42]), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "3",
      },
    });
  }

  @Command({ name: "missing-blob", description: "Returns a non-success binary response" })
  @CommandAccess({ kind: "read", resource: "demo", action: "missing-blob", risk: "low" })
  @Returns.binary()
  missingBlob() {
    return Response.json({ error: "NotFound", detail: "private storage path and provider response" }, { status: 404 });
  }

  @Command({
    name: "wrong-blob",
    description: "Marked binary but returns plain object",
  })
  @CommandAccess({ kind: "read", resource: "demo", action: "wrong-blob", risk: "low" })
  @Returns.binary()
  wrongBlob() {
    return { not: "a response" };
  }
}

@Group({
  name: "secret",
  description: "Superadmin commands",
  scope: "superadmin",
})
class GatewaySuperadminCommands {
  @Command({ name: "ping", description: "Should be hidden by default" })
  @CommandAccess({ kind: "read", resource: "secret", action: "ping", risk: "low" })
  ping() {
    return { ok: true };
  }
}

@Group({
  name: "sessions",
  description: "Gateway session read commands",
  scope: "open",
})
class GatewaySessionsCommands {
  @Command({ name: "list", description: "Noisy polling read" })
  @CommandAccess({ kind: "read", resource: "sessions", action: "list", risk: "low" })
  list() {
    return { ok: true };
  }
}

@Group({
  name: "tasks",
  description: "Gateway task read commands",
  scope: "open",
})
class GatewayTasksCommands {
  @Command({ name: "list", description: "Noisy polling read" })
  @CommandAccess({ kind: "read", resource: "tasks", action: "list", risk: "low" })
  list() {
    return { ok: true };
  }

  @Command({ name: "show", description: "Noisy polling read" })
  @CommandAccess({ kind: "read", resource: "tasks", action: "show", risk: "low", input: ["taskId"] })
  show(@Arg("taskId", { description: "Task id" }) taskId: string) {
    if (taskId === "boom") throw new Error("task exploded");
    return { taskId };
  }
}

@Group({
  name: "gated",
  description: "Skill-gated admin commands",
  scope: "admin",
})
class GatewayGatedCommands {
  @Command({ name: "ping", description: "Gated ping" })
  @CommandAccess({ kind: "read", resource: "gated", action: "ping", risk: "low" })
  ping() {
    return { ok: true };
  }
}

const registry = buildRegistry([
  GatewayDemoCommands,
  GatewaySuperadminCommands,
  GatewaySessionsCommands,
  GatewayTasksCommands,
  GatewayGatedCommands,
]);
const appsRegistry = buildRegistry([AppsCommands]);
// Keep the real runtime command contract separate from the lightweight polling fixtures.
const sessionRuntimeRegistry = buildRegistry([SessionCommands]);

function findCmd(fullName: string) {
  const cmd = registry.commands.find((c) => c.fullName === fullName);
  if (!cmd) throw new Error(`fixture missing: ${fullName}`);
  return cmd;
}

function findAppCmd(fullName: string) {
  const cmd = appsRegistry.commands.find((candidate) => candidate.fullName === fullName);
  if (!cmd) throw new Error(`app fixture missing: ${fullName}`);
  return cmd;
}

function captureAudits(): {
  events: AuditEvent[];
  emit: (e: AuditEvent) => void;
} {
  const events: AuditEvent[] = [];
  return { events, emit: (e) => events.push(e) };
}

function gatewayContext(capabilities: ContextCapability[], agentId = "gateway-agent"): ContextRecord {
  return {
    contextId: `ctx_${agentId}`,
    contextKey: `rctx_${agentId}`,
    kind: "test-runtime",
    agentId,
    capabilities,
    metadata: { authorityMode: "delegated" },
    createdAt: Date.now(),
  };
}

function executeGroup(objectId: string): ContextCapability {
  return { permission: "execute", objectType: "group", objectId, source: "test" };
}

function semanticCap(permission: string, objectType: string, objectId: string): ContextCapability {
  return { permission, objectType, objectId, source: "test" };
}

function adminSystem(): ContextCapability {
  return { permission: "admin", objectType: "system", objectId: "*", source: "test" };
}

const demoContext = gatewayContext([executeGroup("demo")]);
const appsContext = gatewayContext(
  [
    semanticCap("read", "apps", "show"),
    semanticCap("mutate", "apps", "run"),
    semanticCap("use", "app", "contract-missing-app"),
  ],
  "gateway-apps",
);
const sessionsContext = gatewayContext([executeGroup("sessions")]);
const tasksContext = gatewayContext([executeGroup("tasks")]);
const secretContext = gatewayContext([executeGroup("secret"), adminSystem()]);

describe("dispatch — sessions thread-configure authorization", () => {
  function threadConfigureCommand() {
    const command = sessionRuntimeRegistry.commands.find(
      (candidate) => candidate.fullName === "sessions.thread-configure",
    );
    if (!command) throw new Error("sessions.thread-configure is missing from the real command registry");
    return command;
  }

  it("declares a medium-risk session mutation without an execute brake or propagation option", () => {
    const command = threadConfigureCommand();
    expect(command.access).toMatchObject({
      kind: "mutate",
      resource: "sessions",
      action: "thread-configure",
      risk: "medium",
    });
    expect(command.access?.requiresConfirmation).not.toBe(true);
    expect(command.options.map((option) => option.name).sort()).toEqual([
      "effort",
      "model",
      "provider",
      "session",
      "thinking",
    ]);
    expect(command.args.map((arg) => ({ name: arg.name, required: arg.required }))).toEqual([
      { name: "thread", required: true },
    ]);
    expect(command.returns).toBeDefined();
  });

  it.each([
    { name: "no grants", capabilities: [] },
    { name: "thread listing", capabilities: [semanticCap("read", "sessions", "threads")] },
    { name: "generic effort setter", capabilities: [semanticCap("mutate", "sessions", "set-effort")] },
  ])(
    "denies a context without thread-configure capability before invoking the handler: $name",
    async ({ capabilities }) => {
      const handler = spyOn(SessionCommands.prototype, "threadConfigure");
      try {
        const audits = captureAudits();
        const result = await dispatch(
          threadConfigureCommand(),
          { thread: "child", effort: "ultra" },
          {},
          {
            contextRecord: gatewayContext([...capabilities], "thread-configure-denied"),
            emitAudit: audits.emit,
          },
        );
        expect(result.response.status).toBe(403);
        expect(handler).not.toHaveBeenCalled();
        expect(await result.response.json()).toMatchObject({
          success: false,
          op: "sessions thread-configure",
          outcome: "denied",
          error: { code: "PERMISSION_DENIED", capability: "mutate:sessions:thread-configure", stage: "command_access" },
        });
        expect(audits.events).toHaveLength(1);
        expect(audits.events[0]).toMatchObject({
          tool: "sessions_thread-configure",
          outcome: "denied",
          errorCode: "PERMISSION_DENIED",
        });
      } finally {
        handler.mockRestore();
      }
    },
  );

  it("reaches the real registered handler with only the precise capability and binds every runtime option", async () => {
    const handler = spyOn(SessionCommands.prototype, "threadConfigure").mockImplementation(() => {
      contractFail("sessions thread-configure", "THREAD_NOT_FOUND", "The fixture thread does not exist", {
        exitCode: 1,
        diagnostic: errorDiagnostic("The fixture thread does not exist", { operation: "sessions thread-configure" }),
      });
    });
    try {
      const audits = captureAudits();
      const result = await dispatch(
        threadConfigureCommand(),
        {
          thread: "child",
          provider: "codex",
          model: "gpt-6-astra",
          effort: "ultra",
          thinking: "normal",
          session: "parent",
        },
        {},
        {
          contextRecord: gatewayContext(
            [semanticCap("mutate", "sessions", "thread-configure")],
            "thread-configure-authorized",
          ),
          emitAudit: audits.emit,
        },
      );
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith("child", "codex", "gpt-6-astra", "ultra", "normal", "parent");
      expect(result.response.status).toBe(422);
      expect(await result.response.json()).toMatchObject({ error: { code: "THREAD_NOT_FOUND" } });
      expect(audits.events).toHaveLength(1);
      expect(audits.events[0]?.outcome).not.toBe("denied");
    } finally {
      handler.mockRestore();
    }
  });
});

describe("dispatch — body shape (flat-only)", () => {
  it("accepts a flat body with args + options merged at top level", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.echo"),
      { name: "rafa", shout: true, limit: "5" },
      {},
      { contextRecord: demoContext, emitAudit: audits.emit },
    );
    expect(result.response.status).toBe(200);
    const body = (await result.response.json()) as {
      name: string;
      shout: boolean;
      limit: string;
    };
    expect(body.name).toBe("rafa");
    expect(body.shout).toBe(true);
    expect(body.limit).toBe("5");
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]?.tool).toBe("demo_echo");
    expect(audits.events[0]?.input).toMatchObject({
      name: "rafa",
      shout: true,
      limit: "5",
    });
  });

  it("publishes the completed event of an answered command with its duration and without a process cost", async () => {
    // No `emitAudit` override: the event is the one the gateway publishes. The gateway runs many requests in one
    // process, so it has no CPU time or startup time that belongs to one of them. This caller declared no cost of
    // its own either, so the event has no declared cost.
    const previousSuppressAudit = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    const emit = spyOn(nats, "emit").mockResolvedValue(undefined);
    let published: Array<{ topic: unknown; payload: Record<string, unknown> }>;
    try {
      const result = await dispatch(findCmd("demo.echo"), { name: "rafa" }, {}, { contextRecord: demoContext });
      expect(result.response.status).toBe(200);
      published = emit.mock.calls.map((call) => ({ topic: call[0], payload: call[1] as Record<string, unknown> }));
    } finally {
      emit.mockRestore();
      if (previousSuppressAudit === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousSuppressAudit;
    }

    expect(published.map((event) => event.topic)).toEqual(["ravi._cli.cli.demo.echo"]);
    const payload = published[0]?.payload ?? {};
    expect(payload).toMatchObject({ tool: "demo_echo", status: "completed", outcome: "succeeded" });
    expect(Number.isSafeInteger(payload.durationMs) && (payload.durationMs as number) >= 0).toBe(true);
    const costKeys = ["startupMs", "cpuUserMs", "cpuSystemMs", "callerDeclaredProcessCost"];
    expect(Object.keys(payload).filter((key) => costKeys.includes(key))).toEqual([]);
  });

  it("gives a body key to the arg when an option shares its name", async () => {
    const result = await dispatch(
      findCmd("demo.collide"),
      { channel: "C0PRIVATE1" },
      {},
      { contextRecord: demoContext, emitAudit: captureAudits().emit },
    );
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ channel: "C0PRIVATE1", configName: null });
  });

  it("hands a shared key to an optional arg, so `--project` sent alone still reaches the command", async () => {
    const result = await dispatch(
      findCmd("demo.collide-optional"),
      { project: "project-a" },
      {},
      { contextRecord: demoContext, emitAudit: captureAudits().emit },
    );
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ project: "project-a", projectOption: null });
  });

  it("redacts command-declared fields from gateway audits", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.redacted"),
      { content: "private message body" },
      {},
      { contextRecord: demoContext, emitAudit: audits.emit },
    );

    expect(result.response.status).toBe(200);
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]?.input).toEqual({ content: "[REDACTED]" });
    expect(JSON.stringify(audits.events)).not.toContain("private message body");
  });

  it("redacts a custom setting value from gateway audits", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.setting-audit"),
      { key: "custom.password", value: "SENTINEL_SECRET_7M4Q" },
      {},
      { contextRecord: demoContext, emitAudit: audits.emit },
    );

    expect(result.response.status).toBe(200);
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]?.input).toEqual({ key: "custom.password", value: "[REDACTED]" });
    expect(JSON.stringify(audits.events)).not.toContain("SENTINEL_SECRET_7M4Q");
  });

  it("rejects the wrapped {args, options} form as unknown keys", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.echo"),
      { args: ["luis"], options: { shout: true } },
      {},
      { emitAudit: audits.emit },
    );
    expect(result.response.status).toBe(400);
    const body = (await result.response.json()) as {
      error: { code: string; issues: { path: string[]; code: string }[] };
    };
    expect(body.error.code).toBe("USAGE_ERROR");
    expect(body.error.issues).toHaveLength(2);
    expect(body.error.issues.map((issue) => issue.path)).toEqual([["args"], ["options"]]);
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]?.outcome).toBe("usage_error");
  });

  it("rejects bodies that are JSON arrays", async () => {
    const audits = captureAudits();
    const result = await dispatch(findCmd("demo.echo"), [1, 2, 3], {}, { emitAudit: audits.emit });
    expect(result.response.status).toBe(400);
    expect(audits.events).toHaveLength(1);
    const body = (await result.response.json()) as { error: { code: string; issues: { path: string[] }[] } };
    expect(body.error.code).toBe("USAGE_ERROR");
    expect(body.error.issues[0]?.path).toEqual([]);
  });

  it("rejects unknown flat keys without echoing their names", async () => {
    const audits = captureAudits();
    const sentinel = "PRIVATE_EXTRA_FIELD_6JQ8";
    const result = await dispatch(
      findCmd("demo.echo"),
      { name: "luis", [sentinel]: true },
      {},
      { emitAudit: audits.emit },
    );
    expect(result.response.status).toBe(400);
    const body = (await result.response.json()) as {
      error: { code: string; issues: { path: string[]; code: string }[] };
    };
    expect(body.error.code).toBe("USAGE_ERROR");
    expect(body.error.issues).toEqual([expect.objectContaining({ path: ["<unknown>"], code: "unrecognized_keys" })]);
    expect(JSON.stringify(body)).not.toContain(sentinel);
    expect(audits.events).toHaveLength(1);
    expect(JSON.stringify(audits.events)).not.toContain(sentinel);
  });

  it.each(["json", "subjects"])(
    "names unknown field %s through remote CLI without echoing its value",
    async (field) => {
      const audits = captureAudits();
      const secret = "PRIVATE_FIELD_VALUE_6JQ8";
      const result = await dispatch(
        findCmd("demo.echo"),
        { name: "fixture", [field]: secret },
        {},
        { emitAudit: audits.emit },
      );
      const body = await result.response.text();
      const error = remoteGatewayErrorToContractError("demo echo", {
        status: result.response.status,
        ok: result.response.ok,
        contentType: result.response.headers.get("content-type"),
        body,
      });
      expect(error).toMatchObject({
        code: "USAGE_ERROR",
        exitCode: 2,
        message: `${field}: Unknown field for demo.echo.`,
        details: { issues: [{ path: [field], code: "unrecognized_keys" }] },
      });
      expect(body).not.toContain(secret);
      expect(JSON.stringify(audits.events)).not.toContain(secret);
    },
  );

  it.each(["password-hunter2", "clientSecretValue", "api_key_fixture"])(
    "redacts secret-bearing unknown key %s in gateway and remote CLI errors",
    async (field) => {
      const audits = captureAudits();
      const result = await dispatch(
        findCmd("demo.echo"),
        { name: "fixture", [field]: true },
        {},
        { emitAudit: audits.emit },
      );
      const body = await result.response.text();
      const error = remoteGatewayErrorToContractError("demo echo", {
        status: result.response.status,
        ok: result.response.ok,
        contentType: result.response.headers.get("content-type"),
        body,
      });
      expect(result.response.status).toBe(400);
      expect(error).toMatchObject({
        code: "USAGE_ERROR",
        exitCode: 2,
        message: "Unknown field for demo.echo.",
        details: { issues: [{ path: ["<unknown>"], code: "unrecognized_keys" }] },
      });
      expect(body).not.toContain(field);
      expect(JSON.stringify(error?.envelope())).not.toContain(field);
      expect(JSON.stringify(audits.events)).not.toContain(field);
    },
  );
});

describe("dispatch — validation", () => {
  it("keeps the path of nested unknown fields without echoing private keys or values", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.strict-input"),
      { input: { name: "fixture", extra: "PRIVATE_VALUE_7K2", PRIVATE_KEY_8F4: true, "password-hunter2": true } },
      {},
      { emitAudit: audits.emit },
    );
    const body = await result.response.json();
    expect(result.response.status).toBe(400);
    expect(body).toMatchObject({
      error: {
        issues: [
          { path: ["input", "extra"], code: "unrecognized_keys", message: "Unknown field." },
          { path: ["input", "<unknown>"], code: "unrecognized_keys", message: "Unknown field." },
          { path: ["input", "<unknown>"], code: "unrecognized_keys", message: "Unknown field." },
        ],
      },
    });
    expect(JSON.stringify(body)).not.toContain("PRIVATE_");
    expect(JSON.stringify(body)).not.toContain("password-hunter2");
    expect(JSON.stringify(audits.events)).not.toContain("PRIVATE_");
  });

  it("defaults negated flags to false and honors explicit true over the gateway", async () => {
    const audits = captureAudits();

    const defaultResult = await dispatch(
      findCmd("demo.negated"),
      {},
      {},
      {
        contextRecord: demoContext,
        emitAudit: audits.emit,
      },
    );
    const disabledResult = await dispatch(
      findCmd("demo.negated"),
      { noCache: true },
      {},
      {
        contextRecord: demoContext,
        emitAudit: audits.emit,
      },
    );

    expect(defaultResult.response.status).toBe(200);
    expect(disabledResult.response.status).toBe(200);
    expect(await defaultResult.response.json()).toEqual({ noCache: false });
    expect(await disabledResult.response.json()).toEqual({ noCache: true });
  });

  it("says in the audit event when the command ran in a trigger's own session", async () => {
    const audits = captureAudits();
    const inSession = (sessionKey?: string) =>
      dispatch(
        findCmd("demo.negated"),
        {},
        {},
        { contextRecord: { ...demoContext, ...(sessionKey ? { sessionKey } : {}) }, emitAudit: audits.emit },
      );

    await inSession("agent:gateway-agent:trigger:ab12cd34:own");
    expect(audits.events.at(-1)).toMatchObject({ name: "negated", fromTriggerOwnSession: true });

    // Any other session, a trigger's plain and named ones included, is not marked.
    for (const sessionKey of [
      undefined,
      "agent:gateway-agent:main",
      "agent:gateway-agent:whatsapp:dm:5511999999999",
      "agent:gateway-agent:trigger:ab12cd34",
      "agent:gateway-agent:trigger:ab12cd34:key:0123456789abcdef01234567",
    ]) {
      await inSession(sessionKey);
      expect(audits.events.at(-1)?.fromTriggerOwnSession).toBeUndefined();
    }
  });

  it("preserves early validation as a usage-error contract and audit", async () => {
    const audits = captureAudits();
    const result = await dispatch(findCmd("demo.echo"), {}, {}, { emitAudit: audits.emit });

    expect(result.response.status).toBe(400);
    expect(await result.response.json()).toMatchObject({
      success: false,
      op: "demo echo",
      exitCode: 2,
      outcome: "usage_error",
      error: {
        code: "USAGE_ERROR",
        message: "Invalid input for demo echo.",
        retryable: false,
        suggestedAction: "Correct the request body and retry demo echo",
        issues: [
          { path: ["name"], code: "invalid_type", message: "Invalid input: expected string, received undefined" },
        ],
      },
    });
    expect(result.audit).not.toBeNull();
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]).toMatchObject({
      group: "demo",
      name: "echo",
      tool: "demo_echo",
      input: {},
      isError: true,
      outcome: "usage_error",
      exitCode: 2,
      errorCode: "USAGE_ERROR",
    });
  });

  it("redacts sensitive values from validation errors and their audit", async () => {
    const secret = "token-private-value";
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.redacted-invalid"),
      { content: secret },
      {},
      { emitAudit: audits.emit },
    );

    expect(result.response.status).toBe(400);
    const body = await result.response.json();
    expect(body).toMatchObject({
      error: {
        code: "USAGE_ERROR",
        issues: [{ path: ["content"], code: "custom", message: "Invalid redacted value." }],
      },
    });
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(JSON.stringify(audits.events)).not.toContain(secret);
  });

  it("never fails a mutation after its effect: undeclared fields are removed and reported", async () => {
    const before = returnContractViolationCount();
    GatewayDemoCommands.applied = 0;
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.mutate-extra"),
      {},
      {},
      { contextRecord: demoContext, emitAudit: audits.emit },
    );
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ ok: true, nested: { id: "n1" } });
    expect(GatewayDemoCommands.applied).toBe(1);
    expect(returnContractViolationCount()).toBe(before + 1);
    expect(audits.events[0]).toMatchObject({ isError: false, outcome: "succeeded" });
  });

  it("returns the declared shape for create-thread's undeclared origin, without COMMAND_FAILED", async () => {
    const result = await dispatch(findCmd("demo.mutate-thread-origin"), {}, {}, { contextRecord: demoContext });
    expect(result.response.status).toBe(200);
    const body = (await result.response.json()) as Record<string, unknown>;
    expect(body).toEqual({ status: "queued", requestId: "req-1", slack: { channelId: "C1" } });
    expect(body).not.toHaveProperty("origin");
    expect(body).not.toHaveProperty("error");
  });

  it("omits declared fields that are missing or mistyped on a mutation and reports them", async () => {
    const before = returnContractViolationCount();
    const result = await dispatch(findCmd("demo.mutate-missing"), {}, {}, { contextRecord: demoContext });
    expect(result.response.status).toBe(200);
    const body = (await result.response.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body).not.toHaveProperty("count");
    expect(body.items).toEqual(["a", "b"]);
    expect(returnContractViolationCount()).toBeGreaterThan(before);
  });

  it("keeps valid sibling fields when an array element and a later element both need repair", async () => {
    const result = await dispatch(findCmd("demo.mutate-array"), {}, {}, { contextRecord: demoContext });
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({
      items: [
        { id: "b", label: "x" },
        { id: "c", label: "ok" },
      ],
    });
  });

  it("removes and reports undeclared fields on strip-mode mutation schemas", async () => {
    const before = returnContractViolationCount();
    const result = await dispatch(findCmd("demo.mutate-strip"), {}, {}, { contextRecord: demoContext });
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ ok: true, nested: { id: "n" } });
    expect(returnContractViolationCount()).toBeGreaterThan(before);
  });

  it("repairs a root-union mutation result through its closest branch", async () => {
    const result = await dispatch(findCmd("demo.mutate-union"), {}, {}, { contextRecord: demoContext });
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ kind: "b", count: 2 });
  });

  it("returns a canonical HTTP 500 contract when handler return shape is wrong", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.broken"),
      {},
      {},
      { contextRecord: demoContext, emitAudit: audits.emit },
    );
    expect(result.response.status).toBe(500);
    const body = (await result.response.json()) as {
      success: boolean;
      op: string;
      exitCode: number;
      outcome: string;
      error: { code: string; message: string };
    };
    expect(body).toMatchObject({
      success: false,
      op: "demo broken",
      exitCode: 1,
      outcome: "failed",
      error: { code: "RETURN_SHAPE_ERROR", message: "Command returned an invalid response shape." },
    });
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]).toMatchObject({
      isError: true,
      outcome: "failed",
      exitCode: 1,
      errorCode: "RETURN_SHAPE_ERROR",
    });
  });

  it("validates full projected rows while serializing only requested fields", async () => {
    const result = await dispatch(findCmd("demo.fields"), { fields: "id" }, {}, { contextRecord: demoContext });

    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ items: [{ id: "demo-1" }] });
  });
});

describe("dispatch — error path", () => {
  it("distinguishes unknown profiles, missing inputs and denied previews without creating tasks", async () => {
    const stateDir = await createIsolatedRaviState("ravi-gateway-profile-errors-");
    const previousCwd = process.cwd();
    process.chdir(stateDir);
    invalidateTaskProfileCatalogCache();
    try {
      getOrCreateSession("main", "main", stateDir, { name: "main" });
      const profileId = "private-required-input-fixture";
      const profileDir = join(stateDir, "task-profiles", profileId);
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(
        join(profileDir, "profile.json"),
        JSON.stringify({ ...systemProfiles[0], id: profileId, inputs: [{ key: "goal", required: true }] }),
      );
      const commands = buildRegistry([TaskCommands, TaskProfileCommands]);
      const contextRecord = gatewayContext([executeGroup("tasks"), adminSystem()], "main");
      const invoke = (name: string, profile: string, context = contextRecord) => {
        const cmd = commands.commands.find((entry) => entry.fullName === name)!;
        const input =
          name === "tasks.create"
            ? { title: "Profile failure fixture", instructions: "Fixture only", profile, reportTo: "main" }
            : { profileId: profile, title: "Profile failure fixture" };
        return dispatch(cmd, input, {}, { contextRecord: context, emitAudit: () => {} });
      };

      expect(dbListTasks()).toHaveLength(0);
      for (const name of ["tasks.create", "tasks.profiles.preview"]) {
        const missing = await invoke(name, "missing-profile");
        expect(missing.response.status).toBe(422);
        const missingBody = await missing.response.json();
        expect(missingBody).toMatchObject({
          exitCode: 1,
          error: { code: "TASK_PROFILE_NOT_FOUND", message: "Missing task profile: missing-profile." },
        });
        expect(JSON.stringify(missingBody)).not.toContain(profileId);

        const invalid = await invoke(name, profileId);
        expect(invalid.response.status).toBe(400);
        expect(await invalid.response.json()).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
      }

      const denied = await invoke("tasks.profiles.preview", profileId, gatewayContext([]));
      expect(denied.response.status).toBe(403);
      const deniedBody = await denied.response.json();
      expect(deniedBody).toMatchObject({ error: { code: "PERMISSION_DENIED" } });
      expect(JSON.stringify(deniedBody)).not.toContain(profileId);
      expect(dbListTasks()).toHaveLength(0);
      expect(getDb().query("SELECT COUNT(*) AS count FROM task_assignments").get()).toEqual({ count: 0 });
    } finally {
      process.chdir(previousCwd);
      invalidateTaskProfileCatalogCache();
      await cleanupIsolatedRaviState(stateDir);
    }
  });

  it("recovers show and dry-run dispatch after restoring missing decision storage", async () => {
    const stateDir = await createIsolatedRaviState("ravi-gateway-task-schema-test-");
    const stdout = spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    try {
      const { task } = dbCreateTask({
        title: "Schema incident fixture",
        instructions: "Fixture only",
        createdBy: "test",
      });
      const db = getDb();
      // Exercise schema drift against current dev. The historical 3.261031.6
      // task_decisions reproduction is recorded in the incident dossier.
      // Restore tables before their indexes and triggers, including the fence.
      const readSchema = () =>
        db
          .query(`SELECT type, name, sql FROM sqlite_master
            WHERE tbl_name = 'decisions' AND sql IS NOT NULL
            ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END, name`)
          .all() as { type: string; name: string; sql: string }[];
      const schema = readSchema();
      db.exec("DROP TABLE decisions");
      const commands = buildRegistry([TaskCommands]);
      const contextRecord = gatewayContext([executeGroup("tasks"), adminSystem()], "main");
      const invoke = async (name: string) => {
        const cmd = commands.commands.find((entry) => entry.fullName === name)!;
        return dispatch(
          cmd,
          { taskId: task.id, ...(name === "tasks.dispatch" ? { agent: "main" } : {}) },
          {},
          { contextRecord, emitAudit: () => {} },
        );
      };
      for (const name of ["tasks.show", "tasks.dispatch"]) {
        const broken = await invoke(name);
        expect(broken.response.status).toBe(500);
        expect(await broken.response.json()).toMatchObject({ error: { code: "UNHANDLED_ERROR" } });
      }

      db.transaction(() => {
        for (const row of schema) db.exec(row.sql);
      })();
      expect(readSchema()).toEqual(schema);
      expect((await invoke("tasks.show")).response.status).toBe(200);
      const dryRun = await invoke("tasks.dispatch");
      expect(dryRun.response.status).toBe(409);
      expect(await dryRun.response.json()).toMatchObject({ exitCode: 3, error: { code: "WRITE_REQUIRES_EXECUTE" } });
      expect(db.query("SELECT COUNT(*) AS count FROM decisions").get()).toEqual({ count: 0 });
      expect(db.query("SELECT COUNT(*) AS count FROM decision_history").get()).toEqual({ count: 0 });
      expect(db.query("SELECT COUNT(*) AS count FROM decision_deliveries").get()).toEqual({ count: 0 });
      expect(db.query("SELECT COUNT(*) AS count FROM task_assignments").get()).toEqual({ count: 0 });
    } finally {
      stdout.mockRestore();
      await cleanupIsolatedRaviState(stateDir);
    }
  });

  it("returns the original SQLite cause and excludes stacks from response and logs", async () => {
    const fixture = new Database(":memory:");
    const handler = spyOn(GatewayDemoCommands.prototype, "boom").mockImplementation(() => {
      fixture.query("SELECT * FROM task_decisions").all();
      throw new Error("unreachable");
    });
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      const result = await dispatch(findCmd("demo.boom"), {}, {}, { contextRecord: demoContext, emitAudit: () => {} });
      expect(result.response.status).toBe(500);
      const envelope = await result.response.json();
      expect(envelope).toMatchObject({
        error: {
          code: "UNHANDLED_ERROR",
          cause: "no such table: task_decisions",
          context: { operation: "demo boom" },
        },
      });
      const body = JSON.stringify(envelope);
      expect(body).toContain("UNHANDLED_ERROR");
      expect(body).toContain("no such table: task_decisions");
      expect(body).not.toContain("dispatcher.test.ts");
      const diagnostic = stderr.mock.calls.map((call) => String(call[0])).join("");
      expect(diagnostic).toContain("no such table: task_decisions");
      expect(diagnostic).toContain("command=demo boom");
      expect(diagnostic).not.toContain("stack=");
      expect(diagnostic).not.toContain("dispatcher.test.ts");
    } finally {
      stderr.mockRestore();
      handler.mockRestore();
      fixture.close();
    }
  });

  it("redacts credential tokens from unexpected-error diagnostics", async () => {
    const error = Object.assign(new Error("kaboom rctx_diagnostic_secret Bearer diagnostic-secret"), {
      body: "private request body",
    });
    const handler = spyOn(GatewayDemoCommands.prototype, "boom").mockImplementation(() => {
      throw error;
    });
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      const result = await dispatch(findCmd("demo.boom"), {}, {}, { contextRecord: demoContext, emitAudit: () => {} });
      const diagnostic = stderr.mock.calls.map((call) => String(call[0])).join("");
      expect(diagnostic).toContain("kaboom");
      expect(diagnostic).not.toContain("rctx_diagnostic_secret");
      expect(diagnostic).not.toContain("diagnostic-secret");
      expect(diagnostic).not.toContain("private request body");
      // The headline now states the cause: it carries the same redaction, never the secret.
      const body = (await result.response.json()) as { error: { message: string } };
      expect(body.error.message).toStartWith("demo boom failed: kaboom");
      expect(JSON.stringify(body)).not.toContain("rctx_diagnostic_secret");
      expect(JSON.stringify(body)).not.toContain("diagnostic-secret");
      expect(JSON.stringify(body)).not.toContain("private request body");
    } finally {
      stderr.mockRestore();
      handler.mockRestore();
    }
  });

  it.each([
    ["demo.cloud-auth-error", 401, "AUTH_REQUIRED", "Console authentication is required."],
    ["demo.cloud-access-error", 403, "PROJECT_ACCESS_DENIED", "Console project access was denied."],
    ["demo.cloud-rate-error", 429, "RATE_LIMITED", "Console request was rate limited."],
  ] as const)(
    "preserves CloudAuthError HTTP status and normalized cause for %s",
    async (command, status, code, reason) => {
      const result = await dispatch(findCmd(command), {}, {}, { contextRecord: demoContext });

      expect(result.response.status).toBe(status);
      const body = await result.response.json();
      expect(body).toMatchObject({
        success: false,
        exitCode: 1,
        outcome: "failed",
        error: {
          code,
          message: reason,
          cause: `${reason}\nCaused by: [redacted:provider.body]`,
          context: { operation: command.replaceAll(".", " "), code, provider: "console", status },
        },
      });
      expect(JSON.stringify(body)).not.toContain("PRIVATE_PROVIDER_BODY_798");
      expect(JSON.stringify(body)).not.toContain("PRIVATE_PROVIDER_TOKEN_798");
    },
  );

  it("falls back to the contract status for an invalid provider HTTP status", async () => {
    const result = await dispatch(findCmd("demo.cloud-invalid-status"), {}, {}, { contextRecord: demoContext });

    expect(result.response.status).toBe(422);
    expect(await result.response.json()).toMatchObject({
      success: false,
      error: { code: "AUTH_REQUIRED" },
    });
  });

  it("preserves a real AppsCommands failure as a redacted canonical response", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findAppCmd("apps.show"),
      { id: "contract-missing-app" },
      {},
      { contextRecord: appsContext, emitAudit: audits.emit },
    );

    expect(result.response.status).toBe(422);
    const body = await result.response.json();
    expect(body).toMatchObject({
      success: false,
      op: "apps show",
      exitCode: 1,
      outcome: "failed",
      error: { code: "not_found", message: "Ravi app was not found." },
    });
    expect(JSON.stringify(body)).not.toContain("evidence");
    expect(audits.events[0]).toMatchObject({ outcome: "failed", exitCode: 1, errorCode: "not_found" });
  });

  it("does not turn an apps run failure into an HTTP success", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findAppCmd("apps.run"),
      { id: "contract-missing-app", operation: "check", args: ["PRIVATE_ARGUMENT_SENTINEL"] },
      {},
      { contextRecord: appsContext, emitAudit: audits.emit },
    );

    expect(result.response.status).toBe(422);
    const body = await result.response.json();
    expect(body).toMatchObject({
      success: false,
      op: "apps run",
      exitCode: 1,
      outcome: "failed",
      error: { code: "not_found", message: "Ravi app was not found." },
    });
    expect(JSON.stringify(body)).not.toContain("contract-missing-app");
    expect(JSON.stringify(body)).not.toContain("PRIVATE_ARGUMENT_SENTINEL");
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]).toMatchObject({
      input: { id: "contract-missing-app", operation: "check", args: "[REDACTED]" },
      outcome: "failed",
      exitCode: 1,
      errorCode: "not_found",
    });
  });

  it("normalizes RaviAppError as a redacted canonical contract and audit", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.app-error"),
      {},
      {},
      { contextRecord: demoContext, emitAudit: audits.emit },
    );

    expect(result.response.status).toBe(404);
    const body = await result.response.json();
    expect(body).toMatchObject({
      success: false,
      op: "demo app-error",
      exitCode: 1,
      outcome: "failed",
      error: {
        code: "not_found",
        message: "Ravi app was not found.",
        cause: "App manifest missing from local configuration; token=[redacted:token]",
        context: { operation: "demo app-error", code: "not_found", status: 404 },
      },
    });
    expect(JSON.stringify(body)).not.toContain("private-path");
    expect(JSON.stringify(body)).not.toContain("app-secret");
    expect(JSON.stringify(body)).not.toContain("APP_SECRET_798");
    expect(audits.events[0]).toMatchObject({ outcome: "failed", exitCode: 1, errorCode: "not_found" });
  });

  it("preserves a legacy expected failure as a non-500 contract response", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.legacy"),
      {},
      {},
      {
        contextRecord: demoContext,
        emitAudit: audits.emit,
      },
    );

    expect(result.response.status).toBe(422);
    expect(await result.response.json()).toMatchObject({
      success: false,
      op: "demo legacy",
      exitCode: 1,
      outcome: "failed",
      error: { code: "COMMAND_FAILED", message: "legacy validation failed" },
    });
    expect(audits.events[0]).toMatchObject({ outcome: "failed", exitCode: 1, errorCode: "COMMAND_FAILED" });
  });

  it("returns a redacted canonical envelope with HTTP 500 when handler throws", async () => {
    const audits = captureAudits();
    const result = await dispatch(findCmd("demo.boom"), {}, {}, { contextRecord: demoContext, emitAudit: audits.emit });
    expect(result.response.status).toBe(500);
    const body = (await result.response.json()) as {
      success: boolean;
      op: string;
      exitCode: number;
      error: { code: string; message: string };
    };
    expect(body).toMatchObject({
      success: false,
      op: "demo boom",
      exitCode: 1,
      error: {
        code: "UNHANDLED_ERROR",
        message: "demo boom failed: kaboom",
      },
    });
    expect(body).toMatchObject({ error: { cause: "kaboom", context: { operation: "demo boom" } } });
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]).toMatchObject({ isError: true, errorCode: "UNHANDLED_ERROR", exitCode: 1 });
  });

  it.each([
    ["1", 422, "DEMO_NOT_FOUND", "failed", true],
    ["2", 400, "USAGE_ERROR", "usage_error", true],
    ["3", 409, "WRITE_REQUIRES_EXECUTE", "blocked", false],
  ])(
    "preserves ContractError exit %s as a non-500 structured response",
    async (exitCode, status, code, outcome, isError) => {
      const audits = captureAudits();
      const result = await dispatch(
        findCmd("demo.contract"),
        { exitCode },
        {},
        { contextRecord: demoContext, emitAudit: audits.emit },
      );

      expect(result.response.status).toBe(status);
      const body = (await result.response.json()) as {
        success: boolean;
        op: string;
        exitCode: number;
        outcome: string;
        error: {
          code: string;
          message: string;
          cause: string;
          context: { operation: string };
          retryable: boolean;
          suggestedAction: string;
          requestId: string;
        };
      };
      expect(body).toEqual({
        success: false,
        op: "demo contract",
        exitCode: Number(exitCode),
        outcome,
        error: {
          code,
          message: "contract stopped execution",
          cause: "contract stopped execution",
          context: { operation: "demo contract" },
          retryable: false,
          suggestedAction: "inspect the structured response",
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        },
      });
      expect(audits.events).toHaveLength(1);
      expect(audits.events[0]).toMatchObject({ isError, outcome, exitCode: Number(exitCode), errorCode: code });
    },
  );

  it("returns 200 with empty object when handler returns undefined and no @Returns", async () => {
    const audits = captureAudits();
    const result = await dispatch(findCmd("demo.void"), {}, {}, { contextRecord: demoContext, emitAudit: audits.emit });
    expect(result.response.status).toBe(200);
    const body = await result.response.json();
    expect(body).toEqual({});
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]?.isError).toBe(false);
  });
});

describe("dispatch — terminal-only commands of the real registry", () => {
  it("refuses every routed superadmin command with terminal_only and never routes the CLI-only ones", async () => {
    const registry = getRegistry();
    const table = buildRouteTable(registry);
    const superadmin = registry.commands.filter((cmd) => cmd.scope === "superadmin");
    const cliOnly = superadmin
      .filter((cmd) => cmd.cliOnly)
      .map((cmd) => cmd.fullName)
      .sort();
    const routed = superadmin.filter((cmd) => !cmd.cliOnly);
    // The terminal-only advice must not promise a gateway path for commands the gateway never routes.
    expect(cliOnly).toEqual(["db.locks", "db.probe"]);
    for (const name of cliOnly) {
      expect([...table.byPath.values()].some((cmd) => cmd.fullName === name)).toBe(false);
    }
    expect(routed.map((cmd) => cmd.fullName).sort()).toEqual([
      "bridge.enroll",
      "bridge.init",
      "bridge.revoke",
      "db.prune",
      "metrics.dates",
      "metrics.rollup",
      "metrics.show",
    ]);
    for (const cmd of routed) {
      const result = await dispatch(cmd, {}, {}, { emitAudit: () => undefined });
      expect(result.response.status).toBe(403);
      const body = (await result.response.json()) as { error: Record<string, unknown> };
      expect(body.error.code).toBe("PERMISSION_DENIED");
      expect(body.error.stage).toBe("terminal_only");
      expect(String(body.error.message)).toStartWith("Nothing was run:");
    }
  });
});

describe("dispatch — scope and superadmin gating", () => {
  it("refuses superadmin commands when allowSuperadmin is off", async () => {
    const audits = captureAudits();
    const result = await dispatch(findCmd("secret.ping"), {}, {}, { emitAudit: audits.emit });
    expect(result.response.status).toBe(403);
    const body = (await result.response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      success: false,
      op: "secret ping",
      exitCode: 1,
      outcome: "denied",
      error: {
        code: "PERMISSION_DENIED",
        stage: "terminal_only",
        message:
          "Nothing was run: this command runs only in a terminal on the Ravi host; the gateway does not serve it to agent turns or remote clients.",
        suggestedAction:
          "No permission grant changes this: ask the operator to run the original request in a terminal on the Ravi host, outside an agent turn",
      },
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("superadmin");
    expect(serialized).not.toContain("allow-superadmin");
    expect(audits.events).toHaveLength(1);
    expect(result.audit).toEqual(audits.events[0]);
    expect(audits.events[0]).toMatchObject({
      tool: "secret_ping",
      input: {},
      isError: true,
      outcome: "denied",
      exitCode: 1,
      errorCode: "PERMISSION_DENIED",
    });
    expect(JSON.stringify(audits.events)).not.toContain("allow-superadmin");
  });

  it("admits superadmin commands when allowSuperadmin is on and context has system admin", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("secret.ping"),
      {},
      {},
      {
        allowSuperadmin: true,
        contextRecord: secretContext,
        emitAudit: audits.emit,
      },
    );
    expect(result.response.status).toBe(200);
    expect(audits.events).toHaveLength(1);
  });

  it("denies unauthorized gateway calls before invoking the handler", async () => {
    const stateDir = await createIsolatedRaviState("gateway-api-denial-");
    try {
      const audits = captureAudits();
      const result = await dispatch(
        findCmd("gated.ping"),
        {},
        {},
        { contextRecord: gatewayContext([], "locked"), emitAudit: audits.emit },
      );

      expect(result.response.status).toBe(403);
      const body = (await result.response.json()) as {
        success: boolean;
        op: string;
        exitCode: number;
        outcome: string;
        error: { code: string; message: string; capability?: string; stage?: string };
      };
      expect(body).toMatchObject({
        success: false,
        op: "gated ping",
        exitCode: 1,
        outcome: "denied",
        error: { code: "PERMISSION_DENIED", capability: "read:gated:ping", stage: "command_access" },
      });
      expect(body.error.message).toContain("cannot execute");
      expect(audits.events).toHaveLength(1);
      expect(audits.events[0]).toMatchObject({ tool: "gated_ping", outcome: "denied", errorCode: "PERMISSION_DENIED" });
    } finally {
      await cleanupIsolatedRaviState(stateDir);
    }
  });

  it("authorizes gateway calls through command access capabilities without legacy group grants", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("gated.ping"),
      {},
      {},
      {
        contextRecord: gatewayContext([semanticCap("read", "gated", "ping")], "profile-runtime"),
        emitAudit: audits.emit,
      },
    );

    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ ok: true });
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]?.tool).toBe("gated_ping");
    expect(audits.events[0]?.isError).toBe(false);
  });

  it("does not enforce runtime skill gates for API dispatches", async () => {
    const stateDir = await createIsolatedRaviState("gateway-api-no-skill-gate-");
    try {
      const context = gatewayContext([executeGroup("tasks")], "gateway-agent");

      const audits = captureAudits();
      const result = await dispatch(findCmd("tasks.list"), {}, {}, { contextRecord: context, emitAudit: audits.emit });

      expect(result.response.status).toBe(200);
      expect(await result.response.json()).toEqual({ ok: true });
      expect(audits.events).toHaveLength(1);
      expect(result.audit).toEqual(audits.events[0]);
      expect(audits.events[0]).toMatchObject({ tool: "tasks_list", outcome: "succeeded", isError: false });
    } finally {
      await cleanupIsolatedRaviState(stateDir);
    }
  });
});

describe("dispatch — audit", () => {
  it("emits exactly one audit per request, with tool=<group>_<command>", async () => {
    const audits = captureAudits();
    await dispatch(findCmd("demo.echo"), { name: "x" }, {}, { contextRecord: demoContext, emitAudit: audits.emit });
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]?.tool).toBe("demo_echo");
    expect(audits.events[0]?.group).toBe("demo");
    expect(audits.events[0]?.name).toBe("echo");
  });

  it("emits exactly one audit even on internal error", async () => {
    const audits = captureAudits();
    await dispatch(findCmd("demo.boom"), {}, {}, { contextRecord: demoContext, emitAudit: audits.emit });
    expect(audits.events).toHaveLength(1);
  });

  it("emits one usage_error audit when input validation rejects before the handler", async () => {
    const audits = captureAudits();
    const result = await dispatch(findCmd("demo.echo"), {}, {}, { emitAudit: audits.emit });
    expect(audits.events).toHaveLength(1);
    expect(result.audit).toEqual(audits.events[0]);
    expect(audits.events[0]).toMatchObject({ outcome: "usage_error", exitCode: 2, errorCode: "USAGE_ERROR" });
  });

  it("emits one audit for a successful high-frequency read", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("sessions.list"),
      {},
      {},
      {
        contextRecord: sessionsContext,
        emitAudit: audits.emit,
      },
    );
    expect(result.audit).toEqual(audits.events[0]);
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]).toMatchObject({
      tool: "sessions_list",
      outcome: "succeeded",
      isError: false,
    });
  });

  it("still emits audit when a high-frequency read fails", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("tasks.show"),
      { taskId: "boom" },
      {},
      {
        contextRecord: tasksContext,
        emitAudit: audits.emit,
      },
    );
    expect(result.response.status).toBe(500);
    expect(result.audit?.tool).toBe("tasks_show");
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]?.isError).toBe(true);
  });
});

describe("dispatch — CLI output", () => {
  it("threads caller cwd from dispatch options and reserved body field", async () => {
    const fromOptions = await dispatch(
      findCmd("demo.context"),
      {},
      {},
      { contextRecord: demoContext, cwd: "/tmp/agent-from-header" },
    );
    expect(await fromOptions.response.json()).toMatchObject({
      suppressCliOutput: true,
      cwd: "/tmp/agent-from-header",
    });

    const fromBody = await dispatch(
      findCmd("demo.context"),
      { cwd: "/tmp/agent-from-body" },
      {},
      { contextRecord: demoContext },
    );
    expect(fromBody.response.status).toBe(200);
    expect(await fromBody.response.json()).toMatchObject({ cwd: "/tmp/agent-from-body" });
  });

  it("rejects a relative protocol cwd without treating it as an unknown command field", async () => {
    const result = await dispatch(
      findCmd("demo.echo"),
      { name: "rafa", cwd: "./relative" },
      {},
      { contextRecord: demoContext },
    );
    expect(result.response.status).toBe(400);
    const body = (await result.response.json()) as {
      error: { code: string; issues: { path: string[]; message: string }[] };
    };
    expect(body.error.code).toBe("USAGE_ERROR");
    expect(body.error.issues).toEqual([
      expect.objectContaining({ path: ["cwd"], message: "Caller cwd must be an absolute path." }),
    ]);
  });

  it("marks gateway command context to suppress human CLI output", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.context"),
      {},
      {},
      { contextRecord: demoContext, emitAudit: audits.emit },
    );
    const body = (await result.response.json()) as {
      suppressCliOutput: boolean;
    };
    expect(body.suppressCliOutput).toBe(true);
  });

  it("exposes context record source on the gateway tool context", async () => {
    const contextWithSource = {
      ...demoContext,
      source: {
        channel: "whatsapp-baileys",
        accountId: "acct-1",
        chatId: "group:120363425628305127",
        threadId: "thread-1",
        instanceId: "acct-1",
        canonicalChatId: "chat_whatsapp_group",
      },
    };
    const result = await dispatch(findCmd("demo.context"), {}, {}, { contextRecord: contextWithSource });
    const body = (await result.response.json()) as {
      source?: {
        channel: string;
        accountId: string;
        chatId: string;
        threadId?: string;
        instanceId?: string;
        canonicalChatId?: string;
      };
    };
    expect(body.source).toEqual({
      channel: "whatsapp-baileys",
      accountId: "acct-1",
      chatId: "group:120363425628305127",
      threadId: "thread-1",
      instanceId: "acct-1",
      canonicalChatId: "chat_whatsapp_group",
    });
  });

  it("keeps approval routing out of the gateway command surface", async () => {
    const result = await dispatch(
      findCmd("demo.context"),
      {},
      {},
      {
        contextRecord: {
          ...demoContext,
          source: { channel: "slack", accountId: "origin", chatId: "origin-chat" },
          metadata: { ...demoContext.metadata, approvalSourceOnly: true },
        },
      },
    );
    expect(result.response.status).toBe(200);
    expect(((await result.response.json()) as { source?: unknown }).source).toBeUndefined();
  });

  it("does not render a ContractError into gateway process logs", async () => {
    const rendered: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => rendered.push(args.map(String).join(" "));
    try {
      const result = await dispatch(
        findCmd("demo.contract"),
        { exitCode: "2" },
        {},
        { contextRecord: demoContext, emitAudit: captureAudits().emit },
      );
      expect(result.response.status).toBe(400);
      expect(rendered).toEqual([]);
    } finally {
      console.error = originalError;
    }
  });
});

describe("dispatch — @Returns.binary() escape hatch", () => {
  it("passes through a raw Response without JSON serialization", async () => {
    const audits = captureAudits();
    const result = await dispatch(findCmd("demo.blob"), {}, {}, { contextRecord: demoContext, emitAudit: audits.emit });

    expect(result.response.status).toBe(200);
    expect(result.response.headers.get("content-type")).toBe("application/octet-stream");
    expect(result.response.headers.get("content-length")).toBe("3");

    const bytes = new Uint8Array(await result.response.arrayBuffer());
    expect(Array.from(bytes)).toEqual([0xff, 0x00, 0x42]);

    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]?.tool).toBe("demo_blob");
    expect(audits.events[0]?.isError).toBe(false);
  });

  it("registers binary=true in the registry entry", () => {
    const cmd = findCmd("demo.blob");
    expect(cmd.binary).toBe(true);
    expect(cmd.returns).toBeUndefined();
  });

  it("rejects handlers marked binary that return non-Response values", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.wrong-blob"),
      {},
      {},
      {
        contextRecord: demoContext,
        emitAudit: audits.emit,
      },
    );

    expect(result.response.status).toBe(500);
    const body = (await result.response.json()) as {
      success: boolean;
      op: string;
      exitCode: number;
      outcome: string;
      error: { code: string; message: string; issues: { message: string }[] };
    };
    expect(body).toMatchObject({
      success: false,
      op: "demo wrong-blob",
      exitCode: 1,
      outcome: "failed",
      error: { code: "RETURN_SHAPE_ERROR", message: "Command returned an invalid response shape." },
    });
    expect(body.error.issues[0]?.message).toBe(
      'Command "demo.wrong-blob" is declared @Returns.binary() but handler returned object instead of a Response.',
    );

    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]).toMatchObject({
      isError: true,
      outcome: "failed",
      exitCode: 1,
      errorCode: "RETURN_SHAPE_ERROR",
    });
  });

  it("normalizes non-2xx binary responses and audits them as failed", async () => {
    const audits = captureAudits();
    const result = await dispatch(
      findCmd("demo.missing-blob"),
      {},
      {},
      { contextRecord: demoContext, emitAudit: audits.emit },
    );

    expect(result.response.status).toBe(404);
    const body = (await result.response.json()) as {
      success: boolean;
      op: string;
      exitCode: number;
      outcome: string;
      error: { code: string; message: string };
    };
    expect(body).toMatchObject({
      success: false,
      op: "demo missing-blob",
      exitCode: 1,
      outcome: "failed",
      error: { code: "RESOURCE_NOT_FOUND", message: "Binary resource was not found." },
    });
    expect(JSON.stringify(body)).not.toContain("private storage path");
    expect(audits.events).toHaveLength(1);
    expect(audits.events[0]).toMatchObject({
      isError: true,
      outcome: "failed",
      exitCode: 1,
      errorCode: "RESOURCE_NOT_FOUND",
    });
  });
});

@Group({ name: "pages", description: "Write-after-read fixtures", scope: "open" })
class GatewayPagesFixtureCommands {
  @Command({ name: "share", description: "Share a page" })
  @CommandAccess({
    kind: "mutate",
    resource: "pages",
    action: "share",
    risk: "medium",
    requiresConfirmation: true,
    input: ["url", "with", "execute"],
  })
  @Returns(z.object({ shared: z.boolean() }))
  share(
    @Arg("url", { description: "Page URL" }) _url: string,
    @Option({ flags: "--with <email>", description: "Email" }) _with?: string,
    @Option({ flags: "--execute", description: "Run it" }) execute?: boolean,
  ) {
    return { shared: execute === true };
  }

  @Command({ name: "ship", description: "Ship a page" })
  @CommandAccess({ kind: "mutate", resource: "pages", action: "ship", risk: "medium", input: ["visibility"] })
  @Returns(z.object({ shipped: z.literal(true) }))
  ship(@Option({ flags: "--visibility <v>", description: "Visibility" }) _visibility?: string) {
    return { shipped: true as const };
  }
}

describe("dispatch — knowledge write-after-read", () => {
  const pagesRegistry = buildRegistry([GatewayPagesFixtureCommands]);
  const pagesCmd = (name: string) => {
    const cmd = pagesRegistry.commands.find((candidate) => candidate.fullName === name);
    if (!cmd) throw new Error(`fixture missing: ${name}`);
    return cmd;
  };

  it("denies pages share --execute after a said read, inside the tool context, asking once", async () => {
    const stateDir = await createIsolatedRaviState("gateway-write-after-read-");
    const cards: unknown[] = [];
    setWriteAfterReadDefaultsForTests({
      ownerTarget: () => ({ channel: "whatsapp", accountId: "wa-main", to: "o", chatId: "o", contactId: "c_owner" }),
      requestApproval: ((...args: unknown[]) => {
        cards.push(args);
        return new Promise(() => {});
      }) as never,
    });
    try {
      const turn = createRuntimeContext({
        kind: "turn-runtime",
        agentId: "main",
        sessionName: "main-session",
        capabilities: [executeGroup("pages")],
        metadata: {
          actorPrincipal: "automation:operator:local",
          actorResolution: "resolved",
          executorAgentId: "main",
          agentIdentityCompartment: "workspace:default",
          turnOrigin: buildSessionRelayTurnOrigin("send", undefined),
          turnReplyTarget: { kind: "none" },
        },
      });
      const turnKey = createHash("sha256").update(turn.contextId).digest("hex");

      // Nothing read yet: allowed.
      const before = await dispatch(pagesCmd("pages.share"), { url: "u", execute: true }, {}, { contextRecord: turn });
      expect(before.response.status).toBe(200);

      recordTurnRead(turnKey, "said");
      const audits = captureAudits();
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await dispatch(
          pagesCmd("pages.share"),
          { url: "u", with: "ana@example.com", execute: true },
          {},
          { contextRecord: turn, emitAudit: audits.emit },
        );
        expect(result.response.status).toBe(409);
        const body = (await result.response.json()) as { exitCode: number; error: { code: string; issues: string[] } };
        expect(body.exitCode).toBe(3);
        expect(body.error.code).toBe("KNOWLEDGE_WRITE_AFTER_READ");
        expect(body.error.issues[0]).toContain("Ravi asked the operator to approve");
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(cards).toHaveLength(1);
      expect((cards[0] as unknown[])[2]).toMatchObject({
        type: "permission",
        permission: "knowledge:write_after_read",
      });
      expect(audits.events[0]).toMatchObject({ outcome: "blocked", errorCode: "KNOWLEDGE_WRITE_AFTER_READ" });

      // A private ship is not egress.
      const ship = await dispatch(pagesCmd("pages.ship"), { visibility: "private" }, {}, { contextRecord: turn });
      expect(ship.response.status).toBe(200);
    } finally {
      setWriteAfterReadDefaultsForTests(null);
      await cleanupIsolatedRaviState(stateDir);
    }
  });
});
