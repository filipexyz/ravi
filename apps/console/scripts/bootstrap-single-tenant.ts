import { readFile } from "node:fs/promises";
import { getOidcConfig } from "../src/lib/auth/oidc-config";
import { parseOidcBootstrap } from "../src/lib/auth/oidc-bootstrap";

// This script never infers a dev database or inherits auth from a local identity.
if (process.env.RAVI_AUTH_MODE !== "oidc" || process.env.RAVI_SINGLE_TENANT_BOOTSTRAP !== "true" || !process.env.DATABASE_URL) {
  throw new Error("Bootstrap requires explicit OIDC mode, RAVI_SINGLE_TENANT_BOOTSTRAP=true and DATABASE_URL.");
}
const manifestPath = process.argv[2];
if (!manifestPath) throw new Error("Usage: bun scripts/bootstrap-single-tenant.ts <manifest.json>");
const config = getOidcConfig();
const manifest = parseOidcBootstrap(JSON.parse(await readFile(manifestPath, "utf8")), config);
const { applyOidcBootstrap } = await import("../src/lib/auth/oidc-provision");
const { dbClient } = await import("../src/server/db");

try {
  await applyOidcBootstrap(manifest, config);
  console.log(`Single-tenant bootstrap verified: ${manifest.users.length} explicitly provisioned identities.`);
} finally {
  await dbClient.end();
}
