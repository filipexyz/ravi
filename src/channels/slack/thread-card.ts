/**
 * The Block Kit card an agent posts as the root of a thread it opens
 * (`ravi sessions create-thread`).
 *
 * The thread's initial message is the child session's whole brief. Posted as
 * plain text it fills the channel, so the root is a Slack `card` block
 * instead. On live cards the subtitle is the measured phase, the body a short
 * brief, and the footer holds metadata. Slack rejecting `card` falls back to the
 * same content as classic blocks. When the summary leaves part of the brief
 * out, the full brief goes as the first reply inside the thread. Phase changes, waits, close and reopen
 * re-render the card in place (`chat.update`); a report or other progress never does (it stays in the
 * thread).
 *
 * Everything shown comes from text that passes the outbound Knowledge guard:
 * the brief (`text`), the card note (`threadCard.note`) and each decision's
 * question, option labels and full texts, plus the name of the person who
 * asked (`requestedBy`), resolved from the turn's contact. An option whose text
 * the guard changed gets no direct button (`contentWithheld`), and neither does
 * any option of a decision whose question or key it changed (`questionWithheld`).
 */

import type { ThreadCardActivity } from "../../threads/card-activity.js";
import type { SlackBlockKitBlock } from "./block-kit.js";
import { markdownToSlackMrkdwn } from "./mrkdwn.js";
import { decodeLiteralLineBreaks } from "./thread-text.js";
import {
  DECISION_CARD_MAX_DECISIONS,
  decisionCardDecisions,
  type DecisionCardDecisionView,
} from "../../decisions/card-view.js";

export type SlackThreadCardStatus = "open" | "closed" | "reopened" | "waiting";

/** Responder on a card waiting for a decision: opens the answer form (decision-answer.ts). */
export const SLACK_DECISION_ANSWER_ACTION_ID = "ravi_decision_answer";

/** An open decision with a human owner, as the card offers it: the core's view (`decisions/card-view.ts`). */
export type SlackThreadCardDecision = DecisionCardDecisionView;

/** At most this many decisions on one card (the core's limit); Slack allows 25 elements per actions block. */
export const SLACK_DECISION_ANSWER_MAX_BUTTONS = DECISION_CARD_MAX_DECISIONS;

export interface SlackThreadCardState {
  readonly status: SlackThreadCardStatus;
  readonly activity?: ThreadCardActivity;
  /** An open card without activity that is known to run (a cloud run): green, not the neutral "Aberta". */
  readonly running?: boolean;
  /** Latest progress (open, reopened) or the close result (closed). */
  readonly note?: string;
  /** When the card last changed, in ms; shown as Slack-localized time. */
  readonly updatedAt?: number;
  /** The person who asked for the thread, by name. */
  readonly requestedBy?: string;
  /** Requested runtime shape, e.g. `codex · gpt-5.4 · high`; shown only when the caller pinned one. */
  readonly runtime?: string;
  /**
   * The open decisions the card waits on that have a human owner: the card offers Responder for each (up to
   * SLACK_DECISION_ANSWER_MAX_BUTTONS). A button carries the id and the revision only; who may answer, and to which
   * audience, is checked when the form opens and again when it comes back.
   */
  readonly decisions?: readonly SlackThreadCardDecision[];
  /**
   * What a waiting card waits on, as a short label ("CI", "revisão"). Absent: the card waits on a decision,
   * the only wait the card knew before thread waits (thread-wait.ts).
   */
  readonly waitingOn?: string;
}

export interface SlackThreadCardMessage {
  /** Notification and fallback text. */
  readonly text: string;
  /** One Slack `card` block: title, latest note, summary and the status line. */
  readonly blocks: readonly SlackBlockKitBlock[];
  /** The same content as classic blocks, for a workspace or client that rejects `card`. */
  readonly fallbackBlocks: readonly SlackBlockKitBlock[];
  /** The whole brief as Markdown, to post inside the thread when the card summary leaves part of it out. */
  readonly fullBrief?: string;
}

