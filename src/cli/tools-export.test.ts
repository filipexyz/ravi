import { errorDiagnostic } from "../utils/error-diagnostic.js";
import "reflect-metadata";
import { describe, expect, it } from "bun:test";
import { AppsCommands } from "./commands/apps.js";
import { BasesCommands } from "./commands/bases.js";
import { toolInvokeReturnSchema } from "./commands/operational-return-schemas.js";
import type { ContextRecord } from "../router/router-db.js";
import { ContractError, contractDryRun, contractFail } from "./agent-contract.js";
import { fail, runWithContext } from "./context.js";
import { CliOnly, Command, CommandAccess, Group, Option, Returns } from "./decorators.js";
import { extractTools } from "./tools-export.js";
import { activeToolOutputCaptures } from "./tool-output-capture.js";
import { createHash } from "node:crypto";
import { recordTurnRead } from "../knowledge/store/turn-reads.js";
import { setWriteAfterReadDefaultsForTests } from "../knowledge/safety/write-after-read.js";
import { createRuntimeContext } from "../runtime/context-registry.js";
import { buildSessionRelayTurnOrigin } from "../runtime/turn-origin.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";

@Group({ name: "negated", description: "Negated option fixture", scope: "open" })
class NegatedToolCommands {
  @Command({ name: "run", description: "Expose negated flag presence" })
  @CommandAccess({ kind: "read", resource: "negated", action: "run", risk: "low", input: ["noCache"] })
  run(@Option({ flags: "--no-cache", description: "Disable cache" }) noCache = false) {
    console.log(JSON.stringify({ noCache }));
  }
}

@Group({ name: "negated", description: "Local option in the middle of a signature", scope: "open" })
class MixedOptionsCommands {
  @Command({ name: "run", description: "Preserve later option bindings" })
  @CommandAccess({ kind: "read", resource: "negated", action: "run", risk: "low" })
  run(
    @Option({ flags: "--first <text>" }) first: string,
    @Option({ flags: "--host-only", localOnly: true }) hostOnly = false,
    @Option({ flags: "--last <text>" }) last?: string,
  ) {
    console.log(JSON.stringify({ first, hostOnly, last }));
  }
}

/** Gates the overlap fixture: each call prints, waits for its gate, then prints again. */
const overlapGates = new Map<string, Promise<void>>();

@Group({ name: "negated", description: "Overlapping calls fixture", scope: "open" })
class OverlapCommands {
  @Command({ name: "run", description: "Print around an await" })
  @CommandAccess({ kind: "read", resource: "negated", action: "run", risk: "low", input: ["who"] })
  async run(@Option({ flags: "--who <name>" }) who: string) {
    console.log(`${who}:before`);
    await overlapGates.get(who);
    console.log(`${who}:after`);
    console.error(`${who}:error`);
  }
}

const context: ContextRecord = {
  contextId: "ctx_negated_test",
  contextKey: "rctx_negated_test",
  kind: "test-runtime",
  agentId: "negated-test",
  capabilities: [{ permission: "read", objectType: "negated", objectId: "run", source: "test" }],
  createdAt: Date.now(),
};

@Group({ name: "media", description: "Media authorization fixture", scope: "open" })
class MediaAuthorizationCommands {
  @Command({ name: "send", description: "Send media" })
  @CommandAccess({ kind: "mutate", resource: "media", action: "send", risk: "high" })
  send() {
    console.log(JSON.stringify({ sent: true }));
  }

  @Command({ name: "remove", description: "Remove media" })
  @CommandAccess({ kind: "mutate", resource: "media", action: "remove", risk: "destructive" })
  remove() {
    console.log(JSON.stringify({ removed: true }));
  }
}

@Group({ name: "contract", description: "Contract error fixture", scope: "open" })
class ContractToolCommands {
  @Command({ name: "boom", description: "Throw an unexpected internal error" })
  @CommandAccess({ kind: "read", resource: "contract", action: "boom", risk: "low" })
  boom() {
    throw new Error("HTTP 503: transcription service unavailable; token=fixture-token");
  }

