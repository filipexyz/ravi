/**
 * The step every channel runs on a person's text before it becomes an agent
 * prompt: a message that opens with `#name` and names a Ravi Command of the
 * agent that answers is rendered into that command's prompt.
 *
 * It lives here, in the core, and not in a channel: WhatsApp and Slack hand it
 * the raw text of the message (never the formatted envelope, which already has a
 * header and a sender) once the route is resolved and the sender authorised, and
 * get back the text to format and the command's metadata. The channel only
 * decides who may reach this step and where a failure is said; nothing here
 * knows a channel.
 *
 * Spec: commands, channels/slack/commands.
 */

import type { AgentConfig } from "../router/types.js";
import type {
  MessageContext,
  MessageTarget,
  RaviCommandPromptMetadata,
  RuntimeLaunchPrompt,
} from "../runtime/message-types.js";
import { nats } from "../nats.js";
import { getDb } from "../router/router-db.js";
import {
  type RuntimeTraceEventInput,
  recordRuntimeTraceEvent,
  recordRuntimeTraceEventOrThrow,
} from "../session-trace/runtime-trace.js";
import { logger } from "../utils/logger.js";
import { expandRaviCommandPrompt, RaviCommandError } from "./index.js";

const log = logger.child("commands:inbound");

export interface InboundRaviCommandInput {
  /** The text the person wrote: no channel header, no sender prefix, no quoted text, no rewritten mentions. */
  rawText: string;
  sessionName: string;
  sessionKey: string;
  agent: AgentConfig;
  source: MessageTarget;
  context: MessageContext;
}

export type InboundRaviCommandExpansion =
  | { status: "ready"; content?: string; commands?: RaviCommandPromptMetadata[] }
  | { status: "failed"; failure: RaviCommandError };

export interface PrepareInboundRaviCommandInput {
  rawText: string;
  agent: Pick<AgentConfig, "cwd"> & Partial<AgentConfig>;
  /**
   * What a message that starts with `#` and a name that cannot be a command name becomes. `fail` (the
   * default) refuses it with the name error; `text` leaves it as the ordinary text it was typed as.
   */
  invalidName?: "fail" | "text";
}

/**
 * Render the text when it opens with `#name` and `name` is a command of this agent (or a global one).
 * Text that is not an invocation, or names no command, comes back as `ready` with nothing to replace. A
 * command that cannot render (disabled, ambiguous, a bad name) comes back as a failure: nothing opens a turn
 * from it. This only reads: it records nothing and says nothing, so a channel may prepare the command before
 * it has stored anything, trace it when the turn is accepted, and say a failure where it belongs.
 */
export function prepareInboundRaviCommand(input: PrepareInboundRaviCommandInput): InboundRaviCommandExpansion {
  if (!input.rawText.trimStart().startsWith("#")) {
    return { status: "ready" };
  }

  try {
    // Only `prompt` and `commands` are read or written by the expansion: the channel's source and context ride
    // with the prompt it builds later.
    const expanded = expandRaviCommandPrompt({ prompt: input.rawText } as RuntimeLaunchPrompt, {
      agent: input.agent as AgentConfig,
    });
    if (!expanded.commands?.at(-1)) {
      return { status: "ready" };
    }
    return { status: "ready", content: expanded.prompt, commands: expanded.commands };
  } catch (error) {
    if (error instanceof RaviCommandError) {
      if (error.code === "invalid_command_name" && input.invalidName === "text") return { status: "ready" };
      return { status: "failed", failure: error };
    }
    throw error;
  }
}

/** The trace of what `prepareInboundRaviCommand` decided: `command.invoked` for a command, `command.failed` for a failure. */
export function traceInboundRaviCommand(input: InboundRaviCommandInput, expansion: InboundRaviCommandExpansion): void {
  if (expansion.status === "failed") {
    const error = expansion.failure;
    recordRuntimeTraceEvent({
      sessionKey: input.sessionKey,
      sessionName: input.sessionName,
      agentId: input.agent.id,
      eventType: "command.failed",
      eventGroup: "command",
      status: "failed",
      source: input.source,
      messageId: input.context.messageId,
      error: error.message,
      payloadJson: {
        code: error.code,
        commandId: error.commandId ?? null,
        originalText: input.rawText,
      },
    });
    return;
  }
  const commandMetadata = expansion.commands?.at(-1);
  if (!commandMetadata) return;
  recordRuntimeTraceEvent({
    sessionKey: input.sessionKey,
    sessionName: input.sessionName,
    agentId: input.agent.id,
    eventType: "command.invoked",
    eventGroup: "command",
    status: "expanded",
    source: input.source,
    messageId: input.context.messageId,
    payloadJson: commandMetadata,
  });
}

/**
 * Write a command trace unless this message of this chat of this session already has one. A message is named by
 * the session, the event, the message id, the chat and the account it came from, so two chats feeding one session
 * (the same timestamp in each) each keep their trace and the repeat of one message adds none. The check and the
 * insert are one write transaction, so two runners over one database cannot both write it.
 *
 * It returns whether THIS call wrote the row, and it throws when the write fails: whoever acts on "I wrote the
 * trace" (the one warning of a typed failure) acts once, and a trace that is part of an acceptance is never lost
 * silently.
 */
