import { describe, expect, test } from "bun:test";

import type { CloudAgentConfig } from "./deploy";
import { isCloudAgentsError } from "./errors";
import { CLOUD_INPUT_MAX_BYTES, parseRunFiles, promptWithInputFiles, sanitizeFileName } from "./inputs";
import { parseRunOutcome } from "./outcomes";
import { hostsOverlap, parseAllowedHosts } from "./secrets";

// The pure parts of file inputs, outcomes and secret hosts: no database, no provider.
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

function codeOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (isCloudAgentsError(error)) return error.code;
    throw error;
  }
  return "ok";
}

describe("parseRunFiles", () => {
  test("decodes base64 and base64url, keeps the media type, and returns nothing for no files", () => {
    expect(parseRunFiles(undefined)).toEqual([]);
    expect(parseRunFiles(null)).toEqual([]);
    const files = parseRunFiles([
      { name: "data.csv", contentBase64: b64("a,b\n1,2\n"), mimeType: "Text/CSV" },
      { name: "notes.txt", contentBase64: Buffer.from([0xfb, 0xff, 0xfe]).toString("base64url") },
    ]);
    expect(files.map((file) => ({ name: file.name, mimeType: file.mimeType, text: Buffer.from(file.bytes).toString("latin1") }))).toEqual([
      { name: "data.csv", mimeType: "text/csv", text: "a,b\n1,2\n" },
      { name: "notes.txt", mimeType: null, text: Buffer.from([0xfb, 0xff, 0xfe]).toString("latin1") },
    ]);
  });

  test("sanitizes names and makes them unique, ignoring case", () => {
    const files = parseRunFiles([
      { name: "../../etc/Relatório final.pdf", contentBase64: b64("x") },
      { name: "relatorio_final.pdf", contentBase64: b64("y") },
      { name: "C:\\Users\\ana\\.env", contentBase64: b64("z") },
      { name: "Relatorio_final.pdf", contentBase64: b64("w") },
    ]);
    expect(files.map((file) => file.name)).toEqual(["Relatorio_final.pdf", "relatorio_final-2.pdf", "env", "Relatorio_final-3.pdf"]);
  });

  test("refuses bad shapes, unknown keys, bad base64, empty files, too many and too large", () => {
    expect(codeOf(() => parseRunFiles("data.csv"))).toBe("validation_failed");
    expect(codeOf(() => parseRunFiles([{ name: "a.txt" }]))).toBe("validation_failed");
    expect(codeOf(() => parseRunFiles([{ name: "", contentBase64: b64("x") }]))).toBe("validation_failed");
    expect(codeOf(() => parseRunFiles([{ name: "a.txt", contentBase64: b64("x"), path: "/etc" }]))).toBe("validation_failed");
    expect(codeOf(() => parseRunFiles([{ name: "a.txt", contentBase64: "not base64!" }]))).toBe("validation_failed");
    expect(codeOf(() => parseRunFiles([{ name: "a.txt", contentBase64: "" }]))).toBe("validation_failed");
    expect(codeOf(() => parseRunFiles([{ name: "a.txt", contentBase64: b64("x"), mimeType: "text" }]))).toBe("validation_failed");
    const eleven = Array.from({ length: 11 }, (_, index) => ({ name: `f${index}.txt`, contentBase64: b64("x") }));
    expect(codeOf(() => parseRunFiles(eleven))).toBe("validation_failed");
    expect(parseRunFiles(eleven.slice(0, 10))).toHaveLength(10);
    const half = Buffer.alloc(CLOUD_INPUT_MAX_BYTES / 2, 1).toString("base64");
    expect(parseRunFiles([{ name: "a.bin", contentBase64: half }, { name: "b.bin", contentBase64: half }])).toHaveLength(2);
    const over = Buffer.alloc(CLOUD_INPUT_MAX_BYTES / 2 + 1, 1).toString("base64");
    expect(codeOf(() => parseRunFiles([{ name: "a.bin", contentBase64: half }, { name: "b.bin", contentBase64: over }]))).toBe("validation_failed");
    expect(codeOf(() => parseRunFiles([{ name: "a.bin", contentBase64: "A".repeat(8 * 1024 * 1024) }]))).toBe("validation_failed");
  });

  test("sanitizeFileName keeps one safe segment and the extension when shortened", () => {
    expect(sanitizeFileName("...hidden")).toBe("hidden");
    expect(sanitizeFileName("$(rm -rf).sh")).toBe("rm_-rf_.sh");
    expect(sanitizeFileName("///")).toBe("file");
    const long = sanitizeFileName(`${"a".repeat(300)}.xlsx`);
    expect(long).toHaveLength(120);
    expect(long.endsWith(".xlsx")).toBe(true);
  });

  test("the prompt lists the mounted files", () => {
    expect(promptWithInputFiles("Summarize.", [])).toBe("Summarize.");
    expect(promptWithInputFiles("Summarize.", [{ fileId: "file_1", name: "data.csv", size: 8 }])).toBe(
      "Summarize.\n\nFiles sent with this request, read-only:\n- /mnt/session/inputs/data.csv (8 bytes)",
    );
  });
});