// Slack card block limits: title and subtitle 150, body and subtext 200.
const TITLE_MAX_LENGTH = 150;
const SUBTITLE_MAX_LENGTH = 150;
const BODY_MAX_LENGTH = 200;
const SUBTEXT_MAX_LENGTH = 200;

const STATUS_LABELS: Record<SlackThreadCardStatus, string> = {
  waiting: ":large_yellow_circle: *Aguardando decisão*",
  open: ":white_circle: *Aberta*",
  closed: ":white_check_mark: *Concluída*",
  reopened: ":arrows_counterclockwise: *Reaberta*",
};

const NOTE_LABELS: Record<SlackThreadCardStatus, string> = {
  waiting: "Decisão pendente",
  open: "Progresso",
  closed: "Resultado",
  reopened: "Progresso",
};

function activityLine(activity: ThreadCardActivity): [string, string] {
  switch (activity.kind) {
    case "queued":
      return [":white_circle:", activity.position ? `Na fila · ${activity.position}º na retomada` : "Na fila"];
    case "running":
      return [
        ":large_green_circle:",
        activity.behind
          ? `Em andamento · ${activity.behind} ${activity.behind === 1 ? "mensagem pendente" : "mensagens pendentes"}`
          : "Em andamento",
      ];
    case "starting":
      return [":white_circle:", "Aguardando início"];
    case "credential":
      return [":large_yellow_circle:", "Aguardando credencial"];
    case "idle":
      return [":white_circle:", "Turno concluído"];
    case "interrupted":
      return [":large_yellow_circle:", "Interrompida"];
    case "attention":
      return [":large_yellow_circle:", "Precisa de atenção"];
    case "failed":
      return [":red_circle:", "Falha na execução"];
    case "unknown":
      return [":white_circle:", "Estado indisponível"];
  }
}

