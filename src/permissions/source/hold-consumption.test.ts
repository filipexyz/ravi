// Why the ratchet may leave the source's "is this turn held?" answers out of the "turn marks" pattern (1b-3a): outside the
// permission source those names appear only as CONSUMPTION of the answer, an import from `source/hold.js` and a call, never
// as a field read, a local definition, a re-export or a value passed around. If the real-tree test fails, a file started to
// answer "is this turn held?" by itself under one of those names, and the ratchet would no longer see it: count it again or
// move it behind the source, never relax this test. Each way of escaping the scan has a probe below that must be refused.
import { describe, expect, it } from "bun:test";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
// The suffix is allowed on every name, so `isTurnHeldBelowAgentFromMetadata` is the same thing as `isTurnHeldBelowAgent`.
const NAME_SOURCE =
  "\\b(isTurnHeldBelowAgent\\w*|isActorBreakGlassLimited\\w*|isRelayHeldBelowAgent\\w*|confinedToSessionWorkspace\\w*)\\b";
const HAS_NAME = new RegExp(NAME_SOURCE);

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

/** The names a file imports from `source/hold.js`, whatever the relative path and however many lines the import takes. */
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

/** The local names a file gives to the source's answers (`import { isTurnHeldBelowAgent as held }`). */
function aliasesFromHold(text: string): Set<string> {
  const aliases = new Set<string>();
  for (const match of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["'][^"']*source\/hold\.js["']/g)) {
    for (const part of match[1]!.split(",")) {
      const alias = part
        .trim()
        .split(/\s+as\s+/)[1]
        ?.trim();
      if (alias) aliases.add(alias);
    }
  }
  return aliases;
}

