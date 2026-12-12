import { describe, expect, it } from "bun:test";
import {
  handleSlackDecisionOptionAnswer,
  handleSlackDecisionOptionClick,
  parseSlackDecisionAnswerForm,
  parseSlackDecisionOptionClick,
  SLACK_DECISION_ANSWER_CHOICE_BLOCK,
  SLACK_DECISION_ANSWER_CONFIRM_BLOCK,
  SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID,
  slackDecisionOptionClickFromEnvelope,
  type SlackDecisionOptionClickDependencies,
} from "./decision-answer.js";
import {
  buildSlackThreadCard,
  isSlackDecisionOptionActionId,
  parseSlackDecisionOptionValue,
  SLACK_DECISION_ANSWER_ACTION_ID,
  slackThreadCardDecisions,
} from "./thread-card.js";
import type { OwnerCardAnswerInput, OwnerCardAnswerOutcome } from "../../decisions/owner-card.js";
import type { DecisionCardClick, DecisionCardForm } from "../../decisions/store.js";
import type { Decision } from "../../decisions/types.js";
import type { DecisionChoice } from "../../decisions/question.js";

const ROOT_TS = "1713000000.000100";
const SLACK = { accountId: "fixture-slack", instanceId: "fixture-slack" };

const CHOICE: DecisionChoice = {
  kind: "single",
  question: "Qual modelo para a revisão?",
  options: [
    { id: "sonnet", label: "Sonnet", fullText: "Sonnet 5.5 para a thread", risk: "none" },
    { id: "apagar", label: "Apagar sessões", fullText: "Apagar as sessões antigas", risk: "irreversible" },
    { id: "talvez", label: "Talvez", fullText: "Talvez depois", risk: "unknown" },
  ],
  recommendation: { text: "Sonnet", optionId: "sonnet" },
};

const DECISION = {
  id: "dec_abc123",
  key: "modelo",
  revision: 2,
  status: "open",
  ownerType: "human",
  ownerId: "contact-owner",
  ask: "Qual modelo para a revisão?",
  choice: CHOICE,
  origin: { type: "thread", id: "thread-req", chatId: "chat-1", sessionKey: "sk" },
} as unknown as Decision;

function elements(blocks: readonly Record<string, unknown>[]): Record<string, any>[] {
  return blocks.flatMap((block) => (Array.isArray(block.elements) ? (block.elements as Record<string, any>[]) : []));
}

function waitingCard(decisions = slackThreadCardDecisions([DECISION])) {
  return buildSlackThreadCard("Decide\nBrief", { status: "waiting", note: CHOICE.question, decisions });
}

