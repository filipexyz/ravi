/**
 * Slack slash commands (`/ravi`) support controls and agent commands. The Socket Mode runner acknowledges the
 * envelope first and verifies its origin. A control is published as `ravi.inbound.command` for the daemon and opens
 * no agent turn. An admitted agent command follows the typist's message intake and can open a turn. This module
 * defines the payload and event shapes, parser and help.
 *
 * Spec: channels/slack/commands.
 */

import {
  CHAT_COMMAND_DEFAULT_IDLE_HOURS,
  CHAT_COMMAND_MAX_IDLE_HOURS,
  type ChatCommandParse,
  isChatCommandStatic,
  parseChatCommandText,
} from "../../chat-commands/parse.js";
import { RAVI_COMMAND_NAME_PATTERN, RaviCommandError } from "../../commands/index.js";
import { cleanSlackId } from "./routing.js";

export const SLACK_COMMAND_TOPIC = "ravi.inbound.command";
export const SLACK_COMMAND_ENVELOPE_TYPE = "slash_commands";
export const SLACK_COMMAND_SOURCE = "slack.socket_mode";

/**
 * What follows the command word of a control, at most; a control needs far less and is cut to it.
 * It is also the most a command of the agent may take as its argument, counted in Unicode characters
 * (code points: an emoji is one), and that text is never cut: past the limit nothing runs and the
 * person is told.
 */
export const SLACK_COMMAND_MAX_TEXT_LENGTH = 500;
/** Slack's own ceiling is lower; this only bounds what is held in memory. Past it the text is refused, never cut. */
export const SLACK_COMMAND_RAW_TEXT_CAP = 4000;
export const SLACK_COMMAND_DEFAULT_IDLE_HOURS = CHAT_COMMAND_DEFAULT_IDLE_HOURS;
export const SLACK_COMMAND_MAX_IDLE_HOURS = CHAT_COMMAND_MAX_IDLE_HOURS;

const SLACK_ID_PATTERN = /^[A-Z][A-Z0-9]{1,31}$/;
const SLACK_COMMAND_NAME_PATTERN = /^\/[a-z0-9][a-z0-9_-]{0,31}$/i;

/** The fields of a `slash_commands` payload Ravi reads. `token`, `user_name` and the like are never read. */
export interface SlackCommandPayload {
  readonly teamId: string;
  readonly enterpriseId?: string;
  readonly apiAppId?: string;
  readonly channelId: string;
  readonly userId: string;
  /** The command as typed, with its slash: `/ravi`. The name is configurable per instance. */
  readonly command: string;
  readonly text: string;
  /** The text was longer than `SLACK_COMMAND_RAW_TEXT_CAP` and `text` is only its start. */
  readonly textTooLong?: true;
  readonly triggerId?: string;
  /** Held only by the runner, which stores it and publishes its id. */
  readonly responseUrl?: string;
}

/** What the runner publishes on `ravi.inbound.command`. It carries no `token` and no `response_url`. */
export interface SlackCommandEvent {
  readonly provider: "slack";
  readonly source: typeof SLACK_COMMAND_SOURCE;
  readonly accountId: string;
  /** Account scope routes are matched in; differs from `accountId` only when the instance configures it. */
  readonly routeAccountId: string;
  readonly instanceId: string;
  readonly envelopeId?: string;
  readonly apiAppId?: string;
  readonly teamId: string;
  readonly enterpriseId?: string;
  readonly channelId: string;
  readonly userId: string;
  readonly command: string;
  readonly text: string;
  readonly triggerId?: string;
  readonly responseUrlId?: string;
  /** The runner already answered inside the ack (help, usage, unknown word): the daemon only audits. */
  readonly ackedWithHelp?: boolean;
  readonly receivedAt: number;
}

/** What follows `/ravi`. The grammar is the engine's, shared by every channel (src/chat-commands/parse.ts). */
export type SlackCommandParse = ChatCommandParse;

/** Subcommands whose answer is static text: Slack takes it in the ack itself. */
export function isSlackCommandAnsweredInAck(parse: SlackCommandParse): boolean {
  return isChatCommandStatic(parse);
}

/** Parse what follows `/ravi`. Words are matched without accents or case; a thread ref keeps its case. */
export function parseSlackCommandText(text: string): SlackCommandParse {
  return parseChatCommandText(text);
}

export interface SlackCommandMessage {
  readonly response_type: "ephemeral";
  readonly text: string;
  readonly blocks: readonly Record<string, unknown>[];
}

