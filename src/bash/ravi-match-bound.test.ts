import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dbCreateAgent, dbUpdateAgent } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { evaluateBashPermission, extractAnswerTarget, extractRaviTarget, extractRaviToolName } from "./hook.js";
import {
  mayReadRaviCall,
  RAVI_MATCH_COST_BUDGET,
  RAVI_MATCH_MAX_LENGTH,
  raviMatchCost,
  raviMatchRefusal,
} from "./ravi-match-bound.js";

// The hook's expressions, read from data (no regular-expression literal of them lives in
// the tests) and checked below to be the ones src/bash/hook.ts runs. They backtrack: only
// ever run here on lines raviMatchRefusal lets through.
type Expression = { source: string; flags: string };
const EXPRESSIONS = JSON.parse(
  readFileSync(new URL("./ravi-match-bound.expressions.json", import.meta.url), "utf8"),
) as Record<"tool" | "target" | "answer", Expression>;
const build = (expression: Expression): RegExp => new RegExp(expression.source, expression.flags);
const TOOL = build(EXPRESSIONS.tool);
const TARGET = build(EXPRESSIONS.target);
const ANSWER = build(EXPRESSIONS.answer);

/** The guard each hook extractor runs, then the expression, as the extractors do. */
function guardedMatch(line: string, expression: RegExp): RegExpMatchArray | null {
  return mayReadRaviCall(line) ? line.match(expression) : null;
}

/** Lines that must cost more than the budget; each took seconds or more before the bound. */
const EXPLOSIVE = [
  `ravi ${"a==b ".repeat(25)}x`,
  `ravi \t${"!==!\t".repeat(25)}x`,
  `ravi ${" ".repeat(20_000)}x`,
  `ravi  ${"/;".repeat(20_000)}x`,
  `ravi  ${"/&&".repeat(15_000)}x`,
  `${";/".repeat(20_000)}ravi`,
  `ravi ${"a=b ".repeat(10_000)}x`,
  `${" ".repeat(5_000)}ravi${" ".repeat(15_000)}!`,
];

/** Largest repetition of `unit` whose line stays within the budget. */
function largestWithinBudget(build: (count: number) => string): string {
  let low = 1;
  let high = 1;
  while (raviMatchCost(build(high)) <= RAVI_MATCH_COST_BUDGET && build(high).length <= RAVI_MATCH_MAX_LENGTH) high *= 2;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    const line = build(middle);
    if (raviMatchCost(line) <= RAVI_MATCH_COST_BUDGET && line.length <= RAVI_MATCH_MAX_LENGTH) low = middle;
    else high = middle;
  }
  return build(low);
}

/** The shapes that cost the most matching time per unit of estimate, at the budget. */
const AT_BUDGET = [
  (count: number) => `ravi ${" ".repeat(count)}x`,
  (count: number) => `${" ".repeat(count)}ravi${" ".repeat(count * 30)}!`,
  (count: number) => `ravi ${(" ".repeat(20) + "a=b").repeat(count)} x`,
  (count: number) => `ravi ${`a=b${" ".repeat(40)}`.repeat(count)}x`,
  (count: number) => `ravi ${"a=b ".repeat(count)}x`,
  (count: number) => `${"a=b ".repeat(count)}ravi   !`,
  (count: number) => `ravi  ${"/;".repeat(count)}x`,
  (count: number) => `ravi ${" ".repeat(count)}${"/".repeat(count)}x`,
  (count: number) => `ravi ${"a==b ".repeat(count)}x`,
  (count: number) => `ravi a=${"=".repeat(count)}b x`,
].map(largestWithinBudget);

/** A deterministic corpus of short lines mixing every token the expressions care about. */
function generatedLines(count: number): string[] {
  const tokens = [
    "ravi",
    "/usr/bin/ravi",
    "./ravi",
    "//ravi/ravi",
    "sessions",
    "send",
    "answer",
    "read",
    "other",
    "main",
    "-x",
    "--to",
    "a=b",
    "a=x\\;ravi",
    "a=x\\&&ravi",
    "a=x\\|\\|ravi",
    "a=;ravi",
    "x;ravi",
    "a&&ravi",
    "b||ravi",
    "'q'",
    '"q w"',
    "\\;",
    "\\&&",
    ";",
    "&&",
    "||",
    "|",
    "=",
    "==",
    "/",
  ];
  const separators = [" ", "  ", "\t", "\n", ""];
  let seed = 1407;
  const next = (bound: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % bound;
  };
  const lines: string[] = [];
  for (let line = 0; line < count; line++) {
    const words = 1 + next(9);
    let text = "";
    for (let word = 0; word < words; word++) text += tokens[next(tokens.length)] + separators[next(separators.length)];
    lines.push(text);
  }
  return lines;
}

