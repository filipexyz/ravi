// Why the ratchet may leave `isTurnHeldBelowAgent` and `isActorBreakGlassLimited*` out of the "turn marks" pattern (1b-3a):
// outside the permission source those names appear only as CONSUMPTION of the source's answer, an import from
// `source/hold.js` and a call, never as a field read, a local definition or a re-export. If this test fails, a file started
// to answer "is this turn held?" by itself under one of those names, and the ratchet would no longer see it: count it again
// or move it behind the source, never relax this test.
import { describe, expect, it } from "bun:test";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const NAMES = /\b(isTurnHeldBelowAgent|isActorBreakGlassLimited\w*)\b/g;

function productionFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git") continue;
    const full = join(dir, entry);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      productionFiles(full, out);
      continue;
    }
    const rel = relative(ROOT, full).split(sep).join("/");
    if (!rel.endsWith(".ts") || rel.endsWith(".test.ts") || rel.endsWith(".d.ts")) continue;
    if (rel.startsWith("src/test/") || rel.startsWith("src/permissions/source/")) continue;
    out.push(rel);
  }
  return out;
}

/** The names a file imports from `source/hold.js`, whatever the relative path. */
function importedFromHold(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["'][^"']*source\/hold\.js["']/g)) {
    for (const part of match[1]!.split(",")) {
      const name = part
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]!
        .trim();
      if (name) names.add(name);
    }
  }
  return names;
}

describe("asking the source whether a turn is held is the only way those names appear outside it", () => {
  const files = productionFiles(join(ROOT, "src"));

  it("scans the production tree, and finds the consumers", () => {
    expect(files.length).toBeGreaterThan(500);
    const consumers = files.filter((file) => NAMES.test(readFileSync(join(ROOT, file), "utf8")));
    NAMES.lastIndex = 0;
    expect(consumers.length).toBeGreaterThan(5);
  });

  it("every use is a call of a name imported from source/hold.js; none defines, re-exports or reads it as a field", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(ROOT, file), "utf8");
      const lines = text.split("\n");
      const imported = importedFromHold(text);
      lines.forEach((line, index) => {
        for (const match of line.matchAll(NAMES)) {
          const name = match[1]!;
          const where = `${file}:${index + 1} ${line.trim()}`;
          const importLine = /^\s*(import\b|[A-Za-z_$][\w$]*,?\s*$|type\s+[A-Za-z_$][\w$]*,?\s*$|\}\s+from\b)/.test(
            line,
          );
          if (importLine) {
            if (!imported.has(name)) offenders.push(`imported from somewhere else: ${where}`);
            continue;
          }
          if (/\b(function|const|let|var)\s+/.test(line.slice(0, match.index! + name.length)) && !line.includes("(")) {
            offenders.push(`defined here: ${where}`);
            continue;
          }
          if (/\bfunction\s+/.test(line.slice(0, match.index!))) offenders.push(`defined here: ${where}`);
          else if (/\bexport\b/.test(line)) offenders.push(`re-exported here: ${where}`);
          else if (line[match.index! - 1] === ".") offenders.push(`read as a field: ${where}`);
          else if (!imported.has(name)) offenders.push(`not imported from the source: ${where}`);
          else if (!/^\s*\(/.test(line.slice(match.index! + name.length))) offenders.push(`not a call: ${where}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