function recordCommandTraceOnce(event: RuntimeTraceEventInput): boolean {
  const database = getDb();
  return database
    .transaction((): boolean => {
      if (
        event.messageId &&
        hasInboundCommandTrace({
          sessionKey: event.sessionKey,
          eventType: event.eventType as "command.invoked" | "command.failed",
          messageId: event.messageId,
          chatId: event.source?.chatId ?? null,
          accountId: event.source?.accountId ?? null,
        })
      ) {
        return false;
      }
      recordRuntimeTraceEventOrThrow(event);
      return true;
    })
    .immediate();
}

/**
 * Whether this message of this chat of this session already has the command trace of that kind (`command.invoked` or
 * `command.failed`). The same key that keeps a trace from being written twice: a decision already taken about a
 * message is recognised by it, whatever the registry says now.
 */
export function hasInboundCommandTrace(input: {
  sessionKey: string;
  eventType: "command.invoked" | "command.failed";
  messageId: string;
  chatId: string | null;
  accountId: string | null;
}): boolean {
  return Boolean(
    getDb()
      .prepare(
        "SELECT 1 FROM session_events WHERE session_key = ? AND event_type = ? AND message_id = ? AND source_chat_id IS ? AND source_account_id IS ? LIMIT 1",
      )
      .get(input.sessionKey, input.eventType, input.messageId, input.chatId, input.accountId),
  );
}

/**
 * The trace of a typed command that could not render, once per message: a redelivery of the same event adds none.
 */
export function traceInboundRaviCommandOnce(
  input: InboundRaviCommandInput,
  expansion: InboundRaviCommandExpansion,
): boolean {
  if (expansion.status !== "failed") return false;
  const error = expansion.failure;
  return recordCommandTraceOnce({
    sessionKey: input.sessionKey,
    sessionName: input.sessionName,
    agentId: input.agent.id,
    eventType: "command.failed",
    eventGroup: "command",
    status: "failed",
    source: input.source,
    messageId: input.context.messageId,
    error: error.message,
    payloadJson: { code: error.code, commandId: error.commandId ?? null, originalText: input.rawText },
  });
}

/**
 * The trace of a command that a channel's turn carries, written from the durable acceptance of that turn: its
 * receipt holds the prompt with the command's metadata, so whoever finds the receipt (the intake that created it,
 * the publication of it, the reconciler that publishes it after a restart) can write the trace, and the first to do
 * it wins. A turn whose receipt exists is traced whether or not its publication ever succeeded, and never twice.
 * Nothing here knows a channel: it reads the prompt the channel stored.
 */
export function traceAcceptedRaviCommand(receipt: {
  sessionKey: string;
  sessionName: string;
  agentId: string;
  prompt?: Record<string, unknown>;
}): boolean {
  const prompt = receipt.prompt;
  const commands = prompt?.commands;
  if (!Array.isArray(commands) || commands.length === 0) return false;
  const metadata = commands.at(-1) as RaviCommandPromptMetadata;
  const source = prompt?.source as MessageTarget | undefined;
  const context = prompt?.context as MessageContext | undefined;
  return recordCommandTraceOnce({
    sessionKey: receipt.sessionKey,
    sessionName: receipt.sessionName,
    agentId: receipt.agentId,
    eventType: "command.invoked",
    eventGroup: "command",
    status: "expanded",
    ...(source ? { source } : {}),
    ...(context?.messageId ? { messageId: context.messageId } : {}),
    payloadJson: metadata,
  });
}

/** Prepare and trace in one step, for a channel that has already resolved its session (WhatsApp). */
export function expandInboundRaviCommand(input: InboundRaviCommandInput): InboundRaviCommandExpansion {
  const expansion = prepareInboundRaviCommand({ rawText: input.rawText, agent: input.agent });
  traceInboundRaviCommand(input, expansion);
  return expansion;
}

/**
 * Say a command failure in the chat the text came from: a runtime event for the
 * session and a response addressed to the source. This is how a typed `#name`
 * fails. A command typed as a slash command fails only to the person who typed
 * it, through the channel's own private answer.
 */
export async function emitInboundRaviCommandFailure(
  input: Pick<InboundRaviCommandInput, "rawText" | "sessionName" | "source" | "context">,
  error: RaviCommandError,
): Promise<void> {
  await nats
    .emit(`ravi.session.${input.sessionName}.runtime`, {
      type: "command.failed",
      code: error.code,
      commandId: error.commandId ?? null,
      error: error.message,
      source: input.source,
      context: input.context,
      timestamp: new Date().toISOString(),
    })
    .catch((emitError) => {
      log.warn("Failed to emit command failure runtime event", {
        sessionName: input.sessionName,
        error: emitError,
      });
    });

  await nats
    .emit(`ravi.session.${input.sessionName}.response`, {
      error: error.message,
      target: input.source,
      _emitId: Math.random().toString(36).slice(2, 8),
      _instanceId: input.source.instanceId,
      _pid: process.pid,
      _v: 2,
    })
    .catch((emitError) => {
      log.warn("Failed to emit command failure response", {
        sessionName: input.sessionName,
        error: emitError,
      });
    });
}
