import { describe, expect, it } from "bun:test";

import {
  CIMD_FETCH_TIMEOUT_MS,
  CIMD_MAX_BYTES,
  CIMD_REFRESH_AFTER_MS,
  clientMetadataUrl,
  fetchClientMetadata,
  isUrlClientId,
  redirectSchemeSafe,
  redirectUriAllowed,
  redirectUriRegistrable,
} from "./cimd";
import { McpHttpError } from "./errors";

// Client metadata documents: which URLs the Worker reads, how it reads them (bounded), what a document must say, and the
// redirect rule. See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Client metadata documents and issuer).

const CLIENT_ID = "https://app.example.com/oauth/client.json";

function documentFor(overrides: Record<string, unknown> = {}) {
  return {
    client_id: CLIENT_ID,
    client_name: "Example App",
    redirect_uris: ["https://app.example.com/callback", "http://127.0.0.1/callback"],
    ...overrides,
  };
}

function fetchReturning(response: () => Response) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return response();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(McpHttpError);
    expect(error).toMatchObject({ status: 400, code: "payload_invalid" });
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("client metadata document URLs", () => {
  it("tells a URL client_id from a registered one", () => {
    expect(isUrlClientId(CLIENT_ID)).toBe(true);
    expect(isUrlClientId("http://app.example.com/client.json")).toBe(true);
    expect(isUrlClientId("mcp_client_abc")).toBe(false);
    expect(isUrlClientId("ravi-cloud-agents.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toBe(false);
  });

  it("accepts an https URL with a path on port 443 and a public host name", () => {
    expect(clientMetadataUrl(CLIENT_ID).href).toBe(CLIENT_ID);
    expect(clientMetadataUrl("https://app.example.com/client?v=1").href).toBe("https://app.example.com/client?v=1");
  });

  it("refuses http, IP literals, local hosts, other ports, credentials, fragments, no path and non-canonical spellings", () => {
    const refused = [
      "http://app.example.com/client.json",
      "https://127.0.0.1/client.json",
      "https://10.0.0.8/client.json",
      "https://[::1]/client.json",
      "https://0x7f000001/client.json",
      `https://${0x7f000001}/client.json`,
      "https://localhost/client.json",
      "https://metadata.localhost/client.json",
      "https://printer.local/client.json",
      "https://intranet/client.json",
      "https://app.example.com:8443/client.json",
      "https://user:pass@app.example.com/client.json",
      "https://app.example.com/client.json#x",
      "https://app.example.com/",
      "https://app.example.com",
      "https://APP.example.com/client.json",
      "https://app.example.com:443/client.json",
      "https://app.example.com/a/../client.json",
      `https://app.example.com/${"a".repeat(2100)}`,
    ];
    for (const clientId of refused) {
      expect(() => clientMetadataUrl(clientId)).toThrow(McpHttpError);
    }
  });
});

describe("fetchClientMetadata", () => {
  it("reads a valid document without following redirects, with a 3 s and 16 KiB bound", async () => {
    expect(CIMD_FETCH_TIMEOUT_MS).toBe(3_000);
    expect(CIMD_MAX_BYTES).toBe(16 * 1024);
    expect(CIMD_REFRESH_AFTER_MS).toBe(24 * 60 * 60 * 1000);
    const { fetchImpl, calls } = fetchReturning(() => Response.json(documentFor({ software_id: "example", software_version: "1.2.3" })));
    expect(await fetchClientMetadata(CLIENT_ID, { fetchImpl })).toEqual({
      clientId: CLIENT_ID,
      clientName: "Example App",
      redirectUris: ["https://app.example.com/callback", "http://127.0.0.1/callback"],
      softwareId: "example",
      softwareVersion: "1.2.3",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(CLIENT_ID);
    expect(calls[0]!.init?.redirect).toBe("manual");
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("removes control, format and separator characters from client_name (a bidi override would reorder the consent copy)", async () => {
    const { fetchImpl } = fetchReturning(() =>
      Response.json(documentFor({ client_name: "\u2067Claude\u202eedoc\u200b\u2069\u0007\u2028 Desktop\u00a0" })),
    );
    expect((await fetchClientMetadata(CLIENT_ID, { fetchImpl })).clientName).toBe("Claudeedoc Desktop");
  });

  it("never fetches a URL it refuses", async () => {
    const { fetchImpl, calls } = fetchReturning(() => Response.json(documentFor()));
    await refusal(fetchClientMetadata("https://127.0.0.1/client.json", { fetchImpl }));
    await refusal(fetchClientMetadata("http://app.example.com/client.json", { fetchImpl }));
    expect(calls).toHaveLength(0);
  });

  it("refuses a 3xx answer, a manual-redirect answer and any status but 200", async () => {
    for (const status of [301, 302, 307, 308]) {
      const { fetchImpl } = fetchReturning(
        () => new Response(null, { status, headers: { location: "https://elsewhere.example.com/client.json" } }),
      );
      expect(await refusal(fetchClientMetadata(CLIENT_ID, { fetchImpl }))).toContain("redirect");
    }
    const opaque = { type: "opaqueredirect", status: 0, headers: new Headers(), body: null } as unknown as Response;
    expect(await refusal(fetchClientMetadata(CLIENT_ID, { fetchImpl: fetchReturning(() => opaque).fetchImpl }))).toContain("redirect");
    for (const status of [204, 404, 500]) {
      const { fetchImpl } = fetchReturning(() => new Response(status === 204 ? null : "{}", { status }));
      await refusal(fetchClientMetadata(CLIENT_ID, { fetchImpl }));
    }
    const { fetchImpl: failing } = { fetchImpl: (async () => Promise.reject(new TypeError("network"))) as unknown as typeof fetch };
    await refusal(fetchClientMetadata(CLIENT_ID, { fetchImpl: failing }));
  });

  it("refuses a body over 16 KiB, whether or not its length is declared", async () => {
    const big = JSON.stringify(documentFor({ padding: "x".repeat(CIMD_MAX_BYTES) }));
    const declared = fetchReturning(() => new Response(big, { headers: { "content-length": String(big.length) } }));
    expect(await refusal(fetchClientMetadata(CLIENT_ID, { fetchImpl: declared.fetchImpl }))).toContain("too large");

    const chunk = new TextEncoder().encode("x".repeat(4096));
    let pulled = 0;
    const streamed = fetchReturning(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 1;
              controller.enqueue(chunk);
            },
          }),
        ),
    );
    expect(await refusal(fetchClientMetadata(CLIENT_ID, { fetchImpl: streamed.fetchImpl }))).toContain("too large");
    // It stops reading at the cap instead of draining an endless body.
    expect(pulled).toBeLessThan(10);
  });

  it("gives up on a slow answer, a slow body included, and aborts the request", async () => {
    let signal: AbortSignal | undefined;
    const hanging = (async (_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
    const started = Date.now();
    expect(await refusal(fetchClientMetadata(CLIENT_ID, { fetchImpl: hanging, timeoutMs: 50 }))).toContain("too long");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(signal?.aborted).toBe(true);

    const slowBody = fetchReturning(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{"));
            },
          }),
        ),
    );
    expect(await refusal(fetchClientMetadata(CLIENT_ID, { fetchImpl: slowBody.fetchImpl, timeoutMs: 50 }))).toContain("too long");
  });

  it("refuses a document that is not a JSON object or does not describe this client", async () => {
    const cases: [string, unknown][] = [
      ["not JSON", "client"],
      ["array", [documentFor()]],
      ["other client_id", documentFor({ client_id: "https://evil.example.com/oauth/client.json" })],
      ["client_id spelled differently", documentFor({ client_id: "https://APP.example.com/oauth/client.json" })],
      ["no client_id", documentFor({ client_id: undefined })],
      ["no client_name", documentFor({ client_name: undefined })],
      ["blank client_name", documentFor({ client_name: "   " })],
      ["client_name of only format characters", documentFor({ client_name: " \u202e\u2066\u200b " })],
      ["long client_name", documentFor({ client_name: "n".repeat(201) })],
      ["no redirect_uris", documentFor({ redirect_uris: undefined })],
      ["empty redirect_uris", documentFor({ redirect_uris: [] })],
      ["bad redirect_uri", documentFor({ redirect_uris: ["not a url"] })],
      // The consent form sends the person's browser to the redirect on the Console's origin: no scheme that runs script there.
      ["javascript: redirect_uri", documentFor({ redirect_uris: ["javascript:alert(document.domain)//"] })],
      ["JavaScript: redirect_uri", documentFor({ redirect_uris: ["https://app.example.com/cb", " JaVaScRiPt:alert(1)//"] })],
      ["data: redirect_uri", documentFor({ redirect_uris: ["data:text/html,hi"] })],
      ["vbscript: redirect_uri", documentFor({ redirect_uris: ["vbscript:msgbox(1)"] })],
      ["file: redirect_uri", documentFor({ redirect_uris: ["file:///etc/passwd"] })],
      ["blob: redirect_uri", documentFor({ redirect_uris: ["blob:https://app.example.com/x"] })],
      ["http off loopback", documentFor({ redirect_uris: ["http://app.example.com/callback"] })],
      ["too many redirect_uris", documentFor({ redirect_uris: Array.from({ length: 21 }, (_, i) => `https://app.example.com/${i}`) })],
      ["confidential client", documentFor({ token_endpoint_auth_method: "client_secret_basic" })],
      ["private_key_jwt", documentFor({ token_endpoint_auth_method: "private_key_jwt" })],
    ];
    for (const [label, body] of cases) {
      const { fetchImpl } = fetchReturning(() => new Response(typeof body === "string" ? body : JSON.stringify(body)));
      const message = await refusal(fetchClientMetadata(CLIENT_ID, { fetchImpl }));
      expect({ label, message }).toMatchObject({ label, message: expect.stringContaining("client") });
    }
  });
});

describe("redirect URI schemes", () => {
  it("registers https, loopback http and a native app's private-use scheme, and nothing that runs script", () => {
    for (const uri of [
      "https://app.example.com/cb",
      "http://127.0.0.1/callback",
      "http://localhost:8080/callback",
      "http://[::1]/cb",
      "com.example.app:/oauth2redirect",
      "cursor://anysphere.cursor-retrieval/oauth/callback",
    ]) {
      expect({ uri, registrable: redirectUriRegistrable(uri), safe: redirectSchemeSafe(uri) }).toEqual({ uri, registrable: true, safe: true });
    }
    for (const uri of [
      "javascript:alert(document.domain)//",
      "JAVASCRIPT:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,hi",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://app.example.com/x",
      "about:blank",
      "filesystem:https://app.example.com/temporary/x",
      "view-source:https://app.example.com/",
      "not a url",
    ]) {
      expect({ uri, registrable: redirectUriRegistrable(uri), safe: redirectSchemeSafe(uri) }).toEqual({ uri, registrable: false, safe: false });
    }
    // Plain http off loopback is not registered, but stays a safe scheme for a client registered before this rule.
    expect(redirectUriRegistrable("http://app.example.com/cb")).toBe(false);
    expect(redirectSchemeSafe("http://app.example.com/cb")).toBe(true);
  });

  it("never allows a script redirect a client stored, by exact match or as loopback", () => {
    for (const registrationKind of ["dcr", "cimd"] as const) {
      const client = { registrationKind, redirectUrisJson: ["javascript:alert(document.domain)//", "data:text/html,hi"] };
      expect(redirectUriAllowed(client, "javascript:alert(document.domain)//")).toBe(false);
      expect(redirectUriAllowed(client, "data:text/html,hi")).toBe(false);
    }
  });
});

describe("redirectUriAllowed", () => {
  const cimd = {
    registrationKind: "cimd" as const,
    redirectUrisJson: ["http://127.0.0.1/callback", "http://localhost/callback", "http://[::1]/cb?x=1", "https://app.example.com/cb"],
  };

  it("lets a metadata document client use a listed loopback redirect on any port", () => {
    expect(redirectUriAllowed(cimd, "http://127.0.0.1:53121/callback")).toBe(true);
    expect(redirectUriAllowed(cimd, "http://localhost:8080/callback")).toBe(true);
    expect(redirectUriAllowed(cimd, "http://127.0.0.1/callback")).toBe(true);
    expect(redirectUriAllowed(cimd, "http://[::1]:9000/cb?x=1")).toBe(true);
  });

  it("keeps scheme, host, path and query exact", () => {
    expect(redirectUriAllowed(cimd, "http://127.0.0.1:53121/other")).toBe(false);
    expect(redirectUriAllowed(cimd, "https://127.0.0.1:53121/callback")).toBe(false);
    expect(redirectUriAllowed(cimd, "http://localhost:8080/callback?next=1")).toBe(false);
    expect(redirectUriAllowed(cimd, "http://[::1]:9000/cb")).toBe(false);
    // 127.0.0.1 listed does not open localhost or ::1, and the other way round.
    expect(redirectUriAllowed({ ...cimd, redirectUrisJson: ["http://127.0.0.1/callback"] }, "http://localhost:1/callback")).toBe(false);
    // A non-loopback redirect never ignores its port.
    expect(redirectUriAllowed(cimd, "https://app.example.com:444/cb")).toBe(false);
    expect(redirectUriAllowed(cimd, "http://evil.example.com:80/callback")).toBe(false);
    expect(redirectUriAllowed(cimd, "http://user@127.0.0.1:5/callback")).toBe(false);
  });

  it("keeps the exact match for dynamically registered clients", () => {
    const dcr = { registrationKind: "dcr" as const, redirectUrisJson: ["http://127.0.0.1/callback"] };
    expect(redirectUriAllowed(dcr, "http://127.0.0.1/callback")).toBe(true);
    expect(redirectUriAllowed(dcr, "http://127.0.0.1:53121/callback")).toBe(false);
  });
});
