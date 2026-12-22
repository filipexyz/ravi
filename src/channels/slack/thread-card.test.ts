import { describe, expect, it } from "bun:test";
import { buildReviewerBrief, REVIEWER_ROLE_ANCHOR } from "../../handoffs/review-dispatch.js";
import type { DecisionOwnerType } from "../../decisions/types.js";
import { validateSlackBlockKitMessage } from "./block-kit.js";
import { cloudRunCardBrief, cloudRunCardState } from "../../cloud-agents/chat-copy.js";
import type { SessionQueueState } from "../../runtime/session-queue-state.js";
import { threadCardActivity } from "../../threads/card-activity.js";
import {
  buildSlackThreadCard,
  parseSlackDecisionAnswerValue,
  SLACK_DECISION_ANSWER_ACTION_ID,
  slackThreadCardDecisions,
  splitSlackThreadBrief,
} from "./thread-card.js";

const LONG_BRIEF = [
  "Estudo do Ravi Knowledge para o Luis.",
  "O Luis pediu: estuda como funciona o **ravi knowledge**. Estude a skill ravi-system-knowledge, a ajuda do CLI e a implementação disponível. Explique em português o fluxo de indexação, busca, fontes e confiança, memória de contatos, propostas e aprovações. Use somente leitura, sem alterar configuração. Faça o estudo nesta thread e avise a sessão principal com close-thread --return.",
].join("\n");

type CardText = { type: string; text: string; verbatim?: boolean };

function cardOf(blocks: readonly Record<string, unknown>[]): Record<string, CardText | string> {
  expect(blocks).toHaveLength(1);
  return blocks[0] as Record<string, CardText | string>;
}

function cardTexts(blocks: readonly Record<string, unknown>[]): Record<string, string> {
  const card = cardOf(blocks);
  const texts: Record<string, string> = {};
  for (const field of ["title", "subtitle", "body", "subtext"]) {
    const value = card[field] as CardText | undefined;
    if (value) texts[field] = value.text;
  }
  return texts;
}

function fallbackTexts(blocks: readonly Record<string, unknown>[]): string[] {
  return blocks.map((block) => {
    const text = block.text as { text?: string } | undefined;
    if (text?.text) return text.text;
    const elements = block.elements as { text?: string }[] | undefined;
    return elements?.map((element) => element.text ?? "").join("") ?? "";
  });
}

