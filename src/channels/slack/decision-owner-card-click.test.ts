import { describe, expect, it } from "bun:test";
import type { OwnerCopy } from "../../decisions/owner-copies.js";
import type { DecisionChoice } from "../../decisions/question.js";
import type { DecisionCardClick, DecisionCardForm } from "../../decisions/store.js";
import type { Decision } from "../../decisions/types.js";
import {
  handleSlackDecisionOptionAnswer,
  handleSlackDecisionOptionClick,
  openSlackDecisionAnswerForm,
  resolveSlackDecisionCardSurface,
  type SlackDecisionOptionClickDependencies,
} from "./decision-answer.js";
import { SLACK_DECISION_ANSWER_ACTION_ID } from "./thread-card.js";

// The thread's root lives in another conversation (C…); the decision's own card is a top-level message in the DM.
const ROOT = { channel: "C0ROOT", ts: "1713000000.000100" };
const CARD = { channel: "D0OWNER", ts: "1713000000.000900" };
const SLACK = { accountId: "fixture-slack", instanceId: "fixture-slack" };

const CHOICE: DecisionChoice = {
  kind: "single",
  question: "Qual cor usamos no teste?",
  options: [
    { id: "o1", label: "roxo", fullText: "roxo", risk: "none" },
    { id: "o2", label: "azul", fullText: "azul", risk: "none" },
  ],
  recommendation: { text: "roxo", optionId: "o1" },
};

const DECISION = {
  id: "dec_card123",
  key: "cor",
  revision: 1,
  status: "open",
  ownerType: "human",
  ownerId: "contact-owner",
  ask: "Qual cor usamos no teste?",
  choice: CHOICE,
  origin: { type: "thread", id: "thread-req", chatId: "chat-1", sessionKey: "sk" },
} as unknown as Decision;

// Another open decision of the same thread: on the root it comes first.
const OTHER = { ...DECISION, id: "dec_other", key: "outra" } as unknown as Decision;

const SHOWN: OwnerCopy = {
  id: "doc_dec_card123_1",
  decisionId: DECISION.id,
  revision: 1,
  seq: 1,
  recipientContactId: "contact-owner",
  accountId: "fixture-slack",
  instanceId: "fixture-slack",
  conversationRef: CARD.channel,
  canonicalChatId: "chat-dm",
  postKey: "decision-owner-card:doc_dec_card123_1",
  messageRef: CARD.ts,
  postedAt: 1,
  phase: "live",
  drawn: true,
  lastError: null,
};

function deps(overrides: { shown?: OwnerCopy | null } = {}) {
  const shown = "shown" in overrides ? overrides.shown! : SHOWN;
  const clicks: DecisionCardClick[] = [];
  const forms: DecisionCardForm[] = [];
  const value: SlackDecisionOptionClickDependencies = {
    getDecision: (id) => (id === DECISION.id ? DECISION : id === OTHER.id ? OTHER : null),
    getThread: (() => ({
      source: "action",
      initialPrompt: "Decide",
      platformChatId: ROOT.channel,
      providerThreadId: ROOT.ts,
      instanceId: "fixture-slack",
    })) as never,
    resolveSender: (input) => (input.senderId === "UOWNER" ? { ownerType: "contact", ownerId: "contact-owner" } : null),
    recordForm: (_decision, form) => {
      forms.push(form);
    },
    recordClick: (_decision, click) => {
      const stored = { ...click, ref: `card-click:fake-${clicks.length + 1}` };
      clicks.push(stored);
      return stored;
    },
    listOpenDecisions: () => [OTHER, DECISION],
    isInstallationOwner: () => true,
    findShownOwnerCard: (click) =>
      shown &&
      click.decisionId === shown.decisionId &&
      click.revision === shown.revision &&
      click.conversationRef === shown.conversationRef &&
      click.messageRef === shown.messageRef
        ? shown
        : null,
  };
  return { deps: value, clicks, forms };
}

