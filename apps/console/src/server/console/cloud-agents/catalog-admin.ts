// Ravi operators curate the cloud agents catalog (F3), under the internal
// admin namespace (`RAVI_ADMIN_TOKEN` bearer, like every `/api/internal/admin`
// route):
//
//   GET  /api/internal/admin/cloud-catalog                         -> { entries, packs } (every status)
//   POST /api/internal/admin/cloud-catalog/entries                 upsert by slug
//   POST /api/internal/admin/cloud-catalog/entries/<id>/list|unlist
//   POST /api/internal/admin/cloud-catalog/packs                   upsert by slug
//   POST /api/internal/admin/cloud-catalog/packs/<id>/list|unlist
//   GET  /api/internal/admin/cloud-catalog/revenue?month=YYYY-MM   revenue share report
//
// A write may name the operator (`operator`: user id or email of a platform
// operator); it is kept as the curator and in the audit. No public marketplace:
// members only see listed entries (`catalog.ts`).

import { and, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import { adminErrorResponse, adminJson, gateAdminRequest } from "@/server/admin/http";
import { isLibrarySlug } from "@/server/console/library/files";
import { isPlatformOperator } from "@/server/console/operators";
import { isUuidRef } from "@/server/console/ref";
import { db, schema } from "@/server/db";
import type { JsonRecord } from "@/server/db/schema";

import { activeAgentKey, CLOUD_ACTIVE_AGENTS_METRIC } from "./caps";
import { catalogSource, publisherNames, serializeEntries, serializePacks } from "./catalog";
import { cloudManifest, compileCloudAgent } from "./compiler";
import { CloudAgentsError, cloudError } from "./errors";
import { cloudOperationFamilies } from "./families";
import { recordCloudAudit } from "./records";
import type { CloudCatalogEntry, CloudCatalogPack } from "./types";

const MAX_BODY_BYTES = 64 * 1024;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

const slugSchema = z.string().trim().refine(isLibrarySlug, "a slug is 1-64 characters of a-z, 0-9 and -");
const statusSchema = z.enum(["listed", "unlisted"]);
const entrySchema = z
  .object({
    slug: slugSchema,
    /** Publisher organization id or slug. */
    publisher: z.string().trim().min(1).max(200),
    /** Library agent item id or slug in the publisher's Library. */
    agent: z.string().trim().min(1).max(200),
    version: z.number().int().min(1).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    summary: z.string().trim().min(1).max(2000),
    sector: z.string().trim().min(1).max(80).nullable().optional(),
    status: statusSchema.optional(),
    operator: z.string().trim().min(1).max(320).optional(),
  })
  .strict();
const packSchema = z
  .object({
    slug: slugSchema,
    publisher: z.string().trim().min(1).max(200),
    name: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(2000),
    sector: z.string().trim().min(1).max(80).nullable().optional(),
    /** Catalog entry ids or slugs, in order. */
    entries: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
    revenueShareBps: z.number().int().min(0).max(5000),
    status: statusSchema.optional(),
    operator: z.string().trim().min(1).max(320).optional(),
  })
  .strict();
const statusBodySchema = z.object({ operator: z.string().trim().min(1).max(320).optional() }).strict();

export type CloudCatalogRevenue = {
  month: string;
  publishers: {
    publisher: { id: string; name: string };
    /** Installed agents that were active (ready) this month. */
    activeAgentMonths: number;
    /** Sum of each active agent's revenue share (bps / 10,000): times the per-agent fee, what the publisher is owed. */
    revenueShareAgentMonths: number;
    installs: { installId: string; organizationId: string; entryId: string | null; packId: string | null; revenueShareBps: number; activeAgents: number }[];
  }[];
};

export async function handleCloudCatalogAdminHttp(request: Request, segments: readonly string[], now: () => Date = () => new Date()): Promise<Response> {
  const gate = gateAdminRequest(request, { rateLimitName: "admin-cloud-catalog", missingTokenLog: "admin_cloud_catalog_token_missing" });
  if (!gate.ok) return gate.response;
  const requestId = gate.requestId;
  const ok = (result: unknown) => adminJson({ status: "ok", requestId, result }, 200, requestId);
  try {
    const [group, id, action, ...rest] = segments;
    if (request.method === "GET") {
      if (!group) return ok(await listCatalogForOperators());
      if (group === "revenue" && !id) return ok(await catalogRevenueReport(new URL(request.url).searchParams.get("month") ?? "", now()));
    } else if (request.method === "POST" && rest.length === 0) {
      const body = await readBody(request);
      if (body === undefined) return adminJson({ status: "error", code: "invalid_json", requestId }, 400, requestId);
      if (group === "entries" && !id) return ok({ entry: await upsertCatalogEntry(body, requestId, now()) });
      if (group === "packs" && !id) return ok({ pack: await upsertCatalogPack(body, requestId) });
      if ((group === "entries" || group === "packs") && id && (action === "list" || action === "unlist")) {
        return ok(await setCatalogStatus(group, id, action === "list" ? "listed" : "unlisted", body, requestId));
      }
    }
    return adminJson({ status: "error", code: "not_found", requestId }, 404, requestId);
  } catch (error) {
    if (error instanceof CloudAgentsError) {
      return adminJson({ status: "error", code: error.code, message: error.message, details: error.details ?? null, requestId }, error.status, requestId);
    }
    return adminErrorResponse(error, requestId, "cloud_catalog_failed");
  }
}

export async function listCatalogForOperators(): Promise<{ entries: CloudCatalogEntry[]; packs: CloudCatalogPack[] }> {
  const entries = await db.select().from(schema.cloudCatalogEntries);
  const packs = await db.select().from(schema.cloudCatalogPacks);
  return { entries: await serializeEntries(entries, new Set()), packs: await serializePacks(packs, entries) };
}

/**
 * Lists (or updates, by slug) a Library agent version of a publisher: the
 * manifest snapshot is compiled from that version and its skills now.
 */
export async function upsertCatalogEntry(body: unknown, requestId: string, now: Date): Promise<CloudCatalogEntry> {
  const input = parse(entrySchema, body);
  const operatorId = await operatorUserId(input.operator);
  const publisher = await publisherOrganization(input.publisher);
  const items = await db
    .select()
    .from(schema.libraryItems)
    .where(
      and(
        eq(schema.libraryItems.organizationId, publisher.id),
        eq(schema.libraryItems.kind, "agent"),
        isUuidRef(input.agent) ? eq(schema.libraryItems.id, input.agent) : eq(schema.libraryItems.slug, input.agent),
      ),
    )
    .limit(2);
  if (items.length === 0 || items[0]!.archivedAt) throw cloudError("not_found", `No Library agent ${input.agent} in ${publisher.slug ?? publisher.id}.`);
  if (items.length > 1) throw cloudError("validation_failed", `More than one agent is named ${input.agent} in that Library: name it by item id.`);
  const item = items[0]!;
  const number = input.version ?? item.currentVersionNumber;
  const [version] = number
    ? await db
        .select({ id: schema.libraryVersions.id })
        .from(schema.libraryVersions)
        .where(
          and(
            eq(schema.libraryVersions.itemId, item.id),
            eq(schema.libraryVersions.versionNumber, number),
            or(eq(schema.libraryVersions.status, "published"), eq(schema.libraryVersions.status, "superseded")),
          ),
        )
        .limit(1)
    : [];
  if (!version) throw cloudError("not_found", `Version ${number ?? "-"} of ${item.slug} is not published.`);
  const source = await catalogSource({ publisherOrganizationId: publisher.id, libraryItemId: item.id, libraryVersionId: version.id, slug: input.slug });
  const { manifest, hash } = cloudManifest(compileCloudAgent({ files: source.files, skills: source.skills }), cloudOperationFamilies());
  const values = {
    publisherOrganizationId: publisher.id,
    libraryItemId: item.id,
    libraryVersionId: version.id,
    slug: input.slug,
    name: input.name ?? item.name,
    summary: input.summary,
    sector: input.sector ?? null,
    manifestJson: manifest as unknown as JsonRecord,
    manifestHash: hash,
    curatedByUserId: operatorId,
    curatedAt: now,
    updatedAt: now,
    ...(input.status ? { status: input.status } : {}),
  };
  const [row] = await db
    .insert(schema.cloudCatalogEntries)
    .values(values)
    .onConflictDoUpdate({ target: schema.cloudCatalogEntries.slug, set: values })
    .returning();
  await auditOperator(publisher.id, operatorId, "cloud_agents.catalog.entry_upserted", "cloud_catalog_entry", row!.id, requestId, {
    slug: row!.slug,
    libraryVersionId: version.id,
    manifestHash: hash,
    status: row!.status,
  });
  const [serialized] = await serializeEntries([row!], new Set());
  return serialized!;
}

export async function upsertCatalogPack(body: unknown, requestId: string): Promise<CloudCatalogPack> {
  const input = parse(packSchema, body);
  const operatorId = await operatorUserId(input.operator);
  const publisher = await publisherOrganization(input.publisher);
  const ids = input.entries.filter(isUuidRef);
  const slugs = input.entries.filter((ref) => !isUuidRef(ref));
  const found = await db
    .select()
    .from(schema.cloudCatalogEntries)
    .where(
      or(
        ids.length ? inArray(schema.cloudCatalogEntries.id, ids) : sql`false`,
        slugs.length ? inArray(schema.cloudCatalogEntries.slug, slugs) : sql`false`,
      ),
    );
  const ordered = input.entries.map((ref) => found.find((entry) => entry.id === ref || entry.slug === ref));
  const missing = input.entries.filter((_, index) => !ordered[index]);
  if (missing.length > 0) throw cloudError("not_found", `Unknown catalog entries: ${missing.slice(0, 5).join(", ")}.`);
  const entryIds = [...new Set(ordered.map((entry) => entry!.id))];
  const values = {
    publisherOrganizationId: publisher.id,
    slug: input.slug,
    name: input.name,
    summary: input.summary,
    sector: input.sector ?? null,
    entryIdsJson: entryIds,
    revenueShareBps: input.revenueShareBps,
    curatedByUserId: operatorId,
    updatedAt: new Date(),
    ...(input.status ? { status: input.status } : {}),
  };
  const [row] = await db
    .insert(schema.cloudCatalogPacks)
    .values(values)
    .onConflictDoUpdate({ target: schema.cloudCatalogPacks.slug, set: values })
    .returning();
  await auditOperator(publisher.id, operatorId, "cloud_agents.catalog.pack_upserted", "cloud_catalog_pack", row!.id, requestId, {
    slug: row!.slug,
    entryIds,
    revenueShareBps: row!.revenueShareBps,
    status: row!.status,
  });
  const [serialized] = await serializePacks([row!], found);
  return serialized!;
}

export async function setCatalogStatus(
  kind: "entries" | "packs",
  id: string,
  status: "listed" | "unlisted",
  body: unknown,
  requestId: string,
): Promise<{ entry: CloudCatalogEntry } | { pack: CloudCatalogPack }> {
  const input = parse(statusBodySchema, body ?? {});
  const operatorId = await operatorUserId(input.operator);
  if (!isUuidRef(id)) throw cloudError("not_found", "Not in the catalog.");
  if (kind === "entries") {
    const [row] = await db
      .update(schema.cloudCatalogEntries)
      .set({ status, updatedAt: new Date() })
      .where(eq(schema.cloudCatalogEntries.id, id))
      .returning();
    if (!row) throw cloudError("not_found", "Catalog entry not found.");
    await auditOperator(row.publisherOrganizationId, operatorId, `cloud_agents.catalog.entry_${status}`, "cloud_catalog_entry", row.id, requestId, { status });
    const [entry] = await serializeEntries([row], new Set());
    return { entry: entry! };
  }
  const [row] = await db.update(schema.cloudCatalogPacks).set({ status, updatedAt: new Date() }).where(eq(schema.cloudCatalogPacks.id, id)).returning();
  if (!row) throw cloudError("not_found", "Catalog pack not found.");
  await auditOperator(row.publisherOrganizationId, operatorId, `cloud_agents.catalog.pack_${status}`, "cloud_catalog_pack", row.id, requestId, { status });
  const ids = (row.entryIdsJson ?? []).filter(isUuidRef);
  const entries = ids.length ? await db.select().from(schema.cloudCatalogEntries).where(inArray(schema.cloudCatalogEntries.id, ids)) : [];
  const [pack] = await serializePacks([row], entries);
  return { pack: pack! };
}

/**
 * Per publisher, the installed agents that were active in `month` (one
 * `cloud_agents.active_agents` event each) and their revenue share: a pack's
 * `revenue_share_bps`; an entry installed on its own carries no share.
 * Payouts are manual.
 */
export async function catalogRevenueReport(month: string, now: Date): Promise<CloudCatalogRevenue> {
  const key = month.trim() || `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  if (!MONTH.test(key)) throw cloudError("validation_failed", "month is YYYY-MM.");
  const [year, monthNumber] = key.split("-").map(Number) as [number, number];
  const from = new Date(Date.UTC(year, monthNumber - 1, 1));
  const to = new Date(Date.UTC(year, monthNumber, 1));
  const installs = await db
    .select({ install: schema.cloudCatalogInstalls, revenueShareBps: schema.cloudCatalogPacks.revenueShareBps })
    .from(schema.cloudCatalogInstalls)
    .leftJoin(schema.cloudCatalogPacks, eq(schema.cloudCatalogPacks.id, schema.cloudCatalogInstalls.packId))
    .where(sql`${schema.cloudCatalogInstalls.publisherOrganizationId} is not null`);
  const agentIds = [...new Set(installs.flatMap((row) => row.install.agentIdsJson ?? []))].filter(isUuidRef);
  const active = new Set<string>();
  for (let index = 0; index < agentIds.length; index += 500) {
    const batch = agentIds.slice(index, index + 500);
    const rows = await db
      .select({ key: schema.usageEvents.idempotencyKey })
      .from(schema.usageEvents)
      .where(
        and(
          eq(schema.usageEvents.metricKey, CLOUD_ACTIVE_AGENTS_METRIC),
          gte(schema.usageEvents.occurredAt, from),
          lt(schema.usageEvents.occurredAt, to),
          inArray(
            schema.usageEvents.idempotencyKey,
            batch.map((agentId) => activeAgentKey(agentId, key)),
          ),
        ),
      );
    for (const row of rows) if (row.key) active.add(row.key.slice(0, row.key.lastIndexOf(":")));
  }

  const byPublisher = new Map<string, CloudCatalogRevenue["publishers"][number]>();
  const names = await publisherNames(installs.map((row) => row.install.publisherOrganizationId!));
  for (const { install, revenueShareBps } of installs) {
    const publisherId = install.publisherOrganizationId!;
    const bps = install.packId ? (revenueShareBps ?? 0) : 0;
    const activeAgents = (install.agentIdsJson ?? []).filter((agentId) => active.has(agentId)).length;
    if (activeAgents === 0) continue;
    const line = byPublisher.get(publisherId) ?? {
      publisher: { id: publisherId, name: names.get(publisherId) ?? publisherId },
      activeAgentMonths: 0,
      revenueShareAgentMonths: 0,
      installs: [],
    };
    line.activeAgentMonths += activeAgents;
    line.revenueShareAgentMonths = Math.round((line.revenueShareAgentMonths + (activeAgents * bps) / 10_000) * 10_000) / 10_000;
    line.installs.push({ installId: install.id, organizationId: install.organizationId, entryId: install.entryId, packId: install.packId, revenueShareBps: bps, activeAgents });
    byPublisher.set(publisherId, line);
  }
  return { month: key, publishers: [...byPublisher.values()].sort((a, b) => b.revenueShareAgentMonths - a.revenueShareAgentMonths) };
}

// ---------------------------------------------------------------------------

function parse<T>(schemaOf: z.ZodType<T>, body: unknown): T {
  const parsed = schemaOf.safeParse(body);
  if (!parsed.success) {
    throw cloudError("validation_failed", "Invalid catalog request.", {
      issues: parsed.error.issues.slice(0, 10).map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    });
  }
  return parsed.data;
}

async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return undefined;
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

async function publisherOrganization(ref: string) {
  const [organization] = await db
    .select({ id: schema.organizations.id, slug: schema.organizations.slug })
    .from(schema.organizations)
    .where(isUuidRef(ref) ? eq(schema.organizations.id, ref) : eq(schema.organizations.slug, ref))
    .limit(1);
  if (!organization) throw cloudError("not_found", `No organization ${ref}.`);
  return organization;
}

/** The named operator's user id; refused when that person is not a Ravi platform operator. */
async function operatorUserId(ref: string | undefined) {
  if (!ref) return null;
  const [user] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(isUuidRef(ref) ? eq(schema.users.id, ref) : eq(schema.users.primaryEmail, ref.toLowerCase()))
    .limit(1);
  if (!user || !(await isPlatformOperator(user))) throw cloudError("forbidden", "operator must name a Ravi platform operator.");
  return user.id;
}

async function auditOperator(
  organizationId: string,
  operatorId: string | null,
  action: string,
  targetType: string,
  targetId: string,
  requestId: string,
  after: JsonRecord,
) {
  await recordCloudAudit({
    organizationId,
    projectId: null,
    actorType: operatorId ? "user" : "system",
    actorId: operatorId,
    action,
    targetType,
    targetId,
    requestId,
    after,
    metadata: { platformOperator: true, via: "admin_token" },
  });
}
