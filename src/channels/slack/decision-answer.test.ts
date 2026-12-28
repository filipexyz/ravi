import { describe, expect, it } from "bun:test";
import {
  buildSlackDecisionAnswerModal,
  handleSlackDecisionAnswerSubmission,
  openSlackDecisionAnswerForm,
  openSlackDecisionAnswerFormFromHome,
  parseSlackDecisionAnswerForm,
  parseSlackDecisionAnswerSubmission,
  slackDecisionAnswerFormErrors,
  slackDecisionAnswerOpenFromEnvelope,
  type SlackDecisionAnswerFormDependencies,
  SLACK_DECISION_ANSWER_SCOPE_ACTION,
  SLACK_DECISION_ANSWER_SCOPE_BLOCK,
  SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID,
  SLACK_DECISION_ANSWER_TEXT_ACTION,
  SLACK_DECISION_ANSWER_TEXT_BLOCK,
  SLACK_DECISION_ANSWER_CHOICE_ACTION,
  SLACK_DECISION_ANSWER_CHOICE_BLOCK,
  SLACK_DECISION_ANSWER_CONFIRM_ACTION,
  SLACK_DECISION_ANSWER_CONFIRM_BLOCK,
} from "./decision-answer.js";
import { buildSlackThreadCard, SLACK_DECISION_ANSWER_ACTION_ID } from "./thread-card.js";
import type { OwnerCardAnswerInput, OwnerCardAnswerOutcome } from "../../decisions/owner-card.js";
import type { DecisionCardForm } from "../../decisions/store.js";
import type { Decision } from "../../decisions/types.js";
import { parseDecisionChoice, type DecisionChoice } from "../../decisions/question.js";

const FORM = { decisionId: "dec_abc123", revision: 2, channelId: "C123", threadTs: "1713000000.000100" };
const SLACK = { accountId: "fixture-slack", instanceId: "fixture-slack" };

function buttons(blocks: readonly Record<string, unknown>[]) {
  return blocks.flatMap((block) =>
    Array.isArray(block.elements) ? (block.elements as Record<string, unknown>[]) : [],
  );
}

describe("Responder on the thread card", () => {
  it("is on a card waiting for a decision, carrying only the id and revision", () => {
    const card = buildSlackThreadCard("Decide\nBrief", {
      status: "waiting",
      note: "Sonnet ou Opus?",
      decisions: [{ id: "dec_abc123", revision: 2 }],
    });
    const responder = buttons(card.blocks).find((b) => b.action_id === SLACK_DECISION_ANSWER_ACTION_ID);
    expect(responder?.value).toBe("dec_abc123:2");
    expect(buttons(card.fallbackBlocks).some((b) => b.action_id === SLACK_DECISION_ANSWER_ACTION_ID)).toBe(true);
  });

  it("is not on a card that is not waiting, nor on one without a decision for a person", () => {
    const open = buildSlackThreadCard("Decide\nBrief", {
      status: "open",
      decisions: [{ id: "dec_x", revision: 1 }],
    });
    const waiting = buildSlackThreadCard("Decide\nBrief", { status: "waiting", note: "?" });
    for (const card of [open, waiting])
      expect(buttons(card.blocks).some((b) => b.action_id === SLACK_DECISION_ANSWER_ACTION_ID)).toBe(false);
  });
});

function responderEnvelope(
  input: { value?: string; user?: string; ts?: string; threadTs?: string; actionId?: string } = {},
): Record<string, unknown> {
  const ts = input.ts ?? "1713000000.000100";
  return {
    envelope_id: "env-1",
    type: "interactive",
    payload: {
      type: "block_actions",
      trigger_id: "trig-1",
      user: { id: input.user ?? "UOWNER" },
      channel: { id: "C123" },
      container: { type: "message", channel_id: "C123", message_ts: ts },
      message: { ts, ...(input.threadTs ? { thread_ts: input.threadTs } : {}) },
      actions: [{ action_id: input.actionId ?? SLACK_DECISION_ANSWER_ACTION_ID, value: input.value ?? "dec_abc123:2" }],
    },
  };
}

const DECISION = {
  id: "dec_abc123",
  revision: 2,
  status: "open",
  ownerType: "human",
  ownerId: "contact-owner",
  ask: "Revisão em Sonnet ou Opus? <@U999> <https://x.example|clique>",
  origin: { type: "thread", id: "thread-req", chatId: "chat-1", sessionKey: "sk" },
} as unknown as Decision;