function envelope(input: {
  channel: string;
  ts: string;
  user?: string;
  actionId: string;
  value: string;
}): Record<string, unknown> {
  return {
    envelope_id: "env-1",
    type: "interactive",
    payload: {
      type: "block_actions",
      trigger_id: "trig-1",
      user: { id: input.user ?? "UOWNER" },
      channel: { id: input.channel },
      container: { type: "message", channel_id: input.channel, message_ts: input.ts },
      message: { ts: input.ts },
      actions: [{ action_id: input.actionId, value: input.value, action_ts: "1713000100.123456" }],
    },
  };
}

async function click(env: Record<string, unknown>, d: SlackDecisionOptionClickDependencies) {
  const opened: Array<Record<string, unknown>> = [];
  const published: Record<string, unknown>[] = [];
  const result = await handleSlackDecisionOptionClick({
    envelope: env as never,
    client: {
      viewsOpen: async (input) => {
        opened.push(input as never);
        return { ok: true, view: { id: "V-1" } } as never;
      },
    },
    ack: () => {},
    publish: async (event) => {
      published.push(event);
    },
    ...SLACK,
    dependencies: d,
  });
  return { result, opened, published };
}

const form = (channel: string, ts: string) => ({
  decisionId: DECISION.id,
  revision: 1,
  channelId: channel,
  threadTs: ts,
});

describe("which card a click came from", () => {
  it("the decision's own card in the owner's DM, by its owner, at the recorded message: the DM card", () => {
    const { deps: d } = deps();
    expect(resolveSlackDecisionCardSurface({ userId: "UOWNER", form: form(CARD.channel, CARD.ts) }, SLACK, d)).toEqual({
      decision: DECISION,
      surface: "owner_dm",
    });
  });

  it("anything else on the DM side answers nothing: another person, another message, another conversation, no card", () => {
    const { deps: d } = deps();
    for (const open of [
      { userId: "UOTHER", form: form(CARD.channel, CARD.ts) },
      { userId: "UOWNER", form: form(CARD.channel, "1713000000.000901") },
      { userId: "UOWNER", form: form("D0SOMEONE", CARD.ts) },
      { userId: "UOWNER", form: { ...form(CARD.channel, CARD.ts), revision: 2 } },
    ])
      expect(resolveSlackDecisionCardSurface(open, SLACK, d)).toBeNull();
    const { deps: none } = deps({ shown: null });
    expect(
      resolveSlackDecisionCardSurface({ userId: "UOWNER", form: form(CARD.channel, CARD.ts) }, SLACK, none),
    ).toBeNull();
  });

  it("a card recorded for another person, or in another workspace instance, answers nothing", () => {
    for (const shown of [
      { ...SHOWN, recipientContactId: "contact-someone" },
      { ...SHOWN, instanceId: "other-instance" },
    ]) {
      const { deps: d } = deps({ shown });
      expect(
        resolveSlackDecisionCardSurface({ userId: "UOWNER", form: form(CARD.channel, CARD.ts) }, SLACK, d),
      ).toBeNull();
    }
  });

  it("the root keeps answering while a copy is in force; a copy a newer one replaced answers nothing", () => {
    const { deps: d } = deps();
    expect(resolveSlackDecisionCardSurface({ userId: "UOWNER", form: form(ROOT.channel, ROOT.ts) }, SLACK, d)).toEqual({
      decision: DECISION,
      surface: "thread_root",
    });
    const { deps: retired } = deps({ shown: null });
    expect(
      resolveSlackDecisionCardSurface({ userId: "UOWNER", form: form(CARD.channel, CARD.ts) }, SLACK, retired),
    ).toBeNull();
  });
});

