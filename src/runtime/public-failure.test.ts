import { describe, expect, it } from "bun:test";
import { SQLITE_CAPACITY_USER_MESSAGE } from "../db/write-retry.js";
import { RuntimeCredentialUnavailableError } from "./credential-unavailable.js";
import {
  formatUserFacingTurnFailure,
  hasProviderTextSignature,
  isOpenToolsTurnFailure,
  isProviderUnavailableChatText,
  isRecoverableOpenToolsOrInterruptFailure,
  operatorRuntimeFailureDetail,
  PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
  PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE,
  providerFailureStatus,
  publicRuntimeFailureDetail,
  shouldEmitUserFacingTurnFailure,
} from "./public-failure.js";
import { PERSON_FAILURE_PREFIX, PERSON_FAILURE_SENTENCES } from "./person-failure-sentence.js";

// What a person in a chat reads when a turn fails: Portuguese, a friendly reason and, when known,
// when the service comes back; never the provider's or the runtime's own text (decision
// dec_51454dff79b149eda3ea514ba4483c12, 02/12/2026).
const S = PERSON_FAILURE_SENTENCES;
const notice = (sentence: string) => `${PERSON_FAILURE_PREFIX}${sentence}`;
const NOW = Date.UTC(2026, 11, 2, 15, 0, 0);

