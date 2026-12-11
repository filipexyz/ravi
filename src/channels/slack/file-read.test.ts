import { describe, expect, it } from "bun:test";
import {
  canvasHtmlToText,
  isSlackFileDownloadUrl,
  explainSlackFileReadError,
  isSlackCanvas,
  isTextualSlackFile,
  parseSlackFileRef,
} from "./file-read.js";

describe("parseSlackFileRef", () => {
  it("accepts a bare file ID and slack.com /docs/ and /files/ links", () => {
    expect(parseSlackFileRef(" F0CRQ1S0422 ")).toBe("F0CRQ1S0422");
    expect(parseSlackFileRef("https://rbbt.slack.com/docs/T0B9FP1H2JE/F0CRQ1S0422")).toBe("F0CRQ1S0422");
    expect(parseSlackFileRef("https://rbbt.slack.com/files/U0BAA2B1LTS/F0CPM4NNB1S/audio.m4a")).toBe("F0CPM4NNB1S");
    expect(parseSlackFileRef("https://slack.com/docs/T1/F0CRQ1S0422")).toBe("F0CRQ1S0422");
  });

  it("rejects other hosts, plain http, look-alike hosts and non-file IDs", () => {
    expect(parseSlackFileRef("https://evil.example/docs/T1/F0CRQ1S0422")).toBeNull();
    expect(parseSlackFileRef("https://slack.com.evil.example/docs/T1/F0CRQ1S0422")).toBeNull();
    expect(parseSlackFileRef("https://evilslack.com/docs/T1/F0CRQ1S0422")).toBeNull();
    expect(parseSlackFileRef("http://rbbt.slack.com/docs/T1/F0CRQ1S0422")).toBeNull();
    expect(parseSlackFileRef("C0CQZLPADS6")).toBeNull();
    expect(parseSlackFileRef("https://rbbt.slack.com/archives/C0CQZLPADS6/p1797009814174229")).toBeNull();
  });
});

describe("file kind", () => {
  it("treats quip/canvas as canvas and text-like files as text, PDFs and images as binary", () => {
    expect(isSlackCanvas({ filetype: "quip" })).toBe(true);
    expect(isSlackCanvas({ filetype: "canvas" })).toBe(true);
    expect(isSlackCanvas({ filetype: "pdf" })).toBe(false);
    expect(isTextualSlackFile({ filetype: "quip" })).toBe(true);
    expect(isTextualSlackFile({ mimetype: "text/plain; charset=utf-8" })).toBe(true);
    expect(isTextualSlackFile({ mimetype: "application/json" })).toBe(true);
    expect(isTextualSlackFile({ filetype: "markdown" })).toBe(true);
    expect(isTextualSlackFile({ mimetype: "application/pdf", filetype: "pdf" })).toBe(false);
    expect(isTextualSlackFile({ mimetype: "image/png", filetype: "png" })).toBe(false);
  });
});

describe("canvasHtmlToText", () => {
  it("keeps block breaks and list items, drops tags, scripts and styles, decodes entities", () => {
    const html =
      "<h1>Projeto</h1><p>Linha&nbsp;um<br>linha dois</p><ul><li>a &lt;b&gt;</li><li>&#233;&#x21;</li></ul><script>alert(1)</script><style>p{}</style>";
    expect(canvasHtmlToText(html)).toBe("Projeto\nLinha um\nlinha dois\n\n- a <b>\n- é!");
  });
});

describe("explainSlackFileReadError", () => {
  it("names the scope and the admin for missing_scope, and the bot's view for file_not_found", () => {
    const scope = explainSlackFileReadError("missing_scope");
    expect(scope?.code).toBe("SLACK_MISSING_SCOPE");
    expect(scope?.message).toContain("files:read");
    expect(scope?.suggestedAction).toContain("admin do workspace");
    expect(scope?.suggestedAction).toContain("o agente não instala escopo");
    expect(explainSlackFileReadError("file_not_found")?.code).toBe("SLACK_FILE_NOT_FOUND");
    expect(explainSlackFileReadError("file_deleted")?.code).toBe("SLACK_FILE_NOT_FOUND");
    expect(explainSlackFileReadError("ratelimited")).toBeNull();
  });
});

describe("isSlackFileDownloadUrl", () => {
  it("accepts only https on files.slack.com, with no credentials or port in the URL", () => {
    expect(isSlackFileDownloadUrl("https://files.slack.com/files-pri/T1-F1/a.txt")).toBe(true);
    expect(isSlackFileDownloadUrl("https://FILES.slack.com/files-pri/T1-F1/a.txt")).toBe(true);
    expect(isSlackFileDownloadUrl("http://files.slack.com/files-pri/T1-F1/a.txt")).toBe(false);
    expect(isSlackFileDownloadUrl("https://files.slack.com.evil.example/a")).toBe(false);
    expect(isSlackFileDownloadUrl("https://evil.example/files.slack.com/a")).toBe(false);
    expect(isSlackFileDownloadUrl("https://user:pw@files.slack.com/a")).toBe(false);
    expect(isSlackFileDownloadUrl("https://files.slack.com:8443/a")).toBe(false);
    expect(isSlackFileDownloadUrl("https://rbbt.slack.com/files/U1/F1/a")).toBe(false);
    expect(isSlackFileDownloadUrl("not a url")).toBe(false);
  });
});

describe("canvasHtmlToText tables", () => {
  it("keeps adjacent cells apart and each row on its own line", () => {
    expect(canvasHtmlToText("<table><tr><td>Produto</td><td>10</td></tr><tr><th>A</th><th>B</th></tr></table>")).toBe(
      "Produto\t10\nA\tB",
    );
  });
});