describe("bound on the ravi call expressions", () => {
  it("tests the expressions src/bash/hook.ts runs", () => {
    const hook = readFileSync(new URL("./hook.ts", import.meta.url), "utf8");
    for (const expression of [EXPRESSIONS.tool, EXPRESSIONS.target, EXPRESSIONS.answer]) {
      // `/source/flags`, written as a literal in the hook.
      expect(hook).toContain(String(build(expression)));
    }
  });

  it("never refuses a line without ravi, and runs no expression on it", () => {
    for (const line of [`${"a==b ".repeat(40)}x`, " ".repeat(200_000), `${"/;".repeat(100_000)}x`]) {
      expect(raviMatchRefusal(line)).toBeNull();
      expect(mayReadRaviCall(line)).toBe(false);
      const started = performance.now();
      expect(extractRaviToolName(line)).toBeNull();
      expect(extractRaviTarget(line)).toBeNull();
      expect(extractAnswerTarget(line)).toBeNull();
      expect(performance.now() - started).toBeLessThan(50);
    }
  });

  it("refuses the lines that made the expressions stall, before running them, in under 50 ms", () => {
    for (const line of EXPLOSIVE) {
      const started = performance.now();
      expect(raviMatchRefusal(line)).not.toBeNull();
      expect(() => mayReadRaviCall(line)).toThrow(/ravi call not read/);
      expect(performance.now() - started).toBeLessThan(50);
    }
  });

  it("makes each hook extractor throw on a refused line, even where its expression would match at once", () => {
    // Every assignment word before the call is read again from each blank: quadratic, refused.
    // At position 0 the expressions match immediately, so an extractor that skipped the guard
    // would return a reading here instead of throwing.
    const line = `${"a=b ".repeat(10_000)}ravi sessions answer other asker 'ok'`;
    expect(raviMatchRefusal(line)).not.toBeNull();
    expect(line.match(TOOL)?.slice(1)).toEqual(["sessions", "answer"]);
    const readers: Array<(command: string) => string | null> = [
      extractRaviToolName,
      extractRaviTarget,
      extractAnswerTarget,
    ];
    for (const read of readers) {
      const started = performance.now();
      expect(() => read(line)).toThrow(/ravi call not read/);
      expect(performance.now() - started).toBeLessThan(50);
    }
  });

  it("refuses with a way out the agent can take", () => {
    expect(raviMatchRefusal(EXPLOSIVE[0])).toContain("write long file content with the Write tool");
  });

  it("refuses lines longer than the limit", () => {
    const line = `ravi sessions send main ${"x".repeat(RAVI_MATCH_MAX_LENGTH)}`;
    expect(raviMatchRefusal(line)).toContain(`up to ${RAVI_MATCH_MAX_LENGTH}`);
  });

  it("reads every line it lets through exactly as the expressions do", () => {
    const lines = [
      ...generatedLines(20_000),
      "a=x\\;ravi ravi sessions send other hi",
      "a=x\\\\\\;ravi ravi sessions read other",
      "a=x\\\\;ravi ravi sessions send other hi",
      "A=\\;ravi ravi sessions answer other asker 'ok'",
      "a=b;ravi ravi sessions send t",
      "FOO=1 BAR=2 /opt/bin/ravi sessions send other 'hi'",
      "cd /x && ravi sessions answer --to y asker 'ok'",
    ];
    let compared = 0;
    for (const line of lines) {
      if (raviMatchRefusal(line) !== null) continue;
      compared++;
      expect(guardedMatch(line, TOOL)).toEqual(line.match(TOOL));
      expect(guardedMatch(line, TARGET)).toEqual(line.match(TARGET));
      expect(guardedMatch(line, ANSWER)).toEqual(line.match(ANSWER));
    }
    // Short lines are never refused: the whole corpus is compared.
    expect(compared).toBe(lines.length);
    expect(extractRaviTarget("a=x\\;ravi ravi sessions send other hi")).toBe("other");
  });

  it("keeps the slowest shapes within the budget fast", () => {
    for (const line of AT_BUDGET) {
      expect(raviMatchRefusal(line)).toBeNull();
      const started = performance.now();
      line.match(TOOL);
      line.match(TARGET);
      line.match(ANSWER);
      // About 50 ms on a developer machine; the bound leaves room for a slow runner.
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });
});

describe("hook decisions on bounded lines", () => {
  const agentId = "boss";
  let stateDir: string | null = null;
  const context = (): Parameters<typeof evaluateBashPermission>[1] => ({
    agentId,
    kind: "cli-runtime",
    sessionName: "boss-own",
    capabilities: [],
  });

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-match-bound-test-");
    dbCreateAgent({ id: agentId, cwd: "/tmp/boss" });
    dbUpdateAgent(agentId, { defaults: { runtimePermissions: { profile: "full-access" } } });
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("still checks the session of a ravi call behind an escaped separator in an assignment", () => {
    const decision = evaluateBashPermission("a=x\\;ravi ravi sessions send other hi", context());
    expect(decision.allowed).toBe(false);
    expect(decision.denialType).toBe("session_scope");
    expect(decision.toolName).toBe("sessions_send");
  });

  it("checks the session behind any odd number of backslashes before the separator, for every session command", () => {
    const lines: Array<[string, string]> = [
      ["a=x\\\\\\;ravi ravi sessions send other hi", "sessions_send"],
      ["a=x\\;ravi ravi sessions read other", "sessions_read"],
      ["A=\\;ravi ravi sessions answer other asker 'ok'", "sessions_answer"],
    ];
    for (const [line, toolName] of lines) {
      const decision = evaluateBashPermission(line, context());
      expect(decision.allowed).toBe(false);
      expect(decision.denialType).toBe("session_scope");
      expect(decision.toolName).toBe(toolName);
    }
  });

  it("refuses a line too costly to read, quickly and as unknown_parse", () => {
    for (const line of EXPLOSIVE.slice(0, 3)) {
      const started = performance.now();
      const decision = evaluateBashPermission(`${line} ; ravi sessions send other hi`, context());
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(decision.allowed).toBe(false);
      expect(decision.syntaxRule).toBe("unknown_parse");
      // Refused by the bound itself, not by the guard failing on a throw.
      expect(decision.reason).toContain("to read it in bounded time");
      expect(decision.reason).not.toContain("guard failed");
    }
  });
});
