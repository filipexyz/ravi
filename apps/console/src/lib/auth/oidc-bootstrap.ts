import { createHash } from "node:crypto";
import { z } from "zod";

const manifestSchema = z.object({
  issuer: z.string().url(),
  organization: z.object({ id: z.string().uuid(), slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), name: z.string().trim().min(1) }),
  users: z.array(z.object({
    id: z.string().uuid(), subject: z.string().min(1), email: z.string().email().transform((value) => value.toLowerCase()),
    name: z.string().trim().min(1), role: z.enum(["owner", "admin", "developer", "viewer", "billing"]),
  })).min(1),
}).strict();

export function parseOidcBootstrap(value: unknown, expected: { issuer: string; organizationId: string }) {
  const manifest = manifestSchema.parse(value);
  if (manifest.issuer !== expected.issuer || manifest.organization.id !== expected.organizationId) {
    throw new Error("Bootstrap does not match installation issuer/organization.");
  }
  for (const key of ["id", "subject", "email"] as const) {
    if (new Set(manifest.users.map((user) => user[key])).size !== manifest.users.length) {
      throw new Error(`Duplicate bootstrap ${key}.`);
    }
  }
  if (!manifest.users.some((user) => user.role === "owner")) throw new Error("Bootstrap must explicitly provision an owner.");
  return manifest;
}

export type OidcBootstrapManifest = ReturnType<typeof parseOidcBootstrap>;
export type OidcBootstrapRole = OidcBootstrapManifest["users"][number]["role"];

/** The Ravi user ID of an identity: the same issuer and subject always give the same ID, so a re-run adds nothing. */
export function oidcBootstrapUserId(issuer: string, subject: string) {
  const hex = createHash("sha256").update(`ravi-single-tenant-user\n${issuer}\n${subject}`).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

/**
 * Adds one person to the manifest, by issuer and subject. The same person again changes nothing. A subject already in
 * the manifest with another email, name or role, or an email already held by another subject, is refused: the manifest
 * is never rewritten for an existing person.
 */
export function addOidcBootstrapUser(
  manifest: OidcBootstrapManifest,
  input: { subject: string; email: string; name: string; role: OidcBootstrapRole },
  expected: { issuer: string; organizationId: string },
): { manifest: OidcBootstrapManifest; added: boolean; user: OidcBootstrapManifest["users"][number] } {
  // The subject is compared exactly at sign-in, so it is stored exactly as given; whitespace at either end is refused.
  if (input.subject !== input.subject.trim()) {
    throw new Error("The subject must not start or end with whitespace; copy it exactly as the IdP shows it.");
  }
  const user = { id: oidcBootstrapUserId(manifest.issuer, input.subject), subject: input.subject,
    email: input.email.trim().toLowerCase(), name: input.name.trim(), role: input.role };
  const bySubject = manifest.users.find((existing) => existing.subject === user.subject);
  if (bySubject) {
    if (bySubject.email !== user.email || bySubject.name !== user.name || bySubject.role !== user.role) {
      throw new Error("This subject is already in the manifest with other details; the manifest is not rewritten.");
    }
    return { manifest, added: false, user: bySubject };
  }
  if (manifest.users.some((existing) => existing.email === user.email)) {
    throw new Error("This email already belongs to another subject in the manifest.");
  }
  return { manifest: parseOidcBootstrap({ ...manifest, users: [...manifest.users, user] }, expected), added: true, user };
}
