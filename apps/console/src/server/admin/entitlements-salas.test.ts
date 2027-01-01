import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { testRole } from "@/server/console/authorization/test-helpers";
import { parseAdminEntitlementGrantBody } from "./entitlements";
import { createHash } from "node:crypto";
import { confirmSalas, previewSalas, type SalasScope } from "./entitlements-salas";

const id = "10000000-0000-4000-8000-000000000001";
const scope: SalasScope = {
  organization: { id, slug: "synthetic", name: "Synthetic", status: "active" },
  roles: [testRole("owner", "organization", id), testRole("admin", "organization", id), testRole("project_admin", "project", id)],
  eligibleMembers: 2,
  entitlement: null,
};
const before = previewSalas(scope, "operator");
const body = { enabled: true, preview: before.preview, reason: "Synthetic check", confirmed: true };
const row = { id: "test", key: "console.salas", valueJson: { enabled: true }, source: "manage_salas",
  startsAt: null, endsAt: null, updatedAt: new Date(0) };

describe("Salas operator confirmation", () => {
  test("any active client reaches a preview: activation is the operator's decision, not a code gate", () => {
    expect(() => parseAdminEntitlementGrantBody({
      featureKey: "console.salas", organizationRef: id, reason: "Synthetic check",
    })).toThrow();
    expect(before).toEqual({
      organization: scope.organization, enabled: false, roleKeys: ["owner"], eligibleMembers: 2,
      blocked: null, record: "none", preview: before.preview,
    });
    expect(before.preview).toMatch(/^[a-f0-9]{64}$/);
    expect(confirmSalas(scope, "operator", body)).toMatchObject({ enabled: true, reason: "Synthetic check" });
    // Another client gets its own preview, bound to its own organization.
    const other = { ...scope, organization: { ...scope.organization, id: "20000000-0000-4000-8000-0000000000aa", slug: "other" } };
    const otherPreview = previewSalas(other, "operator");
    expect(otherPreview.blocked).toBeNull();
    expect(otherPreview.preview).not.toBe(before.preview);
    expect(() => confirmSalas(other, "operator", body)).toThrow("salas_preview_changed");
  });

  test("an inactive client cannot be enabled, but its own record can still be revoked", () => {
    const inactive = { ...scope, organization: { ...scope.organization, status: "suspended" } };
    expect(previewSalas(inactive, "operator")).toMatchObject({ blocked: "inactive", preview: null });
    expect(() => confirmSalas(inactive, "operator", body)).toThrow("salas_change_blocked");
    const enabled = { ...inactive, entitlement: { ...row } };
    const preview = previewSalas(enabled, "operator");
    expect(preview).toMatchObject({ enabled: true, blocked: null, record: "own" });
    const revoke = { enabled: false, confirmed: true, preview: preview.preview, reason: "Synthetic revoke" };
    expect(confirmSalas(enabled, "operator", revoke)).toMatchObject({ enabled: false });
  });

  test("scheduled or externally owned records are never replaced or revoked here", () => {
    for (const delta of [{ source: "manual" }, { startsAt: new Date(0) }, { endsAt: new Date(8.64e15) }]) {
      const candidate = { ...scope, entitlement: { ...row, ...delta } };
      expect(previewSalas(candidate, "operator"), JSON.stringify(delta))
        .toMatchObject({ blocked: "managed_elsewhere", record: "other", enabled: true, preview: null });
      const revoke = { enabled: false, confirmed: true, preview: "a".repeat(64), reason: "Synthetic revoke" };
      expect(() => confirmSalas(candidate, "operator", revoke)).toThrow("salas_change_blocked");
    }
  });

  test("the preview digest is built from the documented inputs only", () => {
    const reference = createHash("sha256").update(JSON.stringify({
      operatorId: "operator", organization: scope.organization, enabled: false, eligibleMembers: 2, roleKeys: ["owner"],
      revision: null, updatedAt: null,
    })).digest("hex");
    expect(before.preview).toBe(reference);
  });

  test("refuses silent expansion, missing confirmation, empty reason and stale scope", () => {
    for (const extra of [{ enabled: undefined }, { confirmed: false }, { reason: "   " }, { preview: "" },
      { projectId: "only-this-project" }, { organizationId: id }, { operatorId: "spoofed" }, { enabled: "true" }]) {
      expect(() => confirmSalas(scope, "operator", { ...body, ...extra })).toThrow("invalid_salas_confirmation");
    }
    expect(() => confirmSalas(scope, "someone-else", body)).toThrow("salas_preview_changed");
    for (const changed of [{ eligibleMembers: 3 }, { roles: [] }, { organization: { ...scope.organization, slug: "renamed" } }]) {
      expect(() => confirmSalas({ ...scope, ...changed }, "operator", body)).toThrow("salas_preview_changed");
    }
    // Confirming the state it already is in is a stale preview, not a second write.
    const on = { ...scope, entitlement: { ...row } };
    expect(() => confirmSalas(on, "operator", { ...body, preview: previewSalas(on, "operator").preview })).toThrow("salas_preview_changed");
    // Revoking a client that has no record is the same: 409, not 403.
    expect(() => confirmSalas(scope, "operator", { ...body, enabled: false })).toThrow("salas_preview_changed");
  });

  test("real route, operator checks and transactional audit with isolated doubles", async () => {
    // Bun module mocks must never leak into other test files.
    // Resolved from this file and run from the Console root, so it works from the repository root too (where CI runs it).
    const run = Bun.spawn([process.execPath, "test", "./src/server/admin/entitlements-salas.isolated.ts"], {
      cwd: join(import.meta.dir, "../../.."),
      stdout: "pipe", stderr: "pipe", env: { ...process.env, DATABASE_URL: "postgres://fixture@127.0.0.1:1/fixture" },
    });
    const [code, out, err] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
    expect(code, out + err).toBe(0);
    expect(out + err).toContain("1 pass");
  }, 15000);
});