describe("Slack thread card", () => {
  it("prioritizes a pending question with accessible fallback and removes the cue after answer", () => {
    const waiting = buildSlackThreadCard("Publish report\nReview and publish.", {
      status: "waiting",
      note: "Which window?",
    });
    validateSlackBlockKitMessage(waiting);
    validateSlackBlockKitMessage({ text: waiting.text, blocks: waiting.fallbackBlocks });
    expect(cardTexts(waiting.blocks).subtitle).toBe("*Decisão pendente:* Which window?");
    expect(cardTexts(waiting.blocks).subtext).toContain("Aguardando decisão");
    expect(waiting.text).toContain("Which window?");
    expect(fallbackTexts(waiting.fallbackBlocks).join(" ")).toContain("Which window?");
    const answered = buildSlackThreadCard("Publish report\nReview and publish.", {
      status: "open",
      note: "Resposta registrada; entrega pendente.",
    });
    expect(cardTexts(answered.blocks).subtext).not.toContain("Aguardando decisão");
  });

  it("bounds and escapes the waiting notification so question text cannot ping Slack members", () => {
    const card = buildSlackThreadCard("Review report", {
      status: "waiting",
      note: "<!channel> <!here> <@U123> & " + "long question ".repeat(100),
    });
    expect(card.text).not.toContain("<!channel>");
    expect(card.text).not.toContain("<!here>");
    expect(card.text).not.toContain("<@U123>");
    expect(card.text).toContain("&lt;!channel&gt;");
    expect(card.text.length).toBeLessThanOrEqual("Review report — Aguardando decisão: ".length + 150);
    expect(buildSlackThreadCard("Review report", { status: "open", note: "<!channel>" }).text).toBe("Review report");
  });

  it("is one card block: title, a short summary and the open status", () => {
    const card = buildSlackThreadCard(LONG_BRIEF, { status: "open" });
    validateSlackBlockKitMessage(card);

    expect(card.text).toBe("Estudo do Ravi Knowledge para o Luis.");
    expect(cardOf(card.blocks)).toMatchObject({
      type: "card",
      title: { type: "mrkdwn", text: "Estudo do Ravi Knowledge para o Luis.", verbatim: false },
    });
    const texts = cardTexts(card.blocks);
    expect(texts.subtitle).toBeUndefined();
    expect(texts.body?.length).toBeLessThanOrEqual(200);
    expect(texts.body).toStartWith("O Luis pediu: estuda como funciona o *ravi knowledge*.");
    expect(texts.body).not.toContain("close-thread");
    expect(texts.subtext).toBe(":white_circle: *Aberta*  ·  instruções completas na thread");
    expect(card.fullBrief).toContain("close-thread --return");
    expect(card.fullBrief).toStartWith("**Instruções completas**\n\nEstudo do Ravi Knowledge para o Luis.");
  });

  it("keeps the same content as classic blocks for a Slack that rejects card", () => {
    const card = buildSlackThreadCard(LONG_BRIEF, { status: "closed", note: "Feito", requestedBy: "Ana" });
    validateSlackBlockKitMessage({ text: card.text, blocks: card.fallbackBlocks });
    const texts = cardTexts(card.blocks);

    expect(card.fallbackBlocks.map((block) => block.type)).toEqual(["header", "section", "section", "context"]);
    expect(fallbackTexts(card.fallbackBlocks)).toEqual([texts.title, texts.subtitle, texts.body, texts.subtext]);
  });

  it("keeps a short brief whole in the card, with nothing posted in the thread", () => {
    const card = buildSlackThreadCard("## Revisar a **PR 690**\nSó o prompt.", { status: "open" });

    expect(cardTexts(card.blocks)).toEqual({
      title: "Revisar a PR 690",
      body: "Só o prompt.",
      subtext: ":white_circle: *Aberta*",
    });
    expect(card.fullBrief).toBeUndefined();
  });

  it("shows the result as subtitle and the time in the status line when the thread closes", () => {
    const card = buildSlackThreadCard(LONG_BRIEF, {
      status: "closed",
      note: "Knowledge indexa fontes do **Console** e locais.",
      updatedAt: 1_713_000_000_000,
    });
    validateSlackBlockKitMessage(card);

    const texts = cardTexts(card.blocks);
    expect(texts.subtitle).toBe("*Resultado:* Knowledge indexa fontes do *Console* e locais.");
    expect(texts.subtext).toBe(
      ":white_check_mark: *Concluída*  ·  <!date^1713000000^{date_short_pretty} {time}|2024-04-13 09:20 UTC>  ·  instruções completas na thread",
    );
    // A card edit never re-posts the brief; only thread.create does.
    expect(card.fullBrief).toBeDefined();
  });

  it("names who asked, escaped, in the status line", () => {
    const card = buildSlackThreadCard("Investigar & <ver>", { status: "open", requestedBy: "Ana <ops> & Co" });

    expect(cardTexts(card.blocks)).toEqual({
      title: "Investigar &amp; &lt;ver&gt;",
      subtext: ":white_circle: *Aberta*  ·  pedido por Ana &lt;ops&gt; &amp; Co",
    });
  });

  it("labels progress on an open or reopened thread", () => {
    const open = buildSlackThreadCard("Investigar", { status: "open", note: "Metade feita" });
    const reopened = buildSlackThreadCard("Investigar", { status: "reopened" });

    expect(cardTexts(open.blocks)).toEqual({
      title: "Investigar",
      subtitle: "*Progresso:* Metade feita",
      subtext: ":white_circle: *Aberta*",
    });
    expect(cardTexts(reopened.blocks)).toEqual({
      title: "Investigar",
      subtext: ":arrows_counterclockwise: *Reaberta*",
    });
  });

  it("keeps every card field within Slack's limits", () => {
    const link = "[detalhe](https://example.com/um/caminho/bem/comprido/para/crescer/na/conversao)";
    const card = buildSlackThreadCard(`${"Título ".repeat(30)}\n${`${link} `.repeat(20)}`, {
      status: "closed",
      note: `${link} `.repeat(20),
      requestedBy: "Nome ".repeat(30),
      updatedAt: 1_713_000_000_000,
    });
    const texts = cardTexts(card.blocks);

    expect(texts.title?.length).toBeLessThanOrEqual(150);
    const ampersands = cardTexts(buildSlackThreadCard("&".repeat(140), { status: "open" }).blocks).title ?? "";
    expect(ampersands.length).toBeLessThanOrEqual(150);
    expect(ampersands).toMatch(/^(&amp;)+…$/);
    expect(texts.subtitle?.length).toBeLessThanOrEqual(150);
    expect(texts.body?.length).toBeLessThanOrEqual(200);
    expect(texts.subtext?.length).toBeLessThanOrEqual(200);
    expect(texts.subtext).toStartWith(":white_check_mark: *Concluída*");
  });

  it("titles a one-paragraph brief with its first sentence", () => {
    const sentence = "Estudar o Knowledge.";
    const brief = `${sentence} ${"Detalhe longo do pedido. ".repeat(10)}`;

    expect(splitSlackThreadBrief(brief)).toEqual({ title: sentence, body: brief.slice(sentence.length).trim() });
  });

  it("cuts a header-sized title when the first sentence is too long", () => {
    const line = "palavra ".repeat(40).trim();
    const split = splitSlackThreadBrief(line);

    expect(split.title.length).toBe(150);
    expect(split.title).toEndWith("…");
    expect(split.body).toBe(line);
  });

  it("renders shell-typed \\n in the brief and note as line breaks", () => {
    const brief = `Publicar Ravi Console Fleet no GitHub\\n\\n${"Luís autorizou criar o repositório privado. ".repeat(8)}`;
    const card = buildSlackThreadCard(brief, { status: "open", note: "Repo criado\\nfaltando o push" });
    const texts = cardTexts(card.blocks);

    expect(card.text).toBe("Publicar Ravi Console Fleet no GitHub");
    expect(texts.body).toStartWith("Luís autorizou");
    expect(texts.subtitle).toBe("*Progresso:* Repo criado\nfaltando o push");
    expect(card.fullBrief).toStartWith("**Instruções completas**\n\nPublicar Ravi Console Fleet no GitHub\n\nLuís");
    expect(JSON.stringify(card)).not.toContain("\\\\n");
  });

  describe("Fechar and Parar are not on the card", () => {
    const BRIEF = "Estudar o Knowledge.\nLer a skill e explicar o fluxo.";

    /** Every button on a card, wherever it sits. */
    function buttonIds(blocks: readonly Record<string, unknown>[]): string[] {
      return blocks.flatMap((block) =>
        Array.isArray(block.elements)
          ? (block.elements as Array<{ action_id?: string }>).flatMap((element) =>
              element.action_id ? [element.action_id] : [],
            )
          : [],
      );
    }

    it("has no controls block and no Fechar or Parar button in any state: closing and stopping are `/ravi close` and `/ravi stop`", () => {
      for (const status of ["open", "reopened", "waiting", "closed"] as const) {
        const card = buildSlackThreadCard(BRIEF, { status, note: "x" });

        validateSlackBlockKitMessage(card);
        validateSlackBlockKitMessage({ text: card.text, blocks: card.fallbackBlocks });
        expect(card.blocks.map((block) => block.type)).toEqual(["card"]);
        expect(card.blocks.some((block) => block.block_id === "ravi_thread_controls")).toBe(false);
        expect(buttonIds(card.blocks)).toEqual([]);
        expect(buttonIds(card.fallbackBlocks)).toEqual([]);
        expect(JSON.stringify(card)).not.toContain("ravi_thread_close");
        expect(JSON.stringify(card)).not.toContain("ravi_thread_stop");
        expect(JSON.stringify(card)).not.toContain('"Fechar"');
        expect(JSON.stringify(card)).not.toContain('"Parar"');
      }
    });

    it("keeps Responder, the one control left, only on a card that waits for a decision a person owns", () => {
      const waiting = buildSlackThreadCard(BRIEF, {
        status: "waiting",
        note: "?",
        decisions: [{ id: "dec_abc123", revision: 1 }],
      });
      expect(buttonIds(waiting.blocks)).toEqual([SLACK_DECISION_ANSWER_ACTION_ID]);
      expect(buttonIds(buildSlackThreadCard(BRIEF, { status: "open" }).blocks)).toEqual([]);
    });
  });
});

