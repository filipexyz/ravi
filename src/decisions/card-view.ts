/**
 * What a decision card shows, decided in the core without any channel.
 *
 * A channel adapter (Slack today) only renders this: which open decisions of a thread the card offers and in what
 * order (so a click can be checked against the controls the card actually showed), and the question with each option,
 * its full text, its risk, whether it asks for confirmation and whether it is the recommended one. What the card says
 * after an answer (who answered, when, which option) is not decided here yet.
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
  /**
   * Set by a channel's outbound guard when it had to change this option's label or full text for the destination
   * (a link removed, for example): what the card would show is not what a click records, so the option gets no direct
   * button there and is answered only through the form.
   */
  readonly contentWithheld?: boolean;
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
  /**
   * Set by a channel's outbound guard when it had to change the question (or the key shown with it) for the
   * destination: an option may only make sense with the text the guard hid, so no option of this decision gets a
   * direct button there; it is answered only through the form.
   */
  readonly questionWithheld?: boolean;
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
