import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { testRole } from "./authorization/test-helpers";

const ROLE_KEYS = ["owner", "admin", "developer", "viewer", "billing"];
import { SYNC_DOMAIN_WRITE_ACTIONS, UPLOAD_ONLY_SYNC_DOMAINS } from "./data-plane";
import { resolveConsoleFeatureAccess } from "./feature-access";
import daemonFixture from "./vault-inventory.daemon-fixture.json";
import {
  VAULT_INVENTORY_DOMAIN,
  assembleVaultInventories,
  canReadVaultInventory,
  type VaultInventoryRow,
} from "./vault-inventory";

const INSTALL_A = "11111111-1111-4111-8111-111111111111";
const INSTALL_B = "22222222-2222-4222-8222-222222222222";

function item(connection: string, extra: Record<string, unknown> = {}) {
  return {
    id: `slack:${connection}`,
    provider: "slack",
    connection,
    label: null,
    backend: "vault",
    secretRefAlias: `vault:slack:${connection}`,
    status: "active",
    scopes: ["chat:write"],
    owner: "luis",
    purpose: null,
    createdAt: 1,
    updatedAt: 2,
    rotatedAt: null,
    expiresAt: null,
    disabledAt: null,
    lastUsedAt: 3,
    storage: { available: true, exists: true, version: 2, createdAt: 1, updatedAt: 2, deleted: false },
    ...extra,
  };
}

function page(snapshotId: string, pageNo: number, pages: number, items: unknown[], extra: Record<string, unknown> = {}) {
  return {
    schema: "credentials.inventory/v1",
    snapshotId,
    page: pageNo,
    pages,
    generatedAt: 1_800_000_000_000,
    degraded: false,
    degradedReasons: [],
    total: 3,
    items,
    audit: pageNo === 1 ? [{ at: 5, provider: "slack", connection: "a", action: "chat.postMessage", decision: "allow", resultStatus: "secret_resolved", errorCode: null }] : [],
    ...extra,
  };
}

function row(sequence: number, installation: string | null, payload: unknown): VaultInventoryRow {
  return { sequence, originInstallationId: installation, payload, occurredAt: new Date(1_800_000_000_000 + sequence) };
}

describe("assembleVaultInventories", () => {
  it("joins the pages of one snapshot in page order", () => {
    const result = assembleVaultInventories([
      row(3, INSTALL_A, page("s1", 2, 2, [item("c")])),
      row(2, INSTALL_A, page("s1", 1, 2, [item("a"), item("b")])),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]!.items.map((entry) => entry.connection)).toEqual(["a", "b", "c"]);
    expect(result[0]!.audit).toHaveLength(1);
    expect(result[0]!.installationId).toBe(INSTALL_A);
  });

  it("never shows an incomplete snapshot; falls back to the newest complete one", () => {
    const result = assembleVaultInventories([
      row(10, INSTALL_A, page("new", 1, 2, [item("x")])), // page 2 of "new" never arrived
      row(5, INSTALL_A, page("old", 1, 1, [item("a")])),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]!.snapshotId).toBe("old");
    expect(result[0]!.items.map((entry) => entry.connection)).toEqual(["a"]);
  });

  it("shows nothing for an installation whose only snapshot is incomplete", () => {
    expect(assembleVaultInventories([row(1, INSTALL_A, page("s", 1, 3, [item("a")]))])).toEqual([]);
  });

  it("takes the installation from the authenticated row, never from the payload (N5a)", () => {
    const forged = page("s1", 1, 1, [item("a")], { installationId: INSTALL_B, originInstallationId: INSTALL_B });
    const result = assembleVaultInventories([row(1, INSTALL_A, forged)]);
    expect(result.map((inventory) => inventory.installationId)).toEqual([INSTALL_A]);
  });

  it("does not mix pages of two installations that share a snapshotId", () => {
    const result = assembleVaultInventories([
      row(2, INSTALL_B, page("same", 2, 2, [item("b2")])),
      row(1, INSTALL_A, page("same", 1, 2, [item("a1")])),
    ]);
    expect(result).toEqual([]);
  });

  it("keeps each installation's newest complete snapshot", () => {
    const result = assembleVaultInventories([
      row(9, INSTALL_B, page("b2", 1, 1, [item("b-new")])),
      row(7, INSTALL_A, page("a2", 1, 1, [item("a-new")])),
      row(3, INSTALL_A, page("a1", 1, 1, [item("a-old")])),
      row(2, INSTALL_B, page("b1", 1, 1, [item("b-old")])),
    ]);
    expect(Object.fromEntries(result.map((inventory) => [inventory.installationId, inventory.snapshotId]))).toEqual({
      [INSTALL_A]: "a2",
      [INSTALL_B]: "b2",
    });
  });

  it("ignores rows without an installation and payloads that do not validate", () => {
    const result = assembleVaultInventories([
      row(5, null, page("s", 1, 1, [item("a")])),
      row(4, INSTALL_A, { ...page("bad", 1, 1, [item("a")]), schema: "something/v9" }),
      row(3, INSTALL_A, page("long", 1, 1, [item("a", { label: "x".repeat(5_000) })])),
      row(2, INSTALL_A, page("ok", 1, 1, [item("a")])),
    ]);
    expect(result.map((inventory) => inventory.snapshotId)).toEqual(["ok"]);
  });

  it("does not let a page claim a different page count join the snapshot", () => {
    const result = assembleVaultInventories([
      row(3, INSTALL_A, page("s", 2, 3, [item("intruder")])),
      row(2, INSTALL_A, page("s", 2, 2, [item("b")])),
      row(1, INSTALL_A, page("s", 1, 2, [item("a")])),
    ]);
    expect(result[0]?.items.map((entry) => entry.connection)).toEqual(["a", "b"]);
  });
});

