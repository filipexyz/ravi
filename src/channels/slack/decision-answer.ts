/**
 * Responder on a Ravi thread card waiting for a decision: the owner answers without typing the decision's id or scope.
 *
 * Two halves, split by what each process holds:
 *
 * - The Socket Mode runner opens the form. A click on Responder carries a `trigger_id` that Slack honours for three
 *   seconds, so the runner opens the modal itself (`views.open`), and only for the real card: the clicked message must
 *   be the root of the decision's own thread, the decision open at the card's revision, and the person who clicked its
 *   owner. The form shows the stored question (never the clicked message's text), and its Slack view id is recorded on
 *   the decision (`card-form-opened`). A form the runner did not open this way never answers: another app's or an
 *   agent's modal (`ravi slack modals-open`) can copy the callback id, not that record.
 * - The runner also refuses, inside the form, a submission the core would refuse for its shape (empty, or an org
 *   answer over the wide limit), so the person keeps the draft.
 * - The daemon records the answer. The form's submission is a `view_submission` the runner publishes on
 *   `ravi.inbound.interaction`, like every other click. Here it must match a recorded form (same view, person, card
 *   and revision) and then becomes one call to the core (`answerDecisionFromOwnerCard`), with the Slack user id of the
 *   payload as the verified sender. The core decides again who that person is, whether they own the decision,
 *   whether the card is still current and whether they may widen it.
 *
 * The answer reaches the person privately (ephemeral in the thread). Spec: decisions (owner answers on the card).
 */

import { resolveVerifiedSenderOwner } from "../../approval/grantor.js";
import {
  answerDecisionFromOwnerCard,
  type OwnerCardAnswerOutcome,
  type OwnerCardRefusal,
} from "../../decisions/owner-card.js";
import { WIDE_DECISION_ANSWER_MAX } from "../../decisions/service.js";
import { decisionCardAnswer, decisionCardDecisions, decisionCardShowsOption } from "../../decisions/card-view.js";
import { getContactById } from "../../contacts.js";
import {
  findDecisionCardClick,
  findDecisionCardForm,
  getDecision,
  listDecisions,
  recordDecisionCardClick,
  recordDecisionCardForm,
} from "../../decisions/store.js";
import type { Decision } from "../../decisions/types.js";
import { decisionOptionNeedsConfirmation, type DecisionChoice } from "../../decisions/question.js";
import { nats as runtimeNats } from "../../nats.js";
import { logger } from "../../utils/logger.js";
import { requestReply as runtimeRequestReply } from "../../utils/request-reply.js";
import type { SlackWebApiClient } from "./client.js";
import { createEnvelopeDedupe } from "./envelope-dedupe.js";
import "./grantors.js";
import { getSlackThreadLifecycle } from "./thread-lifecycle-store.js";
import {
  isSlackDecisionAnswerActionId,
  isSlackDecisionOptionActionId,
  parseSlackDecisionAnswerValue,
  parseSlackDecisionOptionActionId,
  parseSlackDecisionOptionValue,
} from "./thread-card.js";
import { isInstallationOwner } from "../../decisions/org-tag.js";
import type { SlackSocketEnvelope } from "./types.js";

const log = logger.child("slack:decision-answer");

export const SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID = "ravi_decision_answer_submit";
export const SLACK_DECISION_ANSWER_TEXT_BLOCK = "ravi_decision_answer_text";
export const SLACK_DECISION_ANSWER_TEXT_ACTION = "answer";
export const SLACK_DECISION_ANSWER_SCOPE_BLOCK = "ravi_decision_answer_scope";
export const SLACK_DECISION_ANSWER_SCOPE_ACTION = "scope";
export const SLACK_DECISION_ANSWER_CHOICE_BLOCK = "ravi_decision_answer_choice";
export const SLACK_DECISION_ANSWER_CHOICE_ACTION = "choice";
export const SLACK_DECISION_ANSWER_CONFIRM_BLOCK = "ravi_decision_answer_confirm";
export const SLACK_DECISION_ANSWER_CONFIRM_ACTION = "confirm";
const CONFIRM_VALUE = "confirmed";
/**
 * A radio option's value: the option id, prefixed `c:` when recording it needs the confirmation box and `n:` when it
 * does not. The prefix only lets the form keep the draft; the core rechecks the option's risk itself.
 */
const CHOICE_VALUE = /^([cn]):([a-z0-9][a-z0-9_-]{0,31})$/;
const CHOICE_OTHER = "other";
const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const SLACK_TS = /^[0-9]{6,12}\.[0-9]{1,9}$/;
/** Slack's plain_text_input caps at 3000; an org answer is held to the core's lower wide limit before submission. */
const ANSWER_MAX_LENGTH = 3000;
/** Slack's plain_text section caps at 3000. */
const QUESTION_MAX_LENGTH = 2900;

export interface SlackDecisionAnswerFormRef {
  readonly decisionId: string;
  readonly revision: number;
  readonly channelId: string;
  readonly threadTs: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function encodeSlackDecisionAnswerForm(ref: SlackDecisionAnswerFormRef): string {
  return JSON.stringify({ d: ref.decisionId, r: ref.revision, c: ref.channelId, t: ref.threadTs });
}

/** The form's `private_metadata`: a pointer the core rechecks, never authority. */
export function parseSlackDecisionAnswerForm(value: unknown): SlackDecisionAnswerFormRef | null {
  if (typeof value !== "string" || value.length > 512) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // no-cause: Metadata that is not ours is not a decision form; the caller ignores it.
    return null;
  }
  const form = record(parsed);
  if (!form) return null;
  const decision = parseSlackDecisionAnswerValue(`${text(form.d)}:${String(form.r ?? "")}`);
  const channelId = text(form.c);
  const threadTs = text(form.t);
  if (!decision || !SLACK_ID.test(channelId) || !SLACK_TS.test(threadTs)) return null;
  return { decisionId: decision.id, revision: decision.revision, channelId, threadTs };
}

/**
 * The form: the stored question, the answer, and who it applies to (this thread by default; the org is a deliberate
 * choice). The question is shown as plain text, so nothing in it renders as a mention or a link.
 */