function formDeps(
  overrides: Partial<{
    decision: Decision | null;
    thread: Record<string, unknown> | null;
    installationOwner: boolean;
  }> = {},
) {
  const recorded: DecisionCardForm[] = [];
  const deps: SlackDecisionAnswerFormDependencies = {
    hasLiveThread: () => true,
    getDecision: () => ("decision" in overrides ? overrides.decision! : DECISION),
    getThread: (() =>
      "thread" in overrides
        ? overrides.thread
        : {
            source: "action",
            requestId: "thread-req",
            accountId: "fixture-slack",
            threadCanonicalChatId: "chat-1",
            childSessionKey: "sk",
            initialPrompt: "Decide",
            platformChatId: "C123",
            providerThreadId: "1713000000.000100",
            instanceId: "fixture-slack",
          }) as never,
    resolveSender: (input) => (input.senderId === "UOWNER" ? { ownerType: "contact", ownerId: "contact-owner" } : null),
    recordForm: (_decision, form) => {
      recorded.push(form);
    },
    listOpenDecisions: () => [DECISION],
    isInstallationOwner: () => overrides.installationOwner ?? true,
  };
  return { deps, recorded };
}

async function open(envelope: Record<string, unknown>, deps: SlackDecisionAnswerFormDependencies) {
  const opened: Array<{ triggerId: string; view: Record<string, unknown> }> = [];
  const acked: string[] = [];
  await openSlackDecisionAnswerForm({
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
    ...SLACK,
    dependencies: deps,
  });
  return { opened, acked };
}

describe("opening the form", () => {
  it("opens the stored question for the owner on the real card and records the form", async () => {
    const { deps, recorded } = formDeps();
    const { opened, acked } = await open(responderEnvelope(), deps);
    expect(acked).toEqual(["env-1"]);
    const view = opened[0]!.view as {
      callback_id: string;
      private_metadata: string;
      blocks: Array<Record<string, unknown>>;
    };
    expect(view.callback_id).toBe(SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID);
    expect(parseSlackDecisionAnswerForm(view.private_metadata)).toEqual(FORM);
    // The stored question, as plain text: nothing in it renders as a mention or a link.
    expect(view.blocks[0]).toEqual({ type: "section", text: { type: "plain_text", text: DECISION.ask, emoji: false } });
    expect(recorded).toEqual([
      {
        formId: "V-opened",
        revision: 2,
        senderId: "UOWNER",
        channel: "slack",
        chatId: "C123",
        threadId: "1713000000.000100",
      },
    ]);
  });

  it("opens no form, and records nothing, for anyone but the owner, a copied button or an older card", async () => {
    const cases: Array<[Record<string, unknown>, ReturnType<typeof formDeps>]> = [
      [responderEnvelope({ user: "USTRANGER" }), formDeps()],
      // The same button pasted on another message of the channel.
      [responderEnvelope({ ts: "1713000999.000100" }), formDeps()],
      [responderEnvelope({ value: "dec_abc123:1" }), formDeps()],
      [responderEnvelope(), formDeps({ decision: { ...DECISION, status: "answered" } as Decision })],
      [responderEnvelope(), formDeps({ decision: { ...DECISION, ownerType: "agent" } as Decision })],
      [responderEnvelope(), formDeps({ decision: null })],
      [
        responderEnvelope(),
        formDeps({
          thread: {
            source: "action",
            requestId: "thread-req",
            accountId: "fixture-slack",
            threadCanonicalChatId: "chat-1",
            childSessionKey: "sk",
            initialPrompt: "Decide",
            platformChatId: "C123",
            providerThreadId: "1713000000.000100",
            instanceId: "other",
          },
        }),
      ],
    ];
    for (const [envelope, { deps, recorded }] of cases) {
      const { opened } = await open(envelope, deps);
      expect(opened).toHaveLength(1);
      expect(opened[0]!.view.callback_id).toBeUndefined();
      expect(opened[0]!.view.submit).toBeUndefined();
      expect(recorded).toEqual([]);
    }
  });

  it("opens nothing for a Responder posted as a reply inside the thread, only for the root card", () => {
    // A reply's thread_ts names the root; the clicked message is not the card.
    expect(
      slackDecisionAnswerOpenFromEnvelope(
        responderEnvelope({ ts: "1713000050.000100", threadTs: "1713000000.000100" }) as never,
      ),
    ).toBeNull();
    // The root card itself may carry its own ts as thread_ts once the thread has replies.
    expect(
      slackDecisionAnswerOpenFromEnvelope(responderEnvelope({ threadTs: "1713000000.000100" }) as never)?.form.threadTs,
    ).toBe("1713000000.000100");
  });

  it("offers the audience only to the installation owner", async () => {
    const scopeBlock = (view: Record<string, unknown>) =>
      (view.blocks as Array<Record<string, unknown>>).some((b) => b.block_id === SLACK_DECISION_ANSWER_SCOPE_BLOCK);
    const owner = await open(responderEnvelope(), formDeps({ installationOwner: true }).deps);
    expect(scopeBlock(owner.opened[0]!.view)).toBe(true);
    const other = formDeps({ installationOwner: false });
    const plain = await open(responderEnvelope(), other.deps);
    expect(plain.opened[0]!.view.callback_id).toBe(SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID);
    expect(scopeBlock(plain.opened[0]!.view)).toBe(false);
    expect(other.recorded).toHaveLength(1);
  });

  it("opens the form from any of the card's Responder buttons", async () => {
    const { deps, recorded } = formDeps();
    await open(responderEnvelope({ actionId: "ravi_decision_answer_2" }), deps);
    expect(recorded).toHaveLength(1);
    expect(
      slackDecisionAnswerOpenFromEnvelope(responderEnvelope({ actionId: "ravi_decision_answer_x" }) as never),
    ).toBeNull();
  });

  it("reads nothing from a button value that is not a decision", () => {
    for (const value of ["", "dec_abc123", "dec_abc123:0", "x:1", "dec_abc123:2:extra", "dec_a b:1"])
      expect(slackDecisionAnswerOpenFromEnvelope(responderEnvelope({ value }) as never)).toBeNull();
  });

  it("defaults the audience to this thread", () => {
    const modal = buildSlackDecisionAnswerModal(FORM, "?") as { blocks: Array<Record<string, unknown>> };
    const scope = modal.blocks.find((b) => b.block_id === SLACK_DECISION_ANSWER_SCOPE_BLOCK) as {
      element: { initial_option: { value: string } };
    };
    expect(scope.element.initial_option.value).toBe("origin");
  });
});