describe("page index guard", () => {
  it("a page numbered past `pages` never joins a snapshot and never throws", () => {
    const out = assembleVaultInventories([
      row(1, INSTALL_A, page("forged", 1, 2, [item("a")])),
      row(2, INSTALL_A, { ...page("forged", 2, 2, [item("b")]), page: 3 }),
    ]);
    expect(out).toEqual([]);
  });

  it("refuses a snapshot claiming more pages than the cap", () => {
    const complete = (pages: number) =>
      Array.from({ length: pages }, (_, index) => row(index + 1, INSTALL_A, page("big", index + 1, pages, [item(`c${index}`)])));
    expect(assembleVaultInventories(complete(50))[0]!.items).toHaveLength(50);
    expect(assembleVaultInventories(complete(51))).toEqual([]);
    const items = (count: number) => Array.from({ length: count }, (_, index) => item(`i${index}`));
    expect(assembleVaultInventories([row(1, INSTALL_A, page("wide", 1, 1, items(500)))])[0]!.items).toHaveLength(500);
    expect(assembleVaultInventories([row(1, INSTALL_A, page("wide", 1, 1, items(501)))])).toEqual([]);
  });
});

describe("payloads the daemon actually emits", () => {
  it("accepts every page the ravi daemon produced (fixture generated by src/credentials/inventory-sync.ts)", () => {
    const pages = daemonFixture.pages as Array<{ page: number; items: unknown[] }>;
    expect(pages.length).toBeGreaterThan(1);
    const result = assembleVaultInventories(pages.map((payload, index) => row(index + 1, INSTALL_A, payload)));
    expect(result).toHaveLength(1);
    expect(result[0]!.items).toHaveLength(pages.reduce((sum, entry) => sum + entry.items.length, 0));
    expect(result[0]!.audit.length).toBeGreaterThan(0);
  });

  it("accepts a page 1 that carries the audit and no item", () => {
    const result = assembleVaultInventories([
      row(1, INSTALL_A, page("s1", 1, 2, [])),
      row(2, INSTALL_A, page("s1", 2, 2, [item("big")])),
    ]);
    expect(result[0]!.items.map((entry) => entry.connection)).toEqual(["big"]);
    expect(result[0]!.audit).toHaveLength(1);
  });
});

describe("sync download", () => {
  it("never serves the vault inventory domain (the download has no role check)", () => {
    expect(UPLOAD_ONLY_SYNC_DOMAINS.has(VAULT_INVENTORY_DOMAIN)).toBe(true);
  });
});

describe("canReadVaultInventory", () => {
  it("the default roles: organization.vault.read and organization.vault.report are owner and admin only", () => {
    const holders = (action: string) => ROLE_KEYS.filter((key) => testRole(key).actions.has(action as never)).sort();
    expect(holders("organization.vault.read")).toEqual(["admin", "owner"]);
    expect(holders("organization.vault.report")).toEqual(["admin", "owner"]);
    expect(SYNC_DOMAIN_WRITE_ACTIONS.get(VAULT_INVENTORY_DOMAIN)).toBe("organization.vault.report");
  });

  it("the console.vault feature gate admits exactly the roles the catalog grants", () => {
    for (const role of ROLE_KEYS) {
      const access = resolveConsoleFeatureAccess({ organizationId: "org", role: testRole(role), plan: "free" }).byKey["console.vault"];
      expect({ role, enabled: access.enabled }).toEqual({
        role,
        enabled: testRole(role).actions.has("organization.vault.read"),
      });
    }
  });

  it("only active owners and admins", () => {
    expect(canReadVaultInventory({ role: testRole("owner"), status: "active" })).toBe(true);
    expect(canReadVaultInventory({ role: testRole("admin"), status: "active" })).toBe(true);
    for (const role of ["developer", "viewer", "member", ""]) {
      expect(canReadVaultInventory({ role: testRole(role), status: "active" })).toBe(false);
    }
    expect(canReadVaultInventory({ role: testRole("owner"), status: "invited" })).toBe(false);
    expect(canReadVaultInventory({ role: testRole("admin"), status: "suspended" })).toBe(false);
  });
});

describe("vault screen renders plain text only (N5b)", () => {
  it("no HTML injection or markdown rendering in the vault feature files", () => {
    const dir = join(import.meta.dir, "../../features/vault");
    for (const file of readdirSync(dir)) {
      const source = readFileSync(join(dir, file), "utf8");
      expect({ file, html: source.includes("dangerouslySetInnerHTML") }).toEqual({ file, html: false });
      expect({ file, markdown: /react-markdown|marked|markdown-it/.test(source) }).toEqual({ file, markdown: false });
      // No link or navigation built from inventory data (N3 of the #151 review).
      expect({ file, link: /href=|<a[\s>]|<Link[\s>]|window\.open|location\./.test(source) }).toEqual({ file, link: false });
    }
  });
});
