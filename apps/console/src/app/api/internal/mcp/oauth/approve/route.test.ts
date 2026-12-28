import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { mcpRedirectSchemeSafe } from "@/lib/mcp-redirect-uri";
import { sha256Hex } from "@/server/mcp/crypto";
import { MCP_CLIENT_ID_MAX_LENGTH, mcpAuthorizationResponseUrl, verifiedBridgeIssuer } from "@/server/mcp/oauth-clients";
import { CONSOLE_MCP_SCOPES, MCP_CONNECT_SCOPE, parseRequestedMcpScopes, scopesGrantableOnBridge } from "@/server/mcp/scopes";

// The approve route of the bridge OAuth consent. It grants the catalog's scopes only (`src/server/mcp/scopes.ts`), and never
// the write scope on a bridge whose capability classes lack `write`. See `.ravi/specs/console/mcp-bridges/CHECKS.md`
// (Scopes and consent copy; Capability classes & step-up).

const source = readFileSync(join(import.meta.dir, "route.ts"), "utf8");
const TOKEN = "bridgeTokenABCDEFGHIJ0123456789";
const ISS = `https://mcp.borda.example.test/${TOKEN}`;

describe("POST /api/internal/mcp/oauth/approve", () => {
  test("the scopes it stores are the catalog's, less what the bridge's classes withhold", () => {
    const parse = source.indexOf("const requested = parseRequestedMcpScopes(parsed.scope);");
    const refuse = source.indexOf('if (!requested) return jsonError(400, "payload_invalid", requestId);');
    const filter = source.indexOf("const { scopes } = scopesGrantableOnBridge(requested, bridge.allowedCapabilityClassesJson);");
    const store = source.indexOf("createOAuthAuthorization({");
    expect(parse).toBeGreaterThan(0);
    expect(refuse).toBeGreaterThan(parse);
    expect(filter).toBeGreaterThan(refuse);
    expect(store).toBeGreaterThan(filter);
    // The authorization row is written with the filtered list, never the requested one.
    const call = source.slice(store, source.indexOf("});", store));
    expect(call).toContain("    scopes,\n");
    expect(call).not.toContain("requested");
    // The bridge is read from the selected organization before the scopes are decided.
    expect(source.indexOf("eq(schema.mcpBridges.organizationId, workspace.organization.id)")).toBeLessThan(filter);
  });

  test("a read-only bridge drops the write scope from what an app asked for; a writable one keeps it", () => {
    const asked = `${CONSOLE_MCP_SCOPES.read} ${CONSOLE_MCP_SCOPES.write} ${CONSOLE_MCP_SCOPES.skills}`;
    const requested = parseRequestedMcpScopes(asked)!;
    expect(scopesGrantableOnBridge(requested, ["read"]).scopes).toEqual([
      MCP_CONNECT_SCOPE,
      CONSOLE_MCP_SCOPES.read,
      CONSOLE_MCP_SCOPES.skills,
    ]);
    // A bridge row without classes, or with a malformed value, reads as reads only.
    expect(scopesGrantableOnBridge(requested, null).scopes).not.toContain(CONSOLE_MCP_SCOPES.write);
    expect(scopesGrantableOnBridge(requested, ["read", "write"]).scopes).toEqual([
      MCP_CONNECT_SCOPE,
      CONSOLE_MCP_SCOPES.read,
      CONSOLE_MCP_SCOPES.write,
      CONSOLE_MCP_SCOPES.skills,
    ]);
  });

  test("keeps no scope list of its own", () => {
    expect(source).not.toMatch(/SUPPORTED_SCOPES\s*=/);
    expect(source).not.toContain('"mcp.console.tools.write"');
  });
});