describe("a click on the DM card", () => {
  it("R9 an option button on a reminder is never one click: even a risk-none option opens the form, bound to the reminder's own message", async () => {
    const { deps: d, clicks, forms } = deps();
    const { result, published, opened } = await click(
      envelope({ ...CARD, channel: CARD.channel, actionId: "ravi_decision_option_1_2", value: `${DECISION.id}:1:o2` }),
      d,
    );
    expect(result).toBe("form");
    expect(clicks).toEqual([]);
    expect(published).toEqual([]);
    expect(opened).toHaveLength(1);
    expect(forms).toEqual([
      expect.objectContaining({ formId: "V-1", chatId: CARD.channel, threadId: CARD.ts, senderId: "UOWNER" }),
    ]);
  });

  it("R9 the same risk-none option on the thread's root card still records in one click (the root is unchanged)", async () => {
    const { deps: d, clicks } = deps();
    const { result } = await click(
      envelope({ ...ROOT, actionId: "ravi_decision_option_2_2", value: `${DECISION.id}:1:o2` }),
      d,
    );
    expect(result).toBe("recorded");
    expect(clicks[0]).toMatchObject({ optionId: "o2", chatId: ROOT.channel, threadId: ROOT.ts });
  });

  it("the root's positions are not the DM card's: position 2 (the root's) on the DM card answers nothing", async () => {
    const { deps: d, clicks } = deps();
    const { result } = await click(
      envelope({ ...CARD, actionId: "ravi_decision_option_2_1", value: `${DECISION.id}:1:o1` }),
      d,
    );
    expect(result).toBe("unavailable");
    expect(clicks).toEqual([]);
  });

  it("Outra resposta… on the DM card opens the form bound to the card's own message", async () => {
    const { deps: d, forms } = deps();
    const opened: Array<Record<string, unknown>> = [];
    await openSlackDecisionAnswerForm({
      envelope: envelope({ ...CARD, actionId: SLACK_DECISION_ANSWER_ACTION_ID, value: `${DECISION.id}:1` }) as never,
      client: {
        viewsOpen: async (input) => {
          opened.push(input as never);
          return { ok: true, view: { id: "V-form" } } as never;
        },
      },
      ack: () => {},
      ...SLACK,
      dependencies: d,
    });
    expect(forms).toEqual([
      expect.objectContaining({ formId: "V-form", chatId: CARD.channel, threadId: CARD.ts, senderId: "UOWNER" }),
    ]);
  });
});

describe("the private receipt of a DM card click", () => {
  it("goes to the DM itself, not under the card as a thread; under the root card it stays in the thread", async () => {
    const sent: Record<string, unknown>[] = [];
    const recorded = {
      clickId: "c1",
      ref: "card-click:1",
      revision: 1,
      optionId: "o1",
      senderId: "UOWNER",
      channel: "slack",
      accountId: "fixture-slack",
      instanceId: "fixture-slack",
      chatId: CARD.channel,
      threadId: CARD.ts,
    } as DecisionCardClick;
    const event = (channelId: string, threadTs: string) => ({
      provider: "slack",
      source: "slack.socket_mode",
      interactionType: "decision_option_click",
      accountId: "fixture-slack",
      instanceId: "fixture-slack",
      userId: "UOWNER",
      channelId,
      threadTs,
      decisionId: DECISION.id,
      revision: 1,
      optionId: "o1",
      clickId: "c1",
    });
    for (const [where, isCard] of [
      [CARD, true],
      [ROOT, false],
    ] as const) {
      await handleSlackDecisionOptionAnswer(event(where.channel, where.ts), {
        answer: async () => ({ kind: "answered", decision: DECISION }),
        requestReply: (async (_subject: string, payload: Record<string, unknown>) => {
          sent.push(payload);
          return {};
        }) as never,
        findClick: () => ({ ...recorded, chatId: where.channel, threadId: where.ts }),
        getDecision: () => DECISION,
        isOwnerCard: (channelId, ts) => isCard && channelId === CARD.channel && ts === CARD.ts,
      });
    }
    expect(sent[0]).toMatchObject({ to: CARD.channel, text: "Resposta registrada." });
    expect(sent[0]).not.toHaveProperty("threadId");
    expect(sent[1]).toMatchObject({ to: ROOT.channel, threadId: ROOT.ts });
  });
});
