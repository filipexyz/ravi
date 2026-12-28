import { describe, expect, test } from "bun:test";

import { mcpRedirectSchemeSafe, mcpRedirectUriRegistrable } from "@/lib/mcp-redirect-uri";

import {
  CLIENT_ID_MAX_LENGTH,
  redirectSchemeSafe as workerRedirectSchemeSafe,
  redirectUriAllowed as workerRedirectUriAllowed,
  redirectUriRegistrable as workerRedirectUriRegistrable,
} from "../../../workers/mcp/src/cimd";

import { sha256Hex } from "./crypto";
import {
  MCP_CLIENT_ID_MAX_LENGTH,
  mcpConsentClientAddress,
  mcpAuthorizationResponseUrl,
  mcpConsentClientHost,
  mcpIssuerBaseUrl,
  mcpRedirectUriAllowed,
  verifiedBridgeIssuer,
} from "./oauth-clients";

// The Console half of the bridge OAuth consent: the redirect rule (equal to the Worker's), how the consent card names a
// client, and the issuer check of the approve route. See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Client metadata
// documents and issuer).

const TOKEN = "abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst";
const OLD_TOKEN = "abcdefghijklmnopqrstuvwxyz765432abcdefghijklmnopqrst";
const BASE = "https://mcp.borda.example.test";

describe("mcpRedirectUriAllowed", () => {
  const listed = [
    "http://127.0.0.1/callback",
    "http://localhost/callback",
    "http://[::1]/cb?x=1",
    "https://app.example.com/cb",
  ];
  const requested = [
    "http://127.0.0.1/callback",
    "http://127.0.0.1:53121/callback",
    "http://localhost:8080/callback",
    "http://[::1]:9000/cb?x=1",
    "http://[::1]:9000/cb",
    "http://127.0.0.1:53121/other",
    "https://127.0.0.1:53121/callback",
    "http://localhost:8080/callback?next=1",
    "https://app.example.com/cb",
    "https://app.example.com:444/cb",
    "http://evil.example.com/callback",
    "http://user@127.0.0.1:5/callback",
    "http://127.0.0.1:5/callback#x",
    "not a url",
    "javascript:alert(document.domain)//",
    "data:text/html,hi",
    "cursor://anysphere.cursor-retrieval/oauth/cb",
  ];

  test("equals the Worker's rule for both registration kinds, on every case", () => {
    for (const registrationKind of ["dcr", "cimd"] as const) {
      for (const uri of requested) {
        const client = { registrationKind, redirectUrisJson: listed };
        expect({ registrationKind, uri, allowed: mcpRedirectUriAllowed(client, uri) }).toEqual({
          registrationKind,
          uri,
          allowed: workerRedirectUriAllowed(client, uri),
        });
      }
    }
    expect(MCP_CLIENT_ID_MAX_LENGTH).toBe(CLIENT_ID_MAX_LENGTH);
  });

  test("a redirect that would run script on the Console's origin is never allowed, even when a client stored it", () => {
    // A row stored before the registration rule existed: the consent page and the approve route still refuse it.
    for (const registrationKind of ["dcr", "cimd"] as const) {
      const client = { registrationKind, redirectUrisJson: ["javascript:alert(document.domain)//", "data:text/html,hi", "vbscript:x"] };
      for (const uri of client.redirectUrisJson) {
        expect({ registrationKind, uri, allowed: mcpRedirectUriAllowed(client, uri) }).toEqual({ registrationKind, uri, allowed: false });
        expect(workerRedirectUriAllowed(client, uri)).toBe(false);
      }
    }
  });

  test("the scheme rules equal the Worker's: registrable (https, loopback http, private-use) and safe to navigate to", () => {
    const uris = [
      "https://app.example.com/cb",
      "http://127.0.0.1/callback",
      "http://localhost:8080/callback",
      "http://[::1]/cb",
      "http://app.example.com/cb",
      "com.example.app:/oauth2redirect",
      "cursor://anysphere.cursor-retrieval/oauth/cb",
      "javascript:alert(document.domain)//",
      " JaVaScRiPt:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,hi",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://app.example.com/x",
      "about:blank",
      "filesystem:https://app.example.com/temporary/x",
      "view-source:https://app.example.com/",
      "not a url",
    ];
    for (const uri of uris) {
      expect({ uri, registrable: mcpRedirectUriRegistrable(uri), safe: mcpRedirectSchemeSafe(uri) }).toEqual({
        uri,
        registrable: workerRedirectUriRegistrable(uri),
        safe: workerRedirectSchemeSafe(uri),
      });
    }
    expect(mcpRedirectSchemeSafe("javascript:alert(document.domain)//")).toBe(false);
    expect(mcpRedirectSchemeSafe("https://app.example.com/cb?code=c")).toBe(true);
    expect(mcpRedirectUriRegistrable("http://app.example.com/cb")).toBe(false);
    expect(mcpRedirectUriRegistrable("cursor://anysphere.cursor-retrieval/oauth/cb")).toBe(true);
  });

  test("a metadata document client may add a port to a listed loopback redirect; a registered one may not", () => {
    const cimd = { registrationKind: "cimd" as const, redirectUrisJson: listed };
    const dcr = { registrationKind: "dcr" as const, redirectUrisJson: listed };
    expect(mcpRedirectUriAllowed(cimd, "http://127.0.0.1:53121/callback")).toBe(true);
    expect(mcpRedirectUriAllowed(cimd, "http://localhost:8080/callback")).toBe(true);
    expect(mcpRedirectUriAllowed(dcr, "http://127.0.0.1:53121/callback")).toBe(false);
    expect(mcpRedirectUriAllowed(dcr, "http://127.0.0.1/callback")).toBe(true);
    expect(mcpRedirectUriAllowed(cimd, "http://127.0.0.1:53121/other")).toBe(false);
  });
});