export function buildSlackDecisionAnswerModal(
  ref: SlackDecisionAnswerFormRef,
  question: string,
  options: { offerOrg: boolean; choice?: DecisionChoice | null; preselect?: string } = { offerOrg: true },
): Record<string, unknown> {
  const choice = options.choice ?? null;
  // With a choice, the stored text repeats the options: the heading is only the question (at most 280), and each
  // option comes whole in its own block below, so nothing is cut.
  const heading = choice ? choice.question.trim() : question.trim();
  const shown = heading.length > QUESTION_MAX_LENGTH ? `${heading.slice(0, QUESTION_MAX_LENGTH - 1)}…` : heading;
  return {
    type: "modal",
    callback_id: SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID,
    private_metadata: encodeSlackDecisionAnswerForm(ref),
    title: { type: "plain_text", text: "Responder decisão" },
    submit: { type: "plain_text", text: "Responder" },
    close: { type: "plain_text", text: "Cancelar" },
    blocks: [
      { type: "section", text: { type: "plain_text", text: shown || "(sem texto)", emoji: false } },
      ...(choice ? choiceBlocks(choice, options.preselect) : []),
      {
        type: "input",
        block_id: SLACK_DECISION_ANSWER_TEXT_BLOCK,
        // With options, free text is the "another answer" path: one or the other, checked on submit.
        ...(choice ? { optional: true } : {}),
        label: { type: "plain_text", text: choice ? "Outra resposta" : "Resposta" },
        element: {
          type: "plain_text_input",
          action_id: SLACK_DECISION_ANSWER_TEXT_ACTION,
          multiline: true,
          max_length: ANSWER_MAX_LENGTH,
        },
      },
      // Only the installation owner may widen: anyone else gets no choice to make, and the answer stays in the thread.
      ...(options.offerOrg
        ? [
            {
              type: "input",
              block_id: SLACK_DECISION_ANSWER_SCOPE_BLOCK,
              label: { type: "plain_text", text: "Vale para" },
              element: {
                type: "radio_buttons",
                action_id: SLACK_DECISION_ANSWER_SCOPE_ACTION,
                initial_option: scopeOption("origin"),
                options: [scopeOption("origin"), scopeOption("org")],
              },
            },
          ]
        : [
            {
              type: "context",
              elements: [{ type: "plain_text", text: "A resposta vale para esta thread." }],
            },
          ]),
    ],
  };
}

/**
 * The options as radio buttons (the short label), and the full text of each one above them: what is recorded is the
 * full text, so it is shown whole before anything is submitted. The recommendation is only text: nothing is
 * preselected. A confirmation box appears when some option's risk is not `none`.
 */
function choiceBlocks(choice: DecisionChoice, preselect?: string): Record<string, unknown>[] {
  const riskNote = (risk: string) =>
    risk === "irreversible" ? " (irreversível)" : risk === "unknown" ? " (risco não informado)" : "";
  // One block per option, never cut: label (70) + full text (500) + risk note fit one block's 3000 characters, and
  // at most 6 options + the recommendation stay far under Slack's 100 blocks.
  // Numbered, so two options with the same label are told apart; the recommended one is marked, never preselected.
  const recommended = choice.recommendation?.optionId ?? null;
  const details = choice.options.map(
    (option, index) =>
      `${index + 1}. ${option.label}: ${option.fullText}${riskNote(option.risk)}${option.id === recommended ? " · recomendada" : ""}`,
  );
  if (choice.recommendation) details.push(`Recomendação: ${choice.recommendation.text}`);
  const needsConfirmation = choice.options.some(decisionOptionNeedsConfirmation);
  return [
    ...details.map((text) => ({ type: "section", text: { type: "plain_text", text, emoji: false } })),
    {
      type: "input",
      block_id: SLACK_DECISION_ANSWER_CHOICE_BLOCK,
      optional: true,
      label: { type: "plain_text", text: "Escolha" },
      element: {
        type: "radio_buttons",
        action_id: SLACK_DECISION_ANSWER_CHOICE_ACTION,
        // Opened from an option's own button (a risky one): that option comes marked; the confirmation stays empty.
        ...(preselectedOption(choice, preselect) ? { initial_option: preselectedOption(choice, preselect) } : {}),
        options: [
          ...choice.options.map((option, index) => ({
            text: { type: "plain_text", text: `${index + 1}. ${option.label}` },
            value: `${decisionOptionNeedsConfirmation(option) ? "c" : "n"}:${option.id}`,
            ...(option.risk !== "none"
              ? {
                  description: {
                    type: "plain_text",
                    text:
                      option.risk === "irreversible"
                        ? "Irreversível: confirme abaixo"
                        : "Risco não informado: confirme abaixo",
                  },
                }
              : {}),
          })),
          // A radio cannot be cleared once picked: this one goes back to the free-text answer.
          { text: { type: "plain_text", text: "Outra resposta (escreva abaixo)" }, value: CHOICE_OTHER },
        ],
      },
    },
    ...(needsConfirmation
      ? [
          {
            type: "input",
            block_id: SLACK_DECISION_ANSWER_CONFIRM_BLOCK,
            optional: true,
            label: { type: "plain_text", text: "Confirmação" },
            element: {
              type: "checkboxes",
              action_id: SLACK_DECISION_ANSWER_CONFIRM_ACTION,
              options: [
                {
                  text: { type: "plain_text", text: "Li o efeito completo da opção escolhida" },
                  value: CONFIRM_VALUE,
                },
              ],
            },
          },
        ]
      : []),
  ];
}

/** The radio entry for the option the card's button named, exactly as the radio lists it; null for any other id. */
function preselectedOption(choice: DecisionChoice, optionId?: string): Record<string, unknown> | null {
  if (!optionId) return null;
  const index = choice.options.findIndex((option) => option.id === optionId);
  if (index < 0) return null;
  const option = choice.options[index]!;
  return {
    text: { type: "plain_text", text: `${index + 1}. ${option.label}` },
    value: `${decisionOptionNeedsConfirmation(option) ? "c" : "n"}:${option.id}`,
    ...(option.risk !== "none"
      ? {
          description: {
            type: "plain_text",
            text:
              option.risk === "irreversible" ? "Irreversível: confirme abaixo" : "Risco não informado: confirme abaixo",
          },
        }
      : {}),
  };
}

function scopeOption(scope: "origin" | "org") {
  return scope === "origin"
    ? { text: { type: "plain_text", text: "Só esta thread" }, value: "origin" }
    : {
        text: { type: "plain_text", text: "Toda a org" },
        description: { type: "plain_text", text: "Os agentes internos passam a seguir. Clientes não recebem." },
        value: "org",
      };
}

// ---------------------------------------------------------------------------
// Socket Mode runner: open the form
// ---------------------------------------------------------------------------

