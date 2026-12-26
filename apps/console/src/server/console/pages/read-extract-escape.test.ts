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
