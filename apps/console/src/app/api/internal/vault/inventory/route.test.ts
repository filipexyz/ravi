import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { POST } from "./route";

describe("POST /api/internal/vault/inventory", () => {
  const saved = { anonymous: process.env.RAVI_CONSOLE_ANONYMOUS_MODE, workos: process.env.WORKOS_API_KEY };

  beforeEach(() => {
    delete process.env.RAVI_CONSOLE_ANONYMOUS_MODE;
    delete process.env.WORKOS_API_KEY;
  });

  afterEach(() => {
    if (saved.anonymous === undefined) delete process.env.RAVI_CONSOLE_ANONYMOUS_MODE;
    else process.env.RAVI_CONSOLE_ANONYMOUS_MODE = saved.anonymous;
    if (saved.workos === undefined) delete process.env.WORKOS_API_KEY;
    else process.env.WORKOS_API_KEY = saved.workos;
  });

  test("refuses a request without a session", async () => {
    const response = await POST(new Request("https://console.example.test/api/internal/vault/inventory", { method: "POST" }));
    expect(response.status).toBe(401);
  });

  test("reads only behind the console.vault gate and the catalog role check, in that order", () => {
    // The gate (feature catalog roles) and canReadVaultInventory (authorization catalog) are both
    // pinned here; the role sets they decide are tested in vault-inventory.test.ts.
    const source = readFileSync(join(import.meta.dir, "route.ts"), "utf8");
    const gate = source.indexOf('assertInternalConsoleFeature(workspace, "console.vault", requestId)');
    const gateReturn = source.indexOf("if (featureError) return featureError;");
    const role = source.indexOf('if (!canReadVaultInventory(workspace.membership)) return jsonError(403, "vault_forbidden", requestId);');
    const read = source.indexOf("listVaultInventories(workspace.organization.id)");
    expect(gate).toBeGreaterThan(0);
    expect(gateReturn).toBeGreaterThan(gate);
    expect(role).toBeGreaterThan(gateReturn);
    expect(read).toBeGreaterThan(role);
  });
});