describe("POST /api/internal/mcp/oauth/approve: client metadata documents and iss", () => {
  test("accepts a metadata document URL as clientId, up to 2048 characters", () => {
    expect(source).toContain("clientId: z.string().min(1).max(MCP_CLIENT_ID_MAX_LENGTH),");
    expect(MCP_CLIENT_ID_MAX_LENGTH).toBe(2048);
  });

  test("never accepts a redirect whose scheme runs script, and the consent form checks again before it navigates", () => {
    // The Allow button sends the browser to the redirect on the Console's origin (`window.location.assign`).
    expect(source).toContain("redirectUri: z.string().url().refine(mcpRedirectSchemeSafe),");
    expect(mcpRedirectSchemeSafe("javascript:alert(document.domain)//?code=c")).toBe(false);
    expect(mcpRedirectSchemeSafe("data:text/html,hi")).toBe(false);
    const form = readFileSync(join(import.meta.dir, "../../../../../(console)/mcp/authorize/consent-form.tsx"), "utf8");
    const check = form.indexOf("if (!mcpRedirectSchemeSafe(body.redirectTo)) {");
    const navigate = form.indexOf("window.location.assign(body.redirectTo);");
    expect(check).toBeGreaterThan(0);
    expect(navigate).toBeGreaterThan(check);
  });

  test("checks the redirect with the shared rule (loopback ports for metadata document clients only)", () => {
    expect(source).toContain("if (!client || !mcpRedirectUriAllowed(client, parsed.redirectUri)) {");
    expect(source).not.toContain("redirectUrisJson.includes(");
  });

  test("refuses an iss that is not the bridge's before any code exists, and returns the checked one with code and state", () => {
    const bridgeRead = source.indexOf("eq(schema.mcpBridges.organizationId, workspace.organization.id)");
    const verify = source.indexOf("const iss = parsed.iss ? verifiedBridgeIssuer({ iss: parsed.iss, bridge }) : null;");
    const refuse = source.indexOf('if (parsed.iss && !iss) return jsonError(400, "payload_invalid", requestId);');
    const store = source.indexOf("createOAuthAuthorization({");
    const response = source.indexOf(
      "const redirectTo = mcpAuthorizationResponseUrl({ redirectUri: parsed.redirectUri, code, state: parsed.state, iss });",
    );
    expect(bridgeRead).toBeGreaterThan(0);
    expect(verify).toBeGreaterThan(bridgeRead);
    expect(refuse).toBeGreaterThan(verify);
    expect(store).toBeGreaterThan(refuse);
    expect(response).toBeGreaterThan(store);
    // Only the verified value is ever written into the response (the `iss` above), never what the request carried.
    expect(source).not.toContain("searchParams.set(");
    const to = new URL(mcpAuthorizationResponseUrl({ redirectUri: "https://app.example.com/cb?x=1", code: "c1", state: "s1", iss: ISS }));
    expect([...to.searchParams.entries()]).toEqual([["x", "1"], ["code", "c1"], ["state", "s1"], ["iss", ISS]]);
    expect(new URL(mcpAuthorizationResponseUrl({ redirectUri: "https://app.example.com/cb", code: "c1", iss: null })).search).toBe("?code=c1");
  });

  test("never puts the bridge token on a plain-http callback off loopback: code and state still go, iss does not", () => {
    // A client registered before the registration rule existed may keep a plain http redirect off loopback. Its iss would
    // carry the bridge token in clear text over the network, so it gets none.
    const legacy = new URL(mcpAuthorizationResponseUrl({ redirectUri: "http://example.com/cb", code: "c1", state: "s1", iss: ISS }));
    expect(legacy.searchParams.get("code")).toBe("c1");
    expect(legacy.searchParams.get("state")).toBe("s1");
    expect(legacy.searchParams.get("iss")).toBeNull();
    expect(legacy.toString()).not.toContain(TOKEN);
    // https, http on loopback and a native app's private-use scheme keep it.
    for (const redirectUri of ["https://example.com/cb", "http://127.0.0.1:8123/cb", "http://localhost/cb", "http://[::1]:9/cb", "cursor://anysphere.cursor-mcp/oauth/callback"]) {
      expect(new URL(mcpAuthorizationResponseUrl({ redirectUri, code: "c1", state: "s1", iss: ISS })).searchParams.get("iss")).toBe(ISS);
    }
  });

  test("the issuer check refuses a forged iss and accepts the bridge's own (current or previous token)", () => {
    const token = "abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst";
    const previous = "zyxwvutsrqponmlkjihgfedcba765432zyxwvutsrqponmlkjihg";
    const bridge = { bridgeTokenHash: sha256Hex(token), previousBridgeTokenHash: sha256Hex(previous) };
    const base = "https://mcp.borda.example.test";
    expect(verifiedBridgeIssuer({ iss: `${base}/${token}`, bridge, baseUrl: base })).toBe(`${base}/${token}`);
    expect(verifiedBridgeIssuer({ iss: `${base}/${previous}`, bridge, baseUrl: base })).toBe(`${base}/${previous}`);
    expect(verifiedBridgeIssuer({ iss: `https://evil.example.com/${token}`, bridge, baseUrl: base })).toBeNull();
    expect(verifiedBridgeIssuer({ iss: `${base}/${"q".repeat(52)}`, bridge, baseUrl: base })).toBeNull();
  });
});