describe("the card of a question with options", () => {
  it("shows one button per option carrying id:revision:option, plus Outra resposta… (the form)", () => {
    const card = waitingCard();
    const buttons = elements(card.blocks).filter((element) => element.type === "button");
    expect(buttons.map((button) => button.text.text)).toEqual([
      "Sonnet",
      "Apagar sessões",
      "Talvez",
      "Outra resposta…",
    ]);
    expect(buttons.slice(0, 3).map((button) => button.value)).toEqual([
      "dec_abc123:2:sonnet",
      "dec_abc123:2:apagar",
      "dec_abc123:2:talvez",
    ]);
    expect(buttons.slice(0, 3).every((button) => isSlackDecisionOptionActionId(button.action_id))).toBe(true);
    // "Outra resposta…" is the Responder that opens the form, for this decision and revision.
    expect(buttons[3]).toMatchObject({ action_id: SLACK_DECISION_ANSWER_ACTION_ID, value: "dec_abc123:2" });
    // The same controls survive the classic fallback.
    expect(elements(card.fallbackBlocks).filter((element) => element.type === "button")).toHaveLength(4);
  });

  it("paints risk red (even when recommended), the recommendation primary, and says which ones ask for confirmation", () => {
    const recommendedRisky = slackThreadCardDecisions([
      { ...DECISION, choice: { ...CHOICE, recommendation: { text: "Apagar", optionId: "apagar" } } } as Decision,
    ]);
    const plain = elements(waitingCard().blocks).filter((element) => element.type === "button");
    expect(plain.map((button) => button.style ?? null)).toEqual(["primary", "danger", "danger", null]);
    const risky = elements(waitingCard(recommendedRisky).blocks).filter((element) => element.type === "button");
    expect(risky[1]!.style).toBe("danger");
    const notes = JSON.stringify(waitingCard().blocks.filter((block) => block.type === "context"));
    expect(notes).toContain("Apagar sessões: irreversível, pede sua confirmação antes de gravar");
    expect(notes).toContain("Talvez: pede sua confirmação antes de gravar");
    expect(notes).toContain("Recomendada: Sonnet");
  });

  it("numbers equal labels so they are told apart, and every button text fits Slack's 75", () => {
    const label = "x".repeat(70);
    const choice = {
      ...CHOICE,
      options: [
        { id: "a", label, fullText: "a", risk: "none" },
        { id: "b", label, fullText: "b", risk: "none" },
      ],
    };
    const buttons = elements(
      waitingCard(slackThreadCardDecisions([{ ...DECISION, choice } as unknown as Decision])).blocks,
    ).filter((element) => element.type === "button");
    expect(buttons[0]!.text.text).toBe(`1. ${label}`);
    expect(buttons[1]!.text.text).toBe(`2. ${label}`);
    for (const button of buttons) expect(button.text.text.length).toBeLessThanOrEqual(75);
  });

  it("with two decisions, each block names its key and question, and action ids stay unique", () => {
    const decisions = slackThreadCardDecisions([
      DECISION,
      { ...DECISION, id: "dec_other1", key: "prazo", choice: { ...CHOICE, question: "Qual prazo?" } } as Decision,
    ]);
    const card = waitingCard(decisions);
    const sections = card.blocks.filter((block) => block.type === "section").map((block) => JSON.stringify(block));
    expect(sections.some((text) => text.includes("modelo: Qual modelo para a revisão?"))).toBe(true);
    expect(sections.some((text) => text.includes("prazo: Qual prazo?"))).toBe(true);
    const ids = elements(card.blocks)
      .map((element) => element.action_id)
      .filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("a decision without options keeps the single Responder", () => {
    const card = waitingCard(slackThreadCardDecisions([{ ...DECISION, choice: null } as Decision]));
    const buttons = elements(card.blocks).filter((element) => element.type === "button");
    expect(buttons).toEqual([
      expect.objectContaining({
        action_id: SLACK_DECISION_ANSWER_ACTION_ID,
        text: expect.objectContaining({ text: "Responder" }),
      }),
    ]);
  });

  it("once nothing is pending the card shows no buttons and no answer text", () => {
    const card = buildSlackThreadCard("Decide\nBrief", { status: "open" });
    expect(elements(card.blocks).some((element) => element.type === "button")).toBe(false);
    expect(JSON.stringify(card.blocks)).not.toContain("Resposta registrada");
  });

  it("reads nothing from an option value that is not decision:revision:option", () => {
    expect(parseSlackDecisionOptionValue("dec_abc123:2:sonnet")).toEqual({
      id: "dec_abc123",
      revision: 2,
      optionId: "sonnet",
    });
    for (const value of ["", "dec_abc123:2", "dec_abc123:0:x", "dec_abc123:2:Sonnet", "dec_abc123:2:x:y", "x:2:a"])
      expect(parseSlackDecisionOptionValue(value)).toBeNull();
  });
});

function optionEnvelope(
  input: { value?: string; user?: string; ts?: string; threadTs?: string; actionId?: string; actionTs?: string } = {},
): Record<string, unknown> {
  const ts = input.ts ?? ROOT_TS;
  return {
    envelope_id: "env-1",
    type: "interactive",
    payload: {
      type: "block_actions",
      trigger_id: "trig-1",
      user: { id: input.user ?? "UOWNER" },
      channel: { id: "D123" },
      container: { type: "message", channel_id: "D123", message_ts: ts },
      message: { ts, ...(input.threadTs ? { thread_ts: input.threadTs } : {}) },
      actions: [
        {
          action_id: input.actionId ?? "ravi_decision_option_1_1",
          value: input.value ?? "dec_abc123:2:sonnet",
          action_ts: input.actionTs ?? "1713000100.123456",
        },
      ],
    },
  };
}

const REAL_THREAD = {
  source: "action",
  initialPrompt: "Decide",
  platformChatId: "D123",
  providerThreadId: ROOT_TS,
  instanceId: "fixture-slack",
};

function clickDeps(
  overrides: Partial<{
    decision: Decision | null;
    thread: Record<string, unknown> | null;
    open: Decision[];
    resolve: SlackDecisionOptionClickDependencies["resolveSender"];
  }> = {},
) {
  const forms: DecisionCardForm[] = [];
  const clicks: DecisionCardClick[] = [];
  const deps: SlackDecisionOptionClickDependencies = {
    getDecision: () => ("decision" in overrides ? overrides.decision! : DECISION),
    getThread: (() =>
      "thread" in overrides
        ? overrides.thread
        : {
            source: "action",
            initialPrompt: "Decide",
            platformChatId: "D123",
            providerThreadId: ROOT_TS,
            instanceId: "fixture-slack",
          }) as never,
    resolveSender:
      overrides.resolve ??
      ((input) => (input.senderId === "UOWNER" ? { ownerType: "contact", ownerId: "contact-owner" } : null)),
    recordForm: (_decision, form) => {
      forms.push(form);
    },
    // Like the store: one record per click id, the stored one returned.
    recordClick: (_decision, click) => {
      const known = clicks.find((stored) => stored.clickId === click.clickId);
      if (known) return known;
      const stored = { ...click, ref: `card-click:fake-${clicks.length + 1}` };
      clicks.push(stored);
      return stored;
    },
    listOpenDecisions: () => ("open" in overrides ? overrides.open! : [DECISION]),
    isInstallationOwner: () => true,
  };
  return { deps, forms, clicks };
}

async function click(envelope: Record<string, unknown>, deps: SlackDecisionOptionClickDependencies) {
  const opened: Array<{ triggerId: string; view: Record<string, any> }> = [];
  const published: Record<string, unknown>[] = [];
  const acked: string[] = [];
  const result = await handleSlackDecisionOptionClick({
    envelope: envelope as never,
    client: {
      viewsOpen: async (input) => {
        opened.push(input as never);
        return { ok: true, view: { id: "V-opened" } } as never;
      },
    },
    ack: (id) => {
      acked.push(id);
    },
    publish: async (event) => {
      published.push(event);
    },
    ...SLACK,
    dependencies: deps,
  });
  return { result, opened, published, acked };
}

describe("a click on an option, in the runner", () => {
  it("a safe option on the real card, by its owner: the click is recorded and published, no form", async () => {
    const { deps, clicks, forms } = clickDeps();
    const { result, opened, published, acked } = await click(optionEnvelope(), deps);
    expect(result).toBe("recorded");
    expect(acked).toEqual(["env-1"]);
    expect(opened).toEqual([]);
    expect(forms).toEqual([]);
    const clickId = `slack:click:D123:${ROOT_TS}:1713000100.123456:UOWNER`;
    expect(clicks).toEqual([
      {
        clickId,
        ref: "card-click:fake-1",
        revision: 2,
        optionId: "sonnet",
        senderId: "UOWNER",
        channel: "slack",
        accountId: "fixture-slack",
        instanceId: "fixture-slack",
        chatId: "D123",
        threadId: ROOT_TS,
      },
    ]);
    expect(published[0]).toMatchObject({
      interactionType: "decision_option_click",
      decisionId: "dec_abc123",
      revision: 2,
      optionId: "sonnet",
      clickId,
      userId: "UOWNER",
      channelId: "D123",
      threadTs: ROOT_TS,
    });
  });

  it("a risky option records nothing on the click: it opens the form with that option marked and the confirmation box", async () => {
    for (const [option, actionId] of [
      ["apagar", "ravi_decision_option_1_2"],
      ["talvez", "ravi_decision_option_1_3"],
    ] as const) {
      const { deps, clicks, forms } = clickDeps();
      const { result, opened, published } = await click(
        optionEnvelope({ value: `dec_abc123:2:${option}`, actionId }),
        deps,
      );
      expect(result).toBe("form");
      expect(clicks).toEqual([]);
      expect(published).toEqual([]);
      const view = opened[0]!.view;
      expect(view.callback_id).toBe(SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID);
      expect(parseSlackDecisionAnswerForm(view.private_metadata)).toMatchObject({
        decisionId: "dec_abc123",
        revision: 2,
      });
      const radios = view.blocks.find((block: any) => block.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK);
      expect(radios.element.initial_option.value).toBe(`c:${option}`);
      // The marked option is exactly one of the radio's own options (Slack refuses any other).
      expect(radios.element.options).toContainEqual(radios.element.initial_option);
      expect(view.blocks.some((block: any) => block.block_id === SLACK_DECISION_ANSWER_CONFIRM_BLOCK)).toBe(true);
      // The form is recorded, so its submission (with the confirmation) can answer.
      expect(forms).toHaveLength(1);
    }
  });

  it("records nothing for anyone but the owner, another message, an older card, an unknown option or an answered decision", async () => {
    const cases: Array<[Record<string, unknown>, ReturnType<typeof clickDeps>]> = [
      [optionEnvelope({ user: "USTRANGER" }), clickDeps()],
      // A message an agent posted with the same buttons is not the thread's root card.
      [optionEnvelope({ ts: "1713000999.000100" }), clickDeps()],
      [optionEnvelope({ value: "dec_abc123:1:sonnet" }), clickDeps()],
      [optionEnvelope({ value: "dec_abc123:2:outra" }), clickDeps()],
      [optionEnvelope(), clickDeps({ decision: { ...DECISION, status: "answered" } as Decision })],
      [optionEnvelope(), clickDeps({ decision: { ...DECISION, ownerType: "agent" } as Decision })],
      [optionEnvelope(), clickDeps({ thread: { ...REAL_THREAD, instanceId: "other" } })],
      // Each remaining check on its own: everything else is the real card.
      // A decision of a task, even when a thread record happens to match.
      [
        optionEnvelope(),
        clickDeps({ decision: { ...DECISION, origin: { type: "task", id: "thread-req" } } as Decision }),
      ],
      // A root without the brief the Ravi posted.
      [optionEnvelope(), clickDeps({ thread: { ...REAL_THREAD, initialPrompt: null } })],
      // An agent identity carrying the owner's id is still not the owner contact.
      [optionEnvelope(), clickDeps({ resolve: () => ({ ownerType: "agent", ownerId: "contact-owner" }) as never })],
      // A decision without an owner is answered by no one, not even by the contact the resolver finds.
      [optionEnvelope(), clickDeps({ decision: { ...DECISION, ownerId: null } as unknown as Decision })],
      // The first button names another option than the one the card shows there.
      [optionEnvelope({ actionId: "ravi_decision_option_1_2" }), clickDeps()],
      // The card shows this decision at another revision than the click names.
      [optionEnvelope(), clickDeps({ open: [{ ...DECISION, revision: 3 } as Decision] })],
    ];
    for (const [envelope, { deps, clicks, forms }] of cases) {
      const { result, opened, published } = await click(envelope, deps);
      expect(result).toBe("unavailable");
      expect(opened[0]!.view.callback_id).toBeUndefined();
      expect(clicks).toEqual([]);
      expect(forms).toEqual([]);
      expect(published).toEqual([]);
    }
  });

  it("a person's question behind an agent's is reached at the position the card shows it", async () => {
    const agents = { ...DECISION, id: "dec_agent1", key: "deploy", ownerType: "agent", ownerId: "main" } as Decision;
    const { deps, clicks } = clickDeps({ open: [agents, DECISION] });
    const { result } = await click(optionEnvelope(), deps);
    expect(result).toBe("recorded");
    expect(clicks).toHaveLength(1);
  });

  it("a button posted as a reply inside the thread is not the card", () => {
    expect(
      slackDecisionOptionClickFromEnvelope(optionEnvelope({ ts: "1713000050.000100", threadTs: ROOT_TS }) as never),
    ).toBeNull();
    expect(
      slackDecisionOptionClickFromEnvelope(optionEnvelope({ actionId: "ravi_decision_option_9_1" }) as never),
    ).toBeNull();
  });
});

const RECORDED: DecisionCardClick = {
  clickId: `slack:click:D123:${ROOT_TS}:1713000100.123456:UOWNER`,
  ref: "card-click:4f1c0de0-0000-4000-8000-000000000001",
  revision: 2,
  optionId: "sonnet",
  senderId: "UOWNER",
  channel: "slack",
  accountId: "fixture-slack",
  instanceId: "fixture-slack",
  chatId: "D123",
  threadId: ROOT_TS,
};

function clickEvent(overrides: Record<string, unknown> = {}) {
  return {
    provider: "slack",
    source: "slack.socket_mode",
    interactionType: "decision_option_click",
    accountId: "fixture-slack",
    instanceId: "fixture-slack",
    userId: "UOWNER",
    channelId: "D123",
    threadTs: ROOT_TS,
    decisionId: "dec_abc123",
    revision: 2,
    optionId: "sonnet",
    clickId: RECORDED.clickId,
    ...overrides,
  };
}

function answerDeps(
  input: { click?: DecisionCardClick | null; outcome?: OwnerCardAnswerOutcome; current?: Decision } = {},
) {
  const calls: OwnerCardAnswerInput[] = [];
  const sent: Record<string, unknown>[] = [];
  return {
    calls,
    sent,
    deps: {
      answer: async (call: OwnerCardAnswerInput) => {
        calls.push(call);
        return input.outcome ?? { kind: "answered" as const, decision: DECISION };
      },
      requestReply: (async (_subject: string, payload: Record<string, unknown>) => {
        sent.push(payload);
        return {};
      }) as never,
      findClick: () => ("click" in input ? (input.click ?? null) : RECORDED),
      getDecision: () => input.current ?? DECISION,
    },
  };
}

describe("the daemon answers a recorded click", () => {
  it("hands the core the option, the card's revision, the verified sender and only the click's opaque reference; tells the person privately", async () => {
    const { calls, sent, deps } = answerDeps();
    const outcome = await handleSlackDecisionOptionAnswer(clickEvent(), deps);
    expect(outcome?.kind).toBe("answered");
    expect(calls).toEqual([
      {
        decisionId: "dec_abc123",
        revision: 2,
        answer: "",
        chosen: "sonnet",
        riskConfirmed: false,
        scope: "origin",
        actor: { channel: "slack", senderId: "UOWNER", accountId: "fixture-slack", instanceId: "fixture-slack" },
        interactionRef: RECORDED.ref,
      },
    ]);
    expect(JSON.stringify(calls)).not.toContain(RECORDED.clickId);
    expect(sent[0]).toMatchObject({
      to: "D123",
      threadId: ROOT_TS,
      privateTo: ["UOWNER"],
      text: "Resposta registrada.",
    });
  });

  it("answers nothing from a click event the runner did not record for this person, option, revision and card", async () => {
    for (const recorded of [
      null,
      { ...RECORDED, senderId: "USTRANGER" },
      { ...RECORDED, optionId: "apagar" },
      { ...RECORDED, revision: 1 },
      { ...RECORDED, chatId: "D999" },
      { ...RECORDED, threadId: "1713000999.000100" },
      { ...RECORDED, channel: "whatsapp" },
      { ...RECORDED, accountId: "other-account" },
      { ...RECORDED, instanceId: "other-instance" },
    ]) {
      const { calls, sent, deps } = answerDeps({ click: recorded });
      expect(await handleSlackDecisionOptionAnswer(clickEvent(), deps)).toEqual({
        kind: "refused",
        reason: "not_this_form",
      });
      expect(calls).toEqual([]);
      expect(String(sent[0]!.text)).toContain("não veio do cartão");
    }
  });

  it("says privately why the core refused (already answered, not the owner), in fixed text that repeats no label", async () => {
    for (const [reason, text] of [
      ["stale", "Esta pergunta mudou ou já foi respondida. A resposta não foi registrada."],
      ["not_owner", "Só a pessoa responsável por esta decisão pode respondê-la. A resposta não foi registrada."],
    ] as const) {
      const { sent, deps } = answerDeps({ outcome: { kind: "refused", reason } });
      await handleSlackDecisionOptionAnswer(clickEvent(), deps);
      expect(sent[0]!.text).toBe(text);
    }
  });

  it("the same click delivered again after it answered says and records nothing; a click on a changed card still says so", async () => {
    const answeredByThisClick = {
      ...DECISION,
      status: "answered",
      revision: 3,
      sourceMessageId: RECORDED.ref,
    } as unknown as Decision;
    const again = answerDeps({ current: answeredByThisClick });
    expect(await handleSlackDecisionOptionAnswer(clickEvent(), again.deps)).toBeNull();
    expect(again.calls).toEqual([]);
    expect(again.sent).toEqual([]);
    const answeredByAnother = { ...answeredByThisClick, sourceMessageId: "card-click:another" } as Decision;
    const other = answerDeps({ current: answeredByAnother, outcome: { kind: "refused", reason: "stale" } });
    await handleSlackDecisionOptionAnswer(clickEvent(), other.deps);
    expect(other.sent[0]!.text).toBe("Esta pergunta mudou ou já foi respondida. A resposta não foi registrada.");
  });

  it("reads only its own events", () => {
    expect(parseSlackDecisionOptionClick(clickEvent())).toMatchObject({ optionId: "sonnet", revision: 2 });
    for (const overrides of [
      { interactionType: "block_actions" },
      { provider: "whatsapp" },
      { revision: 0 },
      { optionId: "Sonnet" },
      { clickId: "" },
      { userId: "nope" },
    ])
      expect(parseSlackDecisionOptionClick(clickEvent(overrides))).toBeNull();
  });
});

describe("what the card shows before the click", () => {
  it("shows the whole question, and each option's full text when it says more than its label, as plain text", () => {
    const card = waitingCard();
    const question = card.blocks.find((block) => block.block_id === "ravi_decision_question_1") as Record<string, any>;
    expect(question.text).toEqual({ type: "plain_text", text: "Qual modelo para a revisão?", emoji: false });
    const details = card.blocks.find((block) => block.block_id === "ravi_decision_details_1") as Record<string, any>;
    expect(details.text.type).toBe("plain_text");
    expect(details.text.text).toBe(
      "Sonnet: Sonnet 5.5 para a thread\nApagar sessões: Apagar as sessões antigas\nTalvez: Talvez depois",
    );
  });
});

describe("every option's full text before the click", () => {
  it("six options with the same label and the longest full texts: every full text whole, in sections under the limit", () => {
    const options = Array.from({ length: 6 }, (_, at) => ({
      id: `o${at + 1}`,
      label: "L".repeat(70),
      fullText: `${"x".repeat(480)} sufixo decisivo ${at + 1}`.slice(0, 500),
      risk: "none" as const,
    }));
    const choice: DecisionChoice = { kind: "single", question: "Qual?", options, recommendation: null };
    const card = waitingCard(slackThreadCardDecisions([{ ...DECISION, choice } as Decision]));
    const details = card.blocks.filter((block) =>
      String(block.block_id).startsWith("ravi_decision_details_1"),
    ) as Array<Record<string, any>>;
    expect(details.length).toBeGreaterThan(1);
    for (const block of details) {
      expect(block.text.type).toBe("plain_text");
      expect(block.text.text.length).toBeLessThanOrEqual(2900);
    }
    const shown = details.map((block) => block.text.text).join("\n");
    for (const [at, option] of options.entries())
      expect(shown).toContain(`${at + 1}. ${option.label}: ${option.fullText}`);
    expect(new Set(card.blocks.map((block) => block.block_id)).size).toBe(card.blocks.length);
  });
});

describe("options the outbound guard changed", () => {
  const view = (option: Record<string, unknown>) => ({ risk: "none", needsConfirmation: false, ...option });
  const buttons = (blocks: readonly Record<string, unknown>[]) =>
    elements(blocks)
      .filter((element) => element.type === "button")
      .map((element) => ({ action: element.action_id, text: element.text.text }));

  it("a withheld option keeps the others at their own positions and numbers", () => {
    const card = buildSlackThreadCard("Decide\nBrief", {
      status: "waiting",
      decisions: [
        {
          id: "dec_abc123",
          revision: 2,
          question: "Qual?",
          options: [
            view({ id: "a", label: "Primeira", fullText: "Primeira" }),
            view({ id: "b", label: "Segunda", fullText: "Segunda [link removido]", contentWithheld: true }),
            view({ id: "c", label: "Igual", fullText: "Igual, a terceira" }),
            view({ id: "d", label: "Igual", fullText: "Igual, a quarta" }),
          ],
        },
      ] as never,
    });
    for (const blocks of [card.blocks, card.fallbackBlocks]) {
      expect(buttons(blocks)).toEqual([
        { action: "ravi_decision_option_1_1", text: "Primeira" },
        { action: "ravi_decision_option_1_3", text: "3. Igual" },
        { action: "ravi_decision_option_1_4", text: "4. Igual" },
        { action: "ravi_decision_answer", text: "Outra resposta…" },
      ]);
      const shown = JSON.stringify(blocks);
      expect(shown).toContain("3. Igual: Igual, a terceira");
      expect(shown).toContain("4. Igual: Igual, a quarta");
      expect(shown).toContain("Segunda: conteúdo omitido neste canal; responda em “Outra resposta…”");
    }
  });

  it("a decision whose question the guard changed has no option button, only the form, and says why", () => {
    const card = buildSlackThreadCard("Decide\nBrief", {
      status: "waiting",
      decisions: [
        {
          id: "dec_abc123",
          revision: 2,
          question: "Consultar o relatório [link removido]",
          questionWithheld: true,
          options: [
            view({ id: "sim", label: "Sim", fullText: "Sim" }),
            view({ id: "depois", label: "Depois", fullText: "Depois" }),
          ],
        },
      ] as never,
    });
    for (const blocks of [card.blocks, card.fallbackBlocks]) {
      expect(buttons(blocks)).toEqual([{ action: "ravi_decision_answer", text: "Outra resposta…" }]);
      expect(JSON.stringify(blocks)).toContain(
        "O texto da pergunta foi alterado pelo filtro de saída neste canal; responda em “Outra resposta…”",
      );
    }
  });
});

describe("a click that is not a new answer", () => {
  it("a click on a decision already answered records nothing and says it is not available", async () => {
    const answered = { ...DECISION, status: "answered", revision: 3 } as unknown as Decision;
    const { deps, clicks } = clickDeps({ decision: answered });
    const { result, published } = await click(optionEnvelope(), deps);
    expect(result).toBe("unavailable");
    expect(clicks).toEqual([]);
    expect(published).toEqual([]);
  });

  it("the same click delivered twice is recorded once and published with the same identity", async () => {
    const { deps, clicks } = clickDeps();
    const first = await click(optionEnvelope(), deps);
    const second = await click(optionEnvelope(), deps);
    expect(clicks).toHaveLength(1);
    expect(second.published[0]!.clickId).toBe(first.published[0]!.clickId);
  });

  it("a click the daemon could not be told about is not lost: the person is told to click again, and the same click redelivered is published", async () => {
    const { deps, clicks } = clickDeps();
    const opened: Array<{ view: Record<string, unknown> }> = [];
    const result = await handleSlackDecisionOptionClick({
      envelope: optionEnvelope() as never,
      client: {
        viewsOpen: async (input) => {
          opened.push(input as never);
          return { ok: true, view: { id: "V" } } as never;
        },
      },
      ack: () => {},
      publish: async () => {
        throw new Error("nats down");
      },
      ...SLACK,
      dependencies: deps,
    });
    expect(result).toBe("publish_failed");
    expect(clicks).toHaveLength(1);
    expect(JSON.stringify(opened[0]!.view)).toContain("clique de novo");
    // The same click delivered again (Slack retries it) publishes the click already recorded, without a second row.
    const again = await click(optionEnvelope(), deps);
    expect(again.result).toBe("recorded");
    expect(clicks).toHaveLength(1);
    expect(again.published).toHaveLength(1);
  });
});
