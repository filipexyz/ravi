import { describe, expect, it } from "bun:test";
import previous from "./invocation-match.previous.json" with { type: "json" };
import { containsInvocation } from "./invocation-match.js";

// The expression the guard used before, loaded as data: the matcher must decide exactly as it did.
const previousExpression = new RegExp(previous.source, previous.flags);
const words = previous.words;
const invocation = words.join(" ");

/** Deterministic generator, so a failure names the same strings on every run. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Pieces that touch every part of the old expression: each boundary character, the path prefix, the whitespace
// forms JavaScript's \s accepts, the word suffixes the end check reads, and near misses of each word.
const pieces = [
  ...words,
  `${words[2]}-status`,
  `${words[2]}s`,
  `${words[2]}_`,
  "Ravi",
  "rav",
  "avi",
  "xravi",
  "whats",
  "app",
  " ",
  "  ",
  "\t",
  "\n",
  "\r",
  "\v",
  "\f",
  " ",
  " ",
  "　",
  "﻿",
  ";",
  "&",
  "&&",
  "|",
  "||",
  "(",
  ")",
  "`",
  "'",
  '"',
  "=",
  "/",
  "//",
  "./",
  "~/",
  "\\",
  "-",
  "_",
  "a",
  "9",
  ".",
  ":",
  "$",
  "{",
  "}",
  "<",
  ">",
  "é",
  "😀",
];

const separators = [" ", "  ", "\t", "\n", " ", " ", "", "-", "_", "/", "x"];

function pick<T>(random: () => number, list: readonly T[]): T {
  return list[Math.floor(random() * list.length)] as T;
}

function randomPieces(random: () => number, max: number): string {
  const count = Math.floor(random() * (max + 1));
  let text = "";
  for (let index = 0; index < count; index += 1) text += pick(random, pieces);
  return text;
}

/** Half free text, half the invocation with each slot (before, between, after, each word) mutated at random. */
function randomText(random: () => number): string {
  if (random() < 0.5) return randomPieces(random, 10);
  const word = (index: number) => (random() < 0.85 ? (words[index] as string) : pick(random, pieces));
  return [
    randomPieces(random, 3),
    word(0),
    pick(random, separators),
    random() < 0.5 ? pick(random, separators) : "",
    word(1),
    pick(random, separators),
    word(2),
    randomPieces(random, 2),
  ].join("");
}

describe("containsInvocation", () => {
  it("decides exactly as the previous expression on 300k generated texts", () => {
    const random = makeRandom(1410);
    const divergences: string[] = [];
    let matches = 0;
    for (let index = 0; index < 300_000; index += 1) {
      const text = randomText(random);
      const expected = previousExpression.test(text);
      if (expected) matches += 1;
      if (containsInvocation(text, words) !== expected && divergences.length < 10)
        divergences.push(JSON.stringify(text));
    }
    expect(divergences).toEqual([]);
    // The generator reaches both outcomes, so agreement is not agreement on "never".
    expect(matches).toBeGreaterThan(1_000);
  });

  it("decides exactly as the previous expression on the forms the guard is meant to catch and to leave alone", () => {
    const texts = [
      invocation,
      `${invocation} hana`,
      `/Users/x/.bun/bin/${words[0]} ${words[1]}  ${words[2]} hana`,
      `a/b c/${invocation}`,
      `x=${invocation}`,
      `(${invocation})`,
      `\`${invocation}\``,
      `'${invocation}'`,
      `"${invocation}"`,
      `echo;${invocation}`,
      `a&&${invocation}`,
      `a||${invocation}`,
      `a|${invocation}`,
      `${words[0]}\t${words[1]}\n${words[2]}`,
      `${words[0]} ${words[1]} ${words[2]}`,
      `${invocation}-status hana`,
      `${invocation}s`,
      `${invocation}_x`,
      `${invocation}9`,
      `${invocation}.`,
      `${invocation};`,
      `x${invocation}`,
      `-${invocation}`,
      `\\${invocation}`,
      `${words[0]}${words[1]} ${words[2]}`,
      `${words[0]} ${words[1]}${words[2]}`,
      `${words[0]} ${words[0]} ${words[1]} ${words[2]}`,
      `${words[0]}x ${words[1]} ${words[2]}`,
      "",
      words[0],
    ];
    for (const text of texts) {
      expect({ text, matches: containsInvocation(text, words) }).toEqual({
        text,
        matches: previousExpression.test(text),
      });
    }
  });

  it("stays linear on the inputs that made the previous expression quadratic", () => {
    const size = 256_000;
    const inputs = [
      `${words[0]} ${"=".repeat(size)}`,
      `echo ${"=".repeat(size)}`,
      `${words[0]} ${"=/".repeat(size / 2)}`,
      "/".repeat(size),
      `${words[0]} `.repeat(size / 5),
      `${words[0]}${" ".repeat(size)}`,
      `${words[0]} ${words[1]}${" ".repeat(size)}`,
      `=${words[0]}`.repeat(size / 5),
      `${invocation.slice(0, -1)} `.repeat(size / invocation.length),
    ];
    for (const text of inputs) {
      const started = performance.now();
      containsInvocation(text, words);
      // The previous expression takes over two seconds on the first input at a quarter of this size.
      expect(performance.now() - started).toBeLessThan(250);
    }
  });

  it("refuses an empty word list without matching", () => {
    expect(containsInvocation(invocation, [])).toBe(false);
  });
});