export function buildSlackThreadCard(rawBrief: string, state: SlackThreadCardState): SlackThreadCardMessage {
  // Threads opened before the CLI decoded shell-typed `\n` still store them literally.
  const brief = decodeLiteralLineBreaks(rawBrief);
  const { title, body } = splitSlackThreadBrief(brief);
  const summary = body ? fitMrkdwn(body, state.activity ? 125 : BODY_MAX_LENGTH) : undefined;
  const truncated = summary !== undefined && summary.cut;
  const note = state.note === undefined ? undefined : decodeLiteralLineBreaks(state.note).trim();
  const waitingOn = state.status === "waiting" ? state.waitingOn?.trim() : undefined;
  const noteLabel = `*${waitingOn ? "Aguardando" : NOTE_LABELS[state.status]}:* `;
  const noteText = note ? fitMrkdwn(note, SUBTITLE_MAX_LENGTH - noteLabel.length) : undefined;

  const activity = state.status === "open" && state.activity ? activityLine(state.activity) : null;
  const status = activity
    ? []
    : [
        waitingOn
          ? `:large_yellow_circle: *Aguardando ${escapeSlackText(waitingOn)}*`
          : state.status === "open" && state.running
            ? ":large_green_circle: *Em andamento*"
            : STATUS_LABELS[state.status],
      ];
  const requestedBy = state.requestedBy?.trim();
  const runtime = state.runtime?.trim();
  if (runtime && !activity) status.push(`runtime ${escapeSlackText(runtime)}`);
  if (requestedBy) status.push(`pedido por ${escapedWithin(requestedBy, 80)}`);
  if (state.updatedAt !== undefined && !activity) status.push(slackLocalTime(state.updatedAt));
  if (truncated) status.push("instruções completas na thread");
  if (activity && runtime) status.push(escapedWithin(runtime, 90));
  // The card block keeps a subtext even when nobody is named and no runtime is set.
  const statusLine = joinWithin(status, SUBTEXT_MAX_LENGTH).slice(0, SUBTEXT_MAX_LENGTH) || "Thread do Ravi";
  const subtitle = activity ? `${activity[0]} *${activity[1]}*` : noteText ? `${noteLabel}${noteText.text}` : undefined;
  const progress = activity && noteText ? `${noteLabel}${noteText.text}` : undefined;
  const detail = progress ?? summary?.text;

  const card: SlackBlockKitBlock = {
    type: "card",
    block_id: "ravi_thread_card",
    title: { type: "mrkdwn", text: escapedWithin(title, TITLE_MAX_LENGTH), verbatim: false },
    ...(subtitle ? { subtitle: { type: "mrkdwn", text: subtitle, verbatim: false } } : {}),
    ...(detail ? { body: { type: "mrkdwn", text: detail, verbatim: false } } : {}),
    subtext: { type: "mrkdwn", text: statusLine, verbatim: false },
  };

  const fallbackBlocks: SlackBlockKitBlock[] = [
    { type: "header", block_id: "ravi_thread_title", text: { type: "plain_text", text: title, emoji: true } },
    ...(subtitle ? [{ type: "section", block_id: "ravi_thread_note", text: { type: "mrkdwn", text: subtitle } }] : []),
    ...(detail ? [{ type: "section", block_id: "ravi_thread_summary", text: { type: "mrkdwn", text: detail } }] : []),
    { type: "context", block_id: "ravi_thread_status", elements: [{ type: "mrkdwn", text: statusLine }] },
  ];

  // The only control on a card is Responder, for the decisions a person owns. Closing and stopping a thread
  // are typed commands (`/ravi close <thread>`, `/ravi stop <thread>`), not buttons.
  const controls = [...(state.status === "waiting" && state.decisions?.length ? decisionBlocks(state.decisions) : [])];

  return {
    text: activity
      ? [
          escapedWithin(title, TITLE_MAX_LENGTH),
          activity[1],
          ...(note ? [escapedWithin(note, SUBTITLE_MAX_LENGTH)] : []),
        ].join(" — ")
      : state.status === "waiting"
        ? `${title} — Aguardando ${waitingOn ? escapeSlackText(waitingOn) : "decisão"}: ${note ? escapedWithin(note, SUBTITLE_MAX_LENGTH) : ""}`.trimEnd()
        : state.status === "closed"
          ? [
              escapedWithin(title, TITLE_MAX_LENGTH),
              "Concluída",
              ...(note ? [escapedWithin(note, SUBTITLE_MAX_LENGTH)] : []),
            ].join(" — ")
          : title,
    blocks: [card, ...controls],
    fallbackBlocks: [...fallbackBlocks, ...controls],
    ...(truncated ? { fullBrief: `**Instruções completas**\n\n${brief.trim()}` } : {}),
  };
}

/** `<decision id>:<revision>`, the only thing the Responder button carries. */
export function encodeSlackDecisionAnswerValue(decision: { readonly id: string; readonly revision: number }): string {
  return `${decision.id}:${decision.revision}`;
}

export function parseSlackDecisionAnswerValue(value: unknown): { id: string; revision: number } | null {
  if (typeof value !== "string") return null;
  const match = /^(dec_[A-Za-z0-9_-]{1,64}):([1-9][0-9]{0,8})$/.exec(value.trim());
  return match ? { id: match[1]!, revision: Number(match[2]) } : null;
}

/**
 * The card's Responder buttons for the pending decisions of a thread: one per decision a person owns, in order. When
 * the thread waits on more than one decision (any owner), each button names its decision's key, so a lone person-owned
 * question behind an agent's is never answered from an unnamed button.
 */
export function slackThreadCardDecisions(
  pending: Parameters<typeof decisionCardDecisions>[0],
): SlackThreadCardDecision[] {
  return decisionCardDecisions(pending);
}

/** Each Responder's action id: the first is the base id, the next ones add `_2`, `_3`… (unique within the block). */
export function slackDecisionAnswerActionId(index: number): string {
  return index === 0 ? SLACK_DECISION_ANSWER_ACTION_ID : `${SLACK_DECISION_ANSWER_ACTION_ID}_${index + 1}`;
}

export function isSlackDecisionAnswerActionId(value: unknown): boolean {
  return typeof value === "string" && /^ravi_decision_answer(?:_[2-9])?$/.test(value);
}