/** A click on Responder: the form to open, or null for any other envelope. */
export function slackDecisionAnswerOpenFromEnvelope(
  envelope: SlackSocketEnvelope,
): { triggerId: string; userId: string; form: SlackDecisionAnswerFormRef } | null {
  const payload = record(envelope.payload);
  if (!payload || payload.type !== "block_actions") return null;
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  const action = actions.map(record).find((entry) => isSlackDecisionAnswerActionId(entry?.action_id));
  if (!action) return null;
  const decision = parseSlackDecisionAnswerValue(action.value);
  const triggerId = text(payload.trigger_id);
  const container = record(payload.container);
  const message = record(payload.message);
  const channelId = text(record(payload.channel)?.id) || text(container?.channel_id);
  // Only the card at the root of the thread: the clicked message's own ts is the thread. A button posted as a reply
  // inside the thread (its thread_ts names another message) is not the card.
  const threadTs = text(message?.ts) || text(container?.message_ts);
  const repliedTo = text(message?.thread_ts) || text(container?.thread_ts);
  if (repliedTo && repliedTo !== threadTs) return null;
  const userId = text(record(payload.user)?.id);
  if (!decision || !triggerId || !SLACK_ID.test(userId) || !SLACK_ID.test(channelId) || !SLACK_TS.test(threadTs))
    return null;
  return { triggerId, userId, form: { decisionId: decision.id, revision: decision.revision, channelId, threadTs } };
}

/** True when the envelope is a Responder click; the runner then opens the form instead of publishing it. */
export function isSlackDecisionAnswerOpenEnvelope(envelope: SlackSocketEnvelope): boolean {
  const payload = record(envelope.payload);
  if (!payload || payload.type !== "block_actions") return false;
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  return actions.some((entry) => isSlackDecisionAnswerActionId(record(entry)?.action_id));
}

export interface SlackDecisionAnswerFormDependencies {
  readonly getDecision: (id: string) => Decision | null;
  readonly getThread: typeof getSlackThreadLifecycle;
  /** The thread's open decisions, in the order the card offers them. */
  readonly listOpenDecisions: (threadRequestId: string) => Decision[];
  readonly resolveSender: typeof resolveVerifiedSenderOwner;
  readonly recordForm: typeof recordDecisionCardForm;
  readonly isInstallationOwner: (contactId: string) => boolean;
}

const defaultFormDependencies: SlackDecisionAnswerFormDependencies = {
  getDecision,
  getThread: getSlackThreadLifecycle,
  listOpenDecisions: (threadRequestId) => listDecisions({ type: "thread", id: threadRequestId }, true),
  resolveSender: resolveVerifiedSenderOwner,
  recordForm: recordDecisionCardForm,
  isInstallationOwner,
};

/**
 * The decision this click may answer, or null: the clicked message is the root of the decision's own thread, in this
 * workspace instance, the decision is open at the card's revision and has a human owner, and the person who clicked
 * resolves to that owner. Anything else (a copied button on another message, an older card, another person) is null.
 */
export function resolveSlackDecisionCard(
  open: { userId: string; form: SlackDecisionAnswerFormRef },
  slack: { accountId: string; instanceId: string },
  deps: Pick<
    SlackDecisionAnswerFormDependencies,
    "getDecision" | "getThread" | "resolveSender"
  > = defaultFormDependencies,
  options: { status?: "open" | "answered" } = {},
): Decision | null {
  const decision = deps.getDecision(open.form.decisionId);
  if (
    !decision ||
    decision.status !== (options.status ?? "open") ||
    // Recording the answer bumps the revision once: an answered decision matches the card that was answered.
    decision.revision !== open.form.revision + (options.status === "answered" ? 1 : 0) ||
    decision.ownerType !== "human" ||
    !decision.ownerId ||
    decision.origin.type !== "thread"
  )
    return null;
  const thread = deps.getThread(decision.origin.id);
  // Only a root the Ravi posted as a card (`action`): a thread a person started has no card to click.
  if (
    !thread ||
    thread.source !== "action" ||
    !thread.initialPrompt ||
    thread.platformChatId !== open.form.channelId ||
    thread.providerThreadId !== open.form.threadTs ||
    thread.instanceId !== slack.instanceId
  )
    return null;
  const owner = deps.resolveSender({
    channel: "slack",
    senderId: open.userId,
    accountId: slack.accountId,
    instanceId: slack.instanceId,
  });
  if (owner?.ownerType !== "contact" || owner.ownerId !== decision.ownerId) return null;
  return decision;
}

/** A modal that only says something: closing it changes nothing. */
function noticeView(message: string): Record<string, unknown> {
  return {
    type: "modal",
    title: { type: "plain_text", text: "Responder decisão" },
    close: { type: "plain_text", text: "Fechar" },
    blocks: [{ type: "section", text: { type: "plain_text", text: message.slice(0, 2900), emoji: false } }],
  };
}

