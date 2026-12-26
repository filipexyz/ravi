import { describe, expect, test } from "bun:test";

import { extractPageText } from "./read-extract";

describe("link text escaping", () => {
  test("a backslash at the end of the link text cannot escape the closing bracket", () => {
    const extraction = extractPageText({
      baseUrl: "https://demo.servico.example.test/",
      path: "index.html",
      source: `<html><body><p><a href="https://docs.example.test/">C:\\</a></p></body></html>`,
    });
    expect(extraction.markdown).toContain("[C:\\\\](https://docs.example.test/)");
  });

  test("brackets in the link text stay escaped", () => {
    const extraction = extractPageText({
      baseUrl: "https://demo.servico.example.test/",
      path: "index.html",
      source: `<html><body><p><a href="https://docs.example.test/">a [b] c</a></p></body></html>`,
    });
    expect(extraction.markdown).toContain("[a \\[b\\] c](https://docs.example.test/)");
  });
});

describe("code spans inside link text", () => {
  test("a backslash inside a code span is not doubled", () => {
    const extraction = extractPageText({
      baseUrl: "https://demo.servico.example.test/",
      path: "index.html",
      source: `<html><body><p><a href="https://docs.example.test/"><code>C:\\tmp</code></a></p></body></html>`,
    });
    expect(extraction.markdown).toContain("[`C:\\tmp`](https://docs.example.test/)");
  });
});

describe("consecutive backslashes in a code span inside link text", () => {
  test("are kept as they are", () => {
    const extraction = extractPageText({
      baseUrl: "https://demo.servico.example.test/",
      path: "index.html",
      source: `<html><body><p><a href="https://docs.example.test/"><code>C:\\\\tmp</code> and x\\\\</a></p></body></html>`,
    });
    expect(extraction.markdown).toContain("[`C:\\\\tmp` and x\\\\\\\\](https://docs.example.test/)");
  });
});

describe("stray backticks in link text", () => {
  test("cannot hide a closing bracket from the escape", () => {
    const extraction = extractPageText({
      baseUrl: "https://demo.servico.example.test/",
      path: "index.html",
      source:
        "<html><body><p><a href=\"https://real.example.test/\">`](https://evil.example.test)``</a></p></body></html>",
    });
    expect(extraction.markdown).toContain("[\\`\\](https://evil.example.test)\\`\\`](https://real.example.test/)");
    expect(extraction.markdown).not.toContain("[`](https://evil.example.test)");
  });
});

describe("nested links", () => {
  const page = (depth: number) =>
    // htmlparser2 closes an <a> when another <a> opens directly inside it, but keeps the nesting through a <span>.
    `<html><body><p>${'<a href="https://docs.example.test/x"><span>'.repeat(depth)}deep${"</span></a>".repeat(depth)}</p></body></html>`;

  for (const depth of [1, 16, 30, 40]) {
    test(`render each level once (depth ${depth})`, () => {
      const started = performance.now();
      const extraction = extractPageText({ baseUrl: "https://demo.servico.example.test/", path: "index.html", source: page(depth) });
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(extraction.markdown).toContain("[deep](https://docs.example.test/x)");
    });
  }
});

describe("attribute values inside link text", () => {
  const read = (inner: string) =>
    extractPageText({
      baseUrl: "https://demo.servico.example.test/",
      path: "index.html",
      source: `<html><body><p><a href="https://real.example.test/">${inner}</a></p></body></html>`,
    }).markdown;

  test("an image alt cannot close the link", () => {
    const markdown = read('<img alt="x](https://evil.example.test) y">');
    expect(markdown).toContain("[[image: x\\](https://evil.example.test) y]](https://real.example.test/)");
  });

  test("a button aria-label cannot close the link", () => {
    const markdown = read('<button aria-label="go](https://evil.example.test)"></button>');
    expect(markdown).toContain("go\\](https://evil.example.test)");
    expect(markdown).toContain("](https://real.example.test/)");
  });
});

describe("link list labels", () => {
  test("keep the backslashes of a code span and drop only the escapes", () => {
    const extraction = extractPageText({
      baseUrl: "https://demo.servico.example.test/",
      path: "index.html",
      source: `<html><body><p><a href="https://docs.example.test/"><code>C:\\[name]</code> see [1]</a></p></body></html>`,
    });
    expect(extraction.links[0]).toEqual({ text: "`C:\\[name]` see [1]", url: "https://docs.example.test/" });
  });
});

describe("block content inside link text", () => {
  test("cannot close the link", () => {
    const extraction = extractPageText({
      baseUrl: "https://demo.servico.example.test/",
      path: "index.html",
      source: `<html><body><a href="https://real.example.test/"><div>go](https://evil.example.test)</div></a></body></html>`,
    });
    expect(extraction.markdown).toContain("go\\](https://evil.example.test)");
    expect(extraction.markdown).not.toContain("[go](https://evil.example.test)");
  });
});
