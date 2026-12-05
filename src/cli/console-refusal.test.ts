import { describe, expect, it } from "bun:test";
import { CloudAuthError } from "../cloud-auth/errors.js";
import { cloudErrorToContractError } from "./cloud-error-contract.js";
import { consoleRefusalNextStep, describeConsoleRefusal, projectConsoleRefusal } from "./console-refusal.js";

const SLUG = { reason: "slug_unavailable", field: "slug", example: "luis-blog" };
const MARK = "[redacted:provider.body]";
// Built at run time: a literal token-shaped string is refused by GitHub push protection.
const STRIPE_SHAPED = ["sk", "live", "51HxABCDEFghijklmnopQRSTuvwx1234567890"].join("_");

function envelopeOf(
  code: ConstructorParameters<typeof CloudAuthError>[0],
  options: ConstructorParameters<typeof CloudAuthError>[2],
) {
  return cloudErrorToContractError(
    "projects create",
    new CloudAuthError(code, "remote body that is never shown", options),
  ).envelope().error;
}

describe("projectConsoleRefusal: a closed shape, never prose", () => {
  it("keeps reason, field, example and a listed role when each has the right shape", () => {
    expect(projectConsoleRefusal({ ...SLUG, requiredRole: "admin" })).toEqual({
      reason: "slug_unavailable",
      field: "slug",
      example: "luis-blog",
      requiredRole: "admin",
    });
  });

  it("ignores free-text rule from the Console: prose never crosses", () => {
    const refusal = projectConsoleRefusal({
      reason: "x_y",
      rule: `token ${STRIPE_SHAPED} is invalid`,
    });
    expect(refusal).toEqual({ reason: "x_y" });
    expect(JSON.stringify(refusal)).not.toContain("sk_live");
  });

  it("returns nothing without a usable reason (a Console that sends none keeps today's copy)", () => {
    expect(projectConsoleRefusal(undefined)).toBeUndefined();
    expect(projectConsoleRefusal({})).toBeUndefined();
    expect(projectConsoleRefusal({ reason: "Not A Reason" })).toBeUndefined();
    expect(projectConsoleRefusal({ reason: 7 })).toBeUndefined();
    expect(projectConsoleRefusal(["slug_unavailable"])).toBeUndefined();
  });

  it("drops a reason shaped like a key or a provider dump", () => {
    expect(projectConsoleRefusal({ reason: "4f3c2a1b9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b" })).toBeUndefined();
    expect(projectConsoleRefusal({ reason: "private_provider_body" })).toBeUndefined();
    expect(projectConsoleRefusal({ reason: "abcdef0123456789abcdef0123456789" })).toBeUndefined();
  });

  it("drops each field out of its shape, keeping the rest", () => {
    expect(
      projectConsoleRefusal({
        reason: "slug_unavailable",
        field: "/etc/ravi/secret.env",
        example: "Has Spaces",
        requiredRole: "superuser",
      }),
    ).toEqual({ reason: "slug_unavailable" });
  });

  it("an example that is a key, a hex digest or a dump never passes", () => {
    for (const example of [
      "4f3c2a1b9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b",
      "sk-live51hxabcdefghijklmnopqrstuvwx12345",
      "abcdefghijklmnopqrstuvwxyz0123456789abcd",
      "/etc/ravi/secret.env",
    ]) {
      expect(projectConsoleRefusal({ reason: "x_y", example })).toEqual({ reason: "x_y" });
    }
  });

  it("describes the refusal with Ravi's own copy and names the next step", () => {
    const refusal = projectConsoleRefusal(SLUG);
    expect(describeConsoleRefusal(refusal!)).toBe(
      "Console refused it: slug_unavailable (input: slug). that slug is not available in this organization. a value that passes: luis-blog.",
    );
    expect(consoleRefusalNextStep(refusal!)).toBe("use a slug such as luis-blog, then retry");
    expect(consoleRefusalNextStep({ reason: "role_required", requiredRole: "admin" })).toBe(
      "ask someone with the admin role to run it or to grant the role, then retry",
    );
    expect(consoleRefusalNextStep({ reason: "bad", field: "name" })).toBe(
      "change name so it passes the rule above, then retry",
    );
    expect(consoleRefusalNextStep({ reason: "bad" })).toBeUndefined();
  });
});

