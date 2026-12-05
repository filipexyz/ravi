import { describe, expect, it } from "bun:test";
import { CloudAuthError } from "../cloud-auth/errors.js";
import { cloudErrorToContractError } from "./cloud-error-contract.js";
import { consoleRefusalNextStep, describeConsoleRefusal, projectConsoleRefusal } from "./console-refusal.js";

const SLUG_RESERVED = { reason: "slug_reserved", field: "slug", example: "luis-blog" };

describe("projectConsoleRefusal: a closed shape, never the body", () => {
  it("keeps reason, field, rule, example and role when each has the right shape", () => {
    expect(
      projectConsoleRefusal({
        reason: "slug_reserved",
        field: "slug",
        rule: "The slug blog is reserved by the platform",
        example: "luis-blog",
        requiredRole: "admin",
      }),
    ).toEqual({
      reason: "slug_reserved",
      field: "slug",
      rule: "The slug blog is reserved by the platform",
      example: "luis-blog",
      requiredRole: "admin",
    });
  });

  it("returns nothing without a usable reason (an older Console keeps today's copy)", () => {
    expect(projectConsoleRefusal(undefined)).toBeUndefined();
    expect(projectConsoleRefusal({})).toBeUndefined();
    expect(projectConsoleRefusal({ reason: "Not A Reason" })).toBeUndefined();
    expect(projectConsoleRefusal({ reason: 7 })).toBeUndefined();
    expect(projectConsoleRefusal(["slug_reserved"])).toBeUndefined();
  });

  it("drops each field that does not have the expected shape, keeping the rest", () => {
    expect(
      projectConsoleRefusal({
        reason: "slug_reserved",
        field: "slug; DROP TABLE",
        rule: "see https://console.example/internal for the rule",
        example: "Has Spaces",
        requiredRole: "ADMIN!",
      }),
    ).toEqual({ reason: "slug_reserved" });
  });

  it("never lets a provider dump or a secret through the rule text", () => {
    expect(projectConsoleRefusal({ reason: "x_y", rule: "PRIVATE_PROVIDER_BODY_8K2R refused" })).toEqual({
      reason: "x_y",
    });
    expect(projectConsoleRefusal({ reason: "x_y", rule: "Bearer abc.def.ghi was refused" })).toEqual({ reason: "x_y" });
    expect(projectConsoleRefusal({ reason: "x_y", rule: "a".repeat(201) })).toEqual({ reason: "x_y" });
  });

  it("describes the refusal and the next step", () => {
    const refusal = projectConsoleRefusal(SLUG_RESERVED);
    expect(refusal).toBeDefined();
    expect(describeConsoleRefusal(refusal!)).toBe(
      "Console refused it: slug_reserved (input: slug). a value that passes: luis-blog.",
    );
    expect(consoleRefusalNextStep(refusal!)).toBe("use a slug such as luis-blog, then retry");
    expect(consoleRefusalNextStep({ reason: "no_role", requiredRole: "admin" })).toBe(
      "ask someone with the admin role to run it or to grant the role, then retry",
    );
    expect(consoleRefusalNextStep({ reason: "bad", field: "name" })).toBe(
      "change name so it passes the rule above, then retry",
    );
    expect(consoleRefusalNextStep({ reason: "bad" })).toBeUndefined();
  });
});

describe("cloudErrorToContractError carries the Console's reason to the agent", () => {
  it("PAYLOAD_INVALID names the rule, the input and a value that passes (reserved slug)", () => {
    const error = cloudErrorToContractError(
      "projects create",
      new CloudAuthError("PAYLOAD_INVALID", "The request payload is invalid.", { status: 400, details: SLUG_RESERVED }),
    );
    const envelope = error.envelope().error;
    expect(envelope.message).toContain("slug_reserved");
    expect(envelope.message).toContain("input: slug");
    expect(envelope.message).toContain("luis-blog");
    expect(envelope.cause).not.toContain("[redacted:provider.body]");
    expect(envelope.suggestedAction).toBe("use a slug such as luis-blog, then retry");
    expect(envelope.issues).toEqual([{ path: ["slug"], code: "slug_reserved", message: "slug_reserved" }]);
  });

  it("PROJECT_ACCESS_DENIED says which rule denied, instead of a bare denial", () => {
    const error = cloudErrorToContractError(
      "pages domains",
      new CloudAuthError("PROJECT_ACCESS_DENIED", "Forbidden", {
        status: 403,
        details: {
          reason: "domain_requires_admin",
          requiredRole: "admin",
          rule: "Binding a domain needs the admin role",
        },
      }),
    );
    const envelope = error.envelope().error;
    expect(envelope.message).toContain("Console project access was denied.");
    expect(envelope.message).toContain("domain_requires_admin");
    expect(envelope.message).toContain("Binding a domain needs the admin role");
    expect(envelope.message).toContain("requires the admin role");
    expect(envelope.cause).not.toContain("[redacted:provider.body]");
    expect(envelope.suggestedAction).toBe("ask someone with the admin role to run it or to grant the role, then retry");
  });

  it("an older Console with no details keeps exactly today's copy", () => {
    const error = cloudErrorToContractError(
      "pages domains",
      new CloudAuthError("PROJECT_ACCESS_DENIED", "Forbidden", { status: 403 }),
    );
    const envelope = error.envelope().error;
    expect(envelope.message).toBe("Console project access was denied.");
    expect(envelope.suggestedAction).toBe("request the required Console access before retrying");
  });

  it("a refusal on a code outside the list is ignored (no copy is taken from an unrelated error)", () => {
    const error = cloudErrorToContractError(
      "pages ship",
      new CloudAuthError("SERVER_UNAVAILABLE", "boom", { status: 503, details: SLUG_RESERVED }),
    );
    expect(error.envelope().error.message).toBe("Console service is unavailable.");
  });

  it("an unsafe reason never reaches the message", () => {
    const error = cloudErrorToContractError(
      "pages ship",
      new CloudAuthError("PAYLOAD_INVALID", "x", {
        status: 400,
        details: { reason: "bad_input", rule: "PRIVATE_PROVIDER_BODY_8K2R refused" },
      }),
    );
    const text = JSON.stringify(error.envelope());
    expect(text).not.toContain("PRIVATE_PROVIDER_BODY_8K2R");
    expect(error.envelope().error.message).toContain("bad_input");
  });
});

describe("the refusal issue joins the issues the error already carries", () => {
  it("keeps an existing issue and adds the refusal's field once", () => {
    const error = cloudErrorToContractError(
      "projects create",
      new CloudAuthError("PAYLOAD_INVALID", "x", {
        status: 400,
        issues: [{ path: ["name"], code: "invalid", message: "Name is required" }],
        details: SLUG_RESERVED,
      }),
    );
    expect(error.envelope().error.issues).toEqual([
      { path: ["name"], code: "invalid", message: "Name is required" },
      { path: ["slug"], code: "slug_reserved", message: "slug_reserved" },
    ]);
  });

  it("does not add the same refusal issue twice", () => {
    const error = cloudErrorToContractError(
      "projects create",
      new CloudAuthError("PAYLOAD_INVALID", "x", {
        status: 400,
        issues: [{ path: ["slug"], code: "slug_reserved", message: "slug_reserved" }],
        details: SLUG_RESERVED,
      }),
    );
    expect(error.envelope().error.issues).toHaveLength(1);
  });
});
