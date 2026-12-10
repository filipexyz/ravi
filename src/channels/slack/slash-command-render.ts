/**
 * `/ravi` answers, in Slack's words and mrkdwn.
 *
 * The engine (src/chat-commands/engine.ts) says what a command came to as
 * facts; the channel decides how to word and format them. This is the Slack
 * side: English text, mrkdwn escaping, an ephemeral message.
 *
 * Spec: channels/slack/commands.
 */

import type { ChatCommandResult, ChatThreadRow } from "../../chat-commands/engine.js";
import type { SessionCloneCreated } from "../../sessions/clone.js";
import { type SlackCommandMessage, slackCommandHelpMessage, slackCommandMessage } from "./slash-commands.js";

const TITLE_MAX_LENGTH = 70;

function escapeMrkdwn(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function oneLine(value: string | null | undefined, max = TITLE_MAX_LENGTH): string {
  const clean = (value ?? "").replace(/\s+/g, " ").trim();
  return escapeMrkdwn(clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean);
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** `now`, `12 min`, `3 h`, `2 d`. */
export function formatSlackCommandAge(ms: number): string {
  if (ms < 60_000) return "now";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

function threadStateLabel(row: ChatThreadRow): string {
  const parts: string[] = [];
  if (row.busy) parts.push("working");
  else if (row.health === "attention") parts.push("needs attention");
  else if (row.health === "interrupted") parts.push("interrupted");
  else parts.push("idle");
  if (row.openDecisionCount > 0) {
    parts.push(`${row.openDecisionCount} open ${plural(row.openDecisionCount, "question", "questions")}`);
  }
  if (row.returnPending) parts.push("return pending");
  if (row.sessionGone) parts.push("session gone");
  return parts.join(", ");
}

/** Why a thread did not close, in words, with the way out when there is one. */
function refusalText(name: string, code: string, message: string): string {
  const label = `\`${escapeMrkdwn(name)}\``;
  if (code === "THREAD_TRIGGERS_PENDING") {
    const ids =
      /active triggers: ([^.]+)\./
        .exec(message)?.[1]
        ?.split(",")
        .map((id) => id.trim())
        .filter(Boolean) ?? [];
    const list = ids.length > 0 ? ` (${ids.map((id) => `\`${escapeMrkdwn(id)}\``).join(", ")})` : "";
    return [
      `Did not close ${label}: it still receives active triggers${list}.`,
      "Point each one at the channel session with `ravi triggers set <id> replySession <channel-session>` and run it again.",
    ].join("\n");
  }
  if (code === "THREAD_DECISIONS_PENDING") {
    return `Did not close ${label}: there is an open question or an answer not yet delivered. Answer it and confirm delivery before closing.`;
  }
  if (code === "THREAD_PARENT_RETURN_PENDING") {
    return `Did not close ${label}: the previous return to the channel session is still pending. Try again in a moment.`;
  }
  return `I could not close ${label} (\`${code}\`).`;
}

/** Said whenever the person was not added to the private channel the clone created. */
const CLONE_INVITE_FAILED_PT =
  "Não consegui te adicionar ao canal: peça a quem administra o Slack para te convidar antes de escrever lá.";

/**
 * A clone that stopped half way, said to the person in Portuguese: what exists, what reached it and
 * what to do. It never claims a loss it does not know (the context may still arrive), never sends the
 * person to create a second channel when one exists, and never shows internal codes. The core's own
 * message (English, for operators) is logged by the engine, never shown here.
 */
function clonePartialText(created: SessionCloneCreated): string {
  const channel = `<#${created.chatId}>`;
  const lines: string[] = [];
  if (created.stage === "chat") {
    lines.push(
      `Criei ${channel}, mas não consegui ligá-lo ao agente: por enquanto mensagens ali não têm resposta e nada desta conversa foi copiado.`,
      "Não crie outro canal: este segue valendo. Peça a quem opera o Ravi para ligar este canal ao agente; depois disso ele passa a responder.",
    );
  } else if (created.stage === "route") {
    lines.push(
      `Criei ${channel} e o liguei ao agente, mas não consegui terminar a sessão do clone, então o contexto desta conversa não foi copiado.`,
      "Não crie outro canal: este segue valendo. Mande sua mensagem lá; se precisar do contexto, cole um resumo junto.",
    );
  } else {
    const where = `${channel} (sessão \`${escapeMrkdwn(created.sessionName)}\`)`;
    if (created.seed === "unconfirmed") {
      lines.push(
        `Criei ${where} e o canal já está ligado ao agente, mas não consegui confirmar que o contexto desta conversa chegou lá: ele ainda pode aparecer.`,
        "Não clone de novo (o nome já está em uso) e confira o canal antes de colar qualquer coisa, para não mandar o contexto duas vezes.",
      );
    } else {
      lines.push(
        created.seed === "no_time"
          ? `Criei ${where} e o canal já está ligado ao agente, mas o prazo do clone terminou antes de eu enviar o contexto desta conversa, então ele não foi copiado.`
          : `Criei ${where} e o canal já está ligado ao agente, mas a fila de mensagens do Ravi não respondeu a tempo e o contexto desta conversa não foi enviado.`,
        "Não clone de novo (o nome já está em uso). Se a sessão nova precisar do contexto, cole um resumo no canal.",
      );
    }
  }
  if (created.inviteFailed) lines.push(CLONE_INVITE_FAILED_PT);
  return lines.join("\n");
}

/** A clone that did not finish, said to the person in Portuguese, without internal codes. */
function cloneRefusalText(code: string, command: string, created?: SessionCloneCreated): string {
  if (created) return clonePartialText(created);
  if (code === "CLONE_NAME_INVALID") {
    return `Esse nome não serve para um canal: use letras minúsculas, números, \`-\` ou \`_\` (até 80), como \`${command} clone pesquisa-voz\`.`;
  }
  if (code === "CLONE_NAME_TAKEN") return "Já existe uma sessão com esse nome. Escolha outro.";
  if (code === "CLONE_CHANNEL_UNSUPPORTED") return "Ainda não dá para clonar a sessão deste chat.";
  if (code === "CLONE_ORIGIN_UNBOUND") return "Esta sessão não está ligada a um chat, então não há o que clonar.";
  if (code === "CLONE_PROVISION_FAILED") {
    return "Não consegui criar o canal do clone, ou não tive confirmação de que ele foi criado, e nada desta conversa foi copiado. Tente de novo em alguns minutos; se o Slack disser que o nome já existe, peça a quem opera o Ravi para conferir esse canal.";
  }
  return "Não consegui clonar esta sessão. Tente de novo em alguns minutos.";
}

/** The Slack message for one result. `command` is the command as typed, with its slash: `/ravi`. */
export function renderSlackCommandResult(result: ChatCommandResult, command: string): SlackCommandMessage {
  switch (result.kind) {
    case "static":
      return slackCommandHelpMessage(command, {
        ...(result.parse.kind === "unknown" ? { unknown: result.parse.word } : {}),
        ...(result.parse.kind === "usage" ? { usage: result.parse.command } : {}),
      });

    case "stale":
      return slackCommandMessage("That command arrived late and was *not run*. Run it again.");

    case "unknown_actor":
      return slackCommandMessage(
        "I don't recognize you in this workspace, so nothing ran. Ask whoever administers Ravi to link your Slack user to a contact.",
      );

    case "no_route":
      return slackCommandMessage("No agent answers in this chat.");

    case "route_conflict":
      return slackCommandMessage(
        "The route for this chat forces a session that belongs to another agent, so nothing ran. An operator has to fix the route.",
      );

    case "session_missing":
      return slackCommandMessage(
        `Agent \`${result.agentId}\` answers here, but there is no session yet: nobody has spoken in this chat.`,
      );

    case "not_authorized": {
      const label = escapeMrkdwn(result.sessionName);
      return slackCommandMessage(
        result.need === "modify"
          ? `You are not allowed to change session \`${label}\`.`
          : `You do not have access to session \`${label}\`.`,
      );
    }

    case "access_metadata_missing":
      return slackCommandMessage("I could not check your permission for this command, so nothing ran.");

    case "not_authorized_command":
      return slackCommandMessage(
        `You are not allowed to ${
          result.operation === "interrupt"
            ? "stop turns"
            : result.operation === "clone"
              ? "clone sessions"
              : "close threads"
        }${result.capability ? ` (missing \`${result.capability}\`)` : ""}.`,
      );

    case "threads_unsupported":
      return slackCommandMessage("Threads are not available here.");

    case "status": {
      const lines = [
        `*Who answers here*: agent \`${result.agentId}\` · session \`${escapeMrkdwn(result.sessionName)}\``,
        `*Model*: ${escapeMrkdwn(result.runtime)}`,
        `*Now*: ${result.workingForMs === null ? "idle" : `working for ${formatSlackCommandAge(result.workingForMs)}`}`,
      ];
      if (result.openThreads !== null) lines.push(`*Open threads*: ${result.openThreads}`);
      return slackCommandMessage(lines.join("\n"));
    }

    case "thread_status": {
      const { thread } = result;
      const title = thread.title ? ` ${oneLine(thread.title)}` : "";
      const lines = [`*Thread* \`${escapeMrkdwn(thread.name)}\`${title}`];
      // Closing a thread does not interrupt a turn, so a closed thread can still be working: say both.
      lines.push(`*State*: ${thread.closed ? "closed, " : ""}${threadStateLabel(thread)}`);
      const age = formatSlackCommandAge(thread.ageMs);
      lines.push(`*Last activity*: ${age === "now" ? age : `${age} ago`}`);
      if (thread.pendingAnswerCount > 0) {
        lines.push(`*Answers not delivered yet*: ${thread.pendingAnswerCount}`);
      }
      return slackCommandMessage(lines.join("\n"));
    }

    case "threads_none":
      return slackCommandMessage(`No open threads in \`${escapeMrkdwn(result.sessionName)}\`.`);

    case "threads": {
      const label = escapeMrkdwn(result.sessionName);
      const lines = result.rows.map((row) => {
        const title = row.title ? ` ${oneLine(row.title)}` : "";
        return `• \`${escapeMrkdwn(row.name)}\`${title} (${formatSlackCommandAge(row.ageMs)}; ${threadStateLabel(row)})`;
      });
      if (result.more > 0) lines.push(`… and ${result.more} more`);
      return slackCommandMessage([`*Open threads in \`${label}\`* (${result.total})`, ...lines].join("\n"));
    }

    case "thread_not_found":
      return slackCommandMessage(
        `I could not find thread \`${escapeMrkdwn(result.ref.slice(0, 80))}\` in \`${escapeMrkdwn(result.sessionName)}\`. See the names with \`${command} threads\`.`,
      );

    case "thread_close_refused":
      return slackCommandMessage(refusalText(result.name, result.code, result.message));

    case "thread_closed":
      return slackCommandMessage(
        result.changed
          ? `Closed thread \`${escapeMrkdwn(result.name)}\`.`
          : `Thread \`${escapeMrkdwn(result.name)}\` was already closed.`,
      );

    case "idle_none": {
      const label = escapeMrkdwn(result.sessionName);
      return slackCommandMessage(
        result.active > 0
          ? `No thread in \`${label}\` has been idle for more than ${result.hours} h: ${result.active} old ${plural(result.active, "thread has", "threads have")} recent activity or work in progress.`
          : `No thread in \`${label}\` has been idle for more than ${result.hours} h.`,
      );
    }

    case "idle_closed": {
      const label = escapeMrkdwn(result.sessionName);
      const lines = [
        `Closed ${result.closed} ${plural(result.closed, "thread", "threads")} idle for more than ${result.hours} h in \`${label}\`.`,
      ];
      for (const { code, count } of result.refused) {
        lines.push(
          `• ${count} refused: \`${code}\`${code === "THREAD_TRIGGERS_PENDING" ? " (still receives active triggers)" : ""}`,
        );
      }
      if (result.active > 0) lines.push(`• ${result.active} skipped: recent activity or work in progress.`);
      if (result.left > 0) {
        lines.push(
          result.closed > 0
            ? `${result.left} more for the next round: run the command again.`
            : `${result.left} more not tried: nothing closed, so running it again will not get further until the refusals above are resolved.`,
        );
      }
      return slackCommandMessage(lines.join("\n"));
    }

    case "stop_timeout":
      return slackCommandMessage(
        "The runtime did not answer in time, so I do not know whether the turn stopped. Check with `status`.",
      );

    case "stop_unreachable":
      return slackCommandMessage("I could not reach the runtime right now. Nothing was interrupted.");

    case "stopped":
      return slackCommandMessage(
        `Interrupted the turn running in \`${escapeMrkdwn(result.sessionName)}\`. The queue goes on.`,
      );

    case "nothing_running":
      return slackCommandMessage(`Nothing running in \`${escapeMrkdwn(result.sessionName)}\`.`);

    case "session_not_active":
      return slackCommandMessage(
        `Session \`${escapeMrkdwn(result.sessionName)}\` has no active runtime on this host: nothing to interrupt.`,
      );

    case "stop_failed":
      return slackCommandMessage(`I could not interrupt (\`${result.code}\`).`);

    case "cloned": {
      const lines = [
        `Cloned \`${escapeMrkdwn(result.sessionName)}\` into <#${result.chatId}> (session \`${escapeMrkdwn(result.cloneName)}\`), with the last ${result.messages} ${plural(result.messages, "message", "messages")} as context${result.redacted ? " (secrets masked)" : ""}.`,
        "The new session goes on by itself: nothing there comes back here.",
      ];
      if (result.inviteFailed) lines.push("I could not invite you: join the channel yourself.");
      return slackCommandMessage(lines.join("\n"));
    }

    case "clone_refused":
      return slackCommandMessage(cloneRefusalText(result.code, command, result.created));

    case "failed":
      return slackCommandMessage("I could not run that right now. Try again in a moment.");
  }
}
