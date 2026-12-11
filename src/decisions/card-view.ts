/**
 * What a decision card shows, decided in the core without any channel.
 *
 * A channel adapter (Slack today) only renders this: which open decisions of a thread the card offers and in what
 * order (so a click can be checked against the controls the card actually showed), the question and each option with
 * its risk and whether it is the recommended one, and, once nothing else is pending, the thread's latest answer: who
 * answered on the card, when and which option. A free-text answer is never shown on the card (the card is seen by the
 * whole conversation; the answer was given in a private form): the card says only that another answer was recorded.
 *
 * Spec: decisions (option buttons on the card).
 */

import { decisionOptionNeedsConfirmation, type DecisionChoiceRisk } from "./question.js";
import type { Decision } from "./types.js";

/** At most this many decisions on one card. */
export const DECISION_CARD_MAX_DECISIONS = 5;

export interface DecisionCardOptionView {
  readonly id: string;
  /** The button text (up to 70 characters). */
  readonly label: string;
  /** What is recorded when it is chosen; shown before the click when it says more than the label. */
  readonly fullText: string;
  readonly risk: DecisionChoiceRisk;
  /** True when choosing it records only through the form, after the person confirms the full effect. */
  readonly needsConfirmation: boolean;
  /** Only a highlight: never preselected, never recorded by itself. */
  readonly recommended?: boolean;
}

export interface DecisionCardDecisionView {
  readonly id: string;
  readonly revision: number;
  /** The decision's key, when the card offers more than one decision. */
  readonly key?: string;
  /** The question, whole (a structured question has at most 280 characters). */
  readonly question?: string;
  /** The structured choice; absent for a free-text question. */
  readonly options?: readonly DecisionCardOptionView[];
}

/** A thread's latest recorded answer, as the card shows it. */
export interface DecisionCardAnswerView {
  readonly decisionId: string;
  readonly revision: number;
  /** The owner's contact, when the owner answered on the card; the card shows no other answerer by name. */
  readonly cardContactId?: string;
  readonly at: number;
  /** The chosen option's label; absent for an answer in free text. */
  readonly optionLabel?: string;
}

/**
 * The open decisions a card offers, in order: only those a person owns, at most DECISION_CARD_MAX_DECISIONS. With
 * more than one open decision on the thread (any owner) each one carries its key, so a person's question behind an
 * agent's is never offered unnamed.
 */
export function decisionCardDecisions(
  pending: readonly (Pick<Decision, "id" | "revision" | "key" | "ownerType"> & { choice?: Decision["choice"] })[],
): DecisionCardDecisionView[] {
  const named = pending.length > 1;
  return pending
    .filter((decision) => decision.ownerType === "human")
    .slice(0, DECISION_CARD_MAX_DECISIONS)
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
                fullText: option.fullText,
                risk: option.risk,
                needsConfirmation: decisionOptionNeedsConfirmation(option),
                ...(option.id === recommended ? { recommended: true } : {}),
              })),
            }
          : {}),
      };
    });
}

/**
 * Whether a click names the option the card showed at that position: the decision at `decisionIndex` (0-based) of
 * the card's decisions is this one, at this revision, and its option at `optionIndex` is this option. A click whose
 * position does not match what the card offers answers nothing.
 */
export function decisionCardShowsOption(
  shown: readonly DecisionCardDecisionView[],
  position: { decisionIndex: number; optionIndex: number },
  click: { decisionId: string; revision: number; optionId: string },
): boolean {
  const decision = shown[position.decisionIndex];
  if (!decision || decision.id !== click.decisionId || decision.revision !== click.revision) return false;
  return decision.options?.[position.optionIndex]?.id === click.optionId;
}

/** The contact who answered on the card, read from the recorded provenance (`card:<contact> …`); null otherwise. */
export function decisionCardAnswerer(decision: Pick<Decision, "answeredBy">): string | null {
  return /^card:([^\s]+)/.exec(decision.answeredBy ?? "")?.[1] ?? null;
}

/**
 * The answer a decision records, as the card shows it: when, the option's label (absent for free text), and the
 * contact when the owner answered on the card. Null for a decision that is not answered.
 */
export function decisionCardAnswer(decision: Decision): DecisionCardAnswerView | null {
  if (decision.status !== "answered" || decision.answeredAt === null) return null;
  const option = decision.answerChoiceId
    ? decision.choice?.options.find((candidate) => candidate.id === decision.answerChoiceId)
    : undefined;
  const contact = decisionCardAnswerer(decision);
  return {
    decisionId: decision.id,
    revision: decision.revision,
    at: decision.answeredAt,
    ...(option ? { optionLabel: option.label } : {}),
    ...(contact ? { cardContactId: contact } : {}),
  };
}

/**
 * The thread's latest answer for the card to record once nothing else is pending. Null when no decision is answered,
 * or when a newer question (asked after that answer, open or retired) came since: the card never presents an old
 * answer as the latest.
 */
export function latestDecisionCardAnswer(decisions: readonly Decision[]): DecisionCardAnswerView | null {
  const latest = decisions
    .filter((decision) => decision.status === "answered" && decision.answeredAt !== null)
    .sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0))[0];
  if (!latest) return null;
  if (decisions.some((decision) => decision.id !== latest.id && decision.createdAt > (latest.answeredAt ?? 0)))
    return null;
  return decisionCardAnswer(latest);
}