describe("Responder on a card waiting for a decision", () => {
  const actionIds = (blocks: readonly Record<string, unknown>[]) =>
    blocks.flatMap((block) =>
      Array.isArray(block.elements) ? (block.elements as Array<{ action_id?: string; value?: string }>) : [],
    );

  it("offers Responder with only the decision id and revision", () => {
    const card = buildSlackThreadCard("Decide\nBrief", {
      status: "waiting",
      note: "Sonnet ou Opus?",
      decisions: [{ id: "dec_abc123", revision: 3 }],
    });
    const responder = actionIds(card.blocks).find((b) => b.action_id === SLACK_DECISION_ANSWER_ACTION_ID);
    expect(responder?.value).toBe("dec_abc123:3");
    expect(parseSlackDecisionAnswerValue(responder?.value)).toEqual({ id: "dec_abc123", revision: 3 });
  });

  it("offers nothing when the card is not waiting or has no decision for a person", () => {
    for (const card of [
      buildSlackThreadCard("Decide\nBrief", {
        status: "open",
        decisions: [{ id: "dec_x", revision: 1 }],
      }),
      buildSlackThreadCard("Decide\nBrief", {
        status: "closed",
        decisions: [{ id: "dec_x", revision: 1 }],
      }),
      buildSlackThreadCard("Decide\nBrief", { status: "waiting", note: "?" }),
    ])
      expect(actionIds(card.blocks).some((b) => b.action_id === SLACK_DECISION_ANSWER_ACTION_ID)).toBe(false);
  });

  it("parses only a decision id and a positive revision", () => {
    for (const value of ["", "dec_x", "dec_x:0", "dec_x:-1", "x:1", "dec_x:1:2", "dec_ x:1", 5, null])
      expect(parseSlackDecisionAnswerValue(value)).toBeNull();
  });
});

