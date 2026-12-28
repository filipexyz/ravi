import { describe, expect, test } from "bun:test";

import { bridgeClassesBodyExpands, mcpSettingsRequestRefusal, orgSettingsBodyExpands } from "./settings-request";

// The "Allow changes" and skills switches: same-origin requests only, and never expanded from an impersonated session.
// See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Capability classes; Skills).
const URL_BASE = "https://console.plataforma.example.test/api/internal/mcp/settings";

function patch(headers: Record<string, string>) {
  return new Request(URL_BASE, { method: "PATCH", headers });
}

const person = { initialAuth: {} };
const impersonated = { initialAuth: { impersonator: { email: "pessoa-27@example.test", reason: "help" } } };

describe("MCP settings request checks", () => {
  test("refuses a request that is not from the Console's own pages", () => {
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }, {}] as Array<Record<string, string>>) {
      expect(mcpSettingsRequestRefusal({ request: patch(headers), auth: person, expandsAuthority: false })).toEqual({ status: 403, code: "forbidden" });
    }
    expect(mcpSettingsRequestRefusal({ request: patch({ "sec-fetch-site": "same-origin" }), auth: person, expandsAuthority: true })).toBeNull();
    expect(mcpSettingsRequestRefusal({ request: patch({ origin: "https://console.plataforma.example.test" }), auth: person, expandsAuthority: true })).toBeNull();
  });

  test("refuses an impersonated session only when the change expands authority", () => {
    const sameOrigin = patch({ "sec-fetch-site": "same-origin" });
    expect(mcpSettingsRequestRefusal({ request: sameOrigin, auth: impersonated, expandsAuthority: true })).toEqual({ status: 403, code: "impersonation" });
    expect(mcpSettingsRequestRefusal({ request: sameOrigin, auth: impersonated, expandsAuthority: false })).toBeNull();
  });

  test("tells which bodies expand authority", () => {
    expect(bridgeClassesBodyExpands({ allowedCapabilityClasses: ["read", "write"] })).toBe(true);
    expect(bridgeClassesBodyExpands({ allowedCapabilityClasses: ["read"] })).toBe(false);
    expect(bridgeClassesBodyExpands(null)).toBe(false);
    expect(orgSettingsBodyExpands({ skillsEnabled: true })).toBe(true);
    expect(orgSettingsBodyExpands({ skillsEnabled: false })).toBe(false);
    expect(orgSettingsBodyExpands("true")).toBe(false);
  });
});
