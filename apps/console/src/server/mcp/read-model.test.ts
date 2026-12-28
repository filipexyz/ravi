import { describe, expect, test } from "bun:test";

import type { schema } from "@/server/db";

import { oauthClientSummary } from "./read-model";

// How the bridges panel and the CLI name a bridge's OAuth clients: a client metadata document client by the host of its
// client_id URL (the consent card's rule), a dynamically registered one by the name it gave itself, never verified.
// See `.ravi/specs/console/mcp-bridges/SPEC.md` (Console UI).

type ClientRow = typeof schema.mcpOAuthClients.$inferSelect;

function row(overrides: Partial<ClientRow> = {}): ClientRow {
  return {
    id: "cccccccc-0000-4000-8000-00000000000a",
    organizationId: "11111111-1111-4111-8111-111111111111",
    projectId: "44444444-4444-4444-8444-444444444444",
    bridgeId: "33333333-3333-4333-8333-333333333333",
    clientId: "mcp_client_abc",
    clientSecretHash: "secret-hash-never-shown",
    clientName: "Claude Code",
    softwareId: null,
    softwareVersion: null,
    redirectUrisJson: ["http://127.0.0.1/callback"],
    grantTypesJson: ["authorization_code", "refresh_token"],
    tokenEndpointAuthMethod: "none",
    registrationKind: "dcr",
    metadataFetchedAt: null,
    createdAt: new Date("2026-11-01T10:00:00Z"),
    lastUsedAt: null,
    ...overrides,
  };
}

describe("oauthClientSummary", () => {
  test("a dynamically registered client keeps the name it gave itself and has no host", () => {
    expect(oauthClientSummary(row())).toEqual({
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
    });
  });

  test("a client metadata document client is named by its client_id host, with when the document was read", () => {
    const summary = oauthClientSummary(
      row({
        clientId: "https://claude.ai/oauth/mcp-client-metadata.json",
        clientName: "Claude",
        registrationKind: "cimd",
        metadataFetchedAt: new Date("2026-11-20T08:30:00Z"),
        lastUsedAt: new Date("2026-11-21T09:00:00Z"),
      }),
    );
    expect(summary).toMatchObject({
      registrationKind: "cimd",
      clientHost: "claude.ai",
      clientName: "Claude",
      metadataFetchedAt: "2026-11-20T08:30:00.000Z",
      lastUsedAt: "2026-11-21T09:00:00.000Z",
    });
  });

  test("never carries the client secret hash or the redirect URIs", () => {
    const summary = oauthClientSummary(row({ clientSecretHash: "secret-hash-never-shown" }));
    expect(JSON.stringify(summary)).not.toContain("secret-hash-never-shown");
    expect(summary).not.toHaveProperty("redirectUrisJson");
  });

  test("a stored kind this Console does not know reads as dcr, which claims nothing verified", () => {
    const summary = oauthClientSummary(
      row({ registrationKind: "other" as ClientRow["registrationKind"], clientId: "https://app.example/meta.json" }),
    );
    expect(summary.registrationKind).toBe("dcr");
    expect(summary.clientHost).toBeNull();
  });

  test("a dcr client never shows a metadata read time, even when the column holds one", () => {
    expect(oauthClientSummary(row({ metadataFetchedAt: new Date("2026-11-20T08:30:00Z") })).metadataFetchedAt).toBeNull();
  });
});
