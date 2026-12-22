/**
 * Reads the JUnit report `bun test --reporter=junit` writes and checks it against what a Console runner expects, so a
 * runner fails on what an exit code alone lets through: a file that did not run, a file that was not asked for, a test
 * skipped or left `todo`, a file with nothing passing.
 *
 * Paths in the report are relative to the directory `bun test` ran from (apps/console); callers pass and get back
 * repository paths (apps/console/...).
 */

export interface JunitCase {
  file: string;
  classname: string;
  name: string;
  status: "passed" | "failed" | "skipped" | "todo";
}

/** A skip the runner accepts, named by file, describe block and test name: one more or one other is refused. */
export interface ExpectedSkip {
  file: string;
  classname: string;
  name: string;
}

function unescape(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}

function attribute(attributes: string, name: string): string | undefined {
  const value = attributes.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
  return value === undefined ? undefined : unescape(value);
}

export function parseJunit(report: string, prefix = "apps/console/"): JunitCase[] {
  const cases: JunitCase[] = [];
  for (const match of report.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attributes = match[1]!;
    const file = attribute(attributes, "file");
    if (!file) throw new Error(`a <testcase> without a file attribute: ${attributes.trim()}`);
    const body = match[2] ?? "";
    const skipped = body.match(/<skipped\b([^>]*)\/?>/);
    const status: JunitCase["status"] = /<failure\b|<error\b/.test(body)
      ? "failed"
      : skipped
        ? attribute(skipped[1] ?? "", "message") === "TODO"
          ? "todo"
          : "skipped"
        : "passed";
    cases.push({
      file: `${prefix}${file.replace(/^\.\//, "")}`,
      classname: attribute(attributes, "classname") ?? "",
      name: attribute(attributes, "name") ?? "",
      status,
    });
  }
  return cases;
}

/**
 * Every problem with a report, empty when it is exactly what was asked for: each expected file reports with at least
 * one passing test and none failing, no file reports that was not asked for, nothing is `todo`, and the skipped tests
 * are exactly `expectedSkips`, each once.
 */
export function junitProblems(cases: JunitCase[], expectedFiles: readonly string[], expectedSkips: readonly ExpectedSkip[] = []): string[] {
  const problems: string[] = [];
  const expected = new Set(expectedFiles);
  const byFile = new Map<string, JunitCase[]>();
  for (const entry of cases) byFile.set(entry.file, [...(byFile.get(entry.file) ?? []), entry]);

  for (const file of [...byFile.keys()].sort()) if (!expected.has(file)) problems.push(`${file} reported but was not asked for`);
  for (const file of expectedFiles) {
    const entries = byFile.get(file) ?? [];
    if (entries.length === 0) {
      problems.push(`${file} did not report any test`);
      continue;
    }
    const count = (status: JunitCase["status"]) => entries.filter((entry) => entry.status === status).length;
    if (count("failed") > 0) problems.push(`${file}: ${count("failed")} failed`);
    if (count("todo") > 0) problems.push(`${file}: ${count("todo")} todo`);
    if (count("passed") === 0) problems.push(`${file}: no test passed`);
  }

  const key = (entry: { file: string; classname: string; name: string }) => `${entry.file} > ${entry.classname} > ${entry.name}`;
  const allowed = new Map(expectedSkips.map((skip) => [key(skip), 0]));
  for (const entry of cases) {
    if (entry.status !== "skipped") continue;
    const id = key(entry);
    if (allowed.has(id)) allowed.set(id, allowed.get(id)! + 1);
    else problems.push(`unexpected skip: ${id}`);
  }
  for (const [id, seen] of allowed) {
    if (seen !== 1) problems.push(`expected skip ${seen === 0 ? "not seen" : `seen ${seen} times`}: ${id}`);
  }
  return problems;
}
