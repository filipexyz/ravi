import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

// The registry's spec names every operation it holds: each id of `operations-parity.fixture.json` (the full list, whatever
// the distribution composes) appears in `.ravi/specs/console/operations/SPEC.md`, written out or in its `a.b.c|d` short form,
// and the "Out on purpose" list of rule 12 names none of them.

const ROOT = process.cwd();
const SPEC = readFileSync(join(ROOT, ".ravi/specs/console/operations/SPEC.md"), "utf8");
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "src/server/console/operations/operations-parity.fixture.json"), "utf8")) as {
  definitions: Array<{ id: string }>;
};

/** Every operation id a text names in backticks: `ravi.bases.views.describe|query|rows.get` names three. */
function namedIds(text: string): Set<string> {
  const ids = new Set<string>();
  for (const [, token] of text.matchAll(/`(ravi\.[a-z0-9_.|]+)`/g)) {
    const [first, ...rest] = token!.split("|");
    ids.add(first!);
    const prefix = first!.slice(0, first!.lastIndexOf(".") + 1);
    for (const alternative of rest) ids.add(`${prefix}${alternative}`);
  }
  return ids;
}

describe("operations SPEC and the registry agree", () => {
  test("the short form expands as the spec writes it", () => {
    expect([...namedIds("`ravi.bases.views.describe|query|rows.get` and `ravi.pages.ship`")]).toEqual([
      "ravi.bases.views.describe",
      "ravi.bases.views.query",
      "ravi.bases.views.rows.get",
      "ravi.pages.ship",
    ]);
  });

  test("every operation of the fixture is named in the spec", () => {
    const named = namedIds(SPEC);
    const missing = FIXTURE.definitions.map((definition) => definition.id).filter((id) => !named.has(id));
    expect(missing).toEqual([]);
  });

  test("the Out on purpose list names no operation of the fixture", () => {
    const start = SPEC.indexOf("- Out on purpose:");
    expect(start).toBeGreaterThan(0);
    const end = SPEC.indexOf("\n13.", start);
    const outOnPurpose = SPEC.slice(start, end);
    const ids = new Set(FIXTURE.definitions.map((definition) => definition.id));
    // Named only to point at what is in instead (`ravi.bases.rows.agent_fill` fills one agent value).
    const pointers = new Set(["ravi.bases.rows.agent_fill"]);
    const conflicting = [...namedIds(outOnPurpose)].filter((id) => ids.has(id) && !pointers.has(id));
    expect(conflicting).toEqual([]);
    // What is in no longer appears as out.
    expect(outOnPurpose).not.toMatch(/Out on purpose: mail,|\(inbox,/);
  });
});
