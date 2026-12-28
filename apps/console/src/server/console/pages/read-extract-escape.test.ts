import { describe, expect, test } from "bun:test";

import { extractPageText } from "./read-extract";

const read = (inner: string, href = "https://real.example.test/") =>
  extractPageText({
    baseUrl: "https://demo.servico.example.test/",
    path: "index.html",
    source: `<html><body><a href="${href}">${inner}</a></body></html>`,
  });

// The link text is escaped once as a whole, so whatever it holds ends with the real destination.
const closesAtRealDestination = (markdown: string) => {
  expect(markdown).toContain("](https://real.example.test/)");
  expect(markdown).not.toMatch(/[^\\]\]\(https:\/\/evil\.example\.test\)/);
};

describe("link text escaping", () => {
  test("a bracket in the text cannot close the link", () => {
    const { markdown } = read("x](https://evil.example.test) y");
    expect(markdown).toContain("[x\\](https://evil.example.test) y](https://real.example.test/)");
    closesAtRealDestination(markdown);
  });

  test("a trailing backslash cannot escape the closing bracket", () => {
    expect(read("C:\\").markdown).toContain("[C:\\\\](https://real.example.test/)");
  });

  test("block content inside the link cannot close it", () => {
    for (const inner of [
      "<div>x](https://evil.example.test)</div>",
      "<ul><li>x](https://evil.example.test)</li></ul>",
      "<details><summary>x](https://evil.example.test)</summary></details>",
    ]) {
      closesAtRealDestination(read(inner).markdown);
    }
  });

  test("an attribute value inside the link cannot close it", () => {
    closesAtRealDestination(read('<img alt="x](https://evil.example.test) y">').markdown);
    closesAtRealDestination(read('<button aria-label="go](https://evil.example.test)"></button>').markdown);
  });

  test("stray backticks cannot hide a bracket from the escape", () => {
    closesAtRealDestination(read("`](https://evil.example.test)``").markdown);
  });

  test("the link list keeps the unescaped label, code span included", () => {
    const extraction = read("<code>C:\\[name]</code> see [1]");
    expect(extraction.links[0]).toEqual({ text: "`C:\\[name]` see [1]", url: "https://real.example.test/" });
  });
});

describe("nested links", () => {
  // htmlparser2 closes an <a> when another <a> opens directly inside it, but keeps the nesting through a <span>.
  const page = (depth: number) =>
    `<html><body><p>${'<a href="https://docs.example.test/x"><span>'.repeat(depth)}deep${"</span></a>".repeat(depth)}</p></body></html>`;

  for (const depth of [1, 16, 30, 40]) {
    test(`render each level once (depth ${depth})`, () => {
      const started = performance.now();
      const extraction = extractPageText({ baseUrl: "https://demo.servico.example.test/", path: "index.html", source: page(depth) });
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(extraction.markdown).toContain("deep");
      expect(extraction.markdown).toContain("](https://docs.example.test/x)");
    });
  }
});

describe("full-width forms inside link text", () => {
  test("a full-width bracket or backslash cannot close the link after NFKC", () => {
    closesAtRealDestination(read("x］(https://evil.example.test) y").markdown);
    closesAtRealDestination(read("x＼](https://evil.example.test) y").markdown);
  });
});

describe("a link nested in another", () => {
  test("renders as plain text and enters the link list", () => {
    const extraction = read('<span><a href="https://inner.example.test/">t</a></span>');
    expect(extraction.markdown.split("](").length - 1).toBe(1);
    expect(extraction.links.map((link) => link.url)).toEqual(
      expect.arrayContaining(["https://real.example.test/", "https://inner.example.test/"]),
    );
  });
});
