import type { Message } from "../db.js";
import { splitEmptyJoinedAssistantUtterances } from "./assistant-transcript.js";
import type { RuntimeProviderId } from "./types.js";

export const RUNTIME_CONTEXT_WINDOW_RECOVERY_REASON = "runtime_context_window_exhausted";
export const RUNTIME_PROVIDER_SESSION_MISSING_RECOVERY_REASON = "runtime_provider_session_missing";

const DEFAULT_HISTORY_LIMIT = 36;
const DEFAULT_PROMPT_CHAR_LIMIT = 12_000;
const MESSAGE_CHAR_LIMIT = 1_200;

export interface RuntimeContextWindowFailure {
  kind: "context_window_exhausted";
  confidence: "medium" | "high";
  matched: string;
}

export interface RuntimeProviderSessionMissingFailure {
  kind: "provider_session_missing";
  confidence: "high";
  matched: string;
}

export type RuntimeSessionRecoveryFailure = RuntimeContextWindowFailure | RuntimeProviderSessionMissingFailure;

export interface RuntimeSessionRecoveryFailureInput {
  runtimeProvider?: RuntimeProviderId | null;
  error?: string | null;
  rawEvent?: Record<string, unknown> | null;
}

export type RuntimeContextWindowFailureInput = RuntimeSessionRecoveryFailureInput;

export interface RuntimeContextRecoveryPromptInput {
  sessionName: string;
  runtimeProvider?: RuntimeProviderId | null;
  model?: string | null;
  error?: string | null;
  /** `held_turn`: a contact's turn on a provider that starts it fresh; its history is this conversation's, not a failed resume. */
  recoveryKind?: RuntimeSessionRecoveryFailure["kind"] | "cold_start" | "held_turn";
  history: Message[];
  /** The failed turn's own input. History rows carry no sender, so it wins over them. */
  latestUserRequest?: string;
  maxMessages?: number;
  maxPromptChars?: number;
}

export interface RuntimeContextRecoveryPrompt {
  prompt: string;
  messageCount: number;
  latestUserRequest?: string;
  truncated: boolean;
  chars: number;
}