/** An ephemeral message: only the person who typed the command sees it. */
export function slackCommandMessage(
  text: string,
  extraBlocks: readonly Record<string, unknown>[] = [],
): SlackCommandMessage {
  return {
    response_type: "ephemeral",
    text,
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }, ...extraBlocks],
  };
}

/**
 * The help every person gets. It names the command as it was typed, so an
 * instance that renamed it (`/hana`) reads its own name. It lists names only:
 * what a person may actually run is decided when they run it.
 */
export function slackCommandHelpMessage(
  command: string,
  note?: { readonly unknown?: string; readonly usage?: "close" | "clone" },
): SlackCommandMessage {
  const name = SLACK_COMMAND_NAME_PATTERN.test(command) ? command : "/ravi";
  const lines: string[] = [];
  if (note?.unknown) lines.push(`I don't know \`${escapeBackticks(note.unknown)}\`.`);
  if (note?.usage === "close") {
    lines.push(`Usage: \`${name} close <thread>\` or \`${name} close idle [12h]\`.`);
  }
  if (note?.usage === "clone") {
    lines.push(`Usage: \`${name} clone <name>\` (lowercase letters, digits, \`-\` or \`_\`).`);
  }
  lines.push(
    `*Ravi controls* (\`${name}\`)`,
    `• \`${name} status [thread]\`: who answers in this chat, whether it is working, and how many threads are open; or that thread's own state`,
    `• \`${name} threads\`: open threads of this session, with age and state`,
    `• \`${name} close <thread>\`: close a thread (the name \`${name} threads\` shows)`,
    `• \`${name} close idle [12h]\`: close threads with no activity for more than N hours, no turn running and no open question`,
    `• \`${name} stop [thread]\`: interrupt the turn running in this session, or in that thread's own (the queue goes on)`,
    `• \`${name} clone <name>\`: copy this session into a new private channel with that name: same agent, new session; I try to send it the recent messages as a recap`,
    `• \`${name} <command> [text]\`: run a command of the agent that answers here (the same as sending \`#<command> [text]\` as a message), as you and with your own access`,
    `Only you see the replies to a control. A command acts on the session of the channel or the DM it is typed in: name the thread when you mean one (\`${name} close <thread>\`, \`${name} stop <thread>\`).`,
  );
  return slackCommandMessage(lines.join("\n"));
}

function escapeBackticks(value: string): string {
  return value.replaceAll("`", "'");
}

/**
 * `/<command> <name> [args]` where `<name>` is not a control word: a candidate for a Ravi Command of the
 * agent that answers in the chat. Whether it is one only the route's agent can say, so the runner asks
 * after it has acked and resolved the route; a word that cannot be a command name is not a candidate and
 * gets the help instead. The name is the bare name: no `#`, no namespace.
 */
export interface SlackAgentCommandInvocation {
  /** The name as typed. Matched case-insensitively against the agent's commands. */
  readonly name: string;
  /** What follows the name and the whitespace after it, exactly as typed. */
  readonly args: string;
  /** The text after the command word, exactly as typed except for the whitespace before it. */
  readonly text: string;
}

/** A control word always wins over a command of the agent with the same name: it never reaches this. */
export function parseSlackAgentCommandInvocation(text: string): SlackAgentCommandInvocation | null {
  const typed = text.trimStart();
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(typed);
  if (!match) return null;
  const name = match[1];
  // The control grammar decides on the name itself: `Status` and `STÁTUS` are the control, `#status` is no name at all.
  if (parseSlackCommandText(name).kind !== "unknown") return null;
  if (!RAVI_COMMAND_NAME_PATTERN.test(name)) return null;
  return { name, args: match[2] ?? "", text: typed };
}

/** Unicode characters of the argument: what the limit counts. */
export function slackAgentCommandArgsLength(invocation: SlackAgentCommandInvocation): number {
  let length = 0;
  for (const _ of invocation.args) length += 1;
  return length;
}

export function slackAgentCommandArgsTooLong(invocation: SlackAgentCommandInvocation): boolean {
  return slackAgentCommandArgsLength(invocation) > SLACK_COMMAND_MAX_TEXT_LENGTH;
}

/**
 * What the runner types into the pipeline for a candidate: `#` and what the person typed, character for
 * character, so the command parser sees the same text the message `#name args` would have given it.
 */
export function slackAgentCommandText(invocation: SlackAgentCommandInvocation): string {
  return `#${invocation.text}`;
}

