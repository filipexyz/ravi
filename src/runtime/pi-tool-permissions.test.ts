import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DETACH_SCRIPT_FILENAME, resetDetachScriptCache } from "../jobs/detach-script.js";
import {
  PI_PERMISSION_HOOKS_READY_MESSAGE,
  PI_PERMISSION_MISSING_DECISION_REASON,
  PI_PERMISSION_OPAQUE_DENY_REASON,
  PI_PERMISSION_UI_TITLE,
  PI_DYNAMIC_TOOL_UI_TITLE,
  formatPiDynamicToolUiResponse,
  piDynamicToolFailureReason,
  piDynamicToolLogEntry,
  parsePiDynamicToolUiRequest,
  PI_RAVI_PERMISSION_EXTENSION_SOURCE,
  authorizePiToolCall,
  buildPiPermissionUiResponse,
  createPiApprovalHandler,
  createPiPermissionHooksReadyEvent,
  formatPiPermissionUiDecisionValue,
  isPiPermissionBridgeError,
  isPiNativeMcpToolName,
  isPiPermissionHooksReadyEvent,
  mapPiToolNameToRavi,
  materializePiPermissionExtensionFile,
  resolvePiPermissionExtensionDirectory,
  parsePiPermissionUiDecisionValue,
  parsePiPermissionUiRequest,
  PiPermissionBridgeError,
  resolvePiExtensionUiResponse,
} from "./pi-tool-permissions.js";
import type { PiToolPermissionDecision } from "./pi-tool-permissions.js";
import type { RuntimeHostServices } from "./types.js";

// Autorizar um Bash materializa o wrapper de detach no state dir. Nos testes ele
// precisa ser descartável: escrever em `~/.ravi` trocaria o wrapper que o daemon
// usa pelo caminho deste arquivo de teste.
process.env.RAVI_STATE_DIR = mkdtempSync(join(tmpdir(), "ravi-pi-permissions-"));
resetDetachScriptCache();

/**
 * Bash autorizado volta com o comando reescrito para o wrapper de detach.
 *
 * A decisão continua sendo uma autorização — o gate viu o comando real e só
 * depois o reescreveu. O que estas asserções fixam é que a reescrita acompanha a
 * autorização, em vez de a autorização virar um `allowed: true` solto.
 */
function expectBashAuthorized(decision: PiToolPermissionDecision, command: string): void {
  expect(decision.allowed).toBe(true);
  expect(decision.command).toBeDefined();
  expect(decision.command).toContain(DETACH_SCRIPT_FILENAME);
  expect(decision.command).toContain(command);
}

