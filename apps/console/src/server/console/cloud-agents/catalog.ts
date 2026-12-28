// Capability manifest approval and the curated catalog (F3).
//
//   POST agents/<id>/approve                 (admin) approves the current manifest
//   GET  catalog                             -> { entries, packs }
//   POST catalog/<entryId>/install           { project } -> { installId, agents }
//   POST catalog/packs/<packId>/install      { project } -> { installId, agents }
//
// The compiler derives each agent's manifest; an owner or admin deploying it
// approves it. A developer's deploy stays approved only with a plain manifest
// or one already approved with the same hash; otherwise the agent waits for an
// admin (`awaiting_approval`, runs refused). Catalog entries are Library agent
// versions Ravi's operators curate (`catalog-admin.ts`); installing one copies
// the agent and its skills into the organization's Library and deploys it,
// awaiting an admin unless an admin installed it.

import { createHash, randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { orgPath, orgSegment } from "@/lib/console-paths";
import { isLibrarySlug, libraryContentHash } from "@/server/console/library/files";
import { kindSearchBody } from "@/server/console/library/kinds";
import { librarySearchParts } from "@/server/console/library/search";
import { searchColumns } from "@/server/console/library/service";
import { isUuidRef } from "@/server/console/ref";
import { db, schema } from "@/server/db";

import {
  assertAdminRole,
  assertCloudAgentsEnabled,
  type CloudContext,
  requireCloudProject,
  type ResolvedCloudDeps,
} from "./access";
import type { CloudAgentsCliResult } from "./cli";
import { type CloudSkillSource, cloudSkillRefs, isPlainManifest } from "./compiler";
import { organizationProvider } from "./credential";
import { type CloudAgentRow, deployInProject, loadAgentForCaller, serializeCloudAgentById } from "./deploy";
import { cloudError, errorSummary } from "./errors";
import type { CloudRunStartCheck } from "./extensions";
import { notifyCloudAdmins } from "./org-settings";
import { recordCloudAudit } from "./records";
import type { CloudAgent, CloudCatalogEntry, CloudCatalogPack, CloudManifest } from "./types";
import { roleAllows } from "@/server/console/authorization";

type Executor = Pick<typeof db, "select" | "insert" | "update" | "execute">;
type EntryRow = typeof schema.cloudCatalogEntries.$inferSelect;
type PackRow = typeof schema.cloudCatalogPacks.$inferSelect;

const installSchema = z.object({ project: z.string().trim().min(1).max(200) }).strict();
const MAX_SLUG_ATTEMPTS = 50;

export async function catalogRoutes(ctx: CloudContext, method: string, segments: readonly string[], body: unknown): Promise<CloudAgentsCliResult | null> {
  const json = (payload: unknown, status = 200): CloudAgentsCliResult => ({ kind: "json", status, payload });
  const [group, id, action, subAction, ...rest] = segments;
  if (rest.length > 0) return null;
  if (group === "agents" && id && action === "approve" && !subAction && method === "POST") return json(await approveCloudAgent(ctx, id));
  if (group !== "catalog") return null;
  if (!id && method === "GET") return json(await listCloudCatalog(ctx));
  if (id === "packs" && action && subAction === "install" && method === "POST") return json(await installCloudCatalogPack(ctx, action, body), 201);
  if (id && id !== "packs" && action === "install" && !subAction && method === "POST") return json(await installCloudCatalogEntry(ctx, id, body), 201);
  return null;
}

export type CloudManifestGate = {
  status: "ready" | "awaiting_approval";
  approvedHash: string | null;
  approvedByUserId: string | null;
  approvedAt: Date | null;
};

/**
 * At deploy: an owner or admin approves the manifest; a manifest already
 * approved with the same hash stays approved; a plain manifest needs nobody,
 * except for an agent installed from the catalog. Anything else waits for an
 * admin, keeping the previous approval on record.
 */
export async function manifestGate(
  ctx: CloudContext,
  existing: CloudAgentRow | null,
  manifest: CloudManifest,
  hash: string,
  now: Date,
): Promise<CloudManifestGate> {
  if (roleAllows(ctx.workspace.membership.role, "organization.cloud_agents.manage")) {
    return { status: "ready", approvedHash: hash, approvedByUserId: ctx.workspace.user.id, approvedAt: now };
  }
  if (existing?.manifestApprovedHash === hash) {
    return { status: "ready", approvedHash: hash, approvedByUserId: existing.manifestApprovedByUserId, approvedAt: existing.manifestApprovedAt };
  }
  if (!existing?.catalogEntryId && isPlainManifest(manifest)) {
    // Approved by the rule, not by a person.
    return { status: "ready", approvedHash: hash, approvedByUserId: null, approvedAt: now };
  }
  return {
    status: "awaiting_approval",
    approvedHash: existing?.manifestApprovedHash ?? null,
    approvedByUserId: existing?.manifestApprovedByUserId ?? null,
    approvedAt: existing?.manifestApprovedAt ?? null,
  };
}

/** The refusal of a run (or a start) of an agent whose current manifest no admin approved. */
export function awaitingApprovalError(agent: Pick<CloudAgentRow, "id" | "name">) {
  return cloudError(
    "cloud_agent_awaiting_approval",
    `${agent.name} waits for an owner or admin to approve what it can do (\`POST agents/${agent.id}/approve\`, or the Console).`,
    { agentId: agent.id },
  );
}

export function agentAwaitingApproval(agent: Pick<CloudAgentRow, "status" | "manifestHash" | "manifestApprovedHash">) {
  return agent.status === "awaiting_approval" || (agent.manifestHash !== null && agent.manifestApprovedHash !== agent.manifestHash);
}

/** `cloud_agent_awaiting_approval` for an agent whose current manifest is not approved. */
export async function assertAgentApproved(check: CloudRunStartCheck): Promise<void> {
  if (agentAwaitingApproval(check.agent)) throw awaitingApprovalError(check.agent);
}

/** Admins hear about an agent waiting for approval, once per manifest hash (`deploy.ts` calls it). */
export async function requestManifestApproval(ctx: CloudContext, deps: ResolvedCloudDeps, agent: CloudAgentRow) {
  const manifest = (agent.manifestJson ?? null) as CloudManifest | null;
  const needs = manifest ? manifestNeeds(manifest) : [];
  await notifyCloudAdmins({
    organizationId: agent.organizationId,
    projectId: agent.projectId,
    eventType: "cloud_agents.manifest.approval_requested",
    title: `${agent.name} waits for your approval`,
    summary: [
      agent.catalogEntryId ? `${agent.name} was installed from the Ravi catalog.` : `${agent.name} was deployed by a developer.`,
      needs.length > 0 ? `It asks for: ${needs.join(", ")}.` : null,
      "Its runs are refused until an owner or admin approves it.",
    ]
      .filter(Boolean)
      .join(" "),
    sourceId: agent.id,
    dedupeKey: `cloud_agents:manifest:${agent.id}:${agent.manifestHash ?? "none"}`,
    url: await projectCloudUrl(deps, agent),
    payload: { agentId: agent.id, manifestHash: agent.manifestHash, deployedByUserId: ctx.workspace.user.id, catalogEntryId: agent.catalogEntryId },
    occurredAt: deps.now(),
  });
}

/** An owner or admin approves the agent's current manifest; a waiting agent becomes ready. */
export async function approveCloudAgent(ctx: CloudContext, agentId: string): Promise<{ agent: CloudAgent }> {
  const deps = await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "approve what a cloud agent can do");
  const row = await loadAgentForCaller(ctx, agentId, "write");
  if (row.status === "archived") throw cloudError("not_found", "Cloud agent not found.");
  if (!row.manifestHash) throw cloudError("validation_failed", "This agent has no capability manifest yet: deploy it first.");
  const now = deps.now();
  const [approved] = await db
    .update(schema.cloudAgents)
    .set({
      manifestApprovedHash: row.manifestHash,
      manifestApprovedByUserId: ctx.workspace.user.id,
      manifestApprovedAt: now,
      ...(row.status === "awaiting_approval" ? { status: "ready" } : {}),
      updatedAt: now,
    })
    .where(and(eq(schema.cloudAgents.id, row.id), eq(schema.cloudAgents.manifestHash, row.manifestHash)))
    .returning();
  if (!approved) throw cloudError("validation_failed", "The agent was redeployed meanwhile; read it again before approving.");
  await recordCloudAudit({
    organizationId: row.organizationId,
    projectId: row.projectId,
    actorType: ctx.surface === "cli" ? "cli" : "user",
    actorId: ctx.workspace.user.id,
    action: "cloud_agents.agent.approved",
    targetType: "cloud_agent",
    targetId: row.id,
    requestId: ctx.requestId,
    before: { status: row.status, manifestApprovedHash: row.manifestApprovedHash },
    after: { status: approved.status, manifestApprovedHash: row.manifestHash },
  });
  return { agent: await serializeCloudAgentById(row.id) };
}