/**
 * A failure of a command as people in Slack may read it. The core's message is for logs and agents: it can
 * carry the path of a file in the agent's workspace, and a channel is read by more than the person who typed.
 * Only a bad name, which repeats what that person wrote, keeps its own words.
 */
export function slackCommandFailureForPeople(error: RaviCommandError): RaviCommandError {
  const id = error.commandId;
  switch (error.code) {
    case "invalid_command_name":
      return error;
    case "disabled_command":
      return new RaviCommandError(
        `O comando \`#${id}\` está desativado neste agente. Nenhum turno foi aberto.`,
        error.code,
        id,
      );
    case "duplicate_command":
      return new RaviCommandError(
        `O comando \`#${id}\` existe em mais de um lugar neste agente e não deu para escolher um. Nenhum turno foi aberto. Peça ao dono do agente para deixar uma só.`,
        error.code,
        id,
      );
    default:
      return new RaviCommandError(
        `Não consegui preparar o comando${id ? ` \`#${id}\`` : ""} (${error.code}). Nenhum turno foi aberto. Avise o dono do agente.`,
        error.code,
        id,
      );
  }
}

/** Said only to the person who typed the command, on the response URL. */
export function slackAgentCommandTooLongMessage(command: string): SlackCommandMessage {
  const name = SLACK_COMMAND_NAME_PATTERN.test(command) ? command : "/ravi";
  return slackCommandMessage(
    `O argumento depois do nome do comando em \`${name}\` passa de ${SLACK_COMMAND_MAX_TEXT_LENGTH} caracteres e não foi enviado a ninguém. Encurte, ou mande como mensagem normal começando com \`#nome\`.`,
  );
}

/**
 * Said only to the person who typed the command, on the response URL, when the WHOLE text of the command (name,
 * separators and argument) is past what Ravi reads. It does not blame the argument: the argument may be one letter.
 */
export const SLACK_COMMAND_RAW_TOO_LONG_TEXT =
  "O texto completo do comando ultrapassa o limite aceito. Encurte o texto e tente novamente.";

