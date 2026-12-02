import { describe, expect, it } from "bun:test";
import { SQLITE_CAPACITY_USER_MESSAGE } from "../db/write-retry.js";
import { RuntimeCredentialUnavailableError } from "./credential-unavailable.js";
import {
  formatUserFacingTurnFailure,
  isOpenToolsTurnFailure,
  isProviderUnavailableChatText,
  isRecoverableOpenToolsOrInterruptFailure,
  operatorRuntimeFailureDetail,
  PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
  PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE,
  publicRuntimeFailureDetail,
  shouldEmitUserFacingTurnFailure,
} from "./public-failure.js";

describe("public runtime failures", () => {
  it("hides filesystem errors and local paths", () => {
    const raw = "ENOENT: no such file or directory, scandir '/Users/luis/.cache/ravi/plugins/ravi-system/skills/slack'";
    const formatted = formatUserFacingTurnFailure(raw);

    expect(formatted).toBe(
      "Error: The agent could not complete this request because of an internal runtime error. Please try again.",
    );
    expect(formatted).not.toContain("ENOENT");
    expect(formatted).not.toContain("scandir");
    expect(formatted).not.toContain("/Users/luis");
  });

  it.each([
    "TypeError: handler is not a function",
    "ReferenceError: runtimeState is not defined",
    "Could not read file:///private/tmp/ravi/config.json",
    "Failed while loading path=/workspace/ravi/runtime/config.json",
    "Failed while loading `/tmp`",
    "Failed while loading /nix/store/abc123-ravi/runtime.json",
    "Failed while loading ~/ravi/main/AGENTS.md",
    "EACCES: permission denied, open 'C:\\Users\\Luis\\secret.txt'",
    "Failed while loading C:/custom/ravi/config.json",
    "Failed while loading \\\\fileserver\\private\\config.json",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package ravi-system",
    "Internal plugin ravi-system is missing its manifest",
    "Cannot read properties of undefined (reading 'path')",
    "runtimeState is not defined",
    "Maximum call stack size exceeded",
    "Cannot find module ravi-system",
    "request failed with token=secret-token-value",
    "request failed with xoxb-1234567890-abcdefghij",
    "request failed with xapp-1234567890-abcdefghij",
    "request failed with github_pat_1234567890abcdefghij",
    "request failed with AIzaSyA1234567890abcdefghijklmno",
    "request failed with eyJabcdefghij.eyJabcdefghij.signature123",
    "database failed at postgresql://admin:secret@db.internal/ravi",
    "request failed at https://admin:secret@example.com/private",
    "AWS_SECRET_ACCESS_KEY=secret-value",
    "AWS_SESSION_TOKEN=session-token-value",
    "request failed at https://example.com/callback?auth=secret-value",
    'Config invalid: {"password":"hunter2","host":"db"}',
    'Config invalid: {"token":"secret-token-value"}',
    'Config invalid: {"apiKey":"secret-api-key-value"}',
    "Request failed with Authorization: Basic dXNlcjpzdXBlcnNlY3JldA==",
    "SQLiteError: out of memory",
    "out of memory",
    "SQLITE_NOMEM",
    "SQLITE_FULL: database or disk is full",
    "database or disk is full",
    "disk I/O error",
    "database is locked",
    "database disk image is malformed",
    "unable to open database file",
    "no such table: session_goals",
    "UNIQUE constraint failed: session_goals.session_key",
  ])("hides technical or sensitive detail: %s", (raw) => {
    expect(publicRuntimeFailureDetail(raw)).toBe(
      "The agent could not complete this request because of an internal runtime error. Please try again.",
    );
  });

  it.each([
    "No managed runtime credential could be resolved for provider claude model opus. Rejected credentials: acme-claude-credential: agent_not_allowed.",
    "Error: No managed runtime credential could be resolved for provider codex. Rejected credentials: ops-codex: status:disabled; backup-codex: cooldown.",
    "No managed runtime credential could be resolved for provider claude.",
  ])("hides managed credential resolution detail: %s", (raw) => {
    const formatted = formatUserFacingTurnFailure(raw);

    expect(formatted).toBe(
      "Error: The agent could not start because no model credential is available for it. Please contact the operator.",
    );
    expect(formatted).not.toContain("acme-claude-credential");
    expect(formatted).not.toContain("agent_not_allowed");
    expect(formatted).not.toContain("status:disabled");
    expect(formatted).not.toContain("Rejected credentials");
  });

  it("tells chat the pool outage of a typed credential failure, still without labels", () => {
    const now = Date.now();
    const error = new RuntimeCredentialUnavailableError({
      message:
        "No managed runtime credential could be resolved for provider claude model sonnet. Rejected credentials: claude-oauth-luis: status:exhausted.",
      selection: { runtimeProvider: "claude", model: "sonnet" },
      outage: { kind: "usage_limit", since: now - 36 * 60_000 },
      now,
    });
    const formatted = formatUserFacingTurnFailure(error);
    expect(formatted).toBe(
      "Error: The agent could not start because every model credential it can use has reached its usage limit (for 36 min). Please contact the operator.",
    );
    expect(formatted).not.toContain("claude-oauth-luis");
  });

  it.each([
    "Claude provider error (rate_limit): You're out of extra usage · resets Aug 24 at 6am (America/Sao_Paulo)",
    "Claude provider error (authentication_failed): Invalid API key · Fix external API key",
    "Claude provider error (oauth_org_not_allowed)",
    "Claude provider error (account_on_hold): Your account is on hold",
    "Claude provider error (billing_error): Credit balance is too low",
    "Claude provider error (overloaded): API Error: 529 Overloaded",
    "Claude provider error (http_429): You're out of extra usage",
    "Claude provider error (http_401): OAuth token has expired",
    "Claude provider error (http_403): Your organization does not have access to Claude",
    "Claude provider error (http_403): Request not allowed",
    "You're out of extra usage · resets Aug 24 at 6am",
    "Invalid API key · Please run /login",
  ])("hides provider account and quota detail: %s", (raw) => {
    expect(formatUserFacingTurnFailure(raw)).toBe(
      "Error: The agent is temporarily unavailable. Please try again later.",
    );
  });

  it.each([
    "Error: Connection error.",
    "Connection error.",
    "read ECONNRESET",
    "socket hang up",
    "connect ETIMEDOUT 1.2.3.4:443",
    "fetch failed",
    "network error",
  ])("maps provider transport drops to an honest unavailable message: %s", (raw) => {
    const formatted = formatUserFacingTurnFailure(raw);
    expect(formatted).toBe("Error: The agent is temporarily unavailable. Please try again later.");
    expect(formatted).not.toContain("Connection error");
  });

  it("recognizes only the mapped provider-unavailable chat text for coalescing", () => {
    expect(isProviderUnavailableChatText("Error: The agent is temporarily unavailable. Please try again later.")).toBe(
      true,
    );
    expect(isProviderUnavailableChatText("The agent is temporarily unavailable. Please try again later.")).toBe(true);
    expect(isProviderUnavailableChatText("Error: Connection error.")).toBe(false);
    expect(isProviderUnavailableChatText("oi, tudo bem?")).toBe(false);
  });

  it.each([
    "Claude provider error (http_403): Your credential does not have access to model claude-opus-x",
    "Claude provider error (http_403): This model is not available in your region",
    "Claude provider error (http_403): Requests from this region are not permitted",
  ])("gives an actionable message for model- or region-scoped 403 denials: %s", (raw) => {
    const formatted = formatUserFacingTurnFailure(raw);
    expect(formatted).toBe(
      "Error: The agent's model is not available for its credential or region. Please contact the operator.",
    );
    expect(formatted).not.toContain("claude-opus-x");
  });

  it("keeps non-account Claude provider errors visible", () => {
    expect(formatUserFacingTurnFailure("Claude provider error (model_not_found): Unknown model claude-x")).toBe(
      "Error: Claude provider error (model_not_found): Unknown model claude-x",
    );
  });

  it("never forwards raw bun:sqlite errors (SQLITE_NOMEM) to chat", () => {
    const sqliteError = Object.assign(new Error("out of memory"), {
      name: "SQLiteError",
      code: "SQLITE_NOMEM",
      errno: 7,
    });
    const formatted = formatUserFacingTurnFailure(sqliteError);

    expect(formatted).toBe(
      "Error: The agent could not complete this request because of an internal runtime error. Please try again.",
    );
    expect(formatted).not.toContain("SQLite");
    expect(formatted).not.toContain("out of memory");
  });

  it("keeps the curated sqlite capacity message user-visible", () => {
    expect(formatUserFacingTurnFailure(SQLITE_CAPACITY_USER_MESSAGE)).toBe(`Error: ${SQLITE_CAPACITY_USER_MESSAGE}`);
  });

  it("preserves actionable provider errors", () => {
    expect(formatUserFacingTurnFailure("Runtime provider requires full access for this agent.")).toBe(
      "Error: Runtime provider requires full access for this agent.",
    );
    expect(formatUserFacingTurnFailure("Usage limit reached. Try again after 14:30.")).toBe(
      "Error: Usage limit reached. Try again after 14:30.",
    );
    expect(formatUserFacingTurnFailure("See https://status.openai.com for updates.")).toBe(
      "Error: See https://status.openai.com for updates.",
    );
    expect(formatUserFacingTurnFailure("Provider says see /docs/auth for remediation.")).toBe(
      "Error: Provider says see /docs/auth for remediation.",
    );
    expect(formatUserFacingTurnFailure("Provider says path=/docs/auth for remediation.")).toBe(
      "Error: Provider says path=/docs/auth for remediation.",
    );
    expect(formatUserFacingTurnFailure("Account cannot call /v1/responses; verify access.")).toBe(
      "Error: Account cannot call /v1/responses; verify access.",
    );
    expect(formatUserFacingTurnFailure("RateLimitError: Usage limit reached. Try again later.")).toBe(
      "Error: RateLimitError: Usage limit reached. Try again later.",
    );
    expect(formatUserFacingTurnFailure("AuthenticationError: Sign in again to continue.")).toBe(
      "Error: AuthenticationError: Sign in again to continue.",
    );
    expect(formatUserFacingTurnFailure("PermissionError: This model requires organization verification.")).toBe(
      "Error: PermissionError: This model requires organization verification.",
    );
    expect(formatUserFacingTurnFailure("Organization acme is not defined for this account.")).toBe(
      "Error: Organization acme is not defined for this account.",
    );
  });

  it("hides OpenAI-compatible provider account failures behind a generic message", () => {
    expect(formatUserFacingTurnFailure("402 Insufficient Balance")).toBe(
      "Error: The agent is temporarily unavailable. Please try again later.",
    );
    expect(formatUserFacingTurnFailure("429 Rate limit reached for requests")).toBe(
      "Error: The agent is temporarily unavailable. Please try again later.",
    );
  });

  it("uses the Error subtype and hides non-string failures", () => {
    expect(publicRuntimeFailureDetail(new TypeError("handler failed"))).toBe(
      "The agent could not complete this request because of an internal runtime error. Please try again.",
    );
    expect(publicRuntimeFailureDetail({ message: "secret internal detail" })).toBe(
      "The agent could not complete this request because of an internal runtime error. Please try again.",
    );
  });

  it("never forwards native tracing output, Rust paths or exit diagnostics to chat", () => {
    const internal =
      "Error: The agent could not complete this request because of an internal runtime error. Please try again.";
    const threadId = "019a0000-1111-7222-8333-444455556666";
    const tracing =
      `\u001b[2m2026-10-23T14:53:40.282103Z\u001b[0m \u001b[33m WARN\u001b[0m ` +
      `\u001b[2mcodex_thread_store::local::live_writer\u001b[0m: failed to project durable rollout for ${threadId}: ` +
      `thread-store internal error: thread history projection for ${threadId} expected ordinal 2963, got 2962`;

    const formatted = formatUserFacingTurnFailure(tracing);
    expect(formatted).toBe(internal);
    expect(formatted).not.toContain("\u001b");
    expect(formatted).not.toContain(threadId);

    expect(formatUserFacingTurnFailure("ERROR codex_core::exec: sandbox denied")).toBe(internal);
    expect(formatUserFacingTurnFailure("panicked at codex_core::client: index out of bounds")).toBe(internal);
    expect(formatUserFacingTurnFailure("thread-store internal error: projection failed")).toBe(internal);
    expect(formatUserFacingTurnFailure("Codex CLI exited without a terminal event (code 1)")).toBe(internal);
    expect(formatUserFacingTurnFailure("Codex app-server connection closed without a terminal event")).toBe(internal);
    expect(formatUserFacingTurnFailure("codex websocket closed (code=1006, reason=n/a)")).toBe(internal);
  });

  it("strips control characters and redacts ids from failures that stay visible", () => {
    expect(formatUserFacingTurnFailure("\u001b[31mUsage limit reached.\u001b[0m Try again\u0007 later.")).toBe(
      "Error: Usage limit reached. Try again later.",
    );
    expect(
      formatUserFacingTurnFailure("Conversation 019a0000-1111-7222-8333-444455556666 is busy. Try again later."),
    ).toBe("Error: Conversation <id> is busy. Try again later.");
    expect(formatUserFacingTurnFailure("Usage\u0085 limit\u202E reached.\u2066 Try\u200F again later.")).toBe(
      "Error: Usage limit reached. Try again later.",
    );
  });

  it("avoids a duplicate Error prefix and bounds long details", () => {
    expect(formatUserFacingTurnFailure("Error: Error: retry later")).toBe("Error: retry later");

    const formatted = formatUserFacingTurnFailure("x".repeat(500));
    expect(formatted.startsWith("Error: ")).toBe(true);
    expect(formatted).toContain("... [truncated]");
    expect(formatted.length).toBeLessThanOrEqual(327);
  });

  it("keeps the post-tool recovery hint user-visible", () => {
    expect(formatUserFacingTurnFailure(PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE)).toBe(
      `Error: ${PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE}`,
    );
    expect(formatUserFacingTurnFailure(PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE)).toBe(
      `Error: ${PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE}`,
    );
  });

  it("classifies the open-tools recovery string without changing the formatter", () => {
    expect(isOpenToolsTurnFailure(PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE)).toBe(true);
    expect(isOpenToolsTurnFailure(`Error: ${PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE}`)).toBe(true);
    expect(isOpenToolsTurnFailure(PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE)).toBe(false);
    expect(isOpenToolsTurnFailure("Usage limit reached. Try again later.")).toBe(false);
  });

  it("classifies recoverable open-tools and interrupt-class failures for auto-recovery", () => {
    expect(
      isRecoverableOpenToolsOrInterruptFailure({
        error: PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE,
        recoverable: true,
      }),
    ).toBe(true);
    expect(
      isRecoverableOpenToolsOrInterruptFailure({
        error: "Codex turn failed: item.started without item.completed",
        recoverable: true,
        interrupted: true,
      }),
    ).toBe(true);
    expect(
      isRecoverableOpenToolsOrInterruptFailure({
        error: "request was aborted",
        recoverable: true,
        internalAbortReason: "recoverable_interrupt_failure",
      }),
    ).toBe(true);
    expect(
      isRecoverableOpenToolsOrInterruptFailure({
        error: PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
        recoverable: true,
      }),
    ).toBe(false);
    expect(
      isRecoverableOpenToolsOrInterruptFailure({
        error: PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE,
        recoverable: false,
      }),
    ).toBe(false);
    expect(
      isRecoverableOpenToolsOrInterruptFailure({
        error: "model unavailable",
        recoverable: false,
        interrupted: true,
      }),
    ).toBe(false);
  });

  it("omits recoverable open-tools and interrupt-class failures from chat delivery", () => {
    expect(
      shouldEmitUserFacingTurnFailure({
        error: PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE,
        recoverable: true,
      }),
    ).toBe(false);
    expect(
      shouldEmitUserFacingTurnFailure({
        error: "Codex turn failed: item.started without item.completed",
        recoverable: true,
        interrupted: true,
      }),
    ).toBe(false);
    expect(
      shouldEmitUserFacingTurnFailure({
        error: "request was aborted",
        recoverable: true,
        internalAbortReason: "recoverable_interrupt_failure",
      }),
    ).toBe(false);
    expect(
      shouldEmitUserFacingTurnFailure({
        error: PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
        recoverable: true,
      }),
    ).toBe(true);
    expect(
      shouldEmitUserFacingTurnFailure({
        error: "Usage limit reached. Try again later.",
        recoverable: true,
      }),
    ).toBe(true);
    expect(
      shouldEmitUserFacingTurnFailure({
        error: PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE,
        recoverable: false,
      }),
    ).toBe(true);
    expect(
      shouldEmitUserFacingTurnFailure({
        error: "model unavailable",
        recoverable: false,
        interrupted: true,
      }),
    ).toBe(true);
    expect(
      shouldEmitUserFacingTurnFailure({
        error: "request was aborted",
        recoverable: true,
        suppressedRecoverable: true,
      }),
    ).toBe(false);
  });
});