/** `<decision id>:<revision>:<option id>`, the only thing an option button carries. */
export function encodeSlackDecisionOptionValue(decision: {
  readonly id: string;
  readonly revision: number;
  readonly optionId: string;
}): string {
  return `${decision.id}:${decision.revision}:${decision.optionId}`;
}

export function parseSlackDecisionOptionValue(
  value: unknown,
): { id: string; revision: number; optionId: string } | null {
  if (typeof value !== "string") return null;
  const match = /^(dec_[A-Za-z0-9_-]{1,64}):([1-9][0-9]{0,8}):([a-z0-9][a-z0-9_-]{0,31})$/.exec(value.trim());
  return match ? { id: match[1]!, revision: Number(match[2]), optionId: match[3]! } : null;
}

/** An option button's action id: decision index and option index (unique within the message). */
export function slackDecisionOptionActionId(decisionIndex: number, optionIndex: number): string {
  return `ravi_decision_option_${decisionIndex + 1}_${optionIndex + 1}`;
}

export function isSlackDecisionOptionActionId(value: unknown): boolean {
  return parseSlackDecisionOptionActionId(value) !== null;
}

/** The position an option button's action id names (0-based), or null for any other id. */
export function parseSlackDecisionOptionActionId(
  value: unknown,
): { decisionIndex: number; optionIndex: number } | null {
  if (typeof value !== "string") return null;
  const match = /^ravi_decision_option_([1-5])_([1-6])$/.exec(value);
  return match ? { decisionIndex: Number(match[1]) - 1, optionIndex: Number(match[2]) - 1 } : null;
}

const RISK_NOTES = { irreversible: "irreversível", unknown: "risco não informado" } as const;

/**
 * The controls for the pending decisions a person owns, in the order the core offers them (`decisionCardDecisions`):
 *
 * - a decision with a structured choice shows its whole question and, when an option's full text says more than its
 *   label, that text (what is recorded), then one button per option plus "Outra resposta…" (the form). A button
 *   carries only `id:revision:option`; its action id names its position, which the click is checked against. An
 *   option whose risk is not `none` is red and records nothing on the click: it opens the form with the option marked
 *   and the confirmation box. The recommended option is only highlighted.
 * - decisions without a choice share one block of Responder buttons, as before.
 *
 * Everything the decision supplies (question, labels, full texts) is plain text: nothing in it formats or mentions.
 */
