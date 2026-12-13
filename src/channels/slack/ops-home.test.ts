import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import type { OpsHealthSnapshot } from "../../ops/health-snapshot.js";
import {
  addOpsHomeRecipient,
  buildSlackOpsHomeView,
  opsHomeRecipientsFile,
  opsHomeThreadsFromSummaries,
  readOpsHomeRecipients,
  slackOpsHomeRefreshFromEnvelope,
  slackOpsHomeTabFromEnvelope,
  slackOpsHomeDecisionFromEnvelope,
  isSlackOpsHomeDecisionEnvelope,
} from "./ops-home.js";
import { DEFAULT_OWNER_HOME_LAYOUT, type OwnerHomeDecisions } from "../../ops/owner-home.js";

const snapshot = (overrides: Partial<OpsHealthSnapshot> = {}): OpsHealthSnapshot => ({
  takenAt: Date.UTC(2026, 11, 5, 13, 0, 0),
  machine: {
    load1: 12.3,
    load5: 13.1,
    load15: 11,
    cores: 8,
    memTotalBytes: 16 * 1024 ** 3,
    memFreeBytes: 0.6 * 1024 ** 3,
    uptimeSeconds: 7200,
    diskFreeBytes: 12 * 1024 ** 3,
    diskTotalBytes: 460 * 1024 ** 3,
  },
  queue: { waiting: [], total: 0, lastCapacity: null },
  credentials: [
    { label: "claude-oauth-global", provider: "claude", status: "exhausted", returnsAt: Date.UTC(2026, 11, 7, 9) },
  ],
  alerts: [],
  errors: [],
  ...overrides,
});

type Block = Record<string, unknown> & {
  text?: { type?: string; text?: string };
  elements?: Record<string, unknown>[];
};

function allText(view: { blocks: unknown[] }): string {
  return JSON.stringify(view.blocks);
}

function navButtons(view: { blocks: unknown[] }) {
  const nav = (view.blocks as Block[]).find((block) => block.block_id === "ravi_ops_nav")!;
  return nav.elements as Array<{ action_id: string; value: string; style?: string; text: { text: string } }>;
}

function decisions(overrides: Partial<OwnerHomeDecisions> = {}): OwnerHomeDecisions {
  return {
    pending: [
      {
        id: "dec_a1",
        revision: 2,
        question: "Revisão em Sonnet ou Opus?",
        options: [
          { id: "sonnet", label: "Sonnet", recommended: true },
          { id: "opus", label: "Opus", recommended: false },
        ],
        thread: {
          title: "Correção · indicador",
          link: "slack://channel?team=T1&id=D1&thread_ts=1.2",
          answerHere: true,
        },
        origin: { type: "thread", id: "slack-thread:a1" },
        waitingSince: Date.UTC(2026, 11, 5, 10, 0, 0),
      },
    ],
    pendingTotal: 1,
    pendingElsewhere: 0,
    pendingCapped: false,
    answered: [
      {
        id: "dec_b1",
        question: "Fecho a #1442?",
        answer: "sim",
        answeredAt: Date.UTC(2026, 11, 5, 12, 0, 0),
        thread: { title: "PM2", link: null },
      },
    ],
    closed: [],
    ...overrides,
  };
}

const ALL_TABS = ["overview", "decisions", "threads", "machine", "credentials"] as const;