  @Command({ name: "legacy", description: "Throw a legacy expected failure" })
  @CommandAccess({ kind: "read", resource: "contract", action: "legacy", risk: "low" })
  legacy() {
    fail("Audio format is invalid; api_key=fixture-token");
  }

  @Command({ name: "legacy-safe", description: "Throw a safe legacy expected failure" })
  @CommandAccess({ kind: "read", resource: "contract", action: "legacy-safe", risk: "low" })
  legacySafe() {
    fail("Agent created, but group create failed: missing participants.");
  }

  @Command({ name: "emitted", description: "Emit then throw a contract envelope" })
  @CommandAccess({ kind: "read", resource: "contract", action: "emitted", risk: "low" })
  emitted() {
    contractFail("contract emitted", "USAGE_ERROR", "invalid tool input", {
      ...{
        asJson: true,
        exitCode: 2,
        details: { acceptedFlags: ["--json"] },
      },
      diagnostic: errorDiagnostic("invalid tool input", { operation: "contract emitted" }),
    });
  }

  @Command({ name: "silent", description: "Throw a contract error directly" })
  @CommandAccess({ kind: "read", resource: "contract", action: "silent", risk: "low" })
  silent() {
    throw new ContractError("contract silent", "WRITE_REQUIRES_EXECUTE", "confirmation required", 3, {
      ...errorDiagnostic("confirmation required", { operation: "contract silent" }),
      ...{
        dryRun: true,
      },
    });
  }

  @Command({ name: "dry-run", description: "Render the default human dry-run before throwing" })
  @CommandAccess({ kind: "mutate", resource: "contract", action: "dry-run", risk: "high" })
  dryRun(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    contractDryRun(
      "contract dry-run",
      {
        caption: "PRIVATE_MESSAGE_8K2R",
        filePath: "C:/sentinel/private/file-9P3X.txt",
        key: "custom.password",
        value: "SENTINEL_SECRET_7M4Q",
        target: "fixture",
      },
      { asJson },
    );
  }

  @Command({ name: "missing-binary", description: "Return a missing binary response" })
  @CommandAccess({ kind: "read", resource: "contract", action: "missing-binary", risk: "low" })
  @Returns.binary()
  missingBinary() {
    return Response.json({ detail: "private binary provider detail" }, { status: 404 });
  }
}

@Group({ name: "terminal", description: "CLI-only fixture", scope: "open" })
class CliOnlyToolCommands {
  @Command({ name: "watch", description: "Owns a foreground process" })
  @CommandAccess({ kind: "read", resource: "terminal", action: "watch", risk: "low" })
  @CliOnly()
  watch() {
    process.exit(0);
  }

  @Command({ name: "status", description: "Safe request-response command" })
  @CommandAccess({ kind: "read", resource: "terminal", action: "status", risk: "low" })
  status() {
    console.log(JSON.stringify({ ok: true }));
  }
}

const mediaContext: ContextRecord = {
  contextId: "ctx_media_authorization_test",
  contextKey: "rctx_media_authorization_test",
  kind: "test-runtime",
  agentId: "media-test",
  capabilities: [{ permission: "mutate", objectType: "media", objectId: "send", source: "test" }],
  createdAt: Date.now(),
};

const contractContext: ContextRecord = {
  contextId: "ctx_contract_transport_test",
  contextKey: "rctx_contract_transport_test",
  kind: "test-runtime",
  agentId: "contract-test",
  capabilities: [
    { permission: "read", objectType: "contract", objectId: "boom", source: "test" },
    { permission: "read", objectType: "contract", objectId: "emitted", source: "test" },
    { permission: "read", objectType: "contract", objectId: "legacy", source: "test" },
    { permission: "read", objectType: "contract", objectId: "legacy-safe", source: "test" },
    { permission: "read", objectType: "contract", objectId: "silent", source: "test" },
    { permission: "mutate", objectType: "contract", objectId: "dry-run", source: "test" },
    { permission: "read", objectType: "contract", objectId: "missing-binary", source: "test" },
  ],
  createdAt: Date.now(),
};

