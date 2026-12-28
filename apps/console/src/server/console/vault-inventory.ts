/**
 * Credential inventories of the organization's local installations ("Cofre").
 *
 * Read model over the `credentials.inventory` sync events a Ravi daemon pushes
 * (ravi `src/credentials/inventory-sync.ts`). Metadata only: names, owners,
 * dates, backend version. Never a secret value: the daemon never sends one.
 *
 * Trust rules:
 * - The installation of a snapshot is the event's `originInstallationId`, set
 *   by the sync ingest from the authenticated installation. Nothing in the
 *   payload can claim another installation.
 * - A snapshot is shown only when every page of one `snapshotId` arrived for
 *   that installation; pages of different installations never mix.
 * - Every field is validated and bounded here; text is plain text for the
 *   screen (React escapes it; nothing renders HTML or markdown).
 */

import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { roleAllows } from "@/server/console/authorization";
import { db, schema } from "@/server/db";
import type { MemberRole } from "@/server/console/authorization";

export const VAULT_INVENTORY_DOMAIN = "credentials";
export const VAULT_INVENTORY_EVENT_TYPE = "credentials.inventory";
export const VAULT_INVENTORY_SCHEMA = "credentials.inventory/v1";
/** Most pages one snapshot may have: the daemon writes pages of 48 KiB. */
export const VAULT_INVENTORY_MAX_PAGES = 50;
/**
 * Newest inventory rows read per installation. The window is per installation,
 * so one installation never pushes another's snapshot out of view, and only
 * rows with the inventory schema count, so junk payloads cannot fill it.
 */
export const VAULT_INVENTORY_ROWS_PER_INSTALLATION = 200;

const text = (max: number) => z.string().max(max);
const timestamp = z.number().int().nonnegative().nullable();

const storageSchema = z.union([
  z.object({
    available: z.literal(true),
    exists: z.boolean(),
    version: z.number().int().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    deleted: z.boolean(),
  }),
  z.object({ available: z.literal(false), reason: text(40) }),
]);

const itemSchema = z.object({
  id: text(200),
  provider: text(100),
  connection: text(100),
  label: text(200).nullable(),
  backend: text(20),
  secretRefAlias: text(250),
  status: z.enum(["active", "disabled"]),
  scopes: z.array(text(100)).max(100),
  owner: text(200).nullable(),
  purpose: text(200).nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  rotatedAt: timestamp,
  expiresAt: timestamp,
  disabledAt: timestamp,
  lastUsedAt: timestamp,
  storage: storageSchema.nullable(),
});

// Same bounds the daemon caps to (ravi guardFreeText: identifiers 100, other text 200); a page over any limit is dropped whole.
const auditSchema = z.object({
  at: z.number().int().nonnegative(),
  provider: text(100),
  connection: text(100),
  action: text(200),
  decision: text(200),
  resultStatus: text(200).nullable(),
  errorCode: text(200).nullable(),
});

const pageSchema = z.object({
  schema: z.literal(VAULT_INVENTORY_SCHEMA),
  snapshotId: text(64).min(1),
  page: z.number().int().min(1).max(VAULT_INVENTORY_MAX_PAGES),
  pages: z.number().int().min(1).max(VAULT_INVENTORY_MAX_PAGES),
  generatedAt: z.number().int().nonnegative(),
  degraded: z.boolean(),
  degradedReasons: z.array(text(40)).max(20),
  total: z.number().int().nonnegative(),
  items: z.array(itemSchema).max(500),
  audit: z.array(auditSchema).max(200),
});

export type VaultInventoryItem = z.infer<typeof itemSchema>;
export type VaultInventoryAuditEntry = z.infer<typeof auditSchema>;

export interface VaultInventory {
  installationId: string;
  installationName: string | null;
  snapshotId: string;
  generatedAt: number;
  receivedAt: string;
  degraded: boolean;
  degradedReasons: string[];
  total: number;
  items: VaultInventoryItem[];
  audit: VaultInventoryAuditEntry[];
}

/** One stored sync row, as the read model needs it. */
export interface VaultInventoryRow {
  sequence: number;
  originInstallationId: string | null;
  payload: unknown;
  occurredAt: Date;
}