describe("owner operations Home", () => {
  it("shows the five tabs in the layout's order, the open one primary, with counts on Decisões and Threads", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [{ title: "a", state: "idle", since: 0 }],
      decisions: decisions(),
      tab: "threads",
    });
    const nav = navButtons(view);
    expect(nav.map((button) => button.value)).toEqual([...ALL_TABS]);
    expect(nav.map((button) => button.action_id)).toEqual(ALL_TABS.map((tab) => `ravi_home_tab_${tab}`));
    expect(nav.filter((button) => button.style === "primary").map((button) => button.value)).toEqual(["threads"]);
    expect(nav.map((button) => button.text.text)).toEqual([
      "Visão geral",
      "Decisões (1)",
      "Threads (1)",
      "Máquina",
      "Credenciais",
    ]);
  });

  it("opens on the layout's first tab when none (or an unknown one) is given", () => {
    for (const tab of [undefined, "bogus"]) {
      const view = buildSlackOpsHomeView({ snapshot: snapshot(), threads: [], tab: tab as never });
      expect(navButtons(view).find((button) => button.style === "primary")?.value).toBe("overview");
    }
  });

  it("takes the tabs from the layout, as data", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [],
      layout: { ...DEFAULT_OWNER_HOME_LAYOUT, tabs: [{ id: "machine", label: "Só a máquina" }] },
    });
    expect(navButtons(view).map((button) => button.text.text)).toEqual(["Só a máquina"]);
    expect(allText(view)).toContain("Carga: 12.3 / 13.1 / 11.0");
  });

  it("renders every tab within Block Kit limits, with the refresh button and the clock", () => {
    const many = decisions({
      pending: Array.from({ length: 8 }, (_, index) => ({ ...decisions().pending[0]!, id: `dec_p${index}` })),
      pendingTotal: 30,
      answered: Array.from({ length: 15 }, (_, index) => ({ ...decisions().answered[0]!, id: `dec_q${index}` })),
      closed: Array.from({ length: 5 }, (_, index) => ({ id: `dec_c${index}`, question: "velha", closedAt: 0 })),
    });
    const threads = Array.from({ length: 60 }, (_, index) => ({
      title: `t${index}`,
      state: ["running", "waiting", "attention", "idle"][index % 4]!,
      waitKind: index % 8 === 1 ? "ci" : null,
      since: index,
    }));
    for (const tab of ALL_TABS) {
      const view = buildSlackOpsHomeView({ snapshot: snapshot(), threads, decisions: many, tab });
      expect(view.type).toBe("home");
      expect(view.blocks.length).toBeLessThanOrEqual(100);
      expect(allText(view)).toContain("ravi_home_refresh");
      expect(allText(view)).toContain("Atualizado às");
      for (const block of view.blocks as Block[]) {
        if (block.text?.text) expect(block.text.text.length).toBeLessThanOrEqual(3000);
        for (const element of block.elements ?? []) {
          const text = (element as { text?: string | { text?: string } }).text;
          const body = typeof text === "string" ? text : text?.text;
          if (body) expect(body.length).toBeLessThanOrEqual(3000);
        }
      }
    }
  });

  it("Máquina and Credenciais keep today's sections", () => {
    const machine = allText(buildSlackOpsHomeView({ snapshot: snapshot(), threads: [], tab: "machine" }));
    expect(machine).toContain("Carga: 12.3 / 13.1 / 11.0");
    expect(machine).toContain("Ninguém esperando vaga");
    const credentials = allText(buildSlackOpsHomeView({ snapshot: snapshot(), threads: [], tab: "credentials" }));
    expect(credentials).toContain("claude: 0 de 1 disponíveis");
  });

  it("Visão geral shows the four cards, and a reading that failed as unavailable, never as zero", () => {
    const ok = allText(buildSlackOpsHomeView({ snapshot: snapshot(), threads: [], decisions: decisions() }));
    expect(ok).toContain("*Decisões esperando você*\\n🟡 1");
    expect(ok).toContain("*Threads que precisam de atenção*\\n✅ nenhuma");
    expect(ok).toContain("12 GiB livres · carga 12.3");
    expect(ok).toContain("0 de 1 disponíveis");
    const failed = allText(
      buildSlackOpsHomeView({
        snapshot: snapshot({ machine: null, credentials: null }),
        threads: null,
        decisions: null,
      }),
    );
    expect(failed.match(/indisponível agora/g)?.length).toBe(4);
    expect(failed).not.toContain("✅ nenhuma");
  });

  it("Decisões lists what waits for the owner with one button per option, the recommended one primary, and Outra resposta", () => {
    const view = buildSlackOpsHomeView({ snapshot: snapshot(), threads: [], decisions: decisions(), tab: "decisions" });
    const actions = (view.blocks as Block[]).find((block) => block.block_id === "ravi_ops_decision_0_actions")!;
    expect(actions.elements).toEqual([
      {
        type: "button",
        action_id: "ravi_home_decision_0",
        text: { type: "plain_text", text: "⭐ Sonnet", emoji: true },
        value: "dec_a1:2:sonnet",
        style: "primary",
      },
      {
        type: "button",
        action_id: "ravi_home_decision_1",
        text: { type: "plain_text", text: "Opus", emoji: true },
        value: "dec_a1:2:opus",
      },
      {
        type: "button",
        action_id: "ravi_home_decision_form",
        text: { type: "plain_text", text: "Outra resposta…", emoji: true },
        value: "dec_a1:2",
      },
    ]);
    const text = allText(view);
    expect(text).toContain("Precisa de você (1)");
    expect(text).toContain("<slack://channel?team=T1&id=D1&thread_ts=1.2|Correção · indicador> · esperando há 3 h");
    expect(text).toContain("Decididas por você (últimas 1)");
    expect(text).toContain("Fecho a #1442?\\n→ sim");
  });

  it("offers only Responder… for a free-text decision, and no button where its card is not in this app", () => {
    const freeText = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [],
      tab: "decisions",
      decisions: decisions({ pending: [{ ...decisions().pending[0]!, options: [] }] }),
    });
    const actions = (freeText.blocks as Block[]).find((block) => block.block_id === "ravi_ops_decision_0_actions")!;
    expect(actions.elements!.map((element) => (element.text as { text: string }).text)).toEqual(["Responder…"]);
    for (const thread of [null, { title: "x", link: null, answerHere: false }, { title: "x", link: null }]) {
      const view = buildSlackOpsHomeView({
        snapshot: snapshot(),
        threads: [],
        tab: "decisions",
        decisions: decisions({ pending: [{ ...decisions().pending[0]!, thread }] }),
      });
      expect(allText(view)).not.toContain("ravi_home_decision_");
      expect(allText(view)).toContain("Resposta indisponível nesta thread.");
    }
  });

  it("says so when nothing waits, and when the decisions could not be read (never an empty list)", () => {
    const empty = allText(
      buildSlackOpsHomeView({
        snapshot: snapshot(),
        threads: [],
        tab: "decisions",
        decisions: decisions({ pending: [], pendingTotal: 0, answered: [] }),
      }),
    );
    expect(empty).toContain("Nada esperando você agora");
    expect(empty).toContain("Nenhuma ainda");
    const failed = allText(
      buildSlackOpsHomeView({
        snapshot: snapshot(),
        threads: [],
        tab: "decisions",
        decisions: null,
        decisionsError: "db locked",
      }),
    );
    expect(failed).toContain("Não li as decisões agora: db locked");
    expect(failed).not.toContain("Nada esperando");
    expect(
      navButtons(buildSlackOpsHomeView({ snapshot: snapshot(), threads: [], decisions: null }))[1]!.text.text,
    ).toBe("Decisões");
  });

  it("shows a count from a capped read as a floor everywhere it appears", () => {
    const capped = decisions({ pendingTotal: 9, pendingElsewhere: 2, pendingCapped: true });
    const tab = buildSlackOpsHomeView({ snapshot: snapshot(), threads: [], tab: "decisions", decisions: capped });
    expect(navButtons(tab)[1]!.text.text).toBe("Decisões (9+)");
    const text = allText(tab);
    expect(text).toContain("Precisa de você (9+)");
    expect(text).toContain("e mais 8+");
    expect(text).toContain("Mais 2+ esperando você em outro workspace");
    const overview = allText(buildSlackOpsHomeView({ snapshot: snapshot(), threads: [], decisions: capped }));
    expect(overview).toContain("*Decisões esperando você*\\n🟡 9+");
  });

  it("counts overflow without sending the owner to eight unavailable actions", () => {
    const first = decisions().pending[0]!;
    const pending = Array.from({ length: 8 }, (_, i) => ({
      ...first,
      id: "dec_" + i,
      question: "Pergunta " + (i + 1) + "?",
      thread: { ...first.thread!, answerHere: false },
    }));
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [],
      tab: "decisions",
      decisions: decisions({ pending, pendingTotal: 9 }),
    });
    const text = allText(view);
    expect(text.match(/Resposta indisponível/g)).toHaveLength(8);
    expect(text).toContain("e mais 1 fora desta lista");
    expect(text).not.toContain("responda as primeiras");
  });

  it("counts the decisions beyond the list instead of hiding them", () => {
    const text = allText(
      buildSlackOpsHomeView({
        snapshot: snapshot(),
        threads: [],
        tab: "decisions",
        decisions: decisions({ pendingTotal: 9 }),
      }),
    );
    expect(text).toContain("e mais 8");
  });

  it("prints agent text as plain text or escaped: no mention, channel ping or link an agent wrote reaches Slack", () => {
    const evil = "<!channel> <@U999> <https://evil.example|clique>\n• falso";
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      tab: "decisions",
      threads: [],
      decisions: decisions({
        pending: [
          {
            ...decisions().pending[0]!,
            question: evil,
            thread: { title: evil, link: "https://evil.example", answerHere: true },
          },
        ],
        answered: [{ ...decisions().answered[0]!, question: evil, answer: evil, thread: { title: evil, link: null } }],
        closed: [{ id: "dec_c", question: evil, closedAt: 0 }],
      }),
    });
    for (const block of view.blocks as Block[]) {
      const texts = [block.text, ...(block.elements ?? [])]
        .filter(Boolean)
        .map((entry) => entry as { type?: string; text?: string | { text?: string } });
      for (const entry of texts) {
        const body = typeof entry.text === "string" ? entry.text : undefined;
        if (entry.type === "mrkdwn" && body) {
          expect(body).not.toContain("<!channel>");
          expect(body).not.toContain("<@U999>");
          expect(body).not.toContain("<https://evil");
        }
      }
    }
    // The question itself is plain text, on one line.
    const question = (view.blocks as Block[]).find((block) => block.block_id === "ravi_ops_decision_0")!;
    expect(question.text?.type).toBe("plain_text");
    expect(question.text?.text).not.toContain("\n");
    // A thread link that is not a Slack app link is never made clickable (the mrkdwn check above covers every block).
    expect(JSON.stringify((view.blocks as Block[]).filter((block) => block.type === "context"))).not.toContain(
      "<https://evil.example|",
    );
  });

  it("says a section was not measured instead of showing it empty", () => {
    const machine = buildSlackOpsHomeView({
      snapshot: snapshot({ machine: null, queue: null, errors: [{ section: "machine", message: "boom" }] }),
      threads: null,
      threadsError: "db locked",
      tab: "machine",
    });
    expect(allText(machine)).toContain("Fila de vagas*\\n_Não medida agora");
    const overview = buildSlackOpsHomeView({
      snapshot: snapshot({ machine: null, queue: null, errors: [{ section: "machine", message: "boom" }] }),
      threads: null,
    });
    expect(allText(overview)).toContain("Não consegui medir *a máquina*: boom");
    const threads = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: null,
      threadsError: "db locked",
      tab: "threads",
    });
    expect(allText(threads)).toContain("Não li as threads agora: db locked");
  });

  it("escapes thread titles so a title cannot inject links or mentions", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [{ title: "<!channel> <http://evil|clique>", state: "idle", since: 0 }],
      tab: "threads",
    });
    const text = allText(view);
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("&lt;!channel&gt;");
  });

  it("groups the threads by what they wait for, with the PR a review waits on", () => {
    const now = Date.UTC(2026, 11, 5, 13, 0, 0);
    const text = allText(
      buildSlackOpsHomeView({
        snapshot: snapshot(),
        tab: "threads",
        threads: [
          { title: "presa", state: "attention", since: now - 3 * 3600_000 },
          {
            title: "revisão",
            state: "waiting",
            waitKind: "review",
            waitRef: "filipexyz/ravi#1457",
            since: now - 600_000,
          },
          { title: "rodando", state: "running", since: now - 60_000 },
          { title: "parada", state: "idle", since: now - 5 * 86_400_000 },
        ],
      }),
    );
    const order = ["Precisa de atenção (1)", "Esperando CI, revisão ou merge (1)", "Rodando (1)", "Paradas (1)"];
    expect(order.map((label) => text.indexOf(label))).toEqual(
      [...order.map((label) => text.indexOf(label))].sort((a, b) => a - b),
    );
    for (const label of order) expect(text).toContain(label);
    expect(text).toContain("revisão · há 10 min · PR #1457");
    expect(text).toContain("parada · há 5 d");
    expect(text).not.toContain("ravi_home_close");
  });

  it("shows a credential label with a line break on one line, escaped", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot({
        credentials: [
          {
            label: "evil\n• claude: 1 de 1 disponíveis",
            provider: "claude",
            status: "exhausted",
            returnsAt: Date.UTC(2026, 11, 7, 9),
          },
        ],
      }),
      threads: [],
      tab: "credentials",
    });
    const text = view.blocks.map((block) => (block as { text?: { text?: string } }).text?.text ?? "").join("\n");
    expect(text).toContain("evil\\u000a• claude: 1 de 1 disponíveis volta");
    expect(text.split("\n").filter((line) => line.startsWith("• claude: 1 de 1"))).toEqual([]);
  });

  it("caps each thread group and counts the rest, and says when the read hit its limit (the tab count is then a floor)", () => {
    const threads = Array.from({ length: 40 }, (_, index) => ({ title: `t${index}`, state: "idle", since: index }));
    const view = buildSlackOpsHomeView({ snapshot: snapshot(), threads, tab: "threads" });
    const text = allText(view);
    expect(text).toContain("Paradas (40)");
    expect(text).toContain("e mais 32");
    expect(navButtons(view)[2]!.text.text).toBe("Threads (40)");
    const truncated = buildSlackOpsHomeView({ snapshot: snapshot(), threads, threadsTruncated: true, tab: "threads" });
    expect(allText(truncated)).toContain("Há mais threads do que as lidas agora");
    expect(navButtons(truncated)[2]!.text.text).toBe("Threads (40+)");
    // A read that hit its limit with nothing of this app still says it was partial.
    const empty = allText(
      buildSlackOpsHomeView({ snapshot: snapshot(), threads: [], threadsTruncated: true, tab: "threads" }),
    );
    expect(empty).toContain("Há mais threads do que as lidas agora");
  });

  it("never cuts a line or a link of a thread group in the middle", () => {
    const threads = Array.from({ length: 8 }, (_, index) => ({
      title: "&".repeat(60),
      state: "idle",
      since: index,
      link: `slack://channel?team=T1&id=D1&thread_ts=1713000000.00010${index}`,
    }));
    const view = buildSlackOpsHomeView({ snapshot: snapshot(), threads, tab: "threads" });
    const sections = (view.blocks as Block[]).filter((block) =>
      String(block.block_id).startsWith("ravi_ops_threads_idle"),
    );
    expect(sections.length).toBeGreaterThan(1);
    let links = 0;
    for (const block of sections) {
      const body = block.text!.text!;
      expect(body.length).toBeLessThanOrEqual(3000);
      expect(body.endsWith("…")).toBe(false);
      const opens = body.split("<slack://").length - 1;
      expect(body.split(">").length - 1).toBe(opens);
      links += opens;
    }
    expect(links).toBe(8);
  });

  it("offers one button per option, up to the six a question holds, plus Outra resposta", () => {
    const options = Array.from({ length: 6 }, (_, index) => ({
      id: `o${index + 1}`,
      label: `Opção ${index + 1}`,
      recommended: index === 4,
    }));
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [],
      tab: "decisions",
      decisions: decisions({ pending: [{ ...decisions().pending[0]!, options }] }),
    });
    const actions = (view.blocks as Block[]).find((block) => block.block_id === "ravi_ops_decision_0_actions")!;
    expect(actions.elements!.map((element) => element.value)).toEqual([
      "dec_a1:2:o1",
      "dec_a1:2:o2",
      "dec_a1:2:o3",
      "dec_a1:2:o4",
      "dec_a1:2:o5",
      "dec_a1:2:o6",
      "dec_a1:2",
    ]);
    expect(actions.elements!.filter((element) => element.style === "primary").map((element) => element.value)).toEqual([
      "dec_a1:2:o5",
    ]);
  });

  it("points a task's decision to the task, with no button, and only counts the ones of another workspace", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [],
      tab: "decisions",
      decisions: decisions({
        pending: [{ ...decisions().pending[0]!, origin: { type: "task", id: "task-9" }, thread: null }],
        pendingElsewhere: 2,
      }),
    });
    const text = allText(view);
    expect(text).not.toContain("ravi_home_decision_");
    expect(text).toContain("_pergunta de uma tarefa_");
    expect(text).toContain("Responda pela tarefa: `ravi decisions answer dec_a1`");
    expect(text).not.toContain("Responda no cartão da thread");
    expect(text).toContain("Mais 2 esperando você em outro workspace do Slack");
  });

  it("prints an answered decision on lines it controls: an agent's line separators never add lines", () => {
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [],
      tab: "decisions",
      decisions: decisions({
        answered: [{ ...decisions().answered[0]!, question: "Pergunta • falsa", answer: "sim\n• linha falsa\r\nfim" }],
      }),
    });
    const answered = (view.blocks as Block[]).find((block) => block.block_id === "ravi_ops_answered_0")!;
    expect(answered.text?.type).toBe("plain_text");
    expect(answered.text?.text).toBe("Pergunta • falsa\n→ sim • linha falsa fim");
  });

  it("keeps a layout with long lists within 100 blocks", () => {
    const many = decisions({
      pending: Array.from({ length: 60 }, (_, index) => ({ ...decisions().pending[0]!, id: `dec_p${index}` })),
      pendingTotal: 60,
      answered: Array.from({ length: 60 }, (_, index) => ({ ...decisions().answered[0]!, id: `dec_q${index}` })),
    });
    const view = buildSlackOpsHomeView({
      snapshot: snapshot(),
      threads: [],
      tab: "decisions",
      decisions: many,
      layout: { ...DEFAULT_OWNER_HOME_LAYOUT, pendingDecisions: 60, answeredDecisions: 60 },
    });
    expect(view.blocks.length).toBe(100);
  });

  it("recognises only a refresh tap on a Home view", () => {
    const tap = (viewType: string, actionId = "ravi_home_refresh") =>
      ({
        envelope_id: "E1",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: "U1" },
          view: { type: viewType },
          actions: [{ action_id: actionId }],
        },
      }) as never;
    expect(slackOpsHomeRefreshFromEnvelope(tap("home"))).toEqual({ userId: "U1" });
    expect(slackOpsHomeRefreshFromEnvelope(tap("modal"))).toBeNull();
    expect(slackOpsHomeRefreshFromEnvelope(tap("home", "other"))).toBeNull();
  });

  it("recognises a tab click only on a Home view, for a tab the layout knows and named by its own button", () => {
    const tap = (input: { viewType?: string; actionId?: string; value?: unknown; user?: string } = {}) =>
      ({
        envelope_id: "E1",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: input.user ?? "U1ABC" },
          team: { id: "T1" },
          view: { type: input.viewType ?? "home" },
          actions: [{ action_id: input.actionId ?? "ravi_home_tab_decisions", value: input.value ?? "decisions" }],
        },
      }) as never;
    expect(slackOpsHomeTabFromEnvelope(tap())).toEqual({ userId: "U1ABC", teamId: "T1", tab: "decisions" });
    expect(slackOpsHomeTabFromEnvelope(tap({ viewType: "modal" }))).toBeNull();
    // A tab button the layout does not know (or whose value is not its own) is still the Home's: no tab, never null.
    expect(slackOpsHomeTabFromEnvelope(tap({ value: "admin" }))).toEqual({ userId: "U1ABC", teamId: "T1", tab: null });
    expect(slackOpsHomeTabFromEnvelope(tap({ actionId: "ravi_home_tab_threads" }))?.tab).toBeNull();
    expect(slackOpsHomeTabFromEnvelope(tap({ actionId: "ravi_home_tab_gone", value: "gone" }))?.tab).toBeNull();
    expect(slackOpsHomeTabFromEnvelope(tap({ user: "not-a-user" }))).toBeNull();
    expect(slackOpsHomeTabFromEnvelope(tap({ actionId: "ravi_home_refresh" }))).toBeNull();
    expect(isSlackOpsHomeDecisionEnvelope(tap())).toBe(false);
  });

  it("reads a decision click on the Home: decision, revision and option, nothing else", () => {
    const tap = (value: string, viewType = "home") =>
      ({
        envelope_id: "E1",
        type: "interactive",
        payload: {
          type: "block_actions",
          trigger_id: "trig",
          user: { id: "U1ABC" },
          view: { type: viewType },
          actions: [{ action_id: "ravi_home_decision_0", value }],
        },
      }) as never;
    expect(slackOpsHomeDecisionFromEnvelope(tap("dec_a1:2:sonnet"))).toEqual({
      userId: "U1ABC",
      triggerId: "trig",
      decisionId: "dec_a1",
      revision: 2,
      optionId: "sonnet",
    });
    expect(slackOpsHomeDecisionFromEnvelope(tap("dec_a1:2"))?.optionId).toBeNull();
    for (const value of ["", "dec_a1", "dec_a1:0", "x:1", "dec_a1:2:Bad Id", "dec_a1:2:x:y"])
      expect(slackOpsHomeDecisionFromEnvelope(tap(value))).toBeNull();
    expect(slackOpsHomeDecisionFromEnvelope(tap("dec_a1:2", "modal"))).toBeNull();
    expect(isSlackOpsHomeDecisionEnvelope(tap("dec_a1:2"))).toBe(true);
  });

  it("keeps a failed or interrupted turn in attention even when the thread also waits, and counts it on Visão geral", () => {
    const base = {
      requestId: "r",
      updatedAt: 5,
      link: null,
      childSessionKey: "agent:main:main:thread:9",
      childSessionName: "t",
    };
    const wait = { kind: "decision", ref: null, since: 7 };
    const rows = opsHomeThreadsFromSummaries([
      { ...base, title: "falhou", turnHealth: { state: "attention", since: 3 }, wait, openDecisionCount: 1 },
      { ...base, title: "interrompida", turnHealth: { state: "interrupted", since: 4 }, wait },
      { ...base, title: "esperando", turnHealth: { state: "idle", since: 2 }, wait },
    ]);
    expect(rows.map((row) => [row.title, row.state])).toEqual([
      ["falhou", "attention"],
      ["interrompida", "interrupted"],
      ["esperando", "waiting"],
    ]);
    const overview = allText(buildSlackOpsHomeView({ snapshot: snapshot(), threads: rows, decisions: decisions() }));
    expect(overview).toContain("*Threads que precisam de atenção*\\n🔴 2");
  });

  it("leaves human bridge threads out, names threads by their request's title and keeps what a waiting thread waits for", () => {
    const uuid = "0b4f6c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
    const base = { requestId: "r", updatedAt: 5, link: null, turnHealth: null };
    const rows = opsHomeThreadsFromSummaries([
      { ...base, title: "bridge", childSessionKey: `agent:main:console:${uuid}`, childSessionName: "x" },
      { ...base, title: "bridge by name", childSessionKey: "k", childSessionName: `console-${uuid}` },
      {
        ...base,
        title: "CORREÇÃO (core ravi, Opus, effort high). Pedido do Luís",
        childSessionKey: "agent:main:main:thread:1",
        childSessionName: "main-t-1",
        wait: { kind: "ci", ref: "filipexyz/ravi#1390", since: 9 },
        openDecisionCount: 1,
      },
      { ...base, title: null, childSessionKey: "agent:main:main:thread:2", childSessionName: "main-t-2" },
    ]);
    expect(rows).toEqual([
      {
        title: "Correção · Pedido do Luís",
        state: "waiting",
        waitKind: "ci",
        waitRef: "filipexyz/ravi#1390",
        openDecisions: 1,
        since: 9,
        link: null,
      },
      { title: "main-t-2", state: "idle", waitKind: null, waitRef: null, openDecisions: 0, since: 5, link: null },
    ]);
  });
});

describe("owner Home recipients file", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-ops-home-recipients-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("reads a corrupt file as nobody instead of throwing, and the next add rewrites it", () => {
    const file = opsHomeRecipientsFile("slack-main");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{not json");

    expect(readOpsHomeRecipients("slack-main")).toEqual([]);
    addOpsHomeRecipient("slack-main", "U123");
    expect(readOpsHomeRecipients("slack-main")).toEqual(["U123"]);
  });
});