describe("Responder for each decision a person owns", () => {
  it("offers one button per decision, each with its own action id, value and key", () => {
    const card = buildSlackThreadCard("Decide\nBrief", {
      status: "waiting",
      note: "?",
      decisions: [
        { id: "dec_one", revision: 1, key: "modelo" },
        { id: "dec_two", revision: 4, key: "prazo" },
      ],
    });
    const block = card.blocks.find((b) => b.block_id === "ravi_decision_actions") as {
      elements: Array<{ action_id: string; value: string; text: { text: string } }>;
    };
    expect(block.elements.map((e) => e.action_id)).toEqual(["ravi_decision_answer", "ravi_decision_answer_2"]);
    expect(block.elements.map((e) => e.value)).toEqual(["dec_one:1", "dec_two:4"]);
    expect(block.elements.map((e) => e.text.text)).toEqual(["Responder: modelo", "Responder: prazo"]);
  });

  it("caps the buttons at five", () => {
    const card = buildSlackThreadCard("Decide\nBrief", {
      status: "waiting",
      decisions: Array.from({ length: 7 }, (_, i) => ({ id: `dec_${i}`, revision: 1, key: `k${i}` })),
    });
    const block = card.blocks.find((b) => b.block_id === "ravi_decision_actions") as { elements: unknown[] };
    expect(block.elements).toHaveLength(5);
  });
});