/** The ack payload for a static answer, or nothing when the answer needs the daemon or the agent's route. */
export function slackCommandAckPayload(payload: SlackCommandPayload): SlackCommandMessage | undefined {
  const parse = parseSlackCommandText(payload.text);
  // A candidate gets an empty ack, whatever follows its name: the answer, a refusal for a long argument included,
  // goes to the person on the response URL once the agent that answers here has been asked.
  if (parseSlackAgentCommandInvocation(payload.text)) return undefined;
  if (!isSlackCommandAnsweredInAck(parse)) return undefined;
  return slackCommandHelpMessage(payload.command, {
    ...(parse.kind === "unknown" ? { unknown: parse.word } : {}),
    ...(parse.kind === "usage" ? { usage: parse.command } : {}),
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function slackId(value: unknown): string | undefined {
  const id = cleanSlackId(value);
  return id && SLACK_ID_PATTERN.test(id) ? id : undefined;
}

/** Read a `slash_commands` payload, or null when it is not one Ravi can act on. */
export function readSlackCommandPayload(payload: unknown): SlackCommandPayload | null {
  const record = asRecord(payload);
  if (!record) return null;
  const teamId = slackId(record.team_id);
  const channelId = slackId(record.channel_id);
  const userId = slackId(record.user_id);
  const command = typeof record.command === "string" ? record.command.trim() : "";
  if (!teamId || !channelId || !userId || !SLACK_COMMAND_NAME_PATTERN.test(command)) return null;
  const rawText = typeof record.text === "string" ? record.text : "";
  const enterpriseId = slackId(record.enterprise_id);
  const apiAppId = slackId(record.api_app_id);
  const triggerId = cleanSlackId(record.trigger_id);
  const responseUrl = typeof record.response_url === "string" ? record.response_url.trim() : undefined;
  return {
    teamId,
    channelId,
    userId,
    command,
    text: rawText.slice(0, SLACK_COMMAND_RAW_TEXT_CAP),
    ...(rawText.length > SLACK_COMMAND_RAW_TEXT_CAP ? { textTooLong: true as const } : {}),
    ...(enterpriseId ? { enterpriseId } : {}),
    ...(apiAppId ? { apiAppId } : {}),
    ...(triggerId ? { triggerId } : {}),
    ...(responseUrl ? { responseUrl } : {}),
  };
}

export type SlackCommandOriginVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "team_unverified" | "team_mismatch" | "app_mismatch" };

/**
 * Socket Mode has no request signature to check: the event arrives over a
 * WebSocket already authenticated by the app token. What can still be wrong
 * is whose command it is. A distributed app receives every installed
 * workspace's commands on one socket, so the workspace must be this
 * instance's; the app must be the one this connection has been seeing; and
 * the instance is the runner's own, never taken from the payload.
 */
export function verifySlackCommandOrigin(
  payload: Pick<SlackCommandPayload, "teamId" | "apiAppId">,
  expected: { readonly localTeamId?: string; readonly pinnedAppId?: string },
): SlackCommandOriginVerdict {
  if (!expected.localTeamId) return { ok: false, reason: "team_unverified" };
  if (payload.teamId !== expected.localTeamId) return { ok: false, reason: "team_mismatch" };
  if (expected.pinnedAppId && payload.apiAppId && payload.apiAppId !== expected.pinnedAppId) {
    return { ok: false, reason: "app_mismatch" };
  }
  return { ok: true };
}

export function buildSlackCommandEvent(input: {
  readonly payload: SlackCommandPayload;
  readonly accountId: string;
  readonly routeAccountId: string;
  readonly instanceId: string;
  readonly envelopeId?: string;
  readonly responseUrlId?: string;
  readonly ackedWithHelp: boolean;
  readonly receivedAt: number;
}): SlackCommandEvent {
  const { payload } = input;
  return {
    provider: "slack",
    source: SLACK_COMMAND_SOURCE,
    accountId: input.accountId,
    routeAccountId: input.routeAccountId,
    instanceId: input.instanceId,
    ...(input.envelopeId ? { envelopeId: input.envelopeId } : {}),
    ...(payload.apiAppId ? { apiAppId: payload.apiAppId } : {}),
    teamId: payload.teamId,
    ...(payload.enterpriseId ? { enterpriseId: payload.enterpriseId } : {}),
    channelId: payload.channelId,
    userId: payload.userId,
    command: payload.command,
    // A control needs far less; what is published for the daemon is never an agent's text.
    text: payload.text.trim().slice(0, SLACK_COMMAND_MAX_TEXT_LENGTH),
    ...(payload.triggerId ? { triggerId: payload.triggerId } : {}),
    ...(input.responseUrlId ? { responseUrlId: input.responseUrlId } : {}),
    ...(input.ackedWithHelp ? { ackedWithHelp: true } : {}),
    receivedAt: input.receivedAt,
  };
}

/** The daemon's view of an event off the bus: every field checked, nothing trusted by shape. */
export function parseSlackCommandEvent(data: unknown): SlackCommandEvent | null {
  const record = asRecord(data);
  if (!record) return null;
  if (record.provider !== "slack" || record.source !== SLACK_COMMAND_SOURCE) return null;
  const accountId = typeof record.accountId === "string" ? record.accountId.trim() : "";
  const instanceId = typeof record.instanceId === "string" ? record.instanceId.trim() : "";
  const teamId = slackId(record.teamId);
  const channelId = slackId(record.channelId);
  const userId = slackId(record.userId);
  const command = typeof record.command === "string" ? record.command.trim() : "";
  const receivedAt = record.receivedAt;
  if (!accountId || !instanceId || !teamId || !channelId || !userId) return null;
  if (!SLACK_COMMAND_NAME_PATTERN.test(command)) return null;
  if (typeof receivedAt !== "number" || !Number.isFinite(receivedAt)) return null;
  const routeAccountId =
    typeof record.routeAccountId === "string" && record.routeAccountId.trim()
      ? record.routeAccountId.trim()
      : accountId;
  const text = typeof record.text === "string" ? record.text.slice(0, SLACK_COMMAND_MAX_TEXT_LENGTH) : "";
  const envelopeId = cleanSlackId(record.envelopeId);
  const apiAppId = slackId(record.apiAppId);
  const enterpriseId = slackId(record.enterpriseId);
  const triggerId = cleanSlackId(record.triggerId);
  const responseUrlId = typeof record.responseUrlId === "string" ? record.responseUrlId.trim() : "";
  return {
    provider: "slack",
    source: SLACK_COMMAND_SOURCE,
    accountId,
    routeAccountId,
    instanceId,
    ...(envelopeId ? { envelopeId } : {}),
    ...(apiAppId ? { apiAppId } : {}),
    teamId,
    ...(enterpriseId ? { enterpriseId } : {}),
    channelId,
    userId,
    command,
    text,
    ...(triggerId ? { triggerId } : {}),
    ...(responseUrlId ? { responseUrlId } : {}),
    ...(record.ackedWithHelp === true ? { ackedWithHelp: true } : {}),
    receivedAt,
  };
}
