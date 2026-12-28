import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { Decision } from "../decisions/types.js";
import {
  DEFAULT_OWNER_HOME_LAYOUT,
  decisionHeadline,
  ownerHomeDecisions,
  ownerHomeTabId,
  ownerHomeTabsFile,
  ownerHomeThreadGroupOf,
  ownerHomeThreadGroups,
  ownerHomeThreadTitle,
  OWNER_HOME_ELSEWHERE,
  readOwnerHomeTab,
  writeOwnerHomeTab,
} from "./owner-home.js";

function decision(overrides: Partial<Decision> & { id: string }): Decision {
  return {
    revision: 1,
    status: "open",
    ownerType: "human",
    ownerId: "contact-owner",
    ask: "Pergunta?\nDetalhe",
    choice: null,
    origin: { type: "thread", id: "thread-1" },
    askedAt: 100,
    revisedAt: 0,
    updatedAt: 100,
    answeredAt: null,
    answer: null,
    answerChoiceId: null,
    ...overrides,
  } as unknown as Decision;
}

describe("owner Home layout", () => {
  it("is five tabs, as data, and only a tab the layout knows is accepted", () => {
    expect(DEFAULT_OWNER_HOME_LAYOUT.tabs.map((tab) => tab.id)).toEqual([
      "overview",
      "decisions",
      "threads",
      "machine",
      "credentials",
    ]);
    expect(ownerHomeTabId("decisions")).toBe("decisions");
    for (const value of ["admin", "", null, 3, "__proto__", "Decisions"]) expect(ownerHomeTabId(value)).toBeNull();
    expect(
      ownerHomeTabId("threads", { ...DEFAULT_OWNER_HOME_LAYOUT, tabs: [{ id: "machine", label: "M" }] }),
    ).toBeNull();
  });
});