const appsContext: ContextRecord = {
  contextId: "ctx_apps_transport_test",
  contextKey: "rctx_apps_transport_test",
  kind: "test-runtime",
  agentId: "apps-test",
  capabilities: [
    { permission: "read", objectType: "apps", objectId: "show", source: "test" },
    { permission: "mutate", objectType: "apps", objectId: "run", source: "test" },
    { permission: "use", objectType: "app", objectId: "contract-missing-app", source: "test" },
  ],
  createdAt: Date.now(),
};

describe("tools export negated options", () => {
  it("uses one semantic grant and the same no-prefixed logical contract as CLI and gateway calls", async () => {
    const tool = extractTools([NegatedToolCommands]).find((candidate) => candidate.name === "negated_run");
    expect(tool).toBeDefined();

    const omitted = await runWithContext({ agentId: context.agentId, context }, () => tool!.handler({}));
    const present = await runWithContext({ agentId: context.agentId, context }, () => tool!.handler({ noCache: true }));

    expect(JSON.parse(omitted.content[0]?.text ?? "{}")).toEqual({ noCache: false });
    expect(JSON.parse(present.content[0]?.text ?? "{}")).toEqual({ noCache: true });
  });
});

describe("tools export output of overlapping calls", () => {
  it("keeps each call's output to itself and restores the console when the last call ends", async () => {
    const tool = extractTools([OverlapCommands]).find((candidate) => candidate.name === "negated_run")!;
    const realLog = console.log;
    const realError = console.error;
    const outside: string[] = [];
    const recordLog = (...args: unknown[]) => outside.push(args.map(String).join(" "));
    console.log = recordLog;
    let releaseA!: () => void;
    let releaseB!: () => void;
    overlapGates.set("A", new Promise<void>((resolve) => (releaseA = resolve)));
    overlapGates.set("B", new Promise<void>((resolve) => (releaseB = resolve)));
    try {
      const otherContext: ContextRecord = { ...context, contextId: "ctx_negated_other", agentId: "negated-other" };
      const a = runWithContext({ agentId: context.agentId, context }, () => tool.handler({ who: "A" }));
      const b = runWithContext({ agentId: otherContext.agentId, context: otherContext }, () =>
        tool.handler({ who: "B" }),
      );
      await Promise.resolve();
      // A line printed outside any call while both run goes to the real console.
      console.log("daemon-line");
      // B finishes first, as when the host already answered A's call (a timeout does not cancel it).
      releaseB();
      const resultB = await b;
      expect(activeToolOutputCaptures()).toBe(1);
      releaseA();
      const resultA = await a;

      expect(resultA.content[0]?.text).toBe("A:before\nA:after\n[ERROR] A:error");
      expect(resultB.content[0]?.text).toBe("B:before\nB:after\n[ERROR] B:error");
      expect(outside).toEqual(["daemon-line"]);
      expect(activeToolOutputCaptures()).toBe(0);
      expect(console.log).toBe(recordLog);
      expect(console.error).toBe(realError);
    } finally {
      overlapGates.clear();
      console.log = realLog;
      console.error = realError;
    }
  });
});

