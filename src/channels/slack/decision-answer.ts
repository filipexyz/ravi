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
import { resolveDecisionThread, WIDE_DECISION_ANSWER_MAX } from "../../decisions/service.js";
import { decisionCardDecisions, decisionCardShowsOption } from "../../decisions/card-view.js";
import {
  findDecisionCardClick,
  findDecisionCardForm,
  getDecision,
  listDecisions,
  recordDecisionCardClick,
  recordDecisionCardForm,
  type DecisionCardClick,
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
import { isPrivateDecisionAction, privateDecisionClick, visibleDecisionContent } from "./decision-presentations.js";
import { slackOpsHomeDecisionFromEnvelope } from "./ops-home.js";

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
  options: {
    offerOrg: boolean;
    choice?: DecisionChoice | null;
    optionNumbers?: readonly number[];
    preselect?: string;
  } = { offerOrg: true },
): Record<string, unknown> {
  const choice = options.choice ?? null;
  // With a choice, the stored text repeats the options: the heading is only the question (at most 280), and each
  // option is shown whole below, in its radio or a separate section.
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
      ...(choice ? choiceBlocks(choice, options.preselect, options.optionNumbers) : []),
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

/** One complete effect per choice. Only effects too long for a Slack radio need a numbered section. */
function choiceBlocks(
  choice: DecisionChoice,
  preselect?: string,
  optionNumbers?: readonly number[],
): Record<string, unknown>[] {
  const details: string[] = [];
  const radios = choice.options.map((option, index) => {
    const number = optionNumbers?.[index] ?? index + 1;
    const effect = String(number) + ". " + option.fullText;
    const long = effect.length > 75;
    if (long) details.push(effect);
    const description = [
      option.id === choice.recommendation?.optionId ? "Recomendada" : "",
      option.risk === "irreversible"
        ? "Irreversível, confirme abaixo"
        : option.risk === "unknown"
          ? "Risco não informado, confirme abaixo"
          : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      text: { type: "plain_text", text: long ? number + ". " + option.label : effect, emoji: false },
      value: (decisionOptionNeedsConfirmation(option) ? "c:" : "n:") + option.id,
      ...(description ? { description: { type: "plain_text", text: description, emoji: false } } : {}),
    };
  });
  const initial = radios[choice.options.findIndex((option) => option.id === preselect)];
  if (choice.recommendation) details.push("Recomendação: " + choice.recommendation.text);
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
        ...(initial ? { initial_option: initial } : {}),
        options: [
          ...radios,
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
  readonly hasLiveThread?: (origin: Decision["origin"]) => boolean;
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
    "getDecision" | "getThread" | "resolveSender" | "hasLiveThread"
  > = defaultFormDependencies,
  surface: "root" | "private" | "home" = "root",
): Decision | null {
  const decision = deps.getDecision(open.form.decisionId);
  if (
    !decision ||
    decision.status !== "open" ||
    decision.revision !== open.form.revision ||
    decision.ownerType !== "human" ||
    decision.origin.type !== "thread"
  )
    return null;
  const thread = deps.getThread(decision.origin.id);
  // Only controls on the root need a Ravi-authored root. Home and private messages have their own bindings.
  if (
    !thread ||
    (surface === "root" && !slackThreadHasDecisionCard(thread)) ||
    (surface === "home" && !canAnswerSlackDecisionFromHome(decision, thread, slack.accountId, deps.hasLiveThread)) ||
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
  // Also refuses a decision without an owner: the resolver never returns an identity without an id (grantor.ts).
  if (owner?.ownerType !== "contact" || owner.ownerId !== decision.ownerId) return null;
  return decision;
}

/** Home uses the decision's stored origin, independently of who wrote the root. */
export function canAnswerSlackDecisionFromHome(
  decision: Decision,
  thread: NonNullable<ReturnType<typeof getSlackThreadLifecycle>>,
  accountId: string,
  hasLiveThread: (origin: Decision["origin"]) => boolean = (origin) => Boolean(resolveDecisionThread(origin)),
): boolean {
  const origin = decision.origin;
  return (
    origin.type === "thread" &&
    thread.requestId === origin.id &&
    thread.accountId === accountId &&
    Boolean(origin.chatId && origin.sessionKey) &&
    thread.threadCanonicalChatId === origin.chatId &&
    thread.childSessionKey === origin.sessionKey &&
    SLACK_ID.test(thread.platformChatId) &&
    SLACK_TS.test(thread.providerThreadId ?? "") &&
    (thread.source === "action" || thread.source === "inbound") &&
    hasLiveThread(origin)
  );
}

/** Only an existing control on a Ravi-authored root can use the root action path. */
export function slackThreadHasDecisionCard(
  thread: Pick<NonNullable<ReturnType<typeof getSlackThreadLifecycle>>, "source" | "initialPrompt">,
): boolean {
  return thread.source === "action" && Boolean(thread.initialPrompt);
}

/** A modal that only says something: closing it changes nothing. */
function noticeView(message: string, title = "Responder decisão"): Record<string, unknown> {
  return {
    type: "modal",
    title: { type: "plain_text", text: title },
    close: { type: "plain_text", text: "Fechar" },
    blocks: [{ type: "section", text: { type: "plain_text", text: message.slice(0, 2900), emoji: false } }],
  };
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
    const visible = decision && visibleDecisionContent(decision, open.form.channelId);
    if (!decision || !visible) {
      await input.client.viewsOpen({ triggerId: open.triggerId, view: unavailableView() });
      return;
    }
    const result = await input.client.viewsOpen({
      triggerId: open.triggerId,
      view: buildSlackDecisionAnswerModal(open.form, visible.question, {
        offerOrg: deps.isInstallationOwner(decision.ownerId!),
        choice: visible.choice,
        optionNumbers: visible.optionNumbers,
      }),
    });
    const viewId = text(record(result?.view)?.id);
    if (!result?.ok || !viewId) return;
    // The record is what lets the submission answer: a form opened any other way never does.
    deps.recordForm(decision, {
      ...(decision.choice ? { visibleOptionIds: visible.choice?.options.map((o) => o.id) ?? [] } : {}),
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

/**
 * A decision button on the owner's Home opens the SAME form as the decision's thread card, never another way to
 * answer: the form points at that card (its channel and root message, read from the decision's own thread, not from
 * the click), passes the same check (`resolveSlackDecisionCard`: open, same revision, card thread in this instance,
 * clicker is the owner), is recorded the same way, and its submission is answered by the same daemon path. The option
 * the button named comes preselected; nothing is recorded until the person submits.
 */
export async function openSlackDecisionAnswerFormFromHome(input: {
  envelope: SlackSocketEnvelope;
  client: Pick<SlackWebApiClient, "viewsOpen">;
  ack: (envelopeId: string, payload?: Record<string, unknown>) => Promise<void> | void;
  accountId: string;
  instanceId: string;
  /**
   * The ids this runner's instance goes by (its slug and its canonical id): a decision whose thread was recorded under
   * either is this instance's. Any other instance is still refused.
   */
  instanceAliases?: readonly string[];
  dependencies?: SlackDecisionAnswerFormDependencies;
}): Promise<void> {
  const deps = input.dependencies ?? defaultFormDependencies;
  const envelopeId = text(input.envelope.envelope_id);
  if (envelopeId) await input.ack(envelopeId);
  const privateReceipt = isPrivateDecisionAction(input.envelope);
  let click;
  try {
    click = privateReceipt
      ? privateDecisionClick(input.envelope, {
          accountId: input.accountId,
          instanceAliases: input.instanceAliases ?? [input.instanceId],
        })
      : slackOpsHomeDecisionFromEnvelope(input.envelope);
  } catch (error) {
    log.warn("Could not resolve private decision receipt", { cause: error instanceof Error ? error.name : "unknown" });
    return;
  }
  if (!click) return;
  try {
    if ("unavailable" in click && click.unavailable) {
      await input.client.viewsOpen({
        triggerId: click.triggerId,
        view: noticeView("Resposta indisponível nesta thread.", "Status da decisão"),
      });
      return;
    }
    const stored = deps.getDecision(click.decisionId);
    const thread = stored?.origin.type === "thread" ? deps.getThread(stored.origin.id) : null;
    const channelId = text(thread?.platformChatId);
    const threadTs = text(thread?.providerThreadId);
    const form: SlackDecisionAnswerFormRef | null =
      SLACK_ID.test(channelId) && SLACK_TS.test(threadTs)
        ? { decisionId: click.decisionId, revision: click.revision, channelId, threadTs }
        : null;
    // The card is checked against the instance id its thread was recorded under, when that id is one of this
    // instance's own names; any other instance keeps this runner's id and is refused by the check.
    const threadInstance = thread?.instanceId ?? "";
    const instanceId =
      threadInstance && (input.instanceAliases ?? [input.instanceId]).includes(threadInstance)
        ? threadInstance
        : input.instanceId;
    const decision = form
      ? resolveSlackDecisionCard(
          { userId: click.userId, form },
          { accountId: input.accountId, instanceId },
          deps,
          privateReceipt ? "private" : "home",
        )
      : null;
    if (privateReceipt && "receiptStatus" in click && click.receiptStatus) {
      await input.client.viewsOpen({
        triggerId: click.triggerId,
        view: noticeView(
          (click.answered ? "Esta decisão já foi respondida.\n" : "") + click.receiptStatus,
          "Status da decisão",
        ),
      });
      return;
    }
    const visible = decision && form && visibleDecisionContent(decision, form.channelId);
    if (!decision || !form || !visible) {
      await input.client.viewsOpen({
        triggerId: click.triggerId,
        view:
          decision && form
            ? noticeView("Pergunta indisponível nesta conversa.", "Status da decisão")
            : unavailableView(),
      });
      return;
    }
    // The option the button named, preselected; an id the decision does not have preselects nothing (the form's
    // builder looks it up in the decision's own options).
    const preselect = click.optionId ?? undefined;
    const result = await input.client.viewsOpen({
      triggerId: click.triggerId,
      view: buildSlackDecisionAnswerModal(form, visible.question, {
        offerOrg: deps.isInstallationOwner(decision.ownerId!),
        choice: visible.choice,
        optionNumbers: visible.optionNumbers,
        ...(preselect ? { preselect } : {}),
      }),
    });
    const viewId = text(record(result?.view)?.id);
    if (!result?.ok || !viewId) return;
    deps.recordForm(decision, {
      ...(decision.choice ? { visibleOptionIds: visible.choice?.options.map((o) => o.id) ?? [] } : {}),
      formId: viewId,
      revision: decision.revision,
      senderId: click.userId,
      channel: "slack",
      chatId: form.channelId,
      threadId: form.threadTs,
    });
  } catch (error) {
    log.warn("Could not open the decision answer form from the Home", {
      decisionId: click.decisionId,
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
}

const defaultOptionClickDependencies: SlackDecisionOptionClickDependencies = {
  ...defaultFormDependencies,
  recordClick: recordDecisionCardClick,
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
 *   says so;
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
}): Promise<"recorded" | "form" | "unavailable" | "publish_failed" | "ignored"> {
  const deps = input.dependencies ?? defaultOptionClickDependencies;
  const envelopeId = text(input.envelope.envelope_id);
  if (envelopeId) await input.ack(envelopeId);
  const click = slackDecisionOptionClickFromEnvelope(input.envelope);
  if (!click) return "ignored";
  const slack = { accountId: input.accountId, instanceId: input.instanceId };
  try {
    const decision = resolveSlackDecisionCard(click, slack, deps);
    const visible = decision && visibleDecisionContent(decision, click.form.channelId);
    const shown = decision ? decisionCardDecisions(deps.listOpenDecisions(decision.origin.id)) : [];
    const option =
      decision &&
      decisionCardShowsOption(shown, click.position, {
        decisionId: decision.id,
        revision: decision.revision,
        optionId: click.optionId,
      })
        ? visible?.choice?.options.find((candidate) => candidate.id === click.optionId)
        : undefined;
    if (!decision || !visible || !option) {
      await input.client.viewsOpen({ triggerId: click.triggerId, view: unavailableView() });
      return "unavailable";
    }
    if (decisionOptionNeedsConfirmation(option)) {
      const result = await input.client.viewsOpen({
        triggerId: click.triggerId,
        view: buildSlackDecisionAnswerModal(click.form, visible.question, {
          offerOrg: deps.isInstallationOwner(decision.ownerId!),
          choice: visible.choice,
          optionNumbers: visible.optionNumbers,
          preselect: option.id,
        }),
      });
      const viewId = text(record(result?.view)?.id);
      if (!result?.ok || !viewId) return "form";
      // Recorded only once Slack gave the form its id. If this record fails, the form is already open but bound to
      // nothing: its submission matches no recorded form and answers nothing (fail closed); the person opens it again.
      deps.recordForm(decision, {
        ...(decision.choice ? { visibleOptionIds: visible.choice?.options.map((o) => o.id) ?? [] } : {}),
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
    // The same click delivered twice (a redelivered envelope, or after a failed publication) is recorded once and
    // published again: the daemon answers it once.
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

/** Check the recorded form binding before distinguishing an option it never offered. */
function formRefusal(
  submission: SlackDecisionAnswerSubmission,
  deps: SlackDecisionAnswerDependencies,
): SlackFormRefusal | null {
  const form = deps.findForm(submission.form.decisionId, submission.viewId);
  if (
    !form ||
    form.channel !== "slack" ||
    form.senderId !== submission.userId ||
    form.revision !== submission.form.revision ||
    form.chatId !== submission.form.channelId ||
    form.threadId !== submission.form.threadTs
  )
    return "not_this_form";
  if (
    submission.choiceInvalid ||
    (submission.chosen && form.visibleOptionIds && !form.visibleOptionIds.includes(submission.chosen))
  )
    return "invalid_choice";
  return null;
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
  const refusal = formRefusal(submission, dependencies);
  const outcome: SlackDecisionAnswerOutcome = refusal
    ? { kind: "refused", reason: refusal }
    : scope === "invalid"
      ? { kind: "refused", reason: "invalid_scope" }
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

/**
 * The click the runner recorded from the real card, when the event matches it on its whole destination (channel,
 * person, account, instance, revision, option, conversation and card); null otherwise.
 */
function matchingRecordedClick(
  click: SlackDecisionOptionClickEvent,
  deps: Pick<SlackDecisionOptionAnswerDependencies, "findClick">,
): DecisionCardClick | null {
  const recorded = deps.findClick(click.decisionId, click.clickId);
  return recorded &&
    recorded.channel === "slack" &&
    recorded.senderId === click.userId &&
    recorded.accountId === click.accountId &&
    recorded.instanceId === click.instanceId &&
    recorded.revision === click.revision &&
    recorded.optionId === click.optionId &&
    recorded.chatId === click.channelId &&
    recorded.threadId === click.threadTs
    ? recorded
    : null;
}

/**
 * The daemon's half of an option click: it answers only a click the runner recorded (`card-click`), as the option
 * named, at the revision the card showed, with the Slack user id as the verified sender. The core decides again who
 * that is, whether they own the decision, whether the card is current and whether the option needs a confirmation
 * (a risky option never records from a click: it goes through the form). The person is told privately how it went.
 * Null for an event that is not an option click, or for a click that already answered (silent: no second receipt).
 */
export async function handleSlackDecisionOptionAnswer(
  data: unknown,
  dependencies: SlackDecisionOptionAnswerDependencies = defaultOptionAnswerDependencies,
): Promise<SlackDecisionAnswerOutcome | null> {
  const click = parseSlackDecisionOptionClick(data);
  if (!click) return null;
  const recorded = matchingRecordedClick(click, dependencies);
  // The same click delivered again (a republished event, a restarted consumer, two consumers at once): when the
  // decision already records this click's reference, nothing is recorded or said again, so the first receipt is never
  // contradicted. Checked before answering, and again after a refusal, for a delivery that lost the race to itself.
  const answeredByThisClick = () => {
    const current = recorded ? dependencies.getDecision(click.decisionId) : null;
    return current?.status === "answered" && current.sourceMessageId === recorded?.ref;
  };
  if (answeredByThisClick()) return null;
  const outcome: SlackDecisionAnswerOutcome = !recorded
    ? { kind: "refused", reason: "not_this_form" }
    : await dependencies.answer({
        decisionId: click.decisionId,
        revision: click.revision,
        answer: "",
        chosen: click.optionId,
        riskConfirmed: false,
        scope: "origin",
        actor: { channel: "slack", senderId: click.userId, accountId: click.accountId, instanceId: click.instanceId },
        // The click's opaque local reference: the decision never carries the click's conversation, card or person.
        interactionRef: recorded.ref,
      });
  // Another delivery of this same click won meanwhile: its receipt is the one that counts. A different click that won
  // (or a changed question) still hears that the question changed.
  if (outcome.kind === "refused" && outcome.reason === "stale" && answeredByThisClick()) return null;
  // Fixed texts: the receipt never repeats text the decision supplied (a label, a question).
  const notice =
    outcome.kind === "answered"
      ? "Resposta registrada."
      : outcome.reason === "not_this_form"
        ? "Este clique não veio do cartão da decisão. A resposta não foi registrada."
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
