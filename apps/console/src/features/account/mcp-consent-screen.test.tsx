import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { WRITE_CONSENT_GROUPS } from "@/server/mcp/scopes";

import { McpConsentScreen } from "./mcp-consent-screen";

// The consent card of `/mcp/authorize` takes every scope's copy from the one catalog (`src/server/mcp/scopes.ts`): the
// write scope as the list of what the writes do, the skills scope with its caution, both naming the requesting app.
// See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Scopes and consent copy).

function show(scopes: string[], clientName = "Claude Code", withheldScopes?: string[], clientHost?: string, clientAddress?: string) {
  const html = renderToStaticMarkup(
    <McpConsentScreen
      actions={<button type="button">Allow</button>}
      bridgeName="Main bridge"
      clientAddress={clientAddress}
      clientHost={clientHost}
      clientName={clientName}
      projectName="Demo"
      redirectUri="https://client.example/callback"
      scopes={scopes}
      withheldScopes={withheldScopes}
    />,
  );
  // The text a person reads, without markup (an inline <bdi> adds no space), React's comment separators or HTML entities for
  // the apostrophes.
  return html
    .replace(/<!-- -->/g, "")
    .replace(/<\/?bdi>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

describe("McpConsentScreen", () => {
  test("the write scope lists every write consent group and the confirmation caution", () => {
    const text = show(["mcp.bridge.connect", "mcp.console.tools.read", "mcp.console.tools.write"]);
    expect(text).toContain("Make these kinds of changes in the Console as you");
    for (const group of WRITE_CONSENT_GROUPS) expect(text).toContain(`${group.label}: ${group.text}`);
    expect(text).toContain("start runs that spend your organization's budget");
    expect(text).toContain("publish pages, public ones included");
    expect(text).toContain("Before each change, Claude Code is asked to show you what will change and to go ahead only if you agree.");
    // The old copy named Bases rows only.
    expect(text).not.toContain("Add or change Bases rows as you");
    expect(text).toContain("mcp.console.tools.write");
  });

  test("the skills scope says what a skill can do, naming the app", () => {
    const text = show(["mcp.bridge.connect", "mcp.console.tools.read", "mcp.console.skills.read"], "Cursor");
    expect(text).toContain("Offer your organization's published Library skills to Cursor as instructions it may follow");
    expect(text).toContain("A skill can tell Cursor to run tools or code.");
    expect(text).toContain("mcp.console.skills.read");
    // No write scope requested, so no write groups shown.
    expect(text).not.toContain("Cloud agents:");
  });

  test("the read scope keeps its copy and an unknown scope is shown as undescribed", () => {
    const text = show(["mcp.console.tools.read", "mcp.console.other"]);
    expect(text).toContain("Use the Console as you: see your projects, Pages and the Bases views you can open");
    expect(text).toContain("A permission this Console doesn't describe yet");
    expect(text).toContain("mcp.console.other");
  });

  test("a scope the bridge withholds is shown apart with the reason, never among what the app gets", () => {
    const text = show(["mcp.bridge.connect", "mcp.console.tools.read"], "Cursor", ["mcp.console.tools.write"]);
    const [gets, rest] = text.split("It will not be able to");
    expect(rest).toBeDefined();
    expect(gets).not.toContain("Make these kinds of changes in the Console as you");
    expect(gets).not.toContain("Cloud agents:");
    expect(rest).toContain("Make changes in the Console");
    expect(rest).toContain("Cursor asked for this, but the bridge Main bridge only allows reading.");
    // Write access to the project turns it on (`project.write`), not only a project admin.
    expect(rest).toContain(
      'A member who can change this project (an owner, admin or developer, or a project admin or developer) can turn on "Allow changes" in the bridge settings',
    );
    expect(rest).not.toContain("A project admin can");
    expect(rest).toContain("mcp.console.tools.write");
  });

  test("with nothing withheld the screen has no such section", () => {
    expect(show(["mcp.console.tools.read"])).not.toContain("It will not be able to");
  });

  test("a client name is rendered as text, never as markup", () => {
    const html = renderToStaticMarkup(
      <McpConsentScreen
        actions={null}
        bridgeName="b"
        clientName={'<img src=x onerror="alert(1)">'}
        projectName="p"
        redirectUri="https://client.example/callback"
        scopes={["mcp.console.skills.read"]}
      />,
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  test("a client name loses its control and format characters and is isolated in <bdi>, so it cannot reorder the copy", () => {
    const props = {
      actions: null,
      bridgeName: "Main bridge",
      projectName: "Demo",
      redirectUri: "https://client.example/callback",
      scopes: ["mcp.console.skills.read"],
    };
    const dcr = renderToStaticMarkup(<McpConsentScreen {...props} clientName={"Claude\u202eedoc\u200b\u2066"} />);
    expect(dcr).not.toMatch(/[\u202e\u200b\u2066]/u);
    expect(dcr).toContain("Allow <bdi>Claudeedoc</bdi> to use Main bridge?");
    expect(dcr).toContain("A skill can tell Claudeedoc to run tools or code.");
    expect(dcr).toContain('<bdi class="block break-all text-ink">Claudeedoc</bdi>');

    const cimd = renderToStaticMarkup(
      <McpConsentScreen {...props} clientHost="claude.ai" clientAddress="https://claude.ai/c.json" clientName={"Claude\u202eedoc"} />,
    );
    expect(cimd).not.toContain("\u202e");
    expect(cimd).toContain("It calls itself <bdi>Claudeedoc</bdi>.");

    const empty = renderToStaticMarkup(<McpConsentScreen {...props} clientName={"\u202e\u2069 "} />);
    expect(empty).toContain("Allow <bdi>MCP Client</bdi> to use Main bridge?");
  });

  test("a dynamically registered client is named by the name it gave, marked as not verified", () => {
    const text = show(["mcp.console.tools.read"], "Claude Desktop");
    expect(text).toContain("Allow Claude Desktop to use Main bridge?");
    expect(text).toContain("App Claude Desktop Name given by the app, not verified.");
    expect(text).not.toContain("read from this address");
  });

  test("a metadata document client is named by its host; its own name is secondary", () => {
    const text = show(
      ["mcp.console.tools.read", "mcp.console.skills.read"],
      "Totally Official Ravi",
      undefined,
      "claude.ai",
      "https://claude.ai/oauth/mcp-client.json",
    );
    expect(text).toContain("Allow claude.ai to use Main bridge?");
    expect(text).toContain("claude.ai is asking to connect to the Main bridge bridge in the Demo project, as you.");
    expect(text).toContain(
      "App https://claude.ai/oauth/mcp-client.json Its description was read from this address, which is all the address vouches for: check that you trust whoever publishes there. It calls itself Totally Official Ravi.",
    );
    // The scope copy names the host too, never the self-given name.
    expect(text).toContain("A skill can tell claude.ai to run tools or code.");
    expect(text).not.toContain("Allow Totally Official Ravi");
    expect(text).not.toContain("not verified");
  });

  test("on a host many people publish under, the App row shows the whole address the document was read from", () => {
    const address = "https://raw.githubusercontent.com/someone/tools/main/claude.json";
    const text = show(["mcp.console.tools.read"], "Claude", undefined, "raw.githubusercontent.com", address);
    expect(text).toContain(`App ${address} Its description was read from this address`);
    expect(text).not.toContain("Identified by its address");
  });
});