// ---------------------------------------------------------------------------
// Catalog (members)

export async function listCloudCatalog(ctx: CloudContext): Promise<{ entries: CloudCatalogEntry[]; packs: CloudCatalogPack[] }> {
  await assertCloudAgentsEnabled(ctx);
  const entries = await db.select().from(schema.cloudCatalogEntries).where(eq(schema.cloudCatalogEntries.status, "listed"));
  const packs = await db.select().from(schema.cloudCatalogPacks).where(eq(schema.cloudCatalogPacks.status, "listed"));
  const installed = await installedEntryIds(ctx.workspace.organization.id);
  return {
    entries: await serializeEntries(entries, installed),
    packs: await serializePacks(packs, entries),
  };
}

export async function installCloudCatalogEntry(ctx: CloudContext, entryId: string, body: unknown): Promise<{ installId: string; agents: CloudAgent[] }> {
  const deps = await assertCloudAgentsEnabled(ctx);
  const project = await installProject(ctx, body);
  if (!isUuidRef(entryId)) throw cloudError("not_found", "Catalog entry not found.");
  const [entry] = await db
    .select()
    .from(schema.cloudCatalogEntries)
    .where(and(eq(schema.cloudCatalogEntries.id, entryId), eq(schema.cloudCatalogEntries.status, "listed")))
    .limit(1);
  if (!entry) throw cloudError("not_found", "Catalog entry not found.");
  const [already] = await installedInProject(project.id, [entry.id]);
  if (already) throw cloudError("validation_failed", `${entry.name} is already installed in this project (${already.name}).`, { agentId: already.id });
  return install(ctx, deps, project, [entry], { entryId: entry.id, packId: null, publisherOrganizationId: entry.publisherOrganizationId });
}