describe("tools export surface", () => {
  it("keeps a gated tool's skillGate (with ruleId) inside the tools invoke return contract", () => {
    const tool = extractTools([BasesCommands]).find((candidate) => candidate.name === "bases_list");
    expect(tool?.metadata.skillGate).toMatchObject({ skill: "ravi-system-bases", ruleId: "bases" });
    const payload = {
      mode: "executed",
      executed: true,
      tool: { name: tool!.name, description: tool!.description, metadata: tool!.metadata },
      args: {},
      result: { isError: false, content: [{ type: "text", text: "ok" }] },
    };
    expect(toolInvokeReturnSchema.safeParse(payload).success).toBe(true);
  });

  it("keeps the method slot of a hidden option between two public options", async () => {
    const [tool] = extractTools([MixedOptionsCommands]);
    expect(tool.metadata.options.map((opt) => opt.index).sort()).toEqual([0, 2]);
    const result = await runWithContext({ agentId: context.agentId, context }, () =>
      tool.handler({ first: "left", last: "right" }),
    );
    expect(JSON.parse(result.content[0].text)).toEqual({ first: "left", hostOnly: false, last: "right" });
  });

  it("never exports commands marked @CliOnly", () => {
    expect(extractTools([CliOnlyToolCommands]).map((tool) => tool.name)).toEqual(["terminal_status"]);
  });
});

describe("tools export provider-runtime authorization", () => {
  it("executes media send with only mutate:media:send and keeps neighboring mutations denied", async () => {
    const tools = extractTools([MediaAuthorizationCommands]);
    const send = tools.find((candidate) => candidate.name === "media_send");
    const remove = tools.find((candidate) => candidate.name === "media_remove");
    expect(send).toBeDefined();
    expect(remove).toBeDefined();

    const allowed = await runWithContext({ agentId: mediaContext.agentId, context: mediaContext }, () =>
      send!.handler({}),
    );
    expect(allowed.isError).not.toBe(true);
    expect(allowed.outcome).toBe("succeeded");
    expect(JSON.parse(allowed.content[0]?.text ?? "{}")).toEqual({ sent: true });

    const denied = await runWithContext({ agentId: mediaContext.agentId, context: mediaContext }, () =>
      remove!.handler({}),
    );
    expect(denied.isError).toBe(true);
    expect(denied).toMatchObject({ outcome: "denied", exitCode: 1 });
    expect(denied.content[0]?.text).toContain("Missing capability: mutate:media:remove");
    expect(denied.content[0]?.text).toContain("Required candidates:");
    expect(denied.content[0]?.text).toContain("execute:group:media_remove");
    expect(denied.content[0]?.text).toContain("ravi permissions allow permission-mutate-media-remove");
  });
});