describe("public runtime failures", () => {
  it("hides filesystem errors and local paths", () => {
    const raw = "ENOENT: no such file or directory, scandir '/Users/luis/.cache/ravi/plugins/ravi-system/skills/slack'";
    const formatted = formatUserFacingTurnFailure(raw);

    expect(formatted).toBe(notice(S.internal));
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
    expect(publicRuntimeFailureDetail(raw)).toBe(S.internal);
  });

  it.each([
    [
      "No managed runtime credential could be resolved for provider claude model opus. Rejected credentials: acme-claude-credential: agent_not_allowed.",
      S.accessUnavailable,
    ],
    [
      // A credential that comes back by itself decides, next to one that needs a person.
      "Error: No managed runtime credential could be resolved for provider codex. Rejected credentials: ops-codex: status:disabled; backup-codex: cooldown.",
      S.rateLimited,
    ],
    ["No managed runtime credential could be resolved for provider claude.", S.accessUnavailable],
    [
      "No managed runtime credential could be resolved for provider claude model sonnet. Rejected credentials: tf-1: status:exhausted; claude-oauth-luis: status:exhausted.",
      S.usageLimit,
    ],
    [
      "No managed runtime credential could be resolved for provider claude. Rejected credentials: tf-1: status:exhausted; acme: agent_not_allowed.",
      S.usageLimit,
    ],
    [
      "No managed runtime credential could be resolved for provider codex. Rejected credentials: ops-codex: cooldown.",
      S.rateLimited,
    ],
    [
      "No managed runtime credential could be resolved for provider claude. Rejected credentials: tf-1: status:needs_reauth.",
      S.accessBlocked,
    ],
    [
      "No managed runtime credential could be resolved for provider claude. Rejected credentials: tf-1: status:exhausted; tf-2: status:cooldown.",
      S.rateLimited,
    ],
    [
      "No managed runtime credential could be resolved for provider claude. Rejected credentials: tf-1: status:exhausted; tf-2: status:disabled.",
      S.usageLimit,
    ],
    [
      "No managed runtime credential could be resolved for provider claude. Rejected credentials: tf-1: status:disabled; tf-2: status:needs_reauth.",
      S.accessBlocked,
    ],
    [
      "No managed runtime credential could be resolved for provider claude. Rejected credentials: tf-1: status:paused_by_admin.",
      S.accessUnavailable,
    ],
  ])("says why no credential was usable, never which one: %s", (raw, sentence) => {
    const formatted = formatUserFacingTurnFailure(raw);

    expect(formatted).toBe(notice(sentence));
    for (const internal of ["acme", "ops-codex", "tf-1", "claude-oauth-luis", "status:", "Rejected credentials"]) {
      expect(formatted).not.toContain(internal);
    }
  });

  it("tells chat why the pool is empty and when it frees up, still without labels", () => {
    const error = new RuntimeCredentialUnavailableError({
      message:
        "No managed runtime credential could be resolved for provider claude model sonnet. Rejected credentials: claude-oauth-luis: status:exhausted.",
      selection: { runtimeProvider: "claude", model: "sonnet" },
      outage: { kind: "usage_limit", since: NOW - 36 * 60_000, nextRecheckAt: NOW + 2 * 60 * 60_000 },
      now: NOW,
    });
    const formatted = formatUserFacingTurnFailure(error);
    expect(formatted).toBe(
      notice("Atingi o limite de uso do serviço de IA. O limite deve ser renovado em cerca de 2 horas."),
    );
    expect(formatted).not.toContain("claude-oauth-luis");

    const unknownReset = new RuntimeCredentialUnavailableError({
      message: "No managed runtime credential could be resolved for provider claude model sonnet.",
      selection: { runtimeProvider: "claude", model: "sonnet" },
      outage: { kind: "usage_limit", since: NOW - 36 * 60_000 },
      now: NOW,
    });
    expect(formatUserFacingTurnFailure(unknownReset)).toBe(notice(S.usageLimit));
  });

  it.each([
    [
      "Claude provider error (rate_limit): You're out of extra usage · resets Dec 3 at 6am (America/Sao_Paulo)",
      "Atingi o limite de uso do serviço de IA. O limite deve ser renovado em cerca de 18 horas.",
    ],
    [
      "Claude provider error (rate_limit): You've hit your session limit · resets 5pm (America/Sao_Paulo)",
      "Atingi o limite de uso do serviço de IA. O limite deve ser renovado em cerca de 5 horas.",
    ],
    [
      "You're out of extra usage · resets Dec 3 at 6am (America/Sao_Paulo)",
      "Atingi o limite de uso do serviço de IA. O limite deve ser renovado em cerca de 18 horas.",
    ],
    ["Claude provider error (http_429): You're out of extra usage", S.usageLimit],
    ["Usage limit reached. Try again after 14:30.", S.usageLimit],
    ["RateLimitError: Usage limit reached. Try again later.", S.usageLimit],
    ["429 Rate limit reached for requests", S.rateLimited],
    ["402 Insufficient Balance", S.noCredit],
    ["Claude provider error (billing_error): Credit balance is too low", S.noCredit],
    ["Claude provider error (account_on_hold): Your account is on hold", S.accountProblem],
    ["Claude provider error (authentication_failed): Invalid API key · Fix external API key", S.accessBlocked],
    ["Claude provider error (oauth_org_not_allowed)", S.accessBlocked],
    ["Claude provider error (http_401): OAuth token has expired", S.accessBlocked],
    ["Claude provider error (http_403): Your organization does not have access to Claude", S.accessBlocked],
    ["Claude provider error (http_403): Request not allowed", S.accessBlocked],
    ["Invalid API key · Please run /login", S.accessBlocked],
    ["AuthenticationError: Sign in again to continue.", S.accessBlocked],
    ["PermissionError: This model requires organization verification.", S.modelUnavailable],
    ["Claude provider error (model_not_found): Unknown model claude-x", S.modelUnavailable],
    ["Claude provider error (overloaded): API Error: 529 Overloaded", S.providerUnavailable],
  ])("gives the reason, and when it comes back if known, for a provider failure: %s", (raw, sentence) => {
    const formatted = formatUserFacingTurnFailure(raw, NOW);
    expect(formatted).toBe(notice(sentence));
    // The provider's own words never reach the chat.
    expect(formatted).not.toMatch(/Claude|provider|Invalid API key|Insufficient|Rate limit|OAuth|model_not_found/);
  });

  it.each([
    "See https://status.openai.com for updates.",
    "Account cannot call /v1/responses; verify access.",
    "Claude provider error (unexpected_shape): no message",
    "api_error: unexpected upstream response shape",
  ])("never echoes a provider's text, and blames the AI service when the text carries its signature: %s", (raw) => {
    const formatted = formatUserFacingTurnFailure(raw);
    expect(formatted).toBe(notice(S.unknown));
  });

  // An unclassified failure with no provider signature is Ravi's own error, not the AI service's,
  // even when it says "provider", "account" or "organization" (review N2 of #1225).
  it.each([
    "Conversation 019a0000-1111-7222-8333-444455556666 is busy. Try again later.",
    "Error: Error: retry later",
    "[ede_diagnostic] result_type=user stop_reason=tool_use",
    "404 arquivos processados antes da falha",
    "Runtime provider requires full access for this agent.",
    "Provider says see /docs/auth for remediation.",
    "provider not configured for agent main",
    "account not found for contact c_123",
    "Organization acme is not defined for this account.",
    "organization policy denied the request",
    // Ravi's own outcome codes look like provider error types; they are not (review N1 of #1231).
    "usage_error: the command was called without its required argument",
    "safe_error: the turn ended before a reply",
    "x".repeat(500),
  ])("never echoes the runtime's own text, and calls it an internal error: %s", (raw) => {
    const formatted = formatUserFacingTurnFailure(raw);
    expect(formatted).toBe(notice(S.internal));
  });

  // Provider SDKs write the HTTP status first; ordinary text that starts with a number is not one.
  it.each([
    ["402 Insufficient Balance", 402],
    ["Error: 429 Too Many Requests", 429],
    ["429 status code (no body)", 429],
    ['529 {"type":"error","error":{"type":"overloaded_error"}}', 529],
    ["Claude provider error (http_401): OAuth token has expired", 401],
    ["upstream returned status code 503", 503],
    // Proxies and gateways write the reason phrase in lowercase (review N1 of #1225).
    ["503 upstream connect error or disconnect/reset before headers", 503],
    ["502 bad gateway", 502],
    ["504 gateway timeout", 504],
    ["404 arquivos processados antes da falha", undefined],
    // One common word after the number is not a reason phrase (review N2 of #1231).
    ["404 not found in registry for agent main", undefined],
    // Ordinary words count only as the whole reason, at the end or before a separator (review N2 of #1234).
    ["401 unauthorized", 401],
    ["403 forbidden: the token lacks the scope", 403],
    ["529 overloaded", 529],
    ["402 payment required.", 402],
    // ...also at the end of its line or before a JSON body, as a stack or a body follows it (review N1 of #1236).
    ["401 unauthorized\n    at fetch (x.js:1)", 401],
    ['401 unauthorized {"error":1}', 401],
    ["529 overloaded\nretry later", 529],
    ["403 forbidden\r\nVia: proxy", 403],
    ["401 unauthorized - invalid key", 401],
    // A line is the unit: the word alone on its line is the reason even when text follows (review N4 of #1236).
    ["403 forbidden\nthe user cannot open this file", 403],
    // A hyphen joined to the word makes another word (review N2 of #1236).
    ["403 forbidden-by-policy rule broke", undefined],
    ["403 forbidden words in text", undefined],
    ["529 overloaded queue drained before the retry", undefined],
    ["500 upstream failures recorded today", undefined],
    ["500 mensagens na fila", undefined],
  ])("reads the provider's HTTP status from its text: %s", (text, status) => {
    expect(providerFailureStatus(text)).toBe(status);
  });

  // Every provider error type in the closed list is a signature on its own; Ravi's own codes are not
  // (reviews N1 and N3 of #1234).
  it.each([
    "api_error",
    "overloaded_error",
    "rate_limit_error",
    "authentication_error",
    "invalid_request_error",
    "permission_error",
    "not_found_error",
    "billing_error",
    "server_error",
    "timeout_error",
    "api_connection_error",
    "request_too_large",
  ])("reads the provider error type %s as the provider's signature", (type) => {
    expect(hasProviderTextSignature(`${type}: opaque detail`)).toBe(true);
  });

  it.each(["usage_error", "safe_error", "handler_error", "schema_error"])(
    "does not read Ravi's own code %s as a provider's signature",
    (code) => {
      expect(hasProviderTextSignature(`${code}: opaque detail`)).toBe(false);
    },
  );

  // Only the operator reading alone (their own direct chat, the terminal) gets the cause.
  it("puts the operator's cause and turn under the sentence, and nothing for anyone else", () => {
    const raw = "ENOENT: no such file or directory, scandir '/Users/luis/.cache/ravi/plugins'";
    expect(formatUserFacingTurnFailure(raw, NOW)).toBe(notice(S.internal));
    expect(formatUserFacingTurnFailure(raw, NOW, { cause: raw, reference: "turn-42" })).toBe(
      `${notice(S.internal)}\nCausa: ${raw}\nTurno: turn-42`,
    );
    expect(formatUserFacingTurnFailure(raw, NOW, { cause: raw })).toBe(`${notice(S.internal)}\nCausa: ${raw}`);
    expect(formatUserFacingTurnFailure(raw, NOW, { cause: "" })).toBe(notice(S.internal));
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
    expect(formatted).toBe(notice(S.providerUnavailable));
    expect(formatted).not.toContain("Connection error");
  });

  it("recognizes only the mapped provider-unavailable chat text for coalescing", () => {
    expect(isProviderUnavailableChatText(notice(S.providerUnavailable))).toBe(true);
    expect(isProviderUnavailableChatText(S.providerUnavailable)).toBe(true);
    expect(isProviderUnavailableChatText(`Error: ${S.providerUnavailable}`)).toBe(true);
    expect(isProviderUnavailableChatText(notice(S.internal))).toBe(false);
    expect(isProviderUnavailableChatText("Error: Connection error.")).toBe(false);
    expect(isProviderUnavailableChatText("oi, tudo bem?")).toBe(false);
  });

  it.each([
    "Claude provider error (http_403): Your credential does not have access to model claude-opus-x",
    "Claude provider error (http_403): This model is not available in your region",
    "Claude provider error (http_403): Requests from this region are not permitted",
  ])("gives an actionable message for model- or region-scoped 403 denials: %s", (raw) => {
    const formatted = formatUserFacingTurnFailure(raw);
    expect(formatted).toBe(notice(S.modelUnavailable));
    expect(formatted).not.toContain("claude-opus-x");
  });

  it("never forwards raw bun:sqlite errors (SQLITE_NOMEM) to chat", () => {
    const sqliteError = Object.assign(new Error("out of memory"), {
      name: "SQLiteError",
      code: "SQLITE_NOMEM",
      errno: 7,
    });
    const formatted = formatUserFacingTurnFailure(sqliteError);

    expect(formatted).toBe(notice(S.internal));
    expect(formatted).not.toContain("SQLite");
    expect(formatted).not.toContain("out of memory");
  });

  it("keeps the storage capacity notice, and never the CLI's English text, in chat", () => {
    expect(formatUserFacingTurnFailure(S.storageCapacity)).toBe(notice(S.storageCapacity));
    expect(formatUserFacingTurnFailure(SQLITE_CAPACITY_USER_MESSAGE)).not.toContain("Local database");
  });

  it("uses the Error subtype and hides non-string failures", () => {
    expect(publicRuntimeFailureDetail(new TypeError("handler failed"))).toBe(S.internal);
    expect(publicRuntimeFailureDetail({ message: "secret internal detail" })).toBe(S.internal);
  });

  it("never forwards native tracing output, Rust paths or exit diagnostics to chat", () => {
    const internal = notice(S.internal);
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

  it("reads a reason through control characters and bidi marks", () => {
    expect(formatUserFacingTurnFailure("\u001b[31mUsage limit reached.\u001b[0m Try again\u0007 later.")).toBe(
      notice(S.usageLimit),
    );
    expect(formatUserFacingTurnFailure("Usage\u0085 limit\u202E reached.\u2066 Try\u200F again later.")).toBe(
      notice(S.usageLimit),
    );
  });

  it("puts the notice prefix once, also over an older English prefix", () => {
    expect(formatUserFacingTurnFailure(notice(S.endedAfterTools))).toBe(notice(S.endedAfterTools));
    expect(formatUserFacingTurnFailure(`Error: ${S.endedAfterTools}`)).toBe(notice(S.endedAfterTools));
  });

  it("keeps the post-tool recovery hint user-visible", () => {
    expect(formatUserFacingTurnFailure(PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE)).toBe(
      notice(PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE),
    );
    expect(formatUserFacingTurnFailure(PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE)).toBe(
      notice(PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE),
    );
  });

  it("classifies the open-tools recovery string without changing the formatter", () => {
    expect(isOpenToolsTurnFailure(PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE)).toBe(true);
    expect(isOpenToolsTurnFailure(`Error: ${PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE}`)).toBe(true);
    expect(isOpenToolsTurnFailure(notice(PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE))).toBe(true);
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
      "limite de uso",
    ],
    ["402 Insufficient Balance", "sem crédito"],
    [
      "ENOENT: no such file or directory, scandir '/Users/luis/.cache/ravi/plugins/ravi-system/skills/slack'",
      "erro interno",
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
