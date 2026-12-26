import { describe, expect, test } from "bun:test";

import { suggestConsoleSlug } from "@/lib/console/slugs";
import { normalizePageSiteRef } from "@/server/admin/page-site-ref";
import { normalizeTags } from "@/server/console/feedback-tags";
import { knowledgeRawSourceObjectKey } from "@/server/console/knowledge/raw-source-storage";
import { validateRoutePath } from "@/server/console/pages/policy";

// Each caller of trim-runs, with an input that made the old regex quadratic (a long run not at the edge).
const LIMIT_MS = 1_000;

function timed<T>(run: () => T): T {
  const started = performance.now();
  const result = run();
  expect(performance.now() - started).toBeLessThan(LIMIT_MS);
  return result;
}

describe("trim-runs callers", () => {
  test("suggestConsoleSlug keeps its output and stays linear", () => {
    expect(suggestConsoleSlug("--Olá, Mundo!--")).toBe("ola-mundo");
    expect(suggestConsoleSlug("abc-def", 4)).toBe("abc");
    const input = `a${" ".repeat(100_000)}!b`;
    expect(timed(() => suggestConsoleSlug(input))).toBe("a-b");
  });

  test("normalizePageSiteRef keeps its output and stays linear", () => {
    expect(normalizePageSiteRef("Demo.ravi.page").slug).toBe("demo");
    expect(normalizePageSiteRef("bad host///").hostname).toBe("bad host.ravi.page");
    const input = `bad host${"/".repeat(100_000)}x`;
    expect(timed(() => normalizePageSiteRef(input)).slug).toBe(input.toLowerCase());
  });

  test("feedback tags keep their output and stay linear", () => {
    expect(normalizeTags(["--Bug Report--", "ok"])).toEqual(["bug-report", "ok"]);
    const input = `a${"-".repeat(100_000)}b`;
    expect(timed(() => normalizeTags([input]))).toEqual([input.slice(0, 40)]);
  });

  test("raw source filenames keep their output and stay linear", () => {
    const key = (filename: string) =>
      knowledgeRawSourceObjectKey({ documentId: "d", filename, organizationId: "o", projectId: "p", sha256: "s", sourceId: "x" });
    expect(key("../--notes--.md")).toMatch(/\/notes--\.md$/);
    const input = `a${"-".repeat(100_000)}b.md`;
    expect(timed(() => key(input))).toMatch(/\/a-+$/);
  });

  test("validateRoutePath keeps its output and stays linear", () => {
    const run = (path: string) => validateRoutePath(path);
    expect(run("/docs///")).toEqual(run("/docs"));
    const input = `/${"/".repeat(100_000)}x`;
    timed(() => run(input));
  });
});