/** Installs every listed entry of a pack the project does not have yet. */
export async function installCloudCatalogPack(ctx: CloudContext, packId: string, body: unknown): Promise<{ installId: string; agents: CloudAgent[] }> {
  const deps = await assertCloudAgentsEnabled(ctx);
  const project = await installProject(ctx, body);
  if (!isUuidRef(packId)) throw cloudError("not_found", "Catalog pack not found.");
  const [pack] = await db
    .select()
    .from(schema.cloudCatalogPacks)
    .where(and(eq(schema.cloudCatalogPacks.id, packId), eq(schema.cloudCatalogPacks.status, "listed")))
    .limit(1);
  if (!pack) throw cloudError("not_found", "Catalog pack not found.");
  const ids = (pack.entryIdsJson ?? []).filter(isUuidRef);
  const listed = ids.length
    ? await db
        .select()
        .from(schema.cloudCatalogEntries)
        .where(and(inArray(schema.cloudCatalogEntries.id, ids), eq(schema.cloudCatalogEntries.status, "listed")))
    : [];
  const installed = new Set((await installedInProject(project.id, listed.map((entry) => entry.id))).map((agent) => agent.catalogEntryId));
  const entries = ids.map((id) => listed.find((entry) => entry.id === id)).filter((entry): entry is EntryRow => Boolean(entry) && !installed.has(entry!.id));
  if (entries.length === 0) throw cloudError("validation_failed", `Every agent of ${pack.name} is already installed in this project, or none is listed.`);
  return install(ctx, deps, project, entries, { entryId: null, packId: pack.id, publisherOrganizationId: pack.publisherOrganizationId });
}

async function installProject(ctx: CloudContext, body: unknown) {
  const parsed = installSchema.safeParse(body);
  if (!parsed.success) throw cloudError("validation_failed", "Send { project }.");
  return requireCloudProject(ctx.workspace, parsed.data.project, "write");
}