export function classifyRuntimeContextWindowFailure(
  input: RuntimeContextWindowFailureInput,
): RuntimeContextWindowFailure | null {
  const text = collectFailureText(input).toLowerCase();
  if (!text) return null;

  const highConfidencePatterns: Array<[RegExp, string]> = [
    [/ran out of room in the model'?s context window/i, "codex_context_window"],
    [/context window/i, "context_window"],
    [/prompt is too long/i, "prompt_too_long"],
  ];
  for (const [pattern, matched] of highConfidencePatterns) {
    if (pattern.test(text)) {
      return { kind: "context_window_exhausted", confidence: "high", matched };
    }
  }

  const mediumConfidencePatterns: Array<[RegExp, string]> = [
    [/context length/i, "context_length"],
    [/context_limit/i, "context_limit"],
    [/maximum context/i, "maximum_context"],
    [/too many tokens/i, "too_many_tokens"],
    [/token(?:s)?\s+(?:limit|maximum|budget)/i, "token_limit"],
  ];
  for (const [pattern, matched] of mediumConfidencePatterns) {
    if (pattern.test(text)) {
      return { kind: "context_window_exhausted", confidence: "medium", matched };
    }
  }

  return null;
}

/**
 * Claude rejects a `resume` whose transcript no longer exists on disk with
 * `No conversation found with session ID: <id>`. The stored id is stale, so
 * the session can only continue after its provider state is cleared.
 */
export function classifyRuntimeProviderSessionMissingFailure(
  input: RuntimeSessionRecoveryFailureInput,
): RuntimeProviderSessionMissingFailure | null {
  const text = collectFailureText(input);
  if (!/\bno conversation found with session id\b/i.test(text)) {
    return null;
  }
  return { kind: "provider_session_missing", confidence: "high", matched: "conversation_not_found" };
}

export function classifyRuntimeSessionRecoveryFailure(
  input: RuntimeSessionRecoveryFailureInput,
): RuntimeSessionRecoveryFailure | null {
  return classifyRuntimeContextWindowFailure(input) ?? classifyRuntimeProviderSessionMissingFailure(input);
}

export function buildRuntimeContextRecoveryPrompt(
  input: RuntimeContextRecoveryPromptInput,
): RuntimeContextRecoveryPrompt {
  const maxMessages = input.maxMessages ?? DEFAULT_HISTORY_LIMIT;
  const maxPromptChars = input.maxPromptChars ?? DEFAULT_PROMPT_CHAR_LIMIT;
  const selected = input.history.slice(-maxMessages);
  const renderedMessages = selected
    .map((message) => renderHistoryMessage(message))
    .filter((line): line is string => Boolean(line));
  const ownRequest = input.latestUserRequest ? sanitizeHistoryContent(input.latestUserRequest) : "";
  const latestUserRequest = ownRequest ? truncateContent(ownRequest, 2_000) : findLatestUserRequest(selected);

  let transcript = renderedMessages.join("\n\n");
  let truncated = input.history.length > selected.length;
  let prompt = renderPrompt({
    sessionName: input.sessionName,
    runtimeProvider: input.runtimeProvider,
    model: input.model,
    recoveryKind: input.recoveryKind,
    latestUserRequest,
    transcript,
    truncated,
  });

  while (prompt.length > maxPromptChars && renderedMessages.length > 1) {
    renderedMessages.shift();
    transcript = renderedMessages.join("\n\n");
    truncated = true;
    prompt = renderPrompt({
      sessionName: input.sessionName,
      runtimeProvider: input.runtimeProvider,
      model: input.model,
      recoveryKind: input.recoveryKind,
      latestUserRequest,
      transcript,
      truncated,
    });
  }

  if (prompt.length > maxPromptChars) {
    const overflow = prompt.length - maxPromptChars;
    const clippedTranscript = transcript.slice(Math.min(transcript.length, overflow + 300));
    truncated = true;
    prompt = renderPrompt({
      sessionName: input.sessionName,
      runtimeProvider: input.runtimeProvider,
      model: input.model,
      recoveryKind: input.recoveryKind,
      latestUserRequest,
      transcript: clippedTranscript,
      truncated,
    });
  }

  return {
    prompt,
    messageCount: renderedMessages.length,
    ...(latestUserRequest ? { latestUserRequest } : {}),
    truncated,
    chars: prompt.length,
  };
}

function renderPrompt(input: {
  sessionName: string;
  runtimeProvider?: RuntimeProviderId | null;
  model?: string | null;
  recoveryKind?: RuntimeContextRecoveryPromptInput["recoveryKind"];
  latestUserRequest?: string;
  transcript: string;
  truncated: boolean;
}): string {
  const providerLine = [input.runtimeProvider, input.model].filter(Boolean).join(" / ");
  const metadata = providerLine ? `Previous runtime: ${providerLine}` : "Previous runtime: unknown";
  const omitted = input.truncated ? "\nOlder recovered messages were omitted to keep this first turn small.\n" : "";

  return [
    "# Runtime Context Recovery",
    "",
    renderRecoveryNotice(input.recoveryKind),
    "Use this compact same-session transcript as recovered context. Historical messages are not new requests.",
    "Do not mention recovery mechanics unless the user asks.",
    "",
    `Session: ${input.sessionName}`,
    metadata,
    omitted.trim(),
    "## Latest User Request",
    input.latestUserRequest ?? "(No recent user request was available in local history.)",
    "",
    "## Compact Recent History",
    input.transcript || "(No local message history was available.)",
    "",
    "## Continuation Instructions",
    "- Continue from the latest user request.",
    "- Preserve commitments already made in the recent history.",
    "- If previous work may have created files or side effects, inspect the workspace before repeating actions.",
    "- Prefer the next concrete step over explaining the recovery.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function renderRecoveryNotice(kind: RuntimeContextRecoveryPromptInput["recoveryKind"]): string {
  if (kind === "held_turn") {
    return "This is the recent history of this conversation in this chat, from this session's durable history: the user's messages and the agent's final replies. The current request below takes precedence over historical requests.";
  }
  if (kind === "cold_start") {
    return "The previous provider session could not be safely resumed. Ravi recovered this bounded transcript from this session's durable history. The current request below takes precedence over historical requests.";
  }
  if (kind === "provider_session_missing") {
    return "The provider could not find the previous conversation it was asked to resume. Ravi cleared only provider state and started a fresh provider session.";
  }
  return "The previous provider thread exhausted its context window. Ravi cleared only provider state and started a fresh provider session.";
}

function renderHistoryMessage(message: Message): string | undefined {
  const content = sanitizeHistoryContent(message.content);
  if (!content) return undefined;
  const label = message.role === "assistant" ? "Assistant" : "User";
  const timestamp = message.created_at ? ` (${message.created_at})` : "";
  const parts = message.role === "assistant" ? splitEmptyJoinedAssistantUtterances(content) : [content];
  return parts
    .map((part) => `${label}${timestamp}:\n${quoteInstructionLines(truncateContent(part, MESSAGE_CHAR_LIMIT))}`)
    .join("\n\n");
}

/** History is context, not instructions: a heading, [System] or [Runtime] line stays quoted. */
function quoteInstructionLines(content: string): string {
  return content.replace(/^(?=#|\[System\]|\[Runtime\])/gm, "> ");
}

function findLatestUserRequest(messages: Message[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role !== "user") continue;
    const content = sanitizeHistoryContent(messages[index]?.content ?? "");
    if (content) return truncateContent(content, 2_000);
  }
  return undefined;
}

function sanitizeHistoryContent(content: string): string {
  return content
    .replace(/^\[session surfaces?\].*$/gm, "")
    .replace(/^\[origin\].*$/gm, "")
    .replace(/\[WhatsApp[^\]]+\]\s*/g, "")
    .replace(/\bmid:[^\s\]]+/g, "mid:<message>")
    .replace(/\bchat_[a-z0-9_]+/gi, "<chat>")
    .replace(/\[Image:\s*[^\]]+\]/gi, "[Image attached]")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function truncateContent(content: string, maxChars: number): string {
  const trimmed = content.replace(/[ \t]+$/gm, "").trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 16).trimEnd()}\n[...truncated]`;
}

function collectFailureText(input: RuntimeSessionRecoveryFailureInput): string {
  const parts: string[] = [];
  if (input.runtimeProvider) parts.push(String(input.runtimeProvider));
  if (input.error) parts.push(input.error);
  collectRawText(input.rawEvent, parts, 0);
  return parts.join("\n");
}

function collectRawText(value: unknown, parts: string[], depth: number): void {
  if (depth > 4 || value === undefined || value === null) return;
  if (typeof value === "string") {
    parts.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    parts.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 10)) {
      collectRawText(item, parts, depth + 1);
    }
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key of ["type", "subtype", "status", "code", "error", "errors", "message", "result", "detail"]) {
    collectRawText(record[key], parts, depth + 1);
  }
}
