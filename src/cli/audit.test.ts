import { describe, expect, it, spyOn } from "bun:test";
import { ContractError } from "./agent-contract.js";
import { nats } from "../nats.js";
import {
  buildCliAuditPayload,
  CALLER_PROCESS_COST_HEADERS,
  CALLER_PROCESS_COST_MAX_MS,
  callerProcessCostHeaders,
  type CliAuditEventOptions,
  type CliProcessCost,
  cliProcessUptimeMs,
  emitCliAuditEvent,
  parseCallerDeclaredProcessCost,
  readCliProcessCost,
  runWithCliAudit,
  sanitizeCliAuditValue,
  wasContractErrorAudited,
} from "./audit.js";

function withForbiddenStdinAccess<T>(fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, "stdin");
  let accessed = 0;
  Object.defineProperty(process, "stdin", {
    configurable: true,
    enumerable: true,
    get() {
      accessed += 1;
      throw new Error("process.stdin must not be opened for audit TTY detection");
    },
  });
  try {
    const result = fn();
    expect(accessed).toBe(0);
    return result;
  } finally {
    if (original) Object.defineProperty(process, "stdin", original);
  }
}

describe("CLI audit outcomes", () => {
  it("records a policy brake as blocked rather than an execution error", () => {
    const payload = buildCliAuditPayload({
      group: "audio",
      name: "generate",
      outcome: "blocked",
      exitCode: 3,
      errorCode: "WRITE_REQUIRES_EXECUTE",
      status: "completed",
    });

    expect(payload).toMatchObject({
      tool: "audio_generate",
      isError: false,
      outcome: "blocked",
      exitCode: 3,
      errorCode: "WRITE_REQUIRES_EXECUTE",
      status: "completed",
    });
  });

  it("keeps usage errors distinct from generic failures", () => {
    const payload = buildCliAuditPayload({
      group: "tasks",
      name: "list",
      outcome: "usage_error",
      exitCode: 2,
      errorCode: "USAGE_ERROR",
    });

    expect(payload).toMatchObject({ isError: true, outcome: "usage_error", exitCode: 2 });
  });

  it("normalizes and redacts an unexpected top-level command failure", async () => {
    const previousSuppressAudit = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    const output: string[] = [];
    const log = spyOn(console, "log").mockImplementation((value: unknown) => output.push(String(value)));

    let failure: unknown;
    try {
      await runWithCliAudit({ group: "demo", name: "boom", input: { json: true } }, () => {
        throw new Error("provider returned 401; token=PRIVATE_PROVIDER_DETAIL_8K2R");
      });
    } catch (error) {
      failure = error;
    } finally {
      log.mockRestore();
      if (previousSuppressAudit === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousSuppressAudit;
    }

    expect(failure).toBeInstanceOf(ContractError);
    expect(failure).toMatchObject({ op: "demo boom", code: "UNHANDLED_ERROR", exitCode: 1 });
    expect(wasContractErrorAudited(failure as ContractError)).toBe(true);
    expect(output).toHaveLength(1);
    expect(output[0]).not.toContain("PRIVATE_PROVIDER_DETAIL_8K2R");
    expect(JSON.parse(output[0] ?? "{}")).toMatchObject({
      success: false,
      op: "demo boom",
      error: {
        code: "UNHANDLED_ERROR",
        message: "demo boom failed: provider returned 401; token=[redacted:token]",
        retryable: false,
        cause: "provider returned 401; token=[redacted:token]",
        context: { operation: "demo boom" },
      },
    });
    expect(output[0]).not.toContain("requestId");
  });

  it("maps sqlite capacity failures to SQLITE_CAPACITY instead of UNHANDLED_ERROR", async () => {
    const previousSuppressAudit = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    process.env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    const output: string[] = [];
    const log = spyOn(console, "log").mockImplementation((value: unknown) => output.push(String(value)));

    let failure: unknown;
    try {
      await runWithCliAudit({ group: "sessions", name: "send", input: { json: true } }, () => {
        throw new Error("SQLiteError: out of memory");
      });
    } catch (error) {
      failure = error;
    } finally {
      log.mockRestore();
      if (previousSuppressAudit === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previousSuppressAudit;
    }

    expect(failure).toBeInstanceOf(ContractError);
    expect(failure).toMatchObject({ op: "sessions send", code: "SQLITE_CAPACITY", exitCode: 1 });
    expect(JSON.parse(output[0] ?? "{}")).toMatchObject({
      success: false,
      op: "sessions send",
      error: {
        code: "SQLITE_CAPACITY",
        message:
          "Local database ran out of process memory (or disk space). A large SQLite file can OOM even when the disk is not full. Reduce concurrent sessions, then retry. Vacuum is an operator maintenance step.",
      },
    });
    expect(output[0]).not.toContain("ravi.db");
  });
});

describe("CLI audit redaction", () => {
  it("redacts secret keys, secret references, content and token-shaped strings recursively", () => {
    const sanitized = sanitizeCliAuditValue({
      apiKey: "sk-this-value-must-never-appear",
      password: "hunter2",
      secret_ref: "credential://production/key",
      contextKey: "rctx_top_secret_context",
      message: "full private message",
      nested: {
        authorization: "Bearer abc.def.ghi",
        safeId: "task_123",
        note: "prefix rctx_nested_secret suffix",
      },
    });

    expect(sanitized).toEqual({
      apiKey: "[REDACTED]",
      password: "[REDACTED]",
      secret_ref: "[REDACTED]",
      contextKey: "[REDACTED]",
      message: "[REDACTED:content length=20]",
      nested: {
        authorization: "[REDACTED]",
        safeId: "task_123",
        note: "prefix [REDACTED:rctx] suffix",
      },
    });
  });

  it("never stores full tool output content", () => {
    expect(sanitizeCliAuditValue("private provider response", "output")).toBe("[REDACTED:content length=25]");
  });

  it("keeps existing redaction markers stable across transport boundaries", () => {
    expect(sanitizeCliAuditValue("[REDACTED]", "content")).toBe("[REDACTED]");
    expect(sanitizeCliAuditValue("[REDACTED:path]", "filePath")).toBe("[REDACTED:path]");
  });

  it("does not trust user-controlled strings that only resemble redaction markers", () => {
    const fakeContentMarker = "[REDACTED:PRIVATE_MESSAGE_8K2R]";
    expect(sanitizeCliAuditValue("[REDACTED:SENTINEL_SECRET_7M4Q]", "password")).toBe("[REDACTED]");
    expect(sanitizeCliAuditValue(fakeContentMarker, "content")).toBe(
      `[REDACTED:content length=${fakeContentMarker.length}]`,
    );
    expect(sanitizeCliAuditValue("[REDACTED:C:/private/file.txt]", "filePath")).toBe("[REDACTED:path]");
  });

  it("uses sibling setting keys to redact dynamic values and local paths", () => {
    const input = {
      key: "custom.password",
      value: "SENTINEL_SECRET_7M4Q",
      filePath: "C:/sentinel/private/file-9P3X.txt",
      count: 2,
    };

    expect(sanitizeCliAuditValue(input)).toEqual({
      key: "custom.password",
      value: "[REDACTED]",
      filePath: "[REDACTED:path]",
      count: 2,
    });
    expect(input.value).toBe("SENTINEL_SECRET_7M4Q");
    expect(input.filePath).toBe("C:/sentinel/private/file-9P3X.txt");
  });

  it("never includes a custom setting secret in the emitted audit payload", () => {
    const payload = buildCliAuditPayload({
      group: "settings",
      name: "set",
      input: { key: "custom.password", value: "SENTINEL_SECRET_7M4Q", json: true },
      outcome: "succeeded",
      status: "completed",
    });

    expect(payload).toMatchObject({
      tool: "settings_set",
      input: { key: "custom.password", value: "[REDACTED]", json: true },
      outcome: "succeeded",
      isError: false,
    });
    expect(JSON.stringify(payload)).not.toContain("SENTINEL_SECRET_7M4Q");
  });

  it("redacts user-authored task, failure and search text from audit inputs", () => {
    const sanitized = sanitizeCliAuditValue({
      title: "PRIVATE_TITLE_8K2R",
      instructions: "PRIVATE_INSTRUCTIONS_8K2R",
      reason: "PRIVATE_REASON_8K2R",
      query: "PRIVATE_QUERY_8K2R",
      taskId: "task_123",
    });

    expect(sanitized).toEqual({
      title: "[REDACTED:content length=18]",
      instructions: "[REDACTED:content length=25]",
      reason: "[REDACTED:content length=19]",
      query: "[REDACTED:content length=18]",
      taskId: "task_123",
    });
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain("PRIVATE_TITLE_8K2R");
    expect(serialized).not.toContain("PRIVATE_INSTRUCTIONS_8K2R");
    expect(serialized).not.toContain("PRIVATE_REASON_8K2R");
    expect(serialized).not.toContain("PRIVATE_QUERY_8K2R");
  });

  it("does not open process.stdin when building audit provenance", () => {
    const payload = withForbiddenStdinAccess(() => buildCliAuditPayload({ group: "tasks", name: "list" }));
    const invocation = payload.cliInvocation as { terminal?: { stdinIsTTY?: boolean } };

    expect(typeof invocation.terminal?.stdinIsTTY).toBe("boolean");
    expect(JSON.stringify(payload)).not.toContain("process.stdin must not be opened");
  });

  it("does not include process paths in CLI audit provenance", () => {
    const payload = buildCliAuditPayload({ group: "tasks", name: "list" });
    const serialized = JSON.stringify(payload);

    expect(payload).toMatchObject({
      cliInvocation: {
        process: {
          cwd: "[REDACTED:path]",
          execPath: "[REDACTED:path]",
        },
      },
    });
    expect(serialized).not.toContain(process.cwd());
    expect(serialized).not.toContain(process.execPath);
  });

  it("removes secret values from serialized audit metadata", () => {
    const payload = buildCliAuditPayload({
      group: "artifacts",
      name: "create",
      input: { metadata: '{"token":"SENTINEL_METADATA_8K2R"}' },
      outcome: "succeeded",
    });

    expect(payload).toMatchObject({
      input: { metadata: '{"token":"[REDACTED]"}' },
    });
    expect(JSON.stringify(payload)).not.toContain("SENTINEL_METADATA_8K2R");
  });

  it("does not persist private URL components in audit argv", () => {
    const originalArgv = [...process.argv];
    try {
      process.argv.splice(
        0,
        process.argv.length,
        originalArgv[0] ?? "bun",
        originalArgv[1] ?? "ravi",
        "projects",
        "create",
        "--url",
        "https://user:SENTINEL_ARGV_5P9X@example.test/private?token=value",
      );

      const payload = buildCliAuditPayload({ group: "projects", name: "create" });
      const serialized = JSON.stringify(payload);
      expect(payload).toMatchObject({
        cliInvocation: { process: { argv: [`[REDACTED:argv count=${process.argv.length}]`] } },
      });
      expect(serialized).not.toContain("SENTINEL_ARGV_5P9X");
      expect(serialized).not.toContain("user:");
      expect(serialized).not.toContain("/private");
      expect(serialized).not.toContain("token=value");
    } finally {
      process.argv.splice(0, process.argv.length, ...originalArgv);
    }
  });

  it("never persists raw CLI values in audit argv", () => {
    const originalArgv = [...process.argv];
    const cases = [
      {
        group: "tasks",
        name: "create",
        argv: ["tasks", "create", "PRIVATE_TITLE_7H4M", "--instructions", "SENTINEL_PRIVATE_INSTRUCTIONS_7H4M"],
      },
      {
        group: "artifacts",
        name: "create",
        argv: ["artifacts", "create", "--uri=https://user:SENTINEL_URI_7H4M@example.test/private?token=secret"],
      },
      {
        group: "whatsapp_group",
        name: "join",
        argv: ["whatsapp", "group", "join", "https://chat.whatsapp.com/SENTINEL_INVITE_7H4M"],
      },
    ] as const;

    try {
      for (const testCase of cases) {
        process.argv.splice(
          0,
          process.argv.length,
          originalArgv[0] ?? "bun",
          originalArgv[1] ?? "ravi",
          ...testCase.argv,
        );

        const payload = buildCliAuditPayload({ group: testCase.group, name: testCase.name });
        const serialized = JSON.stringify(payload);

        expect(payload).toMatchObject({
          cliInvocation: {
            command: { group: testCase.group, name: testCase.name },
            process: { argv: [`[REDACTED:argv count=${process.argv.length}]`] },
          },
        });
        expect(serialized).not.toContain("PRIVATE_TITLE_7H4M");
        expect(serialized).not.toContain("SENTINEL_PRIVATE_INSTRUCTIONS_7H4M");
        expect(serialized).not.toContain("SENTINEL_URI_7H4M");
        expect(serialized).not.toContain("SENTINEL_INVITE_7H4M");
      }
    } finally {
      process.argv.splice(0, process.argv.length, ...originalArgv);
    }
  });
});

describe("emitCliAuditEvent and the lazily opened NATS connection", () => {
  const command: CliAuditEventOptions = {
    group: "_root",
    name: "setup",
    tool: "root_setup",
    status: "completed",
    outcome: "succeeded",
  };

  /** Runs the emitter with `nats` spied and the suppression variable set (or unset) the way the test asks. */
  async function emitWith(suppress: string | undefined, options: CliAuditEventOptions) {
    const previous = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    if (suppress === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = suppress;
    const emit = spyOn(nats, "emit").mockResolvedValue(undefined);
    const close = spyOn(nats, "close").mockResolvedValue(undefined);
    try {
      await emitCliAuditEvent(options);
      return { emitted: emit.mock.calls.map((call) => call[0]), closed: close.mock.calls.length };
    } finally {
      emit.mockRestore();
      close.mockRestore();
      if (previous === undefined) delete process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
      else process.env.RAVI_SUPPRESS_AUDIT_EVENTS = previous;
    }
  }

  it("publishes the audit event and closes the lazy connection when audit is on", async () => {
    const { emitted, closed } = await emitWith(undefined, { ...command, closeLazyConnection: true });

    expect(emitted).toEqual(["ravi._cli.cli._root.setup"]);
    expect(closed).toBe(1);
  });

  it("still closes the lazy connection when audit events are suppressed, without publishing one", async () => {
    // A command that connected lazily (a `ravi.config.changed` notification, say) stays alive on its open socket
    // after it printed its result unless the wrapper closes the connection, with or without the audit event.
    const { emitted, closed } = await emitWith("1", { ...command, closeLazyConnection: true });

    expect(emitted).toEqual([]);
    expect(closed).toBe(1);
  });

  it("neither publishes nor closes when audit is suppressed and the command did not ask to close", async () => {
    const { emitted, closed } = await emitWith("1", command);

    expect(emitted).toEqual([]);
    expect(closed).toBe(0);
  });
});

describe("process cost in the CLI audit event", () => {
  const completed: CliAuditEventOptions = {
    group: "tasks",
    name: "list",
    input: { limit: "5" },
    status: "completed",
    outcome: "succeeded",
    durationMs: 12,
  };
  const cost = { startupMs: 412, cpuUserMs: 903, cpuSystemMs: 127 };
  const costKeys = ["cpuSystemMs", "cpuUserMs", "startupMs"];

  it("adds the three numbers it was given to a completed event, and no other field", () => {
    const without = buildCliAuditPayload(completed);
    const withCost = buildCliAuditPayload({ ...completed, processCost: cost });

    expect(withCost).toMatchObject(cost);
    expect(
      Object.keys(withCost)
        .filter((key) => !(key in without))
        .sort(),
    ).toEqual(costKeys);
    // `timestamp` and `cliInvocation` carry a clock and a random id, so they differ between any two payloads.
    for (const key of Object.keys(without).filter((key) => key !== "timestamp" && key !== "cliInvocation")) {
      expect(withCost[key]).toEqual(without[key]);
    }
    // Zero is a measurement too.
    const zeros = { startupMs: 0, cpuUserMs: 0, cpuSystemMs: 0 };
    expect(buildCliAuditPayload({ ...completed, processCost: zeros })).toMatchObject(zeros);
  });

  it("publishes no process cost when none was given, or when the event is not a completed one", () => {
    for (const payload of [
      buildCliAuditPayload(completed),
      buildCliAuditPayload({ ...completed, status: "started", processCost: cost }),
      buildCliAuditPayload({ ...completed, status: undefined, processCost: cost }),
    ]) {
      expect(Object.keys(payload).filter((key) => costKeys.includes(key))).toEqual([]);
    }
  });

  it("publishes none of the three numbers when one of them is not a non-negative whole number", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      for (const key of costKeys) {
        const payload = buildCliAuditPayload({ ...completed, processCost: { ...cost, [key]: bad } });
        expect(Object.keys(payload).filter((name) => costKeys.includes(name))).toEqual([]);
      }
    }
  });

  it("gives 1234, 76 and 8 ms for an uptime of 1.234 s, 76 000 µs of user and 8 000 µs of system CPU time", () => {
    // The clocks of the process are stubbed with known native values: `process.uptime()` is in seconds and
    // `process.cpuUsage()` in microseconds. A reader that kept a native unit, or took one counter for the other,
    // gives other numbers.
    const uptime = spyOn(process, "uptime").mockReturnValue(1.234);
    const cpuUsage = spyOn(process, "cpuUsage").mockReturnValue({ user: 76_000, system: 8_000 });
    try {
      expect(cliProcessUptimeMs()).toBe(1234);
      expect(readCliProcessCost(cliProcessUptimeMs())).toEqual({ startupMs: 1234, cpuUserMs: 76, cpuSystemMs: 8 });
    } finally {
      uptime.mockRestore();
      cpuUsage.mockRestore();
    }
  });

  it("reads the uptime and the CPU time of this process as non-negative whole numbers of milliseconds", () => {
    const before = cliProcessUptimeMs();
    const read = readCliProcessCost(before);
    const after = cliProcessUptimeMs();

    expect(Number.isSafeInteger(before) && before >= 0).toBe(true);
    expect(after).toBeGreaterThanOrEqual(before);
    expect(Object.keys(read).sort()).toEqual(costKeys);
    expect(read.startupMs).toBe(before);
    for (const value of [read.cpuUserMs, read.cpuSystemMs]) {
      expect(Number.isSafeInteger(value) && value >= 0).toBe(true);
    }
  });
});

describe("process cost a caller declares to the gateway", () => {
  const completed: CliAuditEventOptions = {
    group: "tasks",
    name: "list",
    input: { limit: "5" },
    status: "completed",
    outcome: "succeeded",
    durationMs: 12,
  };
  const cost = { startupMs: 412, cpuUserMs: 903, cpuSystemMs: 127 };
  const names = Object.values(CALLER_PROCESS_COST_HEADERS);

  it("writes a cost as three headers and reads the same three numbers back, from zero to the ceiling", () => {
    expect(callerProcessCostHeaders(cost)).toEqual({
      "x-ravi-cli-startup-ms": "412",
      "x-ravi-cli-cpu-user-ms": "903",
      "x-ravi-cli-cpu-system-ms": "127",
    });
    expect(CALLER_PROCESS_COST_MAX_MS).toBe(3_600_000);
    for (const value of [cost, { startupMs: 0, cpuUserMs: 0, cpuSystemMs: 0 }, { ...cost, cpuUserMs: 3_600_000 }]) {
      expect(parseCallerDeclaredProcessCost(new Headers(callerProcessCostHeaders(value)))).toEqual(value);
    }
  });

  it("reads no declaration when one of the three headers is missing, malformed, over the ceiling or sent twice", () => {
    const valid = callerProcessCostHeaders(cost);
    const forged = [
      "-1",
      "NaN",
      "Infinity",
      "3600001",
      "99999999999999999999999",
      "abc",
      "",
      "1.5",
      "1e3",
      "0x10",
      "+5",
      "007",
      "5 5",
      "5;rm",
    ];
    for (const name of names) {
      const missing = new Headers(valid);
      missing.delete(name);
      expect(parseCallerDeclaredProcessCost(missing)).toBeUndefined();

      const twice = new Headers(valid);
      twice.append(name, valid[name] as string);
      expect(twice.get(name)).toBe(`${valid[name]}, ${valid[name]}`);
      expect(parseCallerDeclaredProcessCost(twice)).toBeUndefined();

      for (const value of forged) {
        const headers = new Headers(valid);
        headers.set(name, value);
        expect(parseCallerDeclaredProcessCost(headers)).toBeUndefined();
      }
    }
    expect(parseCallerDeclaredProcessCost(new Headers())).toBeUndefined();
  });

  it("writes no header when there is no cost or one of its numbers is not one the gateway accepts", () => {
    expect(callerProcessCostHeaders(undefined)).toEqual({});
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, 3_600_001]) {
      for (const key of Object.keys(cost)) {
        expect(callerProcessCostHeaders({ ...cost, [key]: bad })).toEqual({});
      }
    }
  });

  it("puts a declared cost on a completed event under one name of its own, and changes no other field", () => {
    const without = buildCliAuditPayload(completed);
    // The object handed over has a fourth property. Only the three numbers may reach the event.
    const handed = { ...cost, cwd: "/a/path/of/the/caller" } as CliProcessCost;
    const declared = buildCliAuditPayload({ ...completed, callerDeclaredProcessCost: handed });

    expect(declared.callerDeclaredProcessCost).toEqual(cost);
    expect(Object.keys(declared).filter((key) => !(key in without))).toEqual(["callerDeclaredProcessCost"]);
    // `timestamp` and `cliInvocation` carry a clock and a random id, so they differ between any two payloads.
    for (const key of Object.keys(without).filter((key) => key !== "timestamp" && key !== "cliInvocation")) {
      expect(declared[key]).toEqual(without[key]);
    }
    expect(declared.durationMs).toBe(12);
  });

  it("puts no declared cost on an event that is not a completed one, or when a number is out of bounds", () => {
    const payloads = [
      buildCliAuditPayload({ ...completed, status: "started", callerDeclaredProcessCost: cost }),
      buildCliAuditPayload({ ...completed, status: undefined, callerDeclaredProcessCost: cost }),
    ];
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, 3_600_001]) {
      for (const key of Object.keys(cost)) {
        payloads.push(buildCliAuditPayload({ ...completed, callerDeclaredProcessCost: { ...cost, [key]: bad } }));
      }
    }
    for (const payload of payloads) {
      expect("callerDeclaredProcessCost" in payload).toBe(false);
    }
  });
});