/**
 * Copies the entries' agents (and their skills) into the organization's
 * Library, records the install, then deploys each copy. A deploy that fails
 * leaves that agent `failed` with its error; the copies and the install stay.
 */
async function install(
  ctx: CloudContext,
  deps: ResolvedCloudDeps,
  project: { id: string; slug: string; organizationId: string },
  entries: readonly EntryRow[],
  source: { entryId: string | null; packId: string | null; publisherOrganizationId: string },
): Promise<{ installId: string; agents: CloudAgent[] }> {
  const admin = roleAllows(ctx.workspace.membership.role, "organization.cloud_agents.manage");
  for (const entry of entries) {
    const manifest = entry.manifestJson as Partial<CloudManifest>;
    if (!admin && (manifest.writes === "auto" || manifest.networking === "unrestricted")) {
      assertAdminRole(ctx.workspace, `install ${entry.name}, which writes without asking or has open network access`);
    }
  }
  // The key first: nothing is copied for an organization that cannot deploy.
  await organizationProvider(project.organizationId, deps);

  const organizationId = ctx.workspace.organization.id;
  const now = deps.now();
  const installId = randomUUID();
  const copies = await db.transaction(async (tx) => {
    const skillSlugs = new Map<string, string>();
    const made: { agentId: string; itemId: string; entry: EntryRow }[] = [];
    for (const entry of entries) {
      const item = await copyCatalogAgent(tx, ctx, entry, skillSlugs, now);
      const [agent] = await tx
        .insert(schema.cloudAgents)
        .values({
          organizationId,
          projectId: project.id,
          libraryItemId: item.itemId,
          libraryVersionId: item.versionId,
          libraryVersionNumber: 1,
          name: item.name,
          status: "awaiting_approval",
          catalogEntryId: entry.id,
          deployedByUserId: ctx.workspace.user.id,
        })
        .returning({ id: schema.cloudAgents.id });
      made.push({ agentId: agent!.id, itemId: item.itemId, entry });
    }
    await tx.insert(schema.cloudCatalogInstalls).values({
      id: installId,
      organizationId,
      projectId: project.id,
      entryId: source.entryId,
      packId: source.packId,
      publisherOrganizationId: source.publisherOrganizationId,
      agentIdsJson: made.map((copy) => copy.agentId),
      installedByUserId: ctx.workspace.user.id,
    });
    await recordCloudAudit(
      {
        organizationId,
        projectId: project.id,
        actorType: ctx.surface === "cli" ? "cli" : "user",
        actorId: ctx.workspace.user.id,
        action: "cloud_agents.catalog.installed",
        targetType: "cloud_catalog_install",
        targetId: installId,
        requestId: ctx.requestId,
        after: { entryId: source.entryId, packId: source.packId, agentIds: made.map((copy) => copy.agentId) },
        metadata: { publisherOrganizationId: source.publisherOrganizationId },
      },
      tx,
    );
    return made;
  });

  for (const copy of copies) {
    try {
      await deployInProject(ctx, deps, { project, agentRef: copy.itemId, versionNumber: null });
    } catch (error) {
      // A refusal before the provider calls leaves the placeholder row: record why.
      const summary = errorSummary(error);
      await db
        .update(schema.cloudAgents)
        .set({ status: "failed", lastError: summary.message, lastErrorCode: summary.code, updatedAt: deps.now() })
        .where(and(eq(schema.cloudAgents.id, copy.agentId), eq(schema.cloudAgents.status, "awaiting_approval"), isNull(schema.cloudAgents.providerAgentId)));
    }
  }
  const agents: CloudAgent[] = [];
  for (const copy of copies) agents.push(await serializeCloudAgentById(copy.agentId));
  return { installId, agents };
}

/**
 * One catalog agent as a new org item of the installing organization, at
 * version 1, with each skill it requires copied once per install (`skillSlugs`:
 * source version id -> new slug) and `agent.json` pointing at the copies.
 */
