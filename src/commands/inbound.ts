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
import { recordRuntimeTraceEvent } from "../session-trace/runtime-trace.js";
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
 * `traceInboundRaviCommand`, once for a message: a second call for the same message of the same session writes
 * nothing. The channel calls it for every attempt that found the turn durably accepted (the first, a repeat, a
 * retried publication), and the trace is the first one's.
 */
export function traceInboundRaviCommandOnce(
  input: InboundRaviCommandInput,
  expansion: InboundRaviCommandExpansion,
): void {
  const messageId = input.context.messageId;
  if (messageId) {
    const eventType = expansion.status === "failed" ? "command.failed" : "command.invoked";
    const seen = getDb()
      .prepare("SELECT 1 FROM session_events WHERE session_key = ? AND event_type = ? AND message_id = ? LIMIT 1")
      .get(input.sessionKey, eventType, messageId);
    if (seen) return;
  }
  traceInboundRaviCommand(input, expansion);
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
