import { SchemaLockBusyError } from "../db/schema-lock.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { describe, expect, it } from "bun:test";
import { Command } from "commander";
import {
  argsForUsageContract,
  ContractError,
  GENERIC_COMMAND_FAILED_MESSAGE,
  expectedErrorToContractError,
  mapExecutionErrorToContractError,
  publicContractMessage,
  sanitizePublicContractMessage,
  unhandledFailureMessage,
} from "./agent-contract.js";
import { CliExpectedError } from "./expected-error.js";

describe("ContractError mandatory diagnostic", () => {
  it("rejects a literal message without diagnostic at compile time and runtime", () => {
    expect(() => {
      // @ts-expect-error A user-facing failure must supply cause and context.
      return new ContractError("media send", "MEDIA_SEND_FAILED", "Media delivery failed.", 1);
    }).toThrow("A user failure requires an explicit cause and diagnostic context.");
  });

  it("requires both cause and context at compile time and runtime", () => {
    expect(() => {
      // @ts-expect-error A cause without diagnostic context is incomplete.
      return new ContractError("media send", "MEDIA_SEND_FAILED", "Media delivery failed.", 1, {
        cause: "provider refused media",
      });
    }).toThrow("A user failure requires an explicit cause and diagnostic context.");
    expect(() => {
      // @ts-expect-error Diagnostic context cannot replace the original cause.
      return new ContractError("media send", "MEDIA_SEND_FAILED", "Media delivery failed.", 1, {
        context: { operation: "media send" },
      });
    }).toThrow("A user failure requires an explicit cause and diagnostic context.");
  });

  it("retains the exact cause and typed context supplied to the constructor", () => {
    const original = Object.assign(
      new Error("Cannot read audio", {
        cause: new Error("EACCES: permission denied, open /tmp/audio.wav"),
      }),
      { code: "EACCES", syscall: "open", path: "/tmp/audio.wav", status: 403 },
    );
    const diagnostic = errorDiagnostic(original, { operation: "transcribe file", provider: "fixture" });
    const failure = new ContractError(
      "transcribe file",
      "TRANSCRIPTION_FAILED",
      "Audio transcription failed.",
      1,
      diagnostic,
    );
    expect(failure.envelope().error).toEqual({
      code: "TRANSCRIPTION_FAILED",
      message: "Audio transcription failed.",
      retryable: false,
      cause: "Cannot read audio\nCaused by: EACCES: permission denied, open /tmp/audio.wav",
      context: {
        operation: "transcribe file",
        provider: "fixture",
        code: "EACCES",
        syscall: "open",
        file: "/tmp/audio.wav",
        status: 403,
      },
    });
    expect(failure.details.cause).toBe(diagnostic.cause);
    expect(failure.details.context).toEqual(diagnostic.context);
  });
});