async function copyCatalogAgent(tx: Executor, ctx: CloudContext, entry: EntryRow, skillSlugs: Map<string, string>, now: Date) {
  const source = await catalogSource(entry);
  const organizationId = ctx.workspace.organization.id;
  const refs = cloudSkillRefs(source.files);
  const renamed = new Map<string, string>();
  for (const ref of refs) {
    const skill = source.skills.get(ref)!;
    let slug = skillSlugs.get(skill.versionId);
    if (!slug) {
      slug = await freeSlug(tx, organizationId, "skill", skill.slug);
      await insertLibraryCopy(tx, ctx, entry, {
        kind: "skill",
        slug,
        name: skill.name,
        description: skill.description,
        files: skill.files,
        now,
      });
      skillSlugs.set(skill.versionId, slug);
    }
    renamed.set(ref, `org/${slug}`);
  }
  const files = source.files.map((file) => (file.path === "agent.json" && renamed.size > 0 ? { ...file, content: renameSkills(file.content, renamed) } : file));
  const slug = await freeSlug(tx, organizationId, "agent", source.item.slug);
  return insertLibraryCopy(tx, ctx, entry, { kind: "agent", slug, name: source.item.name, description: source.item.description, files, now });
}

/** `agent.json` with each copied skill reference renamed; everything else as it was. */
function renameSkills(content: string, renamed: ReadonlyMap<string, string>) {
  const manifest = JSON.parse(content) as Record<string, unknown>;
  if (Array.isArray(manifest.skills)) {
    manifest.skills = manifest.skills.map((ref) => (typeof ref === "string" ? (renamed.get(ref) ?? ref) : ref));
  }
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

async function insertLibraryCopy(
  tx: Executor,
  ctx: CloudContext,
  entry: EntryRow,
  input: { kind: "agent" | "skill"; slug: string; name: string; description: string; files: readonly { path: string; content: string }[]; now: Date },
) {
  const organizationId = ctx.workspace.organization.id;
  const files = input.files.map((file) => ({
    path: file.path,
    content: file.content,
    bytes: Buffer.byteLength(file.content),
    sha256: createHash("sha256").update(file.content, "utf8").digest("hex"),
  }));
  const [item] = await tx
    .insert(schema.libraryItems)
    .values({
      organizationId,
      projectId: null,
      kind: input.kind,
      slug: input.slug,
      name: input.name,
      description: input.description,
      createdByUserId: ctx.workspace.user.id,
    })
    .returning({ id: schema.libraryItems.id });
  const [version] = await tx
    .insert(schema.libraryVersions)
    .values({
      itemId: item!.id,
      organizationId,
      versionNumber: 1,
      status: "published",
      name: input.name,
      description: input.description,
      externalAllowed: false,
      contentHash: libraryContentHash(files),
      fileCount: files.length,
      totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
      note: `Installed from the Ravi catalog (${entry.slug}).`,
      authorType: "user",
      authorUserId: ctx.workspace.user.id,
      localInstallationId: ctx.localInstallationId ?? null,
      publishedAt: input.now,
      publishedByUserId: ctx.workspace.user.id,
    })
    .returning({ id: schema.libraryVersions.id });
  await tx.insert(schema.libraryFiles).values(files.map((file) => ({ versionId: version!.id, ...file })));
  const search = librarySearchParts({ slug: input.slug, name: input.name, description: input.description, body: kindSearchBody(input.kind, files) });
  await tx
    .update(schema.libraryItems)
    .set({ currentVersionId: version!.id, currentVersionNumber: 1, publishedAt: input.now, ...searchColumns(search), updatedAt: input.now })
    .where(eq(schema.libraryItems.id, item!.id));
  await recordCloudAudit(
    {
      organizationId,
      projectId: null,
      actorType: ctx.surface === "cli" ? "cli" : "user",
      actorId: ctx.workspace.user.id,
      action: `library.${input.kind}.installed`,
      targetType: "library_item",
      targetId: item!.id,
      requestId: ctx.requestId,
      after: { slug: input.slug, version: 1, contentHash: libraryContentHash(files) },
      // Provenance: library items carry no metadata column, so it lives here and on `cloud_agents.catalog_entry_id`.
      metadata: { catalogEntryId: entry.id, publisherOrganizationId: entry.publisherOrganizationId },
    },
    tx,
  );
  return { itemId: item!.id, versionId: version!.id, name: input.name, slug: input.slug };
}

/**
 * `base`, else `base-2`, `base-3`...: a slug no item of that kind holds in the
 * organization (any scope, archived included), locked like a Library publish.
 */
async function freeSlug(tx: Executor, organizationId: string, kind: "agent" | "skill", base: string) {
  for (let attempt = 1; attempt <= MAX_SLUG_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 1 ? "" : `-${attempt}`;
    const slug = `${base.slice(0, 64 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!isLibrarySlug(slug)) continue;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`library:${organizationId}:${kind}:${slug}`}))`);
    const [taken] = await tx
      .select({ id: schema.libraryItems.id })
      .from(schema.libraryItems)
      .where(and(eq(schema.libraryItems.organizationId, organizationId), eq(schema.libraryItems.kind, kind), eq(schema.libraryItems.slug, slug)))
      .limit(1);
    if (!taken) return slug;
  }
  throw cloudError("validation_failed", `The organization already has too many ${kind}s named ${base}; rename one and install again.`);
}