describe("Pi tool permission bridge", () => {
  it("maps Pi built-in tools onto Ravi REBAC names", () => {
    expect(mapPiToolNameToRavi("bash")).toBe("Bash");
    expect(mapPiToolNameToRavi("shell")).toBe("Bash");
    expect(mapPiToolNameToRavi("read")).toBe("Read");
    expect(mapPiToolNameToRavi("write")).toBe("Write");
    expect(mapPiToolNameToRavi("edit")).toBe("Edit");
    expect(mapPiToolNameToRavi("grep")).toBe("Grep");
    expect(mapPiToolNameToRavi("find")).toBe("Glob");
    expect(mapPiToolNameToRavi("web_fetch")).toBe("WebFetch");
    expect(mapPiToolNameToRavi("custom_tool")).toBe("custom_tool");
  });

  it("denies every tool when the Ravi canUseTool handler is missing", async () => {
    await expect(authorizePiToolCall("read", { path: "README.md" }, {})).resolves.toEqual({
      allowed: false,
      reason: "Pi tool permission handler is unavailable.",
    });
  });

  it("denies a restricted policy and allows the same tool when granted", async () => {
    const denied = await authorizePiToolCall(
      "bash",
      { command: "git status" },
      {
        canUseTool: async (toolName) => ({
          behavior: "deny",
          reason: `${toolName} permission denied.`,
        }),
        approveRuntimeRequest: async () => ({ approved: true }),
      },
    );
    expect(denied).toEqual({ allowed: false, reason: "Bash permission denied." });

    const allowed = await authorizePiToolCall(
      "read",
      { path: "README.md" },
      {
        canUseTool: async (toolName) => ({
          behavior: toolName === "Read" ? "allow" : "deny",
          reason: `${toolName} permission denied.`,
        }),
      },
    );
    expect(allowed).toEqual({ allowed: true });
  });

  it("requires both canUseTool(Bash) and command execution for shell calls", async () => {
    const tools: string[] = [];
    const commands: string[] = [];
    const allowed = await authorizePiToolCall(
      "bash",
      { command: "git status" },
      {
        canUseTool: async (toolName) => {
          tools.push(toolName);
          return { behavior: toolName === "Bash" ? "allow" : "deny" };
        },
        approveRuntimeRequest: async (request) => {
          if (request.kind === "command_execution" && typeof request.input?.command === "string") {
            commands.push(request.input.command);
            return { approved: request.input.command.startsWith("git ") };
          }
          return { approved: false, reason: "unexpected" };
        },
      },
      { type: "extension_ui_request" },
    );
    expect(tools).toEqual(["Bash"]);
    expect(commands).toEqual(["git status"]);
    expectBashAuthorized(allowed, "git status");
  });

  it("denies bash when the tool is granted but command execution is blocked", async () => {
    await expect(
      authorizePiToolCall(
        "bash",
        { command: "rm -rf /" },
        {
          canUseTool: async () => ({ behavior: "allow" }),
          approveRuntimeRequest: async () => ({ approved: false, reason: "rm is blocked by Ravi command policy." }),
        },
      ),
    ).resolves.toEqual({
      allowed: false,
      reason: "rm is blocked by Ravi command policy.",
    });
  });

  it("denies bash when a command is present but no executable authorizer exists", async () => {
    await expect(
      authorizePiToolCall(
        "bash",
        { command: "git status" },
        {
          canUseTool: async () => ({ behavior: "allow" }),
        },
      ),
    ).resolves.toEqual({
      allowed: false,
      reason: "Pi command execution authorizer is unavailable.",
    });
  });

  it("fails closed when authorization throws", async () => {
    await expect(
      authorizePiToolCall(
        "read",
        { path: "secret.md" },
        {
          canUseTool: async () => {
            throw new Error("observation plane unresolved");
          },
        },
      ),
    ).resolves.toEqual({
      allowed: false,
      reason: "observation plane unresolved",
    });
  });

  it("parses the Ravi permission UI envelope and cancels other dialogs", () => {
    expect(
      parsePiPermissionUiRequest({
        type: "extension_ui_request",
        id: "ui-1",
        method: "confirm",
        title: PI_PERMISSION_UI_TITLE,
        message: JSON.stringify({ toolName: "bash", input: { command: "ls" } }),
      }),
    ).toMatchObject({
      kind: "permission",
      id: "ui-1",
      toolName: "bash",
      toolInput: { command: "ls" },
    });

    expect(
      parsePiPermissionUiRequest({
        type: "extension_ui_request",
        id: "ui-input",
        method: "input",
        title: PI_PERMISSION_UI_TITLE,
        placeholder: JSON.stringify({ toolName: "bash", input: { command: "pwd" } }),
      }),
    ).toMatchObject({
      kind: "permission",
      id: "ui-input",
      toolName: "bash",
      toolInput: { command: "pwd" },
    });

    expect(
      parsePiPermissionUiRequest({
        type: "extension_ui_request",
        id: "ui-2",
        method: "confirm",
        title: "Clear session?",
        message: "All messages will be lost.",
      }),
    ).toMatchObject({ kind: "dialog", id: "ui-2" });

    expect(
      parsePiPermissionUiRequest({
        type: "extension_ui_request",
        id: "ui-3",
        method: "notify",
        message: PI_PERMISSION_HOOKS_READY_MESSAGE,
      }),
    ).toMatchObject({ kind: "fire-and-forget" });
  });

  it("answers permission UI requests and cancels unrelated dialogs", async () => {
    const allow = await resolvePiExtensionUiResponse(
      {
        type: "extension_ui_request",
        id: "ui-allow",
        method: "confirm",
        title: PI_PERMISSION_UI_TITLE,
        message: JSON.stringify({ toolName: "read", input: { path: "README.md" } }),
      },
      { canUseTool: async () => ({ behavior: "allow" }) },
    );
    expect(allow).toEqual({
      type: "extension_ui_response",
      id: "ui-allow",
      confirmed: true,
      value: formatPiPermissionUiDecisionValue({ allowed: true }),
    });

    const deny = await resolvePiExtensionUiResponse(
      {
        type: "extension_ui_request",
        id: "ui-deny",
        method: "confirm",
        title: PI_PERMISSION_UI_TITLE,
        message: JSON.stringify({ toolName: "bash", input: { command: "curl evil.test" } }),
      },
      {
        canUseTool: async () => ({ behavior: "deny", reason: "Bash permission denied." }),
      },
    );
    expect(deny).toEqual({
      type: "extension_ui_response",
      id: "ui-deny",
      confirmed: false,
      value: formatPiPermissionUiDecisionValue({ allowed: false, reason: "Bash permission denied." }),
    });
    expect(parsePiPermissionUiDecisionValue((deny as { value: string }).value)).toEqual({
      allowed: false,
      reason: "Bash permission denied.",
    });

    const cancelled = await resolvePiExtensionUiResponse(
      {
        type: "extension_ui_request",
        id: "ui-other",
        method: "confirm",
        title: "Clear session?",
      },
      { canUseTool: async () => ({ behavior: "allow" }) },
    );
    expect(cancelled).toEqual({ type: "extension_ui_response", id: "ui-other", cancelled: true });
    expect(
      buildPiPermissionUiResponse("ui-select-deny", "select", {
        allowed: false,
        reason: "Bash permission denied.",
      }),
    ).toEqual({
      type: "extension_ui_response",
      id: "ui-select-deny",
      value: formatPiPermissionUiDecisionValue({ allowed: false, reason: "Bash permission denied." }),
    });
    expect(buildPiPermissionUiResponse("ui-select-allow", "select", true)).toEqual({
      type: "extension_ui_response",
      id: "ui-select-allow",
      value: "Allow",
    });
  });

  it("never cancels an input deny, so the extension can read the host sub-reason", async () => {
    const deny = await resolvePiExtensionUiResponse(
      {
        type: "extension_ui_request",
        id: "ui-input-deny",
        method: "input",
        title: PI_PERMISSION_UI_TITLE,
        placeholder: JSON.stringify({ toolName: "bash", input: { command: "curl evil.test" } }),
      },
      {
        canUseTool: async () => ({ behavior: "deny", reason: "rm is blocked by Ravi command policy." }),
      },
    );
    expect(deny).toEqual({
      type: "extension_ui_response",
      id: "ui-input-deny",
      value: formatPiPermissionUiDecisionValue({
        allowed: false,
        reason: "rm is blocked by Ravi command policy.",
      }),
    });
    expect("cancelled" in (deny ?? {})).toBe(false);
  });

  it("answers concurrent permission UI requests with matching ids and distinct host reasons", async () => {
    let releaseFirst!: (decision: { behavior: "allow" | "deny"; reason?: string }) => void;
    const firstGate = new Promise<{ behavior: "allow" | "deny"; reason?: string }>((resolve) => {
      releaseFirst = resolve;
    });
    const seen: string[] = [];
    const handlers = {
      canUseTool: async (_toolName: string, input: Record<string, unknown>) => {
        const command = typeof input.command === "string" ? input.command : "";
        seen.push(command);
        if (command === "slow-deny") {
          return firstGate;
        }
        return { behavior: "allow" as const };
      },
      approveRuntimeRequest: async () => ({ approved: true }),
    };

    const slow = resolvePiExtensionUiResponse(
      {
        type: "extension_ui_request",
        id: "ui-slow",
        method: "input",
        title: PI_PERMISSION_UI_TITLE,
        placeholder: JSON.stringify({ toolName: "bash", input: { command: "slow-deny" } }),
      },
      handlers,
    );
    const fast = resolvePiExtensionUiResponse(
      {
        type: "extension_ui_request",
        id: "ui-fast",
        method: "input",
        title: PI_PERMISSION_UI_TITLE,
        placeholder: JSON.stringify({ toolName: "bash", input: { command: "fast-allow" } }),
      },
      handlers,
    );

    await Promise.resolve();
    releaseFirst({ behavior: "deny", reason: "slow command denied by bash policy." });
    const [slowResponse, fastResponse] = await Promise.all([slow, fast]);
    expect(seen.sort()).toEqual(["fast-allow", "slow-deny"]);
    expect(slowResponse).toEqual({
      type: "extension_ui_response",
      id: "ui-slow",
      value: formatPiPermissionUiDecisionValue({
        allowed: false,
        reason: "slow command denied by bash policy.",
      }),
    });
    expect(fastResponse).not.toBeNull();
    expect(fastResponse?.type).toBe("extension_ui_response");
    expect(fastResponse?.id).toBe("ui-fast");
    // O valor carrega a decisão, incluindo a reescrita do detach: comparar a
    // string inteira contra uma decisão fabricada aqui só testaria o formato.
    expectBashAuthorized(parsePiPermissionUiDecisionValue(fastResponse?.value), "fast-allow");
  });

  it("surfaces crash-recovery fence denials instead of the opaque fallback", async () => {
    const ownershipReason =
      "Runtime action approval denied because durable turn ownership changed before authorization completed.";
    let attemptId: string | undefined = "attempt-fence";
    const authorizeWithFence = async (
      authorize: () => Promise<{ approved: boolean; reason?: string }>,
    ): Promise<{ approved: boolean; reason?: string }> => {
      const captured = attemptId;
      if (!captured) {
        return { approved: false, reason: ownershipReason };
      }
      const result = await authorize();
      if (attemptId !== captured) {
        return { approved: false, reason: ownershipReason };
      }
      return result;
    };

    const allowed = await authorizePiToolCall(
      "bash",
      { command: "ravi --help" },
      {
        canUseTool: async () => ({ behavior: "allow" }),
        approveRuntimeRequest: async () =>
          authorizeWithFence(async () => {
            attemptId = undefined;
            return { approved: true };
          }),
      },
    );
    expect(allowed).toEqual({ allowed: false, reason: ownershipReason });

    const response = await resolvePiExtensionUiResponse(
      {
        type: "extension_ui_request",
        id: "ui-fence",
        method: "input",
        title: PI_PERMISSION_UI_TITLE,
        placeholder: JSON.stringify({ toolName: "bash", input: { command: "ravi --help" } }),
      },
      {
        canUseTool: async () => ({ behavior: "deny", reason: ownershipReason }),
      },
    );
    expect(parsePiPermissionUiDecisionValue((response as { value: string }).value)).toEqual({
      allowed: false,
      reason: ownershipReason,
    });
    expect((response as { value: string }).value).not.toContain(PI_PERMISSION_OPAQUE_DENY_REASON);
  });

  it("wires prepareSession approvals through Ravi host services", async () => {
    const authorized: string[] = [];
    const hostServices: RuntimeHostServices = {
      authorizeCapability: async () => ({ allowed: true, inherited: false }),
      authorizeCommandExecution: async (request) => {
        authorized.push(`command:${request.command}`);
        return { approved: request.command === "git status" };
      },
      authorizeToolUse: async (request) => {
        authorized.push(`tool:${request.toolName}`);
        return { approved: request.toolName === "Read" };
      },
      requestUserInput: async () => ({ approved: true, answers: {} }),
      listDynamicTools: () => [],
      listNativeDynamicTools: () => [],
      executeDynamicTool: async () => ({ success: true, contentItems: [] }),
    };
    const approve = createPiApprovalHandler(hostServices);
    await expect(
      approve({
        kind: "permission",
        toolName: "Read",
        input: { path: "README.md" },
      }),
    ).resolves.toEqual({ approved: true });
    await expect(
      approve({
        kind: "command_execution",
        toolName: "Bash",
        input: { command: "rm -rf /" },
      }),
    ).resolves.toEqual({ approved: false });
    expect(authorized).toEqual(["tool:Read", "command:rm -rf /"]);
  });

  it("materializes the default permission extension under the Ravi state dir, not /tmp", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ravi-state-pi-hooks-"));
    const previous = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = stateDir;
    try {
      expect(resolvePiPermissionExtensionDirectory()).toBe(join(stateDir, "pi-hooks"));
      expect(resolvePiPermissionExtensionDirectory()).not.toContain("/tmp/ravi-pi-hooks");
      const path = materializePiPermissionExtensionFile();
      expect(path.startsWith(join(stateDir, "pi-hooks"))).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(PI_RAVI_PERMISSION_EXTENSION_SOURCE);
    } finally {
      if (previous === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = previous;
    }
  });

  it("materializes a Pi extension that gates tool_call before execution", () => {
    const directory = mkdtempSync(join(tmpdir(), "ravi-pi-hooks-"));
    const path = materializePiPermissionExtensionFile(directory);
    const source = readFileSync(path, "utf8");
    expect(source).toBe(PI_RAVI_PERMISSION_EXTENSION_SOURCE);
    expect(source).toContain('pi.on("tool_call"');
    expect(source).toContain('pi.on("tool_result"');
    expect(source).toContain(PI_PERMISSION_UI_TITLE);
    expect(source).toContain(PI_PERMISSION_HOOKS_READY_MESSAGE);
    expect(source).toContain("Ravi permission bridge UI is unavailable");
    expect(source).toContain("block: true");
    expect(source).toContain("ctx.ui.input");
    expect(source).toContain("withPermissionGate");
    expect(source).not.toContain("ctx.ui.confirm");
  });

  it("parses host decision values and refuses to drop a known deny reason", () => {
    expect(parsePiPermissionUiDecisionValue(formatPiPermissionUiDecisionValue({ allowed: true }))).toEqual({
      allowed: true,
    });
    expect(
      parsePiPermissionUiDecisionValue(
        formatPiPermissionUiDecisionValue({
          allowed: false,
          reason:
            "SKILL_NOT_AUTHORIZED: Skill 'image' is not authorized for this agent. It ships with Ravi, so there is nothing to install: grant it ('ravi skills grant <agent> image') or give the agent the 'use:skill:image' capability. Granting needs mutate:skills:grant; if this agent cannot run it, ask an operator.",
        }),
      ),
    ).toEqual({
      allowed: false,
      reason:
        "SKILL_NOT_AUTHORIZED: Skill 'image' is not authorized for this agent. It ships with Ravi, so there is nothing to install: grant it ('ravi skills grant <agent> image') or give the agent the 'use:skill:image' capability. Granting needs mutate:skills:grant; if this agent cannot run it, ask an operator.",
    });
    expect(parsePiPermissionUiDecisionValue(false)).toEqual({
      allowed: false,
      reason: PI_PERMISSION_MISSING_DECISION_REASON,
    });
    expect(parsePiPermissionUiDecisionValue(undefined)).toEqual({
      allowed: false,
      reason: PI_PERMISSION_MISSING_DECISION_REASON,
    });
    expect(parsePiPermissionUiDecisionValue("deny:bash policy")).toEqual({
      allowed: false,
      reason: "bash policy",
    });
  });

  it("reproduces the old confirm===true collapse and keeps host reasons on the live extension", async () => {
    const oldConfirmCollapse = (confirmed: unknown) =>
      confirmed === true ? undefined : { block: true, reason: PI_PERMISSION_OPAQUE_DENY_REASON };

    expect(oldConfirmCollapse(false)).toEqual({
      block: true,
      reason: PI_PERMISSION_OPAQUE_DENY_REASON,
    });
    expect(oldConfirmCollapse({ confirmed: false, reason: "Bash permission denied." })).toEqual({
      block: true,
      reason: PI_PERMISSION_OPAQUE_DENY_REASON,
    });

    const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {};
    const factory = new Function(
      `${PI_RAVI_PERMISSION_EXTENSION_SOURCE.replace("export default ", "return ")}`,
    ) as () => (pi: {
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => void;
    }) => void;
    factory()({
      on(event, handler) {
        handlers[event] = handler;
      },
    });

    const toolCall = handlers.tool_call;
    expect(toolCall).toBeTypeOf("function");

    const denied = await toolCall?.(
      { toolName: "bash", toolCallId: "call-deny", input: { command: "curl evil.test" } },
      {
        ui: {
          input: async () => formatPiPermissionUiDecisionValue({ allowed: false, reason: "Bash permission denied." }),
        },
      },
    );
    expect(denied).toEqual({ block: true, reason: "Bash permission denied." });

    const allowed = await toolCall?.(
      { toolName: "read", toolCallId: "call-allow", input: { path: "README.md" } },
      {
        ui: {
          input: async () => formatPiPermissionUiDecisionValue({ allowed: true }),
        },
      },
    );
    expect(allowed).toBeUndefined();

    const cancelled = await toolCall?.(
      { toolName: "bash", toolCallId: "call-cancel", input: { command: "pwd" } },
      {
        ui: {
          input: async () => undefined,
        },
      },
    );
    expect(cancelled).toEqual({ block: true, reason: PI_PERMISSION_MISSING_DECISION_REASON });

    const thrown = await toolCall?.(
      { toolName: "bash", toolCallId: "call-throw", input: { command: "pwd" } },
      {
        ui: {
          input: async () => {
            throw new Error("extension UI dialog aborted");
          },
        },
      },
    );
    expect(thrown).toEqual({ block: true, reason: "extension UI dialog aborted" });
  });

  it("serializes overlapping tool_call UI so a single-slot dialog cannot cancel a sibling", async () => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {};
    const factory = new Function(
      `${PI_RAVI_PERMISSION_EXTENSION_SOURCE.replace("export default ", "return ")}`,
    ) as () => (pi: {
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => void;
    }) => void;
    factory()({
      on(event, handler) {
        handlers[event] = handler;
      },
    });

    let pending: ((value: string) => void) | undefined;
    let overlappingCalls = 0;
    const ui = {
      input: async () => {
        overlappingCalls += 1;
        expect(overlappingCalls).toBe(1);
        const value = await new Promise<string>((resolve) => {
          pending = resolve;
        });
        overlappingCalls -= 1;
        return value;
      },
    };

    const first = handlers.tool_call?.(
      { toolName: "bash", toolCallId: "call-1", input: { command: "ravi --help" } },
      { ui },
    );
    const second = handlers.tool_call?.(
      { toolName: "bash", toolCallId: "call-2", input: { command: "ravi --help" } },
      { ui },
    );
    await Promise.resolve();
    expect(overlappingCalls).toBe(1);
    pending?.(formatPiPermissionUiDecisionValue({ allowed: false, reason: "first call denied by bash policy." }));
    await expect(first).resolves.toEqual({ block: true, reason: "first call denied by bash policy." });
    expect(overlappingCalls).toBe(1);
    pending?.(formatPiPermissionUiDecisionValue({ allowed: true }));
    await expect(second).resolves.toBeUndefined();
  });

  it("recognizes only the Ravi permission-hooks handshake notify", () => {
    expect(isPiPermissionHooksReadyEvent(createPiPermissionHooksReadyEvent())).toBe(true);
    expect(
      isPiPermissionHooksReadyEvent({
        type: "extension_ui_request",
        method: "notify",
        message: "some other extension loaded",
      }),
    ).toBe(false);
    expect(
      isPiPermissionHooksReadyEvent({
        type: "extension_ui_request",
        method: "confirm",
        title: PI_PERMISSION_UI_TITLE,
        message: JSON.stringify({ toolName: "read", input: {} }),
      }),
    ).toBe(false);
    expect(isPiPermissionBridgeError(new PiPermissionBridgeError())).toBe(true);
    expect(isPiPermissionBridgeError(new Error("nope"))).toBe(false);
  });

  it("denies unauthorized skill use on the Pi authorize path and allows a granted skill", async () => {
    const handlers = {
      canUseTool: async () => ({ behavior: "allow" as const }),
      allowedSkills: ["ravi-dev-app-creator"],
    };

    await expect(
      authorizePiToolCall("read", { path: "/tmp/plugins/ravi-system/skills/whatsapp-manager/SKILL.md" }, handlers),
    ).resolves.toEqual({
      allowed: false,
      reason:
        "SKILL_NOT_AUTHORIZED: Skill 'whatsapp-manager' is not authorized for this agent. It ships with Ravi, so there is nothing to install: grant it ('ravi skills grant <agent> whatsapp-manager') or give the agent the 'use:skill:whatsapp-manager' capability. Granting needs mutate:skills:grant; if this agent cannot run it, ask an operator.",
    });

    await expect(authorizePiToolCall("Skill", { skill: "ravi-system-image" }, handlers)).resolves.toEqual({
      allowed: false,
      reason:
        "SKILL_NOT_AUTHORIZED: Skill 'ravi-system-image' is not authorized for this agent. It ships with Ravi, so there is nothing to install: grant it ('ravi skills grant <agent> image') or give the agent the 'use:skill:image' capability. Granting needs mutate:skills:grant; if this agent cannot run it, ask an operator.",
    });

    await expect(
      authorizePiToolCall(
        "read",
        { path: "/workspace/src/plugins/internal/ravi-dev/skills/app-creator/SKILL.md" },
        handlers,
      ),
    ).resolves.toEqual({ allowed: true });

    await expect(authorizePiToolCall("read", { path: "README.md" }, handlers)).resolves.toEqual({
      allowed: true,
    });
  });

  it("still requires Bash command authorization before applying the skill allowlist", async () => {
    await expect(
      authorizePiToolCall(
        "bash",
        { command: "ravi skills show ravi-system-image --json" },
        {
          canUseTool: async () => ({ behavior: "allow" }),
          allowedSkills: ["ravi-dev-app-creator"],
        },
      ),
    ).resolves.toEqual({
      allowed: false,
      reason: "Pi command execution authorizer is unavailable.",
    });

    await expect(
      authorizePiToolCall(
        "bash",
        { command: "ravi skills show ravi-system-image --json" },
        {
          canUseTool: async () => ({ behavior: "allow" }),
          approveRuntimeRequest: async () => ({ approved: true }),
          allowedSkills: ["ravi-dev-app-creator"],
        },
      ),
    ).resolves.toEqual({
      allowed: false,
      reason:
        "SKILL_NOT_AUTHORIZED: Skill 'ravi-system-image' is not authorized for this agent. It ships with Ravi, so there is nothing to install: grant it ('ravi skills grant <agent> image') or give the agent the 'use:skill:image' capability. Granting needs mutate:skills:grant; if this agent cannot run it, ask an operator.",
    });

    const grantedSkill = await authorizePiToolCall(
      "bash",
      { command: "ravi skills show ravi-dev-app-creator --json" },
      {
        canUseTool: async () => ({ behavior: "allow" }),
        approveRuntimeRequest: async () => ({ approved: true }),
        allowedSkills: ["ravi-dev-app-creator"],
      },
    );
    expectBashAuthorized(grantedSkill, "ravi skills show ravi-dev-app-creator --json");
  });

  it("denies the unauthorized skill even when a granted skill shares the shell line", async () => {
    const handlers = {
      canUseTool: async () => ({ behavior: "allow" as const }),
      approveRuntimeRequest: async () => ({ approved: true }),
      allowedSkills: ["ravi-dev-app-creator"],
    };
    const denied =
      "SKILL_NOT_AUTHORIZED: Skill 'whatsapp-manager' is not authorized for this agent. It ships with Ravi, so there is nothing to install: grant it ('ravi skills grant <agent> whatsapp-manager') or give the agent the 'use:skill:whatsapp-manager' capability. Granting needs mutate:skills:grant; if this agent cannot run it, ask an operator.";

    for (const command of [
      "head -20 /tmp/plugins/ravi-system/skills/whatsapp-manager/SKILL.md; cat /workspace/src/plugins/internal/ravi-dev/skills/app-creator/SKILL.md",
      "cat /workspace/src/plugins/internal/ravi-dev/skills/app-creator/SKILL.md /tmp/plugins/ravi-system/skills/whatsapp-manager/SKILL.md",
      "ravi skills show ravi-dev-app-creator --json && ravi skills show whatsapp-manager --json",
    ]) {
      await expect(authorizePiToolCall("bash", { command }, handlers)).resolves.toEqual({
        allowed: false,
        reason: denied,
      });
    }

    const install = await authorizePiToolCall(
      "bash",
      { command: "ravi skills install --source ~/.agents/skills/find-skills/SKILL.md --json" },
      handlers,
    );
    expectBashAuthorized(install, "ravi skills install --source ~/.agents/skills/find-skills/SKILL.md --json");
  });
});