function homeEnvelope(input: { value?: string; user?: string; viewType?: string; actionId?: string } = {}) {
  return {
    envelope_id: "env-home",
    type: "interactive",
    payload: {
      type: "block_actions",
      trigger_id: "trig-home",
      user: { id: input.user ?? "UOWNER" },
      view: { type: input.viewType ?? "home", id: "VHOME" },
      actions: [{ action_id: input.actionId ?? "ravi_home_decision_0", value: input.value ?? "dec_abc123:2:sonnet" }],
    },
  };
}

const CHOICE_DECISION = {
  ...DECISION,
  choice: {
    kind: "choice",
    question: "Revisão em Sonnet ou Opus?",
    options: [
      { id: "sonnet", label: "Sonnet", fullText: "Sonnet", risk: "none" },
      { id: "opus", label: "Opus", fullText: "Opus", risk: "unknown" },
    ],
    recommendation: { text: "Sonnet", optionId: "sonnet" },
  },
} as unknown as Decision;

async function openFromHome(
  envelope: Record<string, unknown>,
  deps: SlackDecisionAnswerFormDependencies,
  instanceAliases?: readonly string[],
) {
  const opened: Array<{ triggerId: string; view: Record<string, unknown> }> = [];
  const acked: string[] = [];
  await openSlackDecisionAnswerFormFromHome({
    envelope: envelope as never,
    client: {
      viewsOpen: async (input) => {
        opened.push(input as never);
        return { ok: true, view: { id: "V-home" } } as never;
      },
    },
    ack: (id) => {
      acked.push(id);
    },
    ...SLACK,
    ...(instanceAliases ? { instanceAliases } : {}),
    dependencies: deps,
  });
  return { opened, acked };
}

