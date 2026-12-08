import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { extractRaviTarget, extractRaviToolName, sessionsAnswerArguments } from "./ravi-command-match.js";

// The expressions used before, kept as data in a JSON file: same reading of a
// line, but exponential backtracking on crafted lines. Only ever run here on
// short generated lines.
const previousSource = JSON.parse(readFileSync(new URL("./ravi-command-match.previous.json", import.meta.url), "utf8"));
const PREVIOUS = {
  tool: new RegExp(previousSource.tool),
  target: new RegExp(previousSource.target),
  answer: new RegExp(previousSource.answer, "s"),
};

function previousReading(line: string): Array<string | null> {
  const tool = line.match(PREVIOUS.tool);
  return [
    tool ? `${tool[1]}_${tool[2]}` : null,
    line.match(PREVIOUS.target)?.[1] ?? null,
    line.match(PREVIOUS.answer)?.[1] ?? null,
  ];
}

function reading(line: string): Array<string | null> {
  return [extractRaviToolName(line), extractRaviTarget(line), sessionsAnswerArguments(line)];
}

describe("ravi command matching", () => {
  it("reads the tool name and the target", () => {
    expect(extractRaviToolName("ravi sessions send main 'oi'")).toBe("sessions_send");
    expect(extractRaviToolName("FOO=1 /usr/local/bin/ravi daemon restart -m x")).toBe("daemon_restart");
    expect(extractRaviToolName("cd x && ravi agents list")).toBe("agents_list");
    expect(extractRaviToolName("echo ravi")).toBeNull();
    expect(extractRaviTarget("ravi sessions read my-session")).toBe("my-session");
    expect(extractRaviTarget("ravi sessions send -t x main 'msg'")).toBe("main");
    expect(extractRaviTarget("ravi sessions list")).toBeNull();
    expect(sessionsAnswerArguments("ravi sessions answer main 'sim'")).toBe(" main 'sim'");
    expect(sessionsAnswerArguments("ravi sessions read main")).toBeNull();
  });

  it("finds the same invocation and words as the previous form", () => {
    const tokens = [
      "ravi",
      "ravi",
      "ravi",
      "/usr/bin/ravi",
      "//ravi",
      "/ravi",
      "/a//ravi",
      "./ravi",
      "x/ravi",
      "/ravi/ravi",
      "//ravi/ravi",
      "//ravi/x/ravi",
      "///ravi/ravi",
      "/;/ravi",
      "x;/a/ravi",
      "a&&/b/ravi",
      "a=b",
      "A=",
      "=x",
      "a==b",
      "sessions",
      "answer",
      "read",
      "main",
      "-x",
      "--flag",
      "y",
      "'q'",
      '"q z"',
      ";",
      "&&",
      "||",
      "|",
      "&",
      "x;ravi",
      "a=ravi",
      "ravi=1",
      "k=/x/ravi",
      "\n",
      "/",
      "//",
    ];
    const separators = [" ", "  ", "\t", "", ";", "&&", " && ", "\n", "/"];
    let seed = 12345;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    let compared = 0;
    for (let i = 0; i < 40_000; i++) {
      let line = "";
      const count = 1 + next(9);
      for (let j = 0; j < count; j++) {
        const separator = j ? separators[next(separators.length)] : next(3) ? "" : separators[next(separators.length)];
        line += separator + tokens[next(tokens.length)];
      }
      expect(reading(line)).toEqual(previousReading(line));
      compared++;
    }
    expect(compared).toBe(40_000);
  });

  // Paths that start with `//ravi/` or hold `//` are rare in random lines, so
  // every prefix × path × tail combination is checked here.
  it("reads every path form the same way as the previous form", () => {
    const prefixes = ["", "x ", "; ", "&& ", "FOO=1 ", "a=b ", "x;", "a&&", "a||"];
    const paths = [
      "ravi",
      "/ravi",
      "//ravi",
      "//ravi/ravi",
      "//ravi/x/ravi",
      "/ravi/ravi",
      "//ravi//ravi",
      "///ravi/ravi",
      "/x//ravi",
      "//x/ravi",
      "//ravi/bin/ravi",
      "/usr/bin/ravi",
      "//ravi/",
      "/ravi/",
      "//ravi/ravi/ravi",
      "//ravi/a=b/ravi",
      "/a//ravi/ravi",
      "/;/ravi",
      "/&&/ravi",
      "x/ravi",
      "./ravi",
    ];
    const tails = [" sessions send main x", " sessions answer main yes", " daemon restart", " a b", ""];
    let compared = 0;
    for (const prefix of prefixes) {
      for (const path of paths) {
        for (const tail of tails) {
          const line = prefix + path + tail;
          expect([line, ...reading(line)]).toEqual([line, ...previousReading(line)]);
          compared++;
        }
      }
    }
    expect(compared).toBe(prefixes.length * paths.length * tails.length);
    expect(extractRaviToolName("//ravi/ravi sessions send main x")).toBe("sessions_send");
    expect(extractRaviTarget("//ravi/ravi sessions send main x")).toBe("main");
  });

  // The one reading that differs on purpose: a word that looks like an
  // assignment but ends a command (`a=b;ravi`) followed by another `ravi`.
  // The shell runs `ravi ravi sessions send t`, which is what is read now;
  // the previous form skipped that `ravi` and read `sessions send t`.
  it("reads the command the shell runs after a=b;ravi", () => {
    const line = "a=b;ravi ravi sessions send t";
    expect(reading(line)).toEqual(["ravi_sessions", "send", null]);
    expect(previousReading(line)).toEqual(["sessions_send", "t", null]);
  });

  // An earlier form of this matcher searched again from every `;` or `&&` of a
  // long path: seconds of work, and then no match at all, so the hook skipped
  // the session check of the call that follows.
  it.each([";/", "&&/"])("reads the ravi call after %s repeated 16k times, in under 50 ms", (run) => {
    const line = `${run.repeat(16_000)}ravi sessions send other hi`;
    const started = performance.now();
    const read = reading(line);
    expect(performance.now() - started).toBeLessThan(50);
    expect(read).toEqual(["sessions_send", "other", null]);
  });

  it("stays fast on lines built to make a backtracking matcher hang", () => {
    const crafted = [
      "\t" + "!==!\t".repeat(20_000) + "x",
      " ".repeat(64_000) + "x",
      " " + "/".repeat(64_000) + "x",
      "a=b ".repeat(64_000) + "x",
      "ravi a b " + "-x   y   ".repeat(40_000),
      // A search that starts again at every `;` or `&&` of one long path is quadratic.
      " " + "/;".repeat(32_000) + "x",
      " " + "/&&".repeat(32_000) + "x",
      "x" + "/a".repeat(64_000) + "/ravi",
    ];
    for (const line of crafted) {
      const started = performance.now();
      extractRaviToolName(line);
      extractRaviTarget(line);
      sessionsAnswerArguments(line);
      // The previous form needed over a second for 112 characters of the first line.
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });
});