/** Every use of the names in the given files that is not an import from the source followed by a call. */
export function findOffenders(files: Readonly<Record<string, string>>): string[] {
  const offenders: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    const imported = importedFromHold(text);
    const aliases = aliasesFromHold(text);
    let block: "import" | "export" | null = null;
    text.split("\n").forEach((line, index) => {
      const where = `${file}:${index + 1} ${line.trim()}`;
      // Which statement this line belongs to: an `import {` or an `export {` list that closes on a later line.
      const opensImport = /^\s*import\b/.test(line);
      const opensExport = /^\s*export\s+(type\s+)?\{/.test(line);
      const inImport = block === "import" || opensImport;
      const inExport = block === "export" || opensExport;
      const closes = /\}\s*(from\b|;|$)/.test(line) || /\bfrom\s+["']/.test(line);
      if (opensImport && !/\bfrom\s+["']/.test(line)) block = "import";
      else if (opensExport && !/\}/.test(line)) block = "export";
      else if (block && closes) block = null;
      if (!inImport && !inExport) {
        for (const alias of aliases) {
          for (const use of line.matchAll(new RegExp(`\\b${alias}\\b`, "g"))) {
            const after = line.slice(use.index! + alias.length);
            const before = line.slice(0, use.index!);
            if (!/^\s*\(/.test(after) && !before.endsWith(".")) offenders.push(`alias not a call: ${where}`);
          }
        }
      }
      for (const match of line.matchAll(new RegExp(NAME_SOURCE, "g"))) {
        const name = match[1]!;
        const before = line.slice(0, match.index!);
        const after = line.slice(match.index! + name.length);
        if (inExport) {
          offenders.push(`re-exported here: ${where}`);
        } else if (inImport) {
          if (!imported.has(name)) offenders.push(`imported from somewhere else: ${where}`);
        } else if (/\b(function|const|let|var|class)\s+$/.test(before)) {
          offenders.push(`defined here: ${where}`);
        } else if (/^\s*:/.test(after) && !/\?\s*[^:]*$/.test(before)) {
          offenders.push(`defined here (a property): ${where}`);
        } else if (/\bexport\s+default\s+$/.test(before)) {
          offenders.push(`re-exported here: ${where}`);
        } else if (before.endsWith(".")) {
          offenders.push(`read as a field: ${where}`);
        } else if (!imported.has(name)) {
          offenders.push(`not imported from the source: ${where}`);
        } else if (!/^\s*\(/.test(after)) {
          offenders.push(`not a call: ${where}`);
        }
      }
    });
  }
  return offenders;
}

const HOLD_IMPORT = 'import { isTurnHeldBelowAgent } from "../permissions/source/hold.js";\n';

describe("asking the source whether a turn is held is the only way those names appear outside it", () => {
  const files = productionFiles(join(ROOT, "src"));

  it("scans the production tree, and finds the consumers", () => {
    expect(files.length).toBeGreaterThan(500);
    const consumers = files.filter((file) => HAS_NAME.test(readFileSync(join(ROOT, file), "utf8")));
    expect(consumers.length).toBeGreaterThan(5);
  });

  it("every use is a call of a name imported from source/hold.js; none defines, re-exports, passes or reads it as a field", () => {
    const tree = Object.fromEntries(files.map((file) => [file, readFileSync(join(ROOT, file), "utf8")]));
    expect(findOffenders(tree)).toEqual([]);
  });
});

describe("the scan refuses every way a file could answer under those names itself (one probe each)", () => {
  const refused = (body: string, expected: RegExp) => {
    const offenders = findOffenders({ "src/probe.ts": body });
    expect(offenders.length, body).toBeGreaterThan(0);
    expect(offenders.join("\n")).toMatch(expected);
  };

  it("accepts what the rule asks: an import from the source, then a call", () => {
    expect(
      findOffenders({ "src/ok.ts": `${HOLD_IMPORT}export const f = (c: unknown) => isTurnHeldBelowAgent(c);\n` }),
    ).toEqual([]);
    expect(
      findOffenders({
        "src/ok-multiline.ts":
          'import {\n  isActorBreakGlassLimitedContext,\n  isRelayHeldBelowAgent,\n} from "../permissions/source/hold.js";\nconst x = isRelayHeldBelowAgent(m) || isActorBreakGlassLimitedContext(c);\n',
      }),
    ).toEqual([]);
    expect(
      findOffenders({
        "src/ok-alias.ts":
          'import { isTurnHeldBelowAgent as held } from "../permissions/source/hold.js";\nconst x = held(ctx);\n',
      }),
    ).toEqual([]);
  });

  it("refuses a local definition, whatever suffix the name carries (the suffix is allowed on every name)", () => {
    refused(
      "export function isTurnHeldBelowAgent(c: any) { return c.metadata.relayNarrowing === true; }\n",
      /defined here/,
    );
    refused(
      "function isTurnHeldBelowAgentFromMetadata(c: any) { return c.metadata.relayNarrowing; }\n",
      /defined here/,
    );
    refused("const isActorBreakGlassLimitedByTag = (c: any) => c.metadata.actorBreakGlassWithheld;\n", /defined here/);
    refused("const isRelayHeldBelowAgentLocally = (m: any) => m.relayNarrowing;\n", /defined here/);
  });

  it("refuses a re-export, on one line or across several", () => {
    refused(`${HOLD_IMPORT}export { isTurnHeldBelowAgent };\n`, /re-exported/);
    refused(`${HOLD_IMPORT}export {\n  isTurnHeldBelowAgent,\n};\n`, /re-exported/);
    refused(`${HOLD_IMPORT}export {\n  other,\n  isTurnHeldBelowAgent as held,\n} from "x";\n`, /re-exported/);
    refused(`${HOLD_IMPORT}export const held = isTurnHeldBelowAgent;\n`, /not a call/);
    refused(`${HOLD_IMPORT}export default isTurnHeldBelowAgent;\n`, /re-exported/);
  });

  it("refuses the answer used as a value instead of called, alone on a line or passed along", () => {
    refused(`${HOLD_IMPORT}const checks = [\n  isTurnHeldBelowAgent,\n];\n`, /not a call/);
    refused(`${HOLD_IMPORT}const held = contexts.filter(isTurnHeldBelowAgent);\n`, /not a call/);
    refused(`${HOLD_IMPORT}const f = isTurnHeldBelowAgent;\n`, /not a call/);
    // An alias of the source's answer is the same answer: used as a value it escapes by another name.
    refused(
      'import { isTurnHeldBelowAgent as held } from "../permissions/source/hold.js";\nconst held2 = contexts.filter(held);\n',
      /alias/,
    );
  });

  it("refuses a field read, a property definition and a name that does not come from the source", () => {
    refused("const held = options.isTurnHeldBelowAgent(c);\n", /read as a field/);
    refused(`${HOLD_IMPORT}const o = { isTurnHeldBelowAgent: (c: any) => c.metadata.relayNarrowing };\n`, /property/);
    refused('import { isTurnHeldBelowAgent } from "./my-own.js";\nisTurnHeldBelowAgent(c);\n', /somewhere else/);
    refused("isTurnHeldBelowAgent(c);\n", /not imported from the source/);
  });

  it("gives the same answer every time: the scan keeps no state between files or runs", () => {
    // A global regex used with `.test` remembers where it stopped: the second file would be read from the middle.
    const probe = {
      "src/a.ts": "function isTurnHeldBelowAgentX() {}\n",
      "src/b.ts": "function isTurnHeldBelowAgentY() {}\n",
    };
    expect(findOffenders(probe)).toHaveLength(2);
    expect(findOffenders(probe)).toHaveLength(2);
    expect(HAS_NAME.test("isTurnHeldBelowAgent")).toBe(true);
    expect(HAS_NAME.test("isTurnHeldBelowAgent")).toBe(true);
  });
});