describe("audited operational error controls", () => {
  const envelope = (details: Record<string, unknown>) =>
    new ContractError("demo", "COMMAND_FAILED", "Operation failed.", 1, {
      ...errorDiagnostic(new Error("Operation failed.")),
      ...details,
    }).envelope().error;

  it("preserves only the declared permission inspection commands and a typed truncation marker", () => {
    const controls = envelope({
      inspectCommands: [
        "ravi skills show permissions",
        "ravi skills show permissions",
        "ravi tags list --kind system --source permissions --json",
        "ravi permissions allow full-access --apply",
        "ravi skills show permissions; echo unsafe",
        { command: "ravi skills show permissions" },
      ],
      acceptedValuesTruncated: true,
    });
    expect(controls.inspectCommands).toEqual([
      "ravi skills show permissions",
      "ravi tags list --kind system --source permissions --json",
    ]);
    expect(controls.acceptedValuesTruncated).toBe(true);
    expect(
      envelope({ inspectCommands: "ravi skills show permissions", acceptedValuesTruncated: "true" }).inspectCommands,
    ).toBeUndefined();
    expect(envelope({ acceptedValuesTruncated: "true" }).acceptedValuesTruncated).toBeUndefined();
    expect(JSON.stringify(controls)).not.toContain("full-access --apply");
  });

  it("names the refused routine only when it is a cron job or a trigger", () => {
    expect(envelope({ routine: "cron" }).routine).toBe("cron");
    expect(envelope({ routine: "trigger" }).routine).toBe("trigger");
    expect(envelope({ routine: "shell" }).routine).toBeUndefined();
    expect(envelope({ routine: { kind: "trigger" } }).routine).toBeUndefined();
  });

  it("retains typed recovery and publication metadata without forwarding nested payloads", () => {
    const result = envelope({
      runId: "run_123",
      proposalStatus: "proposed",
      routine: "cron",
      expectedSha: "a".repeat(40),
      actualSha: "b".repeat(40),
      objectType: "tree",
      reason: "admin_context_exists",
      liveBytes: 256,
      storedBytes: 0,
      allowedKeys: ["OPENAI_API_KEY", "RAVI_LOG_LEVEL"],
      path: "/PRIVATE_OPENAPI_PATH/openapi.json",
      dir: "/PRIVATE_SDK_DIR",
      candidates: [
        {
          installationId: "install_1",
          name: "Desk",
          online: true,
          reportedAt: "2026-11-04T14:00:00Z",
          body: "PRIVATE_BODY",
        },
        { installationId: "install_2", name: null, online: false, reportedAt: null },
      ],
      arbitrary: "PRIVATE_ARBITRARY",
    });
    expect(result).toMatchObject({
      runId: "run_123",
      proposalStatus: "proposed",
      routine: "cron",
      reason: "admin_context_exists",
      expectedSha: "a".repeat(40),
      actualSha: "b".repeat(40),
      objectType: "tree",
      liveBytes: 256,
      storedBytes: 0,
      allowedKeys: ["OPENAI_API_KEY", "RAVI_LOG_LEVEL"],
      path: "[REDACTED:path]",
      dir: "[REDACTED:path]",
      candidates: [
        { installationId: "install_1", name: "Desk", online: true, reportedAt: "2026-11-04T14:00:00Z" },
        { installationId: "install_2", name: null, online: false, reportedAt: null },
      ],
    });
    expect(result.candidates).toEqual([
      { installationId: "install_1", name: "Desk", online: true, reportedAt: "2026-11-04T14:00:00Z" },
      { installationId: "install_2", name: null, online: false, reportedAt: null },
    ]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
  });

  it("redacts text and private SDK paths while keeping actionable watch patterns", () => {
    const path = "/private/PRIVATE_DRIFT_PATH/types.ts";
    const result = envelope({
      candidates: [{ installationId: "install_1", name: "Desk?key=PRIVATE_NAME", online: true, reportedAt: null }],
      drift: [
        { file: "types.ts", reason: `missing on disk (${path}); token=PRIVATE_REASON`, path, body: "PRIVATE_BODY" },
      ],
      installUrl: "https://user:PRIVATE_PASSWORD@console.example/install?token=PRIVATE_QUERY#PRIVATE_FRAGMENT",
      connectUrl: "https://console.example/connect/PRIVATE_PATH?key=PRIVATE_KEY",
      missingPermissions: ["pull_requests:read", "repo?token=PRIVATE_PERMISSION"],
      missingCapabilities: ["use:tool:*", "PRIVATE_CAPABILITY?key=secret"],
      unsupportedEventTypes: ["watch.github.*", "https://PRIVATE_EVENT.invalid"],
    });
    expect(result.candidates).toEqual([
      { installationId: "install_1", name: "Desk?[redacted:url-query]", online: true, reportedAt: null },
    ]);
    expect(result.drift).toEqual([
      { file: "types.ts", reason: expect.stringContaining("missing on disk"), path: "[REDACTED:path]" },
    ]);
    expect(result.installUrl).toBe("https://console.example");
    expect(result.connectUrl).toBe("https://console.example");
    expect(result.missingPermissions).toEqual(["pull_requests:read"]);
    expect(result.missingCapabilities).toEqual(["use:tool:*"]);
    expect(result.unsupportedEventTypes).toEqual(["watch.github.*"]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
    expect(JSON.stringify(result)).not.toContain(path);
    expect(envelope({ drift: false }).drift).toBe(false);
    expect(envelope({ drift: true }).drift).toBe(true);
  });

  it("bounds operational arrays to 32 entries and display text independently", () => {
    const result = envelope({
      candidates: Array.from({ length: 40 }, (_, i) => ({
        installationId: `install_${i}`,
        name: "Desk ".repeat(100),
        online: true,
        reportedAt: null,
      })),
      drift: Array.from({ length: 40 }, (_, i) => ({
        file: `file${i}_${"name".repeat(50)}`,
        reason: "missing on disk ".repeat(100),
      })),
      allowedKeys: Array.from({ length: 40 }, (_, i) => `ENV_KEY_${i}`),
      missingPermissions: Array.from({ length: 40 }, (_, i) => `permission.${i}`),
      missingCapabilities: Array.from({ length: 40 }, (_, i) => `use:tool:${i}`),
      unsupportedEventTypes: Array.from({ length: 40 }, (_, i) => `event.${i}`),
    });
    for (const key of [
      "candidates",
      "drift",
      "allowedKeys",
      "missingPermissions",
      "missingCapabilities",
      "unsupportedEventTypes",
    ])
      expect(result[key]).toHaveLength(32);
    const candidate = (result.candidates as Array<{ name: string }>)[0]!;
    const drift = (result.drift as Array<{ file: string; reason: string }>)[0]!;
    expect(candidate.name.length).toBeLessThanOrEqual(160);
    expect(drift.file.length).toBeLessThanOrEqual(160);
    expect(drift.reason.length).toBeLessThanOrEqual(400);
    expect(JSON.stringify(result)).not.toContain("install_32");
  });

  it("rejects malformed types, unknown enum values and credential-bearing identifiers", () => {
    const result = envelope({
      runId: "run?token=PRIVATE_RUN",
      proposalStatus: "pending",
      routine: "webhook",
      reason: "PRIVATE_REASON",
      expectedSha: "a".repeat(41),
      actualSha: "g".repeat(40),
      objectType: "tag",
      liveBytes: -1,
      storedBytes: Infinity,
      path: {},
      dir: 1,
      installUrl: "javascript:PRIVATE_URL",
      connectUrl: `https://example.test/${"a".repeat(2048)}`,
      candidates: [
        { installationId: "install_1", name: "Desk", online: true, reportedAt: "PRIVATE_TIMESTAMP" },
        { installationId: "install_2", name: "Desk", online: "true", reportedAt: null },
        { installationId: "install?key=PRIVATE_ID", name: null, online: true, reportedAt: null },
      ],
      drift: [
        { file: {}, reason: "PRIVATE_REASON" },
        { file: "types.ts", reason: 12 },
      ],
      allowedKeys: ["lowercase", "KEY=PRIVATE_VALUE", "K".repeat(97), 12],
      missingPermissions: ["Authorization: Bearer PRIVATE_TOKEN", {}],
    });
    for (const key of [
      "runId",
      "proposalStatus",
      "routine",
      "reason",
      "expectedSha",
      "actualSha",
      "objectType",
      "liveBytes",
      "storedBytes",
      "path",
      "dir",
      "installUrl",
      "connectUrl",
    ])
      expect(result).not.toHaveProperty(key);
    for (const key of ["candidates", "drift", "allowedKeys", "missingPermissions"]) expect(result[key]).toEqual([]);
    expect(envelope({ runId: "r".repeat(81) })).not.toHaveProperty("runId");
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
  });

  it("does not evaluate arbitrary nested getters and tolerates a throwing allowed getter", () => {
    let unknownReads = 0;
    const result = envelope({
      candidates: [
        {
          installationId: "install_1",
          name: null,
          online: true,
          reportedAt: null,
          get body() {
            unknownReads++;
            throw new Error("PRIVATE_BODY");
          },
        },
      ],
      drift: [
        {
          file: "types.ts",
          reason: "byte mismatch",
          get path() {
            throw new Error("PRIVATE_PATH");
          },
          get body() {
            unknownReads++;
            throw new Error("PRIVATE_BODY");
          },
        },
      ],
    });
    expect(result.candidates).toHaveLength(1);
    expect(result.drift).toEqual([{ file: "types.ts", reason: "byte mismatch" }]);
    expect(unknownReads).toBe(0);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
  });

  it("ignores a throwing contrast pair getter while preserving the cause and other checks", () => {
    const pair = ["text.muted", "surface.page"];
    Object.defineProperty(pair, "0", {
      get() {
        throw new Error("PRIVATE_PAIR_GETTER");
      },
    });
    const result = envelope({
      contrast: {
        ok: false,
        failed: [
          { pair, ratio: 3.1, min: 4.5 },
          { pair: ["text.primary", "surface.page"], ratio: 3.2, min: 4.5 },
        ],
      },
    });
    expect(result.cause).toBe("Operation failed.");
    expect(result.contrast).toEqual({
      ok: false,
      failed: [{ pair: ["text.primary", "surface.page"], ratio: 3.2, min: 4.5 }],
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
  });
});

describe("publicContractMessage", () => {
  it("preserves a sanitized COMMAND_FAILED cause instead of replacing it", () => {
    const cause = "CLI/runtime mismatch detected. Pass --allow-runtime-mismatch if you really mean it.";
    expect(publicContractMessage("COMMAND_FAILED", cause)).toBe(cause);
    expect(
      new ContractError("instances routes add", "COMMAND_FAILED", cause, 1, {
        ...errorDiagnostic(cause, { operation: "instances routes add" }),
        ...{},
      }).envelope().error.message,
    ).toBe(cause);
  });

  it("uses the generic headline only when the cause is empty", () => {
    expect(publicContractMessage("COMMAND_FAILED", "")).toBe(GENERIC_COMMAND_FAILED_MESSAGE);
    expect(publicContractMessage("COMMAND_FAILED", "   \n")).toBe(GENERIC_COMMAND_FAILED_MESSAGE);
    expect(sanitizePublicContractMessage("")).toBeUndefined();
    expect(sanitizePublicContractMessage("   ")).toBeUndefined();
  });

  it("redacts only credential values and preserves non-secret diagnostics", () => {
    expect(publicContractMessage("COMMAND_FAILED", "HTTP 429: quota exhausted; api_key=opaque")).toBe(
      "HTTP 429: quota exhausted; api_key=[redacted:api_key]",
    );
    expect(publicContractMessage("COMMAND_FAILED", "leak sk-ant-abcdefghijklmnopqrstuv")).toBe(
      "leak [redacted:credential]",
    );
    expect(publicContractMessage("COMMAND_FAILED", "Cannot read file /tmp/config.json")).toBe(
      "Cannot read file /tmp/config.json",
    );
    expect(sanitizePublicContractMessage("PRIVATE_EXPECTED_MESSAGE_7M4Q")).toBe("PRIVATE_EXPECTED_MESSAGE_7M4Q");
  });

  it("does not rewrite non-COMMAND_FAILED codes", () => {
    expect(publicContractMessage("USAGE_ERROR", "Provide text or --text-file.")).toBe("Provide text or --text-file.");
    expect(publicContractMessage("SESSION_NOT_FOUND", "Session not found: main")).toBe("Session not found: main");
  });
});

describe("expectedErrorToContractError", () => {
  it("carries allowlisted structured details to the envelope and drops the rest", () => {
    const contract = expectedErrorToContractError(
      "cron add",
      new CliExpectedError(
        "cron add is not available in a relayed turn.",
        "PERMISSION_DENIED",
        1,
        "Ask the operator.",
        {
          automationHold: "held-relay",
          internalNote: "never leaves the process",
          cause: "a detail cannot replace the diagnostic",
          suggestedAction: "nor the advice",
        },
      ),
    );
    const envelope = contract?.envelope().error;
    expect(envelope).toMatchObject({ code: "PERMISSION_DENIED", automationHold: "held-relay" });
    expect(envelope?.suggestedAction).toBe("Ask the operator.");
    expect(envelope?.cause).toBe("cron add is not available in a relayed turn.");
    expect(JSON.stringify(envelope)).not.toContain("never leaves the process");
  });

  it("preserves the default COMMAND_FAILED code and the expected message", () => {
    const error = new CliExpectedError("--text-file must not contain '..' path segments.");
    expect(error.code).toBe("COMMAND_FAILED");

    const contract = expectedErrorToContractError("audio generate", error);
    expect(contract).toMatchObject({
      op: "audio generate",
      code: "COMMAND_FAILED",
      message: "--text-file must not contain '..' path segments.",
      exitCode: 1,
    });
    expect(contract?.envelope().error).toMatchObject({
      code: "COMMAND_FAILED",
      message: "--text-file must not contain '..' path segments.",
      suggestedAction: "Inspect the command input and retry 'audio generate'",
    });
  });

  it("preserves an explicit code without renaming it to COMMAND_FAILED", () => {
    const contract = expectedErrorToContractError(
      "cloud fixture custom",
      new CliExpectedError("Watch provider request failed.", "WATCH_PROVIDER_FAILED", 1),
    );
    expect(contract).toMatchObject({
      code: "WATCH_PROVIDER_FAILED",
      message: "Watch provider request failed.",
      exitCode: 1,
    });
    expect(contract?.envelope().error.message).toBe("Watch provider request failed.");
  });

  it("preserves a throw-site suggestedAction such as --allow-runtime-mismatch", () => {
    const suggestedAction = "Re-run with the repo CLI/runtime or pass --allow-runtime-mismatch if you really mean it.";
    const contract = expectedErrorToContractError(
      "instances routes add",
      new CliExpectedError(
        `CLI/runtime mismatch detected.\nTarget instance: main\n${suggestedAction}`,
        "COMMAND_FAILED",
        1,
        suggestedAction,
      ),
    );

    expect(contract?.code).toBe("COMMAND_FAILED");
    expect(contract?.envelope().error.message).toContain("CLI/runtime mismatch detected.");
    expect(contract?.envelope().error.message).toContain("--allow-runtime-mismatch");
    expect(contract?.envelope().error.suggestedAction).toBe(suggestedAction);
  });

  it("uses generic copy only when empty and retains sanitized guidance", () => {
    const empty = expectedErrorToContractError("sessions runtime list", new CliExpectedError(""));
    const unsafe = expectedErrorToContractError(
      "sessions runtime list",
      new CliExpectedError(
        "HTTP 401: invalid API key; api_key=opaque",
        "COMMAND_FAILED",
        1,
        "Replace the api_key=opaque",
      ),
    );

    expect(empty?.envelope().error).toMatchObject({
      code: "COMMAND_FAILED",
      message: GENERIC_COMMAND_FAILED_MESSAGE,
      suggestedAction: "Inspect the command input and retry 'sessions runtime list'",
    });
    expect(unsafe?.envelope().error).toMatchObject({
      code: "COMMAND_FAILED",
      message: "HTTP 401: invalid API key; api_key=[redacted:api_key]",
      suggestedAction: "Replace the api_key=[redacted:api_key]",
    });
    expect(JSON.stringify(unsafe?.envelope())).not.toContain("opaque");
  });
});

describe("state schema held by another process", () => {
  it("reports STATE_SCHEMA_BUSY with the stop-the-daemon advice, not as an internal failure", () => {
    for (const error of [new SchemaLockBusyError(), new Error("lookup failed", { cause: new SchemaLockBusyError() })]) {
      const contract = mapExecutionErrorToContractError("daemon init-admin-key", error);
      const envelope = contract.envelope();
      expect(envelope).toMatchObject({
        success: false,
        op: "daemon init-admin-key",
        error: { code: "STATE_SCHEMA_BUSY", retryable: true },
      });
      expect(envelope.error.message).not.toContain("failed internally");
      expect(String(envelope.error.suggestedAction)).toContain("ravi daemon stop");
    }
  });
});

describe("state that is not prepared for this release", () => {
  const notReady = Object.assign(
    new Error(
      'STATE_SCHEMA_NOT_READY: router is not prepared for this release. The installed daemon prepares state when it starts: run `ravi daemon restart -m "prepare state"`, then retry. The CLI never migrates state.',
    ),
    { code: "STATE_SCHEMA_NOT_READY" },
  );

  it("is reported under its own code with the command that fixes it, not as an internal failure", () => {
    for (const error of [notReady, new Error("credential lookup failed", { cause: notReady })]) {
      const contract = mapExecutionErrorToContractError("agents list", error);
      expect(contract.exitCode).toBe(1);
      const envelope = contract.envelope();
      expect(envelope).toMatchObject({
        success: false,
        op: "agents list",
        error: { code: "STATE_SCHEMA_NOT_READY", retryable: true },
      });
      expect(envelope.error.message).toContain("router is not prepared for this release");
      expect(String(envelope.error.suggestedAction)).toContain('ravi daemon restart -m "prepare state"');
      expect(envelope.error.message).not.toContain("failed internally");
    }
  });

  it("leaves every other failure as it was", () => {
    expect(mapExecutionErrorToContractError("agents list", new Error("boom")).code).toBe("UNHANDLED_ERROR");
    expect(
      mapExecutionErrorToContractError(
        "agents list",
        Object.assign(new Error("refused"), { code: "REAL_STATE_ACCESS_REFUSED" }),
      ).code,
    ).toBe("UNHANDLED_ERROR");
  });
});

describe("CliExpectedError default code", () => {
  it("defaults to COMMAND_FAILED and still surfaces a safe fail() message", () => {
    const error = new CliExpectedError("Agent not found: ghost. Pass --create-agent to create it.");
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.suggestedAction).toBeUndefined();

    const contract = mapExecutionErrorToContractError("whatsapp group create", error);
    expect(contract.code).toBe("COMMAND_FAILED");
    expect(contract.envelope().error.message).toBe("Agent not found: ghost. Pass --create-agent to create it.");
  });
});

describe("public expected-error credentials", () => {
  it.each(["password=opaque", "access_token=opaque", "apiKey=opaque", "rctx_fixture_secret"])(
    "does not relay a secret embedded in public error copy: %s",
    (secret) => {
      const result = sanitizePublicContractMessage(`Lookup failed: ${secret}`);
      expect(result).toContain("Lookup failed:");
      expect(result).toContain("[redacted:");
      expect(result).not.toContain(secret);
    },
  );
});

describe("diagnostic identifier egress", () => {
  it("bounds contrast failures to 32 pairs and projects only their redacted typed fields", () => {
    const failed = Array.from({ length: 40 }, (_, index) => ({
      pair: [`text.color${index}`, "surface.page"],
      ratio: 3.1,
      min: 4.5,
      body: "PRIVATE_CHECK_BODY",
    }));
    failed[0]!.pair[0] = "text.color?key=PRIVATE_PAIR_SECRET";
    const error = new ContractError("themes publish", "THEME_INVALID", "Theme has errors.", 2, {
      ...errorDiagnostic(new Error("Theme has errors.")),
      contrast: { ok: false, failed, body: "PRIVATE_CONTRAST_BODY" },
      arbitrary: "PRIVATE_ARBITRARY",
    });
    const contrast = error.envelope().error.contrast as {
      ok: boolean;
      failed: Array<{ pair: [string, string]; ratio: number; min: number }>;
    };
    expect(contrast.ok).toBe(false);
    expect(contrast.failed).toHaveLength(32);
    expect(contrast.failed[0]).toEqual({
      pair: ["text.color?[redacted:url-query]", "surface.page"],
      ratio: 3.1,
      min: 4.5,
    });
    expect(contrast.failed[31]).toEqual({ pair: ["text.color31", "surface.page"], ratio: 3.1, min: 4.5 });
    expect(JSON.stringify(error.envelope())).not.toContain("PRIVATE_");
    expect(JSON.stringify(error.envelope())).not.toContain("text.color32");
  });

  it("rejects malformed contrast fields without coercing them", () => {
    const error = new ContractError("themes publish", "THEME_INVALID", "Theme has errors.", 2, {
      ...errorDiagnostic(new Error("Theme has errors.")),
      contrast: {
        ok: false,
        failed: [
          { pair: ["a", "b", "PRIVATE_THIRD"], ratio: 3, min: 4.5 },
          { pair: ["a", {}], ratio: 3, min: 4.5 },
          { pair: ["a", "b"], ratio: Infinity, min: 4.5 },
          { pair: ["a", "b"], ratio: 3, min: -1 },
          { pair: ["a", "b"], ratio: "3", min: 4.5 },
        ],
      },
    });
    expect(error.envelope().error.contrast).toEqual({ ok: false, failed: [] });
    expect(JSON.stringify(error.envelope())).not.toContain("PRIVATE_");
  });

  it("preserves typed resolution controls while excluding provider row contents and arbitrary nested fields", () => {
    const error = new ContractError("bases rows update", "VERSION_CONFLICT", "Row changed.", 1, {
      ...errorDiagnostic(new Error("Row changed.")),
      consoleError: "version_conflict",
      current: { rowId: "row_1", version: 4, values: { email: "PRIVATE_ROW_VALUE" }, body: "PRIVATE_ROW_BODY" },
      schemaVersion: 2,
      inputsHash: "fedcba9876543210",
      retryAfterMs: 1000,
      missingScopes: ["console.bases.read", "scope?token=PRIVATE_SCOPE"],
      organization: { name: "Acme", body: "PRIVATE_ORG_BODY" },
      currentChat: "chat_1",
      importProgress: { failedBatch: 0, batches: 2, rowsCreated: 0, firstFailedLine: null, body: "PRIVATE_IMPORT" },
    });
    expect(error.envelope().error).toMatchObject({
      consoleError: "version_conflict",
      current: { rowId: "row_1", version: 4 },
      schemaVersion: 2,
      inputsHash: "fedcba9876543210",
      retryAfterMs: 1000,
      missingScopes: ["console.bases.read"],
      organization: { name: "Acme" },
      currentChat: "chat_1",
      importProgress: { failedBatch: 0, batches: 2, rowsCreated: 0, firstFailedLine: null },
    });
    expect(JSON.stringify(error.envelope())).not.toContain("PRIVATE_");
  });

  it("keeps the runtime update recovery state in the envelope and nothing else under it", () => {
    const before = {
      runtimeProviderOverride: null,
      modelOverride: "deepseek/deepseek-flash",
      effortOverride: "high",
      thinkingLevel: null,
    };
    const stored = {
      runtimeProviderOverride: "claude",
      modelOverride: "sonnet",
      effortOverride: "low",
      thinkingLevel: null,
    };
    const error = new ContractError("sessions update", "RUNTIME_PROBE_FAILED", "Probe failed.", 1, {
      ...errorDiagnostic(new Error("Probe failed.")),
      runtimeUpdate: {
        rolledBack: false,
        superseded: false,
        storedStateKnown: true,
        rollbackError: "SQLITE_IOERR: disk I/O error https://example.test?key=PRIVATE_RESTORE",
        before: { ...before, body: "PRIVATE_BEFORE_BODY" },
        stored,
        sessionKey: "agent:main:PRIVATE_SESSION_KEY",
        probe: { error: "PRIVATE_PROBE_PAYLOAD" },
      },
    });

    const runtimeUpdate = error.envelope().error.runtimeUpdate as Record<string, unknown>;
    expect(runtimeUpdate).toEqual({
      rolledBack: false,
      superseded: false,
      storedStateKnown: true,
      before,
      stored,
      rollbackError: expect.stringContaining("SQLITE_IOERR"),
    });
    expect(JSON.stringify(error.envelope())).not.toContain("PRIVATE_");
  });

  it("keeps an unknown stored state as nulls instead of inventing one", () => {
    const before = {
      runtimeProviderOverride: "codex",
      modelOverride: null,
      effortOverride: null,
      thinkingLevel: "off",
    };
    const error = new ContractError("sessions update", "RUNTIME_PROBE_FAILED", "Probe failed.", 1, {
      ...errorDiagnostic(new Error("Probe failed.")),
      runtimeUpdate: { rolledBack: false, superseded: null, storedStateKnown: false, before, stored: null },
    });

    expect(error.envelope().error.runtimeUpdate).toEqual({
      rolledBack: false,
      superseded: null,
      storedStateKnown: false,
      before,
      stored: null,
    });
  });

  it("keeps the flags and reports a snapshot as null when one of its ids is not representable", () => {
    const four = { runtimeProviderOverride: null, modelOverride: "sonnet", effortOverride: null, thinkingLevel: null };
    for (const [before, stored] of [
      [{ ...four, modelOverride: "claude-sonnet[1m]" }, four],
      [four, { ...four, modelOverride: "two words" }],
      [{ ...four, effortOverride: "PRIVATE_BEFORE_BODY?key=PRIVATE_SECRET" }, four],
      [four, { ...four, modelOverride: 7 }],
    ] as const) {
      const error = new ContractError("sessions update", "RUNTIME_PROBE_FAILED", "Probe failed.", 1, {
        ...errorDiagnostic(new Error("Probe failed.")),
        runtimeUpdate: { rolledBack: false, superseded: false, storedStateKnown: true, before, stored },
      });
      const runtimeUpdate = error.envelope().error.runtimeUpdate as Record<string, unknown>;
      expect(runtimeUpdate.rolledBack).toBe(false);
      expect(runtimeUpdate.superseded).toBe(false);
      expect(runtimeUpdate.storedStateKnown).toBe(true);
      // Only the offending snapshot is nulled; the other one still reaches the envelope.
      expect(runtimeUpdate.before === null).toBe(before !== four);
      expect(runtimeUpdate.stored === null).toBe(stored !== four);
      const serialized = JSON.stringify(error.envelope());
      expect(serialized).not.toContain("[1m]");
      expect(serialized).not.toContain("two words");
      expect(serialized).not.toContain("PRIVATE_");
    }
  });

  it("drops the runtime update control when its shape is not the contract", () => {
    const four = { runtimeProviderOverride: null, modelOverride: "sonnet", effortOverride: null, thinkingLevel: null };
    for (const runtimeUpdate of [
      { rolledBack: "no", superseded: false, storedStateKnown: true, before: four, stored: four },
      { rolledBack: false, superseded: false, storedStateKnown: "yes", before: four, stored: four },
      { rolledBack: false, superseded: "maybe", storedStateKnown: true, before: four, stored: four },
    ]) {
      const error = new ContractError("sessions update", "RUNTIME_PROBE_FAILED", "Probe failed.", 1, {
        ...errorDiagnostic(new Error("Probe failed.")),
        runtimeUpdate,
      });
      expect(Object.hasOwn(error.envelope().error, "runtimeUpdate")).toBe(false);
    }
  });

  it("rejects invalid control types and redacts permitted text", () => {
    const error = new ContractError("demo", "CONFLICT", "Conflict.", 1, {
      ...errorDiagnostic(new Error("Conflict.")),
      consoleError: "code?key=PRIVATE_CODE",
      current: { rowId: "row_1", version: -1 },
      schemaVersion: NaN,
      retryAfterMs: Infinity,
      inputsHash: "PRIVATE_HASH",
      currentChat: "chat?token=PRIVATE_CHAT",
      missingScopes: [12, { scope: "PRIVATE_SCOPE" }],
      organization: { name: "Acme https://example.test?key=PRIVATE_ORG" },
      diff: "+ theirs https://example.test?key=PRIVATE_DIFF",
    });
    const envelope = error.envelope().error;
    for (const key of [
      "consoleError",
      "current",
      "schemaVersion",
      "retryAfterMs",
      "inputsHash",
      "currentChat",
      "missingScopes",
    ])
      expect(envelope).not.toHaveProperty(key);
    expect(envelope.organization).toEqual({ name: "Acme https://example.test?[redacted:url-query]" });
    expect(envelope.diff).toContain("+ theirs");
    expect(JSON.stringify(envelope)).not.toContain("PRIVATE_");
  });

  describe("what a Ravi App CLI reported about its failure", () => {
    const failure = (op: string, extra: Record<string, unknown>) =>
      new ContractError(op, "APP_OPERATION_FAILED", "Ravi app operation failed.", 1, {
        ...errorDiagnostic(new Error("Ravi app operation failed.")),
        ...extra,
      }).envelope().error;

    it("keeps the exit status as a bare non-negative integer", () => {
      expect(failure("apps run", { appExitCode: 2 }).appExitCode).toBe(2);
      expect(failure("apps run", { appExitCode: 0 }).appExitCode).toBe(0);
      for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, "2", null, true, [2], { code: 2 }]) {
        expect(failure("apps run", { appExitCode: bad })).not.toHaveProperty("appExitCode");
      }
    });

    it("keeps the app's message and next step as two redacted, bounded, single-line strings", () => {
      const reported = failure("apps run", {
        appReported: {
          message: "first line\nsecond   line token=fixture-token",
          suggestedAction: "x".repeat(500),
          code: "PRIVATE_EXTRA_KEY",
          nested: { message: "PRIVATE_NESTED" },
        },
      }).appReported as { message: string; suggestedAction: string };
      expect(reported.message).toBe("first line second line token=[redacted:token]");
      expect(reported.suggestedAction.length).toBeLessThanOrEqual(300);
      expect(reported.suggestedAction.endsWith(" [truncated]")).toBe(true);
      expect(Object.keys(reported).sort()).toEqual(["message", "suggestedAction"]);
      // One of the two is enough.
      expect(failure("apps run", { appReported: { message: "only this" } }).appReported).toEqual({
        message: "only this",
      });
      expect(JSON.stringify(reported)).not.toMatch(/PRIVATE_|fixture-token/);
    });

    it("drops what is not a message or a next step", () => {
      for (const bad of [
        "text",
        ["a", "b"],
        null,
        42,
        {},
        { message: 7, suggestedAction: {} },
        { message: "   ", suggestedAction: "\n\t" },
        { other: "PRIVATE_OTHER" },
      ]) {
        expect(failure("apps run", { appReported: bad })).not.toHaveProperty("appReported");
      }
    });

    it("exists for `apps run` and for no other command", () => {
      for (const op of ["sessions report", "apps list", "demo"]) {
        const envelope = failure(op, { appExitCode: 2, appReported: { message: "from the app" } });
        expect(envelope).not.toHaveProperty("appExitCode");
        expect(envelope).not.toHaveProperty("appReported");
      }
    });
  });

  it("rejects credential-bearing code and operation fields without discarding the cause", () => {
    const error = new ContractError(
      "upload?key=PRIVATE_OP",
      "FAIL_token=PRIVATE_CODE",
      "provider unavailable",
      1,
      errorDiagnostic(new Error("provider unavailable")),
    );
    expect(error.op).toBe("command");
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.envelope().error.cause).toBe("provider unavailable");
    expect(JSON.stringify(error.envelope())).not.toMatch(/PRIVATE_OP|PRIVATE_CODE/);
  });
});