/**
 * Newest complete snapshot per installation. Rows come newest first or in any
 * order; pages are grouped by (installation from the row, snapshotId from the
 * payload). Invalid pages are ignored. A snapshot missing any page is skipped
 * in favor of an older complete one.
 */
export function assembleVaultInventories(rows: VaultInventoryRow[]): Omit<VaultInventory, "installationName">[] {
  type Group = {
    installationId: string;
    snapshotId: string;
    pages: number;
    newest: number;
    occurredAt: Date;
    byPage: Map<number, z.infer<typeof pageSchema>>;
  };
  const groups = new Map<string, Group>();
  for (const row of rows) {
    if (!row.originInstallationId) continue;
    const parsed = pageSchema.safeParse(row.payload);
    if (!parsed.success) continue;
    const page = parsed.data;
    // A page that disagrees on the page count is a different snapshot, never a part of this one.
    const key = `${row.originInstallationId}\u0000${page.snapshotId}\u0000${page.pages}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        installationId: row.originInstallationId,
        snapshotId: page.snapshotId,
        pages: page.pages,
        newest: row.sequence,
        occurredAt: row.occurredAt,
        byPage: new Map(),
      };
      groups.set(key, group);
    }
    if (page.page > group.pages) continue;
    if (row.sequence > group.newest) {
      group.newest = row.sequence;
      group.occurredAt = row.occurredAt;
    }
    if (!group.byPage.has(page.page)) group.byPage.set(page.page, page);
  }

  const best = new Map<string, Group>();
  for (const group of groups.values()) {
    if (group.byPage.size !== group.pages) continue;
    const current = best.get(group.installationId);
    if (!current || group.newest > current.newest) best.set(group.installationId, group);
  }

  return Array.from(best.values())
    .sort((a, b) => b.newest - a.newest)
    .map((group) => {
      const ordered = Array.from({ length: group.pages }, (_, index) => group.byPage.get(index + 1)!);
      const first = ordered[0]!;
      return {
        installationId: group.installationId,
        snapshotId: group.snapshotId,
        generatedAt: first.generatedAt,
        receivedAt: group.occurredAt.toISOString(),
        degraded: first.degraded,
        degradedReasons: first.degradedReasons,
        total: first.total,
        items: ordered.flatMap((page) => page.items),
        audit: first.audit,
      };
    });
}

/** The newest complete inventory of every installation of the organization. */
export async function listVaultInventories(organizationId: string): Promise<VaultInventory[]> {
  // Installations of this organization only; a row is read only through one of them.
  const installations = await db
    .select({ id: schema.localInstallations.id, name: schema.localInstallations.name })
    .from(schema.localInstallations)
    .where(eq(schema.localInstallations.organizationId, organizationId));
  if (installations.length === 0) return [];

  const windows = await Promise.all(
    installations.map((installation) =>
      db
        .select({
          sequence: schema.cloudSyncEvents.sequence,
          originInstallationId: schema.cloudSyncEvents.originInstallationId,
          payload: schema.cloudSyncEvents.payloadJson,
          occurredAt: schema.cloudSyncEvents.occurredAt,
        })
        .from(schema.cloudSyncEvents)
        .where(
          and(
            eq(schema.cloudSyncEvents.organizationId, organizationId),
            eq(schema.cloudSyncEvents.originInstallationId, installation.id),
            eq(schema.cloudSyncEvents.domain, VAULT_INVENTORY_DOMAIN),
            eq(schema.cloudSyncEvents.eventType, VAULT_INVENTORY_EVENT_TYPE),
            sql`${schema.cloudSyncEvents.payloadJson}->>'schema' = ${VAULT_INVENTORY_SCHEMA}`,
          ),
        )
        .orderBy(desc(schema.cloudSyncEvents.sequence))
        .limit(VAULT_INVENTORY_ROWS_PER_INSTALLATION),
    ),
  );

  const names = new Map(installations.map((installation) => [installation.id, installation.name]));
  return assembleVaultInventories(windows.flat()).map((inventory) => ({
    ...inventory,
    installationName: names.get(inventory.installationId) ?? null,
  }));
}

/** Active members whose role holds `organization.vault.read` (owners and admins); nobody else sees credential metadata. */
export function canReadVaultInventory(membership: { role: MemberRole; status: string }): boolean {
  return membership.status === "active" && roleAllows(membership.role, "organization.vault.read");
}
