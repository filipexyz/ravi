import { describe, expect, test } from "bun:test";

import { htmlToDisplayText, stripRawTextElements, stripTags } from "./html-raw-text";

describe("stripRawTextElements", () => {
  test("removes script and style elements, closing tags with spaces or attributes too", () => {
    expect(stripRawTextElements("a<script>x</script>b<style>y</STYLE >c<script>z</script foo>d", ["style", "script"]))
      .toBe("a b c d");
  });

  test("keeps elements whose name only starts with the tag name", () => {
    expect(stripRawTextElements("<p>Hi</p><style-guide>Important</style-guide>", ["style"])).toBe(
      "<p>Hi</p><style-guide>Important</style-guide>",
    );
  });

  test("an element without a closing tag stays as text", () => {
    expect(stripRawTextElements("keep<script>still here", ["script"])).toBe("keep<script>still here");
    expect(stripRawTextElements('<p title="<script">visible</p>', ["script"])).toBe('<p title="<script">visible</p>');
  });

  test("characters that lengthen under toLowerCase do not shift the cut", () => {
    const prefix = "İ".repeat(40);
    expect(stripRawTextElements(`${prefix}<script>SECRET</script>VISIBLE`, ["script"])).toBe(`${prefix} VISIBLE`);
    expect(stripRawTextElements("İİİ<SCRIPT>x</SCRIPT>after", ["script"])).toBe("İİİ after");
  });

  test("stays linear on many openings without a closing tag", () => {
    const input = "<script>".repeat(50_000);
    const started = performance.now();
    expect(stripRawTextElements(input, ["script"])).toBe(input);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("stripTags", () => {
  test("removes tags and keeps a '<' that does not start one", () => {
    expect(stripTags("a<b>c")).toBe("a c");
    expect(stripTags("<p>1</p><br/>2")).toBe(" 1  2");
    expect(stripTags("<!-- c --><?x?>t")).toBe("  t");
    expect(stripTags("safe < FLAGGED</p>")).toBe("safe < FLAGGED ");
    expect(stripTags("<>x")).toBe("<>x");
    expect(stripTags("a< >b")).toBe("a< >b");
    expect(stripTags("x <tag-without-end")).toBe("x <tag-without-end");
  });

  test("stays linear on many '<' without a later '>'", () => {
    const input = "<".repeat(200_000);
    const started = performance.now();
    expect(stripTags(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("htmlToDisplayText", () => {
  test("decodes &amp; last, so an escaped entity stays escaped", () => {
    expect(htmlToDisplayText("<p>a &amp;lt;b&amp;gt; c</p>")).toBe("a &lt;b&gt; c");
  });

  test("drops script and style bodies and keeps the rest", () => {
    expect(htmlToDisplayText("<style>.x{}</style><p>Hello</p><script>alert(1)</script ><p>there</p>")).toBe(
      "Hello\n  there",
    );
  });

  test("returns null for an empty result", () => {
    expect(htmlToDisplayText("<p> </p>")).toBeNull();
    expect(htmlToDisplayText(null)).toBeNull();
  });
});