describe("tools export contract errors", () => {
  it("normalizes a non-success binary Response instead of returning empty success", async () => {
    const tool = extractTools([ContractToolCommands]).find((candidate) => candidate.name === "contract_missing-binary");
    expect(tool).toBeDefined();

    const result = await runWithContext({ agentId: contractContext.agentId, context: contractContext }, () =>
      tool!.handler({}),
    );

    expect(result).toMatchObject({ isError: true, outcome: "failed", exitCode: 1 });
    const text = result.content[0]?.text ?? "{}";
    expect(text).not.toContain("private binary provider detail");
    expect(JSON.parse(text)).toMatchObject({
      success: false,
      op: "contract missing-binary",
      error: { code: "RESOURCE_NOT_FOUND", message: "Binary resource was not found." },
    });
  });

  it("preserves a real AppsCommands failure as one redacted contract envelope", async () => {
    const tool = extractTools([AppsCommands]).find((candidate) => candidate.name === "apps_show");
    expect(tool).toBeDefined();

    const result = await runWithContext({ agentId: appsContext.agentId, context: appsContext }, () =>
      tool!.handler({ id: "contract-missing-app" }),
    );

    expect(result).toMatchObject({ isError: true, outcome: "failed", exitCode: 1 });
    const body = JSON.parse(result.content[0]?.text ?? "{}");
    expect(body).toMatchObject({
      success: false,
      op: "apps show",
      error: { code: "not_found", message: "Ravi app was not found." },
    });
    expect(JSON.stringify(body)).not.toContain("evidence");
  });

  it("does not flatten an apps run failure into a successful tool result", async () => {
    const tool = extractTools([AppsCommands]).find((candidate) => candidate.name === "apps_run");
    expect(tool).toBeDefined();

    const result = await runWithContext({ agentId: appsContext.agentId, context: appsContext }, () =>
      tool!.handler({
        id: "contract-missing-app",
        operation: "check",
        args: ["PRIVATE_ARGUMENT_SENTINEL"],
        json: true,
      }),
    );

    expect(result).toMatchObject({ isError: true, outcome: "failed", exitCode: 1 });
    const body = JSON.parse(result.content[0]?.text ?? "{}");
    expect(body).toMatchObject({
      success: false,
      op: "apps run",
      error: { code: "not_found", message: "Ravi app was not found." },
    });
    expect(JSON.stringify(body)).not.toContain("contract-missing-app");
    expect(JSON.stringify(body)).not.toContain("PRIVATE_ARGUMENT_SENTINEL");
  });

  it("returns a redacted canonical envelope for an unexpected error", async () => {
    const tool = extractTools([ContractToolCommands]).find((candidate) => candidate.name === "contract_boom");
    expect(tool).toBeDefined();

    const result = await runWithContext({ agentId: contractContext.agentId, context: contractContext }, () =>
      tool!.handler({}),
    );

    expect(result).toMatchObject({ isError: true, outcome: "failed", exitCode: 1 });
    const text = result.content[0]?.text ?? "{}";
    expect(JSON.parse(text).error.cause).toBe("HTTP 503: transcription service unavailable; token=[redacted:token]");
    expect(text).not.toContain("fixture-token");
    expect(JSON.parse(text)).toMatchObject({
      success: false,
      op: "contract boom",
      error: {
        code: "UNHANDLED_ERROR",
        message: "contract boom failed: HTTP 503: transcription service unavailable; token=[redacted:token]",
        retryable: false,
      },
    });
    expect(text).not.toContain("requestId");
  });

  it("converts a legacy expected failure into one canonical envelope", async () => {
    const tool = extractTools([ContractToolCommands]).find((candidate) => candidate.name === "contract_legacy");
    expect(tool).toBeDefined();

    const result = await runWithContext({ agentId: contractContext.agentId, context: contractContext }, () =>
      tool!.handler({}),
    );

    expect(result).toMatchObject({ isError: true, outcome: "failed", exitCode: 1 });
    const text = result.content[0]?.text ?? "{}";
    expect(JSON.parse(text)).toMatchObject({
      success: false,
      op: "contract legacy",
      error: { code: "COMMAND_FAILED", message: "Audio format is invalid; api_key=[redacted:api_key]" },
    });
    expect(text).not.toContain("Audio format is invalid; api_key=fixture-token");
  });

  it("preserves a safe legacy expected failure message in the canonical envelope", async () => {
    const tool = extractTools([ContractToolCommands]).find((candidate) => candidate.name === "contract_legacy-safe");
    expect(tool).toBeDefined();

    const result = await runWithContext({ agentId: contractContext.agentId, context: contractContext }, () =>
      tool!.handler({}),
    );

    expect(result).toMatchObject({ isError: true, outcome: "failed", exitCode: 1 });
    expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({
      success: false,
      op: "contract legacy-safe",
      error: {
        code: "COMMAND_FAILED",
        message: "Agent created, but group create failed: missing participants.",
      },
    });
  });

  it("keeps an emitted contract envelope without a duplicate Error line", async () => {
    const tool = extractTools([ContractToolCommands]).find((candidate) => candidate.name === "contract_emitted");
    expect(tool).toBeDefined();

    const result = await runWithContext({ agentId: contractContext.agentId, context: contractContext }, () =>
      tool!.handler({}),
    );

    expect(result.isError).toBe(true);
    expect(result.outcome).toBe("usage_error");
    expect(result.exitCode).toBe(2);
    expect(result.content[0]?.text).not.toContain("Error: invalid tool input");
    const envelope = JSON.parse(result.content[0]?.text ?? "{}") as {
      success: boolean;
      op: string;
      error: { code: string; acceptedFlags: string[] };
    };
    expect(envelope.success).toBe(false);
    expect(envelope.op).toBe("contract emitted");
    expect(envelope.error.code).toBe("USAGE_ERROR");
    expect(envelope.error.acceptedFlags).toEqual(["--json"]);
  });

  it("synthesizes the structured envelope for a directly-thrown ContractError", async () => {
    const tool = extractTools([ContractToolCommands]).find((candidate) => candidate.name === "contract_silent");
    expect(tool).toBeDefined();

    const result = await runWithContext({ agentId: contractContext.agentId, context: contractContext }, () =>
      tool!.handler({}),
    );

    expect(result).toMatchObject({ isError: false, outcome: "blocked", exitCode: 3 });
    expect(result.content[0]?.text).not.toContain("Error: confirmation required");
    const envelope = JSON.parse(result.content[0]?.text ?? "{}") as {
      success: boolean;
      op: string;
      error: { code: string; dryRun: boolean };
    };
    expect(envelope).toMatchObject({
      success: false,
      op: "contract silent",
      error: { code: "WRITE_REQUIRES_EXECUTE", dryRun: true },
    });
  });

  it("replaces a default human dry-run with one parseable contract envelope", async () => {
    const tool = extractTools([ContractToolCommands]).find((candidate) => candidate.name === "contract_dry-run");
    expect(tool).toBeDefined();

    const result = await runWithContext({ agentId: contractContext.agentId, context: contractContext }, () =>
      tool!.handler({}),
    );

    expect(result).toMatchObject({ isError: false, outcome: "blocked", exitCode: 3 });
    const text = result.content[0]?.text ?? "{}";
    expect(text).not.toContain("[dry-run]");
    expect(text).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(text).not.toContain("SENTINEL_SECRET_7M4Q");
    expect(text).not.toContain("C:/sentinel/private");
    expect(JSON.parse(text)).toMatchObject({
      success: false,
      op: "contract dry-run",
      error: {
        code: "WRITE_REQUIRES_EXECUTE",
        dryRun: true,
        plan: {
          caption: "[REDACTED:content length=20]",
          filePath: "[REDACTED:path]",
          key: "custom.password",
          value: "[REDACTED]",
          target: "fixture",
        },
      },
    });
  });
});

