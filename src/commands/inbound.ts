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
import type { MessageContext, MessageTarget, RaviCommandPromptMetadata } from "../runtime/message-types.js";
import { nats } from "../nats.js";
import { recordRuntimeTraceEvent } from "../session-trace/runtime-trace.js";
import { logger } from "../utils/logger.js";
import {
  discoverRaviCommands,
  expandRaviCommandPrompt,
  normalizeRaviCommandId,
  RaviCommandError,
  resolveRaviCommand,
} from "./index.js";

const log = logger.child("commands:inbound");

export interface InboundRaviCommandInput {
  /** The text the person wrote: no channel header, no sender prefix, no quoted text. */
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

/**
 * Expand the text when it opens with `#name` and `name` is a command of this
 * agent (or a global one). Text that is not an invocation, or names no command,
 * comes back unchanged. A command that cannot render (disabled, ambiguous, a bad
 * name) comes back as a failure: nothing opens a turn from it. Both outcomes are
 * traced; saying a failure to the person is the caller's, because where it is
 * said depends on how the text arrived.
 */
export function expandInboundRaviCommand(input: InboundRaviCommandInput): InboundRaviCommandExpansion {
  if (!input.rawText.trimStart().startsWith("#")) {
    return { status: "ready" };
  }

  try {
    const expanded = expandRaviCommandPrompt(
      {
        prompt: input.rawText,
        source: input.source,
        context: input.context,
      },
      { agent: input.agent },
    );
    const commandMetadata = expanded.commands?.at(-1);
    if (!commandMetadata) {
      return { status: "ready" };
    }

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

    return {
      status: "ready",
      content: expanded.prompt,
      commands: expanded.commands,
    };
  } catch (error) {
    if (error instanceof RaviCommandError) {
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
      return { status: "failed", failure: error };
    }
    throw error;
  }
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

export type AgentCommandLookup =
  | { kind: "found"; id: string; disabled: boolean }
  | { kind: "unknown" }
  | { kind: "invalid"; failure: RaviCommandError };

/**
 * Is `word` a Ravi Command of this agent? Read-only: nothing is rendered and
 * nothing is traced. A channel asks it before it spends anything on a typed
 * `/<command> <name>`, so a name that is not a command never reaches the intake
 * and never opens a turn.
 */
export function lookupAgentRaviCommand(agent: Pick<AgentConfig, "cwd">, word: string): AgentCommandLookup {
  try {
    const id = normalizeRaviCommandId(word);
    const registry = discoverRaviCommands({ agentCwd: agent.cwd });
    const command = resolveRaviCommand(registry, id);
    return command ? { kind: "found", id: command.id, disabled: command.disabled === true } : { kind: "unknown" };
  } catch (error) {
    if (error instanceof RaviCommandError) {
      // An unusable name is not a command anybody has; an ambiguous one is, and is said as it is.
      return error.code === "invalid_command_name" ? { kind: "unknown" } : { kind: "invalid", failure: error };
    }
    throw error;
  }
}