// 02/12/2026 error inventory, E4: `sessions send --wait`, the observer digest and the live state are
// read by agents and the operator, and they got the chat sentence ("temporarily unavailable") instead
// of the cause ("weekly limit, resets Dec 4"). They read operatorRuntimeFailureDetail now.
describe("operator runtime failure detail", () => {
  it.each([
    [
      "Claude provider error (rate_limit): You're out of extra usage · resets Dec 4 at 5pm (America/Sao_Paulo)",
      "temporarily unavailable",
    ],
    ["402 Insufficient Balance", "temporarily unavailable"],
    [
      "ENOENT: no such file or directory, scandir '/Users/luis/.cache/ravi/plugins/ravi-system/skills/slack'",
      "internal runtime error",
    ],
  ])("keeps the cause the chat sentence hides: %s", (raw, chatSentence) => {
    expect(publicRuntimeFailureDetail(raw)).toContain(chatSentence);
    expect(operatorRuntimeFailureDetail(raw)).toBe(raw);
    expect(operatorRuntimeFailureDetail(new Error(raw))).toBe(raw);
  });

  it("keeps a credential outage's operator text, not its chat sentence", () => {
    const now = Date.now();
    const error = new RuntimeCredentialUnavailableError({
      message: "No managed runtime credential could be resolved for provider claude model sonnet.",
      selection: { runtimeProvider: "claude", model: "sonnet" },
      outage: { kind: "usage_limit", since: now - 36 * 60_000 },
      now,
    });
    expect(operatorRuntimeFailureDetail(error)).toBe(
      "No managed runtime credential could be resolved for provider claude model sonnet.",
    );
    expect(operatorRuntimeFailureDetail(error)).not.toBe(publicRuntimeFailureDetail(error));
  });

  it("puts the cause chain on one line", () => {
    const error = new Error("turn failed", { cause: new Error("402 Insufficient Balance") });
    expect(operatorRuntimeFailureDetail(error)).toBe("turn failed; caused by: 402 Insufficient Balance");
  });

  it("still removes secrets", () => {
    const token = ["sk", "abcdefghijklmnopqrstuv"].join("-");
    const detail = operatorRuntimeFailureDetail(new Error(`provider failed: Authorization: Bearer ${token}`));
    expect(detail).toContain("provider failed");
    expect(detail).not.toContain(token);
  });

  it("strips control characters and bounds a long cause", () => {
    expect(operatorRuntimeFailureDetail("\u001b[31mprovider\u0007 down\u001b[0m")).toBe("provider down");
    const long = operatorRuntimeFailureDetail(`provider down: ${"step ".repeat(200)}`);
    expect(long.endsWith(" [truncated]")).toBe(true);
    expect(long.length).toBe(600 + " [truncated]".length);
  });

  it("says so when there is no cause at all", () => {
    expect(operatorRuntimeFailureDetail(undefined)).toBe("No error cause was supplied");
  });
});
