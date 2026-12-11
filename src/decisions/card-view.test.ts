/**
 * The channel-free projection of a decision card: which decisions it offers and which button position names which
 * option.
 */
import { describe, expect, it } from "bun:test";
import { DECISION_CARD_MAX_DECISIONS, decisionCardDecisions, decisionCardShowsOption } from "./card-view.js";
import type { DecisionChoice } from "./question.js";
import type { DecisionOwnerType } from "./types.js";

const CHOICE: DecisionChoice = {
  kind: "single",
  question: "Qual modelo?",
  options: [
    { id: "sonnet", label: "Sonnet", fullText: "Sonnet 5.5", risk: "none" },
    { id: "apagar", label: "Apagar", fullText: "Apagar as sessões antigas", risk: "irreversible" },
  ],
  recommendation: { text: "Sonnet", optionId: "sonnet" },
};

const pending = (n: number, ownerType: DecisionOwnerType = "human") => ({
  id: `dec_${n}`,
  revision: 1,
  key: `k${n}`,
  ownerType,
  choice: CHOICE,
});

describe("the decisions a card offers", () => {
  it("offers only a person's decisions, at most five, each with its options, risk and recommendation", () => {
    const shown = decisionCardDecisions([pending(0, "agent"), ...Array.from({ length: 6 }, (_, i) => pending(i + 1))]);
    expect(shown.map((d) => d.id)).toEqual(["dec_1", "dec_2", "dec_3", "dec_4", "dec_5"]);
    expect(shown).toHaveLength(DECISION_CARD_MAX_DECISIONS);
    expect(shown[0]).toMatchObject({ key: "k1", question: "Qual modelo?" });
    expect(shown[0]!.options).toEqual([
      {
        id: "sonnet",
        label: "Sonnet",
        fullText: "Sonnet 5.5",
        risk: "none",
        needsConfirmation: false,
        recommended: true,
      },
      {
        id: "apagar",
        label: "Apagar",
        fullText: "Apagar as sessões antigas",
        risk: "irreversible",
        needsConfirmation: true,
      },
    ]);
  });

  it("a button names its option only at the position the card shows it, for that decision and revision", () => {
    const shown = decisionCardDecisions([pending(1), pending(2)]);
    const click = { decisionId: "dec_2", revision: 1, optionId: "sonnet" };
    expect(decisionCardShowsOption(shown, { decisionIndex: 1, optionIndex: 0 }, click)).toBe(true);
    expect(decisionCardShowsOption(shown, { decisionIndex: 0, optionIndex: 0 }, click)).toBe(false);
    expect(decisionCardShowsOption(shown, { decisionIndex: 1, optionIndex: 1 }, click)).toBe(false);
    expect(decisionCardShowsOption(shown, { decisionIndex: 1, optionIndex: 0 }, { ...click, revision: 2 })).toBe(false);
    expect(decisionCardShowsOption(shown, { decisionIndex: 5, optionIndex: 0 }, click)).toBe(false);
  });
});