describe("owner Home decisions", () => {
  it("lists the open decisions of a person oldest first, with the recommended option marked, and counts the rest", () => {
    const choice = {
      kind: "choice",
      question: "Sonnet ou Opus?",
      options: [
        { id: "sonnet", label: "Sonnet", fullText: "Sonnet", risk: "none" },
        { id: "opus", label: "Opus", fullText: "Opus", risk: "unknown" },
      ],
      recommendation: { text: "Opus", optionId: "opus" },
    };
    const open = [
      decision({ id: "dec_new", askedAt: 300 }),
      decision({ id: "dec_old", askedAt: 100, choice: choice as never, revisedAt: 150 }),
      decision({ id: "dec_agent", askedAt: 50, ownerType: "agent" as never }),
      ...Array.from({ length: 9 }, (_, index) => decision({ id: `dec_${index}`, askedAt: 400 + index })),
    ];
    const result = ownerHomeDecisions({ open, answered: [], closed: [] }, (entry) => ({
      title: `thread de ${entry.id}`,
      link: null,
    }));
    expect(result.pendingTotal).toBe(11);
    expect(result.pending).toHaveLength(8);
    expect(result.pending.map((entry) => entry.id).slice(0, 2)).toEqual(["dec_old", "dec_new"]);
    expect(result.pending[0]).toEqual({
      id: "dec_old",
      revision: 1,
      question: "Sonnet ou Opus?",
      options: [
        { id: "sonnet", label: "Sonnet", recommended: false },
        { id: "opus", label: "Opus", recommended: true },
      ],
      origin: { type: "thread", id: "thread-1" },
      thread: { title: "thread de dec_old", link: null },
      waitingSince: 150,
    });
    expect(result.pending[1]!.question).toBe("Pergunta?");
    expect(result.pending[1]!.options).toEqual([]);
  });

  it("shows only what the owner answered personally (the option's label for a choice) and what was replaced", () => {
    const choice = {
      kind: "choice",
      question: "Q",
      options: [{ id: "a", label: "Rótulo A", fullText: "Texto completo A", risk: "none" }],
      recommendation: null,
    };
    const answered = [
      decision({
        id: "dec_c",
        status: "answered",
        answerChoiceId: "a",
        answer: "Texto completo A",
        choice: choice as never,
        answeredAt: 900,
        sourceMessageId: "slack:view:V1",
      } as never),
      decision({
        id: "dec_t",
        status: "answered",
        answer: "\n  sim, pode mais",
        answeredAt: 800,
        sourceMessageId: "msg-1",
      } as never),
      // Recorded by a session without the owner's message: not the owner's decision.
      decision({
        id: "dec_parent",
        status: "answered",
        answer: "eu acho",
        answeredAt: 850,
        sourceMessageId: null,
      } as never),
      // An agent's question with the same owner id is never the person's.
      decision({
        id: "dec_agent",
        status: "answered",
        ownerType: "agent",
        answer: "x",
        answeredAt: 870,
        sourceMessageId: "m",
      } as never),
      decision({ id: "dec_skip", status: "open" }),
    ];
    const closed = [
      decision({ id: "dec_s", status: "superseded", updatedAt: 700 } as never),
      decision({ id: "dec_s_agent", status: "superseded", ownerType: "agent", updatedAt: 710 } as never),
    ];
    const result = ownerHomeDecisions({ open: [], answered, closed }, () => null);
    expect(result.answered.map((entry) => [entry.id, entry.answer, entry.answeredAt])).toEqual([
      ["dec_c", "Rótulo A", 900],
      ["dec_t", "sim, pode", 800],
    ]);
    expect(result.closed).toEqual([{ id: "dec_s", question: "Pergunta?", closedAt: 700 }]);
  });

  it("leaves out a decision asked where the panel does not reach, counting the open ones, and keeps a task's origin", () => {
    const open = [
      decision({ id: "dec_here", askedAt: 1, origin: { type: "thread", id: "here" } as never }),
      decision({ id: "dec_away", askedAt: 2, origin: { type: "thread", id: "away" } as never }),
      decision({ id: "dec_task", askedAt: 3, origin: { type: "task", id: "task-9" } as never }),
    ];
    const answered = [
      decision({
        id: "dec_away_answered",
        status: "answered",
        answeredAt: 5,
        sourceMessageId: "m",
        origin: { type: "thread", id: "away" } as never,
      } as never),
    ];
    const closed = [
      decision({
        id: "dec_away_closed",
        status: "superseded",
        origin: { type: "thread", id: "away" } as never,
      } as never),
    ];
    const result = ownerHomeDecisions({ open, answered, closed }, (entry) =>
      entry.origin.id === "away"
        ? OWNER_HOME_ELSEWHERE
        : entry.origin.type === "thread"
          ? { title: "t", link: null }
          : null,
    );
    expect(result.pending.map((entry) => [entry.id, entry.origin])).toEqual([
      ["dec_here", { type: "thread", id: "here" }],
      ["dec_task", { type: "task", id: "task-9" }],
    ]);
    expect(result.pendingTotal).toBe(2);
    expect(result.pendingElsewhere).toBe(1);
    expect(result.answered).toEqual([]);
    expect(result.closed).toEqual([]);
  });

  it("counts the open decisions from the rows of the same read, and flags a read that stopped at its cap", () => {
    const open = Array.from({ length: 10 }, (_, index) => decision({ id: `dec_${index}`, askedAt: index }));
    const result = ownerHomeDecisions(
      { open, answered: [], closed: [], openElsewhere: 4, openCapped: true },
      () => null,
    );
    expect(result.pending).toHaveLength(8);
    expect(result.pendingTotal).toBe(10);
    expect(result.pendingElsewhere).toBe(4);
    expect(result.pendingCapped).toBe(true);
    expect(ownerHomeDecisions({ open: [], answered: [], closed: [] }, () => null)).toMatchObject({
      pendingTotal: 0,
      pendingElsewhere: 0,
      pendingCapped: false,
    });
  });

  it("reads the headline from the structured question, else the first non-empty line", () => {
    expect(decisionHeadline({ ask: "\n\n  Primeira\nSegunda", choice: null })).toBe("Primeira");
    expect(decisionHeadline({ ask: "x", choice: { question: "  Estruturada " } as never })).toBe("Estruturada");
  });
});