describe("argsForUsageContract", () => {
  // ravi
  //   tasks (alias t): list [--json], profiles: list, show <id>
  //   crm: contact [id] [--json] (own argument and options): list
  //   ops [--env <name>] (own option): run
  //   secret (hidden)
  const program = new Command("ravi");
  const tasks = program.command("tasks").alias("t");
  tasks.command("list").option("--json");
  const profiles = tasks.command("profiles");
  profiles.command("list");
  profiles.command("show").argument("<id>");
  const crm = program.command("crm");
  const contact = crm
    .command("contact")
    .argument("[id]")
    .option("--json")
    .action(() => {});
  contact.command("list");
  program.command("ops").option("--env <name>").command("run");
  program.command("secret", { hidden: true });
  const argsFor = (...args: string[]) => argsForUsageContract(args, program);

  it("drops the help flags after an unknown root command so the parser reaches its unknown-command error", () => {
    expect(argsFor("task", "--help")).toEqual(["task"]);
    expect(argsFor("task", "-h")).toEqual(["task"]);
    expect(argsFor("task", "list", "--help", "--json")).toEqual(["task", "list", "--json"]);
    expect(argsFor("task", "-h", "--help")).toEqual(["task"]);
  });

  it("does the same for an unknown command under a group, at any depth, through an alias too", () => {
    expect(argsFor("tasks", "lsit", "--help")).toEqual(["tasks", "lsit"]);
    expect(argsFor("t", "lsit", "-h")).toEqual(["t", "lsit"]);
    expect(argsFor("tasks", "lsit", "--help", "--json")).toEqual(["tasks", "lsit", "--json"]);
    expect(argsFor("tasks", "profiles", "lsit", "--help")).toEqual(["tasks", "profiles", "lsit"]);
    expect(argsFor("crm", "contcat", "--help")).toEqual(["crm", "contcat"]);
  });

  it("drops the help flag whatever sits between the unknown command and it", () => {
    // An unknown option makes Commander set the rest aside, `--` included, and it still finds the help flag there.
    expect(argsFor("task", "--foo", "--", "--help")).toEqual(["task", "--foo", "--"]);
    expect(argsFor("task", "--", "--help")).toEqual(["task", "--"]);
    expect(argsFor("task", "--help", "--", "-h")).toEqual(["task", "--"]);
    // Options in front of the unknown command are unknown to a node that declares none: they do not move the operand.
    expect(argsFor("--json", "task", "--help")).toEqual(["--json", "task"]);
    expect(argsFor("tasks", "--json", "lsit", "--help")).toEqual(["tasks", "--json", "lsit"]);
  });

  it("leaves a known command and its help alone", () => {
    expect(argsFor("task")).toEqual(["task"]);
    expect(argsFor("tasks", "--help")).toEqual(["tasks", "--help"]);
    expect(argsFor("t", "-h")).toEqual(["t", "-h"]);
    expect(argsFor("tasks", "list", "--help")).toEqual(["tasks", "list", "--help"]);
    expect(argsFor("tasks", "profiles", "--help")).toEqual(["tasks", "profiles", "--help"]);
    expect(argsFor("tasks", "profiles", "show", "abc", "--help")).toEqual([
      "tasks",
      "profiles",
      "show",
      "abc",
      "--help",
    ]);
    expect(argsFor("secret", "--help")).toEqual(["secret", "--help"]);
    expect(argsFor("help", "tasks")).toEqual(["help", "tasks"]);
    expect(argsFor("help", "--help")).toEqual(["help", "--help"]);
    expect(argsFor("tasks", "help", "lsit")).toEqual(["tasks", "help", "lsit"]);
  });

  it("leaves a help flag in front of the operand: it asks for the help of the node it follows", () => {
    expect(argsFor("--help")).toEqual(["--help"]);
    expect(argsFor("-h")).toEqual(["-h"]);
    expect(argsFor("--help", "task")).toEqual(["--help", "task"]);
    expect(argsFor("--json", "-h", "task")).toEqual(["--json", "-h", "task"]);
    expect(argsFor("tasks", "-h", "lsit")).toEqual(["tasks", "-h", "lsit"]);
    expect(argsFor("tasks", "--json", "--help", "lsit")).toEqual(["tasks", "--json", "--help", "lsit"]);
  });

  it("leaves a node that takes an argument or an option of its own: the next operand may be that argument", () => {
    // `crm contact` has `[id]` and `--json`; `ops` has `--env <name>` and no argument, so `prod` below is a value.
    expect(argsFor("crm", "contact", "abc", "--help")).toEqual(["crm", "contact", "abc", "--help"]);
    expect(argsFor("crm", "contact", "list", "--help")).toEqual(["crm", "contact", "list", "--help"]);
    expect(argsFor("ops", "--env", "prod", "lsit", "--help")).toEqual(["ops", "--env", "prod", "lsit", "--help"]);
    expect(argsFor("ops", "ruN", "--help")).toEqual(["ops", "ruN", "--help"]);
  });

  it("leaves the end-of-options marker and a missing operand alone", () => {
    expect(argsFor()).toEqual([]);
    expect(argsFor("--")).toEqual(["--"]);
    expect(argsFor("--", "task", "--help")).toEqual(["--", "task", "--help"]);
    expect(argsFor("tasks")).toEqual(["tasks"]);
    expect(argsFor("tasks", "--json")).toEqual(["tasks", "--json"]);
    expect(argsFor("tasks", "--", "lsit", "--help")).toEqual(["tasks", "--", "lsit", "--help"]);
  });

  it("returns a new array and does not touch its input", () => {
    const input = ["task", "--help"];
    expect(argsForUsageContract(input, program)).not.toBe(input);
    expect(input).toEqual(["task", "--help"]);
    const untouched = ["tasks", "list", "--help"];
    expect(argsForUsageContract(untouched, program)).not.toBe(untouched);
  });
});