describe("answering from the owner's Home", () => {
  for (const [field, value] of Object.entries({
    requestId: "other",
    accountId: "other",
    threadCanonicalChatId: "other",
    childSessionKey: "other",
    source: "unknown",
    platformChatId: "bad id",
    providerThreadId: "bad ts",
  })) {
    it("refuses an otherwise valid Home action with divergent " + field, async () => {
      const { deps } = formDeps({ decision: CHOICE_DECISION });
      const { deps: changed, recorded } = formDeps({
        decision: CHOICE_DECISION,
        thread: { ...deps.getThread("thread-req"), [field]: value },
      });
      const { opened } = await openFromHome(homeEnvelope(), changed);
      expect(opened[0]!.view.callback_id).toBeUndefined();
      expect(recorded).toHaveLength(0);
    });
  }
  it("opens the form when the thread was recorded under the instance's other name, and refuses any other instance", async () => {
    const thread = (instanceId: string) => ({
      source: "action",
      requestId: "thread-req",
      accountId: "fixture-slack",
      threadCanonicalChatId: "chat-1",
      childSessionKey: "sk",
      initialPrompt: "Decide",
      platformChatId: "C123",
      providerThreadId: "1713000000.000100",
      instanceId,
    });
    const aliases = ["fixture-slack", "0b4f6c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f"];
    const same = formDeps({ decision: CHOICE_DECISION, thread: thread(aliases[1]!) });
    const { opened } = await openFromHome(homeEnvelope(), same.deps, aliases);
    expect(opened[0]!.view.callback_id).toBe(SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID);
    expect(same.recorded).toHaveLength(1);
    // Without the alias list only the literal id counts; another instance is refused either way.
    for (const [instanceId, list] of [
      [aliases[1]!, undefined],
      ["other-instance", aliases],
    ] as const) {
      const other = formDeps({ decision: CHOICE_DECISION, thread: thread(instanceId) });
      const result = await openFromHome(homeEnvelope(), other.deps, list);
      expect(result.opened[0]!.view.callback_id).toBeUndefined();
      expect(other.recorded).toEqual([]);
    }
  });

  it("opens the same form as the thread card, pointed at that card, with the clicked option preselected", async () => {
    const { deps, recorded } = formDeps({ decision: CHOICE_DECISION });
    const { opened, acked } = await openFromHome(homeEnvelope(), deps);
    expect(acked).toEqual(["env-home"]);
    const view = opened[0]!.view as {
      callback_id: string;
      private_metadata: string;
      blocks: Record<string, unknown>[];
    };
    expect(opened[0]!.triggerId).toBe("trig-home");
    expect(view.callback_id).toBe(SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID);
    // The card's channel and root, from the decision's own thread: the same form the card opens.
    expect(parseSlackDecisionAnswerForm(view.private_metadata)).toEqual(FORM);
    const radio = view.blocks.find((block) => block.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK) as {
      element: { initial_option?: { value: string } };
    };
    expect(radio.element.initial_option?.value).toBe("n:sonnet");
    expect(recorded).toEqual([
      {
        formId: "V-home",
        visibleOptionIds: ["sonnet", "opus"],
        revision: 2,
        senderId: "UOWNER",
        channel: "slack",
        chatId: "C123",
        threadId: "1713000000.000100",
      },
    ]);
  });

  it("preselects nothing for an option the decision does not have, and nothing for Outra resposta", async () => {
    for (const value of ["dec_abc123:2:ghost", "dec_abc123:2"]) {
      const { deps, recorded } = formDeps({ decision: CHOICE_DECISION });
      const { opened } = await openFromHome(homeEnvelope({ value }), deps);
      const radio = (opened[0]!.view.blocks as Record<string, unknown>[]).find(
        (block) => block.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK,
      ) as { element: { initial_option?: unknown } };
      expect(radio.element.initial_option).toBeUndefined();
      expect(recorded).toHaveLength(1);
    }
  });

  it("opens no form, and records nothing, for anyone but the owner, an older revision or a decision without its card", async () => {
    const cases: Array<[Record<string, unknown>, ReturnType<typeof formDeps>]> = [
      [homeEnvelope({ user: "USTRANGER" }), formDeps({ decision: CHOICE_DECISION })],
      [homeEnvelope({ value: "dec_abc123:1:sonnet" }), formDeps({ decision: CHOICE_DECISION })],
      [homeEnvelope(), formDeps({ decision: { ...CHOICE_DECISION, status: "answered" } as Decision })],
      [homeEnvelope(), formDeps({ decision: { ...CHOICE_DECISION, ownerType: "agent" } as Decision })],
      [homeEnvelope(), formDeps({ decision: null })],
      [homeEnvelope(), formDeps({ decision: CHOICE_DECISION, thread: null })],
      // A thread a person started (no card), and a card of another instance.
      [
        homeEnvelope(),
        formDeps({
          decision: CHOICE_DECISION,
          thread: {
            source: "message",
            initialPrompt: "x",
            platformChatId: "C123",
            providerThreadId: "1713000000.000100",
            instanceId: "fixture-slack",
          },
        }),
      ],
      [
        homeEnvelope(),
        formDeps({
          decision: CHOICE_DECISION,
          thread: {
            source: "action",
            initialPrompt: "x",
            platformChatId: "C123",
            providerThreadId: "1713000000.000100",
            instanceId: "other",
          },
        }),
      ],
    ];
    for (const [envelope, { deps, recorded }] of cases) {
      const { opened } = await openFromHome(envelope, deps);
      expect(opened).toHaveLength(1);
      expect(opened[0]!.view.callback_id).toBeUndefined();
      expect(opened[0]!.view.submit).toBeUndefined();
      expect(recorded).toEqual([]);
    }
  });

  it("ignores the click when it is not on a Home view or the value is not a decision", async () => {
    for (const envelope of [
      homeEnvelope({ viewType: "modal" }),
      homeEnvelope({ value: "dec_abc123" }),
      homeEnvelope({ value: "dec_abc123:2:Opus Bad" }),
      homeEnvelope({ actionId: "ravi_home_refresh" }),
    ]) {
      const { deps, recorded } = formDeps({ decision: CHOICE_DECISION });
      const { opened } = await openFromHome(envelope, deps);
      expect(opened).toEqual([]);
      expect(recorded).toEqual([]);
    }
  });
});

function stateValues(answer: string, scope: string | null) {
  return {
    [SLACK_DECISION_ANSWER_TEXT_BLOCK]: { [SLACK_DECISION_ANSWER_TEXT_ACTION]: { value: answer } },
    [SLACK_DECISION_ANSWER_SCOPE_BLOCK]: {
      [SLACK_DECISION_ANSWER_SCOPE_ACTION]: scope === null ? {} : { selected_option: { value: scope } },
    },
  };
}