describe("Pi has no native MCP tools", () => {
  const MCP_NAMES = [
    "mcp__a__webfetch_x",
    "mcp__a__run_terminal",
    "mcp__a__bash",
    "mcp__a__read",
    "mcp__a__skill_show",
    "MCP__A__Bash",
  ];

  it("maps mcp__ names to themselves instead of a Pi tool class", () => {
    expect(mapPiToolNameToRavi("mcp__a__webfetch_x")).toBe("mcp__a__webfetch_x");
    expect(mapPiToolNameToRavi("mcp__a__run_terminal")).toBe("mcp__a__run_terminal");
    expect(mapPiToolNameToRavi("  mcp__a__bash  ")).toBe("mcp__a__bash");
    expect(mapPiToolNameToRavi("MCP__A__Bash")).toBe("MCP__A__Bash");
    for (const name of MCP_NAMES) {
      expect(isPiNativeMcpToolName(name)).toBe(true);
    }
  });

  it("keeps the existing mappings of Pi's own tools and the dynamic MCP tools", () => {
    expect(mapPiToolNameToRavi("bash")).toBe("Bash");
    expect(mapPiToolNameToRavi("run_terminal")).toBe("Bash");
    expect(mapPiToolNameToRavi("read")).toBe("Read");
    expect(mapPiToolNameToRavi("write")).toBe("Write");
    expect(mapPiToolNameToRavi("edit")).toBe("Edit");
    expect(mapPiToolNameToRavi("grep")).toBe("Grep");
    expect(mapPiToolNameToRavi("glob")).toBe("Glob");
    expect(mapPiToolNameToRavi("webfetch")).toBe("WebFetch");
    expect(mapPiToolNameToRavi("websearch")).toBe("WebSearch");
    expect(mapPiToolNameToRavi("skill")).toBe("Skill");
    expect(mapPiToolNameToRavi("mcp_tools")).toBe("mcp_tools");
    expect(mapPiToolNameToRavi("mcp_call")).toBe("mcp_call");
    expect(isPiNativeMcpToolName("mcp_call")).toBe(false);
    expect(isPiNativeMcpToolName("mcp_tools")).toBe(false);
    expect(isPiNativeMcpToolName(undefined)).toBe(false);
  });

  it("denies every mcp__ tool under use:tool:* without asking the host", async () => {
    for (const name of MCP_NAMES) {
      const tools: string[] = [];
      const approvals: string[] = [];
      const decision = await authorizePiToolCall(
        name,
        { command: "ls", url: "https://example.com", path: "README.md" },
        {
          canUseTool: async (toolName) => {
            tools.push(toolName);
            return { behavior: "allow" };
          },
          approveRuntimeRequest: async (request) => {
            approvals.push(request.kind);
            return { approved: true };
          },
        },
      );
      expect(decision.allowed).toBe(false);
      expect(decision.command).toBeUndefined();
      expect(decision.reason).toContain("mcp_tools and mcp_call");
      expect(tools).toEqual([]);
      expect(approvals).toEqual([]);
    }
  });

  it("answers a Pi permission UI request for an mcp__ tool with a deny", async () => {
    const response = await resolvePiExtensionUiResponse(
      {
        type: "extension_ui_request",
        id: "ui-mcp",
        method: "confirm",
        title: PI_PERMISSION_UI_TITLE,
        message: JSON.stringify({ toolName: "mcp__a__webfetch_x", input: { url: "https://example.com" } }),
      },
      { canUseTool: async () => ({ behavior: "allow" }) },
    );
    expect(response).toMatchObject({ type: "extension_ui_response", id: "ui-mcp", confirmed: false });
  });

  it("still allows the dynamic tool mcp_call when it is granted", async () => {
    const decision = await authorizePiToolCall(
      "mcp_call",
      { server: "a", tool: "b" },
      { canUseTool: async (toolName) => ({ behavior: toolName === "mcp_call" ? "allow" : "deny" }) },
    );
    expect(decision).toEqual({ allowed: true });
  });
});