@Group({ name: "sessions", description: "Write-after-read fixture", scope: "open" })
class SessionsRelayFixtureCommands {
  @Command({ name: "send", description: "Send to a session" })
  @CommandAccess({ kind: "mutate", resource: "sessions", action: "send", risk: "medium" })
  send(@Option({ flags: "--to <session>", description: "Session" }) _to?: string) {
    console.log(JSON.stringify({ sent: true }));
  }
}

describe("tools export knowledge write-after-read", () => {
  it("blocks a relay from a turn that read unapproved content, and allows it before the read", async () => {
    const stateDir = await createIsolatedRaviState("tools-write-after-read-");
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
        capabilities: [{ permission: "execute", objectType: "group", objectId: "sessions", source: "test" }],
        metadata: {
          actorPrincipal: "automation:operator:local",
          actorResolution: "resolved",
          executorAgentId: "main",
          agentIdentityCompartment: "workspace:default",
          turnOrigin: buildSessionRelayTurnOrigin("send", undefined),
          turnReplyTarget: { kind: "none" },
        },
      });
      const tool = extractTools([SessionsRelayFixtureCommands]).find((entry) => entry.name === "sessions_send");
      const run = () => runWithContext({ agentId: "main", context: turn }, () => tool!.handler({ to: "x" }));

      expect((await run()).isError).not.toBe(true);

      recordTurnRead(createHash("sha256").update(turn.contextId).digest("hex"), "said");
      const blocked = await run();
      expect(blocked.isError).toBe(true);
      expect(blocked.outcome).toBe("blocked");
      expect(blocked.exitCode).toBe(3);
      expect(blocked.content[0]?.text).toContain("KNOWLEDGE_WRITE_AFTER_READ");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(cards).toHaveLength(1);
    } finally {
      setWriteAfterReadDefaultsForTests(null);
      await cleanupIsolatedRaviState(stateDir);
    }
  });
});