describe("cloudErrorToContractError carries the Console's reason to the agent", () => {
  it("PAYLOAD_INVALID names the refusal, the input and a value that passes", () => {
    const envelope = envelopeOf("PAYLOAD_INVALID", { status: 400, details: SLUG });
    expect(envelope.message).toContain("slug_unavailable");
    expect(envelope.message).toContain("input: slug");
    expect(envelope.message).toContain("luis-blog");
    expect(envelope.suggestedAction).toBe("use a slug such as luis-blog, then retry");
    expect(envelope.issues).toEqual([{ path: ["slug"], code: "slug_unavailable", message: "slug_unavailable" }]);
  });

  it("the remote body is still discarded and still marked, even when the refusal is shown", () => {
    const envelope = envelopeOf("PAYLOAD_INVALID", { status: 400, details: SLUG });
    expect(envelope.cause).toContain(MARK);
    expect(JSON.stringify(envelope)).not.toContain("remote body that is never shown");
  });

  it("PROJECT_ACCESS_DENIED with a reason the Console sends today says which refusal", () => {
    for (const [reason, copy] of [
      ["missing_scope", "the access this call needs was not granted"],
      ["project_forbidden", "you do not have access to this project"],
      ["site_not_found", "the Pages host was not found in this project"],
    ] as const) {
      const envelope = envelopeOf("PROJECT_ACCESS_DENIED", { status: 403, details: { reason } });
      expect(envelope.message).toContain("Console project access was denied.");
      expect(envelope.message).toContain(reason);
      expect(envelope.message).toContain(copy);
      expect(envelope.cause).toContain(MARK);
    }
  });

  it("the reasons that hide who owns what read the same on both sides of the hiding", () => {
    const missing = envelopeOf("PROJECT_ACCESS_DENIED", { status: 403, details: { reason: "project_unavailable" } });
    expect(missing.message).toContain("the project does not exist or you do not have access to it");
    const domain = envelopeOf("PAYLOAD_INVALID", {
      status: 400,
      details: { reason: "domain_unavailable", field: "domain" },
    });
    expect(domain.message).toContain("that domain is not available");
    expect(domain.message).not.toContain("organization");
  });

  it("an error built on this machine (no HTTP status) never reads as a Console refusal", () => {
    const envelope = envelopeOf("PAYLOAD_INVALID", { details: { reason: "not_a_page_host" } });
    expect(envelope.message).not.toContain("Console refused it");
    expect(envelope.message).not.toContain("not_a_page_host");
  });

  it("a Console that sends no details keeps exactly today's copy", () => {
    const envelope = envelopeOf("PROJECT_ACCESS_DENIED", { status: 403 });
    expect(envelope.message).toBe("Console project access was denied.");
    expect(envelope.suggestedAction).toBe("request the required Console access before retrying");
  });

  it("a refusal on a code outside the list is ignored", () => {
    const envelope = envelopeOf("SERVER_UNAVAILABLE", { status: 503, details: SLUG });
    expect(envelope.message).toBe("Console service is unavailable.");
  });

  it("a refusal on a nested cause does not lift the marker or show its text", () => {
    const inner = new CloudAuthError("PAYLOAD_INVALID", "inner remote body", { status: 400, details: SLUG });
    const envelope = cloudErrorToContractError(
      "projects create",
      new CloudAuthError("SERVER_UNAVAILABLE", "outer", { status: 503, cause: inner }),
    ).envelope().error;
    expect(envelope.cause).toContain(MARK);
    expect(envelope.cause).not.toContain("slug_unavailable");
  });

  it("a free-text rule, a key-shaped example and an unlisted role never reach the envelope", () => {
    const envelope = envelopeOf("PAYLOAD_INVALID", {
      status: 400,
      details: {
        reason: "role_required",
        rule: `token ${STRIPE_SHAPED} is invalid; see /etc/ravi/secret.env; cpf 123.456.789-00`,
        example: "4f3c2a1b9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b",
        requiredRole: "superuser",
      },
    });
    const text = JSON.stringify(envelope);
    for (const leak of ["sk_live", "/etc/ravi", "123.456.789", "4f3c2a1b", "superuser"])
      expect(text).not.toContain(leak);
    expect(envelope.message).toContain("role_required");
  });
});

describe("the refusal issue joins the issues the error already carries", () => {
  it("keeps an existing issue and adds the refusal's field once", () => {
    const envelope = envelopeOf("PAYLOAD_INVALID", {
      status: 400,
      issues: [{ path: ["name"], code: "invalid", message: "Name is required" }],
      details: SLUG,
    });
    expect(envelope.issues).toEqual([
      { path: ["name"], code: "invalid", message: "Name is required" },
      { path: ["slug"], code: "slug_unavailable", message: "slug_unavailable" },
    ]);
  });

  it("does not add the same refusal issue twice", () => {
    const envelope = envelopeOf("PAYLOAD_INVALID", {
      status: 400,
      issues: [{ path: ["slug"], code: "slug_unavailable", message: "slug_unavailable" }],
      details: SLUG,
    });
    expect(envelope.issues).toHaveLength(1);
  });
});