describe("the form before Slack closes it", () => {
  const envelope = (answer: string, scope: string | null) =>
    ({
      envelope_id: "env-3",
      payload: {
        type: "view_submission",
        view: { callback_id: SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID, state: { values: stateValues(answer, scope) } },
      },
    }) as never;

  it("keeps the draft of an empty answer, an org answer over the wide limit and an audience it never offers", () => {
    expect(slackDecisionAnswerFormErrors(envelope("  ", "origin"))).toHaveProperty(SLACK_DECISION_ANSWER_TEXT_BLOCK);
    expect(slackDecisionAnswerFormErrors(envelope("x".repeat(2001), "org"))).toHaveProperty(
      SLACK_DECISION_ANSWER_TEXT_BLOCK,
    );
    expect(slackDecisionAnswerFormErrors(envelope("sonnet", "agent:main"))).toHaveProperty(
      SLACK_DECISION_ANSWER_SCOPE_BLOCK,
    );
  });

  it("lets a long answer for the thread and a fitting org answer through", () => {
    expect(slackDecisionAnswerFormErrors(envelope("x".repeat(2500), "origin"))).toBeNull();
    expect(slackDecisionAnswerFormErrors(envelope("x".repeat(2000), "org"))).toBeNull();
    expect(slackDecisionAnswerFormErrors(envelope("sonnet", null))).toBeNull();
  });
});

function submission(
  input: { answer?: string; scope?: string | null; metadata?: string; callback?: string; type?: string } = {},
) {
  return {
    provider: "slack",
    source: "slack.socket_mode",
    interactionType: input.type ?? "view_submission",
    accountId: "fixture-slack",
    instanceId: "fixture-slack",
    userId: "UOWNER",
    viewId: "V1",
    envelopeId: "env-2",
    viewCallbackId: input.callback ?? SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID,
    viewPrivateMetadata:
      input.metadata ?? JSON.stringify({ d: FORM.decisionId, r: FORM.revision, c: FORM.channelId, t: FORM.threadTs }),
    stateValues: stateValues(input.answer ?? "sonnet", input.scope === undefined ? "origin" : input.scope),
  };
}

const OPENED: DecisionCardForm = {
  formId: "V1",
  revision: 2,
  senderId: "UOWNER",
  channel: "slack",
  chatId: "C123",
  threadId: "1713000000.000100",
};

function answerDeps(input: { form?: DecisionCardForm | null; outcome?: OwnerCardAnswerOutcome } = {}) {
  const calls: OwnerCardAnswerInput[] = [];
  const sent: Array<Record<string, unknown>> = [];
  return {
    calls,
    sent,
    deps: {
      answer: async (call: OwnerCardAnswerInput) => {
        calls.push(call);
        return (
          input.outcome ?? {
            kind: "answered" as const,
            decision: { id: FORM.decisionId, scope: { type: "origin", id: null } } as Decision,
          }
        );
      },
      requestReply: (async (_subject: string, payload: Record<string, unknown>) => {
        sent.push(payload);
        return {};
      }) as never,
      findForm: () => ("form" in input ? (input.form ?? null) : OPENED),
    },
  };
}

describe("the submitted form", () => {
  it("reads the answer, the audience and the verified sender", () => {
    expect(parseSlackDecisionAnswerSubmission(submission({ scope: "org" }))).toMatchObject({
      form: FORM,
      answer: "sonnet",
      scope: "org",
      userId: "UOWNER",
      viewId: "V1",
    });
    expect(parseSlackDecisionAnswerSubmission(submission({ scope: null }))?.scope).toBe("origin");
    for (const scope of ["agent:main", "ORG", "org-wide"])
      expect(parseSlackDecisionAnswerSubmission(submission({ scope }))?.scope).toBe("invalid");
  });

  it("ignores other forms, other interactions and metadata that is not a decision form", () => {
    expect(parseSlackDecisionAnswerSubmission(submission({ callback: "ravi_credential_intake_submit" }))).toBeNull();
    expect(parseSlackDecisionAnswerSubmission(submission({ type: "block_actions" }))).toBeNull();
    for (const metadata of ["", "{}", "not json", JSON.stringify({ d: "dec_abc123", r: 0, c: "C123", t: "1.1" })])
      expect(parseSlackDecisionAnswerSubmission(submission({ metadata }))).toBeNull();
  });

  it("answers nothing from a form the runner did not open from the card for this person", async () => {
    for (const form of [
      null,
      { ...OPENED, senderId: "USTRANGER" },
      { ...OPENED, revision: 1 },
      { ...OPENED, chatId: "C999" },
      { ...OPENED, threadId: "1713000999.000100" },
      { ...OPENED, channel: "whatsapp" },
    ]) {
      const { calls, sent, deps } = answerDeps({ form });
      const outcome = await handleSlackDecisionAnswerSubmission(submission(), deps);
      expect(outcome).toEqual({ kind: "refused", reason: "not_this_form" });
      expect(calls).toEqual([]);
      expect(String(sent[0]!.text)).toContain("não veio do cartão");
    }
  });

  it("refuses an audience the form never offers without asking the core", async () => {
    const { calls, deps } = answerDeps();
    expect(await handleSlackDecisionAnswerSubmission(submission({ scope: "agent:main" }), deps)).toEqual({
      kind: "refused",
      reason: "invalid_scope",
    });
    expect(calls).toEqual([]);
  });

  it("hands the core the verified sender and tells the person privately", async () => {
    const { calls, sent, deps } = answerDeps({
      outcome: { kind: "answered", decision: { id: FORM.decisionId, scope: { type: "org", id: null } } as Decision },
    });
    await handleSlackDecisionAnswerSubmission(submission({ scope: "org" }), deps);
    expect(calls[0]).toMatchObject({
      decisionId: FORM.decisionId,
      revision: FORM.revision,
      answer: "sonnet",
      scope: "org",
      actor: { channel: "slack", senderId: "UOWNER", accountId: "fixture-slack", instanceId: "fixture-slack" },
      interactionRef: "slack:view:V1",
    });
    expect(sent[0]).toMatchObject({ to: "C123", threadId: FORM.threadTs, privateTo: ["UOWNER"] });
    expect(String(sent[0]!.text)).toContain("toda a org");
  });

  it("says privately why the core did not record an answer", async () => {
    const { sent, deps } = answerDeps({ outcome: { kind: "refused", reason: "not_owner" } });
    await handleSlackDecisionAnswerSubmission(submission(), deps);
    expect(String(sent[0]!.text)).toContain("Só a pessoa responsável");
    expect(sent[0]!.privateTo).toEqual(["UOWNER"]);
  });
});