/**
 * What an entry installs: the publisher's agent version files and the skills
 * it requires, resolved in the publisher's Library (`org/` skills and those of
 * the agent's own project), at their current published versions.
 */
export async function catalogSource(entry: Pick<EntryRow, "publisherOrganizationId" | "libraryItemId" | "libraryVersionId" | "slug">) {
  const [found] = await db
    .select({ item: schema.libraryItems, projectSlug: schema.projects.slug })
    .from(schema.libraryItems)
    .leftJoin(schema.projects, eq(schema.projects.id, schema.libraryItems.projectId))
    .where(and(eq(schema.libraryItems.id, entry.libraryItemId), eq(schema.libraryItems.organizationId, entry.publisherOrganizationId)))
    .limit(1);
  if (!found) throw cloudError("not_found", `The agent of catalog entry ${entry.slug} is gone from its publisher's Library.`);
  const files = await db
    .select({ path: schema.libraryFiles.path, content: schema.libraryFiles.content })
    .from(schema.libraryFiles)
    .where(eq(schema.libraryFiles.versionId, entry.libraryVersionId));
  if (files.length === 0) throw cloudError("not_found", `The version of catalog entry ${entry.slug} has no files.`);
  const skills = new Map<string, CloudSkillSource>();
  for (const ref of cloudSkillRefs(files)) {
    const [prefix, slug] = ref.split("/") as [string, string];
    const projectScoped = prefix !== "org";
    if (projectScoped && (found.projectSlug === null || prefix !== found.projectSlug)) {
      throw cloudError("cloud_agent_definition_invalid", `Catalog entry ${entry.slug} requires ${ref}, which is outside its publisher's scope.`, { skill: ref });
    }
    const [row] = await db
      .select({
        item: schema.libraryItems,
        versionId: schema.libraryVersions.id,
        versionNumber: schema.libraryVersions.versionNumber,
        contentHash: schema.libraryVersions.contentHash,
      })
      .from(schema.libraryItems)
      .innerJoin(schema.libraryVersions, eq(schema.libraryVersions.id, schema.libraryItems.currentVersionId))
      .where(
        and(
          eq(schema.libraryItems.organizationId, entry.publisherOrganizationId),
          eq(schema.libraryItems.kind, "skill"),
          eq(schema.libraryItems.slug, slug),
          isNull(schema.libraryItems.archivedAt),
          projectScoped ? eq(schema.libraryItems.projectId, found.item.projectId!) : isNull(schema.libraryItems.projectId),
          eq(schema.libraryVersions.status, "published"),
        ),
      )
      .limit(1);
    // An unresolved reference would otherwise resolve to the installer's own skill of that name.
    if (!row) throw cloudError("cloud_agent_definition_invalid", `Catalog entry ${entry.slug} requires ${ref}, which its publisher no longer publishes.`, { skill: ref });
    const skillFiles = await db
      .select({ path: schema.libraryFiles.path, content: schema.libraryFiles.content })
      .from(schema.libraryFiles)
      .where(eq(schema.libraryFiles.versionId, row.versionId));
    skills.set(ref, {
      ref,
      itemId: row.item.id,
      versionId: row.versionId,
      versionNumber: row.versionNumber,
      slug: row.item.slug,
      name: row.item.name,
      description: row.item.description,
      contentHash: row.contentHash,
      files: skillFiles,
    });
  }
  return { item: found.item, projectSlug: found.projectSlug, files, skills };
}