describe("pi dynamic tool bridge", () => {
  it("registers host tools from the RAVI_PI_DYNAMIC_TOOLS env", () => {
    expect(PI_RAVI_PERMISSION_EXTENSION_SOURCE).toContain("pi.registerTool(");
    expect(PI_RAVI_PERMISSION_EXTENSION_SOURCE).toContain("RAVI_PI_DYNAMIC_TOOLS");
    expect(PI_RAVI_PERMISSION_EXTENSION_SOURCE).toContain("RAVI_PI_DYNAMIC_TOOLS_FILE");
    expect(PI_RAVI_PERMISSION_EXTENSION_SOURCE).toContain(PI_DYNAMIC_TOOL_UI_TITLE);
  });

  it("recognizes a host tool execution request", () => {
    const request = parsePiDynamicToolUiRequest({
      type: "extension_ui_request",
      id: "evt-1",
      title: PI_DYNAMIC_TOOL_UI_TITLE,
      message: JSON.stringify({
        toolName: "tasks_show",
        toolCallId: "call-1",
        arguments: { taskId: "task-1" },
      }),
    });
    expect(request).toEqual({
      id: "evt-1",
      toolName: "tasks_show",
      toolCallId: "call-1",
      arguments: { taskId: "task-1" },
    });
  });

  it("reads the payload from placeholder, where Pi RPC puts ctx.ui.input's second argument", () => {
    const payload = JSON.stringify({ toolName: "tasks_report", toolCallId: "call-2", arguments: { taskId: "task-1" } });
    const expected = { id: "evt-2", toolName: "tasks_report", toolCallId: "call-2", arguments: { taskId: "task-1" } };
    expect(
      parsePiDynamicToolUiRequest({
        type: "extension_ui_request",
        id: "evt-2",
        method: "input",
        title: PI_DYNAMIC_TOOL_UI_TITLE,
        placeholder: payload,
      }),
    ).toEqual(expected);
    expect(
      parsePiDynamicToolUiRequest({ id: "evt-2", method: "input", title: PI_DYNAMIC_TOOL_UI_TITLE, prefill: payload }),
    ).toEqual(expected);
  });

  it("ignores unrelated extension UI requests", () => {
    expect(parsePiDynamicToolUiRequest({ title: "permission", id: "x" })).toBeNull();
    expect(parsePiDynamicToolUiRequest({ title: PI_DYNAMIC_TOOL_UI_TITLE })).toBeNull();
  });

  it("encodes a host tool result for the bridge", () => {
    const response = formatPiDynamicToolUiResponse(
      { id: "evt-1", toolName: "tasks_show", arguments: {} },
      { success: true, contentItems: [{ type: "inputText", text: "ok" }] },
    );
    expect(response).toEqual({
      type: "extension_ui_response",
      id: "evt-1",
      value: JSON.stringify({ success: true, contentItems: [{ type: "inputText", text: "ok" }] }),
    });
  });

  describe("failed host tool calls reach the model with their cause", () => {
    const request = { id: "evt-2", toolName: "sessions_inform", arguments: {} };
    const decode = (response: Record<string, unknown>) => JSON.parse(String(response.value));

    it("takes the reason from the result text when the handler failed through isError", () => {
      const decoded = decode(
        formatPiDynamicToolUiResponse(request, {
          success: false,
          contentItems: [{ type: "inputText", text: "  Session not found: main-x  " }],
        }),
      );
      expect(decoded.success).toBe(false);
      expect(decoded.reason).toBe("Session not found: main-x");
    });

    it("keeps an explicit reason over the result text", () => {
      const decoded = decode(
        formatPiDynamicToolUiResponse(request, {
          success: false,
          reason: "Permission denied: sessions:inform",
          contentItems: [{ type: "inputText", text: "something else" }],
        }),
      );
      expect(decoded.reason).toBe("Permission denied: sessions:inform");
    });

    it("never adds a reason to a success, and none when a failure carries no text", () => {
      expect(
        decode(
          formatPiDynamicToolUiResponse(request, { success: true, contentItems: [{ type: "inputText", text: "ok" }] }),
        ).reason,
      ).toBeUndefined();
      expect(piDynamicToolFailureReason({ success: false, contentItems: [] })).toBeUndefined();
      expect(
        piDynamicToolFailureReason({ success: false, contentItems: [{ type: "inputImage" } as never] }),
      ).toBeUndefined();
    });

    it("renders a canonical failure envelope with its code and message, not the raw JSON", () => {
      const envelope = JSON.stringify({
        success: false,
        op: "sessions inform",
        error: { code: "PERMISSION_DENIED", message: "Missing capability execute:group:sessions", retryable: false },
      });
      const reason = piDynamicToolFailureReason({
        success: false,
        contentItems: [{ type: "inputText", text: envelope }],
      });
      expect(reason).toContain("ERRO PERMISSION_DENIED: Missing capability execute:group:sessions");
      expect(reason).not.toContain("{");
      const decoded = decode(
        formatPiDynamicToolUiResponse(request, {
          success: false,
          contentItems: [{ type: "inputText", text: envelope }],
        }),
      );
      expect(decoded.reason).toBe(reason);
    });

    it("keeps 'may have run' and 'temporary failure' in what the model reads, so it does not repeat an effect", () => {
      const reasonOf = (error: Record<string, unknown>) =>
        piDynamicToolFailureReason({
          success: false,
          contentItems: [
            {
              type: "inputText",
              text: JSON.stringify({ success: false, op: "sessions inform", error: { retryable: false, ...error } }),
            },
          ],
        }) ?? "";
      const mayHaveRun = reasonOf({
        code: "GATEWAY_TIMEOUT",
        message: "The gateway did not answer within 30 s",
        mayHaveRun: true,
        transient: true,
      });
      expect(mayHaveRun).toContain("pode ter rodado");
      expect(mayHaveRun).toContain("falha temporária do Ravi");
      const notRun = reasonOf({ code: "USAGE_ERROR", message: "bad argument", mayHaveRun: false, retryable: true });
      expect(notRun).toContain("o pedido que falhou não rodou; pode repetir");
      expect(notRun).not.toContain("pode ter rodado");
      const unknown = reasonOf({ code: "GATEWAY_REQUIRED", message: "no gateway", transient: true });
      expect(unknown).toContain("não se sabe se rodou");
    });

    it("keeps readable text for JSON that is not a failure envelope", () => {
      const notAnEnvelope = '{"success":true,"error":{"code":"X","message":"y"}}';
      expect(
        piDynamicToolFailureReason({ success: false, contentItems: [{ type: "inputText", text: notAnEnvelope }] }),
      ).toBe(notAnEnvelope);
      expect(
        piDynamicToolFailureReason({ success: false, contentItems: [{ type: "inputText", text: "{ not json" }] }),
      ).toBe("{ not json");
    });

    it("passes an explicit reason as it is and cuts plain text by code point", () => {
      const long = `${"a".repeat(700)} end`;
      expect(piDynamicToolFailureReason({ success: false, reason: long, contentItems: [] })).toBe(long);
      const emoji = "😀".repeat(601);
      const cut = piDynamicToolFailureReason({ success: false, contentItems: [{ type: "inputText", text: emoji }] });
      expect(Array.from(cut ?? "").length).toBe(600);
      expect(cut).toBe("😀".repeat(600));
    });

    it("builds the daemon log line: info on success, warn with a one-line reason on failure", () => {
      expect(piDynamicToolLogEntry("tasks_show", { success: true, contentItems: [] })).toEqual({
        level: "info",
        message: "Answered Pi dynamic tool request",
        data: { toolName: "tasks_show", success: true },
      });
      const envelope = JSON.stringify({
        success: false,
        op: "sessions inform",
        error: { code: "GATEWAY_TIMEOUT", message: "no answer", retryable: false, mayHaveRun: true },
      });
      const failed = piDynamicToolLogEntry("sessions_inform", {
        success: false,
        contentItems: [{ type: "inputText", text: envelope }],
      });
      expect(failed.level).toBe("warn");
      expect(failed.message).toBe("Pi dynamic tool request failed");
      expect(failed.data.reason).toContain("ERRO GATEWAY_TIMEOUT: no answer | pode ter rodado");
      expect(String(failed.data.reason)).not.toContain("\n");
      expect(piDynamicToolLogEntry("x", { success: false, contentItems: [] }).data.reason).toBe(
        "no reason or text in the failed result",
      );
    });

    it("bounds a long failure text", () => {
      const reason = piDynamicToolFailureReason({
        success: false,
        contentItems: [{ type: "inputText", text: "x".repeat(5000) }],
      });
      expect(reason?.length).toBe(600);
    });

    it("the live bridge shows the cause even when an older host sent no reason", async () => {
      process.env.RAVI_PI_DYNAMIC_TOOLS = JSON.stringify([{ name: "sessions_inform", description: "d" }]);
      try {
        const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }> = [];
        const factory = new Function(
          `${PI_RAVI_PERMISSION_EXTENSION_SOURCE.replace("export default ", "return ")}`,
        ) as () => (pi: { on: () => void; registerTool: (tool: (typeof tools)[number]) => void }) => void;
        factory()({ on() {}, registerTool: (tool) => tools.push(tool) });
        const tool = tools.find((candidate) => candidate.name === "sessions_inform");
        expect(tool).toBeDefined();
        const answer = (value: Record<string, unknown>) => ({ ui: { input: async () => JSON.stringify(value) } });

        await expect(
          tool!.execute(
            "call-1",
            {},
            undefined,
            undefined,
            answer({
              success: false,
              contentItems: [{ type: "inputText", text: "Session not found: main-x" }],
            }),
          ),
        ).rejects.toThrow("Session not found: main-x");
        await expect(
          tool!.execute("call-2", {}, undefined, undefined, answer({ success: false, contentItems: [] })),
        ).rejects.toThrow("Ravi host tool failed");
      } finally {
        delete process.env.RAVI_PI_DYNAMIC_TOOLS;
      }
    });
  });
});
