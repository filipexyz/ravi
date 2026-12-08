import { describe, expect, it } from "bun:test";
import { extractRaviTarget, extractRaviToolName, sessionsAnswerArguments } from "./ravi-command-match.js";

// The forms used before: same captures, but exponential backtracking on crafted lines.
// Only ever run here on short generated lines.
const PREVIOUS = {
  tool: /(?:^|\s|&&|\|\||;)\s*(?:\S+=\S+\s+)*(?:\/\S+\/)?ravi\s+([\w-]+)\s+([\w-]+)/,
  target:
    /(?:^|\s|&&|\|\||;)\s*(?:\S+=\S+\s+)*(?:\/\S+\/)?ravi\s+[\w-]+\s+[\w-]+\s+(?:(?:-\w+\s+\S+\s+)*)["']?([^"'\s]+)/,
  answer: /(?:^|\s|&&|\|\||;)\s*(?:\S+=\S+\s+)*(?:\/\S+\/)?ravi\s+sessions\s+answer\b(.*)$/s,
};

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
      "\n",
    ];
    const separators = [" ", "  ", "\t", "", ";", "&&", " && ", "\n"];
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
      const tool = line.match(PREVIOUS.tool);
      expect(extractRaviToolName(line)).toBe(tool ? `${tool[1]}_${tool[2]}` : null);
      expect(extractRaviTarget(line)).toBe(line.match(PREVIOUS.target)?.[1] ?? null);
      expect(sessionsAnswerArguments(line)).toBe(line.match(PREVIOUS.answer)?.[1] ?? null);
      compared++;
    }
    expect(compared).toBe(40_000);
  });

  it("stays fast on lines built to make a backtracking matcher hang", () => {
    const crafted = [
      "\t" + "!==!\t".repeat(20_000) + "x",
      " ".repeat(64_000) + "x",
      " " + "/".repeat(64_000) + "x",
      "a=b ".repeat(64_000) + "x",
      "ravi a b " + "-x   y   ".repeat(40_000),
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