export function decisionBlocks(
  decisions: readonly SlackThreadCardDecision[],
  presentation?: string,
): SlackBlockKitBlock[] {
  const shown = decisions.slice(0, SLACK_DECISION_ANSWER_MAX_BUTTONS);
  const blocks: SlackBlockKitBlock[] = [];
  const responders: Record<string, unknown>[] = [];
  shown.forEach((decision, index) => {
    const options = decision.options ?? [];
    if (!options.length) {
      responders.push({
        type: "button",
        action_id: presentation ? "ravi_private_decision" : slackDecisionAnswerActionId(index),
        text: {
          type: "plain_text",
          text: decision.key ? `Responder: ${decision.key.slice(0, 40)}` : "Responder",
          emoji: true,
        },
        ...(index === 0 ? { style: "primary" } : {}),
        value: presentation ?? encodeSlackDecisionAnswerValue(decision),
      });
      return;
    }
    const heading = [decision.key, decision.question].filter(Boolean).join(": ");
    if (heading)
      blocks.push({
        type: "section",
        block_id: `ravi_decision_question_${index + 1}`,
        text: { type: "plain_text", text: heading.slice(0, 2900), emoji: false },
      });
    // Two options with the same label are told apart by their position, here and on the button.
    const labels = options.map((option) => option.label);
    const repeated = new Set(labels.filter((label, at) => labels.indexOf(label) !== at));
    const shownLabel = (label: string, at: number) => (repeated.has(label) ? `${at + 1}. ${label}` : label);
    // Two buttons that would read the same once the client abbreviates them (the target only at the end of long labels)
    // let a click record an option the person could not tell apart: then no option of this decision gets a button.
    // The permanent "Outra resposta…" button counts too: an option with that label would close the decision from a
    // button that reads like the form's.
    const lookAlike = slackButtonsLookAlike([
      ...options.flatMap((option, at) => (option.contentWithheld ? [] : [shownLabel(option.label, at)])),
      SLACK_DECISION_OTHER_ANSWER_LABEL,
    ]);
    const numbered =
      presentation &&
      options.some((o, at) => !o.contentWithheld && shownLabel(o.label, at).length > SLACK_BUTTON_VISIBLE_CHARS);
    const captions = options.map((o, at) => (numbered ? shortAction(o.label) : shownLabel(o.label, at)));
    const visible = captions.filter((_, at) => !options[at]!.contentWithheld);
    const noDirectButtons =
      decision.questionWithheld ||
      lookAlike ||
      !visible.length ||
      visible.includes("") ||
      slackButtonsLookAlike([...visible, SLACK_DECISION_OTHER_ANSWER_LABEL]);
    const formLabel =
      presentation && options.every((o) => o.contentWithheld)
        ? "Responder"
        : noDirectButtons
          ? "Escolher…"
          : SLACK_DECISION_OTHER_ANSWER_LABEL;
    const buttonLabel = (at: number) => (numbered ? `${at + 1}. ${captions[at]}` : captions[at]!);
    // A full text that says more than its label, and a button text (with its number) long enough for the client to
    // abbreviate, are written out whole here: the person sees every option's effect before the click, whatever the button shows.
    const details = options.flatMap((option, at) => {
      if (presentation && option.contentWithheld) return [];
      const label = shownLabel(option.label, at);
      if (
        !numbered &&
        !noDirectButtons &&
        option.fullText === option.label &&
        label.length <= SLACK_BUTTON_VISIBLE_CHARS
      )
        return [];
      // The full effect already includes the label's prefix. Keep the number for repeated labels.
      const prefix = numbered || repeated.has(option.label) ? String(at + 1) + ". " : "";
      return [prefix + option.fullText];
    });
    // Spread the complete effects across sections without cutting a line.
    const paired = !!presentation && !noDirectButtons && details.length > 0;
    if (!paired)
      packSlackSectionLines(details).forEach((text, part) => {
        blocks.push({
          type: "section",
          block_id:
            part === 0 ? `ravi_decision_details_${index + 1}` : `ravi_decision_details_${index + 1}_${part + 1}`,
          text: { type: "plain_text", text, emoji: false },
        });
      });
    const elements = [
      // An option whose text the outbound guard changed here gets no button: the click would record text the person
      // did not see. The private form also omits this effect. The action id keeps the option's
      // position among all options, so the other buttons still name theirs.
      ...options.flatMap((option, optionIndex) =>
        noDirectButtons || option.contentWithheld
          ? []
          : [
              {
                type: "button",
                action_id: presentation
                  ? `ravi_private_decision_${optionIndex + 1}`
                  : slackDecisionOptionActionId(index, optionIndex),
                text: { type: "plain_text", text: buttonLabel(optionIndex), emoji: false },
                // Risk outranks the recommendation: a recommended irreversible option is still red.
                ...((presentation ? option.risk === "irreversible" : option.needsConfirmation)
                  ? { style: "danger" }
                  : option.recommended
                    ? { style: "primary" }
                    : {}),
                value: presentation
                  ? `${presentation}:${option.id}`
                  : encodeSlackDecisionOptionValue({
                      id: decision.id,
                      revision: decision.revision,
                      optionId: option.id,
                    }),
              },
            ],
      ),
      {
        type: "button",
        action_id: presentation ? "ravi_private_decision" : slackDecisionAnswerActionId(index),
        text: { type: "plain_text", text: formLabel, emoji: false },
        value: presentation ?? encodeSlackDecisionAnswerValue(decision),
      },
    ];
    if (paired) {
      let position = 0;
      options.forEach((option, at) => {
        if (option.contentWithheld) return;
        const prefix = numbered || repeated.has(option.label) ? `${at + 1}. ` : "";
        if (numbered || option.fullText !== option.label || option.recommended) {
          blocks.push({
            type: "section",
            block_id: `ravi_decision_effect_${at + 1}`,
            text: {
              type: "plain_text",
              text: prefix + option.fullText + (option.recommended ? " · Recomendada" : ""),
              emoji: false,
            },
          });
        }
        blocks.push({ type: "actions", block_id: `ravi_decision_action_${at + 1}`, elements: [elements[position++]!] });
      });
    }
    blocks.push({
      type: "actions",
      block_id: `ravi_decision_options_${index + 1}`,
      elements: paired ? elements.slice(-1) : elements,
    });
    const notes = [
      ...(decision.questionWithheld
        ? ["Parte da pergunta foi omitida nesta conversa."]
        : (presentation || noDirectButtons) && options.some((option) => option.contentWithheld)
          ? ["Parte das opções foi omitida nesta conversa"]
          : []),
      ...(presentation ? [] : options)
        .map((option, at) => (option.contentWithheld && !noDirectButtons ? shownLabel(option.label, at) : null))
        .filter((label): label is string => label !== null)
        .map((label) => `${label}: conteúdo omitido neste canal; responda em “Outra resposta…”`),
      ...(presentation ? ["Confirme no formulário"] : []),
      ...options
        .filter(
          (option) =>
            !option.contentWithheld && option.needsConfirmation && (!presentation || option.risk === "irreversible"),
        )
        .map(
          (option) =>
            `${option.label}: ${RISK_NOTES[option.risk === "irreversible" ? "irreversible" : "unknown"]}, pede confirmação`,
        ),
      ...options.filter((option) => !paired && option.recommended).map((option) => `Recomendada: ${option.label}`),
    ];
    if (notes.length)
      blocks.push({
        type: "context",
        block_id: `ravi_decision_notes_${index + 1}`,
        elements: [{ type: "plain_text", text: notes.join(" · ").slice(0, 2900), emoji: false }],
      });
  });
  if (responders.length) blocks.push({ type: "actions", block_id: "ravi_decision_actions", elements: responders });
  return blocks;
}

