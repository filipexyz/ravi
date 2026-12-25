import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import { pageDomainCliError, pageSiteCliError } from "@/server/console/pages/cli-errors";
import { CLI_REFUSAL_REASONS, refusalDetails, refusalFromPayload } from "./errors";

/** What the caller can observe of a refusal: status, code, message and details, as bytes. */
function seen(error: { status: number; code: string; message: string; details?: Record<string, unknown> }) {
  return JSON.stringify({ s: error.status, c: error.code, m: error.message, d: error.details ?? null });
}

describe("CLI refusal details: the class of refusal, never the policy", () => {
  test("keeps only the set, well-formed keys", () => {
    expect(refusalDetails({ reason: "slug_unavailable", field: "slug" })).toEqual({
      reason: "slug_unavailable",
      field: "slug",
    });
    expect(refusalDetails({ reason: "Not A Reason" })).toBeUndefined();
    expect(refusalDetails({ reason: "x_y", field: "bad field!" })).toEqual({ reason: "x_y" });
  });

  test("takes the NAME of the first field error, never its message", () => {
    const details = refusalFromPayload({
      error: "validation_failed",
      fieldErrors: { hostnames: "At least one hostname is required for acme-secret-corp." },
    });
    expect(details).toEqual({ reason: "validation_failed", field: "hostnames" });
    expect(JSON.stringify(details)).not.toContain("acme-secret-corp");
    expect(refusalFromPayload({ error: "forbidden" }, { field: "slug" })).toEqual({ reason: "forbidden", field: "slug" });
  });

  test("a payload error outside the closed list is omitted, never passed through", () => {
    expect(refusalFromPayload({ error: "some_internal_thing_x" })).toBeUndefined();
    expect(refusalFromPayload({ error: "operation_unavailable" })).toBeUndefined();
    expect(CLI_REFUSAL_REASONS.has("project_not_found")).toBe(false);
    expect(CLI_REFUSAL_REASONS.has("project_forbidden")).toBe(false);
    expect(CLI_REFUSAL_REASONS.has("domain_binding_unavailable")).toBe(false);
    const mapped = pageSiteCliError(new ConsoleApiError(403, { error: "some_internal_thing_x" }));
    expect(mapped.details).toBeUndefined();
  });
});

describe("parity: a refusal never tells the caller whether something exists out of their reach", () => {
  test("a project that does not exist, one the caller cannot see and one that is hidden read the same (pages site)", () => {
    const missing = pageSiteCliError(new ConsoleApiError(404, { error: "project_not_found" }));
    const forbidden = pageSiteCliError(new ConsoleApiError(403, { error: "project_forbidden" }));
    expect(seen(missing)).toBe(seen(forbidden));
    expect(missing.details).toEqual({ reason: "project_unavailable" });
  });

  test("the same on the domains route", () => {
    const missing = pageDomainCliError(new ConsoleApiError(404, { error: "project_not_found" }));
    const forbidden = pageDomainCliError(new ConsoleApiError(403, { error: "project_forbidden" }));
    expect(seen(missing)).toBe(seen(forbidden));
    expect(missing.status).toBe(403);
    expect(missing.code).toBe("PROJECT_ACCESS_DENIED");
    expect(missing.details).toEqual({ reason: "project_unavailable" });
  });

  test("a hostname bound in ANOTHER organization reads as unavailable, with no hint of where", () => {
    const elsewhere = pageDomainCliError(new ConsoleApiError(409, { error: "domain_binding_unavailable" }));
    const unavailable = pageDomainCliError(new ConsoleApiError(409, { error: "domain_unavailable" }));
    expect(seen(elsewhere)).toBe(seen(unavailable));
    expect(elsewhere.details).toEqual({ reason: "domain_unavailable" });
    expect(JSON.stringify(elsewhere)).not.toMatch(/binding|organization|other/i);
  });

  test("only the caller's own state gets its own reason", () => {
    for (const [payloadError, reason] of [
      ["domain_claim_not_verified", "domain_claim_not_verified"],
      ["domain_binding_conflict", "domain_binding_conflict"],
      ["domain_binding_target_required", "domain_binding_target_required"],
      ["site_not_found", "site_not_found"],
      ["forbidden", "forbidden"],
    ] as const) {
      const mapped = pageDomainCliError(new ConsoleApiError(400, { error: payloadError }));
      expect(mapped.details).toEqual({ reason });
    }
  });

  test("an unknown domain error is an unavailable service with no details, as before", () => {
    const mapped = pageDomainCliError(new ConsoleApiError(500, { error: "boom" }));
    expect(mapped.status).toBe(503);
    expect(mapped.details).toBeUndefined();
  });

  test("a taken slug and a reserved slug read the same (no policy leak)", () => {
    const mapped = pageSiteCliError(new ConsoleApiError(409, { error: "slug_unavailable" }));
    expect(mapped.details).toEqual({ reason: "pages_host_slug_unavailable", field: "slug" });
    expect(JSON.stringify(mapped.details)).not.toMatch(/reserved|taken|prefix/i);
  });
});

describe("what the Ravi CLI would drop never leaves the Console", () => {
  test("only the fields the CLI names cross; the example and any role are the CLI's own", () => {
    expect(refusalDetails({ reason: "slug_unavailable", field: "slug" })).toEqual({
      reason: "slug_unavailable",
      field: "slug",
    });
    expect(refusalDetails({ reason: "validation_failed", field: "defaultVisibility" })).toEqual({
      reason: "validation_failed",
    });
    expect(refusalDetails({ reason: "validation_failed", field: "f".repeat(33) })).toEqual({
      reason: "validation_failed",
    });
    expect(refusalDetails({ reason: "x".repeat(49) })).toBeUndefined();
    // An extra key a caller passes is not copied.
    const details = refusalDetails({ reason: "forbidden", example: "luis-blog", requiredRole: "admin" } as never);
    expect(details).toEqual({ reason: "forbidden" });
  });
});