/** The shape nats.js v2 throws (`NatsError`): a stable `code`, the code repeated as message. */
function natsError(code: string): Error {
  return Object.assign(new Error(code), { name: "NatsError", code });
}

describe("unexplained failures state their cause (02/12/2026 inventory, E1/E2)", () => {
  it("puts the redacted cause in the headline of an unclassified failure", () => {
    const contract = mapExecutionErrorToContractError(
      "sessions trace",
      new Error("Invalid trace time: 12:00. Use an ISO timestamp, epoch ms, or duration like 30m/2h/1d."),
    );
    expect(contract.code).toBe("UNHANDLED_ERROR");
    expect(contract.envelope().error.message).toBe(
      "sessions trace failed: Invalid trace time: 12:00. Use an ISO timestamp, epoch ms, or duration like 30m/2h/1d.",
    );
    expect(contract.envelope().error.message).not.toContain("failed internally");
  });

  it("keeps the cause chain on one line", () => {
    const contract = mapExecutionErrorToContractError(
      "slack channels-list",
      new Error("Slack credential resolution failed.", { cause: new Error("broker unreachable") }),
    );
    expect(contract.envelope().error.message).toBe(
      "slack channels-list failed: Slack credential resolution failed.; caused by: broker unreachable",
    );
  });

  it("never puts a secret in the headline", () => {
    const message = mapExecutionErrorToContractError(
      "demo boom",
      new Error("provider returned 401; token=PRIVATE_PROVIDER_DETAIL_8K2R"),
    ).envelope().error.message;
    expect(message).toBe("demo boom failed: provider returned 401; token=[redacted:token]");
    expect(message).not.toContain("PRIVATE_PROVIDER_DETAIL_8K2R");
  });

  it("keeps the generic headline only when there is no usable cause", () => {
    expect(unhandledFailureMessage("demo boom", "No error cause was supplied")).toBe(
      "demo boom failed internally. Report the operation to the operator before retrying.",
    );
    expect(unhandledFailureMessage("demo boom", "Error object has no message or cause", "requestId")).toBe(
      "demo boom failed internally. Report the requestId to the operator before retrying.",
    );
    expect(unhandledFailureMessage("demo boom", undefined)).toContain("failed internally");
    expect(unhandledFailureMessage("demo boom", "   ")).toContain("failed internally");
  });

  it("bounds a long cause", () => {
    const message = unhandledFailureMessage("demo boom", `x${"y".repeat(2000)}`);
    expect(message.endsWith(" [truncated]")).toBe(true);
    expect(message.length).toBeLessThan(450);
  });

  it("reads a NATS request timeout as a transient bus timeout that may have run", () => {
    const contract = mapExecutionErrorToContractError(
      "sessions report",
      new Error("report failed", { cause: natsError("TIMEOUT") }),
    );
    expect(contract).toMatchObject({
      code: "BUS_TIMEOUT",
      exitCode: 1,
      details: { retryable: true, transient: true, mayHaveRun: true, context: { code: "TIMEOUT" } },
    });
    const error = contract.envelope().error;
    expect(error.message).toContain("sessions report did not get an answer");
    expect(error.message).toContain("may still have been handled");
    expect(String(error.suggestedAction)).toContain("check whether it already happened");
  });

  it("reads no responders as nothing run", () => {
    const contract = mapExecutionErrorToContractError("sessions send", natsError("503"));
    expect(contract).toMatchObject({
      code: "BUS_UNAVAILABLE",
      details: { retryable: true, transient: true, mayHaveRun: false },
    });
    expect(contract.envelope().error.message).toContain("nothing was run");
  });

  it("reads a dropped bus link as possibly run", () => {
    const contract = mapExecutionErrorToContractError("sessions send", natsError("CONNECTION_CLOSED"));
    expect(contract).toMatchObject({ code: "BUS_UNAVAILABLE", details: { mayHaveRun: true } });
  });

  it("reads a full disk as DISK_FULL with the next step, also behind a wrapper", () => {
    for (const error of [
      new Error("database or disk is full"),
      new Error("artifact list failed", { cause: Object.assign(new Error("SQLITE_FULL"), { code: "SQLITE_FULL" }) }),
      Object.assign(new Error("write failed"), { code: "ENOSPC" }),
    ]) {
      const contract = mapExecutionErrorToContractError("artifacts list", error);
      expect(contract).toMatchObject({ code: "DISK_FULL", details: { retryable: false, mayHaveRun: true } });
      expect(contract.envelope().error.message).toContain("the host disk is full");
      expect(String(contract.envelope().error.suggestedAction)).toContain("ravi doctor");
    }
  });

  it("keeps memory exhaustion as SQLITE_CAPACITY", () => {
    expect(mapExecutionErrorToContractError("sessions send", new Error("SQLiteError: out of memory")).code).toBe(
      "SQLITE_CAPACITY",
    );
  });
});