describe("owner Home threads", () => {
  it("puts each thread in one group by what it waits for", () => {
    const at = (thread: Record<string, unknown>) =>
      ownerHomeThreadGroupOf({ title: "t", since: 0, state: "idle", ...thread });
    expect(at({ state: "attention" })).toBe("attention");
    expect(at({ state: "interrupted" })).toBe("attention");
    expect(at({ state: "running", openDecisions: 1 })).toBe("running");
    expect(at({ state: "waiting", waitKind: "decision" })).toBe("decision");
    expect(at({ state: "idle", openDecisions: 2 })).toBe("decision");
    for (const kind of ["ci", "review", "merge"]) expect(at({ state: "waiting", waitKind: kind })).toBe("review");
    expect(at({ state: "waiting", waitKind: "instruction" })).toBe("waiting");
    expect(at({})).toBe("idle");
  });

  it("orders groups and rows, cuts each group to the layout and reads the PR a wait names", () => {
    const groups = ownerHomeThreadGroups(
      [
        { title: "b", state: "idle", since: 20 },
        { title: "a", state: "idle", since: 10 },
        { title: "r", state: "waiting", waitKind: "review", waitRef: "filipexyz/ravi#1457 sha", since: 5 },
        { title: "x", state: "attention", since: 1 },
      ],
      { ...DEFAULT_OWNER_HOME_LAYOUT, threadsPerGroup: 1 },
    );
    expect(groups.map((group) => [group.id, group.total, group.rows.map((row) => row.title)])).toEqual([
      ["attention", 1, ["x"]],
      ["review", 1, ["r"]],
      ["idle", 2, ["a"]],
    ]);
    expect(groups[1]!.rows[0]!.pr).toBe("#1457");
  });

  it("titles a thread by its request, without the brief's capital label, cut to 60", () => {
    expect(ownerHomeThreadTitle("CORREÇÃO (core ravi, Opus, effort high). Pedido do Luís: a home", "s")).toBe(
      "Correção · Pedido do Luís: a home",
    );
    // The first non-empty line, whatever ends it: nothing past it enters the title; no line at all is the fallback.
    // A list written here, not read from the implementation: removing a separator there fails a case here.
    for (const separator of ["\r\n", "\n", "\r", "\v", "\f", "\u0085", "\u2028", "\u2029", "\u200b"]) {
      expect(ownerHomeThreadTitle(`Revisar a #1457${separator}SEGREDO da segunda linha`, "s")).toBe("Revisar a #1457");
      expect(ownerHomeThreadTitle(`  ${separator}Segunda linha`, "main-t-1")).toBe("Segunda linha");
      expect(ownerHomeThreadTitle(`${separator}${separator}`, "main-t-1")).toBe("main-t-1");
    }
    expect(ownerHomeThreadTitle("", "main-t-1")).toBe("main-t-1");
    // A label is words in capitals: a PR number is not one.
    expect(ownerHomeThreadTitle("PR #1459 (foo) bar baz", "s")).toBe("PR #1459 (foo) bar baz");
    expect(ownerHomeThreadTitle("INVESTIGAÇÃO + CORREÇÃO (core ravi, Opus, effort high): o hook falha", "s")).toBe(
      "Investigação + correção · o hook falha",
    );
    expect(ownerHomeThreadTitle("REVISÃO INDEPENDENTE (Codex; autor Claude). Revisar a #1457", "s")).toBe(
      "Revisão independente · Revisar a #1457",
    );
    // A label without its parenthesis, or a parenthesis the title cut, stays as written.
    expect(ownerHomeThreadTitle("URGENTE: o disco encheu", "s")).toBe("URGENTE: o disco encheu");
    expect(ownerHomeThreadTitle("REVISÃO DE ESTUDO (Codex, outra família; autor…", "s")).toBe(
      "REVISÃO DE ESTUDO (Codex, outra família; autor…",
    );
    expect(ownerHomeThreadTitle("   ", "main-t-1")).toBe("main-t-1");
    expect(ownerHomeThreadTitle(null, "main-t-1")).toBe("main-t-1");
    const long = ownerHomeThreadTitle("x".repeat(200), "s");
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("owner Home tab per person", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-owner-home-tabs-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("keys the tab by the channel's own user id, without imposing one channel's format", () => {
    expect(writeOwnerHomeTab("whatsapp-x", "5511900000000:12@lid", "threads")).toBe(false);
    expect(writeOwnerHomeTab("whatsapp-x", "lid:5511900000000", "threads")).toBe(true);
    expect(readOwnerHomeTab("whatsapp-x", "lid:5511900000000")).toBe("threads");
  });

  it("keeps each person's tab apart, private to the owner of the file", () => {
    expect(readOwnerHomeTab("slack-main", "U1AAA")).toBe("overview");
    expect(writeOwnerHomeTab("slack-main", "U1AAA", "decisions")).toBe(true);
    expect(writeOwnerHomeTab("slack-main", "U2BBB", "threads")).toBe(true);
    expect(readOwnerHomeTab("slack-main", "U1AAA")).toBe("decisions");
    expect(readOwnerHomeTab("slack-main", "U2BBB")).toBe("threads");
    expect(readOwnerHomeTab("other-account", "U1AAA")).toBe("overview");
    expect(statSync(ownerHomeTabsFile("slack-main")).mode & 0o777).toBe(0o600);
  });

  it("refuses a tab the layout does not know or a user id that cannot be a plain key, and writes nothing", () => {
    for (const [user, tab] of [
      ["U1AAA", "admin"],
      ["U1AAA", "__proto__"],
      ["../../x", "decisions"],
      ["__proto__", "decisions"],
      ["", "decisions"],
      ["a".repeat(65), "decisions"],
    ] as const) {
      expect(writeOwnerHomeTab("slack-main", user, tab)).toBe(false);
    }
    expect(readOwnerHomeTab("slack-main", "U1AAA")).toBe("overview");
  });

  it("reads a corrupt or foreign file as the first tab and the next write rewrites it", () => {
    const file = ownerHomeTabsFile("slack-main");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{not json");
    expect(readOwnerHomeTab("slack-main", "U1AAA")).toBe("overview");
    writeFileSync(file, JSON.stringify({ U1AAA: "admin", U2BBB: "threads" }));
    expect(readOwnerHomeTab("slack-main", "U1AAA")).toBe("overview");
    expect(writeOwnerHomeTab("slack-main", "U1AAA", "machine")).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ U2BBB: "threads", U1AAA: "machine" });
  });
});