const CHOICE: DecisionChoice = {
  kind: "single",
  question: "Qual modelo?",
  options: [
    { id: "sonnet", label: "Sonnet", fullText: "Sonnet 5.5 para a thread", risk: "none" },
    { id: "apagar", label: "Apagar", fullText: "Apagar as sessões antigas", risk: "irreversible" },
    { id: "talvez", label: "Talvez", fullText: "Talvez depois", risk: "unknown" },
  ],
  recommendation: { text: "Sonnet", optionId: "sonnet" },
};

function choiceValues(input: { answer?: string; choice?: string | null; confirmed?: boolean }) {
  return {
    ...stateValues(input.answer ?? "", "origin"),
    [SLACK_DECISION_ANSWER_CHOICE_BLOCK]: {
      [SLACK_DECISION_ANSWER_CHOICE_ACTION]: input.choice ? { selected_option: { value: input.choice } } : {},
    },
    [SLACK_DECISION_ANSWER_CONFIRM_BLOCK]: {
      [SLACK_DECISION_ANSWER_CONFIRM_ACTION]: { selected_options: input.confirmed ? [{ value: "confirmed" }] : [] },
    },
  };
}

describe("the form of a question with options", () => {
  it("shows the options as radio buttons, the full text of each, the confirmation box and an optional other answer", () => {
    const modal = buildSlackDecisionAnswerModal(FORM, "Qual modelo?", { offerOrg: false, choice: CHOICE });
    const blocks = modal.blocks as Record<string, any>[];
    const radios = blocks.find((block) => block.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK)!;
    expect(radios.element.type).toBe("radio_buttons");
    expect(radios.element.initial_option).toBeUndefined();
    expect(radios.element.options.map((option: { value: string }) => option.value)).toEqual([
      "n:sonnet",
      "c:apagar",
      "c:talvez",
      "other",
    ]);
    const details = JSON.stringify(blocks);
    expect(details.split("Apagar as sessões antigas")).toHaveLength(2);
    expect(radios.element.options[1].description.text).toContain("Irreversível");
    expect(radios.element.options[2].description.text).toContain("Risco não informado");
    expect(details).toContain("Recomendação: Sonnet");
    expect(blocks.some((block) => block.block_id === SLACK_DECISION_ANSWER_CONFIRM_BLOCK)).toBe(true);
    const text = blocks.find((block) => block.block_id === SLACK_DECISION_ANSWER_TEXT_BLOCK)!;
    expect(text.optional).toBe(true);
    expect(text.label.text).toBe("Outra resposta");
  });

  it("shows a short effect once, with its risk and the exact preselected radio", () => {
    const choice: DecisionChoice = {
      ...CHOICE,
      options: [
        { id: "moon", label: "Lua 🌙", fullText: "Lua 🌙", risk: "unknown" },
        { id: "sun", label: "Sol ☀️", fullText: "Sol ☀️", risk: "none" },
      ],
      recommendation: null,
    };
    const blocks = buildSlackDecisionAnswerModal(FORM, "?", { offerOrg: false, choice, preselect: "moon" })
      .blocks as Record<string, any>[];
    expect(blocks.filter((b) => b.type === "section")).toHaveLength(1);
    const radio = blocks.find((b) => b.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK)!.element;
    expect(radio.initial_option).toEqual(radio.options[0]);
    expect(radio.options[0].text.text).toBe("1. Lua 🌙");
    expect(radio.options[0].description.text).toContain("Risco não informado");
    expect(
      blocks.find((b) => b.block_id === SLACK_DECISION_ANSWER_CONFIRM_BLOCK)!.element.initial_options,
    ).toBeUndefined();
  });

  it("never cuts an option: six options of 500 characters, the last irreversible, each whole in its own block", () => {
    const long = (n: number) => `${String(n).repeat(3)} ${"x".repeat(490)} fim${n}`.slice(0, 500);
    const big: DecisionChoice = {
      kind: "single",
      question: "Q".repeat(280),
      options: [1, 2, 3, 4, 5, 6].map((n) => ({
        id: `o${n}`,
        label: long(n).slice(0, 40),
        fullText: long(n),
        risk: n === 6 ? ("irreversible" as const) : ("none" as const),
      })),
      recommendation: { text: "R".repeat(280), optionId: null },
    };
    const blocks = buildSlackDecisionAnswerModal(FORM, "ignorado quando há escolha", { offerOrg: false, choice: big })
      .blocks as Record<string, any>[];
    const texts = blocks.filter((block) => block.type === "section").map((block) => String(block.text.text));
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(3000);
    // The heading is only the question: the options are not shown twice.
    expect(texts[0]).toBe("Q".repeat(280));
    for (const option of big.options) {
      expect(texts.filter((text) => text.includes(option.fullText))).toHaveLength(1);
    }
    const radio = blocks.find((b) => b.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK)!.element;
    expect(radio.options[5].description.text).toContain("Irreversível");
    expect(radio.options[5].text.text).toBe("6. " + big.options[5]!.label);
    expect(texts.some((text) => text.includes(`Recomendação: ${"R".repeat(280)}`))).toBe(true);
  });

  it("numbers the options, so equal labels are told apart, and marks the recommended one without preselecting it", () => {
    const twins: DecisionChoice = {
      kind: "single",
      question: "Qual?",
      options: [
        { id: "a", label: "Sim", fullText: "Sim, hoje", risk: "none" },
        { id: "b", label: "Sim", fullText: "Sim, amanhã", risk: "none" },
      ],
      recommendation: { text: "Amanhã é mais seguro", optionId: "b" },
    };
    const blocks = buildSlackDecisionAnswerModal(FORM, "?", { offerOrg: false, choice: twins }).blocks as Record<
      string,
      any
    >[];
    const texts = blocks.filter((block) => block.type === "section").map((block) => String(block.text.text));
    expect(texts).toEqual(["Qual?", "Recomendação: Amanhã é mais seguro"]);
    const radios = blocks.find((block) => block.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK)!;
    expect(radios.element.options.slice(0, 2).map((option: any) => option.text.text)).toEqual([
      "1. Sim, hoje",
      "2. Sim, amanhã",
    ]);
    expect(radios.element.options[1].description.text).toBe("Recomendada");
    expect(radios.element.initial_option).toBeUndefined();
  });

  it("long effects use numbered references and every radio text has at most 75 characters", () => {
    const choice = parseDecisionChoice(
      JSON.stringify({
        question: "Qual?",
        options: [1, 2, 3, 4, 5, 6].map((n) => ({
          id: `o${n}`,
          label: `${n}${"x".repeat(69)}`,
          fullText: `${n}${"x".repeat(69)} e o resto do efeito`,
          risk: "none",
        })),
      }),
    );
    const blocks = buildSlackDecisionAnswerModal(FORM, "?", { offerOrg: false, choice }).blocks as Record<
      string,
      any
    >[];
    const radios = blocks.find((block) => block.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK)!;
    const texts = radios.element.options.map((option: any) => String(option.text.text));
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(75);
    expect(texts[5]).toBe("6. " + choice.options[5]!.label);
    expect(JSON.stringify(blocks).split(choice.options[5]!.fullText)).toHaveLength(2);
  });

  it("without options the form is the one it always was", () => {
    const blocks = buildSlackDecisionAnswerModal(FORM, "?", { offerOrg: false }).blocks as Record<string, any>[];
    expect(blocks.some((block) => block.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK)).toBe(false);
    expect(blocks.find((block) => block.block_id === SLACK_DECISION_ANSWER_TEXT_BLOCK)!.optional).toBeUndefined();
  });

  it("only safe options skip the confirmation box", () => {
    const safe = { ...CHOICE, options: CHOICE.options.map((option) => ({ ...option, risk: "none" as const })) };
    const blocks = buildSlackDecisionAnswerModal(FORM, "?", { offerOrg: false, choice: safe }).blocks as Record<
      string,
      any
    >[];
    expect(blocks.some((block) => block.block_id === SLACK_DECISION_ANSWER_CONFIRM_BLOCK)).toBe(false);
  });

  const envelope = (values: Record<string, unknown>) =>
    ({
      envelope_id: "env-9",
      payload: {
        type: "view_submission",
        view: { callback_id: SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID, state: { values } },
      },
    }) as never;

  it("keeps the draft for an option and a text together, for neither, for an unconfirmed risk and for a value it never offered", () => {
    expect(
      slackDecisionAnswerFormErrors(envelope(choiceValues({ answer: "outra", choice: "n:sonnet" }))),
    ).toHaveProperty(SLACK_DECISION_ANSWER_TEXT_BLOCK);
    expect(slackDecisionAnswerFormErrors(envelope(choiceValues({})))).toHaveProperty(SLACK_DECISION_ANSWER_TEXT_BLOCK);
    expect(slackDecisionAnswerFormErrors(envelope(choiceValues({ choice: "c:apagar" })))).toHaveProperty(
      SLACK_DECISION_ANSWER_CONFIRM_BLOCK,
    );
    expect(slackDecisionAnswerFormErrors(envelope(choiceValues({ choice: "x:Apagar!" })))).toHaveProperty(
      SLACK_DECISION_ANSWER_CHOICE_BLOCK,
    );
  });

  it("lets a safe option, a confirmed risky option and another answer through", () => {
    expect(slackDecisionAnswerFormErrors(envelope(choiceValues({ choice: "n:sonnet" })))).toBeNull();
    expect(slackDecisionAnswerFormErrors(envelope(choiceValues({ choice: "c:apagar", confirmed: true })))).toBeNull();
    expect(slackDecisionAnswerFormErrors(envelope(choiceValues({ answer: "nenhuma" })))).toBeNull();
  });

  const chosenSubmission = (values: Record<string, unknown>) => ({ ...submission(), stateValues: values });

  it("reads the chosen option and the confirmation, and marks a value it never offered", () => {
    expect(
      parseSlackDecisionAnswerSubmission(chosenSubmission(choiceValues({ choice: "c:apagar", confirmed: true }))),
    ).toMatchObject({ chosen: "apagar", riskConfirmed: true, answer: "" });
    expect(parseSlackDecisionAnswerSubmission(chosenSubmission(choiceValues({ answer: "outra" })))).toMatchObject({
      chosen: null,
      riskConfirmed: false,
      answer: "outra",
    });
    expect(parseSlackDecisionAnswerSubmission(chosenSubmission(choiceValues({ choice: "apagar" })))).toMatchObject({
      chosen: null,
      choiceInvalid: true,
    });
    // "Another answer" is free text: no option.
    expect(
      parseSlackDecisionAnswerSubmission(chosenSubmission(choiceValues({ choice: "other", answer: "nenhuma" }))),
    ).toMatchObject({ chosen: null, choiceInvalid: false, answer: "nenhuma" });
  });

  it('an option whose id is "invalid" is still an option, from the JSON to the core', async () => {
    const choice = parseDecisionChoice(
      JSON.stringify({
        question: "Qual?",
        options: [
          { id: "invalid", label: "Inválido", risk: "none" },
          { id: "ok", label: "Ok", risk: "none" },
        ],
      }),
    );
    const blocks = buildSlackDecisionAnswerModal(FORM, "?", { offerOrg: false, choice }).blocks as Record<
      string,
      any
    >[];
    const value = blocks.find((block) => block.block_id === SLACK_DECISION_ANSWER_CHOICE_BLOCK)!.element.options[0]
      .value;
    expect(value).toBe("n:invalid");
    const { calls, deps } = answerDeps();
    await handleSlackDecisionAnswerSubmission(chosenSubmission(choiceValues({ choice: value })), deps);
    expect(calls[0]).toMatchObject({ chosen: "invalid" });
  });

  it('"another answer" goes back to free text after an option was picked; it needs the text', () => {
    const envelopeOf = (values: Record<string, unknown>) =>
      ({
        envelope_id: "env-10",
        payload: {
          type: "view_submission",
          view: { callback_id: SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID, state: { values } },
        },
      }) as never;
    expect(slackDecisionAnswerFormErrors(envelopeOf(choiceValues({ choice: "other", answer: "nenhuma" })))).toBeNull();
    expect(slackDecisionAnswerFormErrors(envelopeOf(choiceValues({ choice: "other" })))).toHaveProperty(
      SLACK_DECISION_ANSWER_TEXT_BLOCK,
    );
  });

  it("hands the core the option id, not the prefix the form used, and the core decides the risk", async () => {
    const { calls, deps } = answerDeps();
    // The prefix `n:` only spares the form's own check: the core still reads the option's stored risk.
    await handleSlackDecisionAnswerSubmission(chosenSubmission(choiceValues({ choice: "n:apagar" })), deps);
    expect(calls[0]).toMatchObject({ chosen: "apagar", riskConfirmed: false, answer: "" });
  });

  it("refuses a value it never offered without asking the core, and says why privately", async () => {
    const { calls, sent, deps } = answerDeps();
    expect(
      await handleSlackDecisionAnswerSubmission(chosenSubmission(choiceValues({ choice: "apagar" })), deps),
    ).toEqual({ kind: "refused", reason: "invalid_choice" });
    expect(calls).toEqual([]);
    expect(sent[0]!.privateTo).toEqual(["UOWNER"]);
  });

  it("tells the person privately when the core asks for the confirmation", async () => {
    const { sent, deps } = answerDeps({ outcome: { kind: "refused", reason: "risk_not_confirmed" } });
    await handleSlackDecisionAnswerSubmission(chosenSubmission(choiceValues({ choice: "n:apagar" })), deps);
    expect(String(sent[0]!.text).length).toBeGreaterThan(10);
    expect(sent[0]!.privateTo).toEqual(["UOWNER"]);
  });
});