/** The label of the button that opens the form, next to a decision's option buttons. */
export const SLACK_DECISION_OTHER_ANSWER_LABEL = "Outra resposta…";

/**
 * Where a Slack client may start abbreviating a button's text: the field takes 75 characters, and the Block Kit button
 * reference says the client may abbreviate the label from about 30. No visible width is guaranteed.
 */
export const SLACK_BUTTON_VISIBLE_CHARS = 30;

/** Leave room for "6. " and an ellipsis. Never split a word or invent a verb from the effect. */
function shortAction(label: string): string {
  const limit = SLACK_BUTTON_VISIBLE_CHARS - 3;
  if (label.length <= limit) return label;
  const space = label.lastIndexOf(" ", limit - 1);
  return space > 0 ? label.slice(0, space) + "…" : "";
}

/**
 * Whether two of these button texts may read the same: compared in canonical Unicode form (NFC), whitespace collapsed,
 * cut where the client may abbreviate. Only the comparison is normalized; the text shown stays the original.
 */
export function slackButtonsLookAlike(texts: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const text of texts) {
    const visible = text.normalize("NFC").replace(/\s+/g, " ").trim().slice(0, SLACK_BUTTON_VISIBLE_CHARS);
    if (seen.has(visible)) return true;
    seen.add(visible);
  }
  return false;
}

/** The most text one card section carries (Slack allows 3000). */
const SLACK_SECTION_TEXT_MAX = 2900;

/** Lines joined into as few section texts as fit, each under SLACK_SECTION_TEXT_MAX, no line ever split or cut. */
export function packSlackSectionLines(lines: readonly string[]): string[] {
  const parts: string[] = [];
  let current = "";
  for (const line of lines) {
    const next = current ? `${current}\n${line}` : line;
    if (current && next.length > SLACK_SECTION_TEXT_MAX) {
      parts.push(current);
      current = line;
    } else current = next;
  }
  if (current) parts.push(current);
  return parts;
}

/** True when Slack refused the blocks themselves (a block type it does not know, a bad field). */
export function isSlackInvalidBlocksError(error: unknown): boolean {
  const slackError = (error as { slackError?: unknown } | null)?.slackError;
  return typeof slackError === "string" && slackError.startsWith("invalid_blocks");
}

