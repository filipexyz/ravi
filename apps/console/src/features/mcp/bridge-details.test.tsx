import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { McpOAuthClientSummary } from "@/server/mcp/read-model";
import { CONSOLE_MCP_SCOPES, mcpScopeCopy, WRITE_CONSENT_GROUPS } from "@/server/mcp/scopes";

import { BridgeConsoleNotes, OAuthClientCell } from "./bridge-details";

// What the bridges panel says about the Console MCP server (both generations, the scopes from the one catalog, "Allow
// changes" and the organization's skills switch) and how it names an OAuth client: a client metadata document client by its
// host, a dynamically registered one by its own unverified name. See `.ravi/specs/console/mcp-bridges/CHECKS.md` (CLI / UI).

function text(html: string) {
  return html
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .replace(/ :/g, ":");
}

function client(overrides: Partial<McpOAuthClientSummary> = {}): McpOAuthClientSummary {
  return {
    id: "cccccccc-0000-4000-8000-00000000000a",
    clientId: "mcp_client_abc",
    clientName: "Claude Code",
    registrationKind: "dcr",
    clientHost: null,
    metadataFetchedAt: null,
    softwareId: null,
    softwareVersion: null,
    createdAt: "2026-11-01T10:00:00.000Z",
    lastUsedAt: null,
    ...overrides,
  };
}

describe("BridgeConsoleNotes", () => {
  const notes = text(renderToStaticMarkup(<BridgeConsoleNotes />));

  test("names both servers of the URL and both protocol generations", () => {
    expect(notes).toContain("/console/mcp");
    expect(notes).toContain("2025 revisions");
    expect(notes).toContain("2026-07-28");
    expect(notes).toContain("confirmation form");
    expect(notes).toContain("single-use token");
  });

  test("lists the Console scopes with the consent screen's own copy", () => {
    for (const scope of [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write, CONSOLE_MCP_SCOPES.skills]) {
      expect(notes).toContain(`${scope}: ${mcpScopeCopy(scope, "the app")!.text}`);
    }
    // The write scope with what the writes do, as on the consent screen.
    for (const group of WRITE_CONSENT_GROUPS) expect(notes).toContain(`${group.label}: ${group.text}`);
  });

  test("says who turns Allow changes on and off, and where the skills switch is", () => {
    expect(notes).toContain('"Allow changes"');
    expect(notes).toContain("Turning it on takes write access to this project");
    expect(notes).not.toContain("project admin");
    expect(notes).toContain("Owners and admins choose in Organization settings");
    expect(renderToStaticMarkup(<BridgeConsoleNotes />)).toContain('href="/settings#mcp-skills"');
  });
});

describe("OAuthClientCell", () => {
  test("a dynamically registered client is its own name, marked not verified", () => {
    const cell = text(renderToStaticMarkup(<OAuthClientCell client={client()} />));
    expect(cell).toContain("Claude Code");
    expect(cell).toContain("name not verified");
    expect(cell).toContain("mcp_client_abc");
  });

  test("a client metadata document client is named by its host first", () => {
    const cell = text(
      renderToStaticMarkup(
        <OAuthClientCell
          client={client({
            clientId: "https://claude.ai/oauth/mcp-client-metadata.json",
            clientName: "Claude",
            registrationKind: "cimd",
            clientHost: "claude.ai",
            metadataFetchedAt: "2026-11-20T08:30:00.000Z",
          })}
        />,
      ),
    );
    expect(cell.trim().startsWith("claude.ai")).toBe(true);
    expect(cell).toContain("Claude · metadata document");
    expect(cell).not.toContain("not verified");
  });

  test("a client name is rendered as text, never as markup", () => {
    const html = renderToStaticMarkup(<OAuthClientCell client={client({ clientName: "<img src=x onerror=alert(1)>" })} />);
    expect(html).not.toContain("<img");
  });

  test("a client name loses its control and format characters and is isolated in <bdi>", () => {
    const html = renderToStaticMarkup(<OAuthClientCell client={client({ clientName: "Claude\u202eedoc\u200b" })} />);
    expect(html).not.toMatch(/[\u202e\u200b]/u);
    expect(html).toContain("<bdi>Claudeedoc</bdi>");
  });
});