async function installedEntryIds(organizationId: string) {
  const rows = await db
    .selectDistinct({ entryId: schema.cloudAgents.catalogEntryId })
    .from(schema.cloudAgents)
    .where(and(eq(schema.cloudAgents.organizationId, organizationId), ne(schema.cloudAgents.status, "archived"), sql`${schema.cloudAgents.catalogEntryId} is not null`));
  return new Set(rows.map((row) => row.entryId!));
}

async function installedInProject(projectId: string, entryIds: readonly string[]) {
  if (entryIds.length === 0) return [];
  return db
    .select({ id: schema.cloudAgents.id, name: schema.cloudAgents.name, catalogEntryId: schema.cloudAgents.catalogEntryId })
    .from(schema.cloudAgents)
    .where(and(eq(schema.cloudAgents.projectId, projectId), inArray(schema.cloudAgents.catalogEntryId, [...entryIds]), ne(schema.cloudAgents.status, "archived")));
}

// ---------------------------------------------------------------------------
// Serialization (shared with the operator routes)

export async function serializeEntries(rows: readonly EntryRow[], installed: ReadonlySet<string>): Promise<CloudCatalogEntry[]> {
  const publishers = await publisherNames(rows.map((row) => row.publisherOrganizationId));
  return rows
    .map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      summary: row.summary,
      sector: row.sector,
      publisher: { id: row.publisherOrganizationId, name: publishers.get(row.publisherOrganizationId) ?? "Ravi" },
      manifest: Object.keys(row.manifestJson ?? {}).length > 0 ? (row.manifestJson as unknown as CloudManifest) : null,
      manifestHash: row.manifestHash,
      status: row.status === "listed" ? ("listed" as const) : ("unlisted" as const),
      installed: installed.has(row.id),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Each pack with the entries of `entries` it names (members see only listed ones). */
export async function serializePacks(rows: readonly PackRow[], entries: readonly EntryRow[]): Promise<CloudCatalogPack[]> {
  const publishers = await publisherNames(rows.map((row) => row.publisherOrganizationId));
  return rows
    .map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      summary: row.summary,
      sector: row.sector,
      publisher: { id: row.publisherOrganizationId, name: publishers.get(row.publisherOrganizationId) ?? "Ravi" },
      entries: (row.entryIdsJson ?? [])
        .map((id) => entries.find((entry) => entry.id === id))
        .filter((entry): entry is EntryRow => Boolean(entry))
        .map((entry) => ({ id: entry.id, slug: entry.slug, name: entry.name })),
      revenueShareBps: row.revenueShareBps,
      status: row.status === "listed" ? ("listed" as const) : ("unlisted" as const),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function publisherNames(ids: readonly string[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map<string, string>();
  const rows = await db
    .select({ id: schema.organizations.id, name: schema.organizations.name })
    .from(schema.organizations)
    .where(inArray(schema.organizations.id, unique));
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** The capabilities a manifest asks for beyond a plain one, in words. */
function manifestNeeds(manifest: CloudManifest) {
  const needs: string[] = [];
  if (manifest.writes === "auto") needs.push("writes without asking");
  if (manifest.networking === "unrestricted") needs.push("open network access");
  if (manifest.secrets.length > 0) needs.push(`secrets ${manifest.secrets.join(", ")}`);
  if (manifest.mcpServers.length > 0) needs.push(`MCP servers ${manifest.mcpServers.join(", ")}`);
  if (manifest.placement !== "cloud") needs.push("runs on a Ravi installation");
  if (manifest.provider !== "anthropic") needs.push(`provider ${manifest.provider}`);
  return needs;
}

async function projectCloudUrl(deps: ResolvedCloudDeps, agent: Pick<CloudAgentRow, "organizationId" | "projectId">) {
  const [organization] = await db
    .select({ id: schema.organizations.id, slug: schema.organizations.slug })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, agent.organizationId))
    .limit(1);
  return `${deps.consoleOrigin}${orgPath(orgSegment(organization ?? { id: agent.organizationId }), `/p/${agent.projectId}/cloud`)}`;
}
