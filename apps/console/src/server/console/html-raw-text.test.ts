import { describe, expect, test } from "bun:test";

import { stripRawTextElements } from "./html-raw-text";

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

  test("an unclosed element runs to the end", () => {
    expect(stripRawTextElements("keep<script>gone", ["script"])).toBe("keep ");
  });

  test("stays linear on many unclosed closing-tag candidates", () => {
    const input = `<script>${"</script ".repeat(50_000)}`;
    const started = performance.now();
    stripRawTextElements(input, ["script"]);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