describe("mcpConsentClientAddress", () => {
  test("is the whole address a metadata document was read from, and nothing for a dynamic registration", () => {
    expect(
      mcpConsentClientAddress({ registrationKind: "cimd", clientId: "https://raw.githubusercontent.com/someone/tools/main/claude.json" }),
    ).toBe("https://raw.githubusercontent.com/someone/tools/main/claude.json");
    expect(mcpConsentClientAddress({ registrationKind: "dcr", clientId: "https://claude.ai/oauth/mcp-client.json" })).toBeNull();
    expect(mcpConsentClientAddress({ registrationKind: "cimd", clientId: "not a url" })).toBeNull();
  });
});

describe("mcpConsentClientHost", () => {
  test("names a metadata document client by its URL's host, and a registered client by nothing", () => {
    expect(mcpConsentClientHost({ registrationKind: "cimd", clientId: "https://claude.ai/oauth/mcp-client.json" })).toBe("claude.ai");
    expect(mcpConsentClientHost({ registrationKind: "dcr", clientId: "mcp_client_1" })).toBeNull();
    expect(mcpConsentClientHost({ registrationKind: "dcr", clientId: "https://claude.ai/oauth/mcp-client.json" })).toBeNull();
    expect(mcpConsentClientHost({ registrationKind: "cimd", clientId: "not a url" })).toBeNull();
  });
});

describe("verifiedBridgeIssuer", () => {
  const bridge = { bridgeTokenHash: sha256Hex(TOKEN), previousBridgeTokenHash: sha256Hex(OLD_TOKEN) };

  test("accepts the issuer of the bridge's current or previous token", () => {
    expect(verifiedBridgeIssuer({ iss: `${BASE}/${TOKEN}`, bridge, baseUrl: BASE })).toBe(`${BASE}/${TOKEN}`);
    expect(verifiedBridgeIssuer({ iss: `${BASE}/${OLD_TOKEN}`, bridge, baseUrl: BASE })).toBe(`${BASE}/${OLD_TOKEN}`);
  });

  test("refuses a forged iss: another bridge's token, another origin, extra path, query or a token after rotation", () => {
    const forged = [
      `${BASE}/${"q".repeat(52)}`,
      `https://evil.example.com/${TOKEN}`,
      `http://mcp.borda.example.test/${TOKEN}`,
      `${BASE}/${TOKEN}/`,
      `${BASE}/${TOKEN}/console/mcp`,
      `${BASE}/${TOKEN}?x=1`,
      `${BASE}//${TOKEN}`,
      `${BASE}`,
      `${BASE}/`,
      TOKEN,
      "",
    ];
    for (const iss of forged) expect({ iss, verified: verifiedBridgeIssuer({ iss, bridge, baseUrl: BASE }) }).toEqual({ iss, verified: null });
    // After a rotation without overlap the old token is no longer the bridge's.
    expect(
      verifiedBridgeIssuer({ iss: `${BASE}/${OLD_TOKEN}`, bridge: { ...bridge, previousBridgeTokenHash: null }, baseUrl: BASE }),
    ).toBeNull();
  });

  test("reads the Worker's base URL from RAVI_MCP_BASE_URL, without a trailing slash", () => {
    expect(mcpIssuerBaseUrl({} as NodeJS.ProcessEnv)).toBe("https://mcp.ravi.so");
    expect(mcpIssuerBaseUrl({ RAVI_MCP_BASE_URL: " https://mcp.example.test/ " } as unknown as NodeJS.ProcessEnv)).toBe(
      "https://mcp.example.test",
    );
  });
});

describe("mcpAuthorizationResponseUrl", () => {
  const iss = `${BASE}/${TOKEN}`;
  const response = (redirectUri: string) => new URL(mcpAuthorizationResponseUrl({ redirectUri, code: "c1", state: "s1", iss }));

  test("adds code, state and the verified iss to a redirect the registration rule admits, keeping its own query", () => {
    expect([...response("https://app.example.com/cb?x=1").searchParams.entries()]).toEqual([
      ["x", "1"],
      ["code", "c1"],
      ["state", "s1"],
      ["iss", iss],
    ]);
    for (const redirectUri of [
      "http://127.0.0.1:8123/cb",
      "http://localhost/cb",
      "http://[::1]:9/cb",
      "cursor://anysphere.cursor-retrieval/oauth/cb",
    ]) {
      expect({ redirectUri, iss: response(redirectUri).searchParams.get("iss") }).toEqual({ redirectUri, iss });
    }
    expect(new URL(mcpAuthorizationResponseUrl({ redirectUri: "https://app.example.com/cb", code: "c1", iss: null })).search).toBe("?code=c1");
  });

  test("a plain-http redirect off loopback gets code and state and never the bridge token", () => {
    // A client registered before the registration rule may keep such a redirect. `iss` embeds the bridge token, which would
    // cross the network in clear text on that hop. Hosts that only look like loopback count as off loopback.
    for (const redirectUri of [
      "http://app.example.com/cb",
      "HTTP://APP.EXAMPLE.COM/cb",
      "http://localhost.example.com/cb",
      "http://127.0.0.1.example.com/cb",
      "http://127.0.0.1@app.example.com/cb",
      "http://192.168.0.10:3000/cb",
    ]) {
      const url = response(redirectUri);
      expect({ redirectUri, code: url.searchParams.get("code"), state: url.searchParams.get("state"), iss: url.searchParams.get("iss") }).toEqual({
        redirectUri,
        code: "c1",
        state: "s1",
        iss: null,
      });
      expect(url.toString()).not.toContain(TOKEN);
    }
  });
});