/** Markdown cut to fit `maxLength` once converted to mrkdwn (links grow when converted). */
function fitMrkdwn(source: string, maxLength: number): { text: string; cut: boolean } {
  const whole = source.trim();
  let limit = maxLength;
  while (limit > 20) {
    const cutSource = truncateAtBoundary(whole, limit);
    const text = markdownToSlackMrkdwn(cutSource);
    if (text.length <= maxLength) return { text, cut: cutSource !== whole };
    limit = Math.floor(limit * 0.8);
  }
  return { text: `${escapeSlackText(whole).slice(0, maxLength - 1)}…`, cut: true };
}

/** Join parts with " · ", dropping trailing parts that would pass `maxLength`. */
function joinWithin(parts: string[], maxLength: number): string {
  let line = parts[0] ?? "";
  for (const part of parts.slice(1)) {
    const next = `${line}  ·  ${part}`;
    if (next.length > maxLength) break;
    line = next;
  }
  return line;
}

/**
 * Title (first non-empty line, as plain text) and the rest of the brief. A
 * first line too long for a header gives its first sentence as the title, or
 * failing that its start, with the whole line kept in the body.
 */
export function splitSlackThreadBrief(brief: string): { title: string; body?: string } {
  const lines = brief.trim().split(/\r?\n/);
  const firstIndex = lines.findIndex((line) => line.trim());
  if (firstIndex < 0) return { title: "Thread" };
  const firstLine = lines[firstIndex]?.trim() ?? "";
  const rest = lines
    .slice(firstIndex + 1)
    .join("\n")
    .trim();
  const title = plainTitle(firstLine);
  if (title.length <= TITLE_MAX_LENGTH) return { title: title || "Thread", ...(rest ? { body: rest } : {}) };

  const sentence = /^(.+?[.!?])\s+(.+)$/s.exec(firstLine);
  const sentenceTitle = sentence ? plainTitle(sentence[1] ?? "") : "";
  if (sentence && sentenceTitle && sentenceTitle.length <= TITLE_MAX_LENGTH) {
    const body = [sentence[2]?.trim(), rest].filter(Boolean).join("\n");
    return { title: sentenceTitle, ...(body ? { body } : {}) };
  }
  return {
    title: `${title.slice(0, TITLE_MAX_LENGTH - 1).trimEnd()}…`,
    body: [firstLine, rest].filter(Boolean).join("\n"),
  };
}

function plainTitle(line: string): string {
  return line
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/!?\[([^\]]+)\]\([^)\s]+\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`]*)`/g, "$1")
    .trim();
}

/** Cut text at a sentence or word boundary, with an ellipsis when it was cut mid-sentence. */
function truncateAtBoundary(text: string, maxLength: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;
  const window = trimmed.slice(0, maxLength);
  const sentenceEnd = Math.max(
    window.lastIndexOf(". "),
    window.lastIndexOf("! "),
    window.lastIndexOf("? "),
    window.lastIndexOf("\n"),
  );
  if (sentenceEnd >= maxLength * 0.5) return window.slice(0, sentenceEnd + 1).trimEnd();
  const wordEnd = window.lastIndexOf(" ");
  const cut = wordEnd >= maxLength * 0.5 ? window.slice(0, wordEnd) : window.slice(0, maxLength - 1);
  return `${cut.trimEnd()}…`;
}

/** Escaped text within `maxLength`, cut before escaping so no entity is split. */
function escapedWithin(text: string, maxLength: number): string {
  let cut = text;
  let escaped = escapeSlackText(cut);
  while (escaped.length > maxLength && cut.length > 1) {
    cut = `${cut.slice(0, Math.max(1, cut.length - (escaped.length - maxLength) - 1)).trimEnd()}…`;
    escaped = escapeSlackText(cut);
  }
  return escaped;
}

function escapeSlackText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function slackLocalTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const fallback = new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 16);
  return `<!date^${seconds}^{date_short_pretty} {time}|${fallback} UTC>`;
}
