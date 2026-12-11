/**
 * The Block Kit card an agent posts as the root of a thread it opens
 * (`ravi sessions create-thread`).
 *
 * The thread's initial message is the child session's whole brief. Posted as
 * plain text it fills the channel, so the root is a Slack `card` block
 * instead: the first line as the title, the latest progress or result as the
 * subtitle, a short summary of the rest as the body, and a status line (status,
 * who asked, when) as the subtext. Slack rejecting `card` falls back to the
 * same content as classic blocks. When the summary leaves part of the brief
 * out, the full brief goes as the first reply inside the thread. Report, close and reopen re-render the
 * card in place (`chat.update`) with the new status and the latest progress or
 * result.
 *
 * Everything shown comes from text that passes the outbound Knowledge guard:
 * the brief (`text`) and the card note (`threadCard.note`), plus the name of
 * the person who asked (`requestedBy`), resolved from the turn's contact.
 */

import type { SlackBlockKitBlock } from "./block-kit.js";
import { markdownToSlackMrkdwn } from "./mrkdwn.js";
import { decodeLiteralLineBreaks } from "./thread-text.js";

export type SlackThreadCardStatus = "open" | "closed" | "reopened" | "waiting";

/** Responder on a card waiting for a decision: opens the answer form (decision-answer.ts). */
export const SLACK_DECISION_ANSWER_ACTION_ID = "ravi_decision_answer";

/** One option of a decision's structured choice, as the card shows it (the core's `DecisionChoiceOption`). */
export interface SlackThreadCardOption {
  readonly id: string;
  /** The button text (up to 70 characters). */
  readonly label: string;
  /** Anything but `none` records only through the form, after the person confirms the full effect. */
  readonly risk: "none" | "irreversible" | "unknown";
  /** Only a highlight: never preselected, never recorded by itself. */
  readonly recommended?: boolean;
}

/** An open decision with a human owner, as the card offers it. */
export interface SlackThreadCardDecision {
  readonly id: string;
  readonly revision: number;
  /** Short label for the button when the card offers more than one. */
  readonly key?: string;
  /** The question, shown above its buttons when the card waits on more than one decision. */
  readonly question?: string;
  /** The structured choice: one button per option, plus "Outra resposta…" (the form). */
  readonly options?: readonly SlackThreadCardOption[];
}

/** The last answer recorded on this thread's card, shown once nothing else is pending. */
export interface SlackThreadCardAnswer {
  /** Who answered, by name; absent when the name is not known. */
  readonly by?: string;
  readonly at: number;
  /** The chosen option's label, or the start of a free-text answer. */
  readonly label: string;
  /** True when the answer was free text ("outra resposta"). */
  readonly freeText?: boolean;
}

/** At most this many Responder buttons on one card; Slack allows 25 elements per actions block. */
export const SLACK_DECISION_ANSWER_MAX_BUTTONS = 5;

export interface SlackThreadCardState {
  readonly status: SlackThreadCardStatus;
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
  /** The last recorded answer, shown while the card waits on nothing else. */
  readonly answered?: SlackThreadCardAnswer;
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
  open: ":large_green_circle: *Em andamento*",
  closed: ":white_check_mark: *Concluída*",
  reopened: ":arrows_counterclockwise: *Reaberta*",
};

const NOTE_LABELS: Record<SlackThreadCardStatus, string> = {
  waiting: "Decisão pendente",
  open: "Progresso",
  closed: "Resultado",
  reopened: "Progresso",
};

