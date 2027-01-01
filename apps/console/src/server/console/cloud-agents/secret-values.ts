// Reading a secret of an organization or project by name, for the run vault (`secrets.ts`) and for Console-side actions
// (`operations/cloud-actions.ts`). A leaf on purpose: it imports nothing of the cloud agents module but the codec, so a caller
// that loads it first never enters the module's cycle (`secrets.ts` -> access/credential/deploy -> ... -> `product-hooks.ts`,
// which uses `secretRoutes` at module scope; entering that cycle at `secrets.ts` throws "Cannot access 'secretRoutes' before
// initialization"). Values are never returned to callers that do not ask for them, logged or audited.

import { and, eq, inArray, isNull, or } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { cloudSecretCodec, type CloudSecretCodec } from "./crypto";

type SecretRow = typeof schema.cloudAgentSecrets.$inferSelect;

/** Per name, the project's secret when it has one, else the organization's. */
export async function resolveSecrets(organizationId: string, projectId: string | null, names: readonly string[]) {
  const table = schema.cloudAgentSecrets;
  const rows = await db
    .select()
    .from(table)
    .where(
      and(
        eq(table.organizationId, organizationId),
        inArray(table.name, [...names]),
        projectId ? or(isNull(table.projectId), eq(table.projectId, projectId)) : isNull(table.projectId),
      ),
    );
  const byName = new Map<string, SecretRow>();
  for (const row of rows) {
    const current = byName.get(row.name);
    if (!current || (current.projectId === null && row.projectId !== null)) byName.set(row.name, row);
  }
  return byName;
}

/** Moves the last use of the secrets to `now`. */
export async function touchSecrets(ids: readonly string[], now: Date) {
  if (ids.length === 0) return;
  await db.update(schema.cloudAgentSecrets).set({ lastUsedAt: now }).where(inArray(schema.cloudAgentSecrets.id, [...ids]));
}

/**
 * The plaintext of a secret for a Console-side action (Cursor, Devin keys);
 * the project's secret wins over the organization's. Null when unset. The
 * caller never logs or returns it.
 */
export async function readOrgSecretValue(
  organizationId: string,
  projectId: string | null,
  name: string,
  options: { codec?: CloudSecretCodec; now?: Date } = {},
): Promise<string | null> {
  const row = (await resolveSecrets(organizationId, projectId, [name])).get(name);
  if (!row) return null;
  const codec = options.codec ?? cloudSecretCodec();
  const value = codec.decrypt(row.valueEncrypted, { organizationId, purpose: "secret", recordId: row.id });
  await touchSecrets([row.id], options.now ?? new Date());
  return value;
}

/**
 * Whether the secret is set for the project (its own, or the organization's). Reads no value: nothing is decrypted and its last
 * use does not move, so a check before a confirmation is not a use.
 */
export async function orgSecretExists(organizationId: string, projectId: string | null, name: string): Promise<boolean> {
  return (await resolveSecrets(organizationId, projectId, [name])).has(name);
}