describe("which pending decisions the card offers", () => {
  const pending = (ownerType: DecisionOwnerType, key: string, id = `dec_${key}`) => ({
    id,
    revision: 1,
    key,
    ownerType,
  });

  it("offers a person's question behind an agent's, named so it is never an unnamed button", () => {
    expect(slackThreadCardDecisions([pending("agent", "deploy"), pending("human", "modelo")])).toEqual([
      { id: "dec_modelo", revision: 1, key: "modelo" },
    ]);
  });

  it("leaves a lone person's question unnamed and offers nothing for agents or unassigned owners", () => {
    expect(slackThreadCardDecisions([pending("human", "modelo")])).toEqual([{ id: "dec_modelo", revision: 1 }]);
    expect(slackThreadCardDecisions([pending("agent", "a"), pending("unassigned", "b")])).toEqual([]);
  });

  it("names the button of a lone person's question behind an agent's", () => {
    const card = buildSlackThreadCard("Decide\nBrief", {
      status: "waiting",
      decisions: slackThreadCardDecisions([pending("agent", "deploy"), pending("human", "modelo")]),
    });
    const block = card.blocks.find((b) => b.block_id === "ravi_decision_actions") as {
      elements: Array<{ text: { text: string } }>;
    };
    expect(block.elements.map((e) => e.text.text)).toEqual(["Responder: modelo"]);
  });
});

describe("splitSlackThreadBrief with a reviewer brief", () => {
  it("keeps repo, PR and SHA as the title and the role anchor first in the body", () => {
    const sha = "3e259317f500f5d04a3e649ea97e9ee38f90c987";
    const brief = buildReviewerBrief({
      target: { repo: "filipexyz/ravi", pr: 1209, sha },
      gate: { name: "Quality Gate", checkRunId: 1, conclusion: "success", completedAt: "2026-12-02T16:03:38Z" },
      authorSessionName: "main-t-1",
      authorModel: "opus",
      note: null,
    });
    const { title, body } = splitSlackThreadBrief(brief);
    // The title is how cards, thread lists and stall notices tell one review from another.
    expect(title).toBe("Revisão independente: filipexyz/ravi #1209 @ 3e25931");
    expect(body?.startsWith(REVIEWER_ROLE_ANCHOR)).toBe(true);
  });
});

describe("thread activity", () => {
  it("exposes the same status in accessible text and both renderings", () => {
    for (const [activity, label] of [
      [{ kind: "starting" }, "Aguardando início"],
      [{ kind: "unknown" }, "Estado indisponível"],
      [{ kind: "queued", position: 4 }, "Na fila · 4º"],
      [{ kind: "queued" }, "Na fila"],
      [{ kind: "running", behind: 2 }, "Em andamento · 2 mensagens pendentes"],
      [{ kind: "credential" }, "Aguardando credencial"],
      [{ kind: "failed" }, "Falha na execução"],
      [{ kind: "idle" }, "Turno concluído"],
    ] as const) {
      const card = buildSlackThreadCard(LONG_BRIEF, {
        status: "open",
        activity,
        runtime: "worker",
        note: "Etapa confirmada",
      });
      validateSlackBlockKitMessage(card);
      validateSlackBlockKitMessage({ text: card.text, blocks: card.fallbackBlocks });
      const fields = cardTexts(card.blocks);
      expect(fields.subtitle).toContain(label);
      expect(card.text).toContain(label);
      expect(fields.body).toContain("Etapa confirmada");
      expect(fields.subtext).not.toContain("Etapa confirmada");
      expect(fallbackTexts(card.fallbackBlocks)).toContain(fields.subtitle!);
      if (activity.kind !== "running") expect(card.text).not.toContain("Em andamento");
    }
  });
});

