/**
 * Operator command of a single-tenant OIDC installation: adds one person to the bootstrap manifest and applies it.
 *
 *   bun scripts/add-single-tenant-member.ts <manifest.json> --subject <IdP subject> --email <email> --name <name> [--role viewer]
 *
 * What it does: provisions the person by issuer and subject (the `sub` the IdP signs in with), with a Ravi user ID
 * derived from them, the given email and role, exactly as `scripts/bootstrap-single-tenant.ts` does for the people the
 * installer created. Running it again for the same person changes nothing.
 * What it never does: link an identity by email, create anyone at sign-in, reactivate a removed member or a disabled
 * user, rewrite an existing person's subject, email or role, or touch a database holding another organization. Any of
 * those is refused and leaves the manifest as it was. A different name is refused only against the manifest; the
 * database keeps the name it has. After a crash between the database and the file, run it again with the same values. Requires RAVI_AUTH_MODE=oidc, RAVI_SINGLE_TENANT_BOOTSTRAP=true
 * and DATABASE_URL, like the bootstrap.
 */
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { getOidcConfig } from "../src/lib/auth/oidc-config";
import { addOidcBootstrapUser, parseOidcBootstrap, type OidcBootstrapRole } from "../src/lib/auth/oidc-bootstrap";

const ROLES = ["owner", "admin", "developer", "viewer", "billing"] as const;

if (process.env.RAVI_AUTH_MODE !== "oidc" || process.env.RAVI_SINGLE_TENANT_BOOTSTRAP !== "true" || !process.env.DATABASE_URL) {
  throw new Error("Adding a member requires explicit OIDC mode, RAVI_SINGLE_TENANT_BOOTSTRAP=true and DATABASE_URL.");
}
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { subject: { type: "string" }, email: { type: "string" }, name: { type: "string" }, role: { type: "string", default: "viewer" } },
});
const manifestPath = positionals[0];
if (!manifestPath || !values.subject?.trim() || !values.email?.trim() || !values.name?.trim()) {
  throw new Error("Usage: bun scripts/add-single-tenant-member.ts <manifest.json> --subject <sub> --email <email> --name <name> [--role viewer]");
}
const role = values.role as OidcBootstrapRole;
if (!(ROLES as readonly string[]).includes(role)) throw new Error(`--role must be one of: ${ROLES.join(", ")}.`);

const config = getOidcConfig();
const current = parseOidcBootstrap(JSON.parse(await readFile(manifestPath, "utf8")), config);
const { manifest, added, user } = addOidcBootstrapUser(current, { subject: values.subject, email: values.email, name: values.name, role }, config);
const { applyOidcBootstrap } = await import("../src/lib/auth/oidc-provision");
const { dbClient } = await import("../src/server/db");

try {
  // Only this person is applied: the others may have been removed or given another role in the Console since, and
  // that is not re-checked or undone here. The database first: a refusal there leaves the manifest untouched. The
  // manifest is written in place (it is usually a single bind-mounted file), and only when the person is new to it.
  const { createdMemberships } = await applyOidcBootstrap({ ...manifest, users: [user] }, config);
  if (added) await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(added || createdMemberships
    ? `Added ${values.email.trim().toLowerCase()} as ${role}; they can sign in with that IdP account now.`
    : `${values.email.trim().toLowerCase()} was already provisioned; nothing changed.`);
} finally {
  await dbClient.end();
}