/** Local time for a notice, in the installation's Brazilian clock. */
function noticeTime(ms: number): string {
  return new Date(ms).toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "Esta decisão já foi respondida …": who (the owner on the card, by name), when and which option. */
export function alreadyAnsweredNotice(
  decision: Decision,
  nameOf: (contactId: string) => string | undefined = (id) => getContactById(id)?.name?.trim() || undefined,
): string {
  const view = decisionCardAnswer(decision);
  if (!view) return "Esta decisão já foi respondida. A resposta não foi registrada de novo.";
  const by = view.cardContactId ? nameOf(view.cardContactId) : undefined;
  const what = view.optionLabel ?? "outra resposta";
  return `Esta decisão já foi respondida${by ? ` por ${by}` : ""} em ${noticeTime(view.at)}: ${what}. Nada foi registrado de novo.`;
}

function unavailableView(): Record<string, unknown> {
  return {
    type: "modal",
    title: { type: "plain_text", text: "Responder decisão" },
    close: { type: "plain_text", text: "Fechar" },
    blocks: [
      {
        type: "section",
        text: {
          type: "plain_text",
          text: "Este cartão não está disponível para você: só a pessoa responsável responde, e só pela pergunta atual.",
        },
      },
    ],
  };
}

export async function openSlackDecisionAnswerForm(input: {
  envelope: SlackSocketEnvelope;
  client: Pick<SlackWebApiClient, "viewsOpen">;
  ack: (envelopeId: string, payload?: Record<string, unknown>) => Promise<void> | void;
  accountId: string;
  instanceId: string;
  dependencies?: SlackDecisionAnswerFormDependencies;
}): Promise<void> {
  const deps = input.dependencies ?? defaultFormDependencies;
  const envelopeId = text(input.envelope.envelope_id);
  if (envelopeId) await input.ack(envelopeId);
  const open = slackDecisionAnswerOpenFromEnvelope(input.envelope);
  if (!open) return;
  try {
    const decision = resolveSlackDecisionCard(open, { accountId: input.accountId, instanceId: input.instanceId }, deps);
    if (!decision) {
      await input.client.viewsOpen({ triggerId: open.triggerId, view: unavailableView() });
      return;
    }
    const result = await input.client.viewsOpen({
      triggerId: open.triggerId,
      view: buildSlackDecisionAnswerModal(open.form, decision.ask, {
        offerOrg: deps.isInstallationOwner(decision.ownerId!),
        choice: decision.choice,
      }),
    });
    const viewId = text(record(result?.view)?.id);
    if (!result?.ok || !viewId) return;
    // The record is what lets the submission answer: a form opened any other way never does.
    deps.recordForm(decision, {
      formId: viewId,
      revision: decision.revision,
      senderId: open.userId,
      channel: "slack",
      chatId: open.form.channelId,
      threadId: open.form.threadTs,
    });
  } catch (error) {
    log.warn("Could not open the decision answer form", {
      decisionId: open.form.decisionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ---------------------------------------------------------------------------
// Socket Mode runner: a click on one of the card's option buttons
// ---------------------------------------------------------------------------

/** The event the runner publishes for a recorded option click; the daemon answers only a click it finds recorded. */
export const SLACK_DECISION_OPTION_CLICK_INTERACTION = "decision_option_click";

export interface SlackDecisionOptionClick {
  readonly triggerId: string;
  readonly userId: string;
  readonly actionTs: string;
  readonly optionId: string;
  /** The position the clicked button's action id names (0-based). */
  readonly position: { decisionIndex: number; optionIndex: number };
  readonly form: SlackDecisionAnswerFormRef;
}

/** A click on an option button: what it names and where it came from, or null for any other envelope. */
export function slackDecisionOptionClickFromEnvelope(envelope: SlackSocketEnvelope): SlackDecisionOptionClick | null {
  const payload = record(envelope.payload);
  if (!payload || payload.type !== "block_actions") return null;
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  const action = actions.map(record).find((entry) => isSlackDecisionOptionActionId(entry?.action_id));
  if (!action) return null;
  const position = parseSlackDecisionOptionActionId(action.action_id);
  const option = parseSlackDecisionOptionValue(action.value);
  const triggerId = text(payload.trigger_id);
  const actionTs = text(action.action_ts);
  const container = record(payload.container);
  const message = record(payload.message);
  const channelId = text(record(payload.channel)?.id) || text(container?.channel_id);
  // As for Responder: only the card at the root of the thread, never a button posted as a reply inside it.
  const threadTs = text(message?.ts) || text(container?.message_ts);
  const repliedTo = text(message?.thread_ts) || text(container?.thread_ts);
  if (repliedTo && repliedTo !== threadTs) return null;
  const userId = text(record(payload.user)?.id);
  if (
    !option ||
    !position ||
    !triggerId ||
    !SLACK_TS.test(actionTs) ||
    !SLACK_ID.test(userId) ||
    !SLACK_ID.test(channelId) ||
    !SLACK_TS.test(threadTs)
  )
    return null;
  return {
    triggerId,
    userId,
    actionTs,
    optionId: option.optionId,
    position,
    form: { decisionId: option.id, revision: option.revision, channelId, threadTs },
  };
}

/** True when the envelope is a click on an option button; the runner handles it instead of publishing it raw. */
export function isSlackDecisionOptionEnvelope(envelope: SlackSocketEnvelope): boolean {
  const payload = record(envelope.payload);
  if (!payload || payload.type !== "block_actions") return false;
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  return actions.some((entry) => isSlackDecisionOptionActionId(record(entry)?.action_id));
}

export interface SlackDecisionOptionClickDependencies extends SlackDecisionAnswerFormDependencies {
  readonly recordClick: typeof recordDecisionCardClick;
  readonly findClick: typeof findDecisionCardClick;
}

const defaultOptionClickDependencies: SlackDecisionOptionClickDependencies = {
  ...defaultFormDependencies,
  recordClick: recordDecisionCardClick,
  findClick: findDecisionCardClick,
};

/** The click's own identity on Slack: conversation, card, the action's timestamp and who clicked. */
export function slackDecisionOptionClickId(click: Pick<SlackDecisionOptionClick, "form" | "actionTs" | "userId">) {
  return `slack:click:${click.form.channelId}:${click.form.threadTs}:${click.actionTs}:${click.userId}`;
}

const PUBLISH_FAILED_NOTICE =
  "Não consegui registrar a resposta agora (o serviço interno não respondeu). Nada foi gravado; clique de novo em instantes.";

/**
 * A click on an option button, in the runner (it holds the platform's verified envelope):
 *
 * - the card must be the decision's real card, posted by the Ravi as a thread root, at its current revision, and the
 *   person its owner, exactly as for Responder (`resolveSlackDecisionCard`); the button's position must be the one the
 *   card offers for that decision and option (the core's `decisionCardDecisions`). Anything else records nothing and
 *   says so; a click on a card already answered says by whom, when and which option;
 * - an option whose risk is not `none` records nothing on the click: it opens the form with that option marked and the
 *   confirmation box, and the answer goes through the form (the confirmation is the person's, inside the form);
 * - any other option: the click is recorded once on the decision, with its complete destination (conversation, card,
 *   account, instance, person, option), and published for the daemon, which answers only a click it finds recorded.
 *   When the publication fails, the person is told and nothing is answered; clicking again publishes the recorded
 *   click again. The core rechecks owner, revision and option inside its transaction.
 */
export async function handleSlackDecisionOptionClick(input: {
  envelope: SlackSocketEnvelope;
  client: Pick<SlackWebApiClient, "viewsOpen">;
  ack: (envelopeId: string, payload?: Record<string, unknown>) => Promise<void> | void;
  publish: (event: Record<string, unknown>) => Promise<void>;
  accountId: string;
  instanceId: string;
  dependencies?: SlackDecisionOptionClickDependencies;
}): Promise<"recorded" | "form" | "unavailable" | "answered" | "publish_failed" | "ignored"> {
  const deps = input.dependencies ?? defaultOptionClickDependencies;
  const envelopeId = text(input.envelope.envelope_id);
  if (envelopeId) await input.ack(envelopeId);
  const click = slackDecisionOptionClickFromEnvelope(input.envelope);
  if (!click) return "ignored";
  const slack = { accountId: input.accountId, instanceId: input.instanceId };
  try {
    const decision = resolveSlackDecisionCard(click, slack, deps);
    const shown = decision ? decisionCardDecisions(deps.listOpenDecisions(decision.origin.id)) : [];
    const option =
      decision &&
      decisionCardShowsOption(shown, click.position, {
        decisionId: decision.id,
        revision: decision.revision,
        optionId: click.optionId,
      })
        ? decision.choice?.options.find((candidate) => candidate.id === click.optionId)
        : undefined;
    if (!decision || !option) {
      // Answered meanwhile (on this card or elsewhere): say by whom, when and what, instead of "not available".
      const answered = resolveSlackDecisionCard(click, slack, deps, { status: "answered" });
      await input.client.viewsOpen({
        triggerId: click.triggerId,
        view: answered ? noticeView(alreadyAnsweredNotice(answered)) : unavailableView(),
      });
      return answered ? "answered" : "unavailable";
    }
    if (decisionOptionNeedsConfirmation(option)) {
      const result = await input.client.viewsOpen({
        triggerId: click.triggerId,
        view: buildSlackDecisionAnswerModal(click.form, decision.ask, {
          offerOrg: deps.isInstallationOwner(decision.ownerId!),
          choice: decision.choice,
          preselect: option.id,
        }),
      });
      const viewId = text(record(result?.view)?.id);
      if (!result?.ok || !viewId) return "form";
      deps.recordForm(decision, {
        formId: viewId,
        revision: decision.revision,
        senderId: click.userId,
        channel: "slack",
        chatId: click.form.channelId,
        threadId: click.form.threadTs,
      });
      return "form";
    }
    const clickId = slackDecisionOptionClickId(click);
    // The same click delivered twice (a redelivered envelope) is recorded once.
    if (!deps.findClick(decision.id, clickId))
      deps.recordClick(decision, {
        clickId,
        revision: decision.revision,
        optionId: option.id,
        senderId: click.userId,
        channel: "slack",
        accountId: input.accountId,
        instanceId: input.instanceId,
        chatId: click.form.channelId,
        threadId: click.form.threadTs,
      });
    try {
      await input.publish({
        provider: "slack",
        source: "slack.socket_mode",
        interactionType: SLACK_DECISION_OPTION_CLICK_INTERACTION,
        accountId: input.accountId,
        instanceId: input.instanceId,
        userId: click.userId,
        channelId: click.form.channelId,
        threadTs: click.form.threadTs,
        decisionId: decision.id,
        revision: decision.revision,
        optionId: option.id,
        clickId,
        ...(envelopeId ? { envelopeId } : {}),
        receivedAt: Date.now(),
      });
    } catch (error) {
      log.warn("Could not publish a decision option click", {
        decisionId: decision.id,
        error: error instanceof Error ? error.message : String(error),
      });
      await input.client.viewsOpen({ triggerId: click.triggerId, view: noticeView(PUBLISH_FAILED_NOTICE) });
      return "publish_failed";
    }
    return "recorded";
  } catch (error) {
    log.warn("Could not handle a decision option click", {
      decisionId: click.form.decisionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "ignored";
  }
}

/**
 * Inside the form, before Slack closes it: an empty answer, or an org answer over the core's wide limit, is refused
 * on the answer field so the person keeps the draft. The core checks both again; this only spares the draft.
 */
export function slackDecisionAnswerFormErrors(envelope: SlackSocketEnvelope): Record<string, string> | null {
  const payload = record(envelope.payload);
  if (!payload || payload.type !== "view_submission") return null;
  const view = record(payload.view);
  if (text(view?.callback_id) !== SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID) return null;
  const values = record(record(view?.state)?.values);
  const answer = answerValue(values);
  const scope = scopeValue(values);
  const choice = choiceValue(values);
  if (choice.kind === "invalid")
    return { [SLACK_DECISION_ANSWER_CHOICE_BLOCK]: "Escolha uma das opções do formulário." };
  if (choice.kind === "option" && answer.trim())
    return {
      [SLACK_DECISION_ANSWER_TEXT_BLOCK]:
        "Escolha uma opção ou escreva outra resposta, não as duas (para escrever, marque Outra resposta).",
    };
  if (choice.kind === "option" && choice.needsConfirmation && !confirmValue(values))
    return { [SLACK_DECISION_ANSWER_CONFIRM_BLOCK]: "Confirme que leu o efeito completo da opção escolhida." };
  if (choice.kind !== "option" && !answer.trim())
    return {
      [SLACK_DECISION_ANSWER_TEXT_BLOCK]: hasChoiceBlock(values)
        ? "Escolha uma opção ou escreva a resposta."
        : "Escreva a resposta.",
    };
  if (scope === "org" && answer.trim().length > WIDE_DECISION_ANSWER_MAX)
    return {
      [SLACK_DECISION_ANSWER_TEXT_BLOCK]: `Para valer na org, a resposta cabe em ${WIDE_DECISION_ANSWER_MAX} caracteres (tem ${answer.trim().length}).`,
    };
  if (scope === "invalid") return { [SLACK_DECISION_ANSWER_SCOPE_BLOCK]: "Escolha só esta thread ou toda a org." };
  return null;
}

export function isSlackDecisionAnswerSubmitEnvelope(envelope: SlackSocketEnvelope): boolean {
  const payload = record(envelope.payload);
  return (
    payload?.type === "view_submission" &&
    text(record(payload.view)?.callback_id) === SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID
  );
}

function answerValue(values: Record<string, unknown> | null): string {
  const entry = record(record(values?.[SLACK_DECISION_ANSWER_TEXT_BLOCK])?.[SLACK_DECISION_ANSWER_TEXT_ACTION]);
  return typeof entry?.value === "string" ? entry.value : "";
}

type ChoiceValue =
  | { kind: "none" }
  | { kind: "other" }
  | { kind: "invalid" }
  | { kind: "option"; id: string; needsConfirmation: boolean };

/**
 * What the radio holds: nothing or "another answer" (free text), an option by id (and whether it needs the
 * confirmation box), or `invalid` for a value the form never offers. A separate state, so an option id that happens
 * to be "invalid" is still an option.
 */
function choiceValue(values: Record<string, unknown> | null): ChoiceValue {
  const entry = record(record(values?.[SLACK_DECISION_ANSWER_CHOICE_BLOCK])?.[SLACK_DECISION_ANSWER_CHOICE_ACTION]);
  const option = record(entry?.selected_option);
  if (!option) return { kind: "none" };
  if (option.value === CHOICE_OTHER) return { kind: "other" };
  const match = typeof option.value === "string" ? CHOICE_VALUE.exec(option.value) : null;
  if (!match) return { kind: "invalid" };
  return { kind: "option", id: match[2]!, needsConfirmation: match[1] === "c" };
}

function hasChoiceBlock(values: Record<string, unknown> | null): boolean {
  return Boolean(values && SLACK_DECISION_ANSWER_CHOICE_BLOCK in values);
}

function confirmValue(values: Record<string, unknown> | null): boolean {
  const entry = record(record(values?.[SLACK_DECISION_ANSWER_CONFIRM_BLOCK])?.[SLACK_DECISION_ANSWER_CONFIRM_ACTION]);
  const selected = Array.isArray(entry?.selected_options) ? entry.selected_options : [];
  return selected.some((option) => record(option)?.value === CONFIRM_VALUE);
}

/** `origin` (nothing chosen counts as the default), `org`, or `invalid` for anything the form never offers. */
function scopeValue(values: Record<string, unknown> | null): "origin" | "org" | "invalid" {
  const entry = record(record(values?.[SLACK_DECISION_ANSWER_SCOPE_BLOCK])?.[SLACK_DECISION_ANSWER_SCOPE_ACTION]);
  const option = record(entry?.selected_option);
  if (!option) return "origin";
  const chosen = typeof option.value === "string" ? option.value : "";
  return chosen === "origin" ? "origin" : chosen === "org" ? "org" : "invalid";
}

// ---------------------------------------------------------------------------
// Daemon: record the submitted answer
// ---------------------------------------------------------------------------

export interface SlackDecisionAnswerSubmission {
  readonly form: SlackDecisionAnswerFormRef;
  readonly answer: string;
  /** The option chosen, by id; null for none or "another answer". */
  readonly chosen: string | null;
  /** The radio held a value the form never offers: refused, never read as an option. */
  readonly choiceInvalid: boolean;
  readonly riskConfirmed: boolean;
  /** `invalid` is a value the form never offers: refused, never read as either audience. */
  readonly scope: "origin" | "org" | "invalid";
  readonly accountId: string;
  readonly instanceId: string;
  readonly userId: string;
  readonly viewId: string;
  readonly envelopeId?: string;
}

/** The submitted form, or null for any other interaction. Only the payload's own fields are read. */
export function parseSlackDecisionAnswerSubmission(data: unknown): SlackDecisionAnswerSubmission | null {
  const event = record(data);
  if (!event || event.provider !== "slack" || event.source !== "slack.socket_mode") return null;
  if (event.interactionType !== "view_submission") return null;
  if (text(event.viewCallbackId) !== SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID) return null;
  const form = parseSlackDecisionAnswerForm(event.viewPrivateMetadata);
  const accountId = text(event.accountId);
  const instanceId = text(event.instanceId);
  const userId = text(event.userId);
  const viewId = text(event.viewId);
  if (!form || !accountId || !instanceId || !SLACK_ID.test(userId) || !viewId) return null;
  const values = record(event.stateValues);
  const answer = answerValue(values);
  const scope = scopeValue(values);
  const choice = choiceValue(values);
  const envelopeId = text(event.envelopeId);
  return {
    form,
    answer,
    chosen: choice.kind === "option" ? choice.id : null,
    choiceInvalid: choice.kind === "invalid",
    riskConfirmed: confirmValue(values),
    scope,
    accountId,
    instanceId,
    userId,
    viewId,
    ...(envelopeId ? { envelopeId } : {}),
  };
}

export interface SlackDecisionAnswerDependencies {
  readonly answer: typeof answerDecisionFromOwnerCard;
  readonly requestReply: typeof runtimeRequestReply;
  readonly findForm: typeof findDecisionCardForm;
}

const defaultDependencies: SlackDecisionAnswerDependencies = {
  answer: answerDecisionFromOwnerCard,
  requestReply: runtimeRequestReply,
  findForm: findDecisionCardForm,
};

/** Refusals the adapter makes before the core: a form it never opened, or an audience the form never offers. */
type SlackFormRefusal = "not_this_form" | "invalid_scope" | "invalid_choice";

export type SlackDecisionAnswerOutcome = OwnerCardAnswerOutcome | { kind: "refused"; reason: SlackFormRefusal };

/** The submission matches the form the runner opened from the real card for this person, at this revision. */
function matchesOpenedForm(submission: SlackDecisionAnswerSubmission, deps: SlackDecisionAnswerDependencies): boolean {
  const form = deps.findForm(submission.form.decisionId, submission.viewId);
  return Boolean(
    form &&
      form.channel === "slack" &&
      form.senderId === submission.userId &&
      form.revision === submission.form.revision &&
      form.chatId === submission.form.channelId &&
      form.threadId === submission.form.threadTs,
  );
}

const NOTICES: Record<OwnerCardRefusal | SlackFormRefusal, string> = {
  not_this_form: "Este formulário não veio do cartão da decisão. A resposta não foi registrada.",
  invalid_scope: "Escolha só esta thread ou toda a org. A resposta não foi registrada.",
  invalid_choice: "Esta opção não estava no formulário. A resposta não foi registrada.",
  risk_not_confirmed:
    "A opção escolhida pede que você confirme o efeito completo antes. A resposta não foi registrada.",
  unknown_actor: "Não reconheci quem respondeu. A resposta não foi registrada.",
  not_owner: "Só a pessoa responsável por esta decisão pode respondê-la. A resposta não foi registrada.",
  stale: "Esta pergunta mudou ou já foi respondida. A resposta não foi registrada.",
  not_found: "Não encontrei esta decisão. A resposta não foi registrada.",
  scope_not_authorized:
    "Só quem administra a instalação pode fazer a resposta valer para a org. A resposta não foi registrada.",
  invalid_answer: "A resposta está vazia ou longa demais para valer na org. Nada foi registrado.",
  failed: "Não consegui registrar a resposta. Tente de novo.",
};

export async function handleSlackDecisionAnswerSubmission(
  data: unknown,
  dependencies: SlackDecisionAnswerDependencies = defaultDependencies,
): Promise<SlackDecisionAnswerOutcome | null> {
  const submission = parseSlackDecisionAnswerSubmission(data);
  if (!submission) return null;
  const scope = submission.scope;
  const outcome: SlackDecisionAnswerOutcome = !matchesOpenedForm(submission, dependencies)
    ? { kind: "refused", reason: "not_this_form" }
    : scope === "invalid"
      ? { kind: "refused", reason: "invalid_scope" }
      : submission.choiceInvalid
        ? { kind: "refused", reason: "invalid_choice" }
        : await dependencies.answer({
            decisionId: submission.form.decisionId,
            revision: submission.form.revision,
            answer: submission.answer,
            ...(submission.chosen ? { chosen: submission.chosen, riskConfirmed: submission.riskConfirmed } : {}),
            scope,
            actor: {
              channel: "slack",
              senderId: submission.userId,
              accountId: submission.accountId,
              instanceId: submission.instanceId,
            },
            interactionRef: `slack:view:${submission.viewId}`,
          });
  const notice =
    outcome.kind === "answered"
      ? outcome.decision.scope.type === "org"
        ? "Resposta registrada. Vale para toda a org."
        : "Resposta registrada para esta thread."
      : NOTICES[outcome.reason];
  await dependencies
    .requestReply(
      "ravi.outbound.deliver",
      {
        channel: "slack",
        accountId: submission.accountId,
        to: submission.form.channelId,
        threadId: submission.form.threadTs,
        text: notice,
        privateTo: [submission.userId],
      },
      15_000,
    )
    .catch((error: unknown) => {
      log.warn("Could not tell the person how their decision answer went", {
        decisionId: submission.form.decisionId,
        outcome: outcome.kind === "answered" ? "answered" : outcome.reason,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  return outcome;
}

// ---------------------------------------------------------------------------
// Daemon: record the answer of a recorded option click
// ---------------------------------------------------------------------------

export interface SlackDecisionOptionClickEvent {
  readonly decisionId: string;
  readonly revision: number;
  readonly optionId: string;
  readonly clickId: string;
  readonly accountId: string;
  readonly instanceId: string;
  readonly userId: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly envelopeId?: string;
}

/** The option click the runner published, or null for any other interaction. Only the event's own fields are read. */
export function parseSlackDecisionOptionClick(data: unknown): SlackDecisionOptionClickEvent | null {
  const event = record(data);
  if (!event || event.provider !== "slack" || event.source !== "slack.socket_mode") return null;
  if (event.interactionType !== SLACK_DECISION_OPTION_CLICK_INTERACTION) return null;
  const option = parseSlackDecisionOptionValue(
    `${text(event.decisionId)}:${String(event.revision ?? "")}:${text(event.optionId)}`,
  );
  const clickId = text(event.clickId);
  const accountId = text(event.accountId);
  const instanceId = text(event.instanceId);
  const userId = text(event.userId);
  const channelId = text(event.channelId);
  const threadTs = text(event.threadTs);
  if (
    !option ||
    !clickId ||
    !accountId ||
    !instanceId ||
    !SLACK_ID.test(userId) ||
    !SLACK_ID.test(channelId) ||
    !SLACK_TS.test(threadTs)
  )
    return null;
  const envelopeId = text(event.envelopeId);
  return {
    decisionId: option.id,
    revision: option.revision,
    optionId: option.optionId,
    clickId,
    accountId,
    instanceId,
    userId,
    channelId,
    threadTs,
    ...(envelopeId ? { envelopeId } : {}),
  };
}

export interface SlackDecisionOptionAnswerDependencies {
  readonly answer: typeof answerDecisionFromOwnerCard;
  readonly requestReply: typeof runtimeRequestReply;
  readonly findClick: typeof findDecisionCardClick;
  readonly getDecision: (id: string) => Decision | null;
}

const defaultOptionAnswerDependencies: SlackDecisionOptionAnswerDependencies = {
  answer: answerDecisionFromOwnerCard,
  requestReply: runtimeRequestReply,
  findClick: findDecisionCardClick,
  getDecision,
};

/** The click event matches the click the runner recorded from the real card, for this person, option and revision. */
function matchesRecordedClick(
  click: SlackDecisionOptionClickEvent,
  deps: Pick<SlackDecisionOptionAnswerDependencies, "findClick">,
): boolean {
  const recorded = deps.findClick(click.decisionId, click.clickId);
  return Boolean(
    recorded &&
      recorded.channel === "slack" &&
      recorded.senderId === click.userId &&
      recorded.accountId === click.accountId &&
      recorded.instanceId === click.instanceId &&
      recorded.revision === click.revision &&
      recorded.optionId === click.optionId &&
      recorded.chatId === click.channelId &&
      recorded.threadId === click.threadTs,
  );
}

/**
 * The daemon's half of an option click: it answers only a click the runner recorded (`card-click`), as the option
 * named, at the revision the card showed, with the Slack user id as the verified sender. The core decides again who
 * that is, whether they own the decision, whether the card is current and whether the option needs a confirmation
 * (a risky option never records from a click: it goes through the form). The person is told privately how it went.
 */
export async function handleSlackDecisionOptionAnswer(
  data: unknown,
  dependencies: SlackDecisionOptionAnswerDependencies = defaultOptionAnswerDependencies,
): Promise<SlackDecisionAnswerOutcome | null> {
  const click = parseSlackDecisionOptionClick(data);
  if (!click) return null;
  const outcome: SlackDecisionAnswerOutcome = !matchesRecordedClick(click, dependencies)
    ? { kind: "refused", reason: "not_this_form" }
    : await dependencies.answer({
        decisionId: click.decisionId,
        revision: click.revision,
        answer: "",
        chosen: click.optionId,
        riskConfirmed: false,
        scope: "origin",
        actor: { channel: "slack", senderId: click.userId, accountId: click.accountId, instanceId: click.instanceId },
        interactionRef: click.clickId,
      });
  // The option's label is the card's: the receipt never repeats text the decision supplied.
  const answeredBefore =
    outcome.kind === "refused" && outcome.reason === "stale" ? dependencies.getDecision(click.decisionId) : null;
  const notice =
    outcome.kind === "answered"
      ? "Resposta registrada. O cartão mostra a opção escolhida."
      : outcome.reason === "not_this_form"
        ? "Este clique não veio do cartão da decisão. A resposta não foi registrada."
        : answeredBefore?.status === "answered"
          ? alreadyAnsweredNotice(answeredBefore)
          : NOTICES[outcome.reason];
  await dependencies
    .requestReply(
      "ravi.outbound.deliver",
      {
        channel: "slack",
        accountId: click.accountId,
        to: click.channelId,
        threadId: click.threadTs,
        text: notice,
        privateTo: [click.userId],
      },
      15_000,
    )
    .catch((error: unknown) => {
      log.warn("Could not tell the person how their option click went", {
        decisionId: click.decisionId,
        outcome: outcome.kind === "answered" ? "answered" : outcome.reason,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  return outcome;
}

// ---------------------------------------------------------------------------
// Daemon: the card could not be rewritten after an answer
// ---------------------------------------------------------------------------

const CARD_EDIT_JOB_PREFIX = "slack-thread-card:";
/** Only an answer this recent is told about a failed card edit (the edit follows the answer within seconds). */
const CARD_EDIT_NOTICE_WINDOW_MS = 15 * 60_000;
const cardEditFailuresNotified = new Set<string>();

const CARD_EDIT_REASONS: Record<string, string> = {
  invalid_target: "a mensagem do cartão foi apagada ou não existe mais",
  missing_scope: "o app do Slack não tem a permissão de editar mensagens",
  permission_denied: "o Slack não deixou o app editar o cartão",
  missing_connection: "o app do Slack está desconectado",
};

export interface SlackDecisionCardEditFailureDependencies {
  readonly listDecisions: (threadRequestId: string) => Decision[];
  readonly getThread: typeof getSlackThreadLifecycle;
  readonly findClick: typeof findDecisionCardClick;
  readonly findForm: typeof findDecisionCardForm;
  readonly requestReply: typeof runtimeRequestReply;
  readonly now: () => number;
}

const defaultCardEditFailureDependencies: SlackDecisionCardEditFailureDependencies = {
  listDecisions: (threadRequestId) => listDecisions({ type: "thread", id: threadRequestId }),
  getThread: getSlackThreadLifecycle,
  findClick: findDecisionCardClick,
  findForm: findDecisionCardForm,
  requestReply: runtimeRequestReply,
  now: Date.now,
};

/**
 * A thread card's rewrite failed for good (message deleted, scope or permission missing) right after its owner
 * answered on it: the answer is recorded and delivered once as always, and the person who answered is told privately,
 * in Portuguese, that the card could not be updated and why. Read from the outbound delivery event of the card edit
 * (`ravi.session.<parent>.delivery`, status `failed`, not retryable); told at most once per answer.
 */
export async function notifySlackDecisionCardEditFailure(
  data: Record<string, unknown>,
  deps: SlackDecisionCardEditFailureDependencies = defaultCardEditFailureDependencies,
): Promise<"notified" | "ignored"> {
  if (data.status !== "failed" || data.retryable !== false || data.actionId !== "message.edit") return "ignored";
  const jobId = text(data.jobId);
  if (!jobId.startsWith(CARD_EDIT_JOB_PREFIX)) return "ignored";
  const threadRequestId = jobId.slice(CARD_EDIT_JOB_PREFIX.length, jobId.lastIndexOf(":"));
  const thread = threadRequestId ? deps.getThread(threadRequestId) : null;
  if (!thread) return "ignored";
  const answered = deps
    .listDecisions(threadRequestId)
    .filter((decision) => decision.status === "answered" && decision.answeredAt !== null)
    .sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0))[0];
  if (!answered || deps.now() - (answered.answeredAt ?? 0) > CARD_EDIT_NOTICE_WINDOW_MS) return "ignored";
  const key = `${answered.id}:${answered.revision}`;
  if (cardEditFailuresNotified.has(key)) return "ignored";
  // Who answered on the card, and where: the recorded click, or the form the runner opened.
  const ref = answered.sourceMessageId ?? "";
  const click = ref.startsWith("slack:click:") ? deps.findClick(answered.id, ref) : null;
  const form =
    !click && ref.startsWith("slack:view:") ? deps.findForm(answered.id, ref.slice("slack:view:".length)) : null;
  const person = click ?? form;
  if (!person || person.channel !== "slack") return "ignored";
  cardEditFailuresNotified.add(key);
  const reasonCode = text(data.unavailableReasonCode);
  const reason = CARD_EDIT_REASONS[reasonCode] ?? "o Slack recusou a edição";
  await deps
    .requestReply(
      "ravi.outbound.deliver",
      {
        channel: "slack",
        accountId: click?.accountId ?? thread.accountId,
        to: person.chatId,
        // A deleted card has no thread to reply in.
        ...(reasonCode === "invalid_target" ? {} : { threadId: person.threadId }),
        text: `Sua resposta foi registrada, mas não consegui atualizar o cartão: ${reason}.`,
        privateTo: [person.senderId],
      },
      15_000,
    )
    .catch((error: unknown) => {
      cardEditFailuresNotified.delete(key);
      log.warn("Could not tell the person the decision card was not updated", {
        decisionId: answered.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  return "notified";
}

/** Test seam. */
export function resetSlackDecisionCardEditFailuresForTests(): void {
  cardEditFailuresNotified.clear();
}

let runnerAbort: (() => void) | null = null;

export async function startSlackDecisionAnswers(
  natsClient: Pick<typeof runtimeNats, "subscribe"> = runtimeNats,
): Promise<void> {
  if (runnerAbort) return;
  const stream = natsClient.subscribe("ravi.inbound.interaction", { queue: "ravi-slack-decision-answers" });
  const dedupe = createEnvelopeDedupe();
  let stopped = false;
  runnerAbort = () => {
    stopped = true;
    void stream.return?.(undefined);
  };
  void (async () => {
    try {
      for await (const event of stream) {
        if (stopped) return;
        try {
          const click = parseSlackDecisionOptionClick(event.data);
          if (click) {
            if (click.envelopeId && !dedupe(click.envelopeId)) continue;
            await handleSlackDecisionOptionAnswer(event.data);
            continue;
          }
          const submission = parseSlackDecisionAnswerSubmission(event.data);
          if (!submission) continue;
          if (submission.envelopeId && !dedupe(submission.envelopeId)) continue;
          await handleSlackDecisionAnswerSubmission(event.data);
        } catch (error) {
          log.warn("Failed to handle a decision answer form", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      if (!stopped) log.error("Slack decision answer runner stopped", { error });
    }
  })();
}

export function stopSlackDecisionAnswers(): void {
  runnerAbort?.();
  runnerAbort = null;
}