describe("thread card activity (core projection)", () => {
  const queue = (overrides: Partial<SessionQueueState> = {}, requests: Partial<SessionQueueState["requests"]> = {}) =>
    ({
      sessionName: "child",
      state: "idle",
      reason: null,
      since: null,
      activity: "idle",
      activityDetail: null,
      toolName: null,
      activitySince: null,
      activityUnknownReason: null,
      waiting: null,
      ...overrides,
      requests: { saved: null, pendingStart: null, noCredential: null, behindOwnTurn: null, ...requests },
    }) as SessionQueueState;
  const saved = (overrides: Record<string, unknown> = {}) => ({
    count: 1,
    eligible: 1,
    claimed: 0,
    closing: 0,
    lane: "background" as const,
    oldestSince: 1,
    eligibleSince: 1,
    position: 3,
    ahead: 2,
    ...overrides,
  });
  const base = { completeOrder: true, initial: true, turn: null, attention: false };
  const running = { startedAt: 10, completedAt: null, status: "running", requested: true };

  it.each([
    ["ranked initial request", base, queue({}, { saved: saved() }), { kind: "queued", position: 3 }],
    [
      "after a reopen a retained item has no place",
      { ...base, initial: false },
      queue({}, { saved: saved() }),
      { kind: "queued" },
    ],
    ["incomplete order", { ...base, completeOrder: false }, queue({}, { saved: saved() }), { kind: "queued" }],
    ["two retained requests", base, queue({}, { saved: saved({ count: 2 }) }), { kind: "queued" }],
    ["unknown lane", base, queue({}, { saved: saved({ lane: null }) }), { kind: "queued" }],
    [
      "in-memory pending start",
      base,
      queue({}, { pendingStart: { lane: "background", since: 1 } }),
      { kind: "queued" },
    ],
    [
      "credential hold",
      base,
      queue({}, { noCredential: { since: 1, provider: null, model: null } }),
      { kind: "credential" },
    ],
    ["reserved slot, no turn", base, queue({ activity: "running", activityDetail: "starting" }), { kind: "starting" }],
    [
      "turn without its adapter.request",
      { ...base, turn: { ...running, requested: false } },
      queue({ activity: "running", activityDetail: "turn" }),
      { kind: "starting" },
    ],
    [
      "verified pickup with held messages",
      { ...base, turn: running },
      queue({ activity: "running", activityDetail: "tool" }, { behindOwnTurn: { count: 2, since: 1 } }),
      { kind: "running", behind: 2 },
    ],
    [
      "running turn that needs attention",
      { ...base, turn: running, attention: true },
      queue({ activity: "running", activityDetail: "turn" }),
      { kind: "attention" },
    ],
    [
      "finished turn",
      { ...base, turn: { ...running, completedAt: 20, status: "complete" } },
      queue(),
      { kind: "idle" },
    ],
    ["failed turn", { ...base, turn: { ...running, completedAt: 20, status: "failed" } }, queue(), { kind: "failed" }],
    [
      "interrupted turn",
      { ...base, turn: { ...running, completedAt: 20, status: "interrupted" } },
      queue(),
      { kind: "interrupted" },
    ],
    ["no live data", base, queue({ activity: "unknown" }), { kind: "unknown" }],
    // Review B9 (2026-12-14): a supplement saved before the bootstrap turn finished is still owed.
    [
      "retained supplement saved before the last turn finished",
      { ...base, turn: { ...running, completedAt: 20, status: "complete" } },
      queue({}, { saved: saved({ eligibleSince: 5, oldestSince: 5 }) }),
      { kind: "queued" },
    ],
    // Review B10: without live data the previous turn's ending is never shown in place of the real state.
    [
      "no live data after a finished turn",
      { ...base, turn: { ...running, completedAt: 20, status: "complete" } },
      queue({ activity: "unknown" }),
      { kind: "unknown" },
    ],
    [
      "no live data after a failed turn",
      { ...base, turn: { ...running, completedAt: 20, status: "failed" } },
      queue({ activity: "unknown" }),
      { kind: "unknown" },
    ],
    // Review B11: an open turn without live data stays unknown even with an eligible supplement.
    [
      "open turn without live data and an eligible supplement",
      { ...base, turn: running },
      queue({ activity: "unknown" }, { saved: saved({ eligibleSince: 5 }) }),
      { kind: "unknown" },
    ],
    // Review B12: without live data the local retained list alone never shows "Na fila" (it would hide a hold).
    [
      "no live data with an eligible retained item and no turn",
      base,
      queue({ activity: "unknown" }, { saved: saved({ count: 2 }) }),
      { kind: "unknown" },
    ],
    [
      "no live data with an eligible retained item after a finished turn",
      { ...base, turn: { ...running, completedAt: 20, status: "complete" } },
      queue({ activity: "unknown" }, { saved: saved({ eligibleSince: 5 }) }),
      { kind: "unknown" },
    ],
    [
      "credential hold after a finished turn",
      { ...base, turn: { ...running, completedAt: 20, status: "complete" } },
      queue({}, { noCredential: { since: 30, provider: null, model: null } }),
      { kind: "credential" },
    ],
  ] as const)("%s", (_name, observation, state, expected) => {
    expect(threadCardActivity({ ...observation, queue: state } as Parameters<typeof threadCardActivity>[0])).toEqual(
      expected as unknown as ReturnType<typeof threadCardActivity>,
    );
  });

  /**
   * Round 13 B1: losing and getting back the live read, with nothing else changing, never yields a concrete phase.
   * Every combination of turn health (attention or normal), retained item (eligible or absent) and turn (none,
   * open, finished, failed) projects its live phase on a live read and "unknown" without one, whatever the health.
   */
  describe("live read lost or present, across health, retained item and turn (round 13 B1)", () => {
    const turns = {
      none: null,
      open: running,
      finished: { ...running, completedAt: 20, status: "complete" },
      failed: { ...running, completedAt: 20, status: "failed" },
    } as const;
    const live = (turn: keyof typeof turns) =>
      turn === "open" ? { activity: "running", activityDetail: "turn" } : { activity: "idle" };
    // The live phase, by the documented precedence: a running turn, then the queue, then the turn's ending/health.
    const expectedLive = (turn: keyof typeof turns, attention: boolean, eligible: boolean): string => {
      if (turn === "open") return attention ? "attention" : "running";
      if (eligible) return "queued";
      if (turn === "failed") return "failed";
      if (attention) return "attention";
      return turn === "finished" ? "idle" : "starting";
    };
    const cases = (Object.keys(turns) as (keyof typeof turns)[]).flatMap((turn) =>
      [false, true].flatMap((attention) =>
        [false, true].map(
          (eligible) =>
            [
              `${turn} turn, ${attention ? "attention" : "normal"}, ${eligible ? "eligible item" : "no item"}`,
              turn,
              attention,
              eligible,
            ] as const,
        ),
      ),
    );
    it.each(cases)("%s", (_name, turn, attention, eligible) => {
      const requests = eligible ? { saved: saved({ count: 2 }) } : {};
      const observe = (overrides: Record<string, unknown>): string =>
        threadCardActivity({
          ...base,
          turn: turns[turn],
          attention,
          queue: queue(overrides, requests),
        } as Parameters<typeof threadCardActivity>[0]).kind;
      expect(observe(live(turn))).toBe(expectedLive(turn, attention, eligible));
      // Mutant: deciding "attention" (or "Na fila", or the ending) without live data flaps with the live phase.
      expect(observe({ activity: "unknown" })).toBe("unknown");
    });
  });

  it("keeps a subtext when nobody is named and no runtime is set", () => {
    const card = buildSlackThreadCard("Investigar", { status: "open", activity: { kind: "starting" } });
    validateSlackBlockKitMessage(card);
    expect(cardTexts(card.blocks).subtext).toBe("Thread do Ravi");
  });

  it("keeps a running cloud run green and a bare open thread neutral", () => {
    const run = buildSlackThreadCard(
      cloudRunCardBrief({ agentName: "agente", prompt: "faz" }),
      cloudRunCardState({ runId: "r1", agentName: "agente", prompt: "faz", status: "running", personName: null }),
    );
    expect(cardTexts(run.blocks).subtext).toStartWith(":large_green_circle: *Em andamento*");
    const approval = buildSlackThreadCard(
      cloudRunCardBrief({ agentName: "agente", prompt: "faz" }),
      cloudRunCardState({
        runId: "r1",
        agentName: "agente",
        prompt: "faz",
        status: "waiting_approval",
        personName: null,
      }),
    );
    expect(cardTexts(approval.blocks).subtext).toStartWith(":white_circle: *Aberta*");
    expect(cardTexts(buildSlackThreadCard("Investigar", { status: "open" }).blocks).subtext).toBe(
      ":white_circle: *Aberta*",
    );
  });
});