describe("parseRunOutcome", () => {
  const config = (outcome: CloudAgentConfig["outcome"]) => ({ outcome }) as CloudAgentConfig;

  test("the body wins, the definition fills in, none without either", () => {
    expect(parseRunOutcome(undefined, config(null))).toBeNull();
    expect(parseRunOutcome(undefined, config({ rubric: "Def", maxIterations: 4 }))).toEqual({ rubric: "Def", maxIterations: 4 });
    expect(parseRunOutcome({ rubric: " Body ", maxIterations: 2 }, config({ rubric: "Def", maxIterations: 4 }))).toEqual({ rubric: "Body", maxIterations: 2 });
    // No maxIterations in the body: the definition's, else 3.
    expect(parseRunOutcome({ rubric: "Body" }, config({ rubric: "Def", maxIterations: 4 }))).toEqual({ rubric: "Body", maxIterations: 4 });
    expect(parseRunOutcome({ rubric: "Body" }, config(null))).toEqual({ rubric: "Body", maxIterations: 3 });
  });

  test("refuses a long rubric, an iteration count out of 1-5 and unknown keys", () => {
    expect(codeOf(() => parseRunOutcome({ rubric: "x".repeat(8001) }, config(null)))).toBe("validation_failed");
    expect(codeOf(() => parseRunOutcome({ rubric: "x".repeat(8000) }, config(null)))).toBe("ok");
    expect(codeOf(() => parseRunOutcome({ rubric: "x", maxIterations: 6 }, config(null)))).toBe("validation_failed");
    expect(codeOf(() => parseRunOutcome({ rubric: "x", maxIterations: 0 }, config(null)))).toBe("validation_failed");
    expect(codeOf(() => parseRunOutcome({ rubric: "" }, config(null)))).toBe("validation_failed");
    expect(codeOf(() => parseRunOutcome({ rubric: "x", grader: "me" }, config(null)))).toBe("validation_failed");
    expect(codeOf(() => parseRunOutcome("be good", config(null)))).toBe("validation_failed");
  });
});

describe("secret hosts", () => {
  test("hostnames and wildcards, lowercase, unique, 1 to 10", () => {
    expect(parseAllowedHosts([" API.Example.com ", "*.acme.dev", "api.example.com"])).toEqual(["api.example.com", "*.acme.dev"]);
    for (const bad of [[], ["https://api.example.com"], ["api.example.com/v1"], ["localhost"], ["*.*.example.com"], ["api.example.com:443"]]) {
      expect(codeOf(() => parseAllowedHosts(bad))).toBe("validation_failed");
    }
    expect(codeOf(() => parseAllowedHosts(Array.from({ length: 11 }, (_, index) => `h${index}.example.com`)))).toBe("validation_failed");
  });

  test("overlap between environment hosts and secret hosts", () => {
    expect(hostsOverlap("api.example.com", "api.example.com")).toBe(true);
    expect(hostsOverlap("*.example.com", "api.example.com")).toBe(true);
    expect(hostsOverlap("api.example.com", "*.example.com")).toBe(true);
    expect(hostsOverlap("*.example.com", "*.api.example.com")).toBe(true);
    expect(hostsOverlap("example.com", "api.example.com")).toBe(false);
    expect(hostsOverlap("*.example.com", "api.example.org")).toBe(false);
    expect(hostsOverlap("badexample.com", "*.example.com")).toBe(false);
  });
});