export function buildSlackThreadCard(rawBrief: string, state: SlackThreadCardState): SlackThreadCardMessage {
  // Threads opened before the CLI decoded shell-typed `\n` still store them literally.
  const brief = decodeLiteralLineBreaks(rawBrief);
  const { title, body } = splitSlackThreadBrief(brief);
  const summary = body ? fitMrkdwn(body, BODY_MAX_LENGTH) : undefined;
  const truncated = summary !== undefined && summary.cut;
  const note = state.note === undefined ? undefined : decodeLiteralLineBreaks(state.note).trim();
  const waitingOn = state.status === "waiting" ? state.waitingOn?.trim() : undefined;
  const noteLabel = `*${waitingOn ? "Aguardando" : NOTE_LABELS[state.status]}:* `;
  const noteText = note ? fitMrkdwn(note, SUBTITLE_MAX_LENGTH - noteLabel.length) : undefined;

  const status = [
    waitingOn ? `:large_yellow_circle: *Aguardando ${escapeSlackText(waitingOn)}*` : STATUS_LABELS[state.status],
  ];
  const requestedBy = state.requestedBy?.trim();
  const runtime = state.runtime?.trim();
  if (runtime) status.push(`runtime ${escapeSlackText(runtime)}`);
  if (requestedBy) status.push(`pedido por ${escapeSlackText(requestedBy)}`);
  if (state.updatedAt !== undefined) status.push(slackLocalTime(state.updatedAt));
  if (truncated) status.push("instruções completas na thread");
  const statusLine = joinWithin(status, SUBTEXT_MAX_LENGTH);

  const card: SlackBlockKitBlock = {
    type: "card",
    block_id: "ravi_thread_card",
    title: { type: "mrkdwn", text: escapedWithin(title, TITLE_MAX_LENGTH), verbatim: false },
    ...(noteText ? { subtitle: { type: "mrkdwn", text: `${noteLabel}${noteText.text}`, verbatim: false } } : {}),
    ...(summary ? { body: { type: "mrkdwn", text: summary.text, verbatim: false } } : {}),
    subtext: { type: "mrkdwn", text: statusLine, verbatim: false },
  };

  const fallbackBlocks: SlackBlockKitBlock[] = [
    { type: "header", block_id: "ravi_thread_title", text: { type: "plain_text", text: title, emoji: true } },
    ...(noteText
      ? [
          {
            type: "section",
            block_id: "ravi_thread_note",
            text: { type: "mrkdwn", text: `${noteLabel}${noteText.text}` },
          },
        ]
      : []),
    ...(summary
      ? [{ type: "section", block_id: "ravi_thread_summary", text: { type: "mrkdwn", text: summary.text } }]
      : []),
    { type: "context", block_id: "ravi_thread_status", elements: [{ type: "mrkdwn", text: statusLine }] },
  ];

  // The only control on a card is Responder, for the decisions a person owns. Closing and stopping a thread
  // are typed commands (`/ravi close <thread>`, `/ravi stop <thread>`), not buttons.
  const controls = [
    ...(state.status === "waiting" && state.decisions?.length ? decisionBlocks(state.decisions) : []),
    ...(!state.decisions?.length && state.answered ? [answeredBlock(state.answered)] : []),
  ];

  return {
    text:
      state.status === "waiting"
        ? `${title} — Aguardando ${waitingOn ? escapeSlackText(waitingOn) : "decisão"}: ${note ? escapedWithin(note, SUBTITLE_MAX_LENGTH) : ""}`.trimEnd()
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
  pending: readonly {
    id: string;
    revision: number;
    key: string;
    ownerType: string;
    choice?: {
      question: string;
      options: readonly { id: string; label: string; risk: SlackThreadCardOption["risk"] }[];
      recommendation: { optionId: string | null } | null;
    } | null;
  }[],
): SlackThreadCardDecision[] {
  const named = pending.length > 1;
  return pending
    .filter((decision) => decision.ownerType === "human")
    .map((decision) => {
      const choice = decision.choice;
      const recommended = choice?.recommendation?.optionId ?? null;
      return {
        id: decision.id,
        revision: decision.revision,
        ...(named ? { key: decision.key } : {}),
        ...(choice
          ? {
              question: choice.question,
              options: choice.options.map((option) => ({
                id: option.id,
                label: option.label,
                risk: option.risk,
                ...(option.id === recommended ? { recommended: true } : {}),
              })),
            }
          : {}),
      };
    });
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
  return typeof value === "string" && /^ravi_decision_option_[1-5]_[1-6]$/.test(value);
}

const RISK_NOTES = { irreversible: "irreversível", unknown: "risco não informado" } as const;

/**
 * The controls for the pending decisions a person owns, in order (up to SLACK_DECISION_ANSWER_MAX_BUTTONS):
 *
 * - a decision with a structured choice gets its own block of buttons, one per option plus "Outra resposta…" (the
 *   form). A button carries only `id:revision:option`; who may answer and whether the card is current are checked
 *   when the click comes back. An option whose risk is not `none` is red and records nothing on the click: it opens
 *   the form with the option marked and the confirmation box. The recommended option is only highlighted.
 * - decisions without a choice share one block of Responder buttons, as before.
 *
 * With more than one decision, each one names its key (and its question, for a choice) so a lone person-owned
 * question behind an agent's is never answered from an unnamed button.
 */
function decisionBlocks(decisions: readonly SlackThreadCardDecision[]): SlackBlockKitBlock[] {
  const shown = decisions.slice(0, SLACK_DECISION_ANSWER_MAX_BUTTONS);
  const blocks: SlackBlockKitBlock[] = [];
  const responders: Record<string, unknown>[] = [];
  shown.forEach((decision, index) => {
    const options = decision.options ?? [];
    if (!options.length) {
      responders.push({
        type: "button",
        action_id: slackDecisionAnswerActionId(index),
        text: {
          type: "plain_text",
          text: decision.key ? `Responder: ${decision.key.slice(0, 40)}` : "Responder",
          emoji: true,
        },
        ...(index === 0 ? { style: "primary" } : {}),
        value: encodeSlackDecisionAnswerValue(decision),
      });
      return;
    }
    if (decision.key || (shown.length > 1 && decision.question)) {
      const heading = [decision.key, decision.question].filter(Boolean).join(": ");
      blocks.push({
        type: "section",
        block_id: `ravi_decision_question_${index + 1}`,
        text: { type: "plain_text", text: heading.slice(0, 2900), emoji: false },
      });
    }
    // Two options with the same label are told apart by their position.
    const labels = options.map((option) => option.label);
    const repeated = new Set(labels.filter((label, at) => labels.indexOf(label) !== at));
    blocks.push({
      type: "actions",
      block_id: `ravi_decision_options_${index + 1}`,
      elements: [
        ...options.map((option, optionIndex) => ({
          type: "button",
          action_id: slackDecisionOptionActionId(index, optionIndex),
          text: {
            type: "plain_text",
            text: repeated.has(option.label) ? `${optionIndex + 1}. ${option.label}` : option.label,
            emoji: false,
          },
          // Risk outranks the recommendation: a recommended irreversible option is still red.
          ...(option.risk !== "none" ? { style: "danger" } : option.recommended ? { style: "primary" } : {}),
          value: encodeSlackDecisionOptionValue({ id: decision.id, revision: decision.revision, optionId: option.id }),
        })),
        {
          type: "button",
          action_id: slackDecisionAnswerActionId(index),
          text: { type: "plain_text", text: "Outra resposta…", emoji: false },
          value: encodeSlackDecisionAnswerValue(decision),
        },
      ],
    });
    const notes = [
      ...options
        .filter((option) => option.risk !== "none")
        .map((option) => `${option.label}: ${RISK_NOTES[option.risk as "irreversible" | "unknown"]}, pede confirmação`),
      ...options.filter((option) => option.recommended).map((option) => `Recomendada: ${option.label}`),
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

/** The answer the card records once nothing else is pending: who, when and what. */
function answeredBlock(answer: SlackThreadCardAnswer): SlackBlockKitBlock {
  const what = answer.freeText ? `outra resposta: ${answer.label}` : answer.label;
  const who = answer.by ? ` por ${escapeSlackText(answer.by)}` : "";
  return {
    type: "context",
    block_id: "ravi_decision_answered",
    elements: [
      {
        type: "mrkdwn",
        text: `:white_check_mark: *Resposta registrada*${who} ${slackLocalTime(answer.at)}: ${escapeSlackText(what).slice(0, 150)}`,
      },
    ],
  };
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
